# ADR-003: HS256 JWT with the role re-read from the database

## Status

Accepted

## Date

2026-11-28

## Context

The API needs stateless bearer auth for storefronts and the admin dashboard, and demoting or deleting a user must take effect immediately.

## Decision

Expiring HS256 tokens (`JWT_TTL_SECONDS`, 12 hours by default) with a fixed algorithm, verified before any claim is read. On every request the user is loaded and the role taken from the database, not the token. Passwords use scrypt with per-hash cost; unknown emails go through a dummy verify.

## Alternatives considered

### Server sessions with cookies

- Pros: Easy revocation
- Cons: Cookies bring CSRF into a JSON API used cross-origin

### Role inside the token only

- Pros: No DB read
- Cons: A demoted admin keeps power until the token expires

## Consequences

One indexed read per authenticated request. No refresh tokens: clients sign in again after `JWT_TTL_SECONDS`.
