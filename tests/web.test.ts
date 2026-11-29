import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { CSP } from '../src/plugins/static.js';
import { makeApp, TEST_SECRET, type TestCtx } from './helpers.js';

let ctx: TestCtx | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

const get = (c: TestCtx, url: string, headers: Record<string, string> = {}) => c.app.inject({ method: 'GET', url, headers });

describe('static pages', () => {
  it('serves the admin dashboard and the storefront with a strict CSP and revalidation', async () => {
    ctx = await makeApp();
    for (const [url, marker] of [['/admin/', 'admin.js'], ['/shop/', 'shop.js'], ['/shop/success.html', 'success.js'], ['/shop/dev-pay.html', 'dev-pay.js']] as const) {
      const res = await get(ctx, url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/html/);
      expect(res.body).toContain(marker);
      expect(res.headers['content-security-policy']).toBe(CSP);
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).not.toMatch(/unsafe-inline|unsafe-eval/);
  });

  it('serves scripts with a JavaScript content type, and no page uses inline script or style', async () => {
    ctx = await makeApp();
    const js = await get(ctx, '/admin/admin.js');
    expect(js.headers['content-type']).toMatch(/javascript/);
    for (const url of ['/admin/', '/shop/', '/shop/success.html', '/shop/dev-pay.html']) {
      const html = (await get(ctx, url)).body;
      expect(html, url).not.toMatch(/<script(?![^>]*\bsrc=)/i);
      expect(html, url).not.toMatch(/<style|\sstyle=|\sonclick=/i);
    }
  });

  it('redirects /admin and / to their pages and 404s unknown or traversal paths with the JSON error shape on the API only', async () => {
    ctx = await makeApp();
    expect((await get(ctx, '/admin')).headers.location).toBe('/admin/');
    expect((await get(ctx, '/')).headers.location).toBe('/shop/');
    expect((await get(ctx, '/shop/nope.js')).statusCode).toBe(404);
    for (const evil of ['/shop/../../package.json', '/shop/%2e%2e/%2e%2e/package.json', '/admin/..%2f..%2f.env']) {
      const res = await get(ctx, evil);
      expect(res.statusCode, evil).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain('headless-commerce');
    }
    const api = await get(ctx, '/v1/nope');
    expect(api.statusCode).toBe(404);
    expect(JSON.parse(api.body).error.code).toBe('route_not_found');
  });

  it('API responses stay uncached and carry no CSP', async () => {
    ctx = await makeApp();
    const res = await get(ctx, '/v1/products');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('serves no pages when publicDir is null', async () => {
    const config = loadConfig({ NODE_ENV: 'test', JWT_SECRET: TEST_SECRET });
    const db = openDatabase(':memory:');
    migrate(db);
    const app = buildApp({ config, db, gateway: null, publicDir: null });
    expect((await app.inject({ method: 'GET', url: '/shop/' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    await app.close();
    db.close();
  });
});

describe('CORS', () => {
  it('is off by default: no CORS headers are added', async () => {
    ctx = await makeApp();
    const res = await get(ctx, '/v1/products', { origin: 'https://shop.example.com' });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('allows only listed origins, answers preflights, and exposes Idempotent-Replayed', async () => {
    ctx = await makeApp({ CORS_ORIGINS: 'https://shop.example.com, https://other.example.org' });
    const ok = await get(ctx, '/v1/products', { origin: 'https://shop.example.com' });
    expect(ok.headers['access-control-allow-origin']).toBe('https://shop.example.com');
    expect(ok.headers['access-control-expose-headers']).toBe('idempotent-replayed');
    expect(ok.headers.vary).toContain('Origin');
    const bad = await get(ctx, '/v1/products', { origin: 'https://evil.example.com' });
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
    const lookalike = await get(ctx, '/v1/products', { origin: 'https://shop.example.com.evil.io' });
    expect(lookalike.headers['access-control-allow-origin']).toBeUndefined();

    const pre = await ctx.app.inject({
      method: 'OPTIONS',
      url: '/v1/carts/x/checkout',
      headers: { origin: 'https://other.example.org', 'access-control-request-method': 'POST', 'access-control-request-headers': 'idempotency-key' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('https://other.example.org');
    expect(pre.headers['access-control-allow-headers']).toMatch(/idempotency-key/);
    expect(pre.headers['access-control-allow-methods']).toMatch(/POST/);

    const preBad = await ctx.app.inject({ method: 'OPTIONS', url: '/v1/products', headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'GET' } });
    expect(preBad.statusCode).not.toBe(204);
    expect(preBad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects a wildcard or malformed origin list at startup', () => {
    expect(() => loadConfig({ JWT_SECRET: TEST_SECRET, CORS_ORIGINS: '*' })).toThrow();
    expect(() => loadConfig({ JWT_SECRET: TEST_SECRET, CORS_ORIGINS: 'shop.example.com' })).toThrow();
  });
});

describe('dev gateway config', () => {
  const base = { JWT_SECRET: TEST_SECRET };
  it('is opt-in and never allowed in production or next to a Stripe key', () => {
    expect(loadConfig(base).ENABLE_DEV_GATEWAY).toBe(false);
    expect(loadConfig({ ...base, ENABLE_DEV_GATEWAY: 'true', NODE_ENV: 'development' }).ENABLE_DEV_GATEWAY).toBe(true);
    expect(() => loadConfig({ ...base, ENABLE_DEV_GATEWAY: 'true', NODE_ENV: 'production' })).toThrow(/ENABLE_DEV_GATEWAY/);
    expect(() => loadConfig({ ...base, ENABLE_DEV_GATEWAY: 'true', STRIPE_SECRET_KEY: 'sk_test_abc' })).toThrow(/ENABLE_DEV_GATEWAY/);
    expect(() => loadConfig({ ...base, ENABLE_DEV_GATEWAY: 'yes' })).toThrow();
  });
});
