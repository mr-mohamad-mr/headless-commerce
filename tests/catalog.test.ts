import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeApp, seedProduct, type TestCtx } from './helpers.js';

let ctx: TestCtx;
let admin: string;
beforeEach(async () => {
  ctx = await makeApp();
  admin = await ctx.adminToken();
});
afterEach(async () => ctx.close());

const tick = () => ctx.clock.advance(1000);

describe('admin catalogue', () => {
  it('requires an admin', async () => {
    expect((await ctx.req({ method: 'GET', url: '/v1/admin/products' })).status).toBe(401);
    const { token } = await ctx.customer();
    expect((await ctx.req({ method: 'POST', url: '/v1/admin/products', token, payload: { name: 'X' } })).status).toBe(403);
  });

  it('creates a product with variants and derives the slug', async () => {
    const p = await seedProduct(ctx, { name: 'Linen Shirt' }, [
      { sku: 'SHIRT-S', title: 'Small', price_amount: 4500, stock_on_hand: 3 },
      { sku: 'SHIRT-L', title: 'Large', price_amount: 4900, stock_on_hand: 0 },
    ]);
    expect(p.slug).toBe('linen-shirt');
    expect(p.status).toBe('active');
    expect(p.price_range).toEqual({ min: 4500, max: 4900, currency: 'usd' });
    expect(p.variants.map((v: any) => [v.sku, v.available_quantity, v.version])).toEqual([
      ['SHIRT-S', 3, 1],
      ['SHIRT-L', 0, 1],
    ]);
  });

  it('refuses an active product without variants, duplicate slugs and duplicate SKUs', async () => {
    const empty = await ctx.req({ method: 'POST', url: '/v1/admin/products', token: admin, payload: { name: 'Empty', status: 'active' } });
    expect(empty.body.error.code).toBe('no_variants');
    await seedProduct(ctx, { name: 'Mug', slug: 'mug' }, [{ sku: 'MUG-1', price_amount: 1200 }]);
    const dupSlug = await ctx.req({ method: 'POST', url: '/v1/admin/products', token: admin, payload: { name: 'Mug 2', slug: 'mug' } });
    expect([dupSlug.status, dupSlug.body.error.code]).toEqual([409, 'slug_taken']);
    const dupSku = await ctx.req({
      method: 'POST',
      url: '/v1/admin/products',
      token: admin,
      payload: { name: 'Cup', variants: [{ sku: 'mug-1', title: 'x', price_amount: 1 }] },
    });
    expect([dupSku.status, dupSku.body.error.code]).toEqual([409, 'sku_taken']);
    // The failed insert left nothing behind (transaction rolled back).
    const all = await ctx.req({ method: 'GET', url: '/v1/admin/products', token: admin });
    expect(all.body.data.map((p: any) => p.name)).toEqual(['Mug']);
  });

  it('validates money and payload shape', async () => {
    const res = await ctx.req({
      method: 'POST',
      url: '/v1/admin/products',
      token: admin,
      payload: { name: 'Bad', variants: [{ sku: 'B 1', title: 'x', price_amount: 9.99 }] },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details.map((d: any) => d.path).sort()).toEqual(['variants.0.price_amount', 'variants.0.sku']);
    const p = await seedProduct(ctx);
    const unknown = await ctx.req({ method: 'PATCH', url: `/v1/admin/products/${p.id}`, token: admin, payload: { price: 1 } });
    expect(unknown.status).toBe(400);
  });

  it('archives instead of deleting and hides drafts/archived from the storefront', async () => {
    const p = await seedProduct(ctx, { name: 'Lamp' });
    expect((await ctx.req({ method: 'GET', url: `/v1/products/${p.slug}` })).status).toBe(200);
    const archived = await ctx.req({ method: 'DELETE', url: `/v1/admin/products/${p.id}`, token: admin });
    expect(archived.body.status).toBe('archived');
    expect((await ctx.req({ method: 'GET', url: `/v1/products/${p.id}` })).status).toBe(404);
    expect((await ctx.req({ method: 'GET', url: `/v1/admin/products/${p.id}`, token: admin })).status).toBe(200);
  });

  it('updates variants with optimistic versions and atomic stock adjustments', async () => {
    const p = await seedProduct(ctx, {}, [{ sku: 'V-1', price_amount: 1000, stock_on_hand: 5 }]);
    const vid = p.variants[0].id;
    const a = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { price_amount: 1100, expected_version: 1 } });
    expect(a.body.variants[0]).toMatchObject({ price: { amount: 1100, currency: 'usd' }, version: 2 });
    const stale = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { title: 'x', expected_version: 1 } });
    expect([stale.status, stale.body.error.code, stale.body.error.details]).toEqual([409, 'version_conflict', { current_version: 2 }]);
    const adj = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { stock_adjustment: -3 } });
    expect(adj.body.variants[0].stock_on_hand).toBe(2);
    const neg = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { stock_adjustment: -3 } });
    expect(neg.body.error.code).toBe('negative_stock');
    const both = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { stock_adjustment: 1, stock_on_hand: 1 } });
    expect(both.body.error.code).toBe('conflicting_stock_fields');
  });

  it('never lets stock on hand drop below reserved stock', async () => {
    const p = await seedProduct(ctx, {}, [{ sku: 'R-1', price_amount: 1000, stock_on_hand: 5 }]);
    const vid = p.variants[0].id;
    ctx.db.prepare('UPDATE variants SET stock_reserved = 3 WHERE id = ?').run(vid);
    const res = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { stock_on_hand: 2 } });
    expect([res.status, res.body.error.code, res.body.error.details]).toEqual([409, 'stock_below_reserved', { reserved: 3 }]);
    const ok = await ctx.req({ method: 'PATCH', url: `/v1/admin/variants/${vid}`, token: admin, payload: { stock_on_hand: 3 } });
    expect(ok.body.variants[0]).toMatchObject({ stock_on_hand: 3, available_quantity: 0, in_stock: false });
  });

  it('adds variants and blocks activating a product with no active variant', async () => {
    const draft = await ctx.req({ method: 'POST', url: '/v1/admin/products', token: admin, payload: { name: 'Soon' } });
    expect(draft.body.status).toBe('draft');
    const act = await ctx.req({ method: 'PATCH', url: `/v1/admin/products/${draft.body.id}`, token: admin, payload: { status: 'active' } });
    expect(act.body.error.code).toBe('no_variants');
    const v = await ctx.req({ method: 'POST', url: `/v1/admin/products/${draft.body.id}/variants`, token: admin, payload: { sku: 'SOON-1', title: 'One', price_amount: 500 } });
    expect(v.status).toBe(201);
    const ok = await ctx.req({ method: 'PATCH', url: `/v1/admin/products/${draft.body.id}`, token: admin, payload: { status: 'active' } });
    expect(ok.body.status).toBe('active');
  });
});

describe('categories', () => {
  it('builds a tree, prevents cycles and re-parents children on delete', async () => {
    const mk = async (name: string, parent_id?: string) =>
      (await ctx.req({ method: 'POST', url: '/v1/admin/categories', token: admin, payload: { name, parent_id } })).body;
    const clothing = await mk('Clothing');
    const shirts = await mk('Shirts', clothing.id);
    const linen = await mk('Linen Shirts', shirts.id);
    expect(linen.slug).toBe('linen-shirts');

    const cycle = await ctx.req({ method: 'PATCH', url: `/v1/admin/categories/${clothing.id}`, token: admin, payload: { parent_id: linen.id } });
    expect(cycle.body.error.code).toBe('category_cycle');
    const self = await ctx.req({ method: 'PATCH', url: `/v1/admin/categories/${shirts.id}`, token: admin, payload: { parent_id: shirts.id } });
    expect(self.body.error.code).toBe('category_cycle');

    expect((await ctx.req({ method: 'DELETE', url: `/v1/admin/categories/${shirts.id}`, token: admin })).status).toBe(204);
    const cats = (await ctx.req({ method: 'GET', url: '/v1/categories' })).body.data;
    expect(cats.find((c: any) => c.id === linen.id).parent_id).toBe(clothing.id);
  });

  it('filters products by a category and all its descendants', async () => {
    const parent = (await ctx.req({ method: 'POST', url: '/v1/admin/categories', token: admin, payload: { name: 'Home' } })).body;
    const child = (await ctx.req({ method: 'POST', url: '/v1/admin/categories', token: admin, payload: { name: 'Kitchen', parent_id: parent.id } })).body;
    await seedProduct(ctx, { name: 'Sofa', category_id: parent.id });
    tick();
    await seedProduct(ctx, { name: 'Pan', category_id: child.id });
    tick();
    await seedProduct(ctx, { name: 'Bike' });
    const home = await ctx.req({ method: 'GET', url: '/v1/products?category=home' });
    expect(home.body.data.map((p: any) => p.name)).toEqual(['Pan', 'Sofa']);
    expect(home.body.data[0].category).toMatchObject({ slug: 'kitchen' });
    const none = await ctx.req({ method: 'GET', url: '/v1/products?category=nope' });
    expect(none.body.data).toEqual([]);
  });
});

describe('storefront listing', () => {
  it('paginates with stable keyset cursors (newest first)', async () => {
    for (let i = 0; i < 7; i++) {
      await seedProduct(ctx, { name: `Item ${i}` });
      if (i !== 3) tick(); // two products share a timestamp: the id tiebreak must keep them apart
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url: string = `/v1/products?limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const res = await ctx.req({ method: 'GET', url });
      seen.push(...res.body.data.map((p: any) => p.name));
      cursor = res.body.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(7);
    expect(seen[0]).toBe('Item 6');
  });

  it('sorts by name and rejects bad cursors', async () => {
    for (const n of ['Cherry', 'apple', 'Banana']) await seedProduct(ctx, { name: n });
    const res = await ctx.req({ method: 'GET', url: '/v1/products?sort=name&limit=2' });
    expect(res.body.data.map((p: any) => p.name)).toEqual(['Banana', 'Cherry']); // binary collation: capitals first
    const next = await ctx.req({ method: 'GET', url: `/v1/products?sort=name&limit=2&cursor=${res.body.next_cursor}` });
    expect(next.body.data.map((p: any) => p.name)).toEqual(['apple']);
    expect((await ctx.req({ method: 'GET', url: '/v1/products?cursor=%%%' })).body.error.code).toBe('invalid_cursor');
  });

  it('searches name, description and SKU with LIKE wildcards escaped', async () => {
    await seedProduct(ctx, { name: 'Wool Scarf', description: 'Warm 100% merino' }, [{ sku: 'SCARF-01', price_amount: 3000 }]);
    await seedProduct(ctx, { name: 'Cotton Tee' }, [{ sku: 'TEE_01', price_amount: 1500 }]);
    const q = async (s: string) =>
      (await ctx.req({ method: 'GET', url: `/v1/products?q=${encodeURIComponent(s)}` })).body.data.map((p: any) => p.name);
    expect(await q('scarf')).toEqual(['Wool Scarf']);
    expect(await q('100%')).toEqual(['Wool Scarf']);
    expect(await q('tee_0')).toEqual(['Cotton Tee']);
    expect(await q('%')).toEqual(['Wool Scarf']); // literal percent sign only
    expect(await q('x%')).toEqual([]);
    expect(await q('_')).toEqual(['Cotton Tee']);
  });

  it('hides inactive variants and stock internals from the public view', async () => {
    const p = await seedProduct(ctx, { name: 'Boots' }, [
      { sku: 'B-40', price_amount: 9000, stock_on_hand: 2 },
      { sku: 'B-41', price_amount: 9500, stock_on_hand: 2, is_active: false },
    ]);
    const pub = (await ctx.req({ method: 'GET', url: `/v1/products/${p.id}` })).body;
    expect(pub.variants).toHaveLength(1);
    expect(pub.variants[0].stock_on_hand).toBeUndefined();
    expect(pub.status).toBeUndefined();
    expect(pub.price_range).toEqual({ min: 9000, max: 9000, currency: 'usd' });
    expect(pub.in_stock).toBe(true);
  });
});
