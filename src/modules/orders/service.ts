import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Deps } from '../../context.js';
import { isoNow } from '../../context.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import type { CartAccess, CartRow, CartService } from '../cart/service.js';
import type { CheckoutLine, PaymentGateway } from '../payments/gateway.js';

export type OrderStatus = 'pending_payment' | 'paid' | 'fulfilled' | 'cancelled' | 'expired' | 'refunded';
export type StockState = 'reserved' | 'committed' | 'released' | 'restocked';
export type Actor = 'customer' | 'admin' | 'stripe' | 'system';

export interface OrderRow {
  id: string;
  seq: number;
  number: string;
  user_id: string | null;
  cart_id: string;
  email: string;
  status: OrderStatus;
  currency: string;
  subtotal: number;
  tax: number;
  total: number;
  access_token_hash: string;
  stripe_checkout_session_id: string | null;
  stripe_payment_intent_id: string | null;
  checkout_url: string | null;
  reservation_expires_at: string;
  stock_state: StockState;
  attention: string | null;
  paid_at: string | null;
  fulfilled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OrderItemRow {
  order_id: string;
  variant_id: string;
  sku: string;
  product_name: string;
  title: string;
  unit_amount: number;
  quantity: number;
  line_total: number;
}

export interface OrderEventRow {
  id: number;
  order_id: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus;
  reason: string;
  actor: Actor;
  at: string;
}

/**
 * Allowed status changes. `expired`/`cancelled` → `paid` exists because a payment can complete at
 * Stripe moments after we released the reservation; refusing it would lose track of real money.
 */
export const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending_payment: ['paid', 'cancelled', 'expired'],
  paid: ['fulfilled', 'refunded'],
  fulfilled: ['refunded'],
  expired: ['paid'],
  cancelled: ['paid'],
  refunded: [],
};

export const canTransition = (from: OrderStatus, to: OrderStatus) => TRANSITIONS[from].includes(to);

export interface CheckoutInput {
  email?: string | undefined;
  success_url?: string | undefined;
  cancel_url?: string | undefined;
}

export interface CheckoutResult {
  status: number;
  body: unknown;
  replayed: boolean;
}

/** Minimal shape of the Stripe event objects this service reads. */
export interface StripeEvent {
  id: string;
  type: string;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
/** Stripe expires the session itself at expires_at; the sweeper waits a little longer as a backstop. */
export const SWEEP_GRACE_MS = 5 * 60_000;

export class OrderService {
  constructor(
    private readonly deps: Deps,
    private readonly carts: CartService,
    private readonly gateway: PaymentGateway | null,
  ) {}

  private get db() {
    return this.deps.db;
  }

  // ---------------------------------------------------------------- reads

  get(id: string): OrderRow | undefined {
    return this.db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
  }

  require(id: string): OrderRow {
    const o = this.get(id);
    if (!o) throw notFound('Order');
    return o;
  }

  items(orderId: string): OrderItemRow[] {
    return this.db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid').all(orderId) as OrderItemRow[];
  }

  events(orderId: string): OrderEventRow[] {
    return this.db.prepare('SELECT * FROM order_events WHERE order_id = ? ORDER BY id').all(orderId) as OrderEventRow[];
  }

  /** Owner, admin, or the holder of the guest order token. Everything else is a 404. */
  resolveForViewer(id: string, viewer: { userId?: string | null; isAdmin?: boolean; orderToken?: string | null }): OrderRow {
    const o = this.get(id);
    if (!o) throw notFound('Order');
    if (viewer.isAdmin) return o;
    if (viewer.userId && o.user_id === viewer.userId) return o;
    if (viewer.orderToken) {
      const a = Buffer.from(sha256(viewer.orderToken), 'hex');
      const b = Buffer.from(o.access_token_hash, 'hex');
      if (a.length === b.length && timingSafeEqual(a, b)) return o;
    }
    throw notFound('Order');
  }

  getBySessionId(sessionId: string): OrderRow | undefined {
    return this.db.prepare('SELECT * FROM orders WHERE stripe_checkout_session_id = ?').get(sessionId) as OrderRow | undefined;
  }

  list(q: { userId?: string; status?: OrderStatus; email?: string; limit?: number; cursor?: string }) {
    const limit = q.limit ?? 20;
    const where: string[] = [];
    const params: Record<string, unknown> = { limit: limit + 1 };
    if (q.userId) {
      where.push('user_id = @userId');
      params.userId = q.userId;
    }
    if (q.status) {
      where.push('status = @status');
      params.status = q.status;
    }
    if (q.email) {
      where.push('email = @email COLLATE NOCASE');
      params.email = q.email;
    }
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      where.push('(created_at < @cv OR (created_at = @cv AND id < @cid))');
      params.cv = String(c.v);
      params.cid = c.id;
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, id DESC LIMIT @limit`,
      )
      .all(params) as OrderRow[];
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return { rows: page, next_cursor: more && last ? encodeCursor({ v: last.created_at, id: last.id }) : null };
  }

  // ---------------------------------------------------------------- checkout

  private redirectUrl(given: string | undefined, fallbackPath: string): string {
    const storefront = new URL(this.deps.config.STOREFRONT_URL);
    if (!given) return new URL(fallbackPath, storefront).toString();
    let url: URL;
    try {
      url = new URL(given);
    } catch {
      throw badRequest('invalid_redirect_url', 'Redirect URL must be absolute');
    }
    const allowed = new Set([storefront.origin, new URL(this.deps.config.PUBLIC_BASE_URL).origin, ...this.deps.config.ALLOWED_REDIRECT_ORIGINS.map((o) => new URL(o).origin)]);
    // Only known origins: otherwise the API becomes an open redirect wearing Stripe's domain.
    if (!allowed.has(url.origin)) throw badRequest('redirect_not_allowed', `Redirects to ${url.origin} are not allowed`);
    return given;
  }

  /**
   * Turns an open cart into a pending order, reserving stock atomically, then opens a Stripe
   * Checkout Session. Retries with the same Idempotency-Key replay the first response.
   */
  async checkout(cartId: string, access: CartAccess, input: CheckoutInput, idempotencyKey: string): Promise<CheckoutResult> {
    if (!this.gateway) throw new AppError(503, 'payments_unavailable', 'Payments are not configured on this server');
    const cartForAccess = this.carts.findAccessible(cartId, access);
    const scope = `checkout:${cartForAccess.id}`;
    const requestHash = sha256(JSON.stringify([input.email ?? null, input.success_url ?? null, input.cancel_url ?? null]));

    const prior = this.db.prepare('SELECT * FROM idempotency_keys WHERE scope = ? AND key = ?').get(scope, idempotencyKey) as
      | { request_hash: string; status_code: number | null; response: string | null }
      | undefined;
    if (prior) {
      if (prior.request_hash !== requestHash) {
        throw new AppError(422, 'idempotency_key_reused', 'This Idempotency-Key was used with a different request body');
      }
      if (prior.response === null || prior.status_code === null) {
        throw conflict('idempotency_in_progress', 'A request with this Idempotency-Key is still being processed');
      }
      return { status: prior.status_code, body: JSON.parse(prior.response), replayed: true };
    }

    const cart = this.carts.resolve(cartId, access); // must be open and unexpired now
    let email: string;
    if (cart.user_id) {
      const user = this.db.prepare('SELECT email FROM users WHERE id = ?').get(cart.user_id) as { email: string } | undefined;
      if (!user) throw notFound('Cart');
      email = user.email;
    } else {
      if (!input.email) throw badRequest('email_required', 'An email address is required for guest checkout');
      email = input.email;
    }
    const successUrl = this.redirectUrl(input.success_url, '/checkout/success');
    const cancelUrl = this.redirectUrl(input.cancel_url, '/checkout/cancelled');

    const orderToken = randomBytes(32).toString('base64url');
    const order = this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO idempotency_keys (scope, key, request_hash, created_at) VALUES (?, ?, ?, ?)')
        .run(scope, idempotencyKey, requestHash, isoNow(this.deps));
      return this.createPendingOrder(cart, email, sha256(orderToken));
    })();

    const items = this.items(order.id);
    const lines: CheckoutLine[] = items.map((i) => ({
      name: i.title && i.title !== 'Default' ? `${i.product_name} (${i.title})` : i.product_name,
      unit_amount: i.unit_amount,
      quantity: i.quantity,
    }));
    if (order.tax > 0) lines.push({ name: 'Tax', unit_amount: order.tax, quantity: 1 });

    let session;
    try {
      session = await this.gateway.createCheckoutSession({
        orderId: order.id,
        orderNumber: order.number,
        currency: order.currency,
        email,
        lines,
        successUrl: withSessionPlaceholder(successUrl),
        cancelUrl,
        expiresAt: Math.floor(Date.parse(order.reservation_expires_at) / 1000),
        idempotencyKey: `checkout_${order.id}`,
      });
    } catch (err) {
      this.db.transaction(() => {
        this.changeStatus(order.id, 'pending_payment', 'cancelled', 'payment_provider_error', 'system');
        this.releaseStock(order.id);
        this.reopenCart(cart);
        // Forget the key: the shopper may retry the same request once the provider recovers.
        this.db.prepare('DELETE FROM idempotency_keys WHERE scope = ? AND key = ?').run(scope, idempotencyKey);
      })();
      throw new AppError(502, 'payment_provider_error', 'Could not start the payment, please try again', {
        reason: (err as Error).message,
      });
    }

    const body = this.db.transaction(() => {
      this.db
        .prepare('UPDATE orders SET stripe_checkout_session_id = ?, checkout_url = ?, updated_at = ? WHERE id = ?')
        .run(session.id, session.url, isoNow(this.deps), order.id);
      const fresh = this.require(order.id);
      const response = { order: this.view(fresh, 'customer'), checkout_url: session.url, order_token: orderToken };
      this.db
        .prepare('UPDATE idempotency_keys SET status_code = 201, response = ? WHERE scope = ? AND key = ?')
        .run(JSON.stringify(response), scope, idempotencyKey);
      return response;
    })();
    return { status: 201, body, replayed: false };
  }

  /** Must run inside a transaction. */
  private createPendingOrder(cart: CartRow, email: string, tokenHash: string): OrderRow {
    const view = this.carts.view(cart);
    if (!view.checkout_ready) {
      throw conflict(
        'cart_not_ready',
        view.lines.length === 0 ? 'Cart is empty' : 'Some items can no longer be bought as they are',
        view.lines.filter((l) => l.issue).map((l) => ({ variant_id: l.variant_id, issue: l.issue, available: l.available_quantity })),
      );
    }
    const now = isoNow(this.deps);
    const { seq } = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM orders').get() as { seq: number };
    const order: OrderRow = {
      id: newId('ord'),
      seq,
      number: `HC-${String(seq).padStart(6, '0')}`,
      user_id: cart.user_id,
      cart_id: cart.id,
      email,
      status: 'pending_payment',
      currency: view.currency,
      subtotal: view.totals.subtotal,
      tax: view.totals.tax,
      total: view.totals.total,
      access_token_hash: tokenHash,
      stripe_checkout_session_id: null,
      stripe_payment_intent_id: null,
      checkout_url: null,
      reservation_expires_at: new Date(
        this.deps.clock().getTime() + this.deps.config.CHECKOUT_RESERVATION_MINUTES * 60_000,
      ).toISOString(),
      stock_state: 'reserved',
      attention: null,
      paid_at: null,
      fulfilled_at: null,
      created_at: now,
      updated_at: now,
    };
    this.db
      .prepare(
        `INSERT INTO orders VALUES (@id, @seq, @number, @user_id, @cart_id, @email, @status, @currency, @subtotal, @tax,
          @total, @access_token_hash, @stripe_checkout_session_id, @stripe_payment_intent_id, @checkout_url,
          @reservation_expires_at, @stock_state, @attention, @paid_at, @fulfilled_at, @created_at, @updated_at)`,
      )
      .run(order);
    const insertItem = this.db.prepare(
      `INSERT INTO order_items (order_id, variant_id, sku, product_name, title, unit_amount, quantity, line_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // The guard in the WHERE clause is the real oversell protection: it holds even if two
    // checkouts priced the same last unit as available a moment ago.
    const reserve = this.db.prepare(
      `UPDATE variants SET stock_reserved = stock_reserved + @q, updated_at = @now
       WHERE id = @id AND stock_on_hand - stock_reserved >= @q`,
    );
    for (const l of view.lines) {
      insertItem.run(order.id, l.variant_id, l.sku, l.product_name, l.title, l.unit_amount, l.quantity, l.line_total);
      if (reserve.run({ id: l.variant_id, q: l.quantity, now }).changes !== 1) {
        throw conflict('insufficient_stock', `Not enough stock for ${l.sku}`, { variant_id: l.variant_id });
      }
    }
    this.db.prepare("UPDATE carts SET status = 'converted', updated_at = ? WHERE id = ?").run(now, cart.id);
    this.recordEvent(order.id, null, 'pending_payment', 'checkout_started', 'customer');
    return order;
  }

  private reopenCart(cart: CartRow) {
    if (cart.user_id) {
      const other = this.db.prepare("SELECT 1 FROM carts WHERE user_id = ? AND status = 'open'").get(cart.user_id);
      if (other) return; // the customer already started a new cart; keep that one
    }
    this.db.prepare("UPDATE carts SET status = 'open', updated_at = ? WHERE id = ? AND status = 'converted'").run(isoNow(this.deps), cart.id);
  }

  // ---------------------------------------------------------------- state + stock (inside transactions)

  private recordEvent(orderId: string, from: OrderStatus | null, to: OrderStatus, reason: string, actor: Actor) {
    this.db
      .prepare('INSERT INTO order_events (order_id, from_status, to_status, reason, actor, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(orderId, from, to, reason, actor, isoNow(this.deps));
  }

  /** Compare-and-set on status, so concurrent writers cannot both win. */
  private changeStatus(orderId: string, from: OrderStatus, to: OrderStatus, reason: string, actor: Actor) {
    if (!canTransition(from, to)) throw conflict('invalid_transition', `Order cannot go from ${from} to ${to}`);
    const now = isoNow(this.deps);
    const res = this.db
      .prepare(
        `UPDATE orders SET status = @to, updated_at = @now,
           paid_at = CASE WHEN @to = 'paid' THEN @now ELSE paid_at END,
           fulfilled_at = CASE WHEN @to = 'fulfilled' THEN @now ELSE fulfilled_at END,
           checkout_url = CASE WHEN @to = 'pending_payment' THEN checkout_url ELSE NULL END
         WHERE id = @id AND status = @from`,
      )
      .run({ id: orderId, from, to, now });
    if (res.changes !== 1) throw conflict('order_changed', 'Order was modified concurrently, reload and retry');
    this.recordEvent(orderId, from, to, reason, actor);
  }

  private setStockState(orderId: string, from: StockState, to: StockState) {
    const res = this.db.prepare('UPDATE orders SET stock_state = ? WHERE id = ? AND stock_state = ?').run(to, orderId, from);
    if (res.changes !== 1) throw conflict('order_changed', 'Order stock state changed concurrently');
  }

  private releaseStock(orderId: string) {
    const now = isoNow(this.deps);
    for (const i of this.items(orderId)) {
      this.db
        .prepare('UPDATE variants SET stock_reserved = stock_reserved - ?, updated_at = ? WHERE id = ?')
        .run(i.quantity, now, i.variant_id);
    }
    this.setStockState(orderId, 'reserved', 'released');
  }

  /** Reservation becomes a sale: the units leave on-hand stock. */
  private commitStock(orderId: string) {
    const now = isoNow(this.deps);
    for (const i of this.items(orderId)) {
      this.db
        .prepare(
          'UPDATE variants SET stock_on_hand = stock_on_hand - @q, stock_reserved = stock_reserved - @q, updated_at = @now WHERE id = @id',
        )
        .run({ q: i.quantity, now, id: i.variant_id });
    }
    this.setStockState(orderId, 'reserved', 'committed');
  }

  /** Late payment after release: take the units again only if every line is still available. */
  private recommitReleasedStock(orderId: string): boolean {
    const items = this.items(orderId);
    const short = items.some((i) => {
      const v = this.db.prepare('SELECT stock_on_hand - stock_reserved AS a FROM variants WHERE id = ?').get(i.variant_id) as { a: number };
      return v.a < i.quantity;
    });
    if (short) return false;
    const now = isoNow(this.deps);
    for (const i of items) {
      this.db
        .prepare('UPDATE variants SET stock_on_hand = stock_on_hand - ?, updated_at = ? WHERE id = ?')
        .run(i.quantity, now, i.variant_id);
    }
    this.setStockState(orderId, 'released', 'committed');
    return true;
  }

  private restock(orderId: string) {
    const now = isoNow(this.deps);
    for (const i of this.items(orderId)) {
      this.db.prepare('UPDATE variants SET stock_on_hand = stock_on_hand + ?, updated_at = ? WHERE id = ?').run(i.quantity, now, i.variant_id);
    }
    this.setStockState(orderId, 'committed', 'restocked');
  }

  private flag(orderId: string, attention: string) {
    this.db.prepare('UPDATE orders SET attention = ?, updated_at = ? WHERE id = ?').run(attention, isoNow(this.deps), orderId);
  }

  /** Must run inside a transaction. Returns a short outcome for the webhook log. */
  private markPaid(order: OrderRow, payment: { amount?: unknown; currency?: unknown; paymentIntent?: unknown }, reason: string): string {
    if (order.status === 'paid' || order.status === 'fulfilled' || order.status === 'refunded') return 'already_paid';
    if (payment.amount !== order.total || String(payment.currency).toLowerCase() !== order.currency) {
      this.flag(order.id, 'amount_mismatch');
      return 'amount_mismatch';
    }
    if (typeof payment.paymentIntent === 'string') {
      this.db.prepare('UPDATE orders SET stripe_payment_intent_id = ? WHERE id = ?').run(payment.paymentIntent, order.id);
    }
    if (order.status === 'pending_payment') {
      this.commitStock(order.id);
      this.changeStatus(order.id, 'pending_payment', 'paid', reason, 'stripe');
      return 'paid';
    }
    // expired or cancelled locally, but the customer paid anyway
    const ok = order.stock_state === 'released' && this.recommitReleasedStock(order.id);
    this.changeStatus(order.id, order.status, 'paid', `${reason}_after_${order.status}`, 'stripe');
    if (!ok) {
      this.flag(order.id, 'paid_without_stock');
      return 'paid_without_stock';
    }
    return 'paid_late';
  }

  private endPending(order: OrderRow, to: 'expired' | 'cancelled', reason: string, actor: Actor): string {
    if (order.status !== 'pending_payment') return `ignored_${order.status}`;
    this.changeStatus(order.id, 'pending_payment', to, reason, actor);
    this.releaseStock(order.id);
    return to;
  }

  // ---------------------------------------------------------------- webhooks

  private orderForSession(obj: Record<string, unknown>): OrderRow | undefined {
    const byId = typeof obj.id === 'string'
      ? (this.db.prepare('SELECT * FROM orders WHERE stripe_checkout_session_id = ?').get(obj.id) as OrderRow | undefined)
      : undefined;
    if (byId) return byId;
    const meta = (obj.metadata ?? {}) as Record<string, unknown>;
    const ref = typeof meta.order_id === 'string' ? meta.order_id : typeof obj.client_reference_id === 'string' ? obj.client_reference_id : null;
    return ref ? this.get(ref) : undefined;
  }

  /**
   * Applies one verified Stripe event exactly once. Duplicate deliveries are acknowledged
   * without side effects; a failed attempt is recorded and re-run on Stripe's retry.
   */
  handleStripeEvent(event: StripeEvent): { duplicate: boolean; outcome: string } {
    const now = isoNow(this.deps);
    return this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)').run(event.id, event.type, now);
      const row = this.db.prepare('SELECT processed_at, outcome FROM stripe_events WHERE id = ?').get(event.id) as {
        processed_at: string | null;
        outcome: string | null;
      };
      if (row.processed_at) return { duplicate: true, outcome: row.outcome ?? 'processed' };
      const outcome = this.applyEvent(event);
      this.db
        .prepare('UPDATE stripe_events SET processed_at = ?, outcome = ?, attempts = attempts + 1, error = NULL WHERE id = ?')
        .run(now, outcome, event.id);
      return { duplicate: false, outcome };
    })();
  }

  /** Records a failed attempt outside the rolled-back transaction. */
  recordEventFailure(event: Pick<StripeEvent, 'id' | 'type'>, error: string) {
    this.db
      .prepare(
        `INSERT INTO stripe_events (id, type, received_at, attempts, error) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (id) DO UPDATE SET attempts = attempts + 1, error = excluded.error`,
      )
      .run(event.id, event.type, isoNow(this.deps), error.slice(0, 500));
  }

  private applyEvent(event: StripeEvent): string {
    const obj = event.data?.object ?? {};
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const order = this.orderForSession(obj);
        if (!order) return 'order_not_found';
        if (obj.payment_status !== 'paid' && obj.payment_status !== 'no_payment_required') {
          // Delayed methods (e.g. bank debits) complete the session before the money arrives.
          if (typeof obj.payment_intent === 'string') {
            this.db.prepare('UPDATE orders SET stripe_payment_intent_id = ? WHERE id = ?').run(obj.payment_intent, order.id);
          }
          return 'awaiting_async_payment';
        }
        return this.markPaid(order, { amount: obj.amount_total, currency: obj.currency, paymentIntent: obj.payment_intent }, event.type);
      }
      case 'checkout.session.async_payment_failed': {
        const order = this.orderForSession(obj);
        if (!order) return 'order_not_found';
        return this.endPending(order, 'cancelled', 'async_payment_failed', 'stripe');
      }
      case 'checkout.session.expired': {
        const order = this.orderForSession(obj);
        if (!order) return 'order_not_found';
        return this.endPending(order, 'expired', 'checkout_session_expired', 'stripe');
      }
      case 'charge.refunded': {
        const pi = obj.payment_intent;
        const order =
          typeof pi === 'string'
            ? (this.db.prepare('SELECT * FROM orders WHERE stripe_payment_intent_id = ?').get(pi) as OrderRow | undefined)
            : undefined;
        if (!order) return 'order_not_found';
        if (order.status === 'refunded') return 'already_refunded';
        if (obj.refunded !== true) {
          this.flag(order.id, 'partial_refund');
          return 'partial_refund';
        }
        if (!canTransition(order.status, 'refunded')) return `ignored_${order.status}`;
        // Stock is not returned automatically: goods may already be with the customer.
        this.changeStatus(order.id, order.status, 'refunded', 'charge_refunded', 'stripe');
        return 'refunded';
      }
      default:
        return 'ignored_type';
    }
  }

  // ---------------------------------------------------------------- admin + housekeeping

  fulfil(orderId: string): OrderRow {
    this.db.transaction(() => {
      const o = this.require(orderId);
      if (o.status !== 'paid') throw conflict('invalid_transition', `Only paid orders can be fulfilled (order is ${o.status})`);
      this.changeStatus(o.id, 'paid', 'fulfilled', 'fulfilled_by_admin', 'admin');
    })();
    return this.require(orderId);
  }

  /** Pending: release stock and stop the session. Paid and not shipped: refund and restock. */
  async cancel(orderId: string): Promise<OrderRow> {
    const o = this.require(orderId);
    if (o.status === 'pending_payment') {
      this.db.transaction(() => this.endPending(this.require(orderId), 'cancelled', 'cancelled_by_admin', 'admin'))();
      const after = this.require(orderId);
      if (after.status === 'cancelled' && o.stripe_checkout_session_id && this.gateway) {
        await this.gateway.expireCheckoutSession(o.stripe_checkout_session_id).catch(() => {
          this.flag(orderId, 'session_expire_failed');
        });
      }
      return this.require(orderId);
    }
    if (o.status === 'paid') {
      if (!o.stripe_payment_intent_id || !this.gateway) {
        throw conflict('refund_unavailable', 'This order has no payment that can be refunded automatically');
      }
      try {
        await this.gateway.refund(o.stripe_payment_intent_id, `refund_${o.id}`);
      } catch (err) {
        throw new AppError(502, 'payment_provider_error', 'The refund could not be issued', { reason: (err as Error).message });
      }
      this.db.transaction(() => {
        const cur = this.require(orderId);
        if (cur.status !== 'paid') return; // a refund webhook or another admin got there first
        this.changeStatus(cur.id, 'paid', 'refunded', 'cancelled_by_admin', 'admin');
        if (cur.stock_state === 'committed') this.restock(cur.id);
      })();
      return this.require(orderId);
    }
    throw conflict('invalid_transition', `A ${o.status} order cannot be cancelled`);
  }

  /**
   * Releases reservations whose payment window has passed (backstop for a missed
   * `checkout.session.expired` webhook) and forgets stale idempotency keys.
   */
  async sweep(): Promise<{ expired: string[] }> {
    const nowMs = this.deps.clock().getTime();
    const cutoff = new Date(nowMs - SWEEP_GRACE_MS).toISOString();
    const stale = this.db
      .prepare("SELECT * FROM orders WHERE status = 'pending_payment' AND reservation_expires_at <= ? ORDER BY reservation_expires_at LIMIT 200")
      .all(cutoff) as OrderRow[];
    const expired: string[] = [];
    for (const o of stale) {
      const outcome = this.db.transaction(() => {
        const cur = this.require(o.id);
        return this.endPending(cur, 'expired', 'reservation_timeout', 'system');
      })();
      if (outcome !== 'expired') continue;
      expired.push(o.id);
      if (o.stripe_checkout_session_id && this.gateway) {
        await this.gateway.expireCheckoutSession(o.stripe_checkout_session_id).catch(() => undefined);
      }
    }
    this.db
      .prepare('DELETE FROM idempotency_keys WHERE created_at < ? AND response IS NOT NULL')
      .run(new Date(nowMs - IDEMPOTENCY_TTL_MS).toISOString());
    return { expired };
  }

  // ---------------------------------------------------------------- views

  view(o: OrderRow, mode: 'customer' | 'admin') {
    const base = {
      id: o.id,
      number: o.number,
      status: o.status,
      email: o.email,
      customer_id: o.user_id,
      currency: o.currency,
      lines: this.items(o.id).map((i) => ({
        variant_id: i.variant_id,
        sku: i.sku,
        product_name: i.product_name,
        title: i.title,
        unit_amount: i.unit_amount,
        quantity: i.quantity,
        line_total: i.line_total,
      })),
      totals: { subtotal: o.subtotal, tax: o.tax, total: o.total },
      checkout_url: o.status === 'pending_payment' ? o.checkout_url : null,
      payment_due_by: o.status === 'pending_payment' ? o.reservation_expires_at : null,
      paid_at: o.paid_at,
      fulfilled_at: o.fulfilled_at,
      created_at: o.created_at,
      updated_at: o.updated_at,
    };
    if (mode === 'customer') return base;
    return {
      ...base,
      stock_state: o.stock_state,
      attention: o.attention,
      stripe_checkout_session_id: o.stripe_checkout_session_id,
      stripe_payment_intent_id: o.stripe_payment_intent_id,
      events: this.events(o.id).map((e) => ({ from: e.from_status, to: e.to_status, reason: e.reason, actor: e.actor, at: e.at })),
    };
  }
}

/** Stripe substitutes {CHECKOUT_SESSION_ID} so the storefront can look the session up. */
function withSessionPlaceholder(url: string): string {
  if (url.includes('{CHECKOUT_SESSION_ID}')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`;
}
