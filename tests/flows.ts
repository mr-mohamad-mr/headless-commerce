import { expect } from 'vitest';
import type { TestCtx } from './helpers.js';

let keyN = 0;
export const newKey = () => `test-key-${++keyN}-${Math.random().toString(36).slice(2, 10)}`;

export async function guestCartWith(ctx: TestCtx, lines: Array<[variantId: string, quantity: number]>) {
  const res = await ctx.req({ method: 'POST', url: '/v1/carts' });
  const cart = { id: res.body.cart.id as string, token: res.body.cart_token as string };
  for (const [variant_id, quantity] of lines) {
    const add = await ctx.req({ method: 'POST', url: `/v1/carts/${cart.id}/items`, cartToken: cart.token, payload: { variant_id, quantity } });
    expect(add.status).toBe(201);
  }
  return cart;
}

export function checkout(ctx: TestCtx, cart: { id: string; token?: string }, payload: Record<string, unknown> = { email: 'guest@example.com' }, opts: { key?: string | null; token?: string } = {}) {
  const key = opts.key === undefined ? newKey() : opts.key;
  return ctx.req({
    method: 'POST',
    url: `/v1/carts/${cart.id}/checkout`,
    cartToken: cart.token,
    token: opts.token,
    headers: key ? { 'idempotency-key': key } : {},
    payload,
  });
}

/** Guest cart → pending order. Returns the order, its guest token and the fake Stripe session id. */
export async function pendingOrder(ctx: TestCtx, lines: Array<[string, number]>) {
  const cart = await guestCartWith(ctx, lines);
  const res = await checkout(ctx, cart);
  expect(res.status).toBe(201);
  const order = res.body.order;
  const sessionId = ctx.db.prepare('SELECT stripe_checkout_session_id AS s FROM orders WHERE id = ?').get(order.id) as { s: string };
  return { cart, order, orderToken: res.body.order_token as string, sessionId: sessionId.s, body: res.body };
}

export function stock(ctx: TestCtx, variantId: string) {
  return ctx.db.prepare('SELECT stock_on_hand AS on_hand, stock_reserved AS reserved FROM variants WHERE id = ?').get(variantId) as {
    on_hand: number;
    reserved: number;
  };
}

export function orderRow(ctx: TestCtx, id: string) {
  return ctx.db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as Record<string, any>;
}
