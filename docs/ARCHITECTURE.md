# Architecture

`headless-commerce` is an API-only store backend: any storefront (Next.js, mobile app, static site)
talks to it over JSON. It covers the catalogue, customers and carts, orders with inventory reservation, Stripe test-mode checkout and
webhooks, an admin API and dashboard, and a reference storefront.

## Stack

- **Node 22 + TypeScript (strict)**, **Fastify 5** for HTTP, **zod** for every input.
- **SQLite via better-sqlite3**: synchronous, transactional, zero-ops. WAL mode, foreign keys on.
  All writes that touch more than one row run in a transaction. The data layer is plain SQL in
  service classes, so moving to Postgres later is a contained change.
- **vitest** with Fastify's `inject()`: the whole HTTP stack is tested in-process, offline.

## Layout

```
src/
  app.ts            buildApp(): wiring, error handler, /healthz, /readyz, /v1 routes
  openapi.ts        OpenAPI 3.1 document built from the route zod schemas (/v1/openapi.json)
  server.ts         process entry: config, migrations, admin bootstrap, sweeper, graceful shutdown
  seed.ts           demo data through the services (idempotent); scripts/seed.ts is the CLI
  config.ts         zod-validated env; refuses Stripe live keys
  context.ts        Deps (db, config, injectable clock, hashing cost)
  db/               openDatabase(), forward-only migrations
  lib/              money, ids, tokens (HS256), passwords (scrypt), cursors, validation, errors, rate limiter
  modules/
    auth/           register, login, /me, bearer auth hook, admin guard
    catalog/        categories (tree), products, variants, storefront + admin views
    cart/           guest + customer carts, live pricing, merge on login
    orders/         checkout, order state machine, stock reserve/commit/release, sweeper, admin actions
    payments/       PaymentGateway interface, fetch-based Stripe client (test keys only), webhook signatures
    webhooks/       POST /webhooks/stripe with a route-scoped raw-body parser
    admin/          read-only dashboard stats
    dev/            local payment simulator (only with ENABLE_DEV_GATEWAY)
  plugins/          CORS allow-list, static pages with CSP
public/             admin dashboard and reference storefront (plain ES modules)
```

## Order lifecycle

| From | To | Trigger |
|---|---|---|
| pending_payment | paid | `checkout.session.completed` (paid) or `async_payment_succeeded` |
| pending_payment | expired | `checkout.session.expired`, or the sweeper after the payment window + 5 min |
| pending_payment | cancelled | admin cancel, `async_payment_failed`, Stripe error while opening the session |
| expired / cancelled | paid | late payment (stock re-taken if still available, else flagged) |
| paid | fulfilled | admin fulfil |
| paid | refunded | admin cancel (refund + restock) or `charge.refunded` |
| fulfilled | refunded | `charge.refunded` |

Stock moves with the order (`orders.stock_state`): `reserved` at checkout (`stock_reserved += q`),
`committed` on payment (`on_hand -= q`, `reserved -= q`), `released` on expiry/cancel, `restocked`
when an admin cancels a paid order. Every status change is a compare-and-set on the old status and
is written to `order_events`.

## Key decisions

| Topic | Decision | Why |
|---|---|---|
| Money | Integer minor units everywhere, one store currency, tax in basis points with banker's rounding | No float drift; matches Stripe's `amount` |
| IDs | Prefixed random ids (`prod_…`, `var_…`, `cart_…`) | Readable in logs, not guessable, no enumeration |
| Auth | Minimal HS256 JWT with a fixed algorithm; role re-read from the DB on every request | Demoting or deleting a user takes effect immediately |
| Passwords | scrypt with per-hash cost parameters; dummy verify for unknown emails | Upgradable cost; no account enumeration by timing |
| Guest carts | Secret token returned once, only its SHA-256 stored; foreign carts look like 404 | A leaked DB does not expose cart access |
| Customer carts | At most one open cart per customer (partial unique index); guest cart merged on login | Matches shopper expectations across devices |
| Stock | `stock_on_hand` and `stock_reserved` with DB CHECK constraints (`reserved <= on_hand`) | Overselling is impossible even if code has a bug |
| Admin edits | `version` column for optimistic concurrency; `stock_adjustment` for relative changes | Two admins cannot silently overwrite each other |
| Deletion | Products are archived, never deleted | Carts and orders keep valid references |
| Pagination | Keyset cursors on (sort key, id) | Stable under inserts, O(log n) |
| Checkout | Order snapshot + stock reservation in one SQLite transaction; reservation is a guarded `UPDATE … WHERE on_hand - reserved >= q` | The last unit is sold once even under concurrent checkouts |
| Idempotency | `Idempotency-Key` required on checkout, stored per cart with a request hash; same key + same body replays, different body is 422; provider calls carry their own keys (`checkout_<order>`, `refund_<order>`) | Network retries never create a second order, session or refund |
| Stripe client | Small fetch client behind a `PaymentGateway` interface, no SDK; constructor refuses non-test keys; `STRIPE_API_BASE` can point at stripe-mock | Tests use an in-memory fake, fully offline; impossible to charge real cards |
| Webhooks | Raw-body route, HMAC-SHA256 over `t.body`, constant-time compare, 5-minute tolerance, multiple `v1` accepted; events de-duplicated in `stripe_events`; failures recorded and returned as 500 so Stripe retries; `livemode` events ignored | At-least-once delivery, replay protection, secret rolling |
| Late payments | `expired`/`cancelled` → `paid` allowed; stock re-taken if available, otherwise the order is flagged `paid_without_stock` | Real money is never silently dropped; a human decides |
| Amount check | A completed session whose amount/currency differs from the order is not marked paid and is flagged | Defends against tampered or misrouted sessions |
| Refunds | Admin cancel of a paid order refunds and restocks; refunds made in the Stripe dashboard only change status | Goods may already be with the customer |
| Pricing | Carts are priced live; lines that can no longer be fulfilled carry an `issue` and are excluded from totals | The checkout never charges a stale price |
| Front-end | Plain ES modules in `public/admin` and `public/shop`, served by `@fastify/static`; DOM built with `textContent` only (no `innerHTML`); no build step | Nothing to compile or audit; catalogue text can never inject markup |
| Page security | CSP `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `no-cache`; admin token in `sessionStorage` | No inline code to allow; a stolen page cannot be framed; tokens vanish with the tab |
| CORS | Off unless `CORS_ORIGINS` lists exact origins; no wildcard, no cookies anywhere | External storefronts work without opening the API to every site |
| Dev payments | `DevGateway` behind `ENABLE_DEV_GATEWAY`; its pay page calls the same `handleStripeEvent` a webhook uses; config refuses it in production or next to a Stripe key | A full demo without a Stripe account, impossible to enable by accident in production |
| Admin stats | One read-only service computed in SQL; revenue = `paid`/`fulfilled` orders by `paid_at` | Refunded and unpaid orders never inflate revenue |
| Redirect allow-list | `STOREFRONT_URL`, `PUBLIC_BASE_URL` and `ALLOWED_REDIRECT_ORIGINS` | The bundled storefront works out of the box; still no open redirect |

| Demo data | `seedDemo()` goes through the real services (catalogue, carts, checkout, order events) with the in-memory dev gateway, never Stripe; idempotent; refuses `NODE_ENV=production` | Seed data obeys every invariant, so it doubles as a fixture for manual testing |
| Build | `tsc -p tsconfig.build.json` compiles `src/` only to `dist/`; `npm start` runs `node dist/server.js` (tsx is for development) | Small runtime image, no TypeScript loader in production |
| Container | Multi-stage `node:22-bookworm-slim`, production dependencies only, non-root `node` user, SQLite on a `/data` volume, `HEALTHCHECK` on `/healthz` | Reproducible, minimal, state kept outside the image |

## Known limits

- SQLite means one writer: run a single API instance per database file (or move the service layer to Postgres).
- One store currency, tax as a single rate; no shipping rates, discounts or multi-warehouse stock.
- The bundled pages were exercised in jsdom and by HTTP smoke tests, not in a visual browser review; treat them as a reference client.
- The Dockerfile and compose file are written to the standard recipe but were not built in the authoring sandbox (no Docker daemon there); CI runs typecheck, build and tests on GitHub Actions.

## Decision records

Longer write-ups of the decisions above, with the alternatives considered: [decisions/](decisions/README.md). Threat model: [../THREAT-MODEL.md](../THREAT-MODEL.md).
