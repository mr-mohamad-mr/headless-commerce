import { afterEach, describe, expect, it } from 'vitest';
import { FixedWindowLimiter } from '../src/lib/rate-limit.js';
import { makeApp, type TestCtx } from './helpers.js';

describe('FixedWindowLimiter', () => {
  it('allows max hits per window, then blocks until the window resets', () => {
    let now = 0;
    const l = new FixedWindowLimiter(2, 60_000, () => now);
    expect(l.hit('k')).toMatchObject({ allowed: true, remaining: 1 });
    expect(l.hit('k')).toMatchObject({ allowed: true, remaining: 0 });
    expect(l.hit('k')).toMatchObject({ allowed: false, remaining: 0, resetSeconds: 60 });
    expect(l.hit('other').allowed).toBe(true);
    now = 60_000;
    expect(l.hit('k')).toMatchObject({ allowed: true, remaining: 1 });
  });

  it('is disabled when max is 0', () => {
    expect(new FixedWindowLimiter(0, 1000, () => 0).enabled).toBe(false);
  });

  it('caps tracked keys', () => {
    const l = new FixedWindowLimiter(1, 60_000, () => 0, 3);
    for (const k of ['a', 'b', 'c', 'd', 'e']) l.hit(k);
    // 'a' was evicted, so it starts a fresh window.
    expect(l.hit('a').allowed).toBe(true);
  });
});

// scrypt hashing on every login makes these slower than the rest on shared CI runners.
describe('auth rate limiting', { timeout: 30_000 }, () => {
  let ctx: TestCtx;
  afterEach(async () => ctx.close());

  it('returns 429 with retry-after after too many logins for one email, and recovers', async () => {
    ctx = await makeApp({ AUTH_RATE_LIMIT_MAX: '3', AUTH_RATE_LIMIT_WINDOW_SECONDS: '60' });
    await ctx.customer('victim@example.com');
    const attempt = () =>
      ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'victim@example.com', password: 'wrong-password' } });
    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('rate_limited');
    expect(blocked.headers['retry-after']).toBe('60');
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');

    // Even the right password is refused while blocked: that's the point of a brute-force guard.
    const right = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'VICTIM@example.com', password: 'customer-password-1' } });
    expect(right.status).toBe(429);

    // Another account from the same client is unaffected.
    await ctx.customer('other@example.com');
    const other = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'other@example.com', password: 'customer-password-1' } });
    expect(other.status).toBe(200);

    ctx.clock.advance(60_000);
    expect((await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'victim@example.com', password: 'customer-password-1' } })).status).toBe(200);
  });

  it('limits registrations per client', async () => {
    ctx = await makeApp({ AUTH_RATE_LIMIT_MAX: '2' });
    await ctx.customer();
    await ctx.customer();
    const res = await ctx.req({ method: 'POST', url: '/v1/auth/register', payload: { email: 'third@example.com', password: 'long-enough-pw' } });
    expect(res.status).toBe(429);
  });

  it('can be turned off', async () => {
    ctx = await makeApp({ AUTH_RATE_LIMIT_MAX: '0' });
    for (let i = 0; i < 15; i++) {
      const r = await ctx.req({ method: 'POST', url: '/v1/auth/login', payload: { email: 'nobody@example.com', password: 'x' } });
      expect(r.status).toBe(401);
      expect(r.headers['x-ratelimit-limit']).toBeUndefined();
    }
  });
});

describe('login rate-limit key', () => {
  it('stays small however large the submitted email is (no memory blow-up from 1 MB bodies)', async () => {
    const { loginKey } = await import('../src/modules/auth/routes.js');
    const key = loginKey({ ip: '203.0.113.7', body: { email: 'A'.repeat(500_000) + '@example.com' } } as never);
    expect(key.length).toBeLessThanOrEqual(300);
    // Case and whitespace don't create extra buckets.
    expect(loginKey({ ip: '1.1.1.1', body: { email: ' Ada@Example.com ' } } as never)).toBe(
      loginKey({ ip: '1.1.1.1', body: { email: 'ada@example.com' } } as never),
    );
  });
});
