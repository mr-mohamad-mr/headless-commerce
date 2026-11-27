import type { Deps } from '../../context.js';
import { isoNow } from '../../context.js';
import { decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { newId } from '../../lib/ids.js';
import { assertAmount } from '../../lib/money.js';
import { escapeLike, slugify } from '../../lib/validation.js';

export type ProductStatus = 'draft' | 'active' | 'archived';

export interface CategoryRow {
  id: string;
  slug: string;
  name: string;
  parent_id: string | null;
  created_at: string;
}

export interface ProductRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  status: ProductStatus;
  category_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface VariantRow {
  id: string;
  product_id: string;
  sku: string;
  title: string;
  price_amount: number;
  currency: string;
  stock_on_hand: number;
  stock_reserved: number;
  attributes: string;
  is_active: 0 | 1;
  position: number;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface VariantInput {
  sku: string;
  title: string;
  price_amount: number;
  stock_on_hand?: number;
  attributes?: Record<string, string>;
  is_active?: boolean;
}

export interface ProductInput {
  name: string;
  slug?: string;
  description?: string;
  status?: ProductStatus;
  category_id?: string | null;
  variants?: VariantInput[];
}

export interface ListQuery {
  q?: string;
  category?: string;
  sort?: 'newest' | 'name';
  limit?: number;
  cursor?: string;
  /** Admin listings see every status; public listings only `active`. */
  statuses?: ProductStatus[];
}

export const available = (v: Pick<VariantRow, 'stock_on_hand' | 'stock_reserved'>) =>
  Math.max(0, v.stock_on_hand - v.stock_reserved);

function uniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export class CatalogService {
  constructor(private readonly deps: Deps) {}

  private get db() {
    return this.deps.db;
  }

  // ---------- categories ----------

  listCategories(): CategoryRow[] {
    return this.db.prepare('SELECT * FROM categories ORDER BY name, id').all() as CategoryRow[];
  }

  getCategory(id: string): CategoryRow {
    const row = this.db.prepare('SELECT * FROM categories WHERE id = ?').get(id) as CategoryRow | undefined;
    if (!row) throw notFound('Category');
    return row;
  }

  createCategory(input: { name: string; slug?: string; parent_id?: string | null }): CategoryRow {
    const slug = input.slug ?? slugify(input.name);
    if (!slug) throw badRequest('invalid_slug', 'Could not derive a slug from the name; provide one');
    if (input.parent_id) this.getCategory(input.parent_id);
    const row: CategoryRow = {
      id: newId('cat'),
      slug,
      name: input.name,
      parent_id: input.parent_id ?? null,
      created_at: isoNow(this.deps),
    };
    try {
      this.db.prepare('INSERT INTO categories VALUES (@id, @slug, @name, @parent_id, @created_at)').run(row);
    } catch (err) {
      if (uniqueViolation(err)) throw conflict('slug_taken', `Category slug "${slug}" is already in use`);
      throw err;
    }
    return row;
  }

  updateCategory(id: string, patch: { name?: string; slug?: string; parent_id?: string | null }): CategoryRow {
    const current = this.getCategory(id);
    if (patch.parent_id !== undefined && patch.parent_id !== null) {
      this.getCategory(patch.parent_id);
      // Walk up from the new parent; reaching `id` means the move would create a cycle.
      const ancestors = this.db
        .prepare(
          `WITH RECURSIVE up(id, parent_id) AS (
             SELECT id, parent_id FROM categories WHERE id = ?
             UNION SELECT c.id, c.parent_id FROM categories c JOIN up ON c.id = up.parent_id)
           SELECT id FROM up`,
        )
        .all(patch.parent_id) as { id: string }[];
      if (ancestors.some((a) => a.id === id)) {
        throw badRequest('category_cycle', 'A category cannot be moved under itself or its descendants');
      }
    }
    const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) } as CategoryRow;
    try {
      this.db.prepare('UPDATE categories SET name = @name, slug = @slug, parent_id = @parent_id WHERE id = @id').run(next);
    } catch (err) {
      if (uniqueViolation(err)) throw conflict('slug_taken', `Category slug "${next.slug}" is already in use`);
      throw err;
    }
    return next;
  }

  deleteCategory(id: string): void {
    this.getCategory(id);
    // Children move up to the deleted category's parent; products keep existing, uncategorised.
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE categories SET parent_id = (SELECT parent_id FROM categories WHERE id = ?) WHERE parent_id = ?')
        .run(id, id);
      this.db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    })();
  }

  private categoryAndDescendants(slugOrId: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM categories WHERE slug = @key OR id = @key
           UNION SELECT c.id FROM categories c JOIN tree ON c.parent_id = tree.id)
         SELECT id FROM tree`,
      )
      .all({ key: slugOrId }) as { id: string }[];
    return rows.map((r) => r.id);
  }

  // ---------- products ----------

  getProductRow(idOrSlug: string): ProductRow | undefined {
    return this.db.prepare('SELECT * FROM products WHERE id = @key OR slug = @key').get({ key: idOrSlug }) as ProductRow | undefined;
  }

  requireProduct(idOrSlug: string): ProductRow {
    const row = this.getProductRow(idOrSlug);
    if (!row) throw notFound('Product');
    return row;
  }

  variantsFor(productIds: string[]): Map<string, VariantRow[]> {
    const map = new Map<string, VariantRow[]>(productIds.map((id) => [id, []]));
    if (productIds.length === 0) return map;
    const placeholders = productIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM variants WHERE product_id IN (${placeholders}) ORDER BY position, created_at, id`)
      .all(...productIds) as VariantRow[];
    for (const v of rows) map.get(v.product_id)!.push(v);
    return map;
  }

  getVariant(id: string): VariantRow {
    const row = this.db.prepare('SELECT * FROM variants WHERE id = ?').get(id) as VariantRow | undefined;
    if (!row) throw notFound('Variant');
    return row;
  }

  createProduct(input: ProductInput): ProductRow {
    const slug = input.slug ?? slugify(input.name);
    if (!slug) throw badRequest('invalid_slug', 'Could not derive a slug from the name; provide one');
    if (input.category_id) this.getCategory(input.category_id);
    const status = input.status ?? 'draft';
    if (status === 'active' && !(input.variants?.length)) {
      throw badRequest('no_variants', 'An active product needs at least one variant');
    }
    const now = isoNow(this.deps);
    const row: ProductRow = {
      id: newId('prod'),
      slug,
      name: input.name,
      description: input.description ?? '',
      status,
      category_id: input.category_id ?? null,
      created_at: now,
      updated_at: now,
    };
    this.db.transaction(() => {
      try {
        this.db
          .prepare(
            'INSERT INTO products VALUES (@id, @slug, @name, @description, @status, @category_id, @created_at, @updated_at)',
          )
          .run(row);
      } catch (err) {
        if (uniqueViolation(err)) throw conflict('slug_taken', `Product slug "${slug}" is already in use`);
        throw err;
      }
      (input.variants ?? []).forEach((v, i) => this.insertVariant(row.id, v, i));
    })();
    return row;
  }

  private insertVariant(productId: string, v: VariantInput, position: number): VariantRow {
    const now = isoNow(this.deps);
    const row: VariantRow = {
      id: newId('var'),
      product_id: productId,
      sku: v.sku,
      title: v.title,
      price_amount: assertAmount(v.price_amount, 'price_amount'),
      currency: this.deps.config.CURRENCY,
      stock_on_hand: v.stock_on_hand ?? 0,
      stock_reserved: 0,
      attributes: JSON.stringify(v.attributes ?? {}),
      is_active: v.is_active === false ? 0 : 1,
      position,
      version: 1,
      created_at: now,
      updated_at: now,
    };
    try {
      this.db
        .prepare(
          `INSERT INTO variants VALUES (@id, @product_id, @sku, @title, @price_amount, @currency, @stock_on_hand,
             @stock_reserved, @attributes, @is_active, @position, @version, @created_at, @updated_at)`,
        )
        .run(row);
    } catch (err) {
      if (uniqueViolation(err)) throw conflict('sku_taken', `SKU "${v.sku}" is already in use`);
      throw err;
    }
    return row;
  }

  addVariant(productId: string, v: VariantInput): VariantRow {
    const product = this.requireProduct(productId);
    const max = this.db
      .prepare('SELECT COALESCE(MAX(position), -1) AS m FROM variants WHERE product_id = ?')
      .get(product.id) as { m: number };
    return this.db.transaction(() => {
      const row = this.insertVariant(product.id, v, max.m + 1);
      this.touchProduct(product.id);
      return row;
    })();
  }

  private touchProduct(id: string) {
    this.db.prepare('UPDATE products SET updated_at = ? WHERE id = ?').run(isoNow(this.deps), id);
  }

  updateProduct(
    id: string,
    patch: { name?: string; slug?: string; description?: string; status?: ProductStatus; category_id?: string | null },
  ): ProductRow {
    const current = this.requireProduct(id);
    if (patch.category_id) this.getCategory(patch.category_id);
    if (patch.status === 'active' && current.status !== 'active') {
      const count = this.db
        .prepare('SELECT COUNT(*) AS n FROM variants WHERE product_id = ? AND is_active = 1')
        .get(current.id) as { n: number };
      if (count.n === 0) throw badRequest('no_variants', 'An active product needs at least one active variant');
    }
    const next: ProductRow = {
      ...current,
      ...(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<ProductRow>),
      updated_at: isoNow(this.deps),
    };
    try {
      this.db
        .prepare(
          `UPDATE products SET slug = @slug, name = @name, description = @description, status = @status,
             category_id = @category_id, updated_at = @updated_at WHERE id = @id`,
        )
        .run(next);
    } catch (err) {
      if (uniqueViolation(err)) throw conflict('slug_taken', `Product slug "${next.slug}" is already in use`);
      throw err;
    }
    return next;
  }

  /** Products are archived, never hard-deleted: carts and (later) orders reference their variants. */
  archiveProduct(id: string): ProductRow {
    return this.updateProduct(id, { status: 'archived' });
  }

  /**
   * Updates a variant. `expected_version` gives optimistic concurrency for admin edits;
   * `stock_adjustment` is a relative change applied atomically (safe under concurrent edits).
   */
  updateVariant(
    id: string,
    patch: {
      title?: string;
      price_amount?: number;
      stock_on_hand?: number;
      stock_adjustment?: number;
      attributes?: Record<string, string>;
      is_active?: boolean;
      expected_version?: number;
    },
  ): VariantRow {
    if (patch.stock_on_hand !== undefined && patch.stock_adjustment !== undefined) {
      throw badRequest('conflicting_stock_fields', 'Send either stock_on_hand or stock_adjustment, not both');
    }
    if (patch.price_amount !== undefined) assertAmount(patch.price_amount, 'price_amount');
    return this.db.transaction(() => {
      const current = this.getVariant(id);
      if (patch.expected_version !== undefined && patch.expected_version !== current.version) {
        throw conflict('version_conflict', 'The variant was modified by someone else; reload and retry', {
          current_version: current.version,
        });
      }
      let stock = current.stock_on_hand;
      if (patch.stock_on_hand !== undefined) stock = patch.stock_on_hand;
      if (patch.stock_adjustment !== undefined) stock = current.stock_on_hand + patch.stock_adjustment;
      if (stock < 0) throw conflict('negative_stock', 'Stock on hand cannot go below zero');
      if (stock < current.stock_reserved) {
        throw conflict('stock_below_reserved', 'Stock on hand cannot go below the quantity reserved for pending orders', {
          reserved: current.stock_reserved,
        });
      }
      const next: VariantRow = {
        ...current,
        title: patch.title ?? current.title,
        price_amount: patch.price_amount ?? current.price_amount,
        stock_on_hand: stock,
        attributes: patch.attributes ? JSON.stringify(patch.attributes) : current.attributes,
        is_active: patch.is_active === undefined ? current.is_active : patch.is_active ? 1 : 0,
        version: current.version + 1,
        updated_at: isoNow(this.deps),
      };
      const res = this.db
        .prepare(
          `UPDATE variants SET title = @title, price_amount = @price_amount, stock_on_hand = @stock_on_hand,
             attributes = @attributes, is_active = @is_active, version = @version, updated_at = @updated_at
           WHERE id = @id AND version = ${current.version}`,
        )
        .run(next);
      if (res.changes !== 1) throw conflict('version_conflict', 'The variant was modified concurrently; retry');
      this.touchProduct(current.product_id);
      return next;
    })();
  }

  listProducts(query: ListQuery): { rows: ProductRow[]; next_cursor: string | null } {
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
    const sort = query.sort ?? 'newest';
    const where: string[] = [];
    const params: unknown[] = [];

    const statuses = query.statuses ?? ['active'];
    where.push(`p.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);

    if (query.category) {
      const ids = this.categoryAndDescendants(query.category);
      if (ids.length === 0) return { rows: [], next_cursor: null };
      where.push(`p.category_id IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    }
    if (query.q) {
      const like = `%${escapeLike(query.q.trim())}%`;
      where.push(`(p.name LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM variants v WHERE v.product_id = p.id AND v.sku LIKE ? ESCAPE '\\'))`);
      params.push(like, like, like);
    }

    const [col, dir] = sort === 'name' ? (['p.name', 'ASC'] as const) : (['p.created_at', 'DESC'] as const);
    if (query.cursor) {
      const c = decodeCursor(query.cursor);
      const op = dir === 'ASC' ? '>' : '<';
      where.push(`(${col} ${op} ? OR (${col} = ? AND p.id ${op} ?))`);
      params.push(c.v, c.v, c.id);
    }

    const sql = `SELECT p.* FROM products p WHERE ${where.join(' AND ')}
      ORDER BY ${col} ${dir}, p.id ${dir} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as ProductRow[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      rows: page,
      next_cursor: hasMore && last ? encodeCursor({ v: sort === 'name' ? last.name : last.created_at, id: last.id }) : null,
    };
  }
}

