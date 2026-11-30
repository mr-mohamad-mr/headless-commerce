# PROJECT_LOG — headless-commerce (flagship 6)

Stages: (1) architecture + backend core · (2) Stripe TEST-MODE checkout + webhooks, inventory/orders · (3) frontend/admin · (4) final pass: full tests, demo data, Docker, final README, publication.
At most one stage per run and 2 per Tehran day (task runs 09:00 / 17:00 Tehran), skipped when usage is high (daily >70% or pool >85%). Each stage ends with tests actually run and green several times. Never live payments, never real keys.

## Status
- [x] Stage 1 — architecture + backend core (2026-11-28 Tehran) — 57 tests passed
- [x] Stage 2 — checkout, Stripe test mode, webhooks, inventory/orders (2026-11-28 Tehran) — 101 tests passed
- [x] Stage 3 — admin dashboard + reference storefront (2026-11-29 Tehran) — 148 tests passed
- [x] Stage 4a — final pass: seed, build, Docker files, CI, final README (2026-11-29 Tehran, 17:00 run) — 151 tests passed
- [ ] Stage 4b — **PUBLICATION PENDING** (2026-11-29: the GitHub connector has no repo-create endpoint; asked Mamad to create the empty public repo mr-mohamad-mr/headless-commerce) — publication (public repo mr-mohamad-mr/headless-commerce, profile README Featured projects)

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

## Stage 4a — 2026-11-29 (Tehran, 17:00 run)
Built:
- `src/seed.ts` + `src/scripts/seed.ts` (`npm run seed`, `npm run seed:dist`): idempotent demo data through the real services with the in-memory dev gateway (never Stripe): 6 categories, 12 products (one draft), a demo customer, orders in every state (2 fulfilled, 2 paid, 1 refunded, 1 cancelled, 1 pending). Refuses `NODE_ENV=production`.
- Build: `tsconfig.build.json` (src only → `dist/`), `npm start` = `node dist/server.js`, `start:tsx` for the loader. Verified the compiled server finds `public/` from the Docker-like layout (dist + public + node_modules), serves /shop/, answers webhook signature errors, and refuses an `sk_live_` key.
- `Dockerfile` (multi-stage node:22-bookworm-slim, prod deps only, non-root, /data volume, HEALTHCHECK), `.dockerignore`, `docker-compose.yml` (demo: dev gateway + seed), `.github/workflows/ci.yml` (typecheck, build, test).
- Final README (features, quick start, Docker, scripts, API, checkout flow, security notes, testing, author facts) and ARCHITECTURE updates (layout, decisions, known limits).
Tests: `npm test` → **151 passed** in 15 files (previous 148 + seed 3). 6 consecutive green runs after the final change; `tsc --noEmit` and `npm run build` clean. Mutation checks (reverted): skipping the refund step in the seed fails 2 tests; publishing the draft product fails 1.
Smoke (real compiled server): seed twice (second is a no-op), /healthz, /shop/ with CSP, /admin/, products list, admin login + stats (revenue 24800 over 4 orders, low stock 6), `NODE_ENV=production npm run seed:dist` refused.
Honest limits: **Docker was not available in the sandbox, so the image and compose file were never built or run**; they were only YAML/syntax checked. Pages not reviewed in a real browser. A first cold run of the new seed test hit the 5 s default timeout once on a loaded machine; it has been fast (<0.5 s) on every run since.

## Notes for stage 4b (publication)
- Load _system/github-cli; run apicall with credentials provider github. Check `user_me`, then try `repo_create` (name headless-commerce, public). If it can't create (App lacks permission), ask Mamad to create an empty public repo mr-mohamad-mr/headless-commerce and log PUBLICATION PENDING here; later runs only check whether it exists.
- Push with git (remote https, credentials github), verify public via `repo_get` (private=false), then add a Featured projects entry in mr-mohamad-mr/mr-mohamad-mr README (read it first, edit minimally). Then final email + Persian message, and cancel the task (scheduled_task cancel with no task_id).

## Publication status
- 2026-11-29 17:00 Tehran: PUBLICATION PENDING. `repo_get mr-mohamad-mr/headless-commerce` → 404; the connector (App installed on mr-mohamad-mr, all repos) offers no repository-creation call. Mamad was asked to create an empty public repo with that exact name. Next run: check `repo_get`; if it exists, do NOT recreate: push `main` (git, credentials github), verify `private=false`, add to Featured projects in mr-mohamad-mr/mr-mohamad-mr README, final email + message, cancel the task. If it still 404s, say nothing new (one gentle reminder at most).

## Published — 2026-11-30 (Tehran ~11:25)
- Repo https://github.com/mr-mohamad-mr/headless-commerce (public, created by Mamad's request via browser; it already existed empty). Pushed main.
- First CI run failed 1/151 (ui-admin "loads more" assumed page order for products tied on created_at ms). Test fixed (c8361b8), 151/151 green locally x5, CI green (run 46377430768).
- Profile README Featured entry NOT added (profile/README edits need Mamad's approval). Scheduled task cancelled.
