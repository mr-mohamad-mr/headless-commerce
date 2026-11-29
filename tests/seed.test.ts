import { afterEach, describe, expect, it } from 'vitest';
import { DevGateway } from '../src/modules/payments/dev-gateway.js';
import { DEMO_CUSTOMER, seedDemo } from '../src/seed.js';
import { makeApp, type TestCtx } from './helpers.js';

let ctx: TestCtx;
afterEach(async () => ctx.close());

const demoApp = () => makeApp({}, { gateway: new DevGateway('http://localhost:3000') });

describe('demo seed', () => {
  it('loads a catalogue, a customer and orders in several states', async () => {
    ctx = await demoApp();
    const result = await seedDemo(ctx.app);
    expect(result.skipped).toBe(false);
    expect(result.products).toBe(12);
    expect(result.orders).toEqual({ fulfilled: 2, paid: 2, refunded: 1, cancelled: 1, pending: 1 });

    const list = await ctx.req({ method: 'GET', url: '/v1/products?limit=50' });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(11); // the draft is not on the storefront

    const login = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: DEMO_CUSTOMER });
    expect(login.status).toBe(200);

    const stats = await ctx.req({ method: 'GET', url: '/v1/admin/stats', token: await ctx.adminToken() });
    expect(stats.body.orders_by_status).toMatchObject({ fulfilled: 2, paid: 2, refunded: 1, cancelled: 1, pending_payment: 1 });
    expect(stats.body.revenue.last_7_days).toEqual({ amount: 24800, orders: 4 }); // 2 fulfilled + 2 paid; refunded and cancelled excluded
    expect(stats.body.low_stock.total).toBe(6); // Pocket Tee M and L, Zip Hoodie M, Logo Hoodie L (after its sale), Black Mug, Fountain Pen
  });

  it('keeps stock consistent: nothing negative, reservations only for the pending order, refund restocked', async () => {
    ctx = await demoApp();
    await seedDemo(ctx.app);
    const bad = ctx.db.prepare('SELECT COUNT(*) AS n FROM variants WHERE stock_on_hand < 0 OR stock_reserved < 0 OR stock_reserved > stock_on_hand').get() as { n: number };
    expect(bad.n).toBe(0);
    const reserved = ctx.db.prepare('SELECT SUM(stock_reserved) AS n FROM variants').get() as { n: number };
    expect(reserved.n).toBe(1); // only the pending cushion cover
    const mat = ctx.db.prepare("SELECT stock_on_hand AS n FROM variants WHERE sku = 'MAT-80'").get() as { n: number };
    expect(mat.n).toBe(15); // refunded order put its unit back
    const tee = ctx.db.prepare("SELECT stock_on_hand AS n FROM variants WHERE sku = 'TEE-CLASSIC-M'").get() as { n: number };
    expect(tee.n).toBe(38); // two units sold in a fulfilled order
  });

  it('is idempotent', async () => {
    ctx = await demoApp();
    await seedDemo(ctx.app);
    const before = ctx.db.prepare('SELECT (SELECT COUNT(*) FROM products) p, (SELECT COUNT(*) FROM orders) o').get();
    const second = await seedDemo(ctx.app);
    expect(second.skipped).toBe(true);
    expect(ctx.db.prepare('SELECT (SELECT COUNT(*) FROM products) p, (SELECT COUNT(*) FROM orders) o').get()).toEqual(before);
  });
});
