# Threat model: headless-commerce
<!-- threat-model-format: 1 -->

## System
A headless e-commerce API (Fastify 5, SQLite) with a reference storefront and admin dashboard served from `public/`.
It runs as one process with one SQLite file, usually in the bundled Docker image, optionally behind one reverse proxy.
Payments go through Stripe Checkout in **test mode only**: the server refuses live keys. It is single-tenant (one store).
`tests/`, `src/seed.ts`, `src/scripts/` and the dev payment simulator (`src/modules/dev`, off unless `ENABLE_DEV_GATEWAY=true`) do not ship enabled.

## Principals
- P1 Anonymous internet client: anyone. Controls: every request path, header, query and body. Trusted for: reading the active catalogue, opening a guest cart.
- P2 Guest shopper: holds a cart token (`X-Cart-Token`) and possibly an order token (`X-Order-Token`). Trusted for: that one cart and that one order.
- P3 Customer: holds a bearer JWT for a `customer` user. Trusted for: their own cart, orders and profile.
- P4 Stripe: sends webhooks signed with `STRIPE_WEBHOOK_SECRET`. Trusted for: payment events, only when the signature verifies.
- P5 Admin: bearer JWT for an `admin` user. Trusted for: the catalogue, stock, all orders, refunds (test mode).
- P6 Operator: sets environment variables and runs the container. Fully trusted.

## Assets
- A1 Orders and their payment state: a wrongly "paid" order ships goods for free.
- A2 Stock levels: overselling or locking up stock.
- A3 Customer accounts, emails and password hashes.
- A4 Admin authority: catalogue, prices, refunds.
- A5 Secrets: `JWT_SECRET`, Stripe test key, webhook secret.
- A6 Availability of the single process and its SQLite file.

## Wanted
- W1 An order reaching `paid` without a verified Stripe event for the right amount and currency. Where: S3, S4. Why: free goods.
- W2 One principal reading or changing another's cart or order (IDOR). Where: S2, S3. Why: privacy and tampering.
- W3 Any path to admin authority for a non-admin, including stale roles after demotion. Where: S1, S5.
- W4 Overselling: the same last unit sold twice, or stock going negative. Where: S3, S4.
- W5 An unauthenticated request that exhausts memory or blocks the process (one request or a cheap burst). Where: S1, S2.
- W6 Script injection into the bundled pages from catalogue or order data. Where: S6.
- W7 The checkout redirect used as an open redirect. Where: S3.

## Not wanted
- N1 Denial of service that needs an admin token. Reason: trusted principal. Source: this file.
- N2 Live-mode Stripe behaviour. Reason: live keys are refused at startup (`src/config.ts` `STRIPE_SECRET_KEY`). Source: README.
- N3 Weak values the operator chose (short `ADMIN_PASSWORD` is already refused; a weak `JWT_SECRET` of 32+ chars is the operator's choice). Reason: P6 is trusted.
- N4 Findings in `tests/`, the seed script, or the dev simulator with `ENABLE_DEV_GATEWAY=true`. Reason: does not ship enabled; the config refuses it in production.
- N5 Rate-limit counters not shared between replicas. Reason: single-instance design, documented in README.

## Validation
- V1 A finding names the request, the principal that sends it, and the handler path to the operation, with file and symbol.
- V2 Show it with an `inject()` test in `tests/` (see `tests/helpers.ts` `makeApp`); `npm test` runs offline with a fake Stripe gateway.
- V3 A denial of service counts only if an unauthenticated client causes it with requests the body limit (1 MB) and rate limit allow.

## Surfaces
### S1 Auth
- paths: `src/modules/auth/**`, `src/lib/tokens.ts`, `src/lib/password.ts`, `src/lib/rate-limit.ts`
- reached by: P1, P3, P5
- input: email, password, `Authorization` header
- invariants:
  - I1 The JWT algorithm is fixed (HS256) and the signature is checked before any claim is read. Enforced: `src/lib/tokens.ts` `verifyToken`.
  - I2 The role comes from the database on every request, not from the token. Enforced: `src/modules/auth/routes.ts` `authPlugin`.
  - I3 Unknown emails take the same scrypt path as wrong passwords. Enforced: `src/modules/auth/service.ts` `authenticate`.
  - I4 Login and register are rate-limited with bounded keys. Enforced: `src/modules/auth/routes.ts` `guard`, `loginKey`.

### S2 Carts
- paths: `src/modules/cart/**`
- reached by: P1, P2, P3
- input: cart id, `X-Cart-Token`, variant ids, quantities
- invariants:
  - I1 A cart is reachable only by its user or by the token whose SHA-256 is stored; anything else is 404. Enforced: `src/modules/cart/service.ts` `findAccessible`.
  - I2 Quantities are bounded and only active variants of active products can be added. Enforced: `src/modules/cart/routes.ts` `AddBody`, `CartService.purchasableVariant`.

### S3 Checkout and orders
- paths: `src/modules/orders/**`, `src/modules/payments/gateway.ts`
- reached by: P2, P3, P5
- input: cart id, `Idempotency-Key`, redirect URLs, order id, `X-Order-Token`
- invariants:
  - I1 Order snapshot and stock reservation happen in one transaction with a guarded `UPDATE`. Enforced: `src/modules/orders/service.ts` checkout.
  - I2 Redirect URLs must be on an allowed origin. Enforced: `src/modules/orders/service.ts` (`redirect_not_allowed`).
  - I3 An order is visible to its owner, an admin, or the holder of its token only. Enforced: `OrderService.resolveForViewer`.

### S4 Stripe webhooks
- paths: `src/modules/webhooks/**`, `src/modules/payments/signature.ts`
- reached by: P1 (anyone can POST), P4
- input: raw body, `Stripe-Signature`
- invariants:
  - I1 HMAC-SHA256 over `t.body`, constant-time compare, timestamp tolerance, before parsing the event. Enforced: `verifySignature`.
  - I2 Events are de-duplicated; a session whose amount or currency differs from the order is flagged, not paid. Enforced: `OrderService` webhook handling.

### S5 Admin API
- paths: `src/modules/admin/**`, `src/modules/catalog/routes.ts`, `src/modules/orders/routes.ts`
- reached by: P5 (and P1/P3 trying)
- invariants:
  - I1 Every `/v1/admin/*` route runs `requireAdmin` in a `preHandler`. Enforced: the admin plugins in each routes file.

### S6 Bundled pages
- paths: `public/**`, `src/plugins/static.ts`
- reached by: P1, P5
- invariants:
  - I1 DOM is built with `textContent` only; no `innerHTML`. Enforced: `public/*/common.js` `h`.
  - I2 Strict CSP with no inline script, `frame-ancestors 'none'`. Enforced: `src/plugins/static.ts`.

## Global invariants
- G1 Errors never echo secrets; logs redact `authorization`, `x-cart-token`, `stripe-signature`. Enforced: `src/server.ts` logger `redact`.
- G2 No real-looking key is committed. Enforced: `tests/secrets-scan.test.ts`.
