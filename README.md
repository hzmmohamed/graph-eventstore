# graph-eventstore

Entity-less event sourcing over a graph event store: content-addressed events,
DAG backlinks, declarative commands with payload invariants, projectors, and
Postgres / SQLite / KV / memory backends. Built with Effect.

Extracted from the RouteLab monorepo on 2026-12-10 to be developed in the open.

- `packages/graph-eventstore` — the library
- `packages/json-logic-effect` — JSONLogic with Effect Schema (a dependency)
