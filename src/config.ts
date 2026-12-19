import { z } from 'zod';
import { SUPPORTED_CURRENCIES } from './lib/money.js';
import { DEFAULT_STRIPE_API_VERSION } from './modules/payments/gateway.js';

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

/**
 * Environment configuration. Stripe keys are validated to be TEST-mode only:
 * this project must never be able to move real money.
 */
export const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: z.coerce.number().int().min(0).max(65535).default(3000),
    DATABASE_PATH: z.string().default('./data/commerce.db'),
    JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(60 * 60 * 24 * 30).default(60 * 60 * 12),
    CURRENCY: z
      .string()
      .toLowerCase()
      .refine((c) => SUPPORTED_CURRENCIES.has(c), 'Unsupported currency')
      .default('usd'),
    TAX_RATE_BPS: z.coerce.number().int().min(0).max(10_000).default(0),
    CART_TTL_HOURS: z.coerce.number().int().min(1).max(24 * 90).default(72),
    MAX_CART_LINES: z.coerce.number().int().min(1).max(500).default(100),
    ADMIN_EMAIL: optionalNonEmpty,
    ADMIN_PASSWORD: optionalNonEmpty,
    STRIPE_SECRET_KEY: optionalNonEmpty.refine(
      (k) => k === undefined || /^(sk|rk)_test_[A-Za-z0-9_]+$/.test(k),
      'STRIPE_SECRET_KEY must be a Stripe TEST key (sk_test_… or rk_test_…); live keys are refused',
    ),
    STRIPE_WEBHOOK_SECRET: optionalNonEmpty.refine(
      (k) => k === undefined || k.startsWith('whsec_'),
      'STRIPE_WEBHOOK_SECRET must start with whsec_',
    ),
    PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
    /** Base URL of the Stripe API; point it at stripe-mock for local runs. */
    STRIPE_API_BASE: z.string().url().default('https://api.stripe.com'),
    /**
     * Stripe-Version header. Pinned to the version this integration was built and tested on; move it
     * forward deliberately, after re-running the checkout flow against a Stripe sandbox.
     */
    STRIPE_API_VERSION: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/, 'STRIPE_API_VERSION looks like 2024-06-20 or 2026-12-16.endive')
      .default(DEFAULT_STRIPE_API_VERSION),
    /** Seconds of clock skew accepted on a webhook signature (Stripe's default is 300). */
    STRIPE_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
    /** Stock is held this long for an unpaid order; Stripe allows 30 minutes to 24 hours. */
    CHECKOUT_RESERVATION_MINUTES: z.coerce.number().int().min(30).max(24 * 60).default(30),
    /** Where Stripe sends the shopper back; defaults derive from STOREFRONT_URL. */
    STOREFRONT_URL: z.string().url().default('http://localhost:5173'),
    /** Extra origins a client may pass as success_url / cancel_url (comma-separated). */
    ALLOWED_REDIRECT_ORIGINS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().url())),
    /** Variants with `available <= this` appear in the admin dashboard's low-stock list. */
    LOW_STOCK_THRESHOLD: z.coerce.number().int().min(0).max(10_000).default(5),
    /**
     * Brute-force guard on POST /v1/auth/login and /v1/auth/register: attempts allowed per client
     * IP (login: per IP and email) in each window. 0 turns it off.
     */
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(0).max(10_000).default(10),
    /**
     * Which reverse proxies to believe for X-Forwarded-For (Fastify `trustProxy`): unset/false = none,
     * `true` = any, or a comma-separated list of proxy addresses/CIDRs (preferred).
     * Keep it off unless a proxy really sits in front, or clients can fake their IP.
     */
    TRUST_PROXY: z
      .string()
      .optional()
      // Fastify 5 ignores a bare hop count, so refuse it rather than silently trusting nothing.
      .refine((v) => !/^\s*\d+\s*$/.test(v ?? ''), 'TRUST_PROXY takes true/false or proxy addresses, not a hop count')
      .transform((v): boolean | string[] => {
        const t = (v ?? '').trim();
        if (t === '' || t === 'false') return false;
        if (t === 'true') return true;
        return t.split(',').map((x) => x.trim()).filter(Boolean);
      }),
    /** Whole-request deadline and idle keep-alive (longer than a typical 60 s load-balancer idle timeout). */
    REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
    KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(72_000),
    AUTH_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).max(86_400).default(60),
    /** Origins (comma-separated, exact match, no wildcard) allowed to call the API from a browser. */
    CORS_ORIGINS: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().url())),
    /**
     * Local-only payment simulator: Checkout opens a dev page at /shop/dev-pay.html instead of
     * Stripe. Opt-in, and refused in production or whenever a Stripe key is configured.
     */
    ENABLE_DEV_GATEWAY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .refine((c) => (c.ADMIN_EMAIL === undefined) === (c.ADMIN_PASSWORD === undefined), {
    message: 'ADMIN_EMAIL and ADMIN_PASSWORD must be set together',
    path: ['ADMIN_PASSWORD'],
  })
  .refine((c) => !c.ENABLE_DEV_GATEWAY || (c.NODE_ENV !== 'production' && c.STRIPE_SECRET_KEY === undefined), {
    message: 'ENABLE_DEV_GATEWAY is only allowed outside production and without STRIPE_SECRET_KEY',
    path: ['ENABLE_DEV_GATEWAY'],
  })
  .refine((c) => c.ADMIN_PASSWORD === undefined || c.ADMIN_PASSWORD.length >= 12, {
    message: 'ADMIN_PASSWORD must be at least 12 characters',
    path: ['ADMIN_PASSWORD'],
  });

export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = ConfigSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(result.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`));
  }
  return result.data;
}
