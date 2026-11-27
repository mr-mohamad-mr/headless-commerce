import type { CategoryRow, ProductRow, VariantRow } from './service.js';
import { available } from './service.js';

export function categoryView(c: CategoryRow) {
  return { id: c.id, slug: c.slug, name: c.name, parent_id: c.parent_id };
}

function publicVariant(v: VariantRow) {
  const qty = available(v);
  return {
    id: v.id,
    sku: v.sku,
    title: v.title,
    price: { amount: v.price_amount, currency: v.currency },
    attributes: JSON.parse(v.attributes) as Record<string, string>,
    available_quantity: qty,
    in_stock: qty > 0,
  };
}

function adminVariant(v: VariantRow) {
  return {
    ...publicVariant(v),
    is_active: v.is_active === 1,
    stock_on_hand: v.stock_on_hand,
    stock_reserved: v.stock_reserved,
    position: v.position,
    version: v.version,
    updated_at: v.updated_at,
  };
}

/** Public view hides inactive variants and stock internals; admin view shows everything. */
export function productView(
  p: ProductRow,
  variants: VariantRow[],
  categories: Map<string, CategoryRow>,
  mode: 'public' | 'admin' = 'public',
) {
  const visible = mode === 'public' ? variants.filter((v) => v.is_active === 1) : variants;
  const prices = visible.filter((v) => v.is_active === 1).map((v) => v.price_amount);
  const category = p.category_id ? categories.get(p.category_id) : undefined;
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    ...(mode === 'admin' ? { status: p.status } : {}),
    category: category ? categoryView(category) : null,
    price_range:
      prices.length > 0
        ? { min: Math.min(...prices), max: Math.max(...prices), currency: visible[0]!.currency }
        : null,
    in_stock: visible.some((v) => v.is_active === 1 && available(v) > 0),
    variants: visible.map(mode === 'admin' ? adminVariant : publicVariant),
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}
