import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { migrate, openDatabase, type DB } from '../src/db/index.js';
import type { PaymentGateway } from '../src/modules/payments/gateway.js';
import { FakeGateway, WEBHOOK_SECRET, signed } from './fakes.js';

export const TEST_SECRET = 'test-secret-test-secret-test-secret-123';
export const FAST_COST = { N: 1024, r: 8, p: 1 };

export class FakeClock {
  constructor(public ms = Date.parse('2026-11-28T09:00:00.000Z')) {}
  now = () => new Date(this.ms);
  advance(ms: number) {
    this.ms += ms;
  }
}

export interface TestCtx {
  app: FastifyInstance;
  db: DB;
  config: Config;
  clock: FakeClock;
  gateway: FakeGateway;
  /** Delivers a correctly signed Stripe webhook (or a tampered one via `header`). */
  webhook: (payload: unknown, opts?: { header?: string }) => Promise<{ status: number; body: any; headers: Record<string, unknown> }>;
  req: (opts: InjectOptions & { token?: string; cartToken?: string }) => Promise<{ status: number; body: any; headers: Record<string, unknown> }>;
  adminToken: () => Promise<string>;
  customer: (email?: string) => Promise<{ token: string; id: string }>;
  close: () => Promise<void>;
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: 'test', JWT_SECRET: TEST_SECRET, DATABASE_PATH: ':memory:', ...overrides });
}

export async function makeApp(
  overrides: Record<string, string> = {},
  opts: { gateway?: PaymentGateway | null } = {},
): Promise<TestCtx> {
  const config = testConfig({ STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET, ...overrides });
  const db = openDatabase(':memory:');
  migrate(db);
  const clock = new FakeClock();
  const gateway = new FakeGateway();
  const app = buildApp({
    config,
    db,
    clock: clock.now,
    passwordCost: FAST_COST,
    gateway: opts.gateway === undefined ? gateway : opts.gateway,
  });
  await app.ready();

  const req: TestCtx['req'] = async ({ token, cartToken, headers, ...opts }) => {
    const res = await app.inject({
      ...opts,
      headers: {
        ...(headers ?? {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(cartToken ? { 'x-cart-token': cartToken } : {}),
      },
    });
    let body: any = res.body;
    try {
      body = res.body ? JSON.parse(res.body) : null;
    } catch {
      /* non-JSON */
    }
    return { status: res.statusCode, body, headers: res.headers };
  };

  let admin: string | undefined;
  const adminToken = async () => {
    if (!admin) {
      const user = await app.services.auth.createUser('admin@example.com', 'admin-password-123', 'admin');
      admin = app.services.auth.tokenFor(user).access_token;
    }
    return admin;
  };

  let n = 0;
  const customer = async (email?: string) => {
    const res = await req({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: email ?? `customer${++n}@example.com`, password: 'customer-password-1' },
    });
    if (res.status !== 201) throw new Error(`register failed: ${JSON.stringify(res.body)}`);
    return { token: res.body.access_token as string, id: res.body.user.id as string };
  };

  const webhook: TestCtx['webhook'] = async (payload, o = {}) => {
    const s = signed(payload, clock.ms);
    return req({
      method: 'POST',
      url: '/v1/webhooks/stripe',
      headers: { 'content-type': 'application/json; charset=utf-8', 'stripe-signature': o.header ?? s.header },
      payload: s.body,
    });
  };

  return { app, db, config, clock, gateway, webhook, req, adminToken, customer, close: async () => { await app.close(); db.close(); } };
}

/** Creates an active product through the admin API and returns the admin view. */
export async function seedProduct(
  ctx: TestCtx,
  overrides: Partial<{ name: string; slug: string; status: string; category_id: string; description: string }> = {},
  variants: Array<{ sku: string; title?: string; price_amount: number; stock_on_hand?: number; is_active?: boolean }> = [
    { sku: `SKU-${Math.random().toString(36).slice(2, 8)}`, price_amount: 2500, stock_on_hand: 10 },
  ],
) {
  const res = await ctx.req({
    method: 'POST',
    url: '/v1/admin/products',
    token: await ctx.adminToken(),
    payload: {
      name: overrides.name ?? 'Test Product',
      status: overrides.status ?? 'active',
      ...overrides,
      variants: variants.map((v) => ({ title: v.title ?? 'Default', ...v })),
    },
  });
  if (res.status !== 201) throw new Error(`seedProduct failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
