import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe webhook signatures (https://docs.stripe.com/webhooks#verify-manually):
 * header `Stripe-Signature: t=<unix>,v1=<hex hmac>[,v1=…][,v0=…]`, where each v1 is
 * HMAC-SHA256(secret, `${t}.${rawBody}`). Several v1 values appear while a secret is rolled.
 */

export type SignatureFailure = 'missing_header' | 'malformed_header' | 'timestamp_out_of_tolerance' | 'no_matching_signature';

export class SignatureError extends Error {
  constructor(public readonly reason: SignatureFailure) {
    super(`Invalid Stripe signature: ${reason}`);
    this.name = 'SignatureError';
  }
}

export function computeSignature(payload: string | Buffer, timestamp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest('hex');
}

/** Builds a header exactly like Stripe sends; used by tests and local tooling. */
export function signatureHeader(payload: string | Buffer, secret: string, timestampSeconds: number): string {
  return `t=${timestampSeconds},v1=${computeSignature(payload, timestampSeconds, secret)}`;
}

export function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't' && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === undefined || signatures.length === 0) throw new SignatureError('malformed_header');
  return { timestamp, signatures };
}

/**
 * Verifies the raw request body against the header. Constant-time comparison; the timestamp is
 * part of the signed payload, so checking its age blocks replay of old captured requests.
 */
export function verifySignature(
  payload: Buffer | string,
  header: string | undefined,
  secret: string,
  opts: { nowSeconds: number; toleranceSeconds: number },
): void {
  if (!header) throw new SignatureError('missing_header');
  const { timestamp, signatures } = parseSignatureHeader(header);
  if (Math.abs(opts.nowSeconds - timestamp) > opts.toleranceSeconds) {
    throw new SignatureError('timestamp_out_of_tolerance');
  }
  const expected = Buffer.from(computeSignature(payload, timestamp, secret), 'hex');
  const ok = signatures.some((sig) => {
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw new SignatureError('no_matching_signature');
}
