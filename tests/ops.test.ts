import { afterEach, describe, expect, it } from 'vitest';
import { makeApp, testConfig, type TestCtx } from './helpers.js';

let ctx: TestCtx;
afterEach(async () => ctx?.close());

describe('readiness', () => {
  it('/readyz is 200 with a database check while the app is up', async () => {
    ctx = await makeApp();
    const res = await ctx.req({ method: 'GET', url: '/readyz' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { database: 'ok' } });
  });

  it('/readyz is 503 once the database is gone, while /healthz (liveness) never touches it', async () => {
    ctx = await makeApp();
    ctx.db.close();
    const res = await ctx.req({ method: 'GET', url: '/readyz' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'not_ready', checks: { database: 'error' } });
    expect((await ctx.req({ method: 'GET', url: '/healthz' })).status).toBe(200);
    ctx.db.close = () => ctx.db; // already closed; let afterEach finish cleanly
  });
});

describe('TRUST_PROXY', () => {
  it('defaults to off, parses true or an address list, and refuses a hop count', () => {
    expect(testConfig().TRUST_PROXY).toBe(false);
    expect(testConfig({ TRUST_PROXY: 'true' }).TRUST_PROXY).toBe(true);
    expect(() => testConfig({ TRUST_PROXY: '1' })).toThrow(/hop count/);
    expect(testConfig({ TRUST_PROXY: '127.0.0.1, 10.0.0.0/8' }).TRUST_PROXY).toEqual(['127.0.0.1', '10.0.0.0/8']);
  });

  const login = (ip: string) =>
    ctx.req({ method: 'POST', url: '/v1/auth/login', headers: { 'x-forwarded-for': ip }, payload: { email: 'a@example.com', password: 'x' } });

  it('ignores X-Forwarded-For unless a proxy is trusted, so clients cannot dodge the rate limit', async () => {
    ctx = await makeApp({ AUTH_RATE_LIMIT_MAX: '1' });
    expect((await login('203.0.113.1')).status).toBe(401);
    expect((await login('203.0.113.2')).status).toBe(429);
  });

  it('behind a trusted proxy each real client gets its own limit', async () => {
    ctx = await makeApp({ AUTH_RATE_LIMIT_MAX: '1', TRUST_PROXY: '127.0.0.1' });
    expect((await login('203.0.113.1')).status).toBe(401);
    expect((await login('203.0.113.2')).status).toBe(401);
    expect((await login('203.0.113.1')).status).toBe(429);
  });
});

describe('timeouts', () => {
  it('has request and keep-alive timeouts configured', () => {
    const c = testConfig();
    expect(c.REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(c.KEEP_ALIVE_TIMEOUT_MS).toBe(72_000);
  });
});
