import { badRequest } from './errors.js';

/** ISO 4217 currencies Stripe treats as zero-decimal. Everything else here uses 2 decimals. */
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);
export const SUPPORTED_CURRENCIES = new Set(['usd', 'gbp', 'eur', 'cad', 'aud', 'jpy']);

/** Largest amount accepted anywhere (Stripe's own ceiling is 99,999,999 minor units). */
export const MAX_AMOUNT = 99_999_999;

export function minorUnitDigits(currency: string): number {
  return ZERO_DECIMAL.has(currency.toLowerCase()) ? 0 : 2;
}

export function assertAmount(value: number, field = 'amount'): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_AMOUNT) {
    throw badRequest('invalid_amount', `${field} must be an integer number of minor units between 0 and ${MAX_AMOUNT}`);
  }
  return value;
}

/** unit * quantity, refusing results beyond MAX_AMOUNT instead of silently overflowing. */
export function lineTotal(unitAmount: number, quantity: number): number {
  const total = unitAmount * quantity;
  if (!Number.isSafeInteger(total) || total > MAX_AMOUNT) {
    throw badRequest('amount_too_large', 'Line total exceeds the maximum chargeable amount');
  }
  return total;
}

/** Integer division of a/b rounded half to even (banker's rounding); a >= 0, b > 0. */
export function divRoundHalfEven(a: number, b: number): number {
  const q = Math.floor(a / b);
  const r = a - q * b;
  const twice = r * 2;
  if (twice > b) return q + 1;
  if (twice < b) return q;
  return q % 2 === 0 ? q : q + 1;
}

/** Tax on a tax-exclusive amount, rate in basis points (2000 = 20%). */
export function taxFor(amount: number, rateBps: number): number {
  return divRoundHalfEven(amount * rateBps, 10_000);
}

/** Human formatting for logs and admin views; APIs always return integer minor units. */
export function formatAmount(amount: number, currency: string): string {
  const digits = minorUnitDigits(currency);
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency: currency.toUpperCase(), minimumFractionDigits: digits }).format(
    amount / 10 ** digits,
  );
}
