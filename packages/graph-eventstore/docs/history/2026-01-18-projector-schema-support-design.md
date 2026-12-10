> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-01-18-projector-schema-support-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Projector Schema Support Design

**Status:** done — .withSchema() documented/used in RelationalProjector builder

## Overview

Add configurable schema support to `RelationalProjector` builder, allowing projectors to create tables in a schema other than `public`.

## API Design

### Builder Method

```typescript
RelationalProjector.for(registry)
  .withId("network_model_projector")
  .withName("Network Model Projector")
  .withSchema("network_model")  // New method
  // ...
```

### Updated Function Signatures

**Setup function:**
```typescript
.setup((sql, schemaSql, schema) => Effect.gen(function* () {
  // sql - regular client, operates in public schema
  yield* sql`CREATE EXTENSION IF NOT EXISTS postgis`

  // schemaSql - wraps queries with SET search_path TO <schema>, public
  yield* schemaSql`CREATE TABLE IF NOT EXISTS my_table (...)`

  // schema - the schema name string ("network_model" or "public")
}))
```

**Handler function:**
```typescript
.handle("MyEvent_v1", (event, sql, schemaSql, schema) =>
  schemaSql`INSERT INTO my_table (...) VALUES (...)`
)
```

### Behavior

1. If `.withSchema("network_model")` is called:
   - `schema = "network_model"`
   - `schemaSql` wraps each query with `SET search_path TO network_model, public`
   - Schema is auto-created before setup runs: `CREATE SCHEMA IF NOT EXISTS network_model`
   - `projection_checkpoints` table is created in the specified schema

2. If `.withSchema()` is not called:
   - `schema = "public"`
   - `schemaSql` behaves identically to `sql` (no search_path modification)
   - Backward compatible with existing projectors

### schemaSql Implementation

```typescript
const schemaSql = (template, ...params) =>
  sql`SET search_path TO ${sql.identifier(schema)}, public`.pipe(
    Effect.andThen(sql(template, ...params))
  )
```

This approach:
- Avoids relying on connection state (safe with connection pooling)
- Each query is self-contained
- PostGIS functions remain accessible via `public` in the search path

## Files to Modify

1. `packages/graph-eventstore/src/RelationalProjector.ts`
2. `apps/projectors-runner/src/NetworkModelProjector.ts`

## Date

2026-01-18
