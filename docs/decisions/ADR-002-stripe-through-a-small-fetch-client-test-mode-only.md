# ADR-002: Stripe through a small fetch client, test mode only

## Status

Accepted

## Date

2026-11-28

## Context

Checkout must work offline in tests, must be impossible to point at real money, and should not pull a large SDK for three calls (create session, expire session, refund).

## Decision

A `PaymentGateway` interface with a fetch-based `StripeGateway` that refuses any key that is not `sk_test_`/`rk_test_`, refuses live-mode sessions, pins `Stripe-Version` (`STRIPE_API_VERSION`), and sends an idempotency key on every write. Tests use an in-memory `FakeGateway`; demos can use the local `DevGateway`.

## Alternatives considered

### Official stripe-node SDK

- Pros: Typed, maintained
- Cons: Bigger dependency; mocking it is harder than faking a 3-method interface

### stripe-mock only

- Pros: Real request shapes
- Cons: Needs a container in every test run

## Consequences

No real charge is possible from this codebase. Upgrading the Stripe API version is a deliberate config change, re-tested against a Stripe sandbox.
