# graph-eventstore: module analysis

**Date:** 2026-12-10. **Status:** analysis for the owner. No library code was changed.

**Built on:** the module map in [`module-map/`](module-map/README.md) (every source file read in full, commit
`6988296`). Line references are into `packages/graph-eventstore/src/` unless a path says otherwise. Short names used
below: PG = `GraphEventStoreClientPostgres.ts`, SQ = `GraphEventStoreClientSqlite.ts`, KV =
`GraphEventStoreClientKV.ts`, Mem = `GraphEventStoreClientMemory.ts`, GESC = `GraphEventStoreClient.ts`.

**What this document decides.** For each module and the modules close to it: what to split, combine, move, rename
or delete, where the new boundary is, and the evidence in the code. Section 2 lists the behavioural divergences and
bugs found, each with an id (`B1`…) that the todo list refers to. Section 5 gives a verdict for every module.
Section 6 is the target layout.

**Companion documents (second pass, same day):** [`interface-redundancy.md`](interface-redundancy.md) (what in the public
interfaces is unnecessary or says the same thing twice), [`effect-features.md`](effect-features.md) (which Effect 4
features replace hand-written code here) and [`cloudflare.md`](cloudflare.md) (running on Cloudflare Workers and
Durable Objects).

**How sure this is.** The findings marked *checked* were re-read in the code by the author of this document. The
others come from the area readers and carry their line references; none was confirmed by running a test. Where a
reader wrote "not verified", this document says so.

---

## 1. What the full read changes

The earlier evaluation ([`../evaluation/2026-12-10-interface-evaluation.md`](../evaluation/2026-12-10-interface-evaluation.md))
read the stores, the projector runtime and the sync modules by outline. Its direction holds: make the query the
central read concept, split the package, narrow the store contract to a core plus capabilities, fix the command
result. The full read confirms that direction and changes its size and its order.

### 1.1 Corrections to the evaluation

| The evaluation said | The code says | Consequence |
|---|---|---|
| "Four members of the shared interface exist only on Postgres." | True, and it is the smaller half. **No store implements the service.** Each of Postgres, SQLite and memory has four or five members that are `Effect.die`, plus `getPendingChains(scope)`; the key-value store dies on three members, on `append({ validatedAgainst })` and on any sequence bound. *Checked* (KV:1765, KV:2162; matrix rows in `module-map/11`). | Capabilities are not a tidy-up. They are the only honest description of what exists. |
| "A local store with the same events and commands" (the offline row of the comparison with Alchemy). | **Commands cannot run on the key-value store**, which is the phone's store. `CommandBuilder.execute` always calls `captureContext` (`CommandBuilder.ts:700`, through `ContextReads.ts:211`) and always passes `validatedAgainst` (`:841`); the key-value store dies on both. *Checked.* | The library's strongest claim against aggregates (the same commands offline) is not true in this code. Either the key-value store gains a position, or commands gain a mode that needs none. This is a design decision, not a cleanup (section 3.5). |
| "The DAG guarantees that a backlink's parent is there." (README, and the store interface's own comments.) | `append` on **Postgres and memory accepts an event whose parent is not in the store** and stores it with a shortened ancestor closure (PG:2764, PG:2797; Mem:1094-1146). SQLite fails with `ChainExecutionError` (SQ:1612-1633), the key-value store with `MissingCausalParent` (KV:1884). The shared contract test accepts all of these (`test/backlinkTagContract.ts:386-414`). *Checked.* | The central guarantee is enforced by two stores out of four, with two different errors. Every lineage query, scope and deletion check relies on the closure. `B1`. |
| "One shared matcher (`filterMatcher`) defines the semantics for every store." | It defines them for memory, the key-value store and the `subscribe` path. The two SQL stores' `queryStream` and `queryCount` **AND the payload predicates of all filters together** (PG:1387 has a TODO; SQ:614, SQ:767), so two filters with predicates over different tags return nothing. The conflict checks use lineage per filter where reads pool it; Postgres's own comment calls pooled lineage "the bug multi-filter `queryStream` still has" (PG:3318-3321). | The surprising combination rule the evaluation described is not one rule. There are three. `B2`. |
| "`subscribe` has a real contract: no gap and no repeat at the seam." | True on Postgres. On SQLite a replicated insert of an already-held event publishes again, so a subscriber can receive an event twice (SQ:1006-1009); a reader layer and a writer layer built separately never hear each other (SQ:2256, SQ:2283); the contract test accepts either of two resume behaviours (`test/subscribeContract.ts:178`). | `B8`, `B9`. |
| "Command Context Consistency done properly." | The model is right. The implementations differ: memory checks conflicts **outside** its write transaction (Mem:1060 against Mem:1192), so two concurrent commands can both pass; a command with no pinned filter conflicts with **any** later event on Postgres and SQLite (`sql\`true\``, PG:1263-1271, *checked*) and with none on memory (Mem:895-899); `occurredAt` windows are ignored by the SQLite and memory checks; `execute` never retries. | `B3`, `B4`. |
| "Intents are designed to commute, so the result does not depend on the order events arrive in." | True for upserts and deltas. **A delete carries no stamp** (`projector/Emit.ts:312`, *checked*; `Combine.ts:124`). An older upsert arriving in a later batch than the delete recreates the row. `Intent.ts:98` mentions a tombstone that does not exist. | The algebra the query engine is to be built on has one hole. It must be closed before "a projection is a query kept warm" is claimed. `B12`. |
| "The registry depends on the store (`eventId`, `liveEventNode`)." | True, and **neither method has a caller in this repository**, tests included. They are the only reason `EventRegistry.ts` imports a service. Their error handling is also wrong twice over (`EventRegistry.ts:1153`, `:1175`, `:1240`). RouteLab's commands do call `eventId`. | Cutting the registry free of the store is a small, mechanical change here, and a migration in RouteLab. |
| "`InMemoryProjector`'s `subscribe` mode is Postgres only." | The comment says so; memory and SQLite implement `subscribeToLatestSequence` too. The modes that fail are `poll` and `subscribe` on the key-value store. | The embryo of the query engine is closer to store-neutral than stated, except on the store that matters for the phone. |
| "The root import pulls in Postgres projector builders and `effect-wide-event`." | Also the `pgsql-parser` WebAssembly module, `@effect/sql-pg` and `effect/rpc`: 50 modules in all. And every store entry point loads `SyncClient`, `SyncProtocol`, `PushScheduler` and `ReplicationStream`, because the stores import the `Fetcher` tag for `replicateFromRemote`. *Checked* by walking value imports. | The sync cut starts in the stores, not in `index.ts`. |
| "Sync should leave the core and return later as its own package." | Agreed, and it should not return as it is. Results come back in a different order than the client pairs them (`SyncServer.ts:557` against `SyncClient.ts:434-438`, *checked*); a duplicate chain, documented as success, is counted as a rejection and parked (`SyncClient.ts:447-454`); a storage error after a successful persist is a defect that kills the batch (`SyncServer.ts:440-443`); the worker, `pushOnce` and `drainPending` have no test; the library has no `Sender` and no RPC client. A Postgres store cannot pull and a key-value store cannot be a hub. | `B13`–`B16`. |
| "The stores work in production; they diverge in documented ways." | They also diverge in undocumented ways, and the Postgres store has defects that are not divergences: **every `queryStream` and `queryCount` runs its SQL twice** (a debug log evaluates `query.raw`, PG:1350, PG:1438, *checked*); the NOTIFY function, the channel and three index names are shared by every store table in a database; a hub adds a sync side-table row per append that nothing removes; a legacy migration re-runs on every boot. | `B5`–`B7`, `B17`. |
| "Remove RouteLab leftovers" as a list of eight items. | The inventory is larger and includes behaviour, not only names: two `UserAccountCreated` payload indexes created on every Postgres store (PG:906-912, *checked*), the RPC header `x-routelab-rpc`, span attributes `routelab.sync.*`, nine environment-variable names in comments with one real `process.env` read in library code (`projector/Runtime.ts:273`), a published test entry point with a database named `routelab` and a password (`projector/testing.ts:24-31`). | Section 4. |

### 1.2 What the evaluation got right, now with evidence

- `seal()` returns `this` (`EventRegistry.ts:1113`). `.emits([...])` is metadata and a span attribute only
  (`CommandBuilder.ts:619`, `:628`). `materializeStreamContext` has no caller. `EventStoreReader` and
  `EventStoreWriter` are hand-written copies, and the copies have drifted (`getPendingChains` signature;
  `@deprecated` on one and not the other).
- SQLite returns the stored JSON as `payload` on every read path (SQ:2345-2346, *checked*). No test covers it.
- Ten of the 25 `EventStore` members are sync bookkeeping, four are optional Postgres reads, one is pruning, and
  ten are the core.
- Four projector builders coexist; the two classic ones share one 2,441-line file and about ten copied blocks.

### 1.3 The size of the work, restated

The evaluation's stage 1 ended with "one conformance suite passes on all four stores with no store-specific skips".
With the matrix in hand, that sentence hides four decisions that only the owner can make, and they should be made
before any store code is touched:

1. **The missing-parent rule.** Refuse on every store (recommended; it is what the README promises), and with which
   error. Replication already refuses.
2. **Position.** Whether the key-value store gets a position that `captureContext` and conflict checks can use
   (per-writer heads already exist in its cursor), or whether sequence numbers become a `Sequenced` capability and
   commands declare that they need it.
3. **The combination rule for a list of filters.** Recommended: a list is a union; each filter is evaluated on its
   own (tag, window, ids, predicate and lineage). That is what the conflict checks already do and what the
   Postgres comment asks for. Pooled lineage goes.
4. **Whether SQLite decodes.** Recommended: yes, as the other three do. The exception exists for a phone store
   that the phone no longer uses.

---

## 2. Divergences and bugs

Severity: **A** breaks a stated guarantee or loses or duplicates data; **B** wrong result or wasted work in normal
use; **C** edge case, misleading report or unbounded growth. "Stores" lists the implementations affected.

### 2.1 Store contract

| Id | Sev | What | Stores | Evidence |
|---|---|---|---|---|
| B1 | A | `append` does not check that an external parent is stored; the event is written with a shortened closure. The two stores that do check raise different errors. Pinned by the conformance cases "refuses a target the store does not hold as MissingCausalParent, not a tag mismatch" and "a loan of a book the store does not hold is refused and stores nothing" (`it.fails` on all three stores, T03). Fixed on all three stores by T18 (PR38): `planAppend` refuses the append with `MissingCausalParent` naming the event's tag, the backlink and the parent. | fixed (T18, PR38); before: PG, Mem accept; SQ `ChainExecutionError`; KV `MissingCausalParent` | PG:2764, 2797; Mem:1094-1146; SQ:1612-1633; KV:1884; `test/conformance/backlinkTagContract.ts`, `appendContract.ts` |
| B2 | A | Several filters in one read: payload predicates are AND-ed across filters in SQL, evaluated per filter in memory and in `subscribe`; lineage is pooled in reads and per filter in conflict checks. The same filter list selects different events in `queryStream`, `subscribe` and the conflict check of one store. The lineage half is tracked as B38. Pinned: "filters with different payload predicates each select their own events" (`it.fails` nowhere). Fixed on Postgres by T23 (PR40): one filter compiler (`PostgresFilterSql.ts`) for reads, counts, conflict checks and context batches; `subscribe` matches the stored row. Fixed on SQLite by T23 (PR41): `SqliteFilterSql.ts`, the same callers. | PG, SQ fixed (T23, PR40, PR41) | PG:1172, 1387, 3177, 3318-3321, 3395; SQ:614, 767, 2004-2012; `FilterMatch.ts:64-80`; Mem:908-917; `test/conformance/multiFilterContract.ts` |
| B3 | A | The optimistic-lock check runs outside the write transaction, so two concurrent appends validated against the same context can both succeed. Pinned: "of two concurrent appends against one context, … exactly one wins", with the scheduler yielding after every operation (`it.fails` nowhere). Fixed on memory by T21 (PR60): the check runs on the state read inside the write's transaction; a test runs 50 concurrent appends against one context and exactly one succeeds. | Mem fixed (T21, PR60) | Mem:1060, 1192; `test/conformance/appendContract.ts` |
| B4 | B | A context with no pinned filter conflicts with any later event on the SQL stores and with nothing on memory. A command with no precondition fails spuriously under load on Postgres. Conflict checks ignore `occurredAt` windows on SQLite and memory: that half is tracked as B39. Pinned: "a context with no filters conflicts with nothing" (`it.fails` nowhere). Fixed on Postgres by T23 (PR40) and on SQLite by T23 (PR41). | PG, SQ fixed (T23, PR40, PR41) | PG:1263-1271; SQ:495-556; Mem:895-915; `ContextReads.ts:211`; `test/conformance/appendContract.ts` |
| B5 | B | `queryStream` and `queryCount` execute their SQL twice: `yield* query.raw` inside a debug-log argument runs the statement. Errors of the extra run are swallowed. | PG | PG:1350, 1438 |
| B6 | B | The NOTIFY function, the `event_updates` channel and the index names `idx_tag`, `idx_synced_at`, `idx_lineage` are not per table. Two store tables in one database share notifications (`subscribeToLatestSequence` emits the other table's numbers) and the second gets no indexes. SQLite index names have the same fault. Fixed on Postgres by T06 (PR29): layout 2 names every owned object for its table (`postgresStoreSchema`). | SQ; PG fixed (T06, PR29) | PG:587-595, 642-664, 3463; SQ:364-380 |
| B7 | C | A server store writes a `_sync_status` row per append and never removes it; `localStats` then reports every event as pending. The legacy column migration re-runs on every boot because its `DROP` is commented out, and re-queues synced events. | PG | PG:2900, 1068-1094 |
| B8 | A | `insertReplicatedEvent` publishes to subscribers even when the insert was ignored: an event can be delivered twice and `subscribeToLatestSequence` can emit a number that was never assigned. It also notifies before commit in `append`. `subscribe` drops the re-published event (its stored sequence is behind); `subscribeToLatestSequence` does not. Pinned: "an ignored replicated insert announces no sequence number" (`it.fails` on SQ). | SQ | SQ:1006-1009, 1798; `test/conformance/deliveryContract.ts` |
| B9 | B | Reader and writer layers built separately are separate store instances; with in-process notification the reader never hears the writer. No test builds any of the eight reader or writer layers. Pinned: "a reader view reads and hears what a writer view appends", built from each store's standalone reader and writer layers (`it.fails` on SQ, Mem; memory's reader does not even read the writer's events). Fixed by T20 (PR56): the reader and writer are `Pick`s of the store, memory and SQLite derive both views from one instance (`readerOf`, `writerOf`) and their separate-instance layers are gone; Postgres keeps its two layers (shared database), checked by the same case. | fixed on SQ, Mem (T20, PR56) | SQ:2256, 2283; `module-map/10`; `test/conformance/deliveryContract.ts` |
| B10 | A | Payloads are never decoded: `payload` is the stored JSON, `revisePayload` upcasts never run, and `DateTime`, `Option` and similar fields have their encoded form while the type says decoded. Pinned: "a payload stored in an older shape is read upcast" (`it.fails` nowhere). Fixed by T24 (PR63): SQLite decodes every read with the registry schema through the shared `decodeStoredPayload` (`LiveEventNodeBuilder.ts`); `encodedPayload` keeps the stored bytes. | SQ fixed (T24, PR63) | SQ:77, 2345-2346; `test/conformance/readContract.ts` |
| B11 | B | Sequence numbers are `MAX + 1`; deleting the newest event lets the next append reuse its number, and a saved cursor then skips the new event. `deleteEvents` does not invalidate the event cache, so `getById` returns a deleted event for up to five minutes; failures are cached too. | SQ | SQ:874, 1310-1351, 2045-2081 |
| B18 | B | A multi-event chain is written event by event; a failure in the middle leaves the first part stored. | KV | KV:1976-2010 |
| B19 | C | `scopeProgress.oldestPendingAt` is always `null`; `localStats.blocked` is always 0 on three stores and `uploaded` always 0 on Postgres; `syncedAt` is the append time on all four and never changes; `lastSequenceNumber` is always 0 on the key-value store. | all | KV:1254-1284, 2041; PG:2490, 2854; Mem:1406-1430 |
| B20 | C | Unknown or undecodable stored rows: memory throws a raw schema error, the key-value store a named defect, SQLite cannot detect them, and only Postgres honours `onUndecodable`. A row of an unregistered tag is a `TypeError` on memory, the key-value store and SQLite. Pinned: "a stored row whose payload does not decode is reported to a caller that asks, and skipped", the same through `subscribe`, and "a read that does not ask, and getById, die with StoredPayloadUndecodable" (`it.fails` nowhere). Fixed on memory by T21 (PR60): an undecodable or unknown-tag row is reported to `onUndecodable` on `queryStream` and `subscribe`, else the read dies with `StoredPayloadUndecodable`. Fixed on SQLite by T24 (PR63), the same way; memory, SQLite and Postgres classify a row with one `decodeStoredPayload` (`UNKNOWN_TAG`, `NEWER_REVISION`, `PAYLOAD`). The key-value store is out of the build (KV00). | Mem, SQ fixed (T21, T24; PR60, PR63); KV out of the build | Mem:133; KV:189-211; SQ:2317; `test/conformance/readContract.ts` |
| B21 | C | `insertReplicatedEvent` does not re-hash the event and does not check that its own tag is registered. The key-value store skips a held event before checking parents; memory checks parents first. Fixed on memory, SQLite and Postgres by T19 (PR44): `checkReplicated` (`src/Replication.ts`) re-hashes (`ContentAddressMismatch`), refuses an unregistered tag (`UnregisteredEventTag`) and checks parents, before every store's "already held" shortcut; pinned by `test/conformance/replicationContract.ts`. The key-value store is out of the build (KV00). | fixed on PG, SQ, Mem (T19, PR44); KV out of the build | PG:1730-1850; SQ:914-1016; KV:1571; Mem:675-722 |
| B22 | C | Remote-supplied ids and tags are interpolated into SQL text without escaping. | SQ | SQ:485, 637, 933, 990-992, 1054, 1230 |
| B38 | A | Several filters in one read pool their `tracesTo` lineage: `Filter.or(Item tracesTo n1, Item tracesTo n2)` reads the items that trace to both, not the union (contract rule 3: each leaf on its own). The lineage half of B2, split out so the suite can mark it per store (T03). Fixed in the reference matcher and memory by T22 (PR33) and on the SQL stores by T23 (PR40 Postgres, PR41 SQLite). | all fixed | `test/conformance/multiFilterContract.ts` ("filters with different tracesTo each select their own lineage"); B2's evidence |
| B39 | B | A conflict check ignores the context's `occurredAt` window: an event outside the window landing after the snapshot fails the append (rule 3: the check evaluates what was read). The window half of B4, split out so the suite can mark it per store (T03). Owned by T21 (memory) and T23 (SQLite). Fixed on SQLite by T23 (PR41) and on memory by T21 (PR60). | SQ, Mem fixed (T23, T21; PR41, PR60) | `test/conformance/appendContract.ts` ("a context pinned to an occurredAt window ignores a later event outside it"); SQ:495-556; Mem:895-915 |
| B41 | B | A payload string holding U+0000 or an unpaired surrogate (`"\u0000"`, `"\ud800"`: `Arbitrary.schema` of `Schema.String` draws both) was stored by memory and SQLite and failed on Postgres with a raw `PersistedStorageError` (`22P05`, `22P02`: `jsonb` refuses both). Found by the store laws (V03 part 1, PR53) and fixed before they merged by ID02 (PR28): the payload encode step refuses such strings on every store (`PayloadNotCanonical` inside `ChainExecutionError`), and the history generators no longer draw them. | fixed (ID02, PR28); before: PG fails, Mem and SQ accept | `ChainResolution.ts` (`normalizePayload`); `laws/History.ts` |
| B42 | A | `append` takes a chain whose backlink names a node later in the same chain (a child before its parent): `planAppend` counts every id of the chain as present, and the child's closure gets the parent's id but none of the parent's ancestors. Contract rule 1 says "earlier in the same chain"; the store keeps a shortened lineage. Found by the store law "a non-extension order as one chain fails with MissingCausalParent and stores nothing" (`src/test/StoreLaws.test.ts`, V03 part 1, PR53; `it.fails` on all three stores). One event per append is refused correctly. | PG, SQ, Mem | `AppendPlan.ts:82-93, 117-121, 178`; `laws/StoreLaws.ts` (`missingParent`, `delivery: "chain"`) |
| B17 | C | Postgres smaller items: `getById` takes a second pool connection inside a transaction (3246); the cache-hit counter counts misses (3253); `captureContext` returns an empty `PersistedStorageError` (3450) and several other sites drop the cause; expected `OptimisticLockError`s are logged as errors (2985); `deleteEvents` scans the table (comment at 2360 says otherwise); a `live: false` reader on a fresh database fails with a raw `SqlError` (1120); `public` is hard-coded (611, 627, 1070); per-row `JSON.stringify` and `Effect.runSync` in the read path (1442-1460, 3650). | PG | as cited |

### 2.2 Definitions, chains, commands

| Id | Sev | What | Evidence |
|---|---|---|---|
| B23 | B | `provide({ x: undefined })` removes the slot and drops the backlink key: the chain reports itself satisfied and the event is appended without that backlink. `compose` with an `undefined` mapping has the mirror fault. | `DraftEventChain.ts:585, 646, 678-681` |
| B24 | B | `EventRegistry.add` accepts a duplicate tag (overwrites the definition, adds a second graph node). `addBacklink` can target the tag itself or a later tag. | `EventRegistry.ts` (`add`, `addBacklink`); map 01 |
| B25 | B | `registry.eventId(tag)`: a storage failure or a defect is reported as "this id does not exist"; a missing id is logged as an infrastructure failure. `liveEventNode(tag)` re-wraps its own tag-mismatch error. | `EventRegistry.ts:1153, 1175, 1211, 1240` |
| B26 | C | Ghost nodes: the `backlinks` proxy answers every key, including unknown ones; `fetch` does not check the resolved tag; the `id` effect can fail with an error its type does not list. Fixed by T29 (PR81): the walk is opt-in, `withAncestors` (`Ancestors.ts`), whose `backlinks` holds exactly the declared keys, whose fetches check the tag, and whose steps fail with `AncestorError`. | fixed (T29, PR81); before: `GraphNode.ts:358-387, 416-417`; `test/Ancestors.test.ts` |
| B27 | C | `canonicalStringify` ignores `toJSON` (a `Date`, `Map` or `Set` hashes as `{}`), throws on `bigint` and does not terminate on a cyclic value. Safe only because callers pass encoded payloads; nothing enforces that. | `EventHash.ts:101-130` |
| B28 | B | Command execution: preconditions fail fast under unbounded concurrency, so which violation is reported depends on timing; `.queryById` runs outside the captured context and turns a missing id into a defect; a `.queryById` key silently replaces a `.query` key of the same name; builder methods called after `.handler()` type-check and throw. | `CommandBuilder.ts:351, 730-778, 796-799, 899` |
| B29 | C | `concatAllScoped` types `namedIds` as `{}` while the stores return `"i:name"` keys; `concat` takes the registry of the first chain without comparing. | `DraftEventChain.ts` (`concat*`); Mem:1048 |

### 2.3 Projectors

| Id | Sev | What | Evidence |
|---|---|---|---|
| B12 | A | Deletes are unconditional and unstamped. Within a batch the combiner orders a delete against upserts; across batches nothing does, so an older upsert that arrives later recreates a deleted row. No test. | `projector/Emit.ts:312`; `Combine.ts:124`; `internal/ModelTable.ts:113`; `Intent.ts:98` |
| B30 | B | A bounded step of a declared projector cannot skip an event whose payload does not decode: it fails with `StepFailed(ApplyFailed)` on every run. The long-running tenure skips and records the same event. | `projector/Runtime.ts:700` against `:1085-1105` |
| B31 | B | `Drain.settleUnit` discards a `Busy`, `Paused` or `SetupMismatch` outcome and reports `CaughtUp`; `Drain.Failed` reports zero steps and zero applied events even when earlier steps committed. | `projector/Drain.ts:234, 254, 458-461` |
| B32 | B | The two classic builders resume differently: `RelationalProjector` after the checkpoint, `FreeRelationalProjector` at the checkpoint (re-delivering one event). The free builder reports no last error and stops silently if its handler returns. | `RelationalProjector.ts:859, 1990, 2426` |
| B33 | C | The subscription producer fibre is never joined, in the classic loop and in the declared `runLeased`; a failing subscription can leave the projector idle without ending it (not verified by a run). `runUntilCaughtUp` loads the whole backlog into memory. | `RelationalProjector.ts:905, 2055`; `projector/Runtime.ts:773-786, 845-855` |
| B34 | C | Steps and the drain bound their reads at the head; the runtime and the feed bound them at the safe frontier. The argument that the head is safe is in a comment and in no test. | `projector/CatchUp.ts:15-20, 472, 506`; `Drain.ts:270` |
| B35 | C | Setup: an `escape` is identified by `run.toString()`, so a minifier change re-runs setup; `Diff` ignores CHECK constraints, foreign keys, partitions and triggers; migrations are plain strings run through `sql.unsafe`. | `projector/Builder.ts:204`; `Diff.ts`; `Setup.ts` |
| B36 | C | `InMemoryProjector` `poll` mode advances its position even when the refold failed, and `executeLive` ignores `startFrom`. | `InMemoryProjector.ts:329, 408-409` |

### 2.4 Sync

| Id | Sev | What | Evidence |
|---|---|---|---|
| B13 | A | `processBatch` returns results in dependency order; `pushOnce` and `submitWithinBytes` pair `results[i]` with `batch[i]`. When a batch holds a chain that depends on another, acknowledgements and rejections land on the wrong chains. Two error types carry no `chainId`, so the client cannot re-pair. | `SyncServer.ts:542, 557`; `SyncClient.ts:188-192, 434-438` |
| B14 | A | `DuplicateChainError` is documented as success and handled as a rejection: the events are never marked synced and are parked after five attempts. | `SyncProtocol.ts:88-93`; `SyncClient.ts:447-454` |
| B15 | A | A storage error after a chain was persisted hits a placeholder `Effect.die("TODO: catchTags() not implemented…")` and kills the whole batch. A storage error while checking parents is reported as a missing parent, which the client treats as final and parks. | `SyncServer.ts:314, 440-443` |
| B16 | B | The worker has no backoff on retryable verdicts (100 ms loop; `retryAfterMs` is never read), reports a storage failure as "nothing to do", and has no test. `Replicator.run` never records its run or watermark, although its comment says it does. `fetchByFilter` lists ancestor ids without asking the gate about them. | `SyncClient.ts:403-408, 640-641`; `Replicator.ts`; `SyncServer.ts:810-816` |
| B40 | B | `getPendingChains` grows a chain forward from each root, so an event with pending parents under two roots (`e` under `d` and `f`) lands in the first root's chain, and its other parent in a later chain: the chain is sent before one of its parents. The connected-component reading the comments claim would keep them together. Kept as is by T19 (behaviour unchanged); `budgetBy: "component"` selects by true components but still builds chains this way. | `PendingChains.ts` `buildPendingChains`; `src/test/PendingChains.test.ts` ("chains from each root") |

### 2.5 json-logic-effect

| Id | Sev | What | Evidence |
|---|---|---|---|
| B37 | B | The SQL compiler accepts 11 operators; the type `TypedRulesLogic` admits about 35; `json-logic-js` evaluates all. A predicate that type-checks can be a defect in `queryStream` and "no match" in `subscribe`. The two SQL dialects differ from each other (number against a numeric string; dates as timestamp or as text) and from the in-memory engine (nulls, missing fields). The third argument of `<` and `<=` is dropped. `JsonLogicError` is not exported and is not an `Error`. Fixed by T25: the operator set, the type and `JsonLogicError` in PR45; one semantics (DR-02) in the three engines in PR51, pinned by `PredicateConformance.test.ts`. | `packages/json-logic-effect/src/jsonlogic-to-sql.ts`, `jsonlogic-types.ts:52-80`; `FilterMatch.ts:4, 23-27` |

---

## 3. Module by module, with its neighbours

Each subsection names the modules, the evidence, and the decision. "Move" names the target in the layout of
section 6.

### 3.1 The registry and its evolution

*Modules:* `EventRegistry.ts` (1,426), `BacklinkMigration.ts` (550), `Commutativity.ts` (328), `GraphNode.ts` (434),
`LiveEventNodeBuilder.ts` (144).

- **Split `EventRegistry.ts` in three.** (a) The registry class and its definition types. (b) The path builder and
  its types (`EventRegistry.ts:300-570`: `PathBuilder`, `createPathBuilder`, `extractPathSteps`, the proxy), which
  are self-contained and used only for commutativity declarations: new file `CommutativityPath.ts`. (c) The
  store-backed schemas `eventId(tag)` and `liveEventNode(tag)`: new module `StoreSchemas.ts`, as free functions
  `eventIdSchema(registry, tag)` and `liveEventNodeSchema(registry, tag)` that require `EventStoreReader`. With (c)
  gone, `EventRegistry.ts` imports no service. Fix `B25` while moving.
- **Delete from the registry:** `HistoryGrade` and `GroupMetadata.grade` (never read); `schemaGraph` and
  `findNodeIndexByTag` (built on every `add`, read by nothing outside the file) unless `tagsReaching` is kept, in
  which case keep only an adjacency map; the unused type helpers `GetFlattenedTransitive`,
  `GetFlattenedTransitiveAsTuple`, `GetNestedTransitive`, `CausalNode`, `RegistryEventUnion` (also wrong, `:1371`),
  `BacklinkTargetTags`; the commented-out blocks (`:10-26`, `:229-244`); the `Created_v\d+` span attribute and the
  span name `CommandRegistry.validateEventId`.
- **Decide `seal()`.** It is a type-only narrowing (`:1113`). Recommended: keep the name, make it real: freeze the
  registry's maps and have `EventStore` layers and `CommandRegistry` accept only `SealedEventRegistry` (they already
  do in their types). Make `add` reject a duplicate tag and `addBacklink` reject a self or forward target (`B24`).
- **Rename `Commutativity.ts` to `AppendChecks.ts`.** It holds `enforceCommutativity`, `enforceBacklinkTags`,
  `backlinkTagMismatch`, `backlinkPathEntry` and `presentBacklinks`: everything a store checks at append. Postgres
  and SQLite inline the tag check (PG:2790-2810, PG:1777-1809; SQ:1664-1681) where memory and the key-value store
  call `enforceBacklinkTags`; all four should call the one function (it becomes part of the shared append pipeline,
  3.6).
- **Combine the two typed ancestor walks.** `GraphNode.ts` (`BaseGhostNode`, `GetGhostTransitive`) and
  `BacklinkMigration.ts:73-111` (`ClosureNodeSingle`, `ClosureBacklinks`) are parallel shapes for "a node and its
  typed ancestors". Keep the closure shape (plain data, already loaded) and express ghosts on top of it.
- **Nodes: one plain event type.** The evaluation's point stands. Concretely: `StoredEvent` (id, tag, decoded
  payload, `occurredAt`, direct parent ids, ancestor closure) as plain data; `EncodedEventNode` stays as the
  undecoded view; ghosts (`backlinks.x.fetch`) become an opt-in wrapper `withAncestors(event)` in its own module.
  `sequenceNumber`, `persistedAt` and `syncedAt` move to a `StoredAt` envelope that only sequenced or syncing
  stores fill. `BasicLiveEventNode` (one user, `CmdRegistry.ts`) is deleted. Fix `B26` in the wrapper.
- **`BacklinkMigration.ts` stays**, with two repairs: bound the per-instance cache (it is an unbounded `HashMap`)
  and cache failures; SQLite stops creating two migrators (SQ:827, SQ:844).
- **Type-level cost.** Nothing new beyond the evaluation; the deletions above remove the uncapped recursive helpers.
  The measurement (chained `.add` against an object literal against a class per event) is still to do and still
  decides the definition style.

### 3.2 Ids and hashing

*Modules:* `EventHash.ts` (237), `Uuid7.ts` (46), `DisplayAlias.ts` (69), `display-alias.ts`.

- **`EventHash.ts`: split the wire bridge out.** `toWireEventId`, `fromWireEventId`, `toWireBacklinks`,
  `toWireEventIds` are sync concerns: move to the sync protocol module. Merge the two copies of the multihash
  build (`:172-177`, `:192-196`). Make `canonicalStringify` reject what it cannot represent (`B27`) instead of
  hashing it as `{}`. Give `EventIdString` a length check.
- **`Uuid7.ts` stays internal** (the four stores use it for instance and chain ids). Rename to
  `internal/Uuid7.ts`.
- **`DisplayAlias.ts` stays in core, loses its own entry point.** It is 69 lines with no import. Delete
  `display-alias.ts` and the `./display-alias` export.

### 3.3 Chains

*Modules:* `DraftEventChain.ts` (1,186), `EventChain.ts` (258), `PendingChains.ts` (83).

- **Add the resolver that the stores are missing.** `DraftEventChain.ts` exports no way to turn a chain into
  events. Each store repeats: look up refs and slots, default `occurredAt`, encode the payload, hash, collect
  `namedIds` (Mem:940-1048, KV:1775-1859, SQ:1450-1539, PG:2545-2632). New function in a new module
  `ChainResolution.ts`: `resolveChain(registry, chain, now) → { events: ResolvedEvent[], namedIds }`, pure except
  for the clock. This is the first half of the shared append pipeline (3.6).
- **Fix `B23` and `B29`** in `provide`, `compose` and `concatAllScoped`. Make payload decode failure in `add` a
  typed `ChainExecutionError` instead of a thrown exception (two TODOs at `:444-445`).
- **Delete:** `DraftEventChain.Satisfied`, `UnnamedEventCounts`, `getUnnamedEventCounts()` (no caller).
- **Rename and move `EventChain.ts`.** It is the wire form of a resolved chain, used only by sync. Move it to the
  sync package as `WireChain.ts`. Delete `ChainId` and the seven unused namespace functions (`isValid`, `size`,
  `isEmpty`, `getTags`, `getRoots`, `getLeaves`, `empty`). After this, "chain" has one meaning in core.
- **`PendingChains.ts` becomes the one pending-chain builder.** Today it holds only the options and
  `selectPendingChains`; the discovery algorithm (roots, components, topological sort) is written in each store
  (PG:1912-2036, SQ:1084-1216, Mem:516-638, KV:1456-1546). Move the algorithm here as a function over a small
  port (`pendingRows()`, `parentsOf(id)`), in the sync package. The key-value store's component budget becomes an
  option of the one function.

### 3.4 Filters and predicates

*Modules:* `LineageEventFilter.ts` (200), `FilterMatch.ts` (97), `packages/json-logic-effect`, the SQL condition
builders inside PG (1125-1404) and SQ (462-663).

- **Make the combination rule one rule (`B2`).** Recommended semantics: a filter list is a union; an event matches
  the list if it matches at least one filter; a filter matches on its own tag, window, ids, predicate and
  `tracesTo`. Change `filterMatcher` (drop the pooling at `FilterMatch.ts:64-80`), both SQL builders (group the
  predicate with its own filter; lineage per filter), and delete the special cases the conflict checks carry
  because reads were wrong. This is a breaking change to read semantics and to the replication wire format; it is
  the one the evaluation said to make before publishing.
- **One SQL filter compiler per dialect, used three times.** In each SQL store, `queryStream`, `queryCount` and
  `checkConflicts` build the WHERE clause separately (SQ:593-663 against SQ:740-813 against SQ:495-556; the same
  in PG). Extract `FilterSql.ts` per store: `compileFilters(filters, bounds) → fragment`.
- **One predicate language, stated.** Decide the operator set (recommended: the 11 the SQL compiler accepts),
  narrow `TypedRulesLogic` to it, and make the in-memory matcher use the same set: either `json-logic-effect`'s own
  evaluator (today unused by this library) restricted to that set, or `json-logic-js` behind a validator that
  rejects anything else. A predicate the compiler rejects becomes a typed error at filter construction, not a
  defect at query time. Add a conformance test: every operator, both dialects and the in-memory engine, same
  answers over a table of values including null, missing, numeric strings and dates (`B37`).
- **Predicates see one payload form.** Today SQL sees the stored payload and the Postgres `subscribe` matcher sees
  the decoded one (PG:3177). Rule: predicates are over the encoded (stored) payload everywhere, because that is
  what crosses the wire and what SQL can index. Memory and the key-value store must match on the encoded form.
- **Delete** `GetLineageUnion` (`LineageEventFilter.ts:11`, unused). Move the RouteLab expression-index special
  case out of `jsonlogic-to-sql.ts:288-308` into an option (`literalKeys`) that the Postgres store sets from its
  declared payload indexes.
- **`json-logic-effect` as a package:** export `JsonLogicError` as a real error, delete the sample constants
  (`jsonlogic-types.ts:394-434`), add the `require` condition to `exports`, remove `private`, remove the
  duplicate dependency entry in graph-eventstore's `package.json`.

### 3.5 The store contract

*Modules:* `GraphEventStoreClient.ts` (1,332), `Cursor.ts` (108), `FineGrainedContext.ts` (36), `LocalOnly.ts` (62),
`EventDeletion.ts` (102).

- **Split `GraphEventStoreClient.ts` into four files** and rename the family (`GraphEventStoreClient*` →
  `EventStore*`; no file is a client):
  - `EventStore.ts`: the core service. Members: `registry`, `append`, `getById`, `queryStream`,
    `queryEncodedStream`, `queryCount`, `subscribe`, `captureContext`. Eight members, implemented by every store
    with no `die`.
  - `StoreErrors.ts`: the error classes and `GraphStoreError`. Delete `CycleDetected` (raised by nothing),
    `AnyEmittableEvent`, `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value.
  - `StoreCapabilities.ts`: optional services a store layer may also provide. `Sequenced`
    (`getLatestSequenceNumber`, `subscribeToLatestSequence`, sequence bounds on reads); `Frontier` (`safeFrontier`,
    `safeFrontierChanges`, `readRange`, `unregisteredTagsBetween`); `Prunable` (`deleteEvents`).
  - In the sync package: `SyncQueue` (`getPendingChains`, `markEventsSynced`, `recordSyncFailure`,
    `getPendingLocalEvents`), `SyncInbox` (`has`, `insertReplicatedEvent`), `SyncStatus` (`getParkedEvents`,
    `unparkEvents`, `scopeProgress`, `localStats`) with their types (`ParkedEvent`, `ScopeSelector`,
    `ScopeProgress*`, `LocalTagStats`, `ReplicationResult`). `replicateFromRemote` stops being a store member: it
    is one generic function over `SyncInbox` and `Fetcher` (three identical copies today, and a `die` in Postgres).
- **Derive the reader and the writer.** `EventStoreReader` = `Pick` of the read members, `EventStoreWriter` =
  `Pick<…, "registry" | "append">`; one helper `readerOf(store)` / `writerOf(store)` next to `projectLayer`
  replaces the two or three copies of the member list in every store. Standalone reader and writer layers that
  build their own instance are deleted for the in-process stores (`B9`) and kept for Postgres only.
- **Position.** `queryStream(filters, max, from, readOptions)` takes sequence numbers positionally and
  `FineGrainedContext.atSequence` is a number, which is why the key-value store dies. Replace both with one opaque
  `Position` (the `CursorToken` family in `Cursor.ts` already has two kinds: `seq` and `kv` with per-writer
  heads). `captureContext` returns a `Position`; conflict checks ask "is there a matching event after this
  position"; reads take `{ from?, upTo? }` positions in an options object. The key-value store can answer "after
  these writer heads" from its index, which removes the reason commands cannot run on it. This is the largest
  single design change in the list and needs its own short design note before code.
- **Typed by registry once.** Unchanged from the evaluation: `EventStore<Reg>` as a service factory so methods
  lose their `Reg` parameter; `getById(id, tag)` replaces `makeGetByIdAndTag`.
- **`onUndecodable` is a contract or it is not.** Either every store honours it (memory, key-value and SQLite can
  after `B10`), or it moves to the `Frontier` capability with `readRange`. Recommended: every store honours it;
  the code is a decode in a `Result` and a callback.
- **Doc comments.** Rewrite every member comment in `EventStore.ts` as a contract statement without SQL, JSONB,
  GIN, NOTIFY, `TripCreated`, XLSForm or incident dates (GESC:694, 714-754, 802-850, 864).
- **`LocalOnly.ts` and `EventDeletion.ts` move with their capability**: `LocalOnly` to the sync package (it only
  affects what is pending), `EventDeletion` next to `Prunable`. Un-export `refusalsOf` and `chainBounds`.

### 3.6 What the four stores share

Every store's `append` does the same nine steps in the same order, in its own words:

1. refuse deprecated tags (`ensureEmittable`);
2. resolve the chain and hash each event (3.3);
3. read the external parents (one batched read);
4. refuse a missing parent (`B1`: two stores skip this);
5. derive each event's ancestor closure and `backlink_paths` (Mem:1108-1156, KV:1891-1935, PG:2749-2819,
   SQ:1636-1656; all use `ids.indexOf` inside the loop, quadratic in the chain length);
6. check backlink tags;
7. derive pending `addBacklink` migrations and check commutativity;
8. check for conflicts after the context's position;
9. write what is not already held, assign positions, notify.

Steps 1 to 7 need only a way to read parents. **New module `AppendPlan.ts`** in core:
`planAppend(registry, chain, now, parents: ParentReader) → Effect<AppendPlan, GraphStoreError | ChainExecutionError>`
where `AppendPlan` holds the resolved events with ids, closures, paths and `namedIds`. Each store's `append`
becomes: open its transaction, `planAppend` with its parent reader, its conflict check, its write. That removes
about 400 lines from each store, makes `B1` one decision in one place, and gives the missing-parent error one
type (`MissingCausalParent`).

The same treatment, each one function over a small port: pending-chain discovery (3.3),
`replicateFromRemote` (3.5), `insertReplicatedEvent`'s parent check and closure derivation (four copies:
PG:1730-1850, SQ:914-1016, KV:1566-1660, Mem:664-768; add the hash check and the own-tag check there, `B21`), the
`localStats` classification, the pending predicate (`!isReplicated && !isSynced && !localOnly`, written six times
in two stores).

### 3.7 The Postgres store

*Modules:* `GraphEventStoreClientPostgres.ts` (3,677), `PostgresLiveDelivery.ts` (536), `PostgresUtils.ts` (210),
`DdlHash.ts` (16).

- **Split the 3,677-line file** along seams that already exist in it (line ranges from map 04):

  | New file (under `store-postgres/`) | From | Holds |
  |---|---|---|
  | `Schema.ts` | 553-1123 | DDL, DDL hash, migration, `migrate: false` wait, index creation (one helper for the four copies of create-if-absent at 787, 859, 913, 958 and the three copies of the `pg_index` query) |
  | `FilterSql.ts` | 341-391, 1125-1404 | filters to SQL (3.4) |
  | `Decode.ts` | 107-171, 3586-3677 | row schema, `decodeLiveEventNode`, `toLiveEventNode` |
  | `Caches.ts` | 173-339, 1551-1575 | event cache, parent cache, batched lookups |
  | `Append.ts` | 2501-3016, 1230-1290 | append (on `AppendPlan`), `checkConflicts`, the lock |
  | `Read.ts` | 1292-1549, 3204-3273, 3290-3455 | `queryStream`, `queryEncodedStream`, `queryCount`, `getById`, `captureContext` |
  | `Subscribe.ts` | 2038-2166, 2291-2352, 3021-3198 | `subscribe`, `readRange`, the frontier members |
  | `SyncTables.ts` | 1730-2036, 2366-2499 | the `_sync_status` side table, pending, replicated insert, `localStats`, delete |
  | `Layers.ts` | 3486-3585 | the layers |

- **Fix while splitting:** `B5` (replace `query.raw` with the compiled text), `B6` (prefix every owned object with
  the table name; drop `idx_synced_at`, which no query uses, and `idx_tag`, which the `(tag, sequence_number)`
  index covers; stop creating and dropping `idx_lineage` on every fresh store; delete the unread
  `effective_backlinks` view), `B7` (the sync side table becomes opt-in: a server store does not create it; finish
  or delete the legacy column migration), `B17`.
- **The `UserAccountCreated` indexes become an option:** `PostgresStoreOptions.payloadIndexes: Array<{ tag, field
  }>`, default empty (PG:906-912).
- **`PostgresUtils.ts` splits:** `failureFields` and `failureMessage` are driver-neutral and are exported from the
  package root: move to core `Failure.ts`. `describeSqlError` and the rest stay with the Postgres store.
- **`DdlHash.ts`** is used by both SQL stores and both setup gates: move to core `internal/`.
- **Un-export** what only this store uses: `make`, `tagLineage*`, `payloadFieldIndexOf`, `contiguousEnd`,
  `PendingGap`, `FrontierState`, `FrontierView`, `ListenConnectionError`, `liveNodesCreatedTotal`,
  `decodeLiveEventNode`, `toLiveEventNode`. Delete `subscriptionEventsTotal` (never updated) and the unreachable
  `tapCause` at 2130.

### 3.8 The SQLite store

*Module:* `GraphEventStoreClientSqlite.ts` (2,348).

- **Decide what it is for.** Its comments call it "the mobile store" (SQ:2307) and also say it "runs no phone"
  (SQ:1308); the phone uses the key-value store. Its own test file has one test. The evaluation's stage 6 wants it
  as the storage of a per-scope actor (a Durable Object). Recommended: keep it, as the reference single-writer SQL
  store, and hold it to the full contract.
- **Make it decode** (`B10`): `toLiveEventNode` decodes with the registry schema as Postgres does; remove the
  documented exception from `GraphNode.ts:180-191` and `LiveEventNodeBuilder.ts:14-21`.
- **Fix:** `B8` (publish only rows actually inserted, after commit), `B11` (allocate sequence numbers from the
  meta table; invalidate the cache on delete; do not cache failures), `B22` (bind parameters), `B6` (index names),
  the head-then-subscribe gap in `subscribeToLatestSequence` (SQ:2163-2177), filtering before decoding in the live
  path (SQ:1979-1987).
- **Delete** `SqliteStoreLayer` (same body as `SqliteStoreLayerWith`, SQ:2191 and SQ:2222), `SqliteReaderLayerWith`
  and `SqliteWriterLayerWith` (`B9`; used nowhere), the debug-only subscription counters. One span prefix
  (`graph_eventstore.sqlite.*`), not two.
- **Same internal split as Postgres**, smaller: `Schema`, `FilterSql`, `Append`, `Read`, `Subscribe`,
  `SyncColumns`, `Layers`.
- **Declare the driver.** `@effect/sql-sqlite-node` is a dev dependency only; the store package must name its
  driver as a peer.

### 3.9 The key-value store

*Modules:* `GraphEventStoreClientKV.ts` (2,264), `ListenableKeyValueStore.ts` (36),
`ListenableKeyValueStoreMemory.ts` (47), `KVStoreMetrics.ts` (65).

- **It is the only store with the full sync surface and the only one that cannot run commands.** After 3.5 it
  provides `EventStore`, `Prunable`, `SyncQueue`, `SyncInbox`, `SyncStatus`, and (with positions) contexts; it does
  not provide `Sequenced` or `Frontier`.
- **Atomic chains (`B18`).** `ListenableKeyValueStore` has no batch write. Either add an optional `transact` to the
  port (MMKV and the memory implementation can provide one) or write a chain's events children-last so a partial
  write is always a valid prefix, and document that. Recommended: add `setMany`.
- **Fix:** `oldestPendingAt` (`B19`), `Date.now()` in `recordSyncFailure` (use the clock), the three copies of
  "parked or behind a parked event", the duplicate seed index (`compileSelector` against `pendingInScope`, KV:1165
  and KV:1327), `getPendingLocalEvents` including parked events while `getPendingChains` excludes them.
- **Order.** Reads are in `(occurredAt, id)` order here and in sequence order elsewhere. Under the contract this
  becomes: every store returns parents before children; a `Sequenced` store additionally returns arrival order.
  Folds must not depend on more than that (which is the law the evaluation's stage 4 tests).
- **`KVStoreMetrics.ts` and the listenable store stay with this store**; remove MMKV, Expo, Hermes and "Nokia 3.1"
  from their comments (KV:2072).

### 3.10 The memory store

*Module:* `GraphEventStoreClientMemory.ts` (1,510).

- **It is the reference implementation and must be the strictest**, because the conformance suite and the future
  query engine are tested against it. Today it is the most permissive: no parent check (`B1`), conflict check
  outside the transaction (`B3`), windows ignored (`B4`), raw schema errors (`B20`).
- **Replace the `Graph` structure with maps.** Edges are written and never read; `filterEvents` scans every node.
  A `HashMap` by id plus an array in sequence order plus a per-tag index is smaller and faster.
- **Delete** `InMemoryReaderLayer` and `InMemoryWriterLayer` as separate instances (`B9`); derive views from the
  one layer.
- **Sync members:** it implements `replicateFromRemote`, `insertReplicatedEvent`, `markEventsSynced`,
  `getPendingChains` (no scope) and dies on the rest. Under 3.5 it provides `SyncInbox` and `SyncQueue` through the
  shared functions and nothing else; the sync tests (all of which run on memory) keep working.

### 3.11 Commands

*Modules:* `CmdRegistry.ts` (250), `CommandBuilder.ts` (933), `DomainPrecondition.ts` (182), `ContextReads.ts` (234).

- **Result.** `execute` returns `Result<SequenceNumber, …>`; `append` already returns `ids`, `namedIds`,
  `insertedIds`. Return `{ ids, namedIds, position }` and an optional typed `reply` computed by the handler.
- **`emits` enforced or removed.** Recommended: enforce at run time (compare the plan's tags with the declared
  set; a mismatch is a handler defect) and at the type level by typing the handler's return as a chain whose
  appended tags are within `Emits` (the unused `_Emits` parameter at `CommandBuilder.ts` exists for this).
- **Request context replaces `userData`.** Remove the second argument of `execute` (`:622`), `withUserData`,
  `UserDataSchema`, `defineUserScopedPrecondition`, `UserScopedPreconditionBuilder` (whose `.userData(schema)` is
  stored and never read, and whose `validate` never receives the user data: `DomainPrecondition.ts:123, 153-158,
  173-180`). A command declares the services it needs (`.uses(Actor)`; review round 1, A-05), and they appear in `execute`'s
  requirement channel.
- **One immutable, typed registry.** `defineCommand(...).build()` plus `registerCommand` into a `MutableHashMap`
  becomes `commands.add(definition)` returning a more precisely typed registry, as `EventRegistry.add` does. Rename
  `CmdRegistry.ts` to `CommandRegistry.ts`.
- **Reads.** `execute` requires `EventStore` in full; narrow to the core service. Skip `captureContext` and
  `validatedAgainst` when the command pins nothing (`B4`). Evaluate preconditions with bounded concurrency and
  collect all violations, in declaration order (`B28`). Read `.queryById` inside the captured context and make a
  missing id a typed domain error. Add an opt-in bounded retry on `OptimisticLockError`.
- **Delete:** `materializeStreamContext`, `PreconditionsBinder`, `PreconditionDescription.bindToCommand`,
  `CommandExecutionError`, `CommandMetadata.deprecated`, `PreconditionViolationError.description` and `.context`,
  the unused `reg` fields and `_EReg`, the `inv_<key>_<name>` string-prefix lookup (key preconditions by a
  structured key and drop the two apologetic casts).
- **One word.** ~~"Precondition" everywhere~~ **Superseded by `../decisions/2026-12-domains-and-vocabulary.md` item 4:**
  "requirement" everywhere (`Requirement.ts`, `RequirementFailed`, `Requirement.make`); "invariant" and
  "precondition" are both retired, and the rule kind is `Rule.always`.
- **Tests that do not exist and must:** a precondition rejection through `execute`; `PreconditionViolated`;
  `alsoRefusesWith`; `.queryById`; a conflict producing `OptimisticLockError`; each defect mapping.
- **`ContextReads.ts` stays**, loses the "3 GB Lambda" sizing comment, and takes its row budget as an option.
  It is the seed of the query engine's read layer (deduplicated, memoised reads at one position).

### 3.12 Sync

*Modules:* `SyncProtocol.ts`, `SyncServer.ts`, `SyncClient.ts`, `SyncRpc.ts`, `SyncRpcMiddleware.ts`,
`SyncRpcServer.ts`, `ReplicationStream.ts`, `Replicator.ts`, `StreamState.ts`, `PushScheduler.ts`, plus
`EventChain.ts`, `PendingChains.ts`, `LocalOnly.ts` from core.

- **Out of the core package, as one package with three folders:** `protocol/` (`SyncProtocol`, `WireChain`, the
  wire id helpers from `EventHash`, `SyncRpc`, the middleware contract), `hub/` (`SyncServer`, `SyncRpcServer`),
  `device/` (`SyncClient`, `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`, `PendingChains`,
  `LocalOnly`). One coupling to cut: `Replicator.ts` imports `SyncServer` for `RemoteSourceFromSyncServer`, used by
  one test; move that adapter to the test.
- **The order of the cut.** (1) Move `Fetcher`, `FetchEventResponse` and the sync types out of the files the
  stores and the store contract import, into `sync/Ports.ts`, which breaks the 15-module type cycle. (2) Make
  `replicateFromRemote`, pending-chain discovery and the replicated-insert checks shared functions (3.6). (3) Move
  the sync members to capability services (3.5). Only then can the files move.
- **Fix before it is offered to anyone:** `B13` (return results in request order, and put `chainId` on every
  result), `B14`, `B15`, `B16`. Add tests for `pushOnce`, `drainPending` and the worker against a stub `Sender`.
- **Say what works with what.** A hub needs `Sequenced` (for cursors and counts); a pulling device needs
  `SyncInbox`; a pushing device needs `SyncQueue`. Today that means: Postgres or SQLite or memory as hub;
  key-value, SQLite or memory as device; the requested and standing push tiers only on the key-value store.
- **Application shape to remove or generalise:** `CurrentUser { sub, email }` (the middleware takes a type
  parameter); `RPC_PROTOCOL_HEADER = "x-routelab-rpc"` and the `routelab.sync.*` span attributes;
  `PushSettings.activeSurvey` / `liveLocation` / `backlogInBackground` and `StandingScope.kind` (tiers become a
  list of named selectors with priorities supplied by the application); the legacy watermark migration
  (`StreamState.ts:407-463`); `deviceId` (an opaque `origin` string, checked against the caller on the hub).
- **Delete:** the unused helpers in `SyncServer.ts:882-930`, `getProcessedTime`, the unused protocol helpers
  (`getAcks`, `getErrors`, `getRetryDelay`, `chainValidationError`, `missingParentError`, `syncPersistenceError`),
  `TransportNotConnectedError`, `PushSelector`, `WorkerConfig.concurrency`, `RemoteEventSender.submit` and the
  single-chain request, `Replicator.resolve` and `drainSeed`, `PersistedEventSchema`, `ChainTooLargeError` from
  the wire union.
- **Declare each shape once:** the seed filter (three declarations), the `fetchByFilter` result (four), the
  submit-batch payload (two).

### 3.13 The classic projectors

*Modules:* `RelationalProjector.ts` (2,441), `ProjectorLease.ts` (222), `LeaseSession.ts` (278),
`ProjectorSetup.ts` (321), `ProjectorTrace.ts` (239), `src/AGENTS.md`.

- **Not published.** The evaluation's verdict stands: the two classic builders stay in RouteLab until the declared
  runtime replaces them there. In this repository that means: move `RelationalProjector.ts` out of the root entry
  and out of the public packages, into a package marked private (`legacy-projectors`) that exists only so RouteLab
  can keep importing it during its migration, or delete it here and let RouteLab keep its copy. Recommended: a
  private package for one release, then delete.
- **What the declared runtime borrows from them moves to the declared runtime's package:** `ProjectorLease.ts` and
  `LeaseSession.ts` (merge: one election path, one keepalive statement; the shared-session path ignores the
  heartbeat options today), `ProjectorSetup.ts`'s `lockForSetup`, `readSetupRecord`, `recordSetup` (merge with
  `projector/Setup.ts` into one gate with one version string), `ProjectorLeaseLostError` (own module, so
  `Checkpoint` does not import the lease file), the `BuiltRelationalProjector` and `ProjectorLastError` types
  (shared types module, which breaks the type cycle between `RelationalProjector.ts` and `projector/Runtime.ts`).
- **`ProjectorTrace.ts`:** delete `makeProjectorTraceLogger` and `renderMermaidSequenceDiagram` (no caller, no
  test). Keep `trace` only if it is made lazy (it serialises JSON about three times per event whether or not a
  trace logger is installed); otherwise delete the file and the `effect-wide-event` dependency goes with the
  runtime's own use (one site in `projector/Runtime.ts`), to be replaced by plain spans or made an optional peer.
- **`src/AGENTS.md`** describes a run loop that no longer exists (a 300 ms throttle, a latch). Delete it.

### 3.14 The declared projector: model, intents, emission

*Modules:* `projector/Builder`, `Declaration`, `Ddl`, `Parse`, `Lint`, `SmartTags`, `Intent`, `Combine`, `Rows`,
`Emit`, `Catalog`, `Diff`, `Setup`, `Metadata`, `Lookup`, `internal/ModelTable`.

- **Lift the algebra out.** `Intent.ts`, `Combine.ts` and `internal/ModelTable.ts` are the backend-neutral part,
  with two exceptions to remove: `Intent.Raw` holds an `effect/sql` statement and `Restate.run` takes a
  `SqlClient`. Split `Intent.ts` into `Intent.ts` (upsert, insert, delta, delete, undo, stamp, key: pure) and
  `SqlIntent.ts` (raw, restate) in the SQL package. `ModelTable` becomes public as the **reference applier**: add
  to it what `Emit` does and it does not (key and group validation, the `-infinity` stamp for unwritten groups,
  the touch column, the applied log for undo, miss counting), and property-test `Emit` against it.
- **Close the delete hole (`B12`)** in the algebra before anything is built on it: a delete carries a stamp and
  leaves a tombstone (a row marked deleted with its stamp, or a side table of `(key, stamp)`), so an older upsert
  loses to it in any order. State the law ("any permutation of a set of intents yields the same table") and test
  it with fast-check over `ModelTable`, then over Postgres.
- **Delete** the `Sequential` segment and `Combine.sequential` (never produced by the runtime;
  `Runtime.ts:419` treats it as a no-op), `Intent.stampGreaterThan`, the three diagnostic kinds that nothing
  produces (`Lint.ts:23-25`), the phase labels (`P0.x`) and the comments about a tombstone and `ctx.pending` that
  do not exist.
- **Separate PostGraphile.** `SmartTagSpec`, `ForeignKeyTag`, `OmitTag`, `ColumnSpec.omit` / `rename`
  (`Declaration.ts:23-47`), `SmartTags.ts` and the lint rule `UNKNOWN_FK_TARGET` are one optional layer:
  `projection-postgraphile`. `Emit`'s write ordering reads `tags.foreignKey` (`Emit.ts:721-747`); it must read a
  declared `dependsOn` instead, which the PostGraphile layer fills. The `@omit` comments in the bookkeeping DDL
  (`Checkpoint.ts:27`, `Undecodable.ts:32`, `ProjectorSetup.ts:154`) become an option of that layer.
- **Split `Emit.ts` (855):** `SqlText.ts` (`quoteIdent`, `literal`, array casts and parameters: three copies of
  `quoteIdent` and three of `literal` exist across `Emit`, `SmartTags`, `Diff`, `ProjectorSetup`), `Carriers.ts`
  (parameter binding and the `@effect/sql-pg` array workaround), `Statements.ts` (the renderers), `Emit.ts`
  (ordering and execution). `RelationalProjector.ts` then no longer imports the emitter for `bindableArray`.
- **`Rows.ts`:** the generator's output embeds `pnpm --filter @routelab/projectors-runner generate:rows`
  (`Rows.ts:5-9, 113, 229-231`); make the header text a parameter. Fix numeric columns typed `string` but listed
  as delta-able (`:150-165, :185`).
- **`Setup.ts` and `Diff.ts`:** one gate (3.13); identify an escape by a declared name, not `run.toString()`
  (`B35`); state in the docs what `Diff` does not see.
- **`projector/index.ts`** mixes the model and the runtime in one flat list of namespaces. Two entry points:
  model (`Projector`, `ddl`, `Declaration`, `Intent`, `Combine`, `Rows`, `Emit`, `Diff`, `Setup`, `Lint`) and
  runtime (3.15).

### 3.15 The declared projector: runtime, feed, steps, drain, freshness

*Modules:* `projector/Runtime`, `Feed`, `Consumer`, `CatchUp`, `Drain`, `Checkpoint`, `Freshness`, `ReadFreshness`,
`Process`, `TieredSemaphore`, `Undecodable`, `testing`.

- **Three layers are tangled here; name them.** (a) Store-neutral event delivery: `Feed`, `Consumer.make`,
  `TieredSemaphore`, `Freshness` (they need no SQL; `Feed.test.ts` runs over the memory store). (b) The Postgres
  projection target: `Runtime`, `CatchUp`, `Checkpoint`, `Undecodable`, leases, setup. (c) One deployment's
  hosting: `Drain` (Lambda and SQS in its comments), `ReadFreshness` (a caller with a write token and a list of
  emitted tags), `Process`.
  Layer (a) becomes the delivery half of the future query engine and belongs near core. Layer (b) is the
  `projection-postgres` package. Layer (c) is `projection-hosting`, published only when someone other than RouteLab
  needs it; `Process.ts` (no caller) is deleted.
- **One of each.** `readRange` has a native implementation and two fallbacks with different completeness rules
  (`Feed.ts:419`, `CatchUp.ts:414`) plus a third collector (`Runtime.ts:773`): one function
  `readRangeOf(store)` in the delivery layer. Idle advance to the frontier is written three times
  (`Runtime.ts:807`, `Consumer.ts:470`, the classic builder): one. The lock key expression
  `hashtextextended(key, 0)` is in three files: one module `ProjectionLocks.ts` beside `Checkpoint`.
- **Split `Consumer.ts`** into the declared lane's cursor, the permit service, and `runQueueProducer` (which
  serves only the classic builders and leaves with them).
- **Fix:** `B30` (a step classifies a failing event exactly as a tenure does), `B31`, `B33`, `B34` (bound steps at
  `safeFrontier ?? head`).
- **Configuration.** Nine environment-variable names appear in comments and metric descriptions with no reader in
  the library; the one real read is `process.env["PROJECTOR_BATCH_SIZE"]` (`Runtime.ts:273`). Replace with
  `FeedOptions` and `RuntimeOptions`, and let a host read its own environment through `Config`.
- **`projector/testing.ts`** is a published entry point that reads `process.env` at import and connects to
  `localhost:5432`, database `routelab`, password `password` (`:18, :24-31`). Its helpers (schema per test, table
  dumps) are useful to users; its connection is not. Take the connection from a `PgClient` the caller provides.
- **The notify channel `projection_checkpoint_advanced`** (`Checkpoint.ts:182`) has no listener in the library. Keep
  it as a documented hook or make it an option.

### 3.16 `InMemoryProjector` and the query that is not there yet

*Module:* `InMemoryProjector.ts` (470); neighbours `ContextReads.ts`, `DomainPrecondition.ts`, `Feed`, `Intent`,
`Combine`, `ModelTable`.

The evaluation called `InMemoryProjector` the embryo of the query engine. After the full read the engine's parts
are easier to name, and all of them exist:

| Part of a query engine | Exists today as | State |
|---|---|---|
| Sources as data | `LineageEventFilter` | needs the union rule (3.4) |
| Deduplicated reads at one position | `ContextReads.readContext` | command-only; needs `Position` (3.5) |
| A live tail with a cursor | `EventStore.subscribe`; `Feed` for many consumers | works on every store |
| A fold whose result is order-free | `Intent` + `Combine` + `ModelTable` | one hole (`B12`); `ModelTable` is test-only |
| One-shot and live execution | `InMemoryProjector.execute` / `executeLive` | three live modes; `changes` works on all stores, the other two die on the key-value store; `poll` has `B36` |
| A verdict over a query | `DomainPrecondition` | separate concept today |
| Materialisation | `Emit` to Postgres | Postgres only |

So the engine is an assembly job with three prerequisites from this document: the filter rule, positions, and the
closed algebra. `InMemoryProjector.ts` itself should not grow: keep `execute` and the `changes` live mode as the
compatibility surface, delete `poll` and `subscribe` modes and `executeLiveProjection` (no user), and build the
query module beside it on `ModelTable`. That is the evaluation's stage 2 and is out of scope for the todos that
only reshape existing code; the todo list ends where it can start.

### 3.17 Tests and conformance

- **One conformance suite, exported.** Nine contract files exist under `src/test`; none runs every case on all
  four stores with the same options (per-store flags `contexts`, `sequences`, `parking`; map 10 has the matrix).
  Replace the flags with the capability set a store declares: a case that needs `Sequenced` is skipped for a store
  that does not provide it, and a case asserts that a store without a capability **does not expose the member**
  (not that it dies). Publish the suite in a `testing` package so a fifth store can run it.
- **Pin what is tolerated today:** `subscribeContract.ts:178` (resume position), `backlinkTagContract.ts:386-414`
  (missing parent, `B1`), and add the cases nothing covers on all stores: read order, append idempotence and id
  determinism, multi-filter reads (`B2`), conflict detection including the empty context (`B4`), every JSONLogic
  operator (`B37`), undecodable rows (`B20`), duplicate delivery (`B8`), reader and writer views (`B9`).
- **A differential test.** Generate chains from a small registry with fast-check, append them to memory and to
  each other store, and compare `queryStream` results (as sets, and as parent-before-child orders). This is the
  cheapest way to keep four stores honest and is the seed of the laws in the evaluation's section 5.3.
- **Make `pnpm test` self-contained.** Six test files need a database at `localhost:5432/routelab` and fail
  without it; eight more are skipped unless `PROJECTOR_IT=1`. One flag (`GES_PG_URL`); without it every Postgres
  test is skipped, visibly. Connection settings in one fixture file (they are repeated in six). `fixtures.ts` is
  imported by memory-only tests and drags in `@effect/sql-pg`: split it.
- **Delete** `probe.test.ts` (a debugging probe with a production event). Replace the four re-declared copies of
  `testRegistry` / `seedProjectHierarchy` with one neutral fixture (a library with books, members and loans, as
  the example has).
- **An entry-point smoke test** that imports each `exports` path from `dist`, since nothing tests the export map.

### 3.18 Entry points and packaging

- **Publishing is blocked today** by: `private: true`; a `workspace:*` dependency on a private package with no
  `require` condition; no `prepack`; `OWNER` placeholders (`package.json:10, 13, 14`); `pg`, `@effect/sql-pg` and
  `pgsql-parser` as hard dependencies of every consumer; the SQLite driver undeclared; `effect-wide-event` with an
  unconfirmed licence on the root import path.
- **`splitting: false` with eight entries** builds eight self-contained bundles, so a class such as
  `OptimisticLockError` exists once per bundle and `instanceof` across entry points fails (not verified by a
  build; tags still match). Separate packages remove the question; until then turn splitting on for ESM.
- **Entry points export internals** (`decodeLiveEventNode`, two different `toLiveEventNode`s,
  `liveNodesCreatedTotal` twice, `UNLABELLED`, `resolveCallLabel`) and omit things tests need (`toWireEventId`).
  The split in section 6 gives each package one deliberate export list.
- **Unused configuration:** `emitDecoratorMetadata` and `experimentalDecorators`; `examples.tsconfig.json` (no
  script uses it; the example is never type-checked; `tsx` is not installed).

### 3.19 Small utilities

| Module | Verdict |
|---|---|
| `TransientError.ts` (315) | Postgres-specific (SQLSTATEs, node-postgres messages), exported from the root, used only by projectors. Move to the Postgres projection package. Make `retryTransient` bounded; make `isConflictError` follow `errors[]` as `isTransientError` does. Delete `isLockTimeoutError`, `transientRetrySchedule`, `conflictRetrySchedule` (unused). |
| `PostgresUtils.ts` (210) | Split (3.7). |
| `DdlHash.ts` (16) | Core `internal/`. |
| `KVStoreMetrics.ts` (65) | With the key-value store; un-export `UNLABELLED`, `resolveCallLabel`. |
| `FineGrainedContext.ts` (36) | Rename `ReadContext.ts`; `atSequence` becomes `at: Position`. |
| `Cursor.ts` (108) | Becomes `Position.ts`; `sequenceCursor` and the `@internal` helpers move to store-internal modules. |

---

## 4. RouteLab leftovers

Grouped by what removing them costs. The area files carry the full line lists.

**Behaviour (a consumer other than RouteLab is affected today):**

- Two `UserAccountCreated` payload indexes created by every Postgres store (PG:906-912).
- `execute(payload, userData)` and the user-scoped precondition family (3.11).
- `CurrentUser { sub, email }`, `SyncAuthMiddleware`, exported from the root (`index.ts:116`).
- `RPC_PROTOCOL_HEADER = "x-routelab-rpc"` (`SyncRpc.ts:29`); span attributes `routelab.sync.*`
  (`SyncRpcServer.ts:57-83`).
- `PushSettings.activeSurvey`, `liveLocation`, `backlogInBackground`; `StandingScope.kind` (`PushScheduler.ts`).
- The sync-screen members on the store service (`scopeProgress`, `localStats`, parking) and `deviceId`.
- `HistoryGrade`; the `Created_v\d+` span attribute.
- PostGraphile `@omit` comments in bookkeeping DDL; smart tags in the declaration model (3.14).
- `projector/testing.ts`'s database (`routelab`, `password`); the same literals in five test files.
- `process.env["PROJECTOR_BATCH_SIZE"]` in library code.
- The legacy watermark migration in `StreamState.ts`; the legacy column migration in the Postgres store.
- The RouteLab expression-index case in `jsonlogic-to-sql.ts:288-308`.
- `Rows.render` output naming a RouteLab script.

**Names and examples in comments** (no behaviour): application event names in doc comments across most modules
(`TripCreated`, `NetworkModelCreated`, `OnboardSurveyStarted`, `RespondentRefused`, `UserLoggedInOnDevice`…);
application paths (`apps/observer/…`, `apps/projectors-drain/…`, `apps/event-sync-server/…`, `infra/stack`);
deployment facts (Lambda's 6 MB limit, a 3 GB Lambda, "Nokia 3.1", MMKV, Hermes, Expo); nine environment-variable
names; plan references (`§3e1`, `P0.4`, "feed plan T6", "owner's decision (a)"); dated incidents
(2026-10-28, 2026-11-05, 2026-11-06, 2026-11-08, 2026-11-24…).

**Decision:** incidents are worth keeping as history and wrong as API documentation. Move each to a line in
`packages/graph-eventstore/docs/history/incidents.md` with the date and the rule it produced, and leave in the code
one sentence stating the rule. Replace application examples with the library-loans domain of the example. Do this
per package as the split lands, not as one sweep over files that are about to move.

**Package metadata:** `LICENSE` names "Transport for Cairo / RouteLab" (a fact, keep, but check the intended
holder); `README.md` and `CHANGELOG.md` describe an internal package; `README.md` has a snippet that does not
compile (`:215`), an undefined helper (`openLoansForBook`), a formatter artefact (`yield * `, `:146`), the false
claims "store-agnostic commands" (`:168-170`) and "the DAG guarantees the parent exists", and says "invariants".
The example needs `as any` (`examples/library-loans.ts:96`).

---

## 5. Verdict for every module

Target names refer to section 6. "core" = `graph-eventstore`.

| Module | Verdict | Target |
|---|---|---|
| `EventRegistry.ts` | Split in three; delete dead types, `HistoryGrade`, `schemaGraph`; real `seal` | core `EventRegistry.ts`, `CommutativityPath.ts`, `StoreSchemas.ts` |
| `EventHash.ts` | Keep; move wire helpers out; reject unrepresentable values | core; wire helpers → sync `protocol/` |
| `GraphNode.ts` | Rework: one plain event type; ghosts opt-in | core `Event.ts`, `Ancestors.ts` |
| `LiveEventNodeBuilder.ts` | Merge into the plain event module | core `Event.ts` |
| `BacklinkMigration.ts` | Keep; bound the cache | core |
| `Commutativity.ts` | Rename; all stores call it through the append plan | core `AppendChecks.ts` |
| `Uuid7.ts` | Keep, internal | core `internal/` |
| `DisplayAlias.ts`, `display-alias.ts` | Keep the module; delete the entry point | core |
| `TransientError.ts` | Move; trim | `projection-postgres` |
| `DraftEventChain.ts` | Keep; fix `provide`/`compose`; delete unused helpers | core |
| (new) `ChainResolution.ts`, `AppendPlan.ts` | Create from the four stores' copies | core |
| `EventChain.ts` | Rename, move, trim | sync `protocol/WireChain.ts` |
| `LineageEventFilter.ts` | Keep; union rule; delete `GetLineageUnion` | core |
| `FilterMatch.ts` | Keep as the reference; per-filter lineage; restricted operator set | core |
| `Cursor.ts` | Becomes `Position.ts` | core |
| `FineGrainedContext.ts` | Rename `ReadContext.ts`; position, not sequence | core |
| `CmdRegistry.ts` | Rename; immutable typed registry; delete dead members | core `CommandRegistry.ts` |
| `CommandBuilder.ts` | Keep; result with ids; `emits` enforced; request context; fixes of `B28` | core |
| `DomainPrecondition.ts` | Keep the plain builder; delete the user-scoped one | core `Requirement.ts` |
| `ContextReads.ts` | Keep; budget as an option | core |
| `GraphEventStoreClient.ts` | Split in four; sync members leave | core `EventStore.ts`, `StoreErrors.ts`, `StoreCapabilities.ts`; sync `Ports.ts` |
| `GraphEventStoreClientMemory.ts` | Keep in core as the reference; on `AppendPlan`; maps instead of `Graph`; strict | core `store-memory/` |
| `GraphEventStoreClientKV.ts` | Own package; on `AppendPlan`; positions; batch write | `store-kv` |
| `ListenableKeyValueStore.ts`, `…Memory.ts` | With the key-value store; add `setMany` | `store-kv` |
| `KVStoreMetrics.ts` | With the key-value store | `store-kv` |
| `GraphEventStoreClientPostgres.ts` | Own package; split in nine files; fixes `B5`–`B7`, `B17` | `store-postgres` |
| `PostgresLiveDelivery.ts` | With the Postgres store; un-export internals | `store-postgres` |
| `PostgresUtils.ts` | Split: neutral failure helpers to core, the rest with Postgres | core `Failure.ts`; `store-postgres` |
| `DdlHash.ts` | Move | core `internal/` |
| `GraphEventStoreClientSqlite.ts` | Own package; decode; fixes `B8`, `B10`, `B11`, `B22`; one layer | `store-sqlite` |
| `EventDeletion.ts` | With the `Prunable` capability | core |
| `PendingChains.ts` | Becomes the one pending-chain builder | sync `device/` |
| `LocalOnly.ts` | Move | sync `device/` |
| `SyncProtocol.ts`, `SyncRpc.ts`, `SyncRpcMiddleware.ts` | Move; trim; generic caller type | sync `protocol/` |
| `SyncServer.ts`, `SyncRpcServer.ts` | Move; fixes `B13`, `B15` | sync `hub/` |
| `SyncClient.ts`, `PushScheduler.ts` | Move; fixes `B14`, `B16`; tiers generalised; tests | sync `device/` |
| `ReplicationStream.ts`, `Replicator.ts`, `StreamState.ts` | Move; record runs; delete `resolve`, `drainSeed`, the legacy migration | sync `device/` |
| `RelationalProjector.ts` | Leave the public surface | private `legacy-projectors`, then deleted |
| `InMemoryProjector.ts` | Keep `execute` and `changes` mode; delete the other modes | core, until the query module replaces it |
| `ProjectorLease.ts`, `LeaseSession.ts` | Merge into one lease module | `projection-postgres` |
| `ProjectorSetup.ts` | Merge with `projector/Setup.ts` | `projection-postgres` |
| `ProjectorTrace.ts` | Delete the logger and the diagram; make `trace` lazy or delete | `projection-postgres` or deleted |
| `src/AGENTS.md` | Delete | none |
| `projector/Intent.ts` | Split pure from SQL; stamped deletes | `projection` (pure), `projection-postgres` (`SqlIntent`) |
| `projector/Combine.ts` | Keep; delete `Sequential` | `projection` |
| `projector/internal/ModelTable.ts` | Promote to the reference applier | `projection` |
| `projector/Declaration.ts`, `Lint.ts` | Keep; PostGraphile fields out | `projection-postgres`; `projection-postgraphile` |
| `projector/SmartTags.ts` | Move | `projection-postgraphile` |
| `projector/Ddl.ts`, `Parse.ts` | Keep | `projection-postgres` |
| `projector/Rows.ts` | Keep; header text as a parameter | `projection-postgres` |
| `projector/Emit.ts` | Split in four | `projection-postgres` |
| `projector/Catalog.ts`, `Diff.ts`, `Setup.ts`, `Metadata.ts`, `Lookup.ts` | Keep; one setup gate | `projection-postgres` |
| `projector/Builder.ts` | Keep | `projection-postgres` |
| `projector/Feed.ts`, `TieredSemaphore.ts`, `Freshness.ts` | Keep; options instead of environment names; one `readRangeOf` | `delivery` (store-neutral) |
| `projector/Consumer.ts` | Split in three | `delivery`; `runQueueProducer` → `legacy-projectors` |
| `projector/Runtime.ts`, `CatchUp.ts`, `Checkpoint.ts`, `Undecodable.ts` | Keep; fixes `B30`, `B33`, `B34`; one lock-key module | `projection-postgres` |
| `projector/Drain.ts`, `ReadFreshness.ts` | Keep; fix `B31`; hosting package | `projection-hosting` |
| `projector/Process.ts` | Delete (no caller) | none |
| `projector/testing.ts` | Keep the helpers; connection from the caller | `projection-postgres/testing` |
| `projector/index.ts`, `projector.ts` | Replace by per-package indexes | none |
| `index.ts`, `memory.ts`, `sqlite.ts`, `postgres.ts`, `kv.ts` | Replace by per-package indexes | none |

---

## 6. Target layout

Ten public packages (plus `json-logic-effect`) and one private one. Arrows are dependencies; nothing points up.
An animated before-and-after map of every file is in [`module-restructure.html`](module-restructure.html).

```mermaid
flowchart TD
  jle["json-logic-effect"]
  core["graph-eventstore (core)<br/>registry, ids, chains, filters, positions,<br/>EventStore + capabilities, append plan,<br/>commands, memory store, delivery"]
  testing["graph-eventstore-testing<br/>store conformance, differential tests"]
  pg["graph-eventstore-postgres"]
  sq["graph-eventstore-sqlite"]
  kv["graph-eventstore-kv"]
  sync["graph-eventstore-sync<br/>protocol / hub / device"]
  proj["graph-eventstore-projection<br/>intents, combiner, reference applier"]
  projpg["graph-eventstore-projection-postgres<br/>declaration, emitter, diff, setup,<br/>runtime, steps, leases"]
  pgl["graph-eventstore-projection-postgraphile"]
  host["graph-eventstore-projection-hosting<br/>drain, read freshness"]
  legacy["legacy-projectors (private)"]
  core --> jle
  testing --> core
  pg --> core
  sq --> core
  kv --> core
  sync --> core
  proj --> core
  projpg --> proj
  projpg --> pg
  pgl --> projpg
  host --> projpg
  legacy --> projpg
```

**`graph-eventstore` (core).** Depends on `effect`, `@noble/hashes`, `json-logic-effect`. No SQL driver, no
`pgsql-parser`, no `effect-wide-event`, no `effect/rpc`.

```
src/
  EventRegistry.ts  CommutativityPath.ts  StoreSchemas.ts  BacklinkMigration.ts
  EventHash.ts  DisplayAlias.ts
  Event.ts  Ancestors.ts
  DraftEventChain.ts  ChainResolution.ts
  LineageEventFilter.ts  FilterMatch.ts
  Position.ts  ReadContext.ts
  EventStore.ts  StoreErrors.ts  StoreCapabilities.ts  EventDeletion.ts
  AppendChecks.ts  AppendPlan.ts
  CommandRegistry.ts  CommandBuilder.ts  Requirement.ts  ContextReads.ts
  InMemoryProjector.ts            (until the query module replaces it)
  Failure.ts
  store-memory/                   (the reference store)
  delivery/  Feed.ts  Consumer.ts  TieredSemaphore.ts  Freshness.ts  ReadRange.ts
  internal/  Uuid7.ts  DdlHash.ts
```

**`graph-eventstore-postgres`**, **`-sqlite`**, **`-kv`.** One store each, split as in 3.7 to 3.9, each exporting
its layer and options and nothing else. Each names its driver as a peer dependency. Each declares, in its layer's
type, the capabilities it provides:

| Store | Core | `Sequenced` | `Frontier` | `Prunable` | `SyncQueue` | `SyncInbox` | `SyncStatus` |
|---|---|---|---|---|---|---|---|
| memory | yes | yes | no | yes | yes | yes | no |
| Postgres | yes | yes | yes | yes | opt-in | yes | no |
| SQLite | yes | yes | no | yes | yes | yes | no |
| key-value | yes | no | no | yes | yes | yes | yes |

**`graph-eventstore-sync`.** `protocol/`, `hub/`, `device/` as in 3.12. Depends on core and `effect/rpc`. Declares
the three sync capability services; the store packages implement them.

**`graph-eventstore-projection`.** `Intent.ts`, `Combine.ts`, `ModelTable.ts`. Pure. This is what the query engine
will fold into.

**`graph-eventstore-projection-postgres`.** Everything that writes read models to Postgres: declaration, parser,
lint, rows, emitter, catalog, diff, setup, runtime, steps, checkpoints, undecodable log, leases, transient-error
classification, the test helpers. Depends on `@effect/sql-pg` and `pgsql-parser`.

**`graph-eventstore-projection-postgraphile`** and **`-hosting`.** Small, optional, published when needed.

**`graph-eventstore-testing`.** The conformance suite parameterised by a store layer and its capabilities; the
differential test; the neutral fixture registry.

**`legacy-projectors` (private).** `RelationalProjector.ts` and `runQueueProducer`, for RouteLab's migration only.

### Order of the moves

The layout cannot be reached by moving files first: the 15-module type cycle and the four copies of the append
pipeline cross every proposed boundary. The order that works:

1. Decide the four rules of 1.3. Write them as contract tests that fail.
2. Inside the one package: cut the cycle (sync ports, registry free of the store), extract `ChainResolution` and
   `AppendPlan`, derive the reader and the writer, fix the stores to the rules. The package still builds as one.
3. Split the store service into core and capabilities; move sync members behind them.
4. Split the big files (Postgres, SQLite, `Emit`, `RelationalProjector` out of the root).
5. Only now create the packages; the moves are then file moves with import rewrites.
6. Commands (result, request context, typed registry) and the intent algebra (stamped deletes, reference applier)
   can proceed in parallel with 3 to 5: they touch other files.

The todo list in [`../plans/2026-12-10-rebuild-todos.md`](../plans/2026-12-10-rebuild-todos.md) follows this order.

---

## 7. What stays open

- **The four rules of 1.3** are recommendations here and decisions for the owner.
- **Type-level cost** was not measured. The definition style (chained `add`, one literal, a class per event) is
  still open and still gates the typed command registry.
- **RouteLab's migration.** Almost every change here breaks RouteLab's imports. The private `legacy-projectors`
  package and a compatibility re-export from the old root (one release) are the proposed cushions; whether RouteLab
  pins the extraction commit instead is the owner's call.
- **Not verified by running anything:** the `instanceof` consequence of `splitting: false`; whether a failing
  subscription surfaces when a producer fibre is not joined (`B33`); whether `getPendingChains` can emit a batch
  with dependent chains in practice (`B13` is real in the code either way); the bigint wrap in the lease heartbeat
  SQL (`LeaseSession.ts:134`); `.d.cts` output for the `require` types.
- **The Postgres integration tests were not run.** Nothing was changed that they cover.
