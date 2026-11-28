import type { CheckoutSession, CreateSessionInput, PaymentGateway } from '../src/modules/payments/gateway.js';
import { PaymentProviderError } from '../src/modules/payments/gateway.js';
import { signatureHeader } from '../src/modules/payments/signature.js';

export const WEBHOOK_SECRET = 'whsec_test_secret_for_unit_tests';

/** In-memory stand-in for Stripe: records every call, honours idempotency keys, can be told to fail. */
export class FakeGateway implements PaymentGateway {
  sessions = new Map<string, CreateSessionInput & CheckoutSession>();
  byKey = new Map<string, CheckoutSession>();
  createCalls: CreateSessionInput[] = [];
  expired: string[] = [];
  refunds: { paymentIntentId: string; idempotencyKey: string }[] = [];
  failNextCreate = false;
  failNextRefund = false;
  private n = 0;

  async createCheckoutSession(input: CreateSessionInput): Promise<CheckoutSession> {
    this.createCalls.push(input);
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new PaymentProviderError('Simulated Stripe outage', 500);
    }
    const prior = this.byKey.get(input.idempotencyKey);
    if (prior) return prior;
    const id = `cs_test_${++this.n}`;
    const session = { id, url: `https://checkout.stripe.test/c/pay/${id}` };
    this.sessions.set(id, { ...input, ...session });
    this.byKey.set(input.idempotencyKey, session);
    return session;
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    this.expired.push(sessionId);
  }

  async refund(paymentIntentId: string, idempotencyKey: string) {
    if (this.failNextRefund) {
      this.failNextRefund = false;
      throw new PaymentProviderError('Simulated refund failure', 500);
    }
    this.refunds.push({ paymentIntentId, idempotencyKey });
    return { id: `re_test_${this.refunds.length}`, status: 'succeeded' };
  }
}

let evt = 0;
export function stripeEvent(type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: `evt_test_${++evt}_${Math.random().toString(36).slice(2, 8)}`, object: 'event', type, livemode: false, data: { object }, ...extra };
}

/** A completed, paid Checkout Session event for the given session. */
export function sessionCompleted(session: { id: string; orderId: string; total: number; currency?: string }, overrides: Record<string, unknown> = {}) {
  return stripeEvent('checkout.session.completed', {
    id: session.id,
    object: 'checkout.session',
    payment_status: 'paid',
    status: 'complete',
    amount_total: session.total,
    currency: session.currency ?? 'usd',
    client_reference_id: session.orderId,
    metadata: { order_id: session.orderId },
    payment_intent: `pi_test_${session.id}`,
    ...overrides,
  });
}

export function signed(payload: unknown, nowMs: number, secret = WEBHOOK_SECRET) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return { body, header: signatureHeader(body, secret, Math.floor(nowMs / 1000)) };
}
