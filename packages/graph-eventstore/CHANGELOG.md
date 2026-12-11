# Changelog

All notable changes to this package will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project intends to adhere to [Semantic Versioning](https://semver.org/)
once it reaches 1.0.0. Before 1.0.0, minor versions may contain breaking changes.

## [0.1.0] — Unreleased

Initial open-source preparation of the package RouteLab (Transport for Cairo)
has used in production since 2026. Not yet published to npm — see README
"Status" section.

### Added

- `EventRegistry`: typed event definitions, backlinks (single, union, optional),
  revisions (`revisePayload`, `addBacklink`, `deprecate`), and commutativity rules.
- `CommandRegistry` / `CommandBuilder` / `DomainPrecondition`: declarative commands
  with payload-based invariants ("Command Context Consistency").
- `DraftEventChain`: a composable, type-safe builder for appending sequences of
  related events in one call, with named refs, input slots, `compose`,
  `provide`, and `concat`.
- Three store backends behind one `GraphEventStoreClient` interface: in-memory
  (`./memory`), SQLite (`./sqlite`) and Postgres (`./postgres`).
- `LineageEventFilter` / `FilterMatch`: query events by DAG lineage
  (`tracesTo`), with JSON-Logic predicates compiled to SQL where supported.
- `DisplayAlias`: short, deterministic, content-derived display handles for
  event ids (`./display-alias`).
- A declarative projector builder (`./projector`, `./projector/testing`) with
  automatic checkpointing, used internally to build read-optimized
  projections from the event stream.
- Replication primitives (`ReplicationStream`, `Replicator`, `StreamState`,
  sync protocol/server/client, `PushScheduler`) supporting offline-first,
  opportunistic sync between a local event store and a server.
- `Registry.fingerprint(registry)`: an order-independent hash of a registry's
  tags, their current payload revision, backlinks and deprecation, for the
  deployment manifest and the sync handshake (T11). Each definition records
  its payload revision index (`revision`: 0, one more per `revisePayload`).

### Removed

- The key-value store (`./kv`: `KVStoreLayer`, `ListenableKeyValueStore`,
  `makeMemoryListenableKV`, the KV store metrics) is removed until 0.2, which
  rebuilds it on the 0.1 store contract (KV00). `makeKVStreamStateStore` stays;
  it now takes a `StreamStateKV`, the four methods it used of `ListenableKV`.
- `HistoryGrade` and `GroupMetadata.grade` are removed (T11): nothing read them.
  A registry whose `defineGroups` call sets `grade` (RouteLab does) must drop
  it. Also removed, unused: the types `GetFlattenedTransitive`,
  `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`, `CausalNode`,
  `RegistryEventUnion`, `BacklinkTargetTags`, and `EventRegistry.schemaGraph`
  (with the constructor's third argument).

- No longer exported (T10), builder internals: `NodeRef`, `InputSlot`,
  `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`,
  `BuilderContext`, and the free functions behind the `DraftEventChain`
  statics, `concatChains`, `concatAllChains`, `concatAllScopedChains` and
  `namedIdsOfChains` (use `DraftEventChain.concat` and
  `DraftEventChain.namedIdsPerChain`).

### Changed

- Filters combine only through explicit combinators (T22, contract rule 3).
  `queryStream`, `queryEncodedStream`, `queryCount` and `subscribe` take one
  filter expression (`FilterExpr`: a leaf, `Filter.or(...)` or
  `Filter.and(...)`) instead of a list, and each `captureContext` entry, command
  `.query`/precondition filter and `FineGrainedContext` entry may be one.
  Migrate a list by naming its meaning: `store.queryStream([a, b])` becomes
  `store.queryStream(Filter.or(a, b))`, and `queryStream([a])` becomes
  `queryStream(a)`. Each leaf is evaluated on its own: lineage is no longer
  pooled across the filters of a read (B38, fixed on memory; SQLite and
  Postgres keep their list reading for a union of leaves until T23).
  `Filter.tag(registry, ["A", "B"], options)` is one leaf per tag with the same
  narrowing. There is no `not` (DR-01).
- Role paths in lineage (DR-06): a `tracesTo` entry may be
  `{ ids, via: "courier" }` (reached through that backlink path, dot-separated
  for several steps) or `{ ids, anyRole: true }`. `makeLineageEventFilter`
  throws on a bare id list whose tag is reachable from the leaf's tag by more
  than one backlink path, and on a `via` that does not lead to the key's tag.
  The memory store matches role paths on its stored backlink paths; SQLite and
  Postgres match them as `anyRole` (a superset) until T23. Replication seeds
  send role-path lineage path-free.
- `filterMatcher(expr)` takes an expression and is the reference semantics. A
  payload predicate that throws is a failure (`PredicateEvaluationError`, new;
  the memory store fails the read with `PersistedStorageError`), never "no
  match". `matchesPayload` throws it too.
- Types: `TagsFromFilters` and `ExtractFilterTag` are replaced by
  `TagsOfFilter<F>`; new `FilterExpr`, `FilterOr`, `FilterAnd`, `LineageIds`,
  `RegistryOfFilter`. `GetLineageUnion` (unused) is removed. `pinnedFilters`
  takes a record of expressions.
- `EventRegistry.add` throws on a tag already registered; `addBacklink` throws
  when the target is the tag itself, a tag registered after it, or no
  registered tag (T11).
- `seal()` returns a frozen object with only `events`; its `events` and
  definitions are frozen (T11, T17).
- **Breaking:** `registry.eventId(tag)` and `registry.liveEventNode(tag)` are
  removed, with no deprecated delegate: use the free functions
  `eventIdSchema(registry, tag)` and `liveEventNodeSchema(registry, tag)`
  (T17). The registry no longer imports the store. In both, a missing id is
  "not found" and the wrong tag names the event's tag (no longer re-wrapped
  as "Failed to fetch event"); a storage failure is a defect of the decode
  carrying the store's error, where `eventId` used to log it and report the
  id as not existing. The spans are `StoreSchemas.eventId` and
  `StoreSchemas.liveEventNode`.
- **Breaking:** a tag's `group` is renamed `domain`, an optional label on
  `.add` (`domain: "HR"`) that nothing reads at run time (T11, DR-C).
  `defineGroups`, `GroupMetadata`, the registry's `groups` and its first type
  parameter are removed: `EventRegistry<Groups, Events>` is now
  `EventRegistry<Events>`, and `new EventRegistry().defineGroups({...}).add(t,
  { group: "X", ... })` becomes `new EventRegistry().add(t, { domain: "X", ... })`.
  No alias is kept.
- No longer exported from the package entry (still used inside the registry):
  `WritePayloadSchema`, `PathTerminal`, `AnyPathTerminal`, `RuleFn`,
  `CommutesOption`, `DeprecationInfo`, `deprecationOf`, `createPathBuilder`,
  `extractPathSteps`, `tagsReaching` (T11).
- The store-checked id schema's span is named `StoreSchemas.eventId` (was
  `CommandRegistry.validateEventId`); it and `StoreSchemas.liveEventNode` drop
  the `domain.entity` attribute (`event.tag` carries the tag).
- The SQLite and Postgres stores record a layout (layout version, id format
  version, applied steps) in `<table>_schema_meta` and change their tables only
  through numbered migration steps, each run once in its own transaction under
  the setup lock (MG01). Layout 1 is the baseline: a table a previous build left
  at today's DDL hash reaches it without a statement. A store whose recorded
  layout is newer than its code knows fails to open with `StoreLayoutTooNew`
  (new), naming both versions; `ddl_hash` no longer gates the DDL. Every store
  reports `EventStore.layout` (new, `StoreLayout`; memory: constant 1).
- `EventStoreSchemaPendingError` carries `expectedLayout` (a layout version)
  instead of `expectedHash`; a `migrate: false` reader waits for the layout.
- `DraftEventChain` has one `add` and one `concat` (T10). Replaced names, each
  with its replacement:
  - `chain.addWithRef(name, event)` → `chain.add(name, event)` (`add(event)`
    still adds an anonymous node).
  - `DraftEventChain.concat(a, b, …)` → `DraftEventChain.concat([a, b, …])`.
  - `DraftEventChain.concatAll(registry, chains)` →
    `DraftEventChain.concat(chains)`; an empty list now throws (it has no
    registry) instead of giving an empty chain.
  - `DraftEventChain.concatAllScoped(registry, chains)` →
    `DraftEventChain.concat(chains, { names: "indexed" })` (the rename to
    "indexed" retires "scope", A-25). `namedIdsPerChain` is unchanged.
  - `concat` refuses chains built on different registry types at compile time,
    as `concatAll` did.
- A command's `execute` returns what it created (T32): it succeeds with
  `CommandSuccess` (new) — `{ ids, namedIds, insertedIds, position, reply }` —
  instead of the last sequence number. `namedIds` is typed by the handler's
  chain; `position` is a `Sequenced` value (new; wraps the append's
  `lastSequenceNumber` until opaque positions replace it, T27a).
- `.reply(schema)` (new) declares a typed reply: the handler then returns
  `{ chain, reply }` and `execute` returns the reply. `CommandDefinition`
  carries `replySchema`.
- A handler whose chain appends a tag outside `.emits([...])` no longer
  compiles; at run time such a chain dies with `UndeclaredEventEmitted` (new)
  before anything is appended (T32).
- `CommandMetadata.version` is optional.
- Request context replaces `userData` (T33): `execute(input)` takes one
  argument; `.uses(Tag)` (new) declares a service the handler reads with
  `yield* Tag`, and it joins `execute`'s environment. `Actor` (new) is
  `Actor.Service<A>()`, a `Context.Service` whose value type the application
  declares (DR-29); requirements run without it. Removed, with no alias:
  `withUserData`, the handler's `userData`, `defineUserScopedPrecondition` and
  the `UserScoped*` types. Migration: `withUserData(schema)` becomes a
  `Context.Service` the host provides per request (see the changeset).
- Command execution (T34): every requirement runs, with bounded concurrency
  (8 by default; `.limits({ requirementConcurrency, contextRowBudget })`, new),
  and `PreconditionViolationError.violations` lists every failure in
  declaration order. `.queryById` reads inside the captured context; a miss is
  `Result.fail(SchemaError)`. Query keys declared twice, and builder calls in
  the wrong order around `handler`, no longer compile. A command that reads
  nothing skips `captureContext`; one that pins nothing appends without
  `validatedAgainst`. `.retryOnConflict(n)` (new) re-runs the pipeline on an
  `OptimisticLockError`. A requirement's `resolve` gets a `FactReader` (new:
  `getById`, `follow`, `followOptional`) instead of the full reader (B-14).
- The command registry is an immutable, typed value (T35): `CmdRegistry.ts` is
  `CommandRegistry.ts`; `add(definition)` (new) returns a new registry whose
  type records the command by name, and a duplicate name does not compile
  (and throws at construction). `InputOf`, `ErrorsOf`, `EmitsOf` and
  `ReplyOf` (new) read a command's types from it. `.require` takes a
  precondition of another registry, typed by that registry (R04). Removed:
  `registerCommand`, `materializeStreamContext`, `PreconditionsBinder`,
  `bindToCommand`, `CommandExecutionError`, `CommandMetadata.deprecated`.
- The three stores' `append` share one plan (T18, first half): resolving and
  hashing the chain (`ChainResolution.ts`), reading external parents in one
  call, ancestor closures and `backlink_paths`, the backlink-tag check
  (`enforceBacklinkTags`, now also on SQLite and Postgres), pending backlink
  migrations and commutativity (`AppendPlan.ts`). Ids and closures are
  unchanged. Two orderings move: deprecated tags are refused after the
  "Starting append" debug log on SQLite and Postgres, and the memory store
  checks backlink tags before deriving pending migrations (as the others did).
  A missing parent is still accepted by memory and Postgres and refused by
  SQLite; T18's second half refuses it everywhere.

### Fixed

- The Postgres store's `queryStream` and `queryCount` run their statement once
  (B5, T05): a debug log evaluated `query.raw`, which ran it a second time. The
  log now carries the compiled SQL text, and `queryStream` logs its predicate
  details once per query instead of stringifying them for every row.
- The SQLite store (T09): subscribers hear only rows actually inserted, after
  the transaction commits, so an ignored replicated insert announces nothing
  (B8); sequence numbers come from a counter (layout 2), so deleting the newest
  event no longer lets the next append reuse its number and skip a saved
  cursor (B11); `deleteEvents` clears the event cache and a failed `getById`
  is not cached (B11); ids and tags are bound parameters, never SQL text (B22);
  index names carry the table name (layout 3, B6). `append` writes one
  multi-row insert, chunked by the new `maxBoundParameters` option (default
  32,766; a Cloudflare Durable Object needs 100).

### Known gaps before a real release

See the README's "Status" section for the full list (workspace-only
dependency on `json-logic-effect`, licence re-check on `effect-wide-event`,
no semver guarantees yet, limited standalone test coverage outside RouteLab's
monorepo).
