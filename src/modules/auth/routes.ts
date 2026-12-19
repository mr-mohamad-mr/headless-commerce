import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { forbidden, tooManyRequests, unauthorized } from '../../lib/errors.js';
import type { FixedWindowLimiter } from '../../lib/rate-limit.js';
import { verifyToken, type TokenClaims } from '../../lib/tokens.js';
import { parse } from '../../lib/validation.js';
import type { AuthService } from './service.js';
import { toPublicUser } from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth: TokenClaims | null;
  }
}

export const RegisterBody = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(10, 'Password must be at least 10 characters').max(200),
  name: z.string().trim().min(1).max(120).optional(),
});

export const LoginBody = z.object({
  email: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(200),
});

export function requireUser(req: FastifyRequest): TokenClaims {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export function authPlugin(app: FastifyInstance, auth: AuthService, secret: string, now: () => number) {
  app.decorateRequest('auth', null);
  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    if (!header) return;
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    const claims = match ? verifyToken(match[1]!, secret, now()) : null;
    if (!claims) throw unauthorized('Invalid or expired access token');
    // A deleted user's token stops working immediately; role comes from the DB, not the token.
    const user = auth.findById(claims.sub);
    if (!user) throw unauthorized('Invalid or expired access token');
    req.auth = { ...claims, role: user.role };
  });
}

export function requireAdmin(req: FastifyRequest): TokenClaims {
  const claims = requireUser(req);
  if (claims.role !== 'admin') throw forbidden();
  return claims;
}

function guard(limiter: FixedWindowLimiter | undefined, key: string, reply: FastifyReply) {
  if (!limiter?.enabled) return;
  const r = limiter.hit(key);
  reply.header('x-ratelimit-limit', r.limit);
  reply.header('x-ratelimit-remaining', r.remaining);
  reply.header('x-ratelimit-reset', r.resetSeconds);
  if (!r.allowed) {
    reply.header('retry-after', r.resetSeconds);
    throw tooManyRequests(r.resetSeconds);
  }
}

/**
 * Login is keyed by IP and the email tried, so one noisy client can't lock out everyone else.
 * The email is cut to the longest valid address (254) before it becomes a key: the body limit is
 * 1 MB, and unbounded keys would let one client fill memory with 10,000 huge buckets.
 */
export function loginKey(req: Pick<FastifyRequest, 'ip' | 'body'>) {
  const email = (req.body as { email?: unknown } | undefined)?.email;
  return `login:${req.ip}:${typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : ''}`;
}

export async function authRoutes(app: FastifyInstance, opts: { auth: AuthService; limiter?: FixedWindowLimiter }) {
  const { auth, limiter } = opts;

  app.post('/auth/register', async (req, reply) => {
    guard(limiter, `register:${req.ip}`, reply);
    const body = parse(RegisterBody, req.body);
    const user = await auth.createUser(body.email, body.password, 'customer', body.name ?? null);
    return reply.code(201).send({ user: toPublicUser(user), ...auth.tokenFor(user) });
  });

  app.post('/auth/login', async (req, reply) => {
    guard(limiter, loginKey(req), reply);
    const body = parse(LoginBody, req.body);
    const user = await auth.authenticate(body.email, body.password);
    return { user: toPublicUser(user), ...auth.tokenFor(user) };
  });

  app.get('/me', async (req) => {
    const claims = requireUser(req);
    const user = auth.findById(claims.sub);
    if (!user) throw unauthorized();
    return { user: toPublicUser(user) };
  });
}
