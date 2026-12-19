# ADR-005: In-process fixed-window rate limit on auth

## Status

Accepted

## Date

2026-12-18

## Context

Login and registration were open to brute force. The app runs as one process with no Redis.

## Decision

A small `FixedWindowLimiter` in memory: login keyed by client IP + email (cut to 254 chars), register by IP, 10 per minute by default, bounded to 10,000 keys, `429` with `Retry-After`. `TRUST_PROXY` decides whether `X-Forwarded-For` is believed.

## Alternatives considered

### @fastify/rate-limit with Redis

- Pros: Shared across replicas
- Cons: Needs Redis for a single-instance app

### Limit per IP only for login

- Pros: Simple
- Cons: One noisy client behind a NAT locks everyone out

## Consequences

Counters reset on restart and are not shared between replicas; a multi-instance deployment should move them to a shared store. The limit can be turned off with `AUTH_RATE_LIMIT_MAX=0`.
