import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { notFound } from '../../lib/errors.js';
import type { OrderService } from '../orders/service.js';
import type { DevGateway } from '../payments/dev-gateway.js';

/**
 * Only registered when the DevGateway is active. "Paying" runs the exact code path of a verified
 * `checkout.session.completed` webhook (de-duplication, amount check, stock commit).
 */
export async function devRoutes(app: FastifyInstance, opts: { gateway: DevGateway; orders: OrderService }) {
  const { gateway, orders } = opts;

  function load(id: string) {
    const session = gateway.session(id);
    const order = session ? orders.getBySessionId(id) : undefined;
    if (!session || !order) throw notFound('Payment session');
    return { session, order };
  }

  app.get<{ Params: { id: string } }>('/dev/sessions/:id', async (req) => {
    const { session, order } = load(req.params.id);
    return {
      session_id: session.id,
      order_number: order.number,
      status: order.status,
      currency: order.currency,
      totals: { subtotal: order.subtotal, tax: order.tax, total: order.total },
      lines: orders.items(order.id).map((i) => ({ name: i.product_name, title: i.title, quantity: i.quantity, line_total: i.line_total })),
      success_url: session.successUrl,
      cancel_url: session.cancelUrl,
    };
  });

  app.post<{ Params: { id: string } }>('/dev/sessions/:id/pay', async (req) => {
    const { session, order } = load(req.params.id);
    const result = orders.handleStripeEvent({
      id: `evt_test_dev_${randomBytes(8).toString('hex')}`,
      type: 'checkout.session.completed',
      livemode: false,
      data: {
        object: {
          id: session.id,
          object: 'checkout.session',
          payment_status: 'paid',
          status: 'complete',
          amount_total: order.total,
          currency: order.currency,
          client_reference_id: order.id,
          metadata: { order_id: order.id },
          payment_intent: `pi_test_dev_${randomBytes(8).toString('hex')}`,
        },
      },
    });
    return { outcome: result.outcome, redirect_url: session.successUrl };
  });
}
