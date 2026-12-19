import { z } from 'zod';
import { LoginBody, RegisterBody } from './modules/auth/routes.js';
import { AddBody, SetBody } from './modules/cart/routes.js';
import {
  CategoryBody,
  ListQuery as ProductListQuery,
  ProductBody,
  ProductPatch,
  VariantBody,
  VariantPatch,
} from './modules/catalog/routes.js';
import { AdminListQuery, CheckoutBody, ListQuery as OrderListQuery } from './modules/orders/routes.js';

/**
 * OpenAPI 3.1 description of the HTTP API, served at GET /v1/openapi.json.
 *
 * Request bodies and query parameters are generated from the same zod schemas the routes validate
 * with, so the documented inputs cannot drift from the real ones. A test checks that every
 * registered route is documented here and nothing documented is missing from the app.
 */

type Schema = Record<string, unknown>;
type Access = 'public' | 'customer' | 'admin' | 'cart' | 'order' | 'stripe' | 'dev';

interface Op {
  summary: string;
  access: Access;
  tag: string;
  body?: z.ZodType;
  query?: z.ZodType;
  /** Success status and what it returns. */
  ok?: [number, string];
  headers?: Array<{ name: string; required: boolean; description: string }>;
}

const json = (schema: z.ZodType): Schema => {
  const s = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Schema;
  delete s.$schema;
  return s;
};

const queryParams = (schema: z.ZodType) => {
  const s = json(schema) as { properties?: Record<string, Schema> };
  return Object.entries(s.properties ?? {}).map(([name, schema]) => ({ name, in: 'query', required: false, schema }));
};

const ACCESS: Record<Access, { security?: Array<Record<string, string[]>>; note: string }> = {
  public: { security: [], note: 'No authentication.' },
  customer: { security: [{ bearer: [] }], note: 'Customer bearer token.' },
  admin: { security: [{ bearer: [] }], note: 'Bearer token of an admin user.' },
  cart: { security: [{ bearer: [] }, { cartToken: [] }], note: 'The cart owner\'s bearer token, or the guest cart\'s X-Cart-Token.' },
  order: { security: [{ bearer: [] }, { orderToken: [] }], note: 'The owner or an admin, or the X-Order-Token returned at checkout.' },
  stripe: { security: [], note: 'Called by Stripe; verified with the Stripe-Signature header (STRIPE_WEBHOOK_SECRET).' },
  dev: { security: [], note: 'Local payment simulator; only registered with ENABLE_DEV_GATEWAY=true.' },
};

const IDEMPOTENCY = { name: 'Idempotency-Key', required: true, description: '8–255 chars of [A-Za-z0-9_-:.]; a retry with the same key and body replays the first response.' };
const SIGNATURE = { name: 'Stripe-Signature', required: true, description: 't=<unix>,v1=<hex HMAC-SHA256 of "t.body">' };

/** Paths in Fastify's `:param` form; converted to OpenAPI's `{param}` below. */
export const OPERATIONS: Record<string, Record<string, Op>> = {
  '/healthz': { get: { summary: 'Liveness: the process answers', access: 'public', tag: 'ops' } },
  '/readyz': { get: { summary: 'Readiness: the database answers (503 when it does not)', access: 'public', tag: 'ops' } },
  '/v1/openapi.json': { get: { summary: 'This OpenAPI document', access: 'public', tag: 'ops' } },

  '/v1/auth/register': { post: { summary: 'Create a customer account (rate-limited)', access: 'public', tag: 'auth', body: RegisterBody, ok: [201, 'User and access token'] } },
  '/v1/auth/login': { post: { summary: 'Sign in (rate-limited per IP and email)', access: 'public', tag: 'auth', body: LoginBody, ok: [200, 'User and access token'] } },
  '/v1/me': { get: { summary: 'The signed-in user', access: 'customer', tag: 'auth' } },

  '/v1/categories': { get: { summary: 'Category tree', access: 'public', tag: 'catalog' } },
  '/v1/products': { get: { summary: 'Active products, searchable, keyset-paginated', access: 'public', tag: 'catalog', query: ProductListQuery.omit({ status: true }) } },
  '/v1/products/:idOrSlug': { get: { summary: 'One active product by id or slug', access: 'public', tag: 'catalog' } },

  '/v1/carts': { post: { summary: 'Open a cart (guest carts return a one-time cart_token)', access: 'public', tag: 'cart', ok: [201, 'Cart (200 when the customer already has one)'] } },
  '/v1/me/cart': { get: { summary: 'The signed-in customer\'s open cart', access: 'customer', tag: 'cart' } },
  '/v1/carts/:id': { get: { summary: 'A cart, priced live', access: 'cart', tag: 'cart' } },
  '/v1/carts/:id/items': { post: { summary: 'Add a variant', access: 'cart', tag: 'cart', body: AddBody, ok: [201, 'Updated cart'] } },
  '/v1/carts/:id/items/:variantId': {
    put: { summary: 'Set a line\'s quantity (0 removes it)', access: 'cart', tag: 'cart', body: SetBody },
    delete: { summary: 'Remove a line', access: 'cart', tag: 'cart' },
  },
  '/v1/carts/:id/merge': { post: { summary: 'Merge a guest cart (X-Cart-Token) into the customer\'s cart', access: 'customer', tag: 'cart' } },
  '/v1/carts/:id/checkout': {
    post: {
      summary: 'Snapshot the cart into an order, reserve stock and open a Stripe Checkout Session (test mode)',
      access: 'cart', tag: 'checkout', body: CheckoutBody, headers: [IDEMPOTENCY], ok: [201, 'Pending order, checkout_url and order_token'],
    },
  },

  '/v1/me/orders': { get: { summary: 'The customer\'s orders', access: 'customer', tag: 'orders', query: OrderListQuery } },
  '/v1/orders/:id': { get: { summary: 'One order', access: 'order', tag: 'orders' } },
  '/v1/webhooks/stripe': { post: { summary: 'Stripe events (signed, de-duplicated)', access: 'stripe', tag: 'checkout', headers: [SIGNATURE] } },

  '/v1/admin/products': {
    get: { summary: 'All products, any status', access: 'admin', tag: 'admin', query: ProductListQuery },
    post: { summary: 'Create a product with variants', access: 'admin', tag: 'admin', body: ProductBody, ok: [201, 'Product'] },
  },
  '/v1/admin/products/:id': {
    get: { summary: 'One product', access: 'admin', tag: 'admin' },
    patch: { summary: 'Edit a product (optimistic concurrency via version)', access: 'admin', tag: 'admin', body: ProductPatch },
    delete: { summary: 'Archive a product (never hard-deleted)', access: 'admin', tag: 'admin' },
  },
  '/v1/admin/products/:id/variants': { post: { summary: 'Add a variant', access: 'admin', tag: 'admin', body: VariantBody, ok: [201, 'Product'] } },
  '/v1/admin/variants/:id': { patch: { summary: 'Edit a variant or adjust its stock', access: 'admin', tag: 'admin', body: VariantPatch } },
  '/v1/admin/categories': { post: { summary: 'Create a category', access: 'admin', tag: 'admin', body: CategoryBody, ok: [201, 'Category'] } },
  '/v1/admin/categories/:id': {
    patch: { summary: 'Rename or move a category', access: 'admin', tag: 'admin', body: CategoryBody.partial().strict() },
    delete: { summary: 'Delete a category', access: 'admin', tag: 'admin', ok: [204, 'Deleted'] },
  },
  '/v1/admin/orders': { get: { summary: 'Orders, filtered by status or email', access: 'admin', tag: 'admin', query: AdminListQuery } },
  '/v1/admin/orders/:id': { get: { summary: 'One order with its events', access: 'admin', tag: 'admin' } },
  '/v1/admin/orders/:id/fulfil': { post: { summary: 'Mark a paid order fulfilled', access: 'admin', tag: 'admin' } },
  '/v1/admin/orders/:id/cancel': { post: { summary: 'Cancel (pending: release stock; paid: refund in test mode and restock)', access: 'admin', tag: 'admin' } },
  '/v1/admin/stats': { get: { summary: 'Dashboard numbers: orders by status, revenue, attention, low stock', access: 'admin', tag: 'admin' } },

  '/v1/dev/sessions/:id': { get: { summary: 'Simulated checkout session', access: 'dev', tag: 'dev' } },
  '/v1/dev/sessions/:id/pay': { post: { summary: 'Simulate a successful payment (sends a signed-equivalent webhook internally)', access: 'dev', tag: 'dev' } },
};

const ERROR_CODES: Array<[number, string]> = [
  [400, 'Invalid input (`validation_error`) or a malformed request'],
  [401, 'Missing or invalid access token'],
  [403, 'Signed in but not allowed'],
  [404, 'Not found (also used for resources that belong to someone else)'],
  [409, 'Conflict, e.g. email taken, stale version, not enough stock'],
  [422, 'Idempotency-Key reused with a different body'],
  [429, 'Too many attempts; see Retry-After'],
];

export function openApiDocument(serverUrl: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [route, methods] of Object.entries(OPERATIONS)) {
    const path = route.replace(/:(\w+)/g, '{$1}');
    const params = [...route.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    paths[path] = {};
    for (const [method, op] of Object.entries(methods)) {
      const [okStatus, okText] = op.ok ?? [200, 'OK'];
      const responses: Record<string, unknown> = {
        [String(okStatus)]: okStatus === 204 ? { description: okText } : { description: okText, content: { 'application/json': { schema: { type: 'object' } } } },
      };
      for (const [code, text] of ERROR_CODES) {
        if (code === 401 && op.access === 'public') continue;
        if (code === 422 && !op.headers?.includes(IDEMPOTENCY)) continue;
        if (code === 429 && !route.startsWith('/v1/auth/')) continue;
        responses[String(code)] = { $ref: `#/components/responses/E${code}` };
      }
      paths[path][method] = {
        tags: [op.tag],
        summary: op.summary,
        description: ACCESS[op.access].note,
        operationId: `${method}${path.replace(/[{}]/g, '').replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
        ...(ACCESS[op.access].security ? { security: ACCESS[op.access].security } : {}),
        parameters: [
          ...params,
          ...(op.query ? queryParams(op.query) : []),
          ...(op.headers ?? []).map((h) => ({ name: h.name, in: 'header', required: h.required, description: h.description, schema: { type: 'string' } })),
        ],
        ...(op.body ? { requestBody: { required: true, content: { 'application/json': { schema: json(op.body) } } } } : {}),
        responses,
      };
    }
  }

  const errorResponse = (description: string) => ({
    description,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'headless-commerce API',
      version: '1.1.0',
      description: 'Headless e-commerce API. Money is integer minor units. Payments use Stripe test mode only.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: serverUrl }],
    tags: ['ops', 'auth', 'catalog', 'cart', 'checkout', 'orders', 'admin', 'dev'].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        cartToken: { type: 'apiKey', in: 'header', name: 'X-Cart-Token' },
        orderToken: { type: 'apiKey', in: 'header', name: 'X-Order-Token' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
            },
          },
        },
      },
      responses: Object.fromEntries(ERROR_CODES.map(([code, text]) => [`E${code}`, errorResponse(text)])),
    },
  };
}
