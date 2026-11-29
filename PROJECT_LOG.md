# PROJECT_LOG — headless-commerce (flagship 6)

Stages: (1) architecture + backend core · (2) Stripe TEST-MODE checkout + webhooks, inventory/orders · (3) frontend/admin · (4) final pass: full tests, demo data, Docker, final README, publication.
At most one stage per run and 2 per Tehran day (task runs 09:00 / 17:00 Tehran), skipped when usage is high (daily >70% or pool >85%). Each stage ends with tests actually run and green several times. Never live payments, never real keys.

## Status
- [x] Stage 1 — architecture + backend core (2026-11-28 Tehran) — 57 tests passed
- [x] Stage 2 — checkout, Stripe test mode, webhooks, inventory/orders (2026-11-28 Tehran) — 101 tests passed
- [x] Stage 3 — admin dashboard + reference storefront (2026-11-29 Tehran) — 148 tests passed
- [ ] Stage 4 — final pass + publication (public repo mr-mohamad-mr/headless-commerce, profile README Featured projects)

## Stage 1 — 2026-11-28 (Tehran)
Stack: Node 22, TypeScript strict, Fastify 5, zod 4, better-sqlite3 (WAL, FKs), vitest 5. Run: `npm test`, `npm run typecheck`, `npm run dev`.
Built:
- `config.ts` zod env; Stripe keys must be `sk_test_`/`rk_test_` (live refused at startup), `whsec_` webhook secret; admin bootstrap pair.
- `db/` forward-only migrations in transactions; schema: users, categories (tree), products (draft/active/archived), variants (integer price, stock_on_hand/stock_reserved with CHECK reserved<=on_hand, version, case-insensitive unique SKU), carts (guest token hash or user; one open cart per user via partial unique index), cart_items.
- `lib/`: money (minor units, banker's-rounding tax in bps, MAX_AMOUNT 99,999,999), prefixed ids, HS256 JWT (fixed alg), scrypt passwords (cost in hash), keyset cursors, zod parse → 400 details, LIKE escaping.
- auth: register/login//me, bearer hook, role re-read from DB, no enumeration (dummy verify), ensureAdmin never promotes.
- catalogue: category tree with cycle prevention and child re-parenting; products with inline variants (transactional), archive not delete, variant PATCH with expected_version and atomic stock_adjustment, stock never below reserved; storefront listing (active only, category+descendants, search name/description/SKU, newest|name keyset pagination); public vs admin views.
- carts: guest carts with one-time secret token (SHA-256 stored), customer cart, add/set/remove, stock checks counting reserved, line cap, sliding 72h expiry, live repricing with per-line issues (unavailable/insufficient_stock) excluded from totals, `checkout_ready`, guest→customer merge (sum, clamp to stock, drop dead lines).
- docs/ARCHITECTURE.md, README (interim), .env.example, LICENSE (MIT).
Tests: `npx vitest run` → **57 passed** (lib 13, config+db 7, auth+app 10, catalogue 14, cart 13). 6 consecutive green runs; `tsc --noEmit` clean. Mutation checks: disabling the cart stock check fails 1 test; trusting the token's role instead of the DB fails 1 test. Smoke: real server with admin bootstrap, /healthz, login, /v1/products OK; server refuses `sk_live_` key.
Bugs caught: SQLite numbered params (`?1`) don't bind with better-sqlite3 positional args (switched to named `@key`); cart line order was unstable for same-timestamp inserts (now ordered by rowid).

## Stage 2 — 2026-11-28 (Tehran, 09:00 run)
Built:
- Migration 2: `orders` (HC-000001 numbering, status CHECK, `total = subtotal + tax` CHECK, `stock_state` reserved|committed|released|restocked, `attention` flag, guest `access_token_hash`), `order_items` snapshots (line_total CHECK), `order_events` audit trail, `stripe_events` (dedupe, attempts, outcome, error), `idempotency_keys` (scope+key, request hash, stored response).
- `payments/`: `PaymentGateway` interface; `StripeGateway` = fetch client (form-encoded, Bearer, Idempotency-Key, `STRIPE_API_BASE` for stripe-mock), refuses non-test keys and live-mode sessions; signature verify (HMAC-SHA256 `t.raw`, constant-time, tolerance both directions, multiple v1).
- `orders/`: POST `/v1/carts/{id}/checkout` (Idempotency-Key required; replay/422 mismatch/409 in-progress; ownership checked before replay; guest email required, customer uses account email; redirect URLs only to STOREFRONT_URL or ALLOWED_REDIRECT_ORIGINS; tax sent as its own line; order + guarded reservation + cart converted in one transaction; Stripe failure → order cancelled, stock released, cart reopened, key forgotten, 502). State machine with compare-and-set transitions; late payment after expiry re-takes stock or flags `paid_without_stock`; amount/currency mismatch flagged not paid; async payments; refunds (full → refunded, partial → flagged); sweeper (window + 5 min grace, best-effort session expire, purges keys >24h) on a 60 s unref'd interval in server.ts. Customer: `/me/orders`, `/orders/{id}` (owner/admin/`X-Order-Token`, else 404). Admin: list (status/email/cursor), get, fulfil, cancel (pending: release + expire session; paid: refund with key `refund_<id>` + restock).
- `webhooks/`: route-scoped raw-body parser (any content type), 503 without secret, 400 invalid signature/payload, livemode ignored (200), duplicate → `duplicate: true`, processing error → recorded + 500 so Stripe retries.
- Docs: ARCHITECTURE (lifecycle table, 7 new decisions), README API + checkout flow + Stripe CLI note, .env.example new vars.
Tests: `npm test` → **101 passed** (lib 13, config+db 7, auth+app 10, catalogue 14, cart 13, payments 9, checkout 12, webhooks 15, orders-admin 8). 6 consecutive green runs after the final change (plus 5 before docs); `tsc --noEmit` clean. All offline: FakeGateway in tests/fakes.ts; StripeGateway tested with an injected fetch.
Mutation checks (each reverted): removing the reservation guard fails 1 test; disabling webhook dedupe fails 1; disabling timestamp tolerance fails 2; processing livemode events fails 1.
Smoke (real sockets, local mock Stripe on 127.0.0.1): checkout → StripeGateway sent form-encoded session with idempotency key and sk_test_ bearer; signed webhook → paid, stock 3→1 reserved 0; redelivery → duplicate; bad signature → 400; `sk_live_` refused at startup.
Decisions: no `stripe` npm SDK (fetch client is ~100 lines, no dependency); dashboard refunds don't restock; idempotency stored response contains the guest order token for 24 h (documented trade-off for exact replay).

## Stage 3 — 2026-11-29 (Tehran, 09:00 run)
Built:
- `GET /v1/admin/stats` (`modules/admin`): orders by status (zero-filled), paid+fulfilled revenue for the trailing 7/30 days by `paid_at`, orders needing attention, low-stock variants (`available <= LOW_STOCK_THRESHOLD`, active products/variants only, top 50 + total). All SQL, minor units.
- Config: `LOW_STOCK_THRESHOLD`, `CORS_ORIGINS` (exact origins, no wildcard), `ENABLE_DEV_GATEWAY` (refused in production or alongside a Stripe key). Redirect allow-list now also includes `PUBLIC_BASE_URL`.
- `plugins/cors.ts` (explicit allow-list, preflight 204, exposes `Idempotent-Replayed`) and `plugins/static.ts` (`@fastify/static`, strict CSP with no inline code, `X-Frame-Options: DENY`, `no-cache`; `/` → `/shop/`, `/admin` → `/admin/`).
- `DevGateway` + `/v1/dev/sessions/{id}` (+`/pay`): local payment simulator that feeds `handleStripeEvent`; only registered when that gateway is active.
- `public/admin` (login, dashboard, products list/search/filter/load-more, product + variant editor with stock adjustment and version-conflict handling, orders list/detail/history/fulfil/cancel-refund with confirm, categories tree) and `public/shop` (catalogue, product page, guest cart, checkout with one Idempotency-Key per attempt, dev-pay page, success page polling until paid). Plain ES modules, DOM built via `textContent`, no build step.
Tests: `npm test` → **148 passed** (previous 101 + admin-stats 7, web/CORS/CSP/config 9, dev-gateway 8, ui-shop 7, ui-admin 16). 6 consecutive green runs after the final code change; `tsc --noEmit` clean. UI tests run the real browser scripts in jsdom against the in-process app (fetch bound to `app.inject`), fully offline. Added devDependency jsdom, dependency @fastify/static.
Mutation checks (each reverted): dropping `requireAdmin` on stats fails 1; CORS accepting any origin fails 1; counting refunded orders as revenue fails 1; switching the DOM helper to HTML insertion fails 2.
Smoke (real server, dev gateway): pages 200 with CSP, `/admin` 301, traversal blocked (403), CORS header for the allowed origin, checkout → dev session → pay → paid → stats revenue 1500 and low stock; `NODE_ENV=production` with the dev gateway refuses to start.
Not done / honest limits: the pages were exercised in jsdom only, not eyeballed in a real browser (CSS unreviewed visually); storefront is guest-checkout only (no customer login UI); the two `common.js` copies are kept identical by a test.

## Notes for stage 4 (final pass + publication)
- Demo seed script (`npm run seed`): idempotent, categories + ~12 products with variants, a few orders in different statuses via the services; refuse to run when NODE_ENV=production.
- Dockerfile (multi-stage, node:22-slim, non-root, SQLite volume at /data, HEALTHCHECK on /healthz, copies `public/`), `.dockerignore`, docker-compose.yml (app + volume; optional stripe-mock profile). better-sqlite3 needs prebuilt binaries or build tools in the build stage. Docker may not be available in the sandbox: say so honestly if the image could not be built; at least lint the files.
- `npm run build` + `node dist/...` check: `findPublicDir` walks up from `dist/src/plugins`; verify it works compiled (and that `start` script decision, tsx vs dist, is documented).
- Final README: features, architecture diagram (text), API table, security notes, test count, screenshots optional (only if really taken), author facts (Mamad Mirza, full-stack developer, London UK, 2–3 years, no degree claim, $20/h, GitHub, LaborX). GitHub Actions CI workflow (npm ci, typecheck, test) is free.
- Optionally take real screenshots with a browser task of /shop and /admin to review CSS.
- Run full tests ≥5 times, then publish: create public repo mr-mohamad-mr/headless-commerce via github connector, push, verify public, add to Featured projects in mr-mohamad-mr/mr-mohamad-mr README; on failure ask Mamad to create the empty repo and log PUBLICATION PENDING. After confirmation: final email + message, cancel the task.
