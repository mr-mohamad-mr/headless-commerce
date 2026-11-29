import type { Deps } from '../../context.js';
import type { OrderStatus } from '../orders/service.js';

export const ORDER_STATUSES: readonly OrderStatus[] = ['pending_payment', 'paid', 'fulfilled', 'cancelled', 'expired', 'refunded'];
const DAY_MS = 24 * 60 * 60 * 1000;
const LOW_STOCK_LIMIT = 50;

export interface LowStockVariant {
  variant_id: string;
  product_id: string;
  product_name: string;
  sku: string;
  title: string;
  available: number;
  stock_on_hand: number;
  stock_reserved: number;
}

/** Read-only aggregates for the admin dashboard. Everything is computed in SQL, in minor units. */
export class AdminService {
  constructor(private readonly deps: Deps) {}

  private get db() {
    return this.deps.db;
  }

  /** Orders whose payment is kept (paid or fulfilled) with `paid_at` inside the trailing window. */
  private revenue(sinceMs: number) {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(total), 0) AS amount, COUNT(*) AS orders FROM orders
         WHERE status IN ('paid', 'fulfilled') AND paid_at >= ?`,
      )
      .get(new Date(sinceMs).toISOString()) as { amount: number; orders: number };
    return { amount: row.amount, orders: row.orders };
  }

  stats() {
    const now = this.deps.clock().getTime();
    const counts: Record<string, number> = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0]));
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all() as Array<{ status: string; n: number }>) {
      counts[r.status] = r.n;
    }
    const attention = this.db.prepare('SELECT COUNT(*) AS n FROM orders WHERE attention IS NOT NULL').get() as { n: number };
    const threshold = this.deps.config.LOW_STOCK_THRESHOLD;
    const lowStock = this.db
      .prepare(
        `SELECT v.id AS variant_id, p.id AS product_id, p.name AS product_name, v.sku, v.title,
                MAX(v.stock_on_hand - v.stock_reserved, 0) AS available,
                v.stock_on_hand, v.stock_reserved
         FROM variants v JOIN products p ON p.id = v.product_id
         WHERE p.status = 'active' AND v.is_active = 1 AND (v.stock_on_hand - v.stock_reserved) <= @threshold
         ORDER BY available ASC, p.name ASC, v.sku ASC LIMIT @limit`,
      )
      .all({ threshold, limit: LOW_STOCK_LIMIT }) as LowStockVariant[];
    const lowCount = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM variants v JOIN products p ON p.id = v.product_id
         WHERE p.status = 'active' AND v.is_active = 1 AND (v.stock_on_hand - v.stock_reserved) <= ?`,
      )
      .get(threshold) as { n: number };
    return {
      generated_at: new Date(now).toISOString(),
      currency: this.deps.config.CURRENCY,
      orders_by_status: counts,
      orders_needing_attention: attention.n,
      revenue: { last_7_days: this.revenue(now - 7 * DAY_MS), last_30_days: this.revenue(now - 30 * DAY_MS) },
      low_stock: { threshold, total: lowCount.n, variants: lowStock },
    };
  }
}
