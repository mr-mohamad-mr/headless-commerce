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

## API (stage 1)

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

Errors are always `{"error": {"code", "message", "details?"}}`. Money is integer minor units.

Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Author

Mamad Mirza, full-stack developer based in London, UK · [GitHub](https://github.com/mr-mohamad-mr) · [LaborX](https://laborx.com/freelancers/users/id476418)

## License

MIT
