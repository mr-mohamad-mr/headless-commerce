# Changelog

All notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and the project uses [Semantic Versioning](https://semver.org/).

## [1.1.0] - 2026-12-19

### Added
- Rate limiting on `POST /v1/auth/login` (per client IP + email) and `/v1/auth/register` (per IP): `429` with
  `Retry-After` and `X-RateLimit-*` headers. Settings: `AUTH_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_WINDOW_SECONDS`.
- `GET /readyz` readiness probe (checks the database, `503` when it can't); the Docker health check now uses it.
- `GET /v1/openapi.json`: an OpenAPI 3.1 document generated from the route schemas.
- `TRUST_PROXY`, `REQUEST_TIMEOUT_MS`, `KEEP_ALIVE_TIMEOUT_MS` and `STRIPE_API_VERSION` settings.
- Accessibility: skip link, labelled navigation landmarks, `aria-current`, visible focus rings, reduced-motion support,
  and keyboard-reachable links in every admin table row.
- Tests: axe-core accessibility checks, OpenAPI-vs-routes contract test, committed-secret scan, readiness, proxy and
  timeout tests. `npm run test:coverage`.
- Docs: [THREAT-MODEL.md](THREAT-MODEL.md), six ADRs in [docs/decisions/](docs/decisions/README.md), an architecture
  diagram and an animated checkout-flow diagram.
- CI: coverage summary, `npm audit --omit=dev --audit-level=high`, concurrency cancel, read-only token, Dependabot for
  npm, GitHub Actions and the Docker base image; the Docker smoke test also hits `/readyz` and `/v1/openapi.json`.

### Changed
- `/healthz` is a pure liveness check and no longer queries the database.

### Fixed
- Admin table rows could only be opened with a mouse.
- `npm audit fix` cleared a low-severity advisory in a transitive dependency (minimatch).

## [1.0.0] - 2026-12-16

First stable release: catalogue, carts, Stripe test-mode checkout with signed idempotent webhooks, inventory
reservation, orders, admin API and dashboard, reference storefront, Docker image. 151 offline tests.

[1.1.0]: https://github.com/mr-mohamad-mr/headless-commerce/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/mr-mohamad-mr/headless-commerce/releases/tag/v1.0.0
