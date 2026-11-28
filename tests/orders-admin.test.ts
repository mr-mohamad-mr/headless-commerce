import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SWEEP_GRACE_MS } from '../src/modules/orders/service.js';
import { sessionCompleted } from './fakes.js';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { orderRow, pendingOrder, stock } from './flows.js';

let ctx: TestCtx;
let admin: string;
let mug: string;

beforeEach(async () => {
  ctx = await makeApp();
  admin = await ctx.adminToken();
  mug = (await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 1000, stock_on_hand: 10 }])).variants[0].id;
});
afterEach(async () => ctx.close());

async function paidOrder(qty = 1) {
  const p = await pendingOrder(ctx, [[mug, qty]]);
  const res = await ctx.webhook(sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: p.order.totals.total }));
  expect(res.body.outcome).toBe('paid');
  return p;
}

const post = (url: string, token = admin) => ctx.req({ method: 'POST', url, token });

describe('reservation sweeper', () => {
  it('releases unpaid reservations only after the payment window plus grace, and stops the Stripe session', async () => {
    const p = await pendingOrder(ctx, [[mug, 3]]);
    ctx.clock.advance(30 * 60_000);
    expect((await ctx.app.services.orders.sweep()).expired).toEqual([]);
    ctx.clock.advance(SWEEP_GRACE_MS);
    expect((await ctx.app.services.orders.sweep()).expired).toEqual([p.order.id]);
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'expired', stock_state: 'released' });
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
    expect(ctx.gateway.expired).toEqual([p.sessionId]);
    expect((await ctx.app.services.orders.sweep()).expired).toEqual([]); // idempotent
  });

  it('leaves paid orders alone and forgets idempotency keys after a day', async () => {
    await paidOrder();
    ctx.clock.advance(25 * 3_600_000);
    expect((await ctx.app.services.orders.sweep()).expired).toEqual([]);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys').get()).toEqual({ n: 0 });
  });
});

describe('admin orders', () => {
  it('is admin-only', async () => {
    const c = await ctx.customer();
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/orders', token: c.token })).status).toBe(403);
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/orders' })).status).toBe(401);
  });

  it('lists with status and email filters and keyset pagination', async () => {
    await paidOrder();
    ctx.clock.advance(1000);
    await pendingOrder(ctx, [[mug, 1]]);
    ctx.clock.advance(1000);
    await pendingOrder(ctx, [[mug, 1]]);
    const all = await ctx.req({ method: 'GET', url: '/v1/admin/orders?limit=2', token: admin });
    expect(all.body.data.map((o: any) => o.number)).toEqual(['HC-000003', 'HC-000002']);
    const rest = await ctx.req({ method: 'GET', url: `/v1/admin/orders?limit=2&cursor=${all.body.next_cursor}`, token: admin });
    expect(rest.body.data.map((o: any) => o.number)).toEqual(['HC-000001']);
    const paid = await ctx.req({ method: 'GET', url: '/v1/admin/orders?status=paid', token: admin });
    expect(paid.body.data.map((o: any) => [o.number, o.stock_state])).toEqual([['HC-000001', 'committed']]);
    const byEmail = await ctx.req({ method: 'GET', url: '/v1/admin/orders?email=GUEST@example.com', token: admin });
    expect(byEmail.body.data).toHaveLength(3);
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/orders?status=shipped', token: admin })).status).toBe(400);
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/orders?cursor=%%%', token: admin })).status).toBe(400);
  });

  it('fulfils paid orders only', async () => {
    const pending = await pendingOrder(ctx, [[mug, 1]]);
    const early = await post(`/v1/admin/orders/${pending.order.id}/fulfil`);
    expect([early.status, early.body.error.code]).toEqual([409, 'invalid_transition']);
    const p = await paidOrder();
    const res = await post(`/v1/admin/orders/${p.order.id}/fulfil`);
    expect(res.body.order).toMatchObject({ status: 'fulfilled' });
    expect(res.body.order.events.map((e: any) => [e.to, e.actor])).toEqual([
      ['pending_payment', 'customer'],
      ['paid', 'stripe'],
      ['fulfilled', 'admin'],
    ]);
    expect((await post(`/v1/admin/orders/${p.order.id}/fulfil`)).status).toBe(409);
    expect((await post(`/v1/admin/orders/${p.order.id}/cancel`)).status).toBe(409);
    expect((await post('/v1/admin/orders/ord_missing/fulfil')).status).toBe(404);
  });

  it('cancelling a pending order releases stock and expires the Stripe session', async () => {
    const p = await pendingOrder(ctx, [[mug, 2]]);
    const res = await post(`/v1/admin/orders/${p.order.id}/cancel`);
    expect(res.body.order).toMatchObject({ status: 'cancelled', stock_state: 'released', checkout_url: null });
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
    expect(ctx.gateway.expired).toEqual([p.sessionId]);
  });

  it('cancelling a paid order refunds it once and puts the stock back', async () => {
    const p = await paidOrder(3);
    expect(stock(ctx, mug)).toEqual({ on_hand: 7, reserved: 0 });
    const res = await post(`/v1/admin/orders/${p.order.id}/cancel`);
    expect(res.body.order).toMatchObject({ status: 'refunded', stock_state: 'restocked' });
    expect(ctx.gateway.refunds).toEqual([{ paymentIntentId: `pi_test_${p.sessionId}`, idempotencyKey: `refund_${p.order.id}` }]);
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
    // Stripe then confirms the refund by webhook: no double restock.
    const hook = await ctx.webhook({ id: 'evt_refund_1', type: 'charge.refunded', livemode: false, data: { object: { payment_intent: `pi_test_${p.sessionId}`, refunded: true } } });
    expect(hook.body.outcome).toBe('already_refunded');
    expect(stock(ctx, mug).on_hand).toBe(10);
  });

  it('keeps the order paid when the refund fails at Stripe', async () => {
    const p = await paidOrder();
    ctx.gateway.failNextRefund = true;
    const res = await post(`/v1/admin/orders/${p.order.id}/cancel`);
    expect([res.status, res.body.error.code]).toEqual([502, 'payment_provider_error']);
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'paid', stock_state: 'committed' });
  });
});
