import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Committed-secret guard (Stripe's advice: catch `sk_…` / `rk_…` keys before they reach the repo).
 * Real Stripe keys and webhook secrets are long random strings; the short placeholders used in
 * tests and .env.example (`sk_test_abc`, `whsec_test_secret_for_unit_tests`) don't match.
 */
const PATTERNS: Array<[string, RegExp]> = [
  ['Stripe live key', /\b[sr]k_live_[A-Za-z0-9]{10,}/],
  ['Stripe test key', /\b[sr]k_test_[A-Za-z0-9]{20,}/],
  ['Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{24,}/],
  ['Private key', /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];

function trackedFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

describe('secret scan', () => {
  it('finds no real-looking keys in tracked files', () => {
    const hits: string[] = [];
    for (const file of trackedFiles()) {
      if (file === 'package-lock.json' || /\.(png|jpe?g|gif|ico|woff2?)$/.test(file)) continue;
      const text = readFileSync(file, 'utf8');
      for (const [name, re] of PATTERNS) if (re.test(text)) hits.push(`${file}: ${name}`);
    }
    expect(hits).toEqual([]);
  });

  it('would catch one', () => {
    const fake = ['sk', 'live', 'X'.repeat(24)].join('_');
    expect(PATTERNS.some(([, re]) => re.test(`STRIPE_SECRET_KEY=${fake}`))).toBe(true);
  });
});
