# ADR-001: SQLite via better-sqlite3 as the only database

## Status

Accepted

## Date

2026-11-28

## Context

A portfolio shop needs real transactions (checkout reserves stock and writes an order at once), must run with zero setup for a reviewer, and must stay free to host. Expected load is one process.

## Decision

Use SQLite through better-sqlite3 (synchronous, WAL mode, foreign keys on). Plain SQL lives in service classes; migrations are forward-only in `src/db/migrations.ts`.

## Alternatives considered

### PostgreSQL

- Pros: Better concurrency and managed hosting
- Cons: Needs a server for every run and in CI; overkill for one process

### An ORM (Prisma, Drizzle)

- Pros: Typed queries, migrations
- Cons: Hides the guarded `UPDATE … WHERE on_hand - reserved >= q` that prevents overselling; adds a build step

## Consequences

One writer at a time, which suits a single instance. Scaling out means moving to Postgres; the SQL is kept portable so that is a contained change. Native module: Docker build stages install python3/make/g++.
