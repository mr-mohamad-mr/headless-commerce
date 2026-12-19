import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { notFound } from '../../lib/errors.js';
import { MAX_AMOUNT } from '../../lib/money.js';
import { parse, SLUG_RE } from '../../lib/validation.js';
import { requireAdmin } from '../auth/routes.js';
import type { CatalogService, ProductRow } from './service.js';
import { categoryView, productView } from './views.js';

const Slug = z.string().max(100).regex(SLUG_RE, 'Slug must be lowercase letters, digits and single dashes');
const Amount = z.number().int().min(0).max(MAX_AMOUNT);
const Attributes = z
  .record(z.string().min(1).max(40), z.string().max(100))
  .refine((a) => Object.keys(a).length <= 20, 'At most 20 attributes');
const Status = z.enum(['draft', 'active', 'archived']);

export const VariantBody = z.object({
  sku: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/, 'SKU may contain letters, digits, dot, dash, underscore'),
  title: z.string().trim().min(1).max(120),
  price_amount: Amount,
  stock_on_hand: z.number().int().min(0).max(1_000_000).optional(),
  attributes: Attributes.optional(),
  is_active: z.boolean().optional(),
});

export const ProductBody = z.object({
  name: z.string().trim().min(1).max(200),
  slug: Slug.optional(),
  description: z.string().max(10_000).optional(),
  status: Status.optional(),
  category_id: z.string().nullable().optional(),
  variants: z.array(VariantBody).max(100).optional(),
});

export const ProductPatch = ProductBody.omit({ variants: true }).partial().strict();

export const VariantPatch = z
  .object({
    title: z.string().trim().min(1).max(120),
    price_amount: Amount,
    stock_on_hand: z.number().int().min(0).max(1_000_000),
    stock_adjustment: z.number().int().min(-1_000_000).max(1_000_000),
    attributes: Attributes,
    is_active: z.boolean(),
    expected_version: z.number().int().min(1),
  })
  .partial()
  .strict();

export const CategoryBody = z.object({
  name: z.string().trim().min(1).max(120),
  slug: Slug.optional(),
  parent_id: z.string().nullable().optional(),
});

export const ListQuery = z.object({
  q: z.string().trim().max(100).optional(),
  category: z.string().max(100).optional(),
  sort: z.enum(['newest', 'name']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(500).optional(),
  status: Status.optional(),
});

export async function catalogRoutes(app: FastifyInstance, opts: { catalog: CatalogService }) {
  const { catalog } = opts;

  const categoryMap = () => new Map(catalog.listCategories().map((c) => [c.id, c]));
  const render = (rows: ProductRow[], mode: 'public' | 'admin') => {
    const variants = catalog.variantsFor(rows.map((r) => r.id));
    const cats = categoryMap();
    return rows.map((p) => productView(p, variants.get(p.id) ?? [], cats, mode));
  };

  // ----- public storefront API -----

  app.get('/categories', async () => ({ data: catalog.listCategories().map(categoryView) }));

  app.get('/products', async (req) => {
    const q = parse(ListQuery.omit({ status: true }), req.query);
    const page = catalog.listProducts({ ...q, statuses: ['active'] });
    return { data: render(page.rows, 'public'), next_cursor: page.next_cursor };
  });

  app.get<{ Params: { idOrSlug: string } }>('/products/:idOrSlug', async (req) => {
    const p = catalog.getProductRow(req.params.idOrSlug);
    // Drafts and archived products are indistinguishable from missing ones on the public API.
    if (!p || p.status !== 'active') throw notFound('Product');
    return render([p], 'public')[0];
  });

  // ----- admin API -----

  app.register(async (admin) => {
    admin.addHook('preHandler', async (req) => {
      requireAdmin(req);
    });

    admin.get('/admin/products', async (req) => {
      const q = parse(ListQuery, req.query);
      const page = catalog.listProducts({
        ...q,
        statuses: q.status ? [q.status] : ['draft', 'active', 'archived'],
      });
      return { data: render(page.rows, 'admin'), next_cursor: page.next_cursor };
    });

    admin.get<{ Params: { id: string } }>('/admin/products/:id', async (req) =>
      render([catalog.requireProduct(req.params.id)], 'admin')[0],
    );

    admin.post('/admin/products', async (req, reply) => {
      const body = parse(ProductBody, req.body);
      const p = catalog.createProduct(body);
      return reply.code(201).send(render([p], 'admin')[0]);
    });

    admin.patch<{ Params: { id: string } }>('/admin/products/:id', async (req) => {
      const body = parse(ProductPatch, req.body);
      const p = catalog.updateProduct(req.params.id, body);
      return render([p], 'admin')[0];
    });

    admin.delete<{ Params: { id: string } }>('/admin/products/:id', async (req) => {
      const p = catalog.archiveProduct(req.params.id);
      return render([p], 'admin')[0];
    });

    admin.post<{ Params: { id: string } }>('/admin/products/:id/variants', async (req, reply) => {
      const body = parse(VariantBody, req.body);
      const v = catalog.addVariant(req.params.id, body);
      return reply.code(201).send(render([catalog.requireProduct(v.product_id)], 'admin')[0]);
    });

    admin.patch<{ Params: { id: string } }>('/admin/variants/:id', async (req) => {
      const body = parse(VariantPatch, req.body);
      const v = catalog.updateVariant(req.params.id, body);
      return render([catalog.requireProduct(v.product_id)], 'admin')[0];
    });

    admin.post('/admin/categories', async (req, reply) => {
      const body = parse(CategoryBody, req.body);
      return reply.code(201).send(categoryView(catalog.createCategory(body)));
    });

    admin.patch<{ Params: { id: string } }>('/admin/categories/:id', async (req) => {
      const body = parse(CategoryBody.partial().strict(), req.body);
      return categoryView(catalog.updateCategory(req.params.id, body));
    });

    admin.delete<{ Params: { id: string } }>('/admin/categories/:id', async (req, reply) => {
      catalog.deleteCategory(req.params.id);
      return reply.code(204).send();
    });
  });
}
