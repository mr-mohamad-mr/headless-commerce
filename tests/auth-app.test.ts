import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueToken } from '../src/lib/tokens.js';
import { makeApp, TEST_SECRET, type TestCtx } from './helpers.js';

let ctx: TestCtx;
beforeEach(async () => {
  ctx = await makeApp();
});
afterEach(async () => ctx.close());

describe('auth', () => {
  it('registers, logs in and reads /me', async () => {
    const reg = await ctx.req({ method: 'POST', url: '/v1/auth/register', payload: { email: ' Ada@Example.com ', password: 'long-enough-pw', name: 'Ada' } });
    expect(reg.status).toBe(201);
    expect(reg.body.user).toMatchObject({ email: 'ada@example.com', role: 'customer', name: 'Ada' });
    expect(reg.body.user.password_hash).toBeUndefined();
    expect(reg.body.token_type).toBe('Bearer');

    const login = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'ADA@example.com', password: 'long-enough-pw' } });
    expect(login.status).toBe(200);
    const me = await ctx.req({ method: 'GET', url: '/v1/me', token: login.body.access_token });
    expect(me.body.user.email).toBe('ada@example.com');
  });

  it('rejects duplicate emails case-insensitively', async () => {
    await ctx.customer('dup@example.com');
    const res = await ctx.req({ method: 'POST', url: '/v1/auth/register', payload: { email: 'DUP@example.com', password: 'long-enough-pw' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('email_taken');
  });

  it('validates registration input with field details', async () => {
    const res = await ctx.req({ method: 'POST', url: '/v1/auth/register', payload: { email: 'nope', password: 'short' } });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(['email', 'password']);
  });

  it('gives the same answer for unknown email and wrong password', async () => {
    await ctx.customer('real@example.com');
    const wrongPw = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'real@example.com', password: 'wrong-password' } });
    const noUser = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'ghost@example.com', password: 'wrong-password' } });
    expect(wrongPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(wrongPw.body).toEqual(noUser.body);
  });

  it('rejects bad, expired and orphaned tokens', async () => {
    expect((await ctx.req({ method: 'GET', url: '/v1/me' })).status).toBe(401);
    expect((await ctx.req({ method: 'GET', url: '/v1/me', headers: { authorization: 'Basic abc' } })).status).toBe(401);
    expect((await ctx.req({ method: 'GET', url: '/v1/me', token: 'a.b.c' })).status).toBe(401);

    const { token } = await ctx.customer();
    ctx.clock.advance((ctx.config.JWT_TTL_SECONDS + 1) * 1000);
    expect((await ctx.req({ method: 'GET', url: '/v1/me', token })).status).toBe(401);

    const ghost = issueToken('usr_missing', 'admin', TEST_SECRET, 3600, ctx.clock.ms);
    expect((await ctx.req({ method: 'GET', url: '/v1/me', token: ghost })).status).toBe(401);
  });

  it('takes the role from the database, not the token', async () => {
    const { id } = await ctx.customer();
    const forgedRole = issueToken(id, 'admin', TEST_SECRET, 3600, ctx.clock.ms);
    const res = await ctx.req({ method: 'GET', url: '/v1/admin/products', token: forgedRole });
    expect(res.status).toBe(403);
  });

  it('bootstraps an admin once and never promotes customers', async () => {
    const auth = ctx.app.services.auth;
    expect(await auth.ensureAdmin('boss@example.com', 'boss-password-123')).toBe('created');
    expect(await auth.ensureAdmin('boss@example.com', 'different-password')).toBe('exists');
    await ctx.customer('cust@example.com');
    await expect(auth.ensureAdmin('cust@example.com', 'whatever-password')).rejects.toThrow(/refusing to promote/);
    const login = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'boss@example.com', password: 'boss-password-123' } });
    expect(login.body.user.role).toBe('admin');
  });
});

describe('app shell', () => {
  it('serves health and security headers', async () => {
    const res = await ctx.req({ method: 'GET', url: '/healthz' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns JSON errors for unknown routes and malformed bodies', async () => {
    const missing = await ctx.req({ method: 'GET', url: '/v1/nope?x=1' });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toEqual({ code: 'route_not_found', message: 'No route for GET /v1/nope' });

    const bad = await ctx.req({ method: 'POST', url: '/v1/auth/login', headers: { 'content-type': 'application/json' }, payload: '{"email":' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toMatch(/^fst_err/);
  });

  it('hides internal errors', async () => {
    ctx.app.services.catalog.listCategories = () => {
      throw new Error('disk on fire');
    };
    const res = await ctx.req({ method: 'GET', url: '/v1/categories' });
    expect(res.status).toBe(500);
    expect(res.body.error).toEqual({ code: 'internal_error', message: 'Something went wrong' });
  });
});
