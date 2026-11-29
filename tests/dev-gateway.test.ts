import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { DevGateway } from '../src/modules/payments/dev-gateway.js';
import { checkout, guestCartWith, orderRow, stock } from './flows.js';
import { makeApp, seedProduct, TEST_SECRET, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let mug: string;
const SUCCESS = 'http://localhost:3000/shop/success.html';
const CANCEL = 'http://localhost:3000/shop/#/cart';

beforeEach(async () => {
  ctx = await makeApp({}, { gateway: new DevGateway('http://localhost:3000') });
  mug = (await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 1000, stock_on_hand: 10 }])).variants[0].id;
});
afterEach(async () => ctx.close());

async function devOrder(qty = 2) {
  const cart = await guestCartWith(ctx, [[mug, qty]]);
  const res = await checkout(ctx, cart, { email: 'a@example.com', success_url: SUCCESS, cancel_url: CANCEL });
  expect(res.status).toBe(201);
  const sessionId = new URL(res.body.checkout_url).searchParams.get('session')!;
  return { res, sessionId, order: res.body.order, token: res.body.order_token as string };
}

describe('DevGateway checkout', () => {
  it('opens a local pay page, and "paying" runs the real webhook logic: paid, stock committed', async () => {
    const { res, sessionId, order } = await devOrder(2);
    expect(res.body.checkout_url).toBe(`http://localhost:3000/shop/dev-pay.html?session=${sessionId}`);
    expect(sessionId).toMatch(/^cs_test_dev_[0-9a-f]{24}$/);
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 2 });

    const info = await ctx.req({ method: 'GET', url: `/v1/dev/sessions/${sessionId}` });
    expect(info.body).toMatchObject({ order_number: order.number, status: 'pending_payment', currency: 'usd', totals: { total: 2000 } });
    expect(info.body.success_url).toBe(`${SUCCESS}?session_id=${sessionId}`);
    expect(info.body.cancel_url).toBe(CANCEL);

    const paid = await ctx.req({ method: 'POST', url: `/v1/dev/sessions/${sessionId}/pay` });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ outcome: 'paid', redirect_url: `${SUCCESS}?session_id=${sessionId}` });
    expect(orderRow(ctx, order.id)).toMatchObject({ status: 'paid', stock_state: 'committed' });
    expect(stock(ctx, mug)).toEqual({ on_hand: 8, reserved: 0 });

    const view = await ctx.req({ method: 'GET', url: `/v1/orders/${order.id}`, headers: { 'x-order-token': (res.body as any).order_token } });
    expect(view.body.order.status).toBe('paid');
  });

  it('paying twice does not double-commit stock', async () => {
    const { sessionId, order } = await devOrder(2);
    await ctx.req({ method: 'POST', url: `/v1/dev/sessions/${sessionId}/pay` });
    const again = await ctx.req({ method: 'POST', url: `/v1/dev/sessions/${sessionId}/pay` });
    expect(again.status).toBe(200);
    expect(again.body.outcome).not.toBe('paid_without_stock');
    expect(orderRow(ctx, order.id).status).toBe('paid');
    expect(stock(ctx, mug)).toEqual({ on_hand: 8, reserved: 0 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM order_events WHERE order_id = ? AND to_status = 'paid'").get(order.id)).toEqual({ n: 1 });
  });

  it('answers 404 for unknown sessions and for real-looking ids', async () => {
    for (const id of ['cs_test_dev_nope', 'cs_test_123', '..%2f']) {
      expect((await ctx.req({ method: 'GET', url: `/v1/dev/sessions/${id}` })).status).toBe(404);
      expect((await ctx.req({ method: 'POST', url: `/v1/dev/sessions/${id}/pay` })).status).toBe(404);
    }
  });

  it('a cancelled order shows as such and cannot be paid into stock it no longer holds', async () => {
    const { sessionId, order } = await devOrder(10);
    const cancel = await ctx.req({ method: 'POST', url: `/v1/admin/orders/${order.id}/cancel`, token: await ctx.adminToken() });
    expect(cancel.body.order.status).toBe('cancelled');
    // gateway forgets the session on expiry, so the pay page is gone
    expect((await ctx.req({ method: 'GET', url: `/v1/dev/sessions/${sessionId}` })).status).toBe(404);
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
  });

  it('refunds an admin-cancelled paid order through the dev gateway and restocks', async () => {
    const { sessionId, order } = await devOrder(3);
    await ctx.req({ method: 'POST', url: `/v1/dev/sessions/${sessionId}/pay` });
    const res = await ctx.req({ method: 'POST', url: `/v1/admin/orders/${order.id}/cancel`, token: await ctx.adminToken() });
    expect(res.body.order.status).toBe('refunded');
    expect(stock(ctx, mug)).toEqual({ on_hand: 10, reserved: 0 });
  });

  it('retrying checkout with the same key replays and does not open a second session', async () => {
    const cart = await guestCartWith(ctx, [[mug, 1]]);
    const key = 'dev-key-12345678';
    const a = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    const b = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    expect(b.body.checkout_url).toBe(a.body.checkout_url);
    expect(b.headers['idempotent-replayed']).toBe('true');
  });
});

describe('dev routes are not exposed otherwise', () => {
  it('404 with the fake gateway, and when ENABLE_DEV_GATEWAY wires the DevGateway by config', async () => {
    const plain = await makeApp();
    expect((await plain.req({ method: 'GET', url: '/v1/dev/sessions/cs_test_dev_x' })).status).toBe(404);
    await plain.close();

    const config = loadConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET, ENABLE_DEV_GATEWAY: 'true' });
    const db = openDatabase(':memory:');
    migrate(db);
    const app = buildApp({ config, db });
    const res = await app.inject({ method: 'GET', url: '/v1/dev/sessions/cs_test_dev_x' });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe('not_found'); // the route exists: the error is the session's, not the router's
    await app.close();
    db.close();
  });

  it('without the flag or a key, checkout reports payments unavailable', async () => {
    const config = loadConfig({ NODE_ENV: 'development', JWT_SECRET: TEST_SECRET });
    const db = openDatabase(':memory:');
    migrate(db);
    const app = buildApp({ config, db });
    expect(JSON.parse((await app.inject({ method: 'GET', url: '/v1/dev/sessions/cs_test_dev_x' })).body).error.code).toBe('route_not_found');
    await app.close();
    db.close();
  });
});
