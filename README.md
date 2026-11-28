# headless-commerce

A headless e-commerce API in TypeScript: catalogue, carts, Stripe **test-mode** checkout,
inventory and orders, with an admin API. Work in progress; see `PROJECT_LOG.md`.

> Payments run in Stripe **test mode only**. The app refuses to start with a live key.

## Quick start

```bash
npm install
cp .env.example .env   # set JWT_SECRET
npm test               # offline test suite
npm run dev            # http://localhost:3000/healthz
```

## API (stages 1–2)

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
