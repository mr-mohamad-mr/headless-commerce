import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { Config } from './config.js';
import type { Deps } from './context.js';
import type { DB } from './db/index.js';
import { AppError } from './lib/errors.js';
import { FixedWindowLimiter } from './lib/rate-limit.js';
import { openApiDocument } from './openapi.js';
import type { PasswordCost } from './lib/password.js';
import { adminRoutes } from './modules/admin/routes.js';
import { AdminService } from './modules/admin/service.js';
import { authPlugin, authRoutes } from './modules/auth/routes.js';
import { AuthService } from './modules/auth/service.js';
import { cartRoutes } from './modules/cart/routes.js';
import { CartService } from './modules/cart/service.js';
import { catalogRoutes } from './modules/catalog/routes.js';
import { CatalogService } from './modules/catalog/service.js';
import { devRoutes } from './modules/dev/routes.js';
import { orderRoutes } from './modules/orders/routes.js';
import { OrderService } from './modules/orders/service.js';
import { DevGateway } from './modules/payments/dev-gateway.js';
import { StripeGateway, type PaymentGateway } from './modules/payments/gateway.js';
import { corsPlugin } from './plugins/cors.js';
import { findPublicDir, staticPlugin } from './plugins/static.js';
import { stripeWebhookRoutes } from './modules/webhooks/routes.js';

export interface AppOptions {
  config: Config;
  db: DB;
  clock?: () => Date;
  passwordCost?: PasswordCost;
  logger?: FastifyServerOptions['logger'];
  /**
   * Payment provider. Defaults to the Stripe test-mode client when STRIPE_SECRET_KEY is set;
   * `null` disables checkout. Tests inject an in-memory fake.
   */
  gateway?: PaymentGateway | null;
  /** Directory holding `admin/` and `shop/`. Defaults to the repo's ./public; `null` serves no pages. */
  publicDir?: string | null;
}

export interface Services {
  auth: AuthService;
  catalog: CatalogService;
  carts: CartService;
  orders: OrderService;
  admin: AdminService;
}

declare module 'fastify' {
  interface FastifyInstance {
    services: Services;
  }
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const deps: Deps = {
    db: opts.db,
    config: opts.config,
    clock: opts.clock ?? (() => new Date()),
    ...(opts.passwordCost ? { passwordCost: opts.passwordCost } : {}),
  };
  const gateway =
    opts.gateway !== undefined
      ? opts.gateway
      : opts.config.STRIPE_SECRET_KEY
        ? new StripeGateway(opts.config.STRIPE_SECRET_KEY, opts.config.STRIPE_API_BASE, undefined, opts.config.STRIPE_API_VERSION)
        : opts.config.ENABLE_DEV_GATEWAY
          ? new DevGateway(opts.config.PUBLIC_BASE_URL)
          : null;
  const carts = new CartService(deps);
  const services: Services = {
    auth: new AuthService(deps),
    catalog: new CatalogService(deps),
    carts,
    orders: new OrderService(deps, carts, gateway),
    admin: new AdminService(deps),
  };

  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 1024 * 1024,
    trustProxy: opts.config.TRUST_PROXY,
    requestTimeout: opts.config.REQUEST_TIMEOUT_MS,
    keepAliveTimeout: opts.config.KEEP_ALIVE_TIMEOUT_MS,
    // Request ids make support tickets and webhook debugging traceable.
    genReqId: () => crypto.randomUUID(),
  });
  app.decorate('services', services);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      // Fastify's own errors: malformed JSON, body too large, unsupported media type…
      return reply.code(e.statusCode).send({ error: { code: (e.code ?? 'bad_request').toLowerCase(), message: e.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong' } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'route_not_found', message: `No route for ${req.method} ${req.url.split('?')[0]}` } }),
  );

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    return payload;
  });

  corsPlugin(app, opts.config.CORS_ORIGINS);

  const publicDir = opts.publicDir === undefined ? findPublicDir() : opts.publicDir;
  if (publicDir) app.register(staticPlugin, { publicDir });

  // Liveness: the process answers. It never touches the database, so a DB outage doesn't get the
  // container restarted in a loop.
  app.get('/healthz', async () => ({ status: 'ok' }));

  // Readiness: send traffic here only when the database answers. Fastify itself returns 503 while closing.
  app.get('/readyz', async (_req, reply) => {
    let database: 'ok' | 'error' = 'ok';
    try {
      opts.db.prepare('SELECT 1').get();
    } catch {
      database = 'error';
    }
    return reply.code(database === 'ok' ? 200 : 503).send({ status: database === 'ok' ? 'ready' : 'not_ready', checks: { database } });
  });

  const openapi = openApiDocument(opts.config.PUBLIC_BASE_URL);
  app.get('/v1/openapi.json', async () => openapi);

  app.register(async (v1) => {
    authPlugin(v1, services.auth, opts.config.JWT_SECRET, () => deps.clock().getTime());
    await v1.register(authRoutes, {
      auth: services.auth,
      limiter: new FixedWindowLimiter(
        opts.config.AUTH_RATE_LIMIT_MAX,
        opts.config.AUTH_RATE_LIMIT_WINDOW_SECONDS * 1000,
        () => deps.clock().getTime(),
      ),
    });
    await v1.register(catalogRoutes, { catalog: services.catalog });
    await v1.register(cartRoutes, { carts: services.carts });
    await v1.register(orderRoutes, { orders: services.orders });
    await v1.register(adminRoutes, { admin: services.admin });
    if (gateway instanceof DevGateway) await v1.register(devRoutes, { gateway, orders: services.orders });
    await v1.register(stripeWebhookRoutes, {
      orders: services.orders,
      secret: opts.config.STRIPE_WEBHOOK_SECRET,
      toleranceSeconds: opts.config.STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      nowSeconds: () => Math.floor(deps.clock().getTime() / 1000),
    });
  }, { prefix: '/v1' });

  return app;
}
