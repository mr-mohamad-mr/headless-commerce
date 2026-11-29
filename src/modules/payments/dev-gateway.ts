import { randomBytes } from 'node:crypto';
import type { CheckoutSession, CreateSessionInput, PaymentGateway } from './gateway.js';

export const DEV_SESSION_PREFIX = 'cs_test_dev_';

export interface DevSession {
  id: string;
  orderId: string;
  successUrl: string;
  cancelUrl: string;
}

/**
 * Local payment simulator for demos without a Stripe account. Checkout opens
 * `/shop/dev-pay.html?session=…` where the shopper "pays"; the dev routes then feed the same
 * order logic a verified Stripe webhook would. It never touches the network and is only wired up
 * when ENABLE_DEV_GATEWAY=true (the config refuses that in production or alongside a Stripe key).
 * Sessions live in memory: restarting the server forgets unpaid dev sessions, which is fine for a demo.
 */
export class DevGateway implements PaymentGateway {
  private readonly sessions = new Map<string, DevSession>();
  private readonly byKey = new Map<string, CheckoutSession>();
  private refunds = 0;

  constructor(private readonly baseUrl: string) {}

  async createCheckoutSession(input: CreateSessionInput): Promise<CheckoutSession> {
    const prior = this.byKey.get(input.idempotencyKey);
    if (prior) return prior;
    const id = `${DEV_SESSION_PREFIX}${randomBytes(12).toString('hex')}`;
    const session = { id, url: `${this.baseUrl.replace(/\/$/, '')}/shop/dev-pay.html?session=${id}` };
    this.sessions.set(id, {
      id,
      orderId: input.orderId,
      successUrl: input.successUrl.replaceAll('{CHECKOUT_SESSION_ID}', id),
      cancelUrl: input.cancelUrl,
    });
    this.byKey.set(input.idempotencyKey, session);
    return session;
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async refund(_paymentIntentId: string, _idempotencyKey: string) {
    return { id: `re_test_dev_${++this.refunds}`, status: 'succeeded' };
  }

  session(id: string): DevSession | undefined {
    return this.sessions.get(id);
  }
}
