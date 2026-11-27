import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let admin: string;
let shirt: any;
let mug: any;

async function setup(overrides: Record<string, string> = {}) {
  ctx = await makeApp(overrides);
  admin = await ctx.adminToken();
  shirt = await seedProduct(ctx, { name: 'Shirt' }, [
    { sku: 'SHIRT-M', price_amount: 2500, stock_on_hand: 5 },
    { sku: 'SHIRT-L', price_amount: 2700, stock_on_hand: 1 },
  ]);
  mug = await seedProduct(ctx, { name: 'Mug' }, [{ sku: 'MUG', price_amount: 999, stock_on_hand: 50 }]);
}
afterEach(async () => ctx.close());

const guestCart = async () => {
  const res = await ctx.req({ method: 'POST', url: '/v1/carts' });
  expect(res.status).toBe(201);
  return { id: res.body.cart.id as string, token: res.body.cart_token as string };
};

const add = (cart: { id: string; token?: string }, variant_id: string, quantity?: number, token?: string) =>
  ctx.req({ method: 'POST', url: `/v1/carts/${cart.id}/items`, cartToken: cart.token, token, payload: { variant_id, quantity } });

describe('guest carts', () => {
  beforeEach(() => setup({ TAX_RATE_BPS: '2000' }));

  it('creates an empty cart with a one-time secret token', async () => {
    const res = await ctx.req({ method: 'POST', url: '/v1/carts' });
    expect(res.body.cart).toMatchObject({ lines: [], item_count: 0, checkout_ready: false, currency: 'usd' });
    expect(res.body.cart_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = ctx.db.prepare('SELECT token_hash FROM carts WHERE id = ?').get(res.body.cart.id) as { token_hash: string };
    expect(stored.token_hash).not.toContain(res.body.cart_token);
  });

  it('adds, increments, sets and removes lines with server-side totals and tax', async () => {
    const cart = await guestCart();
    const m = shirt.variants[0].id;
    await add(cart, m, 2);
    await add(cart, mug.variants[0].id);
    const inc = await add(cart, m, 1);
    expect(inc.status).toBe(201);
    expect(inc.body.cart.lines.map((l: any) => [l.sku, l.quantity, l.line_total])).toEqual([
      ['SHIRT-M', 3, 7500],
      ['MUG', 1, 999],
    ]);
    expect(inc.body.cart.totals).toEqual({ subtotal: 8499, tax: 1700, total: 10199, tax_rate_bps: 2000 }); // 1699.8 -> 1700
    expect(inc.body.cart.item_count).toBe(4);
    expect(inc.body.cart.checkout_ready).toBe(true);

    const set = await ctx.req({ method: 'PUT', url: `/v1/carts/${cart.id}/items/${m}`, cartToken: cart.token, payload: { quantity: 1 } });
    expect(set.body.cart.lines[0].quantity).toBe(1);
    const zero = await ctx.req({ method: 'PUT', url: `/v1/carts/${cart.id}/items/${m}`, cartToken: cart.token, payload: { quantity: 0 } });
    expect(zero.body.cart.lines.map((l: any) => l.sku)).toEqual(['MUG']);
    const del = await ctx.req({ method: 'DELETE', url: `/v1/carts/${cart.id}/items/${mug.variants[0].id}`, cartToken: cart.token });
    expect(del.body.cart.lines).toEqual([]);
    const again = await ctx.req({ method: 'DELETE', url: `/v1/carts/${cart.id}/items/${mug.variants[0].id}`, cartToken: cart.token });
    expect(again.status).toBe(404);
  });

  it('refuses quantities beyond available stock, counting what is already in the cart', async () => {
    const cart = await guestCart();
    const l = shirt.variants[1].id; // stock 1
    expect((await add(cart, l, 1)).status).toBe(201);
    const over = await add(cart, l, 1);
    expect([over.status, over.body.error.code, over.body.error.details]).toEqual([409, 'insufficient_stock', { variant_id: l, available: 1 }]);
    ctx.db.prepare('UPDATE variants SET stock_reserved = 4 WHERE id = ?').run(shirt.variants[0].id);
    const reserved = await add(cart, shirt.variants[0].id, 2);
    expect(reserved.body.error.details.available).toBe(1);
  });

  it('rejects unknown, inactive and unpublished variants the same way', async () => {
    const cart = await guestCart();
    const draft = (await ctx.req({ method: 'POST', url: '/v1/admin/products', token: admin, payload: { name: 'Draft', variants: [{ sku: 'D-1', title: 'x', price_amount: 1 }] } })).body;
    await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${mug.variants[0].id}`, token: admin, payload: { is_active: false } });
    for (const id of ['var_nope', draft.variants[0].id, mug.variants[0].id]) {
      const res = await add(cart, id);
      expect([res.status, res.body.error.message]).toEqual([404, 'Variant not found']);
    }
  });

  it('validates quantities', async () => {
    const cart = await guestCart();
    for (const quantity of [0, -1, 1.5, 1000]) {
      expect((await add(cart, mug.variants[0].id, quantity)).status).toBe(400);
    }
  });

  it('hides carts from anyone without the token or owner session', async () => {
    const cart = await guestCart();
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}` })).status).toBe(404);
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: 'wrong' })).status).toBe(404);
    expect((await ctx.req({ method: 'GET', url: '/v1/carts/cart_missing', cartToken: cart.token })).status).toBe(404);
    const other = await guestCart();
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: other.token })).status).toBe(404);
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token })).status).toBe(200);
  });

  it('expires idle carts and slides expiry on every change', async () => {
    const cart = await guestCart();
    const hours = (h: number) => h * 3_600_000;
    ctx.clock.advance(hours(71));
    expect((await add(cart, mug.variants[0].id)).status).toBe(201); // extends expiry by 72h from now
    ctx.clock.advance(hours(71));
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token })).status).toBe(200);
    ctx.clock.advance(hours(2));
    const expired = await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token });
    expect([expired.status, expired.body.error.code]).toEqual([409, 'cart_expired']);
  });

  it('flags lines that went out of stock or off sale and reprices live', async () => {
    const cart = await guestCart();
    await add(cart, shirt.variants[0].id, 3);
    await add(cart, mug.variants[0].id, 2);
    await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${shirt.variants[0].id}`, token: admin, payload: { stock_on_hand: 2 } });
    await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${mug.variants[0].id}`, token: admin, payload: { price_amount: 1099 } });
    let view = (await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token })).body.cart;
    expect(view.lines.map((l: any) => [l.sku, l.issue, l.unit_amount])).toEqual([
      ['SHIRT-M', 'insufficient_stock', 2500],
      ['MUG', null, 1099],
    ]);
    expect(view.totals.subtotal).toBe(2198); // problem lines are excluded from totals
    expect(view.checkout_ready).toBe(false);

    await ctx.req({ method: 'DELETE', url: `/v1/admin/products/${mug.id}`, token: admin });
    view = (await ctx.req({ method: 'GET', url: `/v1/carts/${cart.id}`, cartToken: cart.token })).body.cart;
    expect(view.lines[1].issue).toBe('unavailable');
    expect(view.totals.subtotal).toBe(0);
  });

  it('caps the number of distinct lines', async () => {
    await ctx.close();
    await setup({ MAX_CART_LINES: '2' });
    const cart = await guestCart();
    await add(cart, shirt.variants[0].id);
    await add(cart, shirt.variants[1].id);
    expect((await add(cart, mug.variants[0].id)).body.error.code).toBe('cart_full');
    expect((await add(cart, shirt.variants[0].id)).status).toBe(201); // existing line still editable
  });
});

describe('customer carts', () => {
  beforeEach(() => setup());

  it('keeps exactly one open cart per customer', async () => {
    const { token } = await ctx.customer();
    const a = await ctx.req({ method: 'GET', url: '/v1/me/cart', token });
    const b = await ctx.req({ method: 'POST', url: '/v1/carts', token });
    expect(b.status).toBe(200);
    expect(b.body.cart_token).toBeUndefined();
    expect(b.body.cart.id).toBe(a.body.cart.id);
    expect((await add({ id: a.body.cart.id }, mug.variants[0].id, 2, token)).status).toBe(201);

    const other = await ctx.customer();
    expect((await ctx.req({ method: 'GET', url: `/v1/carts/${a.body.cart.id}`, token: other.token })).status).toBe(404);
  });

  it('empties and renews an expired customer cart', async () => {
    const { token: first } = await ctx.customer('renew@example.com');
    const cart = (await ctx.req({ method: 'GET', url: '/v1/me/cart', token: first })).body.cart;
    await add({ id: cart.id }, mug.variants[0].id, 1, first);
    ctx.clock.advance(73 * 3_600_000); // the 12h access token has expired too: log in again
    const login = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'renew@example.com', password: 'customer-password-1' } });
    const token = login.body.access_token;
    const renewed = (await ctx.req({ method: 'GET', url: '/v1/me/cart', token })).body.cart;
    expect(renewed.id).toBe(cart.id);
    expect(renewed.lines).toEqual([]);
  });

  it('merges a guest cart after login, clamping to stock and dropping dead lines', async () => {
    const { token } = await ctx.customer();
    const mine = (await ctx.req({ method: 'GET', url: '/v1/me/cart', token })).body.cart;
    await add({ id: mine.id }, shirt.variants[0].id, 4, token);

    const guest = await guestCart();
    await add(guest, shirt.variants[0].id, 3); // 4 + 3 > stock 5 -> clamped to 5
    await add(guest, mug.variants[0].id, 2);
    await add(guest, shirt.variants[1].id, 1);
    await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${shirt.variants[1].id}`, token: admin, payload: { is_active: false } });

    const merged = await ctx.req({ method: 'POST', url: `/v1/carts/${guest.id}/merge`, token, cartToken: guest.token });
    expect(merged.status).toBe(200);
    expect(merged.body.cart.id).toBe(mine.id);
    expect(merged.body.cart.lines.map((l: any) => [l.sku, l.quantity])).toEqual([
      ['SHIRT-M', 5],
      ['MUG', 2],
    ]);
    expect(merged.body.clamped_variant_ids).toEqual([shirt.variants[0].id]);
    expect(merged.body.dropped_variant_ids).toEqual([shirt.variants[1].id]);

    // The guest cart is closed and cannot be merged or edited again.
    const again = await ctx.req({ method: 'POST', url: `/v1/carts/${guest.id}/merge`, token, cartToken: guest.token });
    expect([again.status, again.body.error.code]).toEqual([409, 'cart_closed']);
  });

  it('requires both a session and the guest token to merge', async () => {
    const guest = await guestCart();
    expect((await ctx.req({ method: 'POST', url: `/v1/carts/${guest.id}/merge`, cartToken: guest.token })).status).toBe(401);
    const { token } = await ctx.customer();
    const noToken = await ctx.req({ method: 'POST', url: `/v1/carts/${guest.id}/merge`, token });
    expect(noToken.body.error.code).toBe('cart_token_required');
  });
});
