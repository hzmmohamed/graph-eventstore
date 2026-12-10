> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-09-registry-evolution-migrate-deprecate.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Registry evolution: `addBacklink` migrations and `deprecate`

**Status:** done — status: implemented
**Builds on:** `2026-07-12-backlink-evolution-api-design.md` (§5 `addBacklink`, §6 read pipeline),
`2026-07-05-schema-graph-design-revision/2026-06-29-structural-backlink-versioning.md` (§4.2 — Strategy B, read-time),
`2026-08-02-content-addressed-merkle-dag-design.md` (ids hash the stored record; verify-on-replicate).
**Out of scope:** `renameBacklink`, `deprecateBacklink`, `reviseStructure`.

## 1. API

### `addBacklink`

```ts
registry.addBacklink(tag, {
  key: "network",
  target: "NetworkCreated",
  required: true, // default false
  migrate: (event: ClosureNodeSingle<RegisteredEvents, Tag>) =>
    Effect<EventIdBrand<Target>, unknown, never>,          // required: true
    // Effect<Option<EventIdBrand<Target>>, unknown, never> // required: false
})
```

```ts
// The trip's network is its route's network.
.addBacklink("TripObserved", {
  key: "network",
  target: "NetworkCreated",
  required: true,
  migrate: (event) =>
    event.backlinks.route.pipe(
      Effect.map((route) => route.immediateBacklinkIds.network)
    ),
})
```

The registry type changes exactly as before: `required: true` makes the key a
required backlink (`GhostNode`, a bare id in `immediateBacklinkIds`, and a key
writers must supply in `DraftEventChain`); `required: false` makes it an
`OptionalBacklink` (`Effect<Option<GhostNode>>`, `Option` id, omittable).
`GetFlattenedTransitive` includes a required added key, as it would any
required backlink.

At runtime the definition now STORES the migration:
`registry.events[tag].backlinkMigrations: ReadonlyArray<BacklinkMigrationSpec>`
(`{ key, target, required, migrate }`, in registration order). Previously the
callback was accepted and dropped.

`ClosureNodeSingle<Events, Tag>` (exported, with `ClosureNode` and
`ClosureBacklinks`) is what `migrate` sees:

| field | |
|---|---|
| `id`, `tag`, `occurredAt` | the event |
| `payload` | decoded with the registry's read schema (payload revisions applied), in every store — including SQLite, whose nodes otherwise carry the raw payload |
| `ancestorClosure` | ids of the causal past |
| `immediateBacklinkIds` | the event's backlink ids (`Option` for optional keys) |
| `backlinks.k` | `Effect<ClosureNode<target>, BacklinkMigrationError>` (optional keys: `Effect<Option<…>>`; union backlinks: a discriminated union on `tag`) |

Following `backlinks` reaches ancestors, which are themselves `ClosureNode`s,
and nothing else.

Existing call sites of the old shape keep compiling:
`migrate: () => Effect.succeed(Option.none())` is a valid optional migration.
(No `addBacklink` calls exist in `@routelab/events` today.)

### `deprecate`

```ts
registry.deprecate("RouteCoverageTargetSet_v1", {
  reason: "superseded by coverage assertions and the solver",
  supersededBy: ["RouteCoverageAsserted_v1"], // optional, checked against registered tags
})
```

- **Types:** the entry gains `deprecation: DeprecationInfo<SupersededBy>`.
  `EmittableTag<Reg>` is every tag without one. `DraftEventChain.add` /
  `addWithRef` and a command's `.emits([...])` are constrained to it, so naming
  a deprecated tag is a compile error. Filters, subscriptions,
  `LiveEventNode`, `registry.events[tag].payload` are unchanged: deprecated
  events stay readable and projectors keep subscribing to them.
- **Runtime:** every store's `append` (memory, KV, SQLite, Postgres) runs
  `ensureEmittable` first and fails with `DeprecatedEventEmitted { tag, reason,
  supersededBy }` (now part of `GraphStoreError`; `CommandBuilder` turns it
  into a defect like the other handler bugs). `insertReplicatedEvent` still
  accepts deprecated tags: an offline device on an older build may hold some.
- **Metadata:** `registry.events[tag].deprecation` (`reason`, `supersededBy`),
  and `deprecationOf(registry, tag): Option<DeprecationInfo>`, for the
  domain-docs app.
- Like the other evolution methods it returns a new registry type and is
  unavailable after `.seal()`.

## 2. The closure-only rule, and why

`migrate` may follow only the event's own backlinks — its causal past. Its
environment is `never`: there is no `EventStoreReader` (or any service) to
query sideways, and it never writes. The old design note ("find or idempotently
create an event") is dropped.

Why: event ids are content addresses, and an event's stored bytes can never be
rewritten (Strategy B, read-time). So the added backlink is a *derived view*,
recomputed by every replica that reads the event — the Postgres hub and each
phone's KV/SQLite store. For replicas to agree, the derivation must be a
function of something every replica holding the event also holds. The causal
closure is exactly that: no store accepts an event whose parents it lacks, so
holding an event implies holding its closure. A sideways query (e.g. "the
latest assignment for this route") would depend on what else a replica happens
to hold, and the server and a phone would present different backlinks for the
same event id — breaking convergence silently. A migrate that writes would
mint events whose ids depend on when and where a read happened.

Enforcement:

1. **Types.** `R = never` rejects `yield* EventStoreReader` (and every other
   service) inside `migrate`; `ClosureNode` has no store handle, ghost, or
   descendant accessor.
2. **Runtime.** The returned id must be in the event's `ancestorClosure` and be
   an event of `target`; otherwise the read fails (`BacklinkMigrationError`,
   surfaced as the `cause` of a `PersistedStorageError`). This catches what
   types cannot — e.g. a constant id captured from outside the callback.

A useful consequence: **a migrated backlink always points into the ancestor
closure**, which every store already materialises (`flat_ids` /
`ancestorClosure`). Lineage filters (`tracesTo`) are containment checks on that
closure, so `tracesTo` "through" a migrated key already matches old events —
no store needed a lineage change.

Several migrations on one tag run in registration order; each sees the keys
derived by the earlier ones (and not the later ones), matching its type.

## 3. Read pipeline, per store

All four stores share `BacklinkMigration.ts` (`makeBacklinkMigrator`). Each
store builds its nodes as before from the stored record, then passes every node
it hands out through `migrator.apply`: getById, queryStream (and so
captureContext), subscribe (backlog and live), getPendingLocalEvents.
`apply` is the identity unless the tag has migrations and the stored record
lacks one of their keys — new events pay one registry lookup.

For a node that needs it, the migrator derives the missing keys (running
`migrate` against a closure view whose ancestors it fetches raw and migrates
recursively), validates them, and returns the node with the keys present in
`immediateBacklinkIds` (typed per required/optional) and as ghosts in
`backlinks`. **Stored backlinks always win**: a key present in the stored
record is never migrated.

`LiveEventNodeSingle` gains **`encodedBacklinks`**: the backlinks exactly as
stored. As with `encodedPayload`, anything that transmits an event or
recomputes its id must use it. `SyncServer.fetchEvent` / `fetchByFilter` now do
(they used `immediateBacklinkIds`, which would have sent migrated keys — and,
already before this change, `Option` objects for optional backlinks — failing
the receiver's content-address check).

| Store | Where derived results live |
|---|---|
| Memory | per-store `Ref<HashMap<eventId, migrated keys>>`, lazily on read |
| KV (mobile, MMKV) | same, per runtime; nothing is written to the KV |
| SQLite | same; the raw-node `Cache` is unchanged, migration applies after it |
| Postgres | in-memory cache **plus** the `<table>_backlink_migrations` side table (§4) |

Migration failure is a read failure (`PersistedStorageError` with the
`BacklinkMigrationError` cause) — a registry bug, not data to hide.

## 4. Postgres: side table, view, backfill

```sql
CREATE TABLE <table>_backlink_migrations (
  event_id  TEXT NOT NULL,
  key       TEXT NOT NULL,
  tag       TEXT NOT NULL,
  target_id TEXT,            -- NULL: optional backlink that migrated to absent
  PRIMARY KEY (event_id, key)
);
```

- `public.events` is never UPDATEd or ALTERed (pg_trickle sources it,
  append-only, and blocks source DDL). The side table and view are created by
  owner services (`migrate !== false`) **outside the hashed DDL**, like the
  sequence index, so they never trip the pg_trickle silver reconcile.
- No foreign key: an FK would add RI triggers to the events table. Orphan rows
  after a dev truncation are harmless — ids are content addresses, so a
  re-inserted event is the same event and derives the same row.
- **Filled by:**
  1. the read path (`load` before deriving, `save` after; `INSERT … ON CONFLICT
     DO NOTHING`);
  2. hooks after `append` and `insertReplicatedEvent` commit, for written
     events lacking an added key (an older build's events arriving by sync, a
     writer omitting an optional added key) — after commit, so a migrate
     failure can never roll back a write; failures only log;
  3. a startup backfill on owner services (`backfillBacklinkMigrations`,
     default true): per migrated tag, batches of 500 events lacking any added
     key (`NOT jsonb_exists(backlinks, key)`), resumable through a watermark in
     `<table>_schema_meta` keyed `backlink_migrations:<tag>:<keys>` — a new
     migration on a tag restarts that tag's pass. Forked; failures log and
     resume next boot.
- A failed side-table read (e.g. a reader role without access) degrades to
  deriving in memory, which is deterministic.

### `flat_ids` / `backlink_paths`

- `flat_ids` needs nothing: migrated targets are already in it (§2).
- `backlink_paths` (used only to check `commutes` rules at append) is NOT
  extended. A rule whose path crosses a migrated key of an *old* ancestor
  resolves to "missing", which the existing check treats as "rule does not
  apply". See limitations.

### SQL consumers (pg_trickle projections)

`<table>_effective_backlinks` (created once if missing, never replaced):

```sql
SELECT e.id, e.tag, e.sequence_number, e.occurred_at,
       COALESCE(m.migrated, '{}'::jsonb) || e.backlinks AS backlinks,  -- stored keys win
       e.backlinks AS stored_backlinks
FROM <table> e
LEFT JOIN (SELECT event_id, jsonb_object_agg(key, target_id) AS migrated
           FROM <table>_backlink_migrations WHERE target_id IS NOT NULL
           GROUP BY event_id) m ON m.event_id = e.id
```

Recommendation:
- **Ad hoc SQL / reports:** read `<table>_effective_backlinks`.
- **pg_trickle stream tables:** keep sourcing `public.events`, and for an added
  key LEFT JOIN the side table on the key you need rather than using the
  aggregate view (IVM-friendlier, no `jsonb_object_agg`):
  ```sql
  SELECT e.id,
         COALESCE(e.backlinks->>'network', m.target_id) AS network_id
  FROM public.events e
  LEFT JOIN public.events_backlink_migrations m
    ON m.event_id = e.id AND m.key = 'network'
  WHERE e.tag = 'TripObserved'
  ```
  The side table is insert-only, so change capture on it is cheap. Grant
  SELECT on it (and the view) to the projection role.
- Rows appear when the hook, a read or the backfill derives them; a stream
  table refreshed before then sees the key as missing and catches up on the
  next refresh.

## 5. Limitations and semantics to know

- **Optional added keys are derived for every event lacking them**, not only
  for events stored before the migration: the stored record cannot say "the
  writer chose none". A migration must therefore return `none` whenever the
  closure does not determine the backlink; when it does, a writer that omitted
  the key gets the derived value.
- **Commutativity** rules through a migrated key are not enforced for
  descendants of old events (see `backlink_paths` above).
- **Escapes from the closure via captured values** compile (a closure over an
  outer constant or a pre-provided Effect); the runtime check rejects any
  result outside the causal past, but a result *inside* it chosen by outside
  knowledge is not detectable. Keep `migrate` a pure function of its argument.
- In-memory caches (memory/KV/SQLite and Postgres' front cache) are unbounded
  per process; they hold one small map per migrated event read. Fine for the
  current volumes; bound it with `Cache` if migrated-event counts grow large.
- The Postgres read path does one side-table lookup per old event not yet in
  the in-memory cache; projector replays over many old events pay it once per
  event per process. Joining the side table into the read queries is the next
  optimisation if it shows up.
- `commutes` on `addBacklink` (design §5) is not implemented.
- Not implemented here: `renameBacklink`, `deprecateBacklink`,
  `reviseStructure`.

## 6. Tests

`packages/graph-eventstore/src/test/registry-evolution.test.ts` (memory, KV,
SQLite) and `PostgresRegistryEvolution.test.ts` (needs the integration DB, like
the other Postgres tests): migrated backlinks on old events per store, identical
results across stores, queries/subscriptions, `tracesTo` through a migrated key,
stored keys win, sync serves stored bytes (id re-verifies), out-of-closure and
wrong-tag results rejected, required/optional typing, closure-only typing
(`@ts-expect-error`), deprecation (types, runtime rejection, still readable),
Postgres side table, view, replicate hook and startup backfill with watermark.
