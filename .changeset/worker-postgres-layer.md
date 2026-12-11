---
"graph-eventstore-alchemy": minor
---

`GraphCloudflare.postgres(connection, { registry, ... })` in `graph-eventstore-alchemy/Cloudflare` (L05a): the Postgres store in a Cloudflare Worker over Hyperdrive, so `@effect/sql-pg` runs unchanged over the Workers TCP socket (DR-19). Run in the Worker's construction phase, it binds the Hyperdrive connection and returns the store's Layer, which each handler provides: the store is built per event with `live: false` and `migrate: false`, which `WorkerPostgresOptions` fixes in its type and the Layer enforces. New peers: `graph-eventstore-postgres`, `@effect/sql-pg`, and `@alchemy.run/cloudflare` (optional, `>=2.0.0-beta.88 <2.0.0-beta.89`).
