import { createHmac, timingSafeEqual } from 'node:crypto';

export type Role = 'customer' | 'admin';

export interface TokenClaims {
  sub: string;
  role: Role;
  iat: number;
  exp: number;
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

function sign(data: string, secret: string): string {
  return createHmac('sha256', secret).update(data).digest('base64url');
}

/** Minimal HS256 JWT. The algorithm is fixed, so `alg: none` / key-confusion tricks cannot apply. */
export function issueToken(sub: string, role: Role, secret: string, ttlSeconds: number, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const payload = b64url(JSON.stringify({ sub, role, iat, exp: iat + ttlSeconds } satisfies TokenClaims));
  const data = `${HEADER}.${payload}`;
  return `${data}.${sign(data, secret)}`;
}

export function verifyToken(token: string, secret: string, nowMs = Date.now()): TokenClaims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (header !== HEADER) return null;
  const expected = Buffer.from(sign(`${header}.${payload}`, secret));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== 'object') return null;
  const c = claims as Partial<TokenClaims>;
  if (typeof c.sub !== 'string' || (c.role !== 'customer' && c.role !== 'admin')) return null;
  if (typeof c.exp !== 'number' || typeof c.iat !== 'number') return null;
  if (Math.floor(nowMs / 1000) >= c.exp) return null;
  return { sub: c.sub, role: c.role, iat: c.iat, exp: c.exp };
}
