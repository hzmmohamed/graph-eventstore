---
"graph-eventstore": minor
"graph-eventstore-postgres": minor
"graph-eventstore-sqlite": minor
---

The Postgres and SQLite stores are packages of their own (T44a): `graph-eventstore-postgres` (peer dependencies `@effect/sql-pg` and `pg`) and `graph-eventstore-sqlite` (peer dependency `@effect/sql-sqlite-node`), each depending on `graph-eventstore`. The core's `./postgres` and `./sqlite` entries are removed, with no compatibility re-exports; no published entry of the core loads a SQL driver, and the core no longer depends on `pg`.

**Removed entries:**

- `graph-eventstore/postgres`: `PostgresStoreLayer`, `PostgresReaderLayer`, `PostgresWriterLayer`, `PostgresStoreOptions`, `postgresStoreSchema`, `PostgresStoreSchema`, `describeSqlError`, `liveNodesCreatedTotal` — now exported, unchanged, by `graph-eventstore-postgres`.
- `graph-eventstore/sqlite`: `SqliteStoreLayerWith`, `SqliteStoreOptions` — now exported, unchanged, by `graph-eventstore-sqlite`.

**New entry:** `graph-eventstore/internal`, the store kit the two store packages import (append plan, positions, migrations, decoding helpers, the store layer builder). It is not public API: no semver promise covers it.

`Deployment.ManifestOptions.store` is typed structurally (`table`, `ddlHash`, `layout`, `syncTable`); `postgresStoreSchema(options)` from `graph-eventstore-postgres` still fits it.

**Migrating:** `import { PostgresStoreLayer } from "graph-eventstore/postgres"` becomes `import { PostgresStoreLayer } from "graph-eventstore-postgres"`, and `graph-eventstore/sqlite` becomes `graph-eventstore-sqlite`; add the package and its driver to your dependencies.
