import SwaggerParser from '@apidevtools/swagger-parser';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { OPERATIONS } from '../src/openapi.js';
import { testConfig } from './helpers.js';

async function registeredRoutes() {
  const db = openDatabase(':memory:');
  migrate(db);
  // The dev gateway registers the simulator routes too, so the whole surface is visible.
  const app = buildApp({ config: testConfig({ ENABLE_DEV_GATEWAY: 'true' }), db, publicDir: null });
  const seen = new Set<string>();
  app.addHook('onRoute', (r) => {
    for (const m of ([] as string[]).concat(r.method)) if (m !== 'HEAD') seen.add(`${m.toLowerCase()} ${r.url}`);
  });
  await app.ready();
  return { app, db, seen };
}

describe('OpenAPI document', () => {
  it('documents exactly the routes the app registers', async () => {
    const { app, db, seen } = await registeredRoutes();
    const documented = new Set(Object.entries(OPERATIONS).flatMap(([path, ms]) => Object.keys(ms).map((m) => `${m} ${path}`)));
    expect([...seen].filter((r) => !documented.has(r)).sort()).toEqual([]);
    // Routes registered before the hook (e.g. /healthz) aren't seen by onRoute, so ask the router directly.
    const missing = [...documented].filter((r) => {
      const [method, url] = r.split(' ') as [string, string];
      return !app.hasRoute({ method: method.toUpperCase() as 'GET', url });
    });
    expect(missing.sort()).toEqual([]);
    await app.close();
    db.close();
  });

  it('is served at /v1/openapi.json as OpenAPI 3.1 with inputs taken from the route schemas', async () => {
    const { app, db } = await registeredRoutes();
    const res = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.servers[0].url).toBe('http://localhost:3000');

    const register = doc.paths['/v1/auth/register'].post;
    const body = register.requestBody.content['application/json'].schema;
    expect(body.required).toEqual(expect.arrayContaining(['email', 'password']));
    expect(body.properties.password.minLength).toBe(10); // same rule the route enforces
    expect(Object.keys(register.responses)).toEqual(expect.arrayContaining(['201', '400', '409', '429']));

    const checkout = doc.paths['/v1/carts/{id}/checkout'].post;
    expect(checkout.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
      ]),
    );
    const list = doc.paths['/v1/products'].get.parameters.map((p: { name: string }) => p.name);
    expect(list).toEqual(expect.arrayContaining(['q', 'category', 'sort', 'limit', 'cursor']));
    expect(list).not.toContain('status'); // admin-only filter

    // Every $ref resolves, and every operationId is unique.
    const text = JSON.stringify(doc);
    for (const [, ref] of text.matchAll(/"\$ref":"#\/components\/(\w+)\/(\w+)"/g)) expect(doc.components).toHaveProperty(ref!);
    await expect(SwaggerParser.validate(structuredClone(doc))).resolves.toBeTruthy(); // full OpenAPI 3.1 schema check
    const ids = Object.values(doc.paths).flatMap((ms: any) => Object.values(ms).map((o: any) => o.operationId));
    expect(new Set(ids).size).toBe(ids.length);
    await app.close();
    db.close();
  });
});
