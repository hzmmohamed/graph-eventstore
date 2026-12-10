# graph-eventstore: module map

**Date:** 2026-12-10. **Source read:** `packages/graph-eventstore/src` (85 source modules, 38,900 lines outside tests;
72 files under `src/test`) and `packages/json-logic-effect/src`, at commit `6988296`. No library code was changed.

This map says, for every source file: what it is for, every exported symbol, the important private functions, how
it works (algorithms, SQL, caches, concurrency), what it imports, who imports it, which entry point exposes it and
which tests cover it. It was written to correct the earlier evaluation
([`docs/evaluation/2026-12-10-interface-evaluation.md`](../../evaluation/2026-12-10-interface-evaluation.md)), which
read the four stores, the projector runtime and the sync modules by outline only. Here every line of those was read.

**How it was produced.** Ten readers (one per area file) each read their files in full and wrote the area file from
one shared template. The claims this index and the analysis rest on were then re-checked against the code by hand:
the missing-parent rule in each store's `append`, the empty-context conflict check, the double query execution in
Postgres, SQLite's undecoded payloads, the key-value store's refusals, the sync result ordering, the stamp-less
delete, and the entry-point reachability. Where an area file says "not verified", that statement was not checked by
running code; no test was run for this map.

**Next documents.** The analysis built on this map is [`../module-analysis.md`](../module-analysis.md); the todos are
[`../../plans/2026-12-10-rebuild-todos.md`](../../plans/2026-12-10-rebuild-todos.md).

## Areas

| # | File | Covers | Source lines |
|---|---|---|---:|
| 01 | [01-definitions.md](01-definitions.md) | `EventRegistry`, `EventHash`, `GraphNode`, `LiveEventNodeBuilder`, `BacklinkMigration`, `Commutativity`, `Uuid7`, `DisplayAlias`, `TransientError`, `src/AGENTS.md` | 3,550 |
| 02 | [02-chains-filters-commands.md](02-chains-filters-commands.md) | `DraftEventChain`, `EventChain`, `LineageEventFilter`, `FilterMatch`, `Cursor`, `CmdRegistry`, `CommandBuilder`, `DomainPrecondition`, `ContextReads`; the example and the README checked against the code | 4,150 |
| 03 | [03-store-contract-memory-kv.md](03-store-contract-memory-kv.md) | `GraphEventStoreClient` (the `EventStore`, `EventStoreReader`, `EventStoreWriter` services), the memory store, the key-value store, `ListenableKeyValueStore*`, `KVStoreMetrics`, `EventDeletion`, `PendingChains`, `FineGrainedContext`, `LocalOnly` | 5,560 |
| 04 | [04-store-postgres.md](04-store-postgres.md) | `GraphEventStoreClientPostgres`, `PostgresLiveDelivery`, `PostgresUtils`, `DdlHash` | 4,450 |
| 05 | [05-store-sqlite-and-json-logic.md](05-store-sqlite-and-json-logic.md) | `GraphEventStoreClientSqlite`; the sibling package `json-logic-effect` | 2,360 + 1,430 |
| 06 | [06-sync.md](06-sync.md) | `SyncProtocol`, `SyncServer`, `SyncClient`, `SyncRpc*`, `ReplicationStream`, `Replicator`, `StreamState`, `PushScheduler` | 4,220 |
| 07 | [07-projectors-classic.md](07-projectors-classic.md) | `RelationalProjector` (two builders), `InMemoryProjector`, `ProjectorLease`, `LeaseSession`, `ProjectorSetup`, `ProjectorTrace` | 3,970 |
| 08 | [08-projector-declared-model.md](08-projector-declared-model.md) | `projector/`: `Builder`, `Declaration`, `Ddl`, `Parse`, `Lint`, `SmartTags`, `Intent`, `Combine`, `Rows`, `Emit`, `Catalog`, `Diff`, `Setup`, `Metadata`, `Lookup`, `internal/ModelTable`, `index` | 5,000 |
| 09 | [09-projector-declared-runtime.md](09-projector-declared-runtime.md) | `projector/`: `Runtime`, `Feed`, `Consumer`, `CatchUp`, `Drain`, `Checkpoint`, `Freshness`, `ReadFreshness`, `Process`, `TieredSemaphore`, `Undecodable`, `testing` | 5,180 |
| 10 | [10-tests-entry-points-packaging.md](10-tests-entry-points-packaging.md) | The eight entry points symbol by symbol, `package.json` and build config, every test file, the contract suites against the four stores, coverage gaps | 19,000 (tests) |
| 11 | [11-store-conformance-matrix.md](11-store-conformance-matrix.md) | The `EventStore` contract against Postgres, SQLite, key-value and memory, 46 rows, with line references | generated |

Each module section in files 01 to 09 has the same headings: Purpose, Entry points, Imports, Imported by, Exports,
Internal functions and state, Logic, Tests, Notes.

## Every module

"Loaded at run time by" follows value imports only (a type-only import loads nothing). "Importers" counts source
modules, not tests.

| Module | Lines | Area file | Loaded at run time by entry points | Importers in `src` |
|---|---:|---|---|---:|
| `BacklinkMigration.ts` | 550 | [01](01-definitions.md) | root, memory, sqlite, postgres, kv, projector/testing | 7 |
| `CmdRegistry.ts` | 250 | [02](02-chains-filters-commands.md) | root | 3 |
| `CommandBuilder.ts` | 933 | [02](02-chains-filters-commands.md) | root | 2 |
| `Commutativity.ts` | 328 | [01](01-definitions.md) | memory, sqlite, postgres, kv, projector/testing | 4 |
| `ContextReads.ts` | 234 | [02](02-chains-filters-commands.md) | root | 1 |
| `Cursor.ts` | 108 | [02](02-chains-filters-commands.md) | root, memory, sqlite, postgres, kv, projector, projector/testing | 11 |
| `DdlHash.ts` | 16 | [04](04-store-postgres.md) | root, sqlite, postgres, projector, projector/testing | 4 |
| `DisplayAlias.ts` | 69 | [01](01-definitions.md) | root, display-alias | 2 |
| `DomainPrecondition.ts` | 182 | [02](02-chains-filters-commands.md) | root | 3 |
| `DraftEventChain.ts` | 1186 | [02](02-chains-filters-commands.md) | root, memory, sqlite, postgres, kv, projector/testing | 7 |
| `EventChain.ts` | 258 | [02](02-chains-filters-commands.md) | root, memory, sqlite, postgres, kv, projector/testing | 12 |
| `EventDeletion.ts` | 102 | [03](03-store-contract-memory-kv.md) | memory, sqlite, postgres, kv, projector/testing | 4 |
| `EventHash.ts` | 237 | [01](01-definitions.md) | root, memory, sqlite, postgres, kv, projector/testing | 13 |
| `EventRegistry.ts` | 1426 | [01](01-definitions.md) | root, memory, sqlite, postgres, kv, projector/testing | 30 |
| `FilterMatch.ts` | 97 | [02](02-chains-filters-commands.md) | root, memory, sqlite, postgres, kv, projector/testing | 5 |
| `FineGrainedContext.ts` | 36 | [03](03-store-contract-memory-kv.md) | none | 6 |
| `GraphEventStoreClient.ts` | 1332 | [03](03-store-contract-memory-kv.md) | root, memory, sqlite, postgres, kv, projector, projector/testing | 33 |
| `GraphEventStoreClientKV.ts` | 2264 | [03](03-store-contract-memory-kv.md) | kv | 1 |
| `GraphEventStoreClientMemory.ts` | 1510 | [03](03-store-contract-memory-kv.md) | memory, projector/testing | 2 |
| `GraphEventStoreClientPostgres.ts` | 3677 | [04](04-store-postgres.md) | postgres | 1 |
| `GraphEventStoreClientSqlite.ts` | 2348 | [05](05-store-sqlite-and-json-logic.md) | sqlite | 1 |
| `GraphNode.ts` | 434 | [01](01-definitions.md) | root, memory, sqlite, postgres, kv, projector/testing | 19 |
| `InMemoryProjector.ts` | 470 | [07](07-projectors-classic.md) | root | 1 |
| `KVStoreMetrics.ts` | 65 | [03](03-store-contract-memory-kv.md) | kv | 2 |
| `LeaseSession.ts` | 278 | [07](07-projectors-classic.md) | root, projector, projector/testing | 2 |
| `LineageEventFilter.ts` | 200 | [02](02-chains-filters-commands.md) | root, memory, sqlite, postgres, projector, projector/testing | 21 |
| `ListenableKeyValueStore.ts` | 36 | [03](03-store-contract-memory-kv.md) | kv | 4 |
| `ListenableKeyValueStoreMemory.ts` | 47 | [03](03-store-contract-memory-kv.md) | kv | 2 |
| `LiveEventNodeBuilder.ts` | 144 | [01](01-definitions.md) | memory, sqlite, postgres, kv, projector/testing | 4 |
| `LocalOnly.ts` | 62 | [03](03-store-contract-memory-kv.md) | root, memory, sqlite, postgres, kv, projector/testing | 5 |
| `PendingChains.ts` | 83 | [03](03-store-contract-memory-kv.md) | root, memory, sqlite, postgres, kv, projector/testing | 7 |
| `PostgresLiveDelivery.ts` | 536 | [04](04-store-postgres.md) | postgres | 1 |
| `PostgresUtils.ts` | 210 | [04](04-store-postgres.md) | root, postgres, projector | 4 |
| `ProjectorLease.ts` | 222 | [07](07-projectors-classic.md) | root, projector, projector/testing | 4 |
| `ProjectorSetup.ts` | 321 | [07](07-projectors-classic.md) | root, projector, projector/testing | 5 |
| `ProjectorTrace.ts` | 239 | [07](07-projectors-classic.md) | root | 2 |
| `PushScheduler.ts` | 425 | [06](06-sync.md) | root, memory, sqlite, postgres, kv, projector/testing | 2 |
| `RelationalProjector.ts` | 2441 | [07](07-projectors-classic.md) | root | 3 |
| `ReplicationStream.ts` | 202 | [06](06-sync.md) | root, memory, sqlite, postgres, kv, projector/testing | 4 |
| `Replicator.ts` | 670 | [06](06-sync.md) | root | 2 |
| `StreamState.ts` | 513 | [06](06-sync.md) | root | 2 |
| `SyncClient.ts` | 685 | [06](06-sync.md) | root, memory, sqlite, postgres, kv, projector/testing | 7 |
| `SyncProtocol.ts` | 544 | [06](06-sync.md) | root, memory, sqlite, postgres, kv, projector/testing | 11 |
| `SyncRpc.ts` | 109 | [06](06-sync.md) | root | 2 |
| `SyncRpcMiddleware.ts` | 39 | [06](06-sync.md) | root | 3 |
| `SyncRpcServer.ts` | 103 | [06](06-sync.md) | root | 1 |
| `SyncServer.ts` | 931 | [06](06-sync.md) | root | 3 |
| `TransientError.ts` | 315 | [01](01-definitions.md) | root, projector, projector/testing | 4 |
| `Uuid7.ts` | 46 | [01](01-definitions.md) | memory, sqlite, postgres, kv, projector/testing | 4 |
| `display-alias.ts` | 1 | [01](01-definitions.md) | (entry point) | 0 |
| `index.ts` | 170 | [10](10-tests-entry-points-packaging.md) | (entry point) | 0 |
| `kv.ts` | 20 | [03](03-store-contract-memory-kv.md) | (entry point) | 0 |
| `memory.ts` | 7 | [03](03-store-contract-memory-kv.md) | (entry point) | 0 |
| `postgres.ts` | 13 | [04](04-store-postgres.md) | (entry point) | 0 |
| `projector.ts` | 1 | [08](08-projector-declared-model.md) | (entry point) | 0 |
| `projector/Builder.ts` | 324 | [08](08-projector-declared-model.md) | projector | 1 |
| `projector/Catalog.ts` | 337 | [08](08-projector-declared-model.md) | projector, projector/testing | 3 |
| `projector/CatchUp.ts` | 654 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 5 |
| `projector/Checkpoint.ts` | 268 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 6 |
| `projector/Combine.ts` | 373 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 4 |
| `projector/Consumer.ts` | 486 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 4 |
| `projector/Ddl.ts` | 16 | [08](08-projector-declared-model.md) | projector | 4 |
| `projector/Declaration.ts` | 627 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 12 |
| `projector/Diff.ts` | 712 | [08](08-projector-declared-model.md) | projector, projector/testing | 4 |
| `projector/Drain.ts` | 626 | [09](09-projector-declared-runtime.md) | projector | 1 |
| `projector/Emit.ts` | 855 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 9 |
| `projector/Feed.ts` | 737 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 5 |
| `projector/Freshness.ts` | 160 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 8 |
| `projector/Intent.ts` | 210 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 8 |
| `projector/Lint.ts` | 295 | [08](08-projector-declared-model.md) | projector, projector/testing | 5 |
| `projector/Lookup.ts` | 197 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 5 |
| `projector/Metadata.ts` | 246 | [08](08-projector-declared-model.md) | projector | 1 |
| `projector/Parse.ts` | 308 | [08](08-projector-declared-model.md) | root, projector, projector/testing | 6 |
| `projector/Process.ts` | 42 | [09](09-projector-declared-runtime.md) | projector | 1 |
| `projector/ReadFreshness.ts` | 325 | [09](09-projector-declared-runtime.md) | projector | 1 |
| `projector/Rows.ts` | 239 | [08](08-projector-declared-model.md) | projector | 2 |
| `projector/Runtime.ts` | 1140 | [09](09-projector-declared-runtime.md) | projector, projector/testing | 4 |
| `projector/Setup.ts` | 325 | [08](08-projector-declared-model.md) | projector, projector/testing | 4 |
| `projector/SmartTags.ts` | 94 | [08](08-projector-declared-model.md) | projector, projector/testing | 3 |
| `projector/TieredSemaphore.ts` | 133 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 3 |
| `projector/Undecodable.ts` | 210 | [09](09-projector-declared-runtime.md) | root, projector, projector/testing | 4 |
| `projector/index.ts` | 94 | [08](08-projector-declared-model.md) | projector | 1 |
| `projector/internal/ModelTable.ts` | 227 | [08](08-projector-declared-model.md) | none | 0 |
| `projector/testing.ts` | 337 | [09](09-projector-declared-runtime.md) | (entry point) | 0 |
| `sqlite.ts` | 10 | [05](05-store-sqlite-and-json-logic.md) | (entry point) | 0 |

Three things in this table are worth reading twice:

- **The root entry point loads 50 modules**, including `projector/Parse.ts` (and so the `pgsql-parser` WebAssembly
  module) through `RelationalProjector → projector/CatchUp → projector/Lookup → projector/Emit →
  projector/Declaration → projector/Parse`, `effect-wide-event` through `ProjectorTrace`, and `effect/unstable/rpc`
  through `SyncRpc`. It does not load a store.
- **Every store loads the sync client.** `memory`, `sqlite`, `postgres` and `kv` each load `SyncClient.ts`,
  `SyncProtocol.ts`, `PushScheduler.ts` and `ReplicationStream.ts`, because the stores import the `Fetcher` service
  tag from `SyncClient.ts` for `replicateFromRemote`.
- **`projector/internal/ModelTable.ts` is loaded by no entry point.** Only two tests import it.

## Dependency graph

### Between areas

Edge labels count import statements from modules of one area to modules of another (entry files left out). A solid
edge has at least one value import; a dotted edge is type-only.

```mermaid
flowchart LR
  A01["01 Definitions"]
  A02["02 Chains, filters, commands"]
  A03["03 Store contract, memory, KV"]
  A04["04 Postgres store"]
  A05["05 SQLite store"]
  A06["06 Sync"]
  A07["07 Classic projectors"]
  A08["08 Declared projector: model"]
  A09["09 Declared projector: runtime"]
  A01 -->|4| A03
  A02 -->|2| A01
  A02 -->|1| A03
  A03 -->|15| A01
  A03 -->|7| A02
  A03 -->|2| A06
  A04 -->|6| A01
  A04 -->|4| A02
  A04 -->|4| A03
  A04 -->|1| A06
  A05 -->|6| A01
  A05 -->|4| A02
  A05 -->|4| A03
  A05 -->|1| A04
  A05 -->|1| A06
  A06 -->|5| A01
  A06 -->|3| A02
  A06 -->|5| A03
  A07 -->|1| A01
  A07 -->|3| A02
  A07 -->|2| A03
  A07 -->|1| A04
  A07 -->|1| A08
  A07 -->|5| A09
  A08 -->|1| A03
  A08 -->|1| A04
  A08 -->|2| A07
  A08 -->|13| A09
  A09 -->|2| A01
  A09 -->|4| A02
  A09 -->|5| A03
  A09 -->|1| A04
  A09 -->|3| A07
  A09 -->|8| A08
  A08 -.->|4 type| A01
```

What the graph shows:

- **Definitions depend on the store contract** (01 → 03, four imports): `EventRegistry.ts`, `BacklinkMigration.ts`
  and `Commutativity.ts` import `GraphEventStoreClient.ts` for the `EventStoreReader` service and the error classes.
- **The store contract depends on sync** (03 → 06): `GraphEventStoreClient.ts` imports types from `SyncClient.ts`
  and `SyncProtocol.ts`, and the memory and key-value stores import the `Fetcher` value.
- **The two projector generations depend on each other** (07 → 08, 07 → 09, 08 → 07, 09 → 07): the classic
  builders use the declared runtime's `Checkpoint`, `Consumer`, `Feed`, `CatchUp`, `Undecodable` and `Emit`; the
  declared runtime uses the classic `ProjectorLease`, `LeaseSession`, `ProjectorSetup`, `ProjectorTrace` and the
  `BuiltRelationalProjector` type.
- **The SQLite store imports from the Postgres area** (05 → 04): `DdlHash.ts`, a 16-line hash helper filed with
  Postgres.

### Cycles

There is no cycle of value imports. Counting type-only imports there are four:

| Cycle | Modules |
|---|---|
| The core knot (15) | `EventRegistry`, `GraphNode`, `EventHash`, `BacklinkMigration`, `DraftEventChain`, `EventChain`, `LineageEventFilter`, `FineGrainedContext`, `Cursor`, `PendingChains`, `GraphEventStoreClient`, `SyncClient`, `SyncProtocol`, `PushScheduler`, `ReplicationStream` |
| Commands (3) | `CmdRegistry`, `CommandBuilder`, `DomainPrecondition` |
| Declaration (2) | `projector/Declaration`, `projector/Lint` |
| Replication (2) | `Replicator`, `StreamState` |

The core knot is the reason nothing in it can be lifted into its own package as the files stand: the registry needs
the store service, the store contract needs the sync types, and sync needs the store.

### Definitions, chains and commands (areas 01 and 02)

```mermaid
flowchart TD
  subgraph S01["Definitions"]
    BacklinkMigration["BacklinkMigration"]
    Commutativity["Commutativity"]
    DisplayAlias["DisplayAlias"]
    EventHash["EventHash"]
    EventRegistry["EventRegistry"]
    GraphNode["GraphNode"]
    LiveEventNodeBuilder["LiveEventNodeBuilder"]
    TransientError["TransientError"]
    Uuid7["Uuid7"]
  end
  subgraph S02["Chains, filters, commands"]
    CmdRegistry["CmdRegistry"]
    CommandBuilder["CommandBuilder"]
    ContextReads["ContextReads"]
    Cursor["Cursor"]
    DomainPrecondition["DomainPrecondition"]
    DraftEventChain["DraftEventChain"]
    EventChain["EventChain"]
    FilterMatch["FilterMatch"]
    LineageEventFilter["LineageEventFilter"]
  end
  X03(["area 03: Store contract, memory, KV"])
  BacklinkMigration --> X03
  BacklinkMigration --> EventRegistry
  BacklinkMigration --> GraphNode
  CmdRegistry --> CommandBuilder
  CmdRegistry --> DomainPrecondition
  CmdRegistry -.-> EventRegistry
  CmdRegistry -.-> X03
  CmdRegistry -.-> GraphNode
  CmdRegistry -.-> LineageEventFilter
  CommandBuilder --> ContextReads
  CommandBuilder --> DraftEventChain
  CommandBuilder --> X03
  CommandBuilder -.-> CmdRegistry
  CommandBuilder -.-> DomainPrecondition
  CommandBuilder -.-> EventRegistry
  CommandBuilder -.-> LineageEventFilter
  Commutativity --> EventRegistry
  Commutativity --> X03
  ContextReads --> EventHash
  ContextReads --> LineageEventFilter
  ContextReads -.-> EventRegistry
  ContextReads -.-> X03
  Cursor -.-> X03
  DomainPrecondition -.-> CmdRegistry
  DomainPrecondition -.-> EventRegistry
  DomainPrecondition -.-> X03
  DomainPrecondition -.-> LineageEventFilter
  DraftEventChain -.-> EventRegistry
  DraftEventChain -.-> GraphNode
  EventChain --> EventHash
  EventHash -.-> GraphNode
  EventRegistry --> EventHash
  EventRegistry --> X03
  EventRegistry -.-> BacklinkMigration
  EventRegistry -.-> GraphNode
  FilterMatch -.-> EventRegistry
  FilterMatch -.-> LineageEventFilter
  GraphNode --> EventRegistry
  GraphNode --> X03
  LineageEventFilter -.-> EventRegistry
  LineageEventFilter -.-> GraphNode
  LiveEventNodeBuilder --> EventRegistry
  LiveEventNodeBuilder --> GraphNode
  LiveEventNodeBuilder -.-> X03
```

### Store contract and the four stores (areas 03, 04, 05)

```mermaid
flowchart TD
  subgraph S03["Store contract, memory, KV"]
    EventDeletion["EventDeletion"]
    FineGrainedContext["FineGrainedContext"]
    GraphEventStoreClient["GraphEventStoreClient"]
    GraphEventStoreClientKV["GraphEventStoreClientKV"]
    GraphEventStoreClientMemory["GraphEventStoreClientMemory"]
    KVStoreMetrics["KVStoreMetrics"]
    ListenableKeyValueStore["ListenableKeyValueStore"]
    ListenableKeyValueStoreMemory["ListenableKeyValueStoreMemory"]
    LocalOnly["LocalOnly"]
    PendingChains["PendingChains"]
  end
  subgraph S04["Postgres store"]
    DdlHash["DdlHash"]
    GraphEventStoreClientPostgres["GraphEventStoreClientPostgres"]
    PostgresLiveDelivery["PostgresLiveDelivery"]
    PostgresUtils["PostgresUtils"]
  end
  subgraph S05["SQLite store"]
    GraphEventStoreClientSqlite["GraphEventStoreClientSqlite"]
  end
  X01(["area 01: Definitions"])
  X02(["area 02: Chains, filters, commands"])
  X06(["area 06: Sync"])
  EventDeletion --> X01
  EventDeletion --> GraphEventStoreClient
  FineGrainedContext -.-> X01
  FineGrainedContext -.-> X02
  GraphEventStoreClient -.-> X02
  GraphEventStoreClient -.-> PendingChains
  GraphEventStoreClient -.-> X01
  GraphEventStoreClient -.-> FineGrainedContext
  GraphEventStoreClient -.-> X06
  GraphEventStoreClientKV --> X02
  GraphEventStoreClientKV --> X01
  GraphEventStoreClientKV --> GraphEventStoreClient
  GraphEventStoreClientKV --> ListenableKeyValueStore
  GraphEventStoreClientKV --> ListenableKeyValueStoreMemory
  GraphEventStoreClientKV --> X06
  GraphEventStoreClientKV --> PendingChains
  GraphEventStoreClientKV --> LocalOnly
  GraphEventStoreClientKV --> EventDeletion
  GraphEventStoreClientKV --> KVStoreMetrics
  GraphEventStoreClientKV -.-> X02
  GraphEventStoreClientKV -.-> FineGrainedContext
  GraphEventStoreClientKV -.-> X01
  GraphEventStoreClientKV -.-> X06
  GraphEventStoreClientMemory --> GraphEventStoreClient
  GraphEventStoreClientMemory --> PendingChains
  GraphEventStoreClientMemory --> LocalOnly
  GraphEventStoreClientMemory --> EventDeletion
  GraphEventStoreClientMemory --> X02
  GraphEventStoreClientMemory --> X01
  GraphEventStoreClientMemory -.-> X02
  GraphEventStoreClientMemory -.-> FineGrainedContext
  GraphEventStoreClientMemory -.-> X01
  GraphEventStoreClientMemory -.-> X06
  GraphEventStoreClientMemory --> X06
  GraphEventStoreClientPostgres --> GraphEventStoreClient
  GraphEventStoreClientPostgres --> PendingChains
  GraphEventStoreClientPostgres --> LocalOnly
  GraphEventStoreClientPostgres --> EventDeletion
  GraphEventStoreClientPostgres --> X02
  GraphEventStoreClientPostgres --> DdlHash
  GraphEventStoreClientPostgres --> PostgresUtils
  GraphEventStoreClientPostgres --> PostgresLiveDelivery
  GraphEventStoreClientPostgres --> X01
  GraphEventStoreClientPostgres -.-> X02
  GraphEventStoreClientPostgres -.-> FineGrainedContext
  GraphEventStoreClientPostgres -.-> X01
  GraphEventStoreClientPostgres -.-> X06
  GraphEventStoreClientPostgres --> X06
  GraphEventStoreClientSqlite --> GraphEventStoreClient
  GraphEventStoreClientSqlite --> PendingChains
  GraphEventStoreClientSqlite --> LocalOnly
  GraphEventStoreClientSqlite --> EventDeletion
  GraphEventStoreClientSqlite --> X02
  GraphEventStoreClientSqlite --> DdlHash
  GraphEventStoreClientSqlite --> X01
  GraphEventStoreClientSqlite --> X06
  GraphEventStoreClientSqlite -.-> X02
  GraphEventStoreClientSqlite -.-> FineGrainedContext
  GraphEventStoreClientSqlite -.-> X01
  GraphEventStoreClientSqlite -.-> X06
  ListenableKeyValueStoreMemory --> ListenableKeyValueStore
  LocalOnly --> X01
  PendingChains -.-> X02
```

### Sync (area 06)

```mermaid
flowchart TD
  subgraph S06["Sync"]
    PushScheduler["PushScheduler"]
    ReplicationStream["ReplicationStream"]
    Replicator["Replicator"]
    StreamState["StreamState"]
    SyncClient["SyncClient"]
    SyncProtocol["SyncProtocol"]
    SyncRpc["SyncRpc"]
    SyncRpcMiddleware["SyncRpcMiddleware"]
    SyncRpcServer["SyncRpcServer"]
    SyncServer["SyncServer"]
  end
  X01(["area 01: Definitions"])
  X02(["area 02: Chains, filters, commands"])
  X03(["area 03: Store contract, memory, KV"])
  PushScheduler --> X03
  PushScheduler --> ReplicationStream
  PushScheduler -.-> X02
  PushScheduler -.-> X03
  PushScheduler -.-> X01
  ReplicationStream --> X01
  ReplicationStream -.-> X01
  ReplicationStream -.-> X02
  Replicator --> X01
  Replicator --> X03
  Replicator --> ReplicationStream
  Replicator --> SyncClient
  Replicator --> StreamState
  Replicator --> SyncServer
  Replicator -.-> SyncProtocol
  StreamState --> ReplicationStream
  StreamState -.-> X03
  StreamState -.-> Replicator
  SyncClient --> X03
  SyncClient --> PushScheduler
  SyncClient --> SyncProtocol
  SyncClient -.-> X02
  SyncProtocol --> X02
  SyncProtocol --> X01
  SyncRpc --> X02
  SyncRpc --> X01
  SyncRpc --> X03
  SyncRpc --> SyncProtocol
  SyncRpc --> SyncRpcMiddleware
  SyncRpcServer --> SyncProtocol
  SyncRpcServer --> SyncRpc
  SyncRpcServer --> SyncRpcMiddleware
  SyncRpcServer --> SyncServer
  SyncServer --> X02
  SyncServer --> X01
  SyncServer --> X03
  SyncServer -.-> X01
  SyncServer -.-> X02
  SyncServer --> SyncProtocol
```

### Projectors (areas 07, 08, 09)

```mermaid
flowchart TD
  subgraph S07["Classic projectors"]
    InMemoryProjector["InMemoryProjector"]
    LeaseSession["LeaseSession"]
    ProjectorLease["ProjectorLease"]
    ProjectorSetup["ProjectorSetup"]
    ProjectorTrace["ProjectorTrace"]
    RelationalProjector["RelationalProjector"]
  end
  subgraph S08["Declared projector: model"]
    projector_Builder["projector/Builder"]
    projector_Catalog["projector/Catalog"]
    projector_Combine["projector/Combine"]
    projector_Ddl["projector/Ddl"]
    projector_Declaration["projector/Declaration"]
    projector_Diff["projector/Diff"]
    projector_Emit["projector/Emit"]
    projector_Intent["projector/Intent"]
    projector_Lint["projector/Lint"]
    projector_Lookup["projector/Lookup"]
    projector_Metadata["projector/Metadata"]
    projector_Parse["projector/Parse"]
    projector_Rows["projector/Rows"]
    projector_Setup["projector/Setup"]
    projector_SmartTags["projector/SmartTags"]
    projector_internal_ModelTable["projector/internal/ModelTable"]
  end
  subgraph S09["Declared projector: runtime"]
    projector_CatchUp["projector/CatchUp"]
    projector_Checkpoint["projector/Checkpoint"]
    projector_Consumer["projector/Consumer"]
    projector_Drain["projector/Drain"]
    projector_Feed["projector/Feed"]
    projector_Freshness["projector/Freshness"]
    projector_Process["projector/Process"]
    projector_ReadFreshness["projector/ReadFreshness"]
    projector_Runtime["projector/Runtime"]
    projector_TieredSemaphore["projector/TieredSemaphore"]
    projector_Undecodable["projector/Undecodable"]
  end
  X01(["area 01: Definitions"])
  X02(["area 02: Chains, filters, commands"])
  X03(["area 03: Store contract, memory, KV"])
  X04(["area 04: Postgres store"])
  InMemoryProjector --> X03
  InMemoryProjector -.-> X01
  InMemoryProjector --> X02
  ProjectorLease --> LeaseSession
  ProjectorSetup --> X04
  RelationalProjector --> X03
  RelationalProjector --> X02
  RelationalProjector --> ProjectorLease
  RelationalProjector --> ProjectorSetup
  RelationalProjector --> X01
  RelationalProjector --> ProjectorTrace
  RelationalProjector --> projector_Checkpoint
  RelationalProjector --> projector_Undecodable
  RelationalProjector --> projector_Emit
  RelationalProjector --> projector_CatchUp
  RelationalProjector --> projector_Consumer
  RelationalProjector --> projector_Feed
  RelationalProjector -.-> X01
  projector_Builder -.-> X01
  projector_Builder -.-> X03
  projector_Builder -.-> projector_Ddl
  projector_Builder -.-> projector_Freshness
  projector_Builder --> projector_Declaration
  projector_Builder -.-> projector_Intent
  projector_Builder -.-> projector_Lint
  projector_Builder -.-> projector_Lookup
  projector_Builder --> projector_Rows
  projector_Builder --> projector_Runtime
  projector_Builder -.-> projector_Setup
  projector_Catalog -.-> projector_Declaration
  projector_Catalog --> projector_Emit
  projector_Catalog --> projector_Parse
  projector_CatchUp -.-> X01
  projector_CatchUp --> X03
  projector_CatchUp --> X02
  projector_CatchUp --> ProjectorSetup
  projector_CatchUp --> X01
  projector_CatchUp --> projector_Checkpoint
  projector_CatchUp --> projector_Consumer
  projector_CatchUp --> projector_Emit
  projector_CatchUp --> projector_Feed
  projector_CatchUp -.-> projector_Freshness
  projector_CatchUp --> projector_Lookup
  projector_CatchUp --> projector_Undecodable
  projector_Checkpoint --> ProjectorLease
  projector_Combine --> projector_Intent
  projector_Consumer -.-> X03
  projector_Consumer --> projector_Feed
  projector_Consumer --> projector_Freshness
  projector_Consumer --> projector_TieredSemaphore
  projector_Declaration -.-> projector_Ddl
  projector_Declaration -.-> projector_Lint
  projector_Declaration --> projector_Parse
  projector_Diff -.-> projector_Catalog
  projector_Diff -.-> projector_Declaration
  projector_Diff --> projector_Emit
  projector_Diff --> projector_Lint
  projector_Diff --> projector_Parse
  projector_Diff --> projector_SmartTags
  projector_Drain --> X03
  projector_Drain --> X04
  projector_Drain --> projector_CatchUp
  projector_Drain --> projector_Checkpoint
  projector_Emit --> projector_Combine
  projector_Emit --> projector_Declaration
  projector_Emit -.-> projector_Intent
  projector_Feed --> X03
  projector_Feed --> X02
  projector_Feed --> projector_Freshness
  projector_Feed -.-> projector_Lookup
  projector_Feed --> projector_TieredSemaphore
  projector_Lint --> projector_Declaration
  projector_Lookup --> X03
  projector_Lookup -.-> X01
  projector_Lookup -.-> projector_Declaration
  projector_Lookup --> projector_Emit
  projector_Lookup --> projector_Intent
  projector_Metadata --> ProjectorSetup
  projector_Metadata -.-> projector_Declaration
  projector_Metadata --> projector_Diff
  projector_Metadata -.-> projector_Runtime
  projector_Metadata --> projector_Setup
  projector_Metadata --> projector_SmartTags
  projector_Parse -.-> projector_Ddl
  projector_ReadFreshness --> X03
  projector_ReadFreshness --> projector_CatchUp
  projector_Rows --> projector_Declaration
  projector_Rows --> projector_Intent
  projector_Runtime --> X02
  projector_Runtime --> X03
  projector_Runtime -.-> X01
  projector_Runtime --> ProjectorLease
  projector_Runtime -.-> RelationalProjector
  projector_Runtime --> X01
  projector_Runtime --> projector_CatchUp
  projector_Runtime --> projector_Checkpoint
  projector_Runtime --> projector_Combine
  projector_Runtime --> projector_Consumer
  projector_Runtime --> projector_Declaration
  projector_Runtime -.-> projector_Diff
  projector_Runtime --> projector_Emit
  projector_Runtime -.-> projector_Intent
  projector_Runtime --> projector_Lint
  projector_Runtime --> projector_Lookup
  projector_Runtime --> projector_Feed
  projector_Runtime --> projector_Freshness
  projector_Runtime -.-> projector_Parse
  projector_Runtime --> projector_Setup
  projector_Runtime --> projector_Undecodable
  projector_Setup --> X04
  projector_Setup --> ProjectorSetup
  projector_Setup --> projector_Catalog
  projector_Setup --> projector_Checkpoint
  projector_Setup -.-> projector_Declaration
  projector_Setup --> projector_Diff
  projector_Setup --> projector_Emit
  projector_Setup -.-> projector_Freshness
  projector_Setup -.-> projector_Parse
  projector_SmartTags -.-> projector_Declaration
  projector_TieredSemaphore -.-> projector_Freshness
  projector_Undecodable -.-> X03
  projector_internal_ModelTable -.-> projector_Combine
  projector_internal_ModelTable --> projector_Intent
```

## Interfaces and their implementations

### The store contract against its four implementations

The service is `EventStore` (`GraphEventStoreClient.ts:556`, 25 members). The full matrix with line references is
[11-store-conformance-matrix.md](11-store-conformance-matrix.md). This is its short reading. "dies" means the member
exists and is a defect when called (`Effect.die`), so the type says it works and the run says it does not.

| Member or behaviour | Postgres | SQLite | Key-value | Memory |
|---|---|---|---|---|
| `getLatestSequenceNumber` | `MAX(sequence_number)` | `MAX`; can go down after a delete | **dies** | head counter |
| `safeFrontier`, `safeFrontierChanges`, `readRange`, `unregisteredTagsBetween` | present (`safeFrontier*` only with `live`) | absent | absent | absent |
| `append`: deprecated tag | `DeprecatedEventEmitted` | same | same | same |
| `append`: parent not in the store | **accepted**, closure truncated | **`ChainExecutionError`** | **`MissingCausalParent`** | **accepted**, closure truncated |
| `append`: backlink tag check | inline | inline | `enforceBacklinkTags` | `enforceBacklinkTags` |
| `append`: cycle check | none (impossible by construction); `CycleDetected` is never raised by any store | none | none | none |
| `append`: commutativity | checked | checked | checked | checked |
| `append`: `validatedAgainst` | in the transaction, under the append lock; exact per filter; **no filters means any later event conflicts** | in the transaction; exact per filter, **ignores `occurredAt` windows**; no filters means any later event conflicts | **dies** | **outside** the write transaction; ignores windows; no filters means no conflict |
| `append`: already-held event | skipped (`ON CONFLICT`) | skipped | skipped | skipped |
| `append`: `lastSequenceNumber` | max over the chain | max over the chain | **always 0** | max over the chain |
| `append`: atomic chain | yes | yes (notifies before commit) | **no**: event by event | yes |
| `subscribe`: backlog order | sequence | sequence | `(occurredAt, id)`, ancestors pulled forward | sequence |
| `subscribe`: cursor survives a restart | yes (`instance_id` in the table) | yes | yes | no (new instance id per store) |
| `subscribe`: `onUndecodable` | honoured | ignored | ignored (own option `onUndecodablePayload`) | ignored |
| `subscribe`: hears writes from | any process (polling the frontier) | **this store instance only** | this runtime's index | this store instance |
| `getById` | cached 5 min, batched | cached 5 min, **failures cached, not invalidated by delete** | direct read | index lookup |
| `captureContext` | batched per shared shape | one query per filter | **dies** | one scan per filter |
| `queryStream`: several filters | payload predicates **AND-ed across filters**, lineage pooled | same as Postgres | `filterMatcher`: predicate per filter, lineage pooled | `filterMatcher` |
| `queryStream`: predicate engine | SQL over the stored payload | SQL over the stored payload (other dialect) | `json-logic-js` over the decoded payload | `json-logic-js` over the decoded payload |
| `queryStream`: sequence bounds | honoured | honoured | **dies** (except `from` 0) | honoured |
| `queryStream`: order | sequence | sequence | `(occurredAt, id)` | sequence |
| Payload decode and `revisePayload` upcast | yes | **no: `payload` is the stored JSON on every read** | yes | yes |
| `addBacklink` migration on read | yes, materialised in a side table | yes, from a cache | yes | yes |
| `queryStream`: `readOptions.onUndecodable` | honoured; **runs the query twice** (debug log) | ignored | ignored | ignored |
| `queryCount` | SQL count; **runs twice** | SQL count | index count or scan; bounds die | array length |
| `subscribeToLatestSequence` | NOTIFY on a channel **shared by every store table** | in-process | **dies** | in-process |
| `replicateFromRemote` | **dies** | implemented | implemented | implemented |
| `insertReplicatedEvent` | parents and tags checked, closure derived; no hash check | same; **publishes even when the row was already held** | same; skips a held event before checking parents | same |
| `getPendingLocalEvents` | from the `_sync_status` side table | `is_synced = 0` | index; includes parked events | scan |
| `markEventsSynced` | deletes the side-table row | sets `is_synced` | rewrites metadata | sets a flag |
| `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` | **die** | **die** | implemented (`oldestPendingAt` always `null`) | **die** |
| `localStats` | `uploaded` and `blocked` always 0 | `blocked` always 0 | all five counts | `blocked` always 0 |
| `deleteEvents` | implemented; descendant check scans the table | implemented; cache not invalidated; **frees the head's sequence number for reuse** | implemented | implemented |
| `getPendingChains(deviceId, scope, options)` | `scope` **dies**; options applied after building everything | same | all three honoured | `scope` **dies** |
| Node `sequenceNumber` | identity column | `MAX + 1` | always 0 | counter |
| Node `syncedAt` | append time, never updated | append time, never updated | append time, never updated | append time, never updated |

Counted over the 25 members: Postgres dies on 5 and on one argument; SQLite on 4 and one argument; memory on 4 and one
argument; the key-value store on 3 members and on `validatedAgainst` and sequence bounds. No store implements the
whole service. The command pipeline (`CommandBuilder.execute`) calls `captureContext` and `append({ validatedAgainst
})` unconditionally, so **commands cannot run on the key-value store**.

### `EventStoreReader` and `EventStoreWriter`

Both are separate `Context.Service` classes whose member types are written out again by hand
(`GraphEventStoreClient.ts:1091`, `:1236`). Every store builds one `EventStore` object and projects it twice.

| | Members | Differences from `EventStore` |
|---|---|---|
| `EventStoreReader` | `registry`, `getLatestSequenceNumber`, the four optional Postgres members, `subscribe`, `getById`, `captureContext`, `queryStream`, `queryEncodedStream`, `queryCount`, `subscribeToLatestSequence`, `getPendingLocalEvents`, `getPendingChains` | `getPendingChains` takes `deviceId` only (no `scope`, no `options`). Leaves out three reads: `getParkedEvents`, `scopeProgress`, `localStats` |
| `EventStoreWriter` | `registry`, `append`, `replicateFromRemote`, `insertReplicatedEvent`, `markEventsSynced` | Leaves out three writes: `recordSyncFailure`, `unparkEvents`, `deleteEvents`. `insertReplicatedEvent` is `@deprecated` on `EventStore` and not here |

Standalone reader and writer layers (`PostgresReaderLayer`, `SqliteReaderLayerWith`, `KVReaderLayer`,
`InMemoryReaderLayer` and the writer twins) each build **their own store instance**. For SQLite and memory that
means a reader built this way never hears a write made through the writer layer, because notification is
per instance. None of the eight layers has a test.

### Other ports

| Port | Declared in | Implementations in this repository | Notes |
|---|---|---|---|
| `ListenableKeyValueStore` | `ListenableKeyValueStore.ts` | `ListenableKeyValueStoreMemory.ts` | The production one (MMKV) is in the application. The interface is synchronous |
| `StreamStateStore` | `StreamState.ts` | `makeKVStreamStateStore`, `makeMemoryStreamStateStore` (same file) | |
| `RemoteSource` | `Replicator.ts` | `RemoteSourceFromSyncServer` (same file, used only by a test) | No RPC-backed implementation in the library |
| `Fetcher`, `Sender`, `Transport` | `SyncClient.ts` | none | The application supplies them; the library has no RPC client |
| `SyncGatekeeper` | `SyncServer.ts` | none beyond the service tag | Authorization hook, supplied by the application |
| `SyncAuthMiddleware` / `CurrentUser` | `SyncRpcMiddleware.ts` | none | `CurrentUser` is `{ sub, email }` |
| `EventFeed` | `projector/Feed.ts` | `Feed.make` (one) | Works over any store; uses `readRange` and `safeFrontierChanges` when the store has them |
| `BatchPermits` | `projector/Consumer.ts` | `batchPermitsLayer` (a `TieredSemaphore`) | |
| `LeaseSession` | `LeaseSession.ts` | `layer` (Postgres advisory locks on one connection) | |
| `ReadFreshness` | `projector/ReadFreshness.ts` | `layer` (one) | No test |
| `BuiltRelationalProjector` (the run surface) | `RelationalProjector.ts` | `RelationalProjector.build`, `FreeRelationalProjector.build`, `projector/Runtime` (`BuiltRuntimeProjector` extends it) | Three run loops behind one surface |
| `CatchUpUnit` (one bounded step) | `projector/CatchUp.ts` | the classic builder, the free builder, the declared runtime | The declared one cannot skip an unreadable payload; the classic one can |

### One concept, several implementations

These are not declared interfaces, but each is one idea written more than once, and the copies do not all agree.
The analysis document treats each.

| Concept | Implementations | Do they agree? |
|---|---|---|
| Filter semantics over a list of filters | `FilterMatch.filterMatcher` (reference, used by memory, key-value and both SQL stores' `subscribe`); Postgres `queryStream`/`queryCount` SQL; SQLite `queryStream`/`queryCount` SQL; Postgres `checkConflicts`; SQLite `checkConflicts`; memory `checkConflicts` | No. Predicates are per filter in the matcher and AND-ed across filters in both SQL query paths; lineage is pooled in the matcher and the query paths and per filter in the conflict checks; windows are ignored by the SQLite and memory conflict checks |
| JSONLogic evaluation | `json-logic-js` (`FilterMatch.ts`); `json-logic-effect` SQL compiler, Postgres dialect; the same, SQLite dialect; `json-logic-effect/evaluator.ts` (used by nothing here) | No. The SQL compiler accepts 11 operators, the type admits about 35, `json-logic-js` evaluates all; nulls, missing fields, number-versus-string and dates compare differently |
| Resolving a `DraftEventChain` (refs, time, payload encoding, hashing, `namedIds`) | once in each of the four stores | Same steps, four copies; the missing-parent rule differs (see the store table) |
| Ancestor closure and `backlink_paths` at append | once in each store | Same algorithm, four copies |
| Pending-chain discovery (roots, components, topological sort) | once in each store | Same in three; the key-value store budgets components before building |
| `replicateFromRemote` | memory, key-value, SQLite (Postgres dies) | Same algorithm, three copies |
| Reader and writer projections | two or three times per store | Same |
| Building a read model | `RelationalProjector`, `FreeRelationalProjector`, `Projector.for` (declared), `InMemoryProjector` | Four builders; the two classic ones differ in resume point, error reporting and undecodable handling |
| Setup gate (lock, compare hash, run DDL, record) | `ProjectorSetup.runGatedSetup`, `projector/Setup.runSetup` | Same shape, two version strings |
| Lease election | `ProjectorLease.withSharedLease`, `ProjectorLease.withOwnLeaseConnection` | The shared path ignores the heartbeat options |
| `readRange` | Postgres native; `Feed.readRangeVia`; `CatchUp.read` | The two fallbacks have different `complete` rules |
| Advance a checkpoint to the frontier when idle | `Runtime.idleStep`, `RelationalProjector.advanceToFrontierEverySecond`, `Consumer.runQueueProducer.idleAdvance` | Same intent, three copies |
| Applying intents to a table | `projector/Emit` (SQL), `projector/internal/ModelTable` (in memory, tests only) | `ModelTable` lacks validation, the touch column, restate and the undo log |
| "Later stamp wins" | `Combine.laterGroupWrite`, `ModelTable.writeGroup`, the SQL `newer` in `Emit` | Same rule, three copies; deletes carry no stamp in any of them |
