# headless-commerce

[![CI](https://github.com/mr-mohamad-mr/headless-commerce/actions/workflows/ci.yml/badge.svg)](https://github.com/mr-mohamad-mr/headless-commerce/actions/workflows/ci.yml)

A headless e-commerce backend in TypeScript: catalogue, carts, **Stripe test-mode** checkout with signed and
idempotent webhooks, inventory reservation, orders, an admin API and dashboard, and a small reference storefront.
Any front end (Next.js, a mobile app, a static site) can use it over JSON.

> Payments run in Stripe **test mode only**. The server refuses to start with a live key (`sk_live_…`, `rk_live_…`),
> and no real key ever belongs in this repository. This is a portfolio project, not a hosted shop.

## Features

- **Catalogue**: category tree, products with variants (SKU, integer prices, attributes), draft/active/archived,
  search and keyset pagination, optimistic concurrency on admin edits.
- **Carts**: guest carts (secret token, only its hash is stored) and customer carts, live repricing, stock-aware,
  guest→customer merge on login.
- **Checkout**: order snapshot and stock reservation in one transaction, a guarded `UPDATE` so the last unit is sold once,
  mandatory `Idempotency-Key`, Stripe Checkout Session in test mode, redirect allow-list.
- **Webhooks**: raw-body HMAC-SHA256 verification with timestamp tolerance, event de-duplication, failures returned as
  500 so Stripe retries, live-mode events ignored. Late payments, amount mismatches and refunds are handled and flagged
  rather than lost.
- **Inventory and orders**: `on_hand` / `reserved` with DB `CHECK` constraints, a compare-and-set order state machine with an
  audit trail, a background sweeper that releases stale reservations.
- **Admin**: product/variant/category management, order list, fulfil, cancel-with-refund, stats (revenue, low stock,
  orders needing attention), a dashboard UI at `/admin/`.
- **Reference storefront** at `/shop/` and a local **payment simulator** so the whole flow runs without a Stripe account.
- **Quality**: strict TypeScript, zod on every input, 180 offline tests (Stripe is faked) including axe-core
  accessibility checks, coverage and `npm audit` in CI on GitHub Actions, multi-stage Docker image.
- **API contract**: an OpenAPI 3.1 document at `/v1/openapi.json`, generated from the same zod schemas the routes
  validate with; a test fails if a route is missing from it.
- **Operations**: `/healthz` (liveness) and `/readyz` (database check, 503 when down), request timeouts,
  `TRUST_PROXY` for running behind a reverse proxy, rate-limited login and registration.

## Quick start

Requires Node 22+.

```bash
git clone https://github.com/mr-mohamad-mr/headless-commerce.git
cd headless-commerce
npm install
cat > .env <<'ENV'
NODE_ENV=development
JWT_SECRET=local-development-secret-at-least-32-chars
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=change-me-admin-password
ENABLE_DEV_GATEWAY=true
ENV
npm run seed    # optional demo data: 12 products, a demo customer, orders in several states
npm run dev     # http://localhost:3000
```

- Storefront: <http://localhost:3000/shop/>. Checkout opens the local payment simulator, whose "Pay" button runs the same
  order logic as a verified Stripe webhook. It is refused in production and whenever a Stripe key is set.
- Admin dashboard: <http://localhost:3000/admin/>, signed in with `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
- Demo customer (after `npm run seed`): `demo.customer@example.com` / `demo-customer-password`.
- With a Stripe **test** key instead: leave `ENABLE_DEV_GATEWAY` off and set `STRIPE_SECRET_KEY=sk_test_…` and
  `STRIPE_WEBHOOK_SECRET` (see the Stripe CLI note below). `.env.example` lists every setting.

### Docker

```bash
docker compose up --build   # demo mode: dev payment simulator + seeded data, http://localhost:3000/shop/
```

The image is multi-stage (`node:22-bookworm-slim`, production dependencies only, non-root user, SQLite on the `/data`
volume, health check on `/readyz`). The compose file runs it as a demo; for a real test-mode setup set the Stripe
variables and `ENABLE_DEV_GATEWAY=false`. CI builds the image on every push.

### Docker image

A prebuilt image is published to GitHub Container Registry for every version tag:

```bash
docker pull ghcr.io/mr-mohamad-mr/headless-commerce:1.1.0
```

Tags: the exact version (`1.1.0`), `major.minor` (`1.1`), `latest` and the short commit SHA.

### Scripts

| Script | What it does |
|---|---|
| `npm run dev` | tsx watch mode |
| `npm run build` / `npm start` | compile to `dist/`, run `node dist/server.js` |
| `npm test` | the full offline test suite (vitest) |
| `npm run test:coverage` | the same with v8 coverage (`coverage/`, summary shown in CI) |
| `npm run typecheck` | `tsc --noEmit` over `src` and `tests` |
| `npm run seed` | idempotent demo data (refuses `NODE_ENV=production`) |

The pages are plain ES modules (no build step, no framework) served from `public/` with a strict Content-Security-Policy
(no inline script or style). They only use the public API, so they double as a worked example for your own storefront;
set `CORS_ORIGINS` to call the API from another origin.

## API

| Method | Path | Who |
|---|---|---|
| POST | `/v1/auth/register`, `/v1/auth/login` | anyone |
| GET | `/v1/me` | customer |
| GET | `/v1/categories`, `/v1/products?q=&category=&sort=newest\|name&limit=&cursor=`, `/v1/products/{id or slug}` | anyone |
| POST | `/v1/carts` (guest cart + `cart_token`, or the customer's own cart) | anyone |
| GET | `/v1/me/cart` | customer |
| GET | `/v1/carts/{id}` | owner or `X-Cart-Token` |
| POST / PUT / DELETE | `/v1/carts/{id}/items[/{variantId}]` | owner or `X-Cart-Token` |
| POST | `/v1/carts/{id}/merge` (guest cart into the customer's cart) | customer + `X-Cart-Token` |
| GET / POST / PATCH / DELETE | `/v1/admin/products…`, `/v1/admin/variants/{id}`, `/v1/admin/categories…` | admin |
| POST | `/v1/carts/{id}/checkout` with `Idempotency-Key` → pending order, stock reserved, Stripe Checkout URL, `order_token` | owner or `X-Cart-Token` |
| GET | `/v1/me/orders`, `/v1/orders/{id}` | owner, admin, or `X-Order-Token` |
| POST | `/v1/webhooks/stripe` (signed with `STRIPE_WEBHOOK_SECRET`) | Stripe |
| GET / POST | `/v1/admin/orders?status=&email=&cursor=`, `/v1/admin/orders/{id}`, `…/fulfil`, `…/cancel` | admin |
| GET | `/v1/admin/stats` (orders by status, paid revenue for 7/30 days, orders needing attention, low-stock variants) | admin |
| GET / POST | `/v1/dev/sessions/{id}`, `/v1/dev/sessions/{id}/pay` (only with `ENABLE_DEV_GATEWAY=true`) | local demo |
| GET | `/shop/`, `/admin/` (static pages) | anyone / admin sign-in |
| GET | `/healthz` (liveness), `/readyz` (readiness, checks the database) | anyone |
| GET | `/v1/openapi.json`: the OpenAPI 3.1 description of everything above | anyone |

### Checkout flow

1. `POST /v1/carts/{id}/checkout` (header `Idempotency-Key: <uuid>`) re-prices the cart, snapshots it into an
   order and reserves stock in one transaction, then opens a Stripe Checkout Session (test mode). Redirect the
   shopper to `checkout_url`. Retrying with the same key returns the same response.
2. Stripe calls `POST /v1/webhooks/stripe`. A verified `checkout.session.completed` marks the order `paid`
   and turns the reservation into a sale; `checkout.session.expired` releases it. Duplicates are no-ops.
3. Unpaid reservations are released after `CHECKOUT_RESERVATION_MINUTES` by a background sweep even if the
   webhook never arrives. Admins fulfil paid orders or cancel them (pending: release; paid: refund + restock).

Local webhook testing with the free Stripe CLI and a test key:
`stripe listen --forward-to localhost:3000/v1/webhooks/stripe` (put the printed `whsec_…` in `.env`).

![headless-commerce architecture: clients, Fastify API modules, SQLite and Stripe test-mode checkout](docs/architecture.svg)

![Animated checkout flow: shopper, storefront, cart, idempotent checkout, stock reservation, Stripe Checkout in test mode, signed webhook, paid order](docs/checkout-flow.gif)

Errors are always `{"error": {"code", "message", "details?"}}`. Money is integer minor units.

Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Security notes

- Stripe keys are validated at startup: only `sk_test_`/`rk_test_`; the Stripe client also refuses live-mode sessions.
- Webhook signatures are checked on the raw body with a constant-time compare; duplicates and replays are no-ops.
- Passwords use scrypt; unknown emails take the same path as wrong passwords; the JWT algorithm is fixed and the role is
  re-read from the database on each request.
- Guest cart and order tokens are random and stored only as SHA-256 hashes; foreign resources answer 404.
- No `innerHTML` in the bundled pages, strict CSP, `X-Frame-Options: DENY`, CORS off unless origins are listed explicitly.
- Login and registration are rate-limited (fixed window, default 10 attempts per minute; login counts per client IP
  and email, so one noisy client cannot lock others out) and answer `429` with `Retry-After`. Counters live in
  process memory, which fits this single-instance SQLite design; several replicas would need a shared store such as
  Redis. Tune with `AUTH_RATE_LIMIT_MAX` / `AUTH_RATE_LIMIT_WINDOW_SECONDS` (`0` turns it off).
- Redirect URLs for checkout are limited to an allow-list, so the API cannot be used as an open redirect.
- `X-Forwarded-For` is ignored unless `TRUST_PROXY` names the proxy, so clients cannot fake their IP to dodge the limit.
- Use a restricted Stripe key (`rk_test_…`) with only Checkout Sessions and Refunds write. `STRIPE_API_VERSION` pins the
  Stripe API version (default `2024-06-20`, the version this client was tested against).
- A test scans tracked files for anything that looks like a real Stripe key, webhook secret or private key.
- The threat model (principals, assets, surfaces, invariants) is in [THREAT-MODEL.md](THREAT-MODEL.md).

## Testing

`npm test` runs 180 tests in 20 files, entirely offline: Fastify's `inject()` for the HTTP layer, an in-memory
`FakeGateway` for Stripe, correctly and incorrectly signed webhooks, and jsdom for the bundled pages. Money, the order state
machine, idempotency, stock reservation, webhook edge cases (duplicates, tampering, late and mismatched payments), admin
authorisation, CORS/CSP and the seed data all have tests. axe-core checks the storefront and admin pages against WCAG 2.2
A/AA rules (colour contrast is checked by hand, since jsdom does no layout). The OpenAPI document is checked against the
registered routes and validated with swagger-parser. The pages were not reviewed visually in a real browser.

## Project docs

- Architecture and the decision table: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Architecture decision records: [docs/decisions/](docs/decisions/README.md)
- Threat model: [THREAT-MODEL.md](THREAT-MODEL.md)
- Changes by version: [CHANGELOG.md](CHANGELOG.md). Build log: [PROJECT_LOG.md](PROJECT_LOG.md)

## Built with skills

Agent skills from public skill libraries guided the 1.1 upgrade. They were read as reference and adapted to this codebase;
every change they led to is covered by tests.

| Skill | Source | What it changed |
| --- | --- | --- |
| fastify-best-practices | [mcollina/skills](https://github.com/mcollina/skills) | Auth rate limiting, `/readyz` vs `/healthz`, request and keep-alive timeouts, `TRUST_PROXY` |
| api-design-principles | [wshobson/agents](https://github.com/wshobson/agents) | OpenAPI 3.1 document at `/v1/openapi.json`, 429 + `Retry-After`, checked against its API checklist |
| stripe-best-practices | [stripe/ai](https://github.com/stripe/ai) | Pinned, configurable `STRIPE_API_VERSION`; restricted-key guidance; committed-secret scan test |
| security-audit | [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) | [THREAT-MODEL.md](THREAT-MODEL.md) in its format; found and fixed unbounded rate-limit keys |
| accessibility | [addyosmani/web-quality-skills](https://github.com/addyosmani/web-quality-skills) | Keyboard-reachable admin rows, landmarks, skip link, focus rings, reduced motion, axe-core tests |
| tdd | [mattpocock/skills](https://github.com/mattpocock/skills) | Red-first tests at the HTTP and page seams for every change above |
| ci-cd-and-automation | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | Coverage in CI, `npm audit` gate, concurrency, read-only token, Dependabot, `/readyz` smoke test |
| documentation-and-adrs | [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) | Six ADRs in [docs/decisions/](docs/decisions/README.md) |
| document-release | [garrytan/gstack](https://github.com/garrytan/gstack) | [CHANGELOG.md](CHANGELOG.md), docs coverage of every new setting and route, version 1.1.0 |
| fireworks-tech-graph | [yizhiyanhua-ai/fireworks-tech-graph](https://github.com/yizhiyanhua-ai/fireworks-tech-graph) | `docs/architecture.svg` and the animated `docs/checkout-flow.gif` (sources: `docs/*.fireworks.json`) |

## Author

Mamad Mirza, full-stack developer based in London, UK. About 2–3 years of professional experience; no university degree.
Available for freelance work at $20/hour · [GitHub](https://github.com/mr-mohamad-mr) · [LaborX](https://laborx.com/freelancers/users/id476418)

## License

MIT
