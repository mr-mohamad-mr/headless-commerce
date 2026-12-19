import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest } from '../../lib/errors.js';
import { parse } from '../../lib/validation.js';
import { requireUser } from '../auth/routes.js';
import type { CartService } from './service.js';
import { MAX_LINE_QUANTITY } from './service.js';

export const AddBody = z.object({
  variant_id: z.string().min(1).max(64),
  quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).default(1),
});
export const SetBody = z.object({ quantity: z.number().int().min(0).max(MAX_LINE_QUANTITY) });

const CART_TOKEN_HEADER = 'x-cart-token';

function access(req: FastifyRequest) {
  const raw = req.headers[CART_TOKEN_HEADER];
  return { userId: req.auth?.sub ?? null, token: typeof raw === 'string' ? raw : null };
}

export async function cartRoutes(app: FastifyInstance, opts: { carts: CartService }) {
  const { carts } = opts;

  /** Guests get a new cart + secret token; signed-in customers get their own open cart. */
  app.post('/carts', async (req, reply) => {
    if (req.auth) return reply.code(200).send({ cart: carts.view(carts.userCart(req.auth.sub)) });
    const { cart, token } = carts.createGuestCart();
    return reply.code(201).send({ cart: carts.view(cart), cart_token: token });
  });

  app.get('/me/cart', async (req) => ({ cart: carts.view(carts.userCart(requireUser(req).sub)) }));

  app.get<{ Params: { id: string } }>('/carts/:id', async (req) => ({
    cart: carts.view(carts.resolve(req.params.id, access(req))),
  }));

  app.post<{ Params: { id: string } }>('/carts/:id/items', async (req, reply) => {
    const cart = carts.resolve(req.params.id, access(req));
    const body = parse(AddBody, req.body);
    carts.addItem(cart, body.variant_id, body.quantity);
    return reply.code(201).send({ cart: carts.view(carts.reload(cart)) });
  });

  app.put<{ Params: { id: string; variantId: string } }>('/carts/:id/items/:variantId', async (req) => {
    const cart = carts.resolve(req.params.id, access(req));
    const body = parse(SetBody, req.body);
    carts.setQuantity(cart, req.params.variantId, body.quantity);
    return { cart: carts.view(carts.reload(cart)) };
  });

  app.delete<{ Params: { id: string; variantId: string } }>('/carts/:id/items/:variantId', async (req) => {
    const cart = carts.resolve(req.params.id, access(req));
    carts.removeItem(cart, req.params.variantId);
    return { cart: carts.view(carts.reload(cart)) };
  });

  /** After login: POST /carts/{guestCartId}/merge with the guest token header and a bearer token. */
  app.post<{ Params: { id: string } }>('/carts/:id/merge', async (req) => {
    const user = requireUser(req);
    const { token } = access(req);
    if (!token) throw badRequest('cart_token_required', `The ${CART_TOKEN_HEADER} header is required to merge a guest cart`);
    const guest = carts.resolve(req.params.id, { token });
    const result = carts.mergeGuestCart(guest, user.sub);
    return { cart: carts.view(result.cart), dropped_variant_ids: result.dropped, clamped_variant_ids: result.clamped };
  });
}
