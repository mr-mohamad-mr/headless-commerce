import { createHash, randomBytes } from 'node:crypto';
import type { Deps } from '../../context.js';
import { isoNow } from '../../context.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { lineTotal, taxFor } from '../../lib/money.js';
import { available, type ProductStatus, type VariantRow } from '../catalog/service.js';

export interface CartRow {
  id: string;
  token_hash: string | null;
  user_id: string | null;
  currency: string;
  status: 'open' | 'converted' | 'merged';
  expires_at: string;
  created_at: string;
  updated_at: string;
}

interface ItemJoin {
  variant_id: string;
  quantity: number;
  added_at: string;
  sku: string;
  variant_title: string;
  price_amount: number;
  currency: string;
  stock_on_hand: number;
  stock_reserved: number;
  variant_active: 0 | 1;
  product_id: string;
  product_name: string;
  product_slug: string;
  product_status: ProductStatus;
}

export type LineIssue = 'unavailable' | 'insufficient_stock' | 'currency_mismatch';

export interface CartAccess {
  userId?: string | null;
  token?: string | null;
}

export const MAX_LINE_QUANTITY = 999;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class CartService {
  constructor(private readonly deps: Deps) {}

  private get db() {
    return this.deps.db;
  }

  private expiry(): string {
    return new Date(this.deps.clock().getTime() + this.deps.config.CART_TTL_HOURS * 3_600_000).toISOString();
  }

  private insertCart(userId: string | null, tokenHash: string | null): CartRow {
    const now = isoNow(this.deps);
    const row: CartRow = {
      id: newId('cart'),
      token_hash: tokenHash,
      user_id: userId,
      currency: this.deps.config.CURRENCY,
      status: 'open',
      expires_at: this.expiry(),
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare('INSERT INTO carts VALUES (@id, @token_hash, @user_id, @currency, @status, @expires_at, @created_at, @updated_at)')
      .run(row);
    return row;
  }

  /** Guest cart: the secret token is returned once; only its SHA-256 is stored. */
  createGuestCart(): { cart: CartRow; token: string } {
    const token = randomBytes(32).toString('base64url');
    return { cart: this.insertCart(null, hashToken(token)), token };
  }

  /** The customer's single open cart (a partial unique index guarantees there is at most one). */
  userCart(userId: string): CartRow {
    return this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM carts WHERE user_id = ? AND status = 'open'")
        .get(userId) as CartRow | undefined;
      if (existing) {
        if (existing.expires_at > isoNow(this.deps)) return existing;
        // Expired customer carts are emptied and renewed rather than abandoned.
        this.db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(existing.id);
        this.touch(existing.id);
        return this.db.prepare('SELECT * FROM carts WHERE id = ?').get(existing.id) as CartRow;
      }
      return this.insertCart(userId, null);
    })();
  }

  /**
   * Loads an open cart the caller may access. Missing, foreign, closed and expired carts
   * all look the same (404 / 410) so cart ids cannot be probed.
   */
  resolve(cartId: string, access: CartAccess): CartRow {
    const cart = this.findAccessible(cartId, access);
    if (cart.status !== 'open') throw conflict('cart_closed', `Cart is ${cart.status}`);
    if (cart.expires_at <= isoNow(this.deps)) throw conflict('cart_expired', 'Cart has expired');
    return cart;
  }

  /** Ownership check only, whatever the cart's status (used to replay an idempotent checkout). */
  findAccessible(cartId: string, access: CartAccess): CartRow {
    const cart = this.db.prepare('SELECT * FROM carts WHERE id = ?').get(cartId) as CartRow | undefined;
    if (!cart) throw notFound('Cart');
    const owns = cart.user_id
      ? access.userId === cart.user_id
      : Boolean(access.token) && cart.token_hash === hashToken(access.token!);
    if (!owns) throw notFound('Cart');
    return cart;
  }

  private touch(cartId: string) {
    this.db.prepare('UPDATE carts SET updated_at = ?, expires_at = ? WHERE id = ?').run(isoNow(this.deps), this.expiry(), cartId);
  }

  private purchasableVariant(variantId: string): VariantRow {
    const v = this.db
      .prepare(
        `SELECT v.*, p.status AS product_status FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ?`,
      )
      .get(variantId) as (VariantRow & { product_status: ProductStatus }) | undefined;
    if (!v || v.product_status !== 'active' || v.is_active !== 1) throw notFound('Variant');
    return v;
  }

  private currentQty(cartId: string, variantId: string): number {
    const row = this.db
      .prepare('SELECT quantity FROM cart_items WHERE cart_id = ? AND variant_id = ?')
      .get(cartId, variantId) as { quantity: number } | undefined;
    return row?.quantity ?? 0;
  }

  /** Sets the absolute quantity of a line (0 removes it), checking stock and cart limits. */
  setQuantity(cart: CartRow, variantId: string, quantity: number): void {
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_LINE_QUANTITY) {
      throw badRequest('invalid_quantity', `Quantity must be an integer between 0 and ${MAX_LINE_QUANTITY}`);
    }
    this.db.transaction(() => {
      if (quantity === 0) {
        const res = this.db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND variant_id = ?').run(cart.id, variantId);
        if (res.changes === 0) throw notFound('Cart line');
        this.touch(cart.id);
        return;
      }
      const v = this.purchasableVariant(variantId);
      if (v.currency !== cart.currency) throw conflict('currency_mismatch', 'Variant currency differs from the cart currency');
      const avail = available(v);
      if (quantity > avail) {
        throw conflict('insufficient_stock', `Only ${avail} available`, { variant_id: v.id, available: avail });
      }
      const exists = this.currentQty(cart.id, variantId) > 0;
      if (!exists) {
        const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM cart_items WHERE cart_id = ?').get(cart.id) as { n: number };
        if (n >= this.deps.config.MAX_CART_LINES) {
          throw conflict('cart_full', `A cart can hold at most ${this.deps.config.MAX_CART_LINES} different items`);
        }
      }
      this.db
        .prepare(
          `INSERT INTO cart_items (cart_id, variant_id, quantity, added_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (cart_id, variant_id) DO UPDATE SET quantity = excluded.quantity`,
        )
        .run(cart.id, variantId, quantity, isoNow(this.deps));
      this.touch(cart.id);
    })();
  }

  addItem(cart: CartRow, variantId: string, quantity: number): void {
    if (!Number.isInteger(quantity) || quantity < 1) throw badRequest('invalid_quantity', 'Quantity must be at least 1');
    this.db.transaction(() => this.setQuantity(cart, variantId, this.currentQty(cart.id, variantId) + quantity))();
  }

  removeItem(cart: CartRow, variantId: string): void {
    this.setQuantity(cart, variantId, 0);
  }

  /**
   * Moves a guest cart's lines into the customer's cart after login. Quantities are summed and
   * clamped to what is in stock; lines that can no longer be bought are dropped and reported.
   */
  mergeGuestCart(guest: CartRow, userId: string): { cart: CartRow; dropped: string[]; clamped: string[] } {
    if (guest.user_id) throw badRequest('not_a_guest_cart', 'Only guest carts can be merged');
    return this.db.transaction(() => {
      const target = this.userCart(userId);
      const lines = this.db.prepare('SELECT variant_id, quantity FROM cart_items WHERE cart_id = ?').all(guest.id) as {
        variant_id: string;
        quantity: number;
      }[];
      const dropped: string[] = [];
      const clamped: string[] = [];
      for (const line of lines) {
        let v: VariantRow;
        try {
          v = this.purchasableVariant(line.variant_id);
        } catch {
          dropped.push(line.variant_id);
          continue;
        }
        const wanted = Math.min(this.currentQty(target.id, v.id) + line.quantity, MAX_LINE_QUANTITY);
        const qty = Math.min(wanted, available(v));
        if (qty <= 0) {
          dropped.push(v.id);
          continue;
        }
        if (qty < wanted) clamped.push(v.id);
        try {
          this.setQuantity(target, v.id, qty);
        } catch {
          dropped.push(v.id); // e.g. the customer's cart is already full
        }
      }
      this.db.prepare("UPDATE carts SET status = 'merged', updated_at = ? WHERE id = ?").run(isoNow(this.deps), guest.id);
      return { cart: this.db.prepare('SELECT * FROM carts WHERE id = ?').get(target.id) as CartRow, dropped, clamped };
    })();
  }

  /** Cart priced live from the catalogue. Lines that can no longer be fulfilled carry an issue. */
  view(cart: CartRow) {
    const items = this.db
      .prepare(
        `SELECT ci.variant_id, ci.quantity, ci.added_at, v.sku, v.title AS variant_title, v.price_amount, v.currency,
                v.stock_on_hand, v.stock_reserved, v.is_active AS variant_active, p.id AS product_id,
                p.name AS product_name, p.slug AS product_slug, p.status AS product_status
         FROM cart_items ci JOIN variants v ON v.id = ci.variant_id JOIN products p ON p.id = v.product_id
         WHERE ci.cart_id = ? ORDER BY ci.added_at, ci.rowid`,
      )
      .all(cart.id) as ItemJoin[];

    let subtotal = 0;
    let itemCount = 0;
    const lines = items.map((i) => {
      const avail = available(i);
      let issue: LineIssue | null = null;
      if (i.product_status !== 'active' || i.variant_active !== 1) issue = 'unavailable';
      else if (i.currency !== cart.currency) issue = 'currency_mismatch';
      else if (i.quantity > avail) issue = 'insufficient_stock';
      const total = lineTotal(i.price_amount, i.quantity);
      if (issue === null) {
        subtotal += total;
        itemCount += i.quantity;
      }
      return {
        variant_id: i.variant_id,
        product_id: i.product_id,
        product_name: i.product_name,
        product_slug: i.product_slug,
        sku: i.sku,
        title: i.variant_title,
        quantity: i.quantity,
        unit_amount: i.price_amount,
        line_total: total,
        available_quantity: avail,
        issue,
      };
    });
    const tax = taxFor(subtotal, this.deps.config.TAX_RATE_BPS);
    return {
      id: cart.id,
      status: cart.status,
      currency: cart.currency,
      customer_id: cart.user_id,
      lines,
      item_count: itemCount,
      totals: { subtotal, tax, total: subtotal + tax, tax_rate_bps: this.deps.config.TAX_RATE_BPS },
      checkout_ready: lines.length > 0 && lines.every((l) => l.issue === null),
      expires_at: cart.expires_at,
      updated_at: cart.updated_at,
    };
  }

  reload(cart: CartRow): CartRow {
    return this.db.prepare('SELECT * FROM carts WHERE id = ?').get(cart.id) as CartRow;
  }
}
