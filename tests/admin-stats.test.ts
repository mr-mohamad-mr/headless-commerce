import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCompleted } from './fakes.js';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { pendingOrder } from './flows.js';

let ctx: TestCtx;
let admin: string;
let mug: string;
let hat: string;

beforeEach(async () => {
  ctx = await makeApp({ LOW_STOCK_THRESHOLD: '3', TAX_RATE_BPS: '1000', JWT_TTL_SECONDS: String(30 * 24 * 3600) });
  admin = await ctx.adminToken();
  mug = (await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 1000, stock_on_hand: 20 }])).variants[0].id;
  hat = (await seedProduct(ctx, { name: 'Hat' }, [
    { sku: 'HAT-S', title: 'S', price_amount: 2000, stock_on_hand: 3 },
    { sku: 'HAT-M', title: 'M', price_amount: 2000, stock_on_hand: 0 },
  ])).variants[0].id;
});
afterEach(async () => ctx.close());

const stats = () => ctx.req({ method: 'GET', url: '/v1/admin/stats', token: admin });

async function pay(lines: Array<[string, number]>) {
  const p = await pendingOrder(ctx, lines);
  await ctx.webhook(sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: p.order.totals.total }));
  return p;
}

describe('GET /v1/admin/stats', () => {
  it('is admin-only', async () => {
    const c = await ctx.customer();
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/stats' })).status).toBe(401);
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/stats', token: c.token })).status).toBe(403);
  });

  it('returns zeroed counts on an empty shop', async () => {
    const res = await stats();
    expect(res.status).toBe(200);
    expect(res.body.orders_by_status).toEqual({ pending_payment: 0, paid: 0, fulfilled: 0, cancelled: 0, expired: 0, refunded: 0 });
    expect(res.body.revenue.last_7_days).toEqual({ amount: 0, orders: 0 });
    expect(res.body.orders_needing_attention).toBe(0);
    expect(res.body.currency).toBe('usd');
  });

  it('counts orders by status and sums revenue (tax included) for paid and fulfilled orders only', async () => {
    const a = await pay([[mug, 2]]); // 2000 + 200 tax
    await pay([[mug, 1]]); // 1000 + 100 tax
    await pendingOrder(ctx, [[mug, 1]]); // unpaid: no revenue
    await ctx.req({ method: 'POST', url: `/v1/admin/orders/${a.order.id}/fulfil`, token: admin });
    const res = await stats();
    expect(res.body.orders_by_status).toMatchObject({ pending_payment: 1, paid: 1, fulfilled: 1 });
    expect(res.body.revenue.last_7_days).toEqual({ amount: 3300, orders: 2 });
    expect(res.body.revenue.last_30_days).toEqual({ amount: 3300, orders: 2 });
  });

  it('excludes refunded orders and orders paid outside the window', async () => {
    const old = await pay([[mug, 1]]);
    ctx.clock.advance(10 * 24 * 3_600_000);
    const recent = await pay([[mug, 3]]);
    let res = await stats();
    expect(res.body.revenue.last_7_days).toEqual({ amount: 3300, orders: 1 });
    expect(res.body.revenue.last_30_days).toEqual({ amount: 4400, orders: 2 });
    ctx.clock.advance(31 * 24 * 3_600_000);
    expect(ctx.app.services.admin.stats().revenue.last_30_days).toEqual({ amount: 0, orders: 0 }); // both aged out
    ctx.clock.advance(-31 * 24 * 3_600_000);
    await ctx.req({ method: 'POST', url: `/v1/admin/orders/${recent.order.id}/cancel`, token: admin }); // refund
    res = await stats();
    expect(res.body.orders_by_status.refunded).toBe(1);
    expect(res.body.revenue.last_30_days).toEqual({ amount: 1100, orders: 1 });
    expect(old.order.id).not.toBe(recent.order.id);
  });

  it('flags orders that need attention', async () => {
    const p = await pendingOrder(ctx, [[mug, 1]]);
    await ctx.webhook(sessionCompleted({ id: p.sessionId, orderId: p.order.id, total: 1 })); // wrong amount
    const res = await stats();
    expect(res.body.orders_needing_attention).toBe(1);
    expect(res.body.orders_by_status.paid).toBe(0);
  });

  it('lists active variants at or below the low-stock threshold using available (on hand minus reserved)', async () => {
    let res = await stats();
    expect(res.body.low_stock.threshold).toBe(3);
    expect(res.body.low_stock.variants.map((v: any) => [v.sku, v.available])).toEqual([['HAT-M', 0], ['HAT-S', 3]]);
    await pendingOrder(ctx, [[hat, 2]]); // reserves 2 of 3
    res = await stats();
    expect(res.body.low_stock.variants.map((v: any) => [v.sku, v.available, v.stock_reserved])).toEqual([['HAT-M', 0, 0], ['HAT-S', 1, 2]]);
    expect(res.body.low_stock.total).toBe(2);
  });

  it('ignores draft products, archived products and inactive variants', async () => {
    await seedProduct(ctx, { name: 'Draft', status: 'draft' }, [{ sku: 'DRAFT', price_amount: 100, stock_on_hand: 0 }]);
    const arch = await seedProduct(ctx, { name: 'Old' }, [{ sku: 'OLD', price_amount: 100, stock_on_hand: 0 }]);
    await ctx.req({ method: 'DELETE', url: `/v1/admin/products/${arch.id}`, token: admin });
    await seedProduct(ctx, { name: 'Off' }, [{ sku: 'OFF', price_amount: 100, stock_on_hand: 0, is_active: false }]);
    const res = await stats();
    expect(res.body.low_stock.variants.map((v: any) => v.sku)).toEqual(['HAT-M', 'HAT-S']);
  });
});
