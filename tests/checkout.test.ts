import { afterEach, describe, expect, it } from 'vitest';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';
import { checkout, guestCartWith, newKey, orderRow, pendingOrder, stock } from './flows.js';

let ctx: TestCtx;
let shirtM: string;
let shirtL: string;
let mug: string;

async function setup(overrides: Record<string, string> = {}, opts: Parameters<typeof makeApp>[1] = {}) {
  ctx = await makeApp({ TAX_RATE_BPS: '2000', STOREFRONT_URL: 'https://shop.example.com', ...overrides }, opts);
  const shirt = await seedProduct(ctx, { name: 'Shirt' }, [
    { sku: 'SHIRT-M', title: 'M', price_amount: 2500, stock_on_hand: 5 },
    { sku: 'SHIRT-L', title: 'L', price_amount: 2700, stock_on_hand: 1 },
  ]);
  const m = await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 999, stock_on_hand: 50 }]);
  shirtM = shirt.variants[0].id;
  shirtL = shirt.variants[1].id;
  mug = m.variants[0].id;
}
afterEach(async () => ctx.close());

describe('checkout', () => {
  it('turns a guest cart into a pending order, reserves stock and opens a Stripe session', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[shirtM, 2], [mug, 1]]);
    const res = await checkout(ctx, cart, { email: 'Guest@Example.com' });
    expect(res.status).toBe(201);
    const { order } = res.body;
    expect(order).toMatchObject({
      number: 'HC-000001',
      status: 'pending_payment',
      email: 'guest@example.com',
      customer_id: null,
      totals: { subtotal: 5999, tax: 1200, total: 7199 }, // 1199.8 -> 1200
    });
    expect(order.lines.map((l: any) => [l.sku, l.quantity, l.line_total])).toEqual([['SHIRT-M', 2, 5000], ['MUG', 1, 999]]);
    expect(res.body.checkout_url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    expect(res.body.order_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(order).not.toHaveProperty('stock_state'); // admin-only fields stay hidden

    expect(stock(ctx, shirtM)).toEqual({ on_hand: 5, reserved: 2 });
    expect(stock(ctx, mug)).toEqual({ on_hand: 50, reserved: 1 });
    const after = await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token });
    expect([after.status, after.body.error.code]).toEqual([409, 'cart_closed']);

    const call = ctx.gateway.createCalls[0]!;
    expect(call.lines).toEqual([
      { name: 'Shirt (M)', unit_amount: 2500, quantity: 2 },
      { name: 'Mug', unit_amount: 999, quantity: 1 },
      { name: 'Tax', unit_amount: 1200, quantity: 1 },
    ]);
    expect(call.lines.reduce((s, l) => s + l.unit_amount * l.quantity, 0)).toBe(order.totals.total);
    expect(call.successUrl).toBe('https://shop.example.com/checkout/success?session_id={CHECKOUT_SESSION_ID}');
    expect(call.idempotencyKey).toBe(`checkout_${order.id}`);
    expect(call.expiresAt - Math.floor(ctx.clock.ms / 1000)).toBe(30 * 60);
    expect(orderRow(ctx, order.id).access_token_hash).not.toContain(res.body.order_token);
  });

  it('requires an Idempotency-Key and, for guests, an email', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[mug, 1]]);
    const noKey = await checkout(ctx, cart, { email: 'a@example.com' }, { key: null });
    expect([noKey.status, noKey.body.error.code]).toEqual([400, 'idempotency_key_required']);
    const short = await checkout(ctx, cart, { email: 'a@example.com' }, { key: 'abc' });
    expect(short.status).toBe(400);
    const noEmail = await checkout(ctx, cart, {});
    expect([noEmail.status, noEmail.body.error.code]).toEqual([400, 'email_required']);
    const unknownField = await checkout(ctx, cart, { email: 'a@example.com', total: 1 });
    expect(unknownField.status).toBe(400);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 0 });
  });

  it('replays the first response for a retried request with the same key, without a second order or session', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[mug, 2]]);
    const key = newKey();
    const first = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    const retry = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);
    expect(ctx.gateway.createCalls).toHaveLength(1);
    expect(stock(ctx, mug).reserved).toBe(2);

    const reused = await checkout(ctx, cart, { email: 'b@example.com' }, { key });
    expect([reused.status, reused.body.error.code]).toEqual([422, 'idempotency_key_reused']);
    const newKeyClosedCart = await checkout(ctx, cart, { email: 'a@example.com' });
    expect([newKeyClosedCart.status, newKeyClosedCart.body.error.code]).toEqual([409, 'cart_closed']);
  });

  it('does not let another caller replay someone else’s checkout by guessing the key', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[mug, 1]]);
    const key = newKey();
    expect((await checkout(ctx, cart, { email: 'a@example.com' }, { key })).status).toBe(201);
    const stranger = await checkout(ctx, { id: cart.id, token: 'wrong-token' }, { email: 'a@example.com' }, { key });
    expect(stranger.status).toBe(404);
  });

  it('uses the account email for customers and lists their orders newest first with a cursor', async () => {
    await setup();
    const c = await ctx.customer('shopper@example.com');
    for (let i = 0; i < 3; i++) {
      await ctx.req({ method: 'POST', url: '/v1/carts', token: c.token });
      const cart = (await ctx.req({ method: 'GET', url: '/v1/me/cart', token: c.token })).body.cart;
      await ctx.req({ method: 'POST', url: `/v1/carts/${cart.id}/items`, token: c.token, payload: { variant_id: mug, quantity: 1 } });
      const res = await checkout(ctx, { id: cart.id }, { email: 'ignored@example.com' }, { token: c.token });
      expect(res.status).toBe(201);
      expect(res.body.order).toMatchObject({ email: 'shopper@example.com', customer_id: c.id });
      ctx.clock.advance(1000);
    }
    const p1 = await ctx.req({ method: 'GET', url: '/v1/me/orders?limit=2', token: c.token });
    expect(p1.body.data.map((o: any) => o.number)).toEqual(['HC-000003', 'HC-000002']);
    const p2 = await ctx.req({ method: 'GET', url: `/v1/me/orders?limit=2&cursor=${p1.body.next_cursor}`, token: c.token });
    expect(p2.body.data.map((o: any) => o.number)).toEqual(['HC-000001']);
    expect(p2.body.next_cursor).toBeNull();
    const other = await ctx.customer();
    expect((await ctx.req({ method: 'GET', url: '/v1/me/orders', token: other.token })).body.data).toEqual([]);
  });

  it('refuses empty carts and carts whose lines went stale, without reserving anything', async () => {
    await setup();
    const empty = await guestCartWith(ctx, []);
    const r1 = await checkout(ctx, empty);
    expect([r1.status, r1.body.error.code]).toEqual([409, 'cart_not_ready']);

    const cart = await guestCartWith(ctx, [[shirtM, 3], [mug, 1]]);
    const admin = await ctx.adminToken();
    await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${shirtM}`, token: admin, payload: { stock_adjustment: -4 } });
    const r2 = await checkout(ctx, cart);
    expect([r2.status, r2.body.error.code]).toEqual([409, 'cart_not_ready']);
    expect(r2.body.error.details).toEqual([{ variant_id: shirtM, issue: 'insufficient_stock', available: 1 }]);
    expect(stock(ctx, mug).reserved).toBe(0);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM idempotency_keys').get()).toEqual({ n: 0 });
  });

  it('sells the last unit exactly once when two shoppers check out at the same moment', async () => {
    await setup();
    const a = await guestCartWith(ctx, [[shirtL, 1]]);
    const b = await guestCartWith(ctx, [[shirtL, 1]]);
    const results = await Promise.all([checkout(ctx, a), checkout(ctx, b)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(stock(ctx, shirtL)).toEqual({ on_hand: 1, reserved: 1 });
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending_payment'").get()).toEqual({ n: 1 });
  });

  it('the guarded reservation holds even when the cart check is bypassed', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[shirtL, 1]]);
    // Simulate a stale read: the cart view says the unit is free, but it is reserved underneath.
    const carts = ctx.app.services.carts as any;
    const realView = carts.view.bind(carts);
    carts.view = (c: any) => {
      const v = realView(c);
      ctx.db.prepare('UPDATE variants SET stock_reserved = 1 WHERE id = ?').run(shirtL);
      return v;
    };
    const res = await checkout(ctx, cart);
    carts.view = realView;
    expect([res.status, res.body.error.code]).toEqual([409, 'insufficient_stock']);
    expect(ctx.db.prepare('SELECT COUNT(*) AS n FROM orders').get()).toEqual({ n: 0 });
    expect(ctx.db.prepare("SELECT status FROM carts WHERE id = ?").get(cart.id)).toEqual({ status: 'open' });
  });

  it('only redirects to the storefront or explicitly allowed origins', async () => {
    await setup({ ALLOWED_REDIRECT_ORIGINS: 'https://preview.example.com' });
    const cart = await guestCartWith(ctx, [[mug, 1]]);
    const evil = await checkout(ctx, cart, { email: 'a@example.com', success_url: 'https://evil.example.net/phish' });
    expect([evil.status, evil.body.error.code]).toEqual([400, 'redirect_not_allowed']);
    const ok = await checkout(ctx, cart, {
      email: 'a@example.com',
      success_url: 'https://preview.example.com/done?x=1',
      cancel_url: 'https://shop.example.com/cart',
    });
    expect(ok.status).toBe(201);
    expect(ctx.gateway.createCalls[0]).toMatchObject({
      successUrl: 'https://preview.example.com/done?x=1&session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://shop.example.com/cart',
    });
  });

  it('rolls back cleanly when Stripe fails, and the same key can be retried', async () => {
    await setup();
    const cart = await guestCartWith(ctx, [[shirtM, 2]]);
    const key = newKey();
    ctx.gateway.failNextCreate = true;
    const failed = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    expect([failed.status, failed.body.error.code]).toEqual([502, 'payment_provider_error']);
    expect(stock(ctx, shirtM)).toEqual({ on_hand: 5, reserved: 0 });
    const cancelled = ctx.db.prepare('SELECT status, stock_state FROM orders').get();
    expect(cancelled).toEqual({ status: 'cancelled', stock_state: 'released' });
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token })).status).toBe(200);

    const retry = await checkout(ctx, cart, { email: 'a@example.com' }, { key });
    expect(retry.status).toBe(201);
    expect(retry.body.order.number).toBe('HC-000002');
    expect(stock(ctx, shirtM).reserved).toBe(2);
  });

  it('answers 503 when payments are not configured', async () => {
    await setup({}, { gateway: null });
    const cart = await guestCartWith(ctx, [[mug, 1]]);
    const res = await checkout(ctx, cart);
    expect([res.status, res.body.error.code]).toEqual([503, 'payments_unavailable']);
  });
});

describe('order access', () => {
  it('lets the guest token holder, the owner and admins read an order; everyone else gets 404', async () => {
    await setup();
    const { order, orderToken } = await pendingOrder(ctx, [[mug, 1]]);
    const url = `/v1/orders/${order.id}`;
    const guest = await ctx.req({ method: 'GET', url, headers: { 'x-order-token': orderToken } });
    expect(guest.status).toBe(200);
    expect(guest.body.order).not.toHaveProperty('events');
    expect((await ctx.req({ method: 'GET', url })).status).toBe(404);
    expect((await ctx.req({ method: 'GET', url, headers: { 'x-order-token': 'nope' } })).status).toBe(404);
    const stranger = await ctx.customer();
    expect((await ctx.req({ method: 'GET', url, token: stranger.token })).status).toBe(404);
    const admin = await ctx.req({ method: 'GET', url, token: await ctx.adminToken() });
    expect(admin.body.order).toMatchObject({ stock_state: 'reserved', events: [{ to: 'pending_payment', reason: 'checkout_started' }] });
  });
});
