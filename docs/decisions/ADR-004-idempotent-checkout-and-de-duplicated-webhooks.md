# ADR-004: Idempotent checkout and de-duplicated webhooks

## Status

Accepted

## Date

2026-11-28

## Context

Networks retry. A double-click or a retried request must not create two orders or two Stripe sessions; Stripe delivers webhooks at least once and out of order.

## Decision

`POST /v1/carts/{id}/checkout` requires an `Idempotency-Key`; the key and a hash of the body are stored per cart, a replay returns the first response and a different body is 422. Provider calls carry derived keys (`checkout_<order>`, `refund_<order>`). Webhook events are stored by id and processed once; a failed handler returns 500 so Stripe retries.

## Alternatives considered

### Best-effort de-dup in memory

- Pros: Simple
- Cons: Lost on restart; wrong with two processes

## Consequences

Clients must generate one key per checkout attempt (the bundled shop does). Stale keys are swept with old reservations.
