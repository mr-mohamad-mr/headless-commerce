# ADR-006: OpenAPI generated from the route schemas

## Status

Accepted

## Date

2026-12-19

## Context

Hand-written API docs drift from the code. Every route already validates input with zod.

## Decision

`src/openapi.ts` describes each route once (summary, access, success status) and turns the route's own zod schemas into JSON Schema with `z.toJSONSchema`. The document is served at `/v1/openapi.json`. A test fails when a registered route is missing from the document or a documented route does not exist, and validates it with swagger-parser.

## Alternatives considered

### Fastify route schemas + @fastify/swagger

- Pros: Automatic
- Cons: Would mean rewriting every route's validation from zod to JSON Schema

### A static openapi.yaml

- Pros: No code
- Cons: Drifts silently

## Consequences

Response bodies are documented as objects, not field by field; inputs are exact.
