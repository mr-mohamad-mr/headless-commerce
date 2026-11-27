# Architecture

`headless-commerce` is an API-only store backend: any storefront (Next.js, mobile app, static site)
talks to it over JSON. Stage 1 covers the core: catalogue, customers, carts.

## Stack

- **Node 22 + TypeScript (strict)**, **Fastify 5** for HTTP, **zod** for every input.
- **SQLite via better-sqlite3**: synchronous, transactional, zero-ops. WAL mode, foreign keys on.
  All writes that touch more than one row run in a transaction. The data layer is plain SQL in
  service classes, so moving to Postgres later is a contained change.
- **vitest** with Fastify's `inject()`: the whole HTTP stack is tested in-process, offline.

## Layout

```
src/
  app.ts            buildApp(): wiring, error handler, /healthz, /v1 routes
  server.ts         process entry: config, migrations, admin bootstrap, graceful shutdown
  config.ts         zod-validated env; refuses Stripe live keys
  context.ts        Deps (db, config, injectable clock, hashing cost)
  db/               openDatabase(), forward-only migrations
  lib/              money, ids, tokens (HS256), passwords (scrypt), cursors, validation, errors
  modules/
    auth/           register, login, /me, bearer auth hook, admin guard
    catalog/        categories (tree), products, variants, storefront + admin views
    cart/           guest + customer carts, live pricing, merge on login
```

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
| Pricing | Carts are priced live; lines that can no longer be fulfilled carry an `issue` and are excluded from totals | The checkout never charges a stale price |

## Coming next

- Stage 2: orders, stock reservation at checkout, Stripe **test-mode** Checkout Sessions,
  signed + idempotent webhooks, reservation expiry, refunds/cancellation.
- Stage 3: admin dashboard and a small reference storefront.
- Stage 4: demo data, Docker, full README.
