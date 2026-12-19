import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { badRequest } from '../../lib/errors.js';
import { parse } from '../../lib/validation.js';
import { requireAdmin, requireUser } from '../auth/routes.js';
import type { OrderService } from './service.js';

export const CheckoutBody = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    success_url: z.string().url().max(2000).optional(),
    cancel_url: z.string().url().max(2000).optional(),
  })
  .strict();

const Status = z.enum(['pending_payment', 'paid', 'fulfilled', 'cancelled', 'expired', 'refunded']);
export const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(500).optional(),
});
export const AdminListQuery = ListQuery.extend({
  status: Status.optional(),
  email: z.string().trim().max(254).optional(),
});

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_\-:.]{8,255}$/;
const ORDER_TOKEN_HEADER = 'x-order-token';

function idempotencyKey(req: FastifyRequest): string {
  const raw = req.headers['idempotency-key'];
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY_RE.test(raw)) {
    throw badRequest(
      'idempotency_key_required',
      'Send an Idempotency-Key header (8–255 chars of letters, digits, _ - : .), e.g. a UUID generated per checkout attempt',
    );
  }
  return raw;
}

export async function orderRoutes(app: FastifyInstance, opts: { orders: OrderService }) {
  const { orders } = opts;

  app.post<{ Params: { id: string } }>('/carts/:id/checkout', async (req, reply) => {
    const key = idempotencyKey(req);
    const body = parse(CheckoutBody, req.body);
    const rawToken = req.headers['x-cart-token'];
    const result = await orders.checkout(
      req.params.id,
      { userId: req.auth?.sub ?? null, token: typeof rawToken === 'string' ? rawToken : null },
      body,
      key,
    );
    if (result.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(result.status).send(result.body);
  });

  app.get('/me/orders', async (req) => {
    const user = requireUser(req);
    const q = parse(ListQuery, req.query);
    const page = orders.list({ ...q, userId: user.sub });
    return { data: page.rows.map((o) => orders.view(o, 'customer')), next_cursor: page.next_cursor };
  });

  app.get<{ Params: { id: string } }>('/orders/:id', async (req) => {
    const raw = req.headers[ORDER_TOKEN_HEADER];
    const isAdmin = req.auth?.role === 'admin';
    const order = orders.resolveForViewer(req.params.id, {
      userId: req.auth?.sub ?? null,
      isAdmin,
      orderToken: typeof raw === 'string' ? raw : null,
    });
    return { order: orders.view(order, isAdmin ? 'admin' : 'customer') };
  });

  app.register(async (admin) => {
    admin.addHook('preHandler', async (req) => {
      requireAdmin(req);
    });

    admin.get('/admin/orders', async (req) => {
      const q = parse(AdminListQuery, req.query);
      const page = orders.list(q);
      return { data: page.rows.map((o) => orders.view(o, 'admin')), next_cursor: page.next_cursor };
    });

    admin.get<{ Params: { id: string } }>('/admin/orders/:id', async (req) => ({
      order: orders.view(orders.require(req.params.id), 'admin'),
    }));

    admin.post<{ Params: { id: string } }>('/admin/orders/:id/fulfil', async (req) => ({
      order: orders.view(orders.fulfil(req.params.id), 'admin'),
    }));

    admin.post<{ Params: { id: string } }>('/admin/orders/:id/cancel', async (req) => ({
      order: orders.view(await orders.cancel(req.params.id), 'admin'),
    }));
  });
}
