# headless-commerce

A headless e-commerce API in TypeScript: catalogue, carts, Stripe **test-mode** checkout,
inventory and orders, with an admin API, an admin dashboard and a small reference storefront.
Work in progress; see `PROJECT_LOG.md`.

> Payments run in Stripe **test mode only**. The app refuses to start with a live key.

## Quick start

```bash
npm install
cp .env.example .env   # set JWT_SECRET
npm test               # offline test suite
npm run dev            # http://localhost:3000/healthz
```

## Try it locally (no Stripe account needed)

```bash
npm install
cat > .env <<'ENV'
NODE_ENV=development
JWT_SECRET=local-development-secret-at-least-32-chars
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=change-me-admin-password
ENABLE_DEV_GATEWAY=true
ENV
npm run dev
```

- Storefront: <http://localhost:3000/shop/>. Checkout opens a local **payment simulator** (`ENABLE_DEV_GATEWAY`), whose
  "Pay" button runs the same order logic as a verified Stripe webhook. It is refused in production and whenever a
  Stripe key is set.
- Admin dashboard: <http://localhost:3000/admin/>, signed in with the `ADMIN_EMAIL` / `ADMIN_PASSWORD` above.
- With a Stripe **test** key instead, leave `ENABLE_DEV_GATEWAY` off and set `STRIPE_SECRET_KEY=sk_test_…` and
  `STRIPE_WEBHOOK_SECRET` (see the Stripe CLI note below).

The pages are plain ES modules (no build step, no framework) served from `public/` with a strict
Content-Security-Policy (no inline script or style). They only use the public API, so they double as a worked example
for your own storefront; set `CORS_ORIGINS` to call the API from another origin.

## API (stages 1–3)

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

Errors are always `{"error": {"code", "message", "details?"}}`. Money is integer minor units.

Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Author

Mamad Mirza, full-stack developer based in London, UK · [GitHub](https://github.com/mr-mohamad-mr) · [LaborX](https://laborx.com/freelancers/users/id476418)

## License

MIT
