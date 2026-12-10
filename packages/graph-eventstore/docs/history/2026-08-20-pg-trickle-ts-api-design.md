> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-20-pg-trickle-ts-api-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# A declarative TypeScript API for pg_trickle stream-table projectors

**Date:** 2026-08-20
**Branch:** `network-explorer-updates`
**Status:** done — packages/pg-trickle-projector builder implemented
**Descends from:** `docs/plans/2026-08-19-read-fabric-sync-engines.md` §3 (pg_trickle
backend, porting discipline); the four hand-authored experiments under
`experiments/pg_trickle/` (01–04); the DVM bug corpus
(`experiments/pg_trickle/upstream-bug-left-join-using-distinct-on.md`).
**Mirrors:** `packages/graph-eventstore/src/RelationalProjector.ts`.

---

## 1. Purpose, scope, and the core inversion

### What we are building

A declarative TypeScript builder that defines **pg_trickle stream-table
projectors** — read models materialized as incrementally-maintained Postgres
stream tables (STs) over the append-only `events` table — plus a standalone
**deploy CLI** that consolidates and materializes them.

It is the pg_trickle-specific sibling of `RelationalProjector`: the same
"clarity API" spirit — a builder that consumes the sealed event registry and
produces a definition — but it targets Postgres's incremental/differential
view maintenance (IVM/DVM), plpgsql, and PostGIS instead of hand-rolled Effect
handlers. This asymmetry is intended: the core event-store/registry API is
backend-polymorphic (SQLite **and** Postgres); pg_trickle projectors are a
*specialized* Postgres-only API that leverages Postgres features the polymorphic
layer cannot assume.

### The core inversion versus `RelationalProjector`

Imperative projectors **transliterate incremental computation**: per-event
handlers, dirty-tracking sets, manual checkpoints. Transliterating handler logic
imports its bugs — the experiments found several latent ones (event-id keying
aliasing bugs, ingestion-order-dependent sequence numbers, dropped late-synced
GPS).

This API ports the **projection, not the projector**: the author declares the
*desired state* as a query over the chronicle, and pg_trickle derives the
increments. pg_trickle takes a materialized-view *definition* and makes it
incremental; the JS projector code **is** hand-rolled incremental computation.
The four experiments are the acceptance corpus — the API must be able to emit
every construct they proved.

### What the stream-table layer buys us

Stream tables are organized in bronze/silver/gold layers (patterns doc):

- **bronze** = the existing `events` table (`id`, `tag`, `payload jsonb`,
  `backlinks jsonb`, `flat_ids`, `occurred_at`, …) — untouched.
- **silver** = one typed ST per event tag. Two jobs:
  1. **Clean** — project the append-only `events` table to a per-tag view.
  2. **Cast** JSONB to proper Postgres types at the silver boundary, so
     downstream golds read typed columns instead of `payload->>'x'`. **This
     eliminates the entire class of silent JSONB-path NULL bugs** — a wrong path
     becomes a loud DDL error at silver-creation time instead of a NULL that
     propagates.
- **gold** = read-optimized tables as declarative queries over silver (and over
  other golds).

### The central design move — implicit silvers

Silvers are **invisible**. The author never writes a silver. They name the event
**tags** a projection reads (`.uses([...])`), and the builder derives a typed
silver ST per tag from the registry's Effect Schema. Silvers are shared across
projections and emitted idempotently via `create_or_replace_stream_table`
(no-op when the definition is unchanged), so collisions between projections that
both read a tag are free.

### The `.build()` output is a plain TypeScript object

`.build()` returns a `ProjectionDeclaration` — an **in-memory TypeScript value,
not a serialized artifact**. It may hold live `Schema` references, `sql`
fragments, and decoder closures. The deploy CLI imports and consumes it
directly, re-deriving silver casts from the Schema AST at consolidation time.
There is no wire format to design or maintain.

### Non-goals (phase 1)

- No query-AST linter (deferred — see §11).
- No fluent, typed query-builder (deferred — see §11).
- No versioning / upcast machinery (deferred — see §10).
- No runtime-on-connect DDL for stream tables — the CLI owns materialization.

---

## 2. The builder surface

The builder mirrors `RelationalProjector`'s fluent shape and diverges where the
ST model demands it.

```typescript
const declaration = STProjector.for(sealedRegistry)
  .withId("headway_analytics")
  .withName("Headway Analytics")
  .withSchema("headway")               // schema for PUBLIC (gold) tables
  .withInternalSchema("headway_int")   // schema for HIDDEN (intermediate) tables
  .withDecoders([TimeDecoder, DaysDecoder])   // Schema-identity casts (see §4)

  // Implicit silvers: name tags, get typed silver STs (auto casts).
  .uses([
    "FrequencyObservationStartedForRoute",
    "VehicleEnteredQueue",
    "VehicleDeparted",
    // ...
  ])

  // Per-tag override where the auto-cast is wrong (exp 03/04 decodes):
  .uses("TransitPatternDefined", (s) => ({
    ...s.auto(),
    days_of_week: s.raw(sql`hw_days_to_int_array(payload->'daysOfWeek')`),
  }))

  // Companion functions + static reference tables (exp 04):
  .function(hwGammaQuantileFn)
  .referenceTable(hwTimeGridDef)

  // Hidden intermediate STs (bug #4 splits, shared CTEs):
  .intermediate("st_hw_route_bandwidth", sql`
    WITH arr_ranked AS ( ... )
    SELECT route_id, ... FROM arr_ranked GROUP BY route_id
  `)

  // Public consumer-facing golds:
  .gold("st_hw_route_models", sql`
    WITH route_surveys AS ( ... ) SELECT ...
  `, {
    refresh: { mode: "AUTO", schedule: "30s" },
    smartTags: {
      columns: {
        route_id: { foreignKey: { references: "network_model.st_routes" } },
      },
    },
  })

  .build()   // → ProjectionDeclaration (plain TS object) + convenience execute Effect
```

### Method reference

| Method | Purpose |
|---|---|
| `STProjector.for(reg)` | Consumes the **sealed** registry (same constraint as `RelationalProjector`: `Reg extends SealedEventRegistry`). |
| `.withId(id)` / `.withName(name)` | Identity + human name (build errors if absent). |
| `.withSchema(name)` | Postgres schema for **public/gold** tables (Postgraphile-exposed). |
| `.withInternalSchema(name)` | Postgres schema for **hidden/intermediate** tables. |
| `.withDecoders([...])` | Register Schema-identity casts that upgrade `auto()` (see §4). Typically supplied once at the collection point as a shared set. |
| `.uses(tags)` / `.uses(tag, override)` | Declare silver dependencies **implicitly**. Bare = full auto-cast. Callback = auto + per-field overrides. |
| `.function(fn)` | Register a companion IMMUTABLE plpgsql/SQL function (decode helpers, numeric routines) the CLI emits before dependents. |
| `.referenceTable(def)` | Register a static seed table (`hw_time_grid`, `hw_numbers`) — defining queries cannot call `generate_series`. |
| `.intermediate(name, sql)` | A **hidden** ST (placed in the internal schema). No user schedule; always `'calculated'`. First-class ST-splitting for DVM bug #4. |
| `.gold(name, sql, opts)` | A **public** consumer-facing ST. Carries a refresh config (§7) and optional smart tags (§7). |
| `.build()` | Returns `ProjectionDeclaration` + a convenience `execute` Effect (§8). |

### Key surface decisions

- **Two schemas per projection.** Tier (public vs hidden) is expressed by *which
  method* created the ST — `.gold` → public schema, `.intermediate` → internal
  schema — and rendered as schema placement. Postgraphile is pointed only at the
  public schema.
- **Dependency edges are inferred, not declared.** The builder scans each
  gold/intermediate query's `FROM`/`JOIN`/CTE sources for known ST names (§5).
- **`.function` / `.referenceTable` are projection-scoped but globally
  deduplicated** by the CLI (identity-keyed) — exp 03's `hw_days_to_int_array`
  and exp 04's `hw_time_grid` are shared.

---

## 3. Implicit silvers and the auto-cast

### One silver per referenced tag

`.uses("VehicleDeparted")` derives (identity fields plus a typed column per
payload field / backlink):

```sql
-- create_or_replace_stream_table('<silver_schema>.st_vehicle_departed', $$
SELECT
  id,
  occurred_at,
  backlinks->>'boardingStart'                    AS boarding_start,
  (payload->>'estimatedOccupancyCount')::integer AS estimated_occupancy_count,
  (payload->>'departedFull')::boolean            AS departed_full,
  payload->>'departureReason'                    AS departure_reason,
  payload->>'departureReasonNote'                AS departure_reason_note
FROM events WHERE tag = 'VehicleDeparted'
-- $$, schedule => 'calculated', refresh_mode => 'DIFFERENTIAL')
```

### The auto-cast algorithm

The walker traverses the tag's **encoded** Effect Schema (the `payload` JSONB
holds Schema's wire format; the silver casts each field to its SQL type) and
emits one column per field:

| Schema shape | Silver column |
|---|---|
| `String` (incl. `NonEmptyString`) | `payload->>'f'` → **text** |
| `Int` / `NonNegativeInt` | `(payload->>'f')::integer` |
| `Number` | `(payload->>'f')::float8` |
| `Boolean` | `(payload->>'f')::boolean` |
| `DateTimeUtc` | `(payload->>'f')::timestamptz` |
| Branded scalar | underlying scalar type |
| **Nested struct** | **flattened** — one scalar column per leaf, path-joined name |
| Array / record of scalars | `payload->'f'` → **jsonb** passthrough |
| **Discriminated union** | **build-time error** (requires explicit decoder) |
| Backlink (any target arity) | `backlinks->>'k'` → **text** (event-id reference) |

**Nested struct flattening.** `startTime: { hours: Int, minutes: Int, seconds:
Number }` becomes three columns:

```sql
(payload->'startTime'->>'hours')::integer   AS start_time_hours,
(payload->'startTime'->>'minutes')::integer AS start_time_minutes,
(payload->'startTime'->>'seconds')::float8  AS start_time_seconds
```

Recursion is total over struct-of-scalars — no jsonb-guessing, no ambiguity. A
gold that needs a `time` value composes `make_time(start_time_hours, ...)`
itself, or a decoder (§4) collapses the three columns to one `time` column
automatically.

**Arrays as jsonb passthrough.** Scalar arrays and records land as `jsonb`
(`payload->'field'`). A gold that needs them typed (e.g. `days_of_week` as
`integer[]`) supplies an override or relies on a registered decoder.

**Unions error.** The only discriminated-union payload today is
`TrafficCountLocationCreated`. Flattening a union is ill-defined (branches have
disjoint fields), so `auto()` fails at build time with a message naming the
field, and the author supplies an explicit decoder (branch-aware jsonb, or a
discriminator column plus per-branch columns, or split silvers). Loud, safe,
and cheap given there is exactly one such event.

**Backlinks are always text.** Union-target backlinks (e.g.
`VehicleEnteredQueue.surveyStart` is `Onboard | Frequency`) become a single
`text` column holding the id; discrimination happens in gold joins (join the
target-tag silver = `narrow()`), exactly as the experiments do.

**`id` and `occurred_at` are always included** — every downstream join and
latest-wins ordering needs them.

### Overrides

The callback form of `.uses` composes overrides over the auto set:

```typescript
.uses("TransitPatternDefined", (s) => ({
  ...s.auto(),                                   // schema-derived defaults
  start_time: s.raw(sql`make_time(
    (payload->'startTime'->>'hours')::int,
    (payload->'startTime'->>'minutes')::int,
    (payload->'startTime'->>'seconds')::float8)`),
  days_of_week: s.raw(sql`hw_days_to_int_array(payload->'daysOfWeek')`),
}))
```

`s.auto()` spreads the derived columns; named keys replace or augment them.
Precedence: **override > decoder > default.**

---

## 4. The decoder registry

Decoders generalize the exotic per-field casts the experiments needed
(`make_time`, `hw_days_to_int_array`) into **reusable casts keyed by Effect
Schema identity**, applied automatically by `auto()` wherever the type appears.

```typescript
const TimeDecoder = decoder(TimeStruct, {   // matched by AST reference identity (no annotation needed)
  sqlType: "time",
  cast: (path) => sql`make_time(
    (${path}->>'hours')::int,
    (${path}->>'minutes')::int,
    (${path}->>'seconds')::float8)`,
})

const DaysDecoder = decoder(AvailabilitySet, {
  sqlType: "integer[]",
  fn: hwDaysToIntArrayFn,                    // companion; CLI emits before use
  cast: (path) => sql`hw_days_to_int_array(${path})`,
})

STProjector.for(reg).withDecoders([TimeDecoder, DaysDecoder]) // ...
```

### How it plugs into the auto-cast

When the walker (§3) reaches a field it first looks up the field's Schema
identity in the decoder registry:

- **Hit** → apply the decoder's `cast`, give the column the decoder's `sqlType`,
  and record the companion `fn` as a projection dependency (the CLI topo-emits it
  first). This happens **wherever that type appears, across all projections** —
  write the `TimeStruct` decoder once, and every `startTime`/`endTime` field
  types correctly with zero per-field work.
- **Miss** → fall through to the default (scalar → SQL type, struct → flatten,
  array → jsonb, union → error).

Decoders are **purely additive precision** over the total default. Any field
whose Schema carries no registered decoder is unaffected. Overrides still exist
as the escape hatch for genuinely one-off casts; decoders are the reuse
mechanism for *recurring* type → SQL mappings.

### Phase-1 dependency — SUPERSEDED (no prep needed)

This was planned as a prep task: add **stable identity annotations** to the
shared composite domain schemas (`TimeOfDaySchema`, `AvailabilitySet`, geom
types) so decoder lookup could match by identifier.

**It turned out to be unnecessary and was not done.** Decoder matching checks
**AST reference identity first** (`decoder.schema.ast === fieldType`), and every
event's payload field references the *same exported schema object* (e.g.
`TransitPatternDefined.payload.fields.startTime` **is** `TimeOfDaySchema`), so
reference-equality matches without any annotation. Verified live: the
`TimeOfDaySchema`/`AvailabilitySet`/`MultiPolygon` decoders all resolve against
the real registry, and every one of those schemas has `identifier: null`.

`events.ts` was left untouched. The identifier annotation remains a *fallback*
in `matchDecoder`, so the only latent gap is a hypothetical future event that
**inlines** a struct literal (e.g. `{hours,minutes,seconds}`) instead of
importing the shared schema — that instance would be neither reference-equal nor
identified, so it wouldn't match a decoder. No such event exists today; if one is
added, either import the shared schema (preferred) or annotate the inline literal.

---

## 5. Golds, intermediates, and the dependency graph

### Queries are raw SQL

Golds and intermediates are authored as raw `sql` tagged fragments, verbatim in
spirit to the experiments. The workarounds for the five DVM bugs are written
into the queries **by the author** — phase 1 has no linter. The builder's job is
**ordering, placement, and config defaults**, never query rewriting.

Encoding the bug corpus as builder *guarantees* rather than *lint warnings*:

- **Bug #4** (`CASE`-over-`FILTER` aggregate consumed by a downstream `GROUP BY`)
  is avoided **by construction** — `.intermediate` makes materializing the
  aggregate as its own ST idiomatic (exp 04's `st_hw_route_bandwidth`), so the
  consumer reads a plain column and the bug never arises.
- **Bugs #1, #2, #3, #5** remain author-authored workarounds in phase 1 (spell
  joins with `ON`; median via `ROW_NUMBER`; wrap join/union in a named CTE before
  `DISTINCT ON`; `GROUP BY col` not `SELECT DISTINCT col`). Phase 2's linter
  (§11) mechanizes their detection.

### Dependency inference and ordering

The builder parses each gold/intermediate query's `FROM` / `JOIN` / CTE-source
references, matches them against known ST names (silvers derived from `.uses`,
plus other intermediates/golds in this projection), and builds a DAG. From it:

- **Topological emission order**: silvers → intermediates → golds →
  gold-over-gold chains (e.g. exp 04's `st_hw_route_models` reads `st_hw_route_curve`,
  `st_hw_route_bandwidth`, `st_hw_route_capacity`, `st_hw_pattern_estimates`).
- **`schedule => 'calculated'`** auto-assigned to any ST with a downstream
  dependent (all silvers, all intermediates). A `'calculated'` ST inherits the
  tightest cadence of its dependents; a `'calculated'` ST with **no** dependents
  falls back to a 1 s default and emits a NOTICE — so only leaf/public golds
  carry an explicit interval, which `.gold` requires (§7) and `.intermediate`
  forbids.

### Refresh mode assignment

- **Silvers**: always `DIFFERENTIAL` (per-tag, append-only-friendly), not
  user-configurable — they are plumbing.
- **Intermediates**: default `AUTO` + `'calculated'`.
- **Golds**: author-controlled via the refresh union (§7); default `AUTO`.

### Cross-ST references

A gold may reference a silver whose tag **another projection** declared (exp 03
reuses exp 02's silvers). The builder records referenced-but-not-locally-declared
ST names as **external dependencies** (`externalDeps`) for the CLI to satisfy at
the consolidation step (§8). Within a single projection all references must
resolve or `.build()` errors.

---

## 6. IMMEDIATE mode and read-your-writes projections

The refresh mode determines *when and how* a gold is maintained. Most golds are
**scheduled** (`AUTO`/`DIFFERENTIAL`/`FULL` on an interval). Some need
**IMMEDIATE** — synchronous, in-transaction maintenance for read-your-writes.
Getting the boundary right matters because it trades latency against write-path
cost.

### IMMEDIATE is broad, not narrow

Contrary to first impressions, IMMEDIATE (in the pinned pg_trickle version)
supports **nearly every construct DIFFERENTIAL does**: INNER/LEFT/FULL joins,
`GROUP BY` with standard aggregates, `DISTINCT`, non-recursive CTEs,
`UNION ALL`/`INTERSECT`/`EXCEPT`, `EXISTS`/`IN` semi/anti-joins, subqueries in
`FROM`, window functions, `LATERAL` (incl. set-returning), scalar subqueries,
cascading IMMEDIATE STs, and even recursive CTEs (semi-naive / DRed, depth-
guarded). The docs list "Not yet supported: None." So read-your-writes is
broadly available; most experiment shapes would qualify.

### What IMMEDIATE actually costs or forbids

The API surfaces these honestly rather than letting them be discovered at deploy:

1. **Holistic aggregates pay a per-write rescan.** `PERCENTILE_*`, `MODE`,
   `STRING_AGG`, `ARRAY_AGG`/`jsonb_agg` have no incremental form; pg_trickle
   group-rescans the affected groups from source on every write. Exp 04's
   `jsonb_agg` curves are exactly this. **Guidance the builder encodes:**
   heavy-aggregation golds are *scheduled*, not IMMEDIATE.
2. **The DVM bugs still apply.** IMMEDIATE differentiates too — bug #2
   (`WITHIN GROUP`) breaks identically; the `ROW_NUMBER` median workaround is
   required regardless of mode.
3. **`schedule` is ignored** (set NULL). IMMEDIATE bypasses the scheduler;
   maintenance fires on source-table DML in the same transaction.
4. **Incompatible with `append_only`** and with `CUBE`/`ROLLUP` producing > 64
   branches.
5. **Synchronous tax on the write path.** Every `events` INSERT now also
   maintains the IMMEDIATE ST *in the same transaction*. This is a latency cost
   on event append — the one operation the system is write-heavy on. **IMMEDIATE
   golds must be few and cheap** (lifecycle status, latest-wins, lean join
   projections), never heavy aggregation.

### A separate hard constraint — no real foreign keys on stream tables

pg_trickle **forbids real SQL foreign keys to or from stream tables** — the
refresh engine performs bulk `MERGE` operations that do not respect FK ordering.
Therefore `@foreignKey` **smart-tag comments are the only way to express a
stream-table relationship to Postgraphile**. The smart-tag layer (§7) is not a
convenience; it is mandatory. (This also means the collision hazard from
`reference_postgraphile_redundant_foreignkey_aggregate_collision` — a
`@foreignKey` smart tag on a column that also has a real SQL `REFERENCES` — cannot
occur here: STs never have real FKs, so `@foreignKey` is always the sole relation
source. The builder must still not double-declare the same relation.)

---

## 7. The refresh-config union and smart tags

### Refresh config — a discriminated union (illegal states unrepresentable)

```typescript
type Interval = "1s" | "5s" | "30s" | "1m" | "5m" | /* pg_trickle schedule strings */ string

type GoldRefresh =
  | { mode: "IMMEDIATE" }                        // schedule ignored (NULL); append_only incompatible — both absent
  | { mode: "FULL"; schedule: Interval }         // append_only incompatible — absent
  | { mode: "AUTO" | "DIFFERENTIAL"; schedule: Interval; appendOnly?: boolean }
```

`.gold(name, sql, { refresh: GoldRefresh, smartTags? })`.

Every illegal pg_trickle combination is **unrepresentable at compile time**:

- `{ mode: "IMMEDIATE", schedule }` — cannot be written (no `schedule` field on
  the IMMEDIATE variant).
- `{ mode: "IMMEDIATE", appendOnly }` — cannot be written.
- `{ mode: "FULL", appendOnly }` — cannot be written (FULL has its own variant
  without `appendOnly`).
- `{ mode: "AUTO"|"DIFFERENTIAL" }` without `schedule` — type error (required).

Silvers and intermediates are not configured through this union: silvers are
always `DIFFERENTIAL` + `'calculated'`; intermediates are always `AUTO` +
`'calculated'`.

### Smart tags — final surface

- **Mutation `@omit` is implicit.** The builder auto-emits mutation-omit on
  **every** gold (stream tables are read models; Postgraphile must never expose
  create/update/delete on them). The author never writes it — it is a property
  of the whole ST-projector category, not a per-table decision.
- **`@foreignKey` is a TABLE-level smart comment.** PostGraphile v4 reads
  `tags.foreignKey` only from the class-level comment
  (`PgIntrospectionPlugin.js:159` — `klass.tags.foreignKey`); a `@foreignKey`
  inside `COMMENT ON COLUMN` parses as a tag but is dead data — no relation, no
  error. The builder therefore keeps `foreignKey` on `ColumnSmartTags` for DX
  but RENDERS all FK tags into the table comment (one `@foreignKey` line per
  declaring column), and emits `COMMENT ON COLUMN … IS NULL` for FK-only
  columns to clear stale column-level tags from earlier deploys.
- **`foreignKey` is the one meaningful co-located tag** — a **single**
  mechanism, no split between gold↔gold and gold→external targets. The author
  writes `foreignKey: { columns?, references: "schema.table (col)" }`; the `check`
  command (§8) classifies the target at lint time — *resolved locally* (points at
  another ST in the consolidated set) or *external* (e.g. `auth.user`, validated
  against a known-outside-tables list; the trailing column list is stripped
  before resolution). The rendered `@foreignKey` comment is identical either way.
- **Every keyed gold declares a virtual `@primaryKey`.** Postgraphile requires
  an FK target to be a PK/unique column — an explicit target column list alone
  is NOT enough; the target column must also be marked unique. Stream tables
  are keyless, so the builder renders a table-level `@primaryKey <col[, col]>`
  from `smartTags.table.primaryKey` (set on every gold with a natural key,
  matching the imperative table's PK). This both makes `@foreignKey` tags
  pointing at the gold resolve AND restores nodeId/by-id lookups.
- **Stream-table targets REQUIRE the explicit target column list.** Postgraphile
  resolves the short form (`references schema.table`) against the target's
  PRIMARY KEY — and stream tables have none (keyless, `__pgt_row_id` unique
  index only), so a short-form tag pointing at an ST is **silently ignored** (no
  relation appears, no error). Write `references: "network_model.projects (id)"`
  — `(id)` for event-id-keyed golds, or the actual key column
  (`stop_locations_geom (stop_location_id)`, `coverage_blocks (block_id)`,
  `route_models (route_id)`). Only real tables with PKs (`auth.user`,
  `auth.organization`) may use the short form.
- **Occasional `@name` and column-level `@omit`** are supported as co-located
  overrides.
- **Central wiring layer.** A separate declaration at the CLI collection point
  adds or overrides cross-projection foreign keys that belong to no single
  projector (e.g. `st_project_memberships.user_id → auth.user`). Co-located and
  central tags **merge** (co-located ∪ central) into one set.
- **All tags render via typed structures** — the shape is correct by
  construction, not a hand-written comment string — and are **linted statically
  by `check`**, never discovered at deploy.

```typescript
// Co-located (in the builder):
.gold("st_project_memberships", sql`...`, {
  refresh: { mode: "AUTO", schedule: "5s" },
  smartTags: {
    columns: {
      project_id: { foreignKey: { references: "network_model.st_projects" } },
      user_id:    { foreignKey: { references: "auth.user" } },
    },
  },
})

// Central wiring (CLI collection point), for cross-projection tags:
wiring.foreignKey("project_memberships.st_project_memberships.user_id", {
  references: "auth.user",
  columns: ["user_id"],
})
```

Rendered:

```sql
COMMENT ON TABLE  <schema>.st_project_memberships IS E'@omit create,update,delete';
COMMENT ON COLUMN <schema>.st_project_memberships.user_id
  IS E'@foreignKey (user_id) references auth.user';
```

Comments survive all refresh modes (DIFFERENTIAL MERGE, FULL truncate+reload,
reinit, in-place ALTER QUERY) — only `drop_stream_table` loses them, and the CLI
uses `create_or_replace` (never drops).

---

## 8. The declaration object and the deploy CLI

### `ProjectionDeclaration`

`.build()` returns a plain in-memory TypeScript object (not serialized):

```typescript
interface ProjectionDeclaration {
  id: string
  name: string
  publicSchema: string                       // withSchema — gold tables
  internalSchema: string                     // withInternalSchema — intermediates
  usedTags: ReadonlySet<string>              // → implicit silvers
  silverOverrides: Map<string, ColumnSpec[]> // per-tag column overrides
  decoders: ReadonlyArray<Decoder>           // Schema-identity casts in effect
  intermediates: ReadonlyArray<STDef>        // { name, sql, deps, refresh: calculated/AUTO }
  golds: ReadonlyArray<STDef>                // { name, sql, deps, refresh, smartTags }
  functions: ReadonlyArray<CompanionFn>      // plpgsql/SQL, identity for dedup
  referenceTables: ReadonlyArray<RefTableDef>
  externalDeps: ReadonlySet<string>          // ST names referenced but not locally declared
}
```

### The CLI is the executor and consolidator

The CLI imports a **set** of declarations (all projections) and:

1. **Resolves decoders** against live Schemas and derives every implicit silver's
   columns (flatten / decode / error, per §3–4).
2. **Consolidates silvers** — the same tag declared by N projections yields one
   silver ST; `create_or_replace_stream_table` makes re-emission a no-op.
   Conflicting overrides for the same tag are a **hard error** (two projections
   cannot disagree on a silver's shape).
3. **Deduplicates companion functions and reference tables** by identity.
4. **Builds the global DAG** across all projections, resolves each projection's
   `externalDeps` against the union of declared STs (unsatisfied → error),
   **topologically sorts**, and emits `create_or_replace_stream_table` (plus
   functions, plus seed reference tables) in dependency order.
5. **Ensures the `events` schema exists** — bootstraps the event store's init
   DDL if absent. The CLI owns pre-deploy materialization; the event store's
   runtime-on-connect DDL becomes a fallback, not the primary path for STs.
6. **Emits merged smart tags** as `COMMENT ON` (co-located ∪ central).

### CLI commands

| Command | Behavior |
|---|---|
| `deploy` | Consolidate + materialize (steps 1–6). Idempotent — safe every deploy. |
| `check` | **DB-free static lint**: smart-tag targets resolve (or are known-external), DAG is acyclic, no conflicting silver overrides, no unsatisfied `externalDeps`, refresh configs legal. Fails fast, pre-deploy. |
| `plan` | Dry-run diff of what `deploy` would create/replace/no-op. |

### The convenience `execute` Effect

`.build()` also yields an `execute` Effect that materializes a **single**
projection given `SqlClient.SqlClient` — for tests and local dev without the CLI.
It compiles from the **same** consolidation path as the CLI (one code path, two
entry points, so the two cannot drift); it simply skips cross-projection
consolidation and assumes external deps are already present. This deliberately
diverges from `RelationalProjector` (whose `execute` requires
`EventStoreReader | SqlClient` and runs on startup) — here the declaration is the
source of truth and `execute` is a thin single-projection consumer of it.

---

## 9. Worked example — porting a gold from the corpus

Exp 03's `st_hw_transit_patterns` (latest-event-wins per attribute) as the API
would express it:

```typescript
STProjector.for(reg)
  .withId("headway_analytics")
  .withName("Headway Analytics")
  .withSchema("headway")
  .withInternalSchema("headway_int")
  .withDecoders([TimeDecoder, DaysDecoder])   // types start_time/end_time/days_of_week

  .uses([
    "TransitPatternDefined",      // days_of_week → integer[] (DaysDecoder),
                                  // start_time/end_time → time (TimeDecoder)
    "TransitPatternRenamed",
    "TransitPatternScheduleRevised",
    "TransitPatternArchived",
    "TransitPatternUnarchived",
  ])

  .gold("st_hw_transit_patterns", sql`
    WITH latest_rename AS (
      SELECT DISTINCT ON (pattern_definition) pattern_definition, new_name, occurred_at
      FROM st_transit_pattern_renamed ORDER BY pattern_definition, occurred_at DESC
    ),
    latest_revision AS (
      SELECT DISTINCT ON (pattern_definition)
        pattern_definition, start_time, end_time, occurred_at
      FROM st_transit_pattern_schedule_revised ORDER BY pattern_definition, occurred_at DESC
    ),
    latest_archive AS (
      SELECT DISTINCT ON (pattern_definition) pattern_definition, occurred_at
      FROM st_transit_pattern_archived ORDER BY pattern_definition, occurred_at DESC
    ),
    latest_unarchive AS (
      SELECT DISTINCT ON (pattern_definition) pattern_definition, occurred_at
      FROM st_transit_pattern_unarchived ORDER BY pattern_definition, occurred_at DESC
    )
    SELECT
      d.id,
      d.network_model_creation              AS network_model_id,
      COALESCE(rn.new_name, d.name)         AS name,
      d.days_of_week,                       -- already integer[] via decoder
      COALESCE(rv.start_time, d.start_time) AS start_time,
      COALESCE(rv.end_time, d.end_time)     AS end_time,
      CASE WHEN ar.occurred_at IS NOT NULL
            AND (ua.occurred_at IS NULL OR ar.occurred_at > ua.occurred_at)
        THEN ar.occurred_at END             AS archived_at,
      GREATEST(d.occurred_at, rn.occurred_at, rv.occurred_at,
               ar.occurred_at, ua.occurred_at) AS updated_at
    FROM st_transit_pattern_defined d
    LEFT JOIN latest_rename    rn ON rn.pattern_definition = d.id
    LEFT JOIN latest_revision  rv ON rv.pattern_definition = d.id
    LEFT JOIN latest_archive   ar ON ar.pattern_definition = d.id
    LEFT JOIN latest_unarchive ua ON ua.pattern_definition = d.id
  `, {
    refresh: { mode: "AUTO", schedule: "5s" },
    smartTags: {
      columns: {
        network_model_id: { foreignKey: { references: "network_model.st_network_models" } },
      },
    },
  })
  .build()
```

What the builder does with this: derives five silvers from `.uses` (with the two
decoders applied to `TransitPatternDefined`), infers that the gold depends on all
five (found in `FROM`/`JOIN`), assigns the silvers `'calculated'`+`DIFFERENTIAL`,
keeps the gold `AUTO`+`'5s'`, and records the `network_model` external dep for
the CLI. Every `DISTINCT ON` is over a plain silver (bug #3 safe); every join is
`ON` (bug #1 safe).

---

## 10. Versioning posture (deferred — leave room, build nothing)

The registry attaches **no version to event identity** — a tag *is* the identity.
Payload/backlink evolution is expressed by `.revisePayload({ payload, upcast })`
and `.addBacklink({ migrate })`, with the intent that the log is never mutated
and all code sees the latest version via a **lazy on-read upcast**.

**The tension pg_trickle introduces.** A silver casts/cleans events. To preserve
the same semantics as the lazy on-read upcast, the silver would have to apply the
upcast too — but the upcast is defined in TypeScript/Effect (possibly an Effect
that reads other events), and a silver is SQL. You cannot run a store-querying
Effect inside a defining query, and eagerly materializing the upcast into the
silver violates the laziness that motivated the design.

**Phase-1 posture:** target the **current reality** — zero versioned events, and
the store's lazy read-upcast runtime pipeline is **unbuilt** (EventRegistry
`revisePayload` is explicitly "deferred — Batch 9"). pg_trickle *cannot* be
consistent with a mechanism that does not exist yet, which is itself an argument
for deferring. We build **no** upcast machinery, no schema-hash rebuild, no
in-place event mutation. We only ensure the silver layer has *a place for
versioning to live later*:

- **Silver naming carries an optional version discriminator.** `st_<tag>` today;
  `st_<tag>_v2` is the reserved shape, so a future revision creates a *new* silver
  rather than mutating one.
- **Gold DDL can union two silvers.** When a version bump eventually lands, the
  downstream gold reads `st_<tag>` ∪ `st_<tag>_v2` — old data immutable, nothing
  eagerly backfilled, SQL-expressible for pure upcasts. (The brief's "least-bad"
  option 3.)

**Open section for later:** once the store's read-upcast pipeline exists,
revisit whether silvers apply pure/default-value upcasts directly in SQL, or the
per-version-silver + union-DDL route is adopted wholesale. Effect-based upcasts
that query other events likely remain outside SQL and force the union route.

---

## 11. Phasing

### Phase 1 (this design)

- Builder: `.uses` / `.intermediate` / `.gold`, auto-cast with struct-flatten,
  Schema-identity **decoder registry**, refresh **discriminated union**, implicit
  mutation-`@omit` + `foreignKey` smart tags.
- `ProjectionDeclaration` (plain TS object) + convenience `execute` Effect.
- Deploy **CLI**: `deploy` / `check` (DB-free) / `plan`; cross-projection silver +
  function + reference-table consolidation; `events`-schema bootstrap.
- ~~**Prep task:** add stable identity annotations to the shared composite domain
  schemas the golds decode.~~ **SUPERSEDED** — decoders match by AST reference
  identity; `events.ts` needs no changes (see §4).
- **Validation:** port `NetworkModelProjector` (the richest schema) and prove
  parity the experiment way — row counts + column distributions + per-row diff
  against the running imperative projector (projections DB, port 5433) versus the
  stream-table output (event-store DB, port 5432, has pg_trickle).

### Phase 2 (deferred)

- **Query-AST linter** (`pgsql-deparser` as a build-time + runtime validator)
  that mechanically detects the five DVM bug shapes from the AST — the encoding
  of the bug corpus, once the packages are added.
- **`.rawSql` block linter** (same deparser pass). Raw post-DDL is an escape
  hatch (§ builder), so lint it for two properties the AST makes mechanical:
  1. **Idempotency** — every statement must be safe to re-run: functions use
     `CREATE OR REPLACE FUNCTION`; types are guarded (`DO … EXCEPTION WHEN
     duplicate_object`); tables/views/indexes use `IF NOT EXISTS` /
     `CREATE OR REPLACE VIEW`. Bare re-runnable `CREATE`s are flagged.
  2. **No interference with stream tables** — a raw block must not `DROP`/
     `ALTER`/`TRUNCATE` or run DML against any declared stream table, and must
     not call `pgtrickle.*` lifecycle functions. Reading a gold (`SELECT`/`FROM`)
     is allowed; writing to or redefining one is not. Checkable because the
     compiler knows every stream-table name in the consolidated set.
  Until this lands, both are documented author responsibilities.
- **Hybrid typed query-builder** (`@constructive-io/query-builder`) for the
  common join/select/CTE shapes, with the raw-`sql` escape hatch for the exotic
  ones (PostGIS, plpgsql, temporal joins). Gated on proving the builder expresses
  the common shapes; the exotic experiment shapes stay raw.
- **Versioned-silver machinery** — once the store's lazy read-upcast pipeline
  lands (§10).
- **Registry→silver auto-compiler as a standalone artifact** — the auto-cast in
  §3–4 already *is* this pulled into phase 1 for the common case; a standalone
  compiler (emitting silver DDL files for inspection/audit) is a later
  convenience, not a blocker.

---

## Appendix A — the DVM bug corpus (phase-1 disposition)

All against pg_trickle 0.79.0 / PostgreSQL 18.6 / trigger CDC. Raw Postgres
accepts all; only the DVM rewriter breaks. Full repros in
`experiments/pg_trickle/upstream-bug-left-join-using-distinct-on.md` (uncommitted).

| # | Shape | Rule | Phase-1 disposition |
|---|---|---|---|
| 1 | `LEFT JOIN ... USING` with a `DISTINCT ON` CTE as left input → `syntax error at end of input` | Spell joins with `ON`, never `USING` | Author convention |
| 2 | `PERCENTILE_CONT(...) WITHIN GROUP` → rewriter drops `WITHIN GROUP` | Median/percentile via `ROW_NUMBER`/`COUNT` window CTE | Author convention (applies under IMMEDIATE too) |
| 3 | `DISTINCT ON` over a UNION-ALL subquery or inline JOIN → column resolution lost / `__pgt_do` leak | Wrap the join/union in a **named CTE**; `DISTINCT ON` over the CTE | Author convention |
| 4 | Multi-branch `CASE` aggregate containing `FILTER` aggregates, consumed by a downstream `GROUP BY` → `syntax error at "GROUP"` | Materialize the aggregate as its **own stream table** | **Builder guarantee** — `.intermediate` makes the split idiomatic |
| 5 | `SELECT DISTINCT` as a direct join source in DIFFERENTIAL → rejected | `GROUP BY col`, not `SELECT DISTINCT col` | Author convention |
| 6 | Aggregate `FILTER (WHERE …)` **silently dropped** → wrong (unfiltered) values, no error | `SUM(CASE WHEN … THEN 1 ELSE 0 END)` / `COUNT(DISTINCT CASE WHEN … THEN col END)` | Author convention — **silent, the most dangerous shape** |
| 7 | Cast on a CTE-sourced column under a window function → `column sub.col_N does not exist` | Cast **at origin** (in the CTE that first projects it); wrap the final SELECT in a named CTE if it must be the cast site | Author convention |
| 8 | `DISTINCT ON` as the **outermost** SELECT → drops columns / leaks `__pgt_do` | Never let `DISTINCT ON` be outermost — wrap the join/union in a CTE, `DISTINCT ON` over it inside another CTE, plain outer `SELECT` | Author convention (stronger form of #3) |
| 9 | `SELECT alias.*` over a stream table → `column "__pgt_row_id" specified more than once` | Enumerate columns explicitly; never `SELECT *` over an ST | Author convention |
| 10 | `AUTO` silently stored as `FULL` (UNION ALL / window / jsonb-agg) → `pgt_stream_tables_refresh_mode_check` violation on a later `AUTO` replace | Declare `{ mode: "FULL", schedule }` explicitly on auto-downgrading golds | **Builder guidance** — the refresh union makes FULL a first-class declared mode |
| 11 | Decoder reshaping an already-deployed silver → `replace` cannot change columns | `drop_stream_table(…, cascade => true)` then redeploy (shared-silver column migration only) | Operational |

Phase 2's linter mechanizes detection of #1, #2, #3, #5, #6, #7, #8, #9 from the
AST; #4 is already prevented structurally by the `.intermediate` split, and #10 is
already surfaced by the refresh-config union (declaring FULL explicitly). #6 is the
priority target — it is the only **silent** failure (wrong numbers, no error), so
the linter must flag every aggregate `FILTER` regardless of mode.

**Empirically discovered during the phase-1 port** (NetworkModel → OnboardOD): bugs
#6–#11 were found by porting the imperative projectors one at a time and parity-
checking golds against the imperative tables. #6 (FILTER dropped) was caught only
because `pct_departed_full` came out 100 %/0 %; it would otherwise have shipped
silently. This is the case *for* the porting discipline: transliterating the
projection and diffing outputs surfaces silent rewriter bugs that a greenfield
projection would never reveal.

## Appendix B — other empirical pg_trickle facts baked in

- `create_or_replace_stream_table` — declarative, idempotent, query compared
  post-rewrite (whitespace/case ignored), no-op on unchanged, in-place ALTER
  QUERY, never drops (preserves `pgt_id`). The CLI's primitive.
- `schedule => 'calculated'` on silvers/intermediates (downstream consumers set
  cadence); explicit interval only on consumer-facing golds. A `'calculated'` ST
  with no dependents falls back to 1 s + NOTICE.
- `refresh_mode => 'DIFFERENTIAL'` on silvers; golds per the refresh union.
  `AUTO` downgrades to FULL for window/`LAG`/window-in-`CASE` shapes (correctly).
- `append_only => true` is now unblocked on silvers (events table is append-only
  after the sync-flag sidecar migration, commit 98e4e337). Candidate to emit on
  silvers; incompatible with FULL/IMMEDIATE/keyless.
- Custom IMMUTABLE SQL/plpgsql functions inside defining queries differentiate
  fine (exp 03 decode fn; exp 04 Lanczos/Lentz/bisection). Registered via
  `.function`.
- Static reference tables (`hw_time_grid`, `hw_numbers`) — defining queries
  cannot call `generate_series`. Registered via `.referenceTable`.
- Clamp numeric hazards (exp 04: `GREATEST(-0.5*power(...), -700)` vs float8
  underflow in Gaussian exponents) — author responsibility.
- No real SQL foreign keys to/from stream tables (bulk MERGE ignores FK order) →
  `@foreignKey` smart tags are mandatory, not optional.
