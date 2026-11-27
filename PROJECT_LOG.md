# PROJECT_LOG — headless-commerce (flagship 6)

Stages: (1) architecture + backend core · (2) Stripe TEST-MODE checkout + webhooks, inventory/orders · (3) frontend/admin · (4) final pass: full tests, demo data, Docker, final README, publication.
At most one stage per run and 2 per Tehran day (task runs 09:00 / 17:00 Tehran), skipped when usage is high (daily >70% or pool >85%). Each stage ends with tests actually run and green several times. Never live payments, never real keys.

## Status
- [x] Stage 1 — architecture + backend core (2026-11-28 Tehran) — 57 tests passed
- [ ] Stage 2 — checkout, Stripe test mode, webhooks, inventory/orders
- [ ] Stage 3 — admin/frontend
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

## Notes for stage 2 (checkout + Stripe test mode + inventory/orders)
- Migration 2: `orders` (id, number human-friendly e.g. HC-000123, user_id nullable, email, status pending_payment|paid|cancelled|expired|refunded|fulfilled, currency, subtotal, tax, total, stripe_checkout_session_id UNIQUE, stripe_payment_intent_id, reservation_expires_at, created/updated), `order_items` (snapshot: variant_id, sku, product_name, title, unit_amount, quantity, line_total), `stripe_events` (event id PK, type, received_at, processed_at, error) for webhook idempotency, `idempotency_keys` (key, user/cart scope, request hash, response, created_at) for POST /checkout.
- POST /v1/carts/{id}/checkout {email, success_url?, cancel_url?} with `Idempotency-Key` header: re-validate cart (`checkout_ready`), in ONE transaction snapshot lines into order + increment `stock_reserved` with guarded UPDATE (`WHERE stock_on_hand - stock_reserved >= ?`, check changes) → cart status `converted`. Then create Stripe Checkout Session (mode=payment, line_items price_data from snapshot, metadata order_id, client_reference_id, expires_at 30 min, idempotency key = order id). On Stripe failure release reservation + mark order cancelled.
- Stripe client behind an interface `PaymentGateway` (createCheckoutSession, retrieve, refund) with a `StripeGateway` using fetch to api.stripe.com (form-encoded, Bearer sk_test_) and a `FakeGateway` for tests. No `stripe` npm dep needed; if used, must be free. Assert key starts with sk_test_/rk_test_ again at gateway construction.
- POST /v1/webhooks/stripe: raw body (register content-type parser for this route only), verify `Stripe-Signature` (t=…,v1=… HMAC-SHA256 of `${t}.${raw}` with whsec, constant-time, 5-min tolerance, multiple v1 allowed), dedupe via stripe_events, handle checkout.session.completed (payment_status paid → order paid, convert reservation: on_hand -= q, reserved -= q), checkout.session.expired / async_payment_failed → release reservation, order expired/cancelled; charge.refunded → refunded. Out-of-order/duplicate events safe (state machine with allowed transitions). Ignore livemode=true events (log + 200, never process).
- Reservation sweeper: function `expireStaleOrders(now)` releasing reservations past reservation_expires_at (callable from a setInterval in server.ts and from tests).
- Customer: GET /v1/me/orders, GET /v1/orders/{id} (owner or order access token for guests). Admin: GET /v1/admin/orders (filters, cursor), POST /v1/admin/orders/{id}/fulfil, /cancel (release or refund via gateway).
- Tests (offline): signature verify (valid, wrong secret, tampered, old timestamp, multiple sigs), webhook idempotency (same event twice), concurrency of reservations (two checkouts for last unit → one 409), expiry sweep, state-machine transitions, refund path, livemode event ignored, idempotent checkout retry returns same order/session.
