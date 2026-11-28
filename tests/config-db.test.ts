import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { migrate, openDatabase } from '../src/db/index.js';
import { TEST_SECRET } from './helpers.js';

const base = { JWT_SECRET: TEST_SECRET };

describe('config', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.PORT).toBe(3000);
    expect(c.CURRENCY).toBe('usd');
    expect(c.TAX_RATE_BPS).toBe(0);
    expect(c.STRIPE_SECRET_KEY).toBeUndefined();
  });

  it('requires a strong JWT secret', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ JWT_SECRET: 'short' })).toThrow(/at least 32/);
  });

  it('accepts only Stripe TEST keys and refuses live keys', () => {
    expect(loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_test_abc123' }).STRIPE_SECRET_KEY).toBe('sk_test_abc123');
    expect(loadConfig({ ...base, STRIPE_SECRET_KEY: 'rk_test_abc123' }).STRIPE_SECRET_KEY).toBe('rk_test_abc123');
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_live_abc123' })).toThrow(/TEST key/);
    expect(() => loadConfig({ ...base, STRIPE_SECRET_KEY: 'rk_live_abc123' })).toThrow(/live keys are refused/);
    expect(() => loadConfig({ ...base, STRIPE_WEBHOOK_SECRET: 'secret' })).toThrow(/whsec_/);
    expect(loadConfig({ ...base, STRIPE_SECRET_KEY: '' }).STRIPE_SECRET_KEY).toBeUndefined();
  });

  it('validates currency, tax rate and the admin pair', () => {
    expect(loadConfig({ ...base, CURRENCY: 'GBP' }).CURRENCY).toBe('gbp');
    expect(() => loadConfig({ ...base, CURRENCY: 'xyz' })).toThrow(/Unsupported currency/);
    expect(() => loadConfig({ ...base, TAX_RATE_BPS: '10001' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ADMIN_EMAIL: 'a@b.co' })).toThrow(/set together/);
    expect(() => loadConfig({ ...base, ADMIN_EMAIL: 'a@b.co', ADMIN_PASSWORD: 'short' })).toThrow(/12 characters/);
  });
});

describe('database', () => {
  it('migrates once and is idempotent', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toEqual([1, 2]);
    expect(migrate(db)).toEqual([]);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(
      (t) => t.name,
    );
    expect(tables).toEqual(expect.arrayContaining(['users', 'categories', 'products', 'variants', 'carts', 'cart_items', 'orders', 'order_items', 'order_events', 'stripe_events', 'idempotency_keys']));
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('rolls back a failing migration', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    expect(() => migrate(db, [{ id: 99, name: 'bad', sql: 'CREATE TABLE ok_t (x); CREATE TABLE broken (' }])).toThrow();
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ok_t'").get();
    expect(exists).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toEqual({ n: 2 });
  });

  it('enforces stock invariants in the schema', () => {
    const db = openDatabase(':memory:');
    migrate(db);
    const now = new Date().toISOString();
    db.prepare("INSERT INTO products VALUES ('p1','p1','P','', 'active', NULL, ?, ?)").run(now, now);
    const insert = (id: string, onHand: number, reserved: number) =>
      db
        .prepare(
          "INSERT INTO variants (id, product_id, sku, title, price_amount, currency, stock_on_hand, stock_reserved, created_at, updated_at) VALUES (?, 'p1', ?, 't', 100, 'usd', ?, ?, ?, ?)",
        )
        .run(id, id, onHand, reserved, now, now);
    expect(() => insert('v1', 5, 2)).not.toThrow();
    expect(() => insert('v2', -1, 0)).toThrow(/CHECK/);
    expect(() => insert('v3', 1, 2)).toThrow(/CHECK/);
    expect(() =>
      db.prepare("INSERT INTO variants (id, product_id, sku, title, price_amount, currency, created_at, updated_at) VALUES ('v4','p1','V1','t',1,'usd',?,?)").run(now, now),
    ).toThrow(/UNIQUE/); // SKUs are case-insensitive
  });
});
