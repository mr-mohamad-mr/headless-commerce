import { describe, expect, it } from 'vitest';
import { formEncode, PaymentProviderError, StripeGateway } from '../src/modules/payments/gateway.js';
import { computeSignature, parseSignatureHeader, SignatureError, signatureHeader, verifySignature } from '../src/modules/payments/signature.js';

const SECRET = 'whsec_unit';
const NOW = 1_800_000_000;
const opts = { nowSeconds: NOW, toleranceSeconds: 300 };
const body = '{"id":"evt_1","type":"checkout.session.completed"}';

const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof SignatureError ? e.reason : `other: ${(e as Error).message}`;
  }
  return 'ok';
};

describe('webhook signature verification', () => {
  it('accepts a correct signature over the exact raw bytes', () => {
    expect(reason(() => verifySignature(Buffer.from(body), signatureHeader(body, SECRET, NOW), SECRET, opts))).toBe('ok');
  });

  it('rejects a wrong secret, a tampered body and a missing or malformed header', () => {
    const header = signatureHeader(body, SECRET, NOW);
    expect(reason(() => verifySignature(body, header, 'whsec_other', opts))).toBe('no_matching_signature');
    expect(reason(() => verifySignature(body.replace('completed', 'expired'), header, SECRET, opts))).toBe('no_matching_signature');
    expect(reason(() => verifySignature(` ${body}`, header, SECRET, opts))).toBe('no_matching_signature'); // re-serialised JSON fails
    expect(reason(() => verifySignature(body, undefined, SECRET, opts))).toBe('missing_header');
    expect(reason(() => verifySignature(body, 'garbage', SECRET, opts))).toBe('malformed_header');
    expect(reason(() => verifySignature(body, `t=${NOW}`, SECRET, opts))).toBe('malformed_header');
    expect(reason(() => verifySignature(body, `t=${NOW},v0=${computeSignature(body, NOW, SECRET)}`, SECRET, opts))).toBe('malformed_header');
  });

  it('rejects timestamps outside the tolerance in either direction (replay protection)', () => {
    expect(reason(() => verifySignature(body, signatureHeader(body, SECRET, NOW - 301), SECRET, opts))).toBe('timestamp_out_of_tolerance');
    expect(reason(() => verifySignature(body, signatureHeader(body, SECRET, NOW + 301), SECRET, opts))).toBe('timestamp_out_of_tolerance');
    expect(reason(() => verifySignature(body, signatureHeader(body, SECRET, NOW - 300), SECRET, opts))).toBe('ok');
  });

  it('accepts any of several v1 signatures, as sent while a secret is being rolled', () => {
    const oldSig = computeSignature(body, NOW, 'whsec_old');
    const newSig = computeSignature(body, NOW, SECRET);
    expect(reason(() => verifySignature(body, `t=${NOW},v1=${oldSig},v1=${newSig}`, SECRET, opts))).toBe('ok');
    expect(reason(() => verifySignature(body, `t=${NOW},v1=${oldSig}`, SECRET, opts))).toBe('no_matching_signature');
  });
});

describe('Stripe-Signature header parsing', () => {
  const sig = 'a'.repeat(64);

  it('collects every v1 value, ignores v0 and unknown keys, and trims whitespace', () => {
    const parsed = parseSignatureHeader(`t=${NOW}, v1=${sig} ,v0=${'b'.repeat(64)},foo=bar`);
    expect(parsed).toEqual({ timestamp: NOW, signatures: [sig] });
  });

  it('lower-cases hex so an upper-case signature still verifies', () => {
    const upper = computeSignature(body, NOW, SECRET).toUpperCase();
    expect(parseSignatureHeader(`t=${NOW},v1=${upper}`).signatures).toEqual([upper.toLowerCase()]);
    expect(reason(() => verifySignature(body, `t=${NOW},v1=${upper}`, SECRET, opts))).toBe('ok');
  });

  it('rejects a non-numeric, signed or oversized timestamp and non-hex or short signatures', () => {
    expect(reason(() => parseSignatureHeader(`t=abc,v1=${sig}`))).toBe('malformed_header');
    expect(reason(() => parseSignatureHeader(`t=-5,v1=${sig}`))).toBe('malformed_header');
    expect(reason(() => parseSignatureHeader(`t=${'9'.repeat(13)},v1=${sig}`))).toBe('malformed_header');
    expect(reason(() => parseSignatureHeader(`t=${NOW},v1=${'z'.repeat(64)}`))).toBe('malformed_header');
    expect(reason(() => parseSignatureHeader(`t=${NOW},v1=${'a'.repeat(63)}`))).toBe('malformed_header');
    expect(reason(() => parseSignatureHeader(`=x,t=${NOW}`))).toBe('malformed_header');
  });

  it('does not let a bad v1 entry hide a valid one', () => {
    const good = computeSignature(body, NOW, SECRET);
    expect(reason(() => verifySignature(body, `t=${NOW},v1=nothex,v1=${good}`, SECRET, opts))).toBe('ok');
  });
});

describe('Stripe gateway (fetch mocked, no network)', () => {
  type Call = { url: string; init: { method: string; headers: Record<string, string>; body?: string } };
  const mockFetch = (responses: Array<{ status: number; body: unknown }>) => {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init: Call['init']) => {
      calls.push({ url, init });
      const r = responses.shift() ?? { status: 200, body: {} };
      return { status: r.status, json: async () => r.body };
    };
    return { calls, fetchImpl };
  };

  it('refuses live keys at construction', () => {
    expect(() => new StripeGateway('sk_live_abc')).toThrow(/test-mode/);
    expect(() => new StripeGateway('rk_live_abc')).toThrow(/test-mode/);
    expect(() => new StripeGateway('sk_test_abc', 'https://api.stripe.com', async () => ({ status: 200, json: async () => ({}) }))).not.toThrow();
  });

  it('form-encodes nested params the way Stripe expects', () => {
    const encoded = decodeURIComponent(formEncode({ a: 1, m: { k: 'v' }, l: [{ q: 2, p: { c: 'usd' } }], skip: undefined }));
    expect(encoded).toBe('a=1&m[k]=v&l[0][q]=2&l[0][p][c]=usd');
  });

  it('sends the configured Stripe-Version, so an API upgrade is a config change that can be tested first', async () => {
    const { calls, fetchImpl } = mockFetch([{ status: 200, body: { id: 'cs_test_2', url: 'https://checkout.stripe.com/c/pay/cs_test_2' } }]);
    const gw = new StripeGateway('rk_test_1', undefined, fetchImpl, '2026-12-16.endive');
    await gw.expireCheckoutSession('cs_test_2');
    expect(calls[0]!.init.headers['stripe-version']).toBe('2026-12-16.endive');
  });

  it('creates a checkout session with auth, idempotency key and line items', async () => {
    const { calls, fetchImpl } = mockFetch([{ status: 200, body: { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1', livemode: false } }]);
    const gw = new StripeGateway('sk_test_123', 'http://stripe-mock:12111/', fetchImpl);
    const s = await gw.createCheckoutSession({
      orderId: 'ord_1',
      orderNumber: 'HC-000001',
      currency: 'gbp',
      email: 'a@example.com',
      lines: [{ name: 'Mug', unit_amount: 999, quantity: 2 }],
      successUrl: 'http://shop/ok?session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'http://shop/no',
      expiresAt: NOW,
      idempotencyKey: 'checkout_ord_1',
    });
    expect(s).toEqual({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    const call = calls[0]!;
    expect(call.url).toBe('http://stripe-mock:12111/v1/checkout/sessions');
    expect(call.init.headers).toMatchObject({ authorization: 'Bearer sk_test_123', 'idempotency-key': 'checkout_ord_1', 'stripe-version': '2024-06-20' });
    const params = new URLSearchParams(call.init.body);
    expect(Object.fromEntries(params)).toMatchObject({
      mode: 'payment',
      'line_items[0][price_data][currency]': 'gbp',
      'line_items[0][price_data][unit_amount]': '999',
      'line_items[0][quantity]': '2',
      'line_items[0][price_data][product_data][name]': 'Mug',
      'metadata[order_id]': 'ord_1',
      client_reference_id: 'ord_1',
      expires_at: String(NOW),
    });
  });

  it('maps Stripe errors, refuses live-mode sessions and tolerates expiring an already-closed session', async () => {
    const err = mockFetch([{ status: 402, body: { error: { message: 'Your card was declined', code: 'card_declined' } } }]);
    const gw = new StripeGateway('sk_test_1', undefined, err.fetchImpl);
    await expect(gw.refund('pi_1', 'refund_ord_1')).rejects.toMatchObject({ status: 402, providerCode: 'card_declined' });

    const live = mockFetch([{ status: 200, body: { id: 'cs_live_1', url: 'x', livemode: true } }]);
    const gw2 = new StripeGateway('sk_test_1', undefined, live.fetchImpl);
    await expect(
      gw2.createCheckoutSession({ orderId: 'o', orderNumber: 'n', currency: 'usd', email: 'e@x.io', lines: [], successUrl: 's', cancelUrl: 'c', expiresAt: 1, idempotencyKey: 'k' }),
    ).rejects.toBeInstanceOf(PaymentProviderError);

    const closed = mockFetch([{ status: 400, body: { error: { message: 'Only open sessions can be expired' } } }, { status: 500, body: {} }]);
    const gw3 = new StripeGateway('sk_test_1', undefined, closed.fetchImpl);
    await expect(gw3.expireCheckoutSession('cs_test_9')).resolves.toBeUndefined();
    await expect(gw3.expireCheckoutSession('cs_test_9')).rejects.toBeInstanceOf(PaymentProviderError);
    expect(closed.calls[0]!.url).toBe('https://api.stripe.com/v1/checkout/sessions/cs_test_9/expire');
  });

  it('wraps network failures', async () => {
    const gw = new StripeGateway('sk_test_1', undefined, async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(gw.refund('pi', 'k')).rejects.toThrow(/ECONNREFUSED/);
  });
});
