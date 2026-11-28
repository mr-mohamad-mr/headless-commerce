import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signed, sessionCompleted, stripeEvent } from './fakes.js';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { orderRow, pendingOrder, stock } from './flows.js';

let ctx: TestCtx;
let mug: string;
let lamp: string;

beforeEach(async () => {
  ctx = await makeApp();
  mug = (await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 1000, stock_on_hand: 10 }])).variants[0].id;
  lamp = (await seedProduct(ctx, { name: 'Lamp' }, [{ sku: 'LAMP', price_amount: 4000, stock_on_hand: 1 }])).variants[0].id;
});
afterEach(async () => ctx.close());

const paidEvent = (p: Awaited<ReturnType<typeof pendingOrder>>, overrides: Record<string, unknown> = {}) =>
  sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: p.order.totals.total }, overrides);

describe('stripe webhook endpoint', () => {
  it('marks the order paid and turns the reservation into a sale', async () => {
    const p = await pendingOrder(ctx, [[mug, 3]]);
    const res = await ctx.webhook(paidEvent(p));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, duplicate: false, outcome: 'paid' });
    expect(stock(ctx, mug)).toEqual({ on_hand: 7, reserved: 0 });
    const o = orderRow(ctx, p.order.id);
    expect(o).toMatchObject({ status: 'paid', stock_state: 'committed', stripe_payment_intent_id: `pi_test_${p.sessionId}`, checkout_url: null });
    expect(o.paid_at).toBe(new Date(ctx.clock.ms).toISOString());
  });

  it('processes a redelivered event exactly once', async () => {
    const p = await pendingOrder(ctx, [[mug, 2]]);
    const event = paidEvent(p);
    await ctx.webhook(event);
    ctx.clock.advance(60_000);
    const again = await ctx.webhook(event);
    expect(again.body).toEqual({ received: true, duplicate: true, outcome: 'paid' });
    expect(stock(ctx, mug)).toEqual({ on_hand: 8, reserved: 0 });
    // A different event for the same payment (Stripe can send both) is also harmless.
    const sibling = await ctx.webhook(stripeEvent('checkout.session.async_payment_succeeded', event.data.object));
    expect(sibling.body.outcome).toBe('already_paid');
    expect(stock(ctx, mug)).toEqual({ on_hand: 8, reserved: 0 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM order_events WHERE to_status = 'paid'").get()).toEqual({ n: 1 });
  });

  it('rejects unsigned, mis-signed, tampered and replayed-old requests without side effects', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    const event = paidEvent(p);
    const good = signed(event, ctx.clock.ms);
    const send = (body: string, header?: string) =>
      ctx.req({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'content-type': 'application/json', ...(header ? { 'stripe-signature': header } : {}) }, payload: body });

    expect((await send(good.body)).body.error.details.reason).toBe('missing_header');
    expect((await send(good.body, signed(event, ctx.clock.ms, 'whsec_attacker').header)).body.error.code).toBe('invalid_signature');
    expect((await send(good.body.replace('"paid"', '"unpaid"'), good.header)).status).toBe(400);
    const old = signed(event, ctx.clock.ms - 10 * 60_000);
    expect((await send(old.body, old.header)).body.error.details.reason).toBe('timestamp_out_of_tolerance');
    expect(orderRow(ctx, p.order.id).status).toBe('pending_payment');
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM stripe_events').get()).toEqual({ n: 0 });
    // The original, untouched request still verifies.
    expect((await send(good.body, good.header)).body.outcome).toBe('paid');
  });

  it('verifies the raw bytes whatever the content type, and rejects signed garbage', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    const s = signed(paidEvent(p), ctx.clock.ms);
    const res = await ctx.req({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'content-type': 'text/plain', 'stripe-signature': s.header }, payload: s.body });
    expect(res.body.outcome).toBe('paid');
    for (const junk of ['not json', JSON.stringify({ id: 'x', type: 'y' }), JSON.stringify({ id: 'evt_1', type: 't', data: null })]) {
      const sj = signed(junk, ctx.clock.ms);
      const r = await ctx.req({ method: 'POST', url: '/v1/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': sj.header }, payload: sj.body });
      expect([r.status, r.body.error.code]).toEqual([400, 'invalid_payload']);
    }
  });

  it('never acts on a live-mode event', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    const res = await ctx.webhook({ ...paidEvent(p), livemode: true });
    expect(res.body).toEqual({ received: true, ignored: 'livemode' });
    expect(orderRow(ctx, p.order.id).status).toBe('pending_payment');
    expect(stock(ctx, mug).reserved).toBe(1);
  });

  it('acknowledges event types it does not handle and sessions it does not know', async () => {
    expect((await ctx.webhook(stripeEvent('customer.created', { id: 'cus_1' }))).body.outcome).toBe('ignored_type');
    const unknown = sessionCompleted({ id: 'cs_test_other', orderId: 'ord_missing', total: 1 });
    expect((await ctx.webhook(unknown)).body).toMatchObject({ received: true, outcome: 'order_not_found' });
  });

  it('answers 503 when no webhook secret is configured', async () => {
    await ctx.close();
    ctx = await makeApp({ STRIPE_WEBHOOK_SECRET: '' });
    const res = await ctx.webhook(stripeEvent('customer.created', { id: 'cus_1' }));
    expect([res.status, res.body.error.code]).toEqual([503, 'webhooks_unavailable']);
  });

  it('returns 500 on a processing failure, records it, and succeeds on Stripe’s retry', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    const event = paidEvent(p);
    const orders = ctx.app.services.orders as any;
    const spy = vi.spyOn(orders, 'applyEvent').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    const first = await ctx.webhook(event);
    expect([first.status, first.body.error.code]).toEqual([500, 'webhook_processing_failed']);
    expect(ctx.db.prepare('SELECT processed_at, attempts, error FROM stripe_events WHERE id = ?').get(event.id)).toEqual({
      processed_at: null,
      attempts: 1,
      error: 'disk full',
    });
    expect(orderRow(ctx, p.order.id).status).toBe('pending_payment');
    const retry = await ctx.webhook(event);
    expect(retry.body).toEqual({ received: true, duplicate: false, outcome: 'paid' });
    expect(ctx.db.prepare('SELECT attempts, error FROM stripe_events WHERE id = ?').get(event.id)).toEqual({ attempts: 2, error: null });
    spy.mockRestore();
  });
});

describe('payment lifecycle via webhooks', () => {
  it('releases the reservation when the session expires', async () => {
    const p = await pendingOrder(ctx, [[mug, 4]]);
    const res = await ctx.webhook(stripeEvent('checkout.session.expired', { id: p.sessionId, object: 'checkout.session', metadata: { order_id: p.order.id } }));
    expect(res.body.outcome).toBe('expired');
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'expired', stock_state: 'released' });
  });

  it('accepts a payment that lands after the order expired, re-taking stock if it is still there', async () => {
    const p = await pendingOrder(ctx, [[mug, 2]]);
    await ctx.webhook(stripeEvent('checkout.session.expired', { id: p.sessionId }));
    const res = await ctx.webhook(paidEvent(p));
    expect(res.body.outcome).toBe('paid_late');
    expect(stock(ctx, mug)).toEqual({ on_hand: 8, reserved: 0 });
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'paid', stock_state: 'committed', attention: null });
  });

  it('flags a late payment when the stock was sold to someone else in the meantime', async () => {
    const p1 = await pendingOrder(ctx, [[lamp, 1]]);
    await ctx.webhook(stripeEvent('checkout.session.expired', { id: p1.sessionId }));
    const p2 = await pendingOrder(ctx, [[lamp, 1]]);
    await ctx.webhook(paidEvent(p2));
    const late = await ctx.webhook(paidEvent(p1));
    expect(late.body.outcome).toBe('paid_without_stock');
    expect(orderRow(ctx, p1.order.id)).toMatchObject({ status: 'paid', stock_state: 'released', attention: 'paid_without_stock' });
    expect(stock(ctx, lamp)).toEqual({ on_hand: 0, reserved: 0 });
  });

  it('does not mark an order paid when the amount or currency does not match', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    expect((await ctx.webhook(paidEvent(p, { amount_total: 1 }))).body.outcome).toBe('amount_mismatch');
    expect((await ctx.webhook(paidEvent(p, { currency: 'eur' }))).body.outcome).toBe('amount_mismatch');
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'pending_payment', attention: 'amount_mismatch' });
    expect(stock(ctx, mug).reserved).toBe(1);
  });

  it('waits for delayed payment methods, then settles on success or failure', async () => {
    const ok = await pendingOrder(ctx, [[mug, 1]]);
    expect((await ctx.webhook(paidEvent(ok, { payment_status: 'unpaid' }))).body.outcome).toBe('awaiting_async_payment');
    expect(orderRow(ctx, ok.order.id).status).toBe('pending_payment');
    expect((await ctx.webhook(stripeEvent('checkout.session.async_payment_succeeded', paidEvent(ok).data.object))).body.outcome).toBe('paid');

    const bad = await pendingOrder(ctx, [[mug, 2]]);
    const failed = await ctx.webhook(stripeEvent('checkout.session.async_payment_failed', { id: bad.sessionId }));
    expect(failed.body.outcome).toBe('cancelled');
    expect(stock(ctx, mug)).toEqual({ on_hand: 9, reserved: 0 });
  });

  it('records full refunds, flags partial ones, and ignores a refund for an unpaid order', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    const pi = `pi_test_${p.sessionId}`;
    await ctx.webhook(paidEvent(p));
    expect((await ctx.webhook(stripeEvent('charge.refunded', { id: 'ch_1', payment_intent: pi, refunded: false, amount_refunded: 100 }))).body.outcome).toBe('partial_refund');
    expect(orderRow(ctx, p.order.id)).toMatchObject({ status: 'paid', attention: 'partial_refund' });
    expect((await ctx.webhook(stripeEvent('charge.refunded', { id: 'ch_1', payment_intent: pi, refunded: true }))).body.outcome).toBe('refunded');
    expect((await ctx.webhook(stripeEvent('charge.refunded', { id: 'ch_1', payment_intent: pi, refunded: true }))).body.outcome).toBe('already_refunded');
    expect(orderRow(ctx, p.order.id).status).toBe('refunded');
    expect(stock(ctx, mug).on_hand).toBe(9); // refunds via the dashboard do not restock automatically

    const pending = await pendingOrder(ctx, [[mug, 1]]);
    ctx.db.prepare('UPDATE orders SET stripe_payment_intent_id = ? WHERE id = ?').run('pi_pending', pending.order.id);
    expect((await ctx.webhook(stripeEvent('charge.refunded', { payment_intent: 'pi_pending', refunded: true }))).body.outcome).toBe('ignored_pending_payment');
  });

  it('handles events out of order: an expiry after payment changes nothing', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    await ctx.webhook(paidEvent(p));
    const res = await ctx.webhook(stripeEvent('checkout.session.expired', { id: p.sessionId }));
    expect(res.body.outcome).toBe('ignored_paid');
    expect(orderRow(ctx, p.order.id).status).toBe('paid');
    expect(stock(ctx, mug)).toEqual({ on_hand: 9, reserved: 0 });
  });
});
