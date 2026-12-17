import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../src/lib/cursor.js';
import { AppError } from '../src/lib/errors.js';
import { newId } from '../src/lib/ids.js';
import { assertAmount, divRoundHalfEven, formatAmount, lineTotal, MAX_AMOUNT, minorUnitDigits, taxFor } from '../src/lib/money.js';
import { hashPassword, verifyPassword } from '../src/lib/password.js';
import { issueToken, verifyToken } from '../src/lib/tokens.js';
import { escapeLike, slugify } from '../src/lib/validation.js';
import { FAST_COST, TEST_SECRET } from './helpers.js';

describe('money', () => {
  it('rounds half to even', () => {
    expect(divRoundHalfEven(5, 2)).toBe(2); // 2.5 -> 2
    expect(divRoundHalfEven(7, 2)).toBe(4); // 3.5 -> 4
    expect(divRoundHalfEven(10, 4)).toBe(2); // 2.5 -> 2
    expect(divRoundHalfEven(11, 4)).toBe(3); // 2.75 -> 3
    expect(divRoundHalfEven(9, 4)).toBe(2); // 2.25 -> 2
    expect(divRoundHalfEven(0, 7)).toBe(0);
  });

  it('computes tax in basis points without float drift', () => {
    expect(taxFor(1000, 2000)).toBe(200); // 20% VAT
    expect(taxFor(1999, 825)).toBe(165); // 164.9175 -> 165
    expect(taxFor(25, 1000)).toBe(2); // 2.5 -> 2 (even)
    expect(taxFor(35, 1000)).toBe(4); // 3.5 -> 4 (even)
    expect(taxFor(12345, 0)).toBe(0);
  });

  it('rejects non-integer, negative and oversized amounts', () => {
    expect(assertAmount(0)).toBe(0);
    expect(assertAmount(MAX_AMOUNT)).toBe(MAX_AMOUNT);
    for (const bad of [-1, 1.5, MAX_AMOUNT + 1, Number.NaN, Infinity]) {
      expect(() => assertAmount(bad)).toThrow(AppError);
    }
  });

  it('refuses line totals beyond the chargeable maximum', () => {
    expect(lineTotal(2500, 4)).toBe(10_000);
    expect(() => lineTotal(MAX_AMOUNT, 2)).toThrow(/maximum/);
  });

  it('knows zero-decimal currencies', () => {
    expect(minorUnitDigits('jpy')).toBe(0);
    expect(minorUnitDigits('GBP')).toBe(2);
    expect(formatAmount(1234, 'gbp')).toBe('£12.34');
    expect(formatAmount(1234, 'jpy')).toBe('JP¥1,234');
  });
});

describe('ids, cursors, slugs', () => {
  it('generates unique prefixed ids', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newId('prod')));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(id).toMatch(/^prod_[0-9a-hjkmnp-tv-z]{24}$/);
  });

  it('round-trips cursors and rejects garbage', () => {
    const c = encodeCursor({ v: '2026-11-28T09:00:00.000Z', id: 'prod_x' });
    expect(decodeCursor(c)).toEqual({ v: '2026-11-28T09:00:00.000Z', id: 'prod_x' });
    expect(() => decodeCursor('not-a-cursor')).toThrow(AppError);
    expect(() => decodeCursor(Buffer.from('{"a":1}').toString('base64url'))).toThrow(AppError);
  });

  it('round-trips numeric cursor values and rejects cursors of the wrong shape', () => {
    expect(decodeCursor(encodeCursor({ v: 1999, id: 'prod_y' }))).toEqual({ v: 1999, id: 'prod_y' });
    const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const bad of [[1], [1, 'a', 'b'], [true, 'a'], [null, 'a'], [{}, 'a'], ['a', 1], ['a', null], 'a', 42, null]) {
      expect(() => decodeCursor(raw(bad)), JSON.stringify(bad)).toThrow(AppError);
    }
    expect(() => decodeCursor('')).toThrow(AppError);
  });

  it('slugifies names and escapes LIKE wildcards', () => {
    expect(slugify('  Café Crème — Large  ')).toBe('cafe-creme-large');
    expect(slugify('!!!')).toBe('');
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});

describe('passwords', () => {
  it('hashes with a salt and verifies', async () => {
    const a = await hashPassword('correct horse battery', FAST_COST);
    const b = await hashPassword('correct horse battery', FAST_COST);
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$1024$8$1$')).toBe(true);
    expect(await verifyPassword('correct horse battery', a)).toBe(true);
    expect(await verifyPassword('correct horse batterY', a)).toBe(false);
  });

  it('rejects malformed stored hashes', async () => {
    expect(await verifyPassword('x', 'bcrypt$abc')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$0$8$1$AAAA$AAAA')).toBe(false);
  });

  it('fails closed on truncated hashes and invalid scrypt parameters', async () => {
    // Empty digest: scrypt with keylen 0 returns an empty key, which used to compare equal for any password.
    expect(await verifyPassword('anything', 'scrypt$1024$8$1$AAAA$')).toBe(false);
    expect(await verifyPassword('', 'scrypt$1024$8$1$AAAA$')).toBe(false);
    expect(await verifyPassword('x', 'scrypt$1024$8$1$$AAAA')).toBe(false);
    // N must be a power of two; used to reject the promise instead of returning false.
    await expect(verifyPassword('x', 'scrypt$3$8$1$AAAA$AAAA')).resolves.toBe(false);
  });
});

describe('tokens', () => {
  const now = Date.parse('2026-11-28T09:00:00Z');

  it('issues and verifies HS256 tokens', () => {
    const t = issueToken('usr_1', 'admin', TEST_SECRET, 3600, now);
    expect(verifyToken(t, TEST_SECRET, now)).toMatchObject({ sub: 'usr_1', role: 'admin' });
  });

  it('rejects expired, re-signed and tampered tokens', () => {
    const t = issueToken('usr_1', 'customer', TEST_SECRET, 60, now);
    expect(verifyToken(t, TEST_SECRET, now + 60_000)).toBeNull();
    expect(verifyToken(t, 'another-secret-another-secret-another', now)).toBeNull();
    const [h, , s] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'usr_1', role: 'admin', iat: 0, exp: 9e9 })).toString('base64url');
    expect(verifyToken(`${h}.${forged}.${s}`, TEST_SECRET, now)).toBeNull();
  });

  it('rejects correctly signed tokens whose claims are malformed', () => {
    const signed = (claims: unknown) => {
      const header = t0.split('.')[0];
      const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
      const data = `${header}.${payload}`;
      const sig = createHmac('sha256', TEST_SECRET).update(data).digest('base64url');
      return `${data}.${sig}`;
    };
    const t0 = issueToken('usr_1', 'customer', TEST_SECRET, 60, now);
    const iat = Math.floor(now / 1000);
    expect(verifyToken(signed({ sub: 'usr_1', role: 'customer', iat, exp: iat + 60 }), TEST_SECRET, now)).toMatchObject({ sub: 'usr_1' });
    expect(verifyToken(signed(null), TEST_SECRET, now)).toBeNull();
    expect(verifyToken(signed('usr_1'), TEST_SECRET, now)).toBeNull();
    expect(verifyToken(signed({ role: 'customer', iat, exp: iat + 60 }), TEST_SECRET, now)).toBeNull();
    expect(verifyToken(signed({ sub: 'usr_1', role: 'superuser', iat, exp: iat + 60 }), TEST_SECRET, now)).toBeNull();
    expect(verifyToken(signed({ sub: 'usr_1', role: 'customer', iat, exp: String(iat + 60) }), TEST_SECRET, now)).toBeNull();
    expect(verifyToken(signed({ sub: 42, role: 'customer', iat, exp: iat + 60 }), TEST_SECRET, now)).toBeNull();
  });

  it('expires a token exactly at its exp second and rejects malformed shapes', () => {
    const t = issueToken('usr_1', 'customer', TEST_SECRET, 60, now);
    expect(verifyToken(t, TEST_SECRET, now + 59_999)).not.toBeNull();
    expect(verifyToken(t, TEST_SECRET, now + 60_000)).toBeNull();
    expect(verifyToken('', TEST_SECRET, now)).toBeNull();
    expect(verifyToken(`${t}.extra`, TEST_SECRET, now)).toBeNull();
    expect(verifyToken(`${t.split('.')[0]}.@@@.${t.split('.')[2]}`, TEST_SECRET, now)).toBeNull();
  });

  it('rejects alg=none tokens', () => {
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub: 'usr_1', role: 'admin', iat: 0, exp: 9e9 })).toString('base64url');
    expect(verifyToken(`${header}.${payload}.`, TEST_SECRET, now)).toBeNull();
    expect(verifyToken('a.b', TEST_SECRET, now)).toBeNull();
  });
});
