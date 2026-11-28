import type { FastifyInstance } from 'fastify';
import { AppError } from '../../lib/errors.js';
import type { OrderService, StripeEvent } from '../orders/service.js';
import { SignatureError, verifySignature } from '../payments/signature.js';

export interface WebhookOptions {
  orders: OrderService;
  secret: string | undefined;
  toleranceSeconds: number;
  nowSeconds: () => number;
}

function asEvent(raw: unknown): StripeEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const data = e.data as Record<string, unknown> | undefined;
  if (typeof e.id !== 'string' || !e.id.startsWith('evt_') || typeof e.type !== 'string') return null;
  if (!data || typeof data.object !== 'object' || data.object === null) return null;
  return { id: e.id, type: e.type, livemode: e.livemode === true, data: { object: data.object as Record<string, unknown> } };
}

/**
 * POST /webhooks/stripe. Lives in its own plugin so the raw-body parser applies to this route only:
 * the signature covers the exact bytes Stripe sent, so the body must not be re-serialised.
 */
export async function stripeWebhookRoutes(app: FastifyInstance, opts: WebhookOptions) {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 512 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/webhooks/stripe', async (req, reply) => {
    if (!opts.secret) throw new AppError(503, 'webhooks_unavailable', 'Stripe webhooks are not configured on this server');
    const raw = req.body;
    if (!Buffer.isBuffer(raw)) throw new AppError(400, 'invalid_payload', 'Expected a raw request body');
    const header = req.headers['stripe-signature'];
    try {
      verifySignature(raw, typeof header === 'string' ? header : undefined, opts.secret, {
        nowSeconds: opts.nowSeconds(),
        toleranceSeconds: opts.toleranceSeconds,
      });
    } catch (err) {
      if (err instanceof SignatureError) throw new AppError(400, 'invalid_signature', err.message, { reason: err.reason });
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new AppError(400, 'invalid_payload', 'Body is not valid JSON');
    }
    const event = asEvent(parsed);
    if (!event) throw new AppError(400, 'invalid_payload', 'Body is not a Stripe event');

    // This deployment is test-mode only. A live event means a misrouted endpoint: never act on it.
    if (event.livemode) {
      req.log.warn({ event_id: event.id, type: event.type }, 'ignored live-mode Stripe event');
      return reply.code(200).send({ received: true, ignored: 'livemode' });
    }

    try {
      const result = opts.orders.handleStripeEvent(event);
      req.log.info({ event_id: event.id, type: event.type, ...result }, 'stripe event');
      return { received: true, duplicate: result.duplicate, outcome: result.outcome };
    } catch (err) {
      opts.orders.recordEventFailure(event, (err as Error).message);
      req.log.error({ err, event_id: event.id }, 'stripe event failed; Stripe will retry');
      throw new AppError(500, 'webhook_processing_failed', 'Event could not be processed');
    }
  });
}
