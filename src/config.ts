import { z } from 'zod';
import { SUPPORTED_CURRENCIES } from './lib/money.js';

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
  })
  .refine((c) => (c.ADMIN_EMAIL === undefined) === (c.ADMIN_PASSWORD === undefined), {
    message: 'ADMIN_EMAIL and ADMIN_PASSWORD must be set together',
    path: ['ADMIN_PASSWORD'],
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
