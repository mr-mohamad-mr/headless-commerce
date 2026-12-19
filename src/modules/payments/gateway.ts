/**
 * The only place that talks to a payment provider. Services depend on this interface, so tests
 * use an in-memory fake and never touch the network.
 */

export interface CheckoutLine {
  name: string;
  unit_amount: number;
  quantity: number;
}

export interface CreateSessionInput {
  orderId: string;
  orderNumber: string;
  currency: string;
  email: string;
  lines: CheckoutLine[];
  successUrl: string;
  cancelUrl: string;
  /** Unix seconds; Stripe accepts 30 minutes to 24 hours from now. */
  expiresAt: number;
  /** Provider-side idempotency key so a retried request never opens a second session. */
  idempotencyKey: string;
}

export interface CheckoutSession {
  id: string;
  url: string;
}

export interface PaymentGateway {
  createCheckoutSession(input: CreateSessionInput): Promise<CheckoutSession>;
  /** Stops a session from being paid; resolves even if it had already expired. */
  expireCheckoutSession(sessionId: string): Promise<void>;
  /** Full refund of a payment intent. */
  refund(paymentIntentId: string, idempotencyKey: string): Promise<{ id: string; status: string }>;
}

export class PaymentProviderError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly providerCode?: string,
  ) {
    super(message);
    this.name = 'PaymentProviderError';
  }
}

export const TEST_KEY_RE = /^(sk|rk)_test_[A-Za-z0-9_]+$/;

/** Flattens nested params into Stripe's form encoding: a[b][0][c]=v. */
export function formEncode(params: Record<string, unknown>): string {
  const out = new URLSearchParams();
  const walk = (value: unknown, key: string) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${key}[${i}]`));
    else if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, `${key}[${k}]`);
    } else out.append(key, String(value));
  };
  for (const [k, v] of Object.entries(params)) walk(v, k);
  return out.toString();
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  json(): Promise<unknown>;
}>;

/** The API version this client and its tests were written against. */
export const DEFAULT_STRIPE_API_VERSION = '2024-06-20';

/**
 * Minimal Stripe REST client over fetch (no SDK dependency). Refuses anything but a TEST key, so
 * even a misconfigured deployment cannot charge a real card.
 */
export class StripeGateway implements PaymentGateway {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly secretKey: string,
    private readonly apiBase = 'https://api.stripe.com',
    fetchImpl?: FetchLike,
    /** Pinned so Stripe changes can't alter behaviour silently; see STRIPE_API_VERSION. */
    private readonly apiVersion = DEFAULT_STRIPE_API_VERSION,
  ) {
    if (!TEST_KEY_RE.test(secretKey)) throw new Error('StripeGateway only accepts test-mode keys (sk_test_… / rk_test_…)');
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async call<T>(path: string, params: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
      'stripe-version': this.apiVersion,
    };
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(`${this.apiBase.replace(/\/$/, '')}${path}`, { method: 'POST', headers, body: formEncode(params) });
    } catch (err) {
      throw new PaymentProviderError(`Stripe request failed: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string } } & T;
    if (res.status >= 400) {
      throw new PaymentProviderError(body.error?.message ?? `Stripe returned ${res.status}`, res.status, body.error?.code);
    }
    return body;
  }

  async createCheckoutSession(input: CreateSessionInput): Promise<CheckoutSession> {
    const session = await this.call<{ id: string; url: string; livemode?: boolean }>(
      '/v1/checkout/sessions',
      {
        mode: 'payment',
        customer_email: input.email,
        client_reference_id: input.orderId,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        expires_at: input.expiresAt,
        metadata: { order_id: input.orderId, order_number: input.orderNumber },
        payment_intent_data: { metadata: { order_id: input.orderId, order_number: input.orderNumber } },
        line_items: input.lines.map((l) => ({
          quantity: l.quantity,
          price_data: { currency: input.currency, unit_amount: l.unit_amount, product_data: { name: l.name } },
        })),
      },
      input.idempotencyKey,
    );
    if (session.livemode) throw new PaymentProviderError('Refusing a live-mode session');
    return { id: session.id, url: session.url };
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    try {
      await this.call(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {});
    } catch (err) {
      // Already expired or completed: nothing to stop. Anything else is a real failure.
      if (err instanceof PaymentProviderError && err.status === 400) return;
      throw err;
    }
  }

  async refund(paymentIntentId: string, idempotencyKey: string) {
    const r = await this.call<{ id: string; status: string }>('/v1/refunds', { payment_intent: paymentIntentId }, idempotencyKey);
    return { id: r.id, status: r.status };
  }
}
