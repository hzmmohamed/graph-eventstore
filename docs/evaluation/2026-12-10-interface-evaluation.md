# graph-eventstore: interface and design evaluation

**Date:** 2026-12-10. **Status:** evaluation for the owner. No code was changed.

> **Superseded on placement (2026-12-11):** where this evaluation recommends declared scopes or "one actor per
> scope" (sections 2.9 and 5.4), it is superseded: the owner rejected declared scopes, and placement is derived
> ([`../architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)). Its stage 2 (the query registry)
> is designed in [`../architecture/queries.md`](../architecture/queries.md).
>
> **Superseded on Alchemy:** this compares with Alchemy's domain package at beta.84. Since then beta.85 added generated
> HTTP, MCP and CLI surfaces and beta.88 added Verify (proved, explored and sampled rules). See
> [`2026-12-10-alchemy-domain-comparison.md`](./2026-12-10-alchemy-domain-comparison.md) for the current comparison.

**Read for this:** the package source at commit `af5be21` (`packages/graph-eventstore/src`, about 38,000 lines outside
tests), its tests and example, the design record now in `packages/graph-eventstore/docs/` (115 documents, indexed in
its `README.md`), and Alchemy's `@alchemy.run/domain` 2.0.0-beta.84 as vendored in the RouteLab monorepo (commit
`bb8eaa23`, 2026-10-27): its source, its skill references and its documentation pages.

**How deep the reading went.** The public interfaces were read in full: `GraphEventStoreClient.ts`, `CmdRegistry.ts`,
`DomainPrecondition.ts`, `LineageEventFilter.ts`, `FilterMatch.ts`, `Cursor.ts`, `projector/Builder.ts`, the command
execution pipeline in `CommandBuilder.ts`, the `EventRegistry` class and the node types. The four store
implementations, the projector runtime and the sync modules (about 20,000 lines) were read by outline, exports and
doc comments. Findings about them are about their interfaces, and I did not audit their internals.

---

## Summary

1. **The core idea is sound and already distinctive.** Events in one log, linked by typed backlinks into a DAG;
   content-addressed ids; consistency per command, pinned to the exact filters it read. Four stores implement it.
   Alchemy's package has none of this and cannot get it without giving up aggregates.
2. **The library is not yet a library.** It is RouteLab's write side, sync engine and projector host in one package.
   The `EventStore` service has about 30 members; half of them are a phone's sync bookkeeping. The root import pulls
   in Postgres projector builders. Four projector builders coexist. A stranger cannot tell what is the core.
3. **The stores are not interchangeable in the way the README says.** SQLite returns payloads undecoded, so payload
   revisions are not applied there. The key-value store has no sequence numbers, but the query methods take them as
   positional arguments. Four members of the shared interface exist only on Postgres.
4. **There is no query concept.** Reads are spelled five ways: a lineage filter, a precondition's filters, a command's
   `.query()`, an in-memory projector, and a SQL projector. They are all the same thing (named sources plus a fold),
   and `InMemoryProjector` is already the embryo of it. This is the gap the owner described, and it is the right one
   to close first.
5. **Commands are harder to use than Alchemy's, for reasons that can be removed.** A command returns only a sequence
   number, with no ids and no reply. The acting user is a positional `userData` argument. `.emits([...])` is
   not checked against what the handler appends. The package's own example needs `as any` to pass an id.
6. **Two claims about Alchemy did not hold in the vendored version.** I found no "laws" or property testing over
   event permutations, and no MCP generation. Alchemy tests with stories (given, when, then) that fail on any event
   they do not account for, and its `Api` generates typed RPC clients over HTTP, WebSocket and in-process. Both are
   still worth matching. Property testing over orderings is something this library can do and Alchemy structurally
   cannot, because a DAG says exactly which orderings are legal.
7. **Recommended direction:** make the query the central read concept. A query declares its sources (lineage filters
   computed from its parameters) and a fold. From that one definition the library derives the one-shot answer, the
   live answer, the consistency token, the command precondition, and, as a policy, the materialized projection. A
   projector becomes "a query kept warm", and GraphQL or RPC become surfaces generated from the registry. Build the
   in-memory engine first; it is the reference every faster implementation is tested against.
8. **Staged outline:** (0) split the package and remove RouteLab leftovers; (1) narrow the store contract and fix the
   command result; (2) the query registry with an in-memory engine; (3) generated surfaces: RPC, HTTP, MCP, typed
   client; (4) stories and laws; (5) materialization policies and the SQL targets; (6) deployment targets, with a
   Durable Object per scope. Stages 0 to 4 need no database and are the case to publish.

---

## 1. What the library is today

One package, eight entry points, three jobs.

| Job | Modules | Lines (approx.) | State |
|---|---|---|---|
| Definitions and write side | `EventRegistry`, `DraftEventChain`, `CmdRegistry`, `CommandBuilder`, `DomainPrecondition`, `LineageEventFilter`, `EventHash`, `Commutativity`, `BacklinkMigration`, `GraphNode` | 6,500 | The mature core |
| Stores | Postgres (3,700), SQLite (2,350), KV (2,260), memory (1,500), shared interface (1,330) | 11,700 | Work in production; diverge in documented ways |
| Read side | `RelationalProjector` and `FreeRelationalProjector` (2,440), declared `projector/` (9,500), `InMemoryProjector` (470), leases, setup, tracing | 13,500 | Four builders; the declared one is the current design |
| Sync | `SyncProtocol`, `SyncServer`, `SyncClient`, `SyncRpc*`, `ReplicationStream`, `Replicator`, `StreamState`, `PushScheduler`, `EventChain`, `PendingChains` | 5,000 | Hub-and-spoke; built for one phone app |
| Small utilities | `DisplayAlias`, `Cursor`, `Uuid7`, `TransientError`, `PostgresUtils` | 900 | Fine |

The tests are good where they exist: 526 unit tests, 86 Postgres integration tests, and contract suites that run the
same cases against several stores (`subscribeContract`, `deleteContract`, `localOnlyContract`, `encodedReadContract`,
`unionCommutativityContract`, `registry-evolution`). Golden hash tests pin the id derivation.

---

## 2. Interface by interface

Each entry says what the interface is for, how it reads to a newcomer, whether it is modular, and what should change.

### 2.1 `EventRegistry` and its revisions

**For:** the single typed catalogue of events: tag, payload schema, backlinks (one tag, a union of tags, or optional),
group, commutativity rules, and the history of revisions.

**Good.** The registry is immutable and each `.add` returns a more precisely typed registry. Backlink targets must be
tags already registered, so a cycle cannot be declared. Evolution is by revision and not by editing:
`revisePayload` (old shapes decode through an upcast and rows are never rewritten), `addBacklink` (derived at read
time for events stored before the key existed), `deprecate` (readable, no longer writable, rejected at the type level
and again at append). This is a better evolution story than Alchemy's, which has none in the package.

**Problems.**

- **The registry depends on the store.** `registry.eventId(tag)` and `registry.liveEventNode(tag)` build schemas whose
  decode looks the id up through `EventStoreReader`. A pure definition object therefore imports a service, and every
  schema that mentions an id needs a store in context. A `TODO` in the source asks for the store-free variant. The
  check itself also hides failures: a storage error during the lookup is caught and reported as "this id does not
  exist", so an outage surfaces as invalid input.
- **`.seal()` does nothing at runtime** and nothing requires it. `SealedEventRegistry` is a `Pick` of the class.
  The README example never calls it. Either drop it or make the stores and the command registry demand it.
- **Type-level cost is the main scaling limit.** Each `.add` intersects the events record. RouteLab's 259 events
  typecheck only with TypeScript Go and care: one constraint crossed two tag unions and failed with TS2590 at 317
  tags; the first typed commutativity paths ran the compiler out of memory; `PathBuilder` is depth-limited to 10;
  `GetLineageUnion` recurses over the whole backlink graph. A public library needs a stated budget (events, backlink
  depth) and a cheaper form. Two options are worth measuring: one object literal (`defineEvents({ ... })`, a single
  mapped type), or one class per event as Effect Schema and Alchemy do (`class BookLoaned extends Event("BookLoaned",
  { payload, backlinks })`), which also gives go-to-definition and lets a registry be assembled from modules.
- **RouteLab vocabulary in the core:** `HistoryGrade` (`CHRONICLE`, `VERSIONED`, `CHANGELOG`) on groups is a RouteLab
  modelling convention. A span attribute is still computed with `tag.replace(/Created_v\d+/, "")`, from the days of
  version-suffixed tags.
- **Registries do not compose.** There is no merge of two registries, which a library needs (an auth module's events
  plus the application's). The roadmap notes this under "composable registries".

### 2.2 `DraftEventChain`

**For:** building several related events as one value, appended atomically. Nodes are named; a backlink is filled by
a named node, an input slot, or an existing id.

**Good.** This is the library's best piece of API. `Defined` and `Required` are tracked in the type, `store.append`
does not compile for a chain with unfilled slots, and name clashes are type errors carrying a readable message
(`ChainTypeError<"...">`). `compose`, `provide`, `concat`, `concatAll` and `concatAllScoped` cover the real cases.

**Problems.** There are two words for one thing (`DraftEventChain` here, `EventChain` for the wire form). The `concat`
family has three members whose differences are about naming rules; a newcomer needs a table. `append` returns
`never` for an unsatisfied chain, which produces a poor error at the call site compared with the chain's own
`ChainTypeError`. The class is 1,186 lines, most of it types, so it should be the first thing measured for compile
cost.

### 2.3 `CommandRegistry`, `CommandBuilder`, preconditions

**For:** declarative commands: an input schema, named preconditions each with its own filtered reads, extra queries,
and a handler that returns a chain. Execution decodes the input, reads every distinct filter once inside one
snapshot, validates preconditions concurrently, builds the chain, and appends it with
`validatedAgainst: context`. If an event matching a pinned filter landed after the snapshot, the append fails with
`OptimisticLockError`.

**Good.** This is Command Context Consistency done properly: the consistency boundary is exactly what the command
read, per command, and the same precondition is reused across commands. Error classification is right: a refusal is
a value, a handler bug is a defect, only infrastructure fails the effect. Reads are deduplicated and memoized.
`advisory` reads are read but not pinned.

**Problems, most consequential first.**

1. **A command returns `Result<SequenceNumber, ...>` and nothing else.** No event ids, no named ids, no reply. A
   caller that creates an entity cannot learn its id from the command. Alchemy returns a typed reply, the stream and
   its version.
2. **`.emits([...])` is not enforced.** The handler's type ignores it (`_Emits` is unused) and execution does not
   compare the chain's tags with it. It is documentation that can drift.
3. **The acting user is a second positional argument.** `execute(payload, userData)`, `withUserData(schema)`,
   `defineUserScopedPrecondition`. This is RouteLab's authentication shape frozen into the core. The general form is
   a typed request context provided by middleware, required by the commands that read it, which is what Alchemy's
   `RequestContext` and `middleware` are and what Effect's `Context` already gives.
4. **Defining and registering are separate, and the registry is mutable.** `defineCommand(...)....build()` returns a
   definition; `registerCommand` then stores it in a `MutableHashMap` and throws on a duplicate. The `EventRegistry`
   is immutable and typed; the command registry is neither, so nothing can be derived from it at the type level
   (a typed client, for instance).
5. **`execute` requires the full `EventStore`**, not the reader and writer it actually uses.
6. **Leftovers:** `materializeStreamContext` on the registry appears unused by the pipeline; precondition streams are
   found by a string prefix (`inv_<key>_<name>`), which is why two casts with long apologies remain in the handler
   context.
7. **Names.** The file is `CmdRegistry.ts`, the class `CommandRegistry`. "Invariant" and "precondition" both appear
   (the rename of July 2026 is incomplete in comments and in the README). The design record explains the
   difference well (`2026-07-03-preconditions-vs-invariants-duality`): a precondition is checked before one command;
   an invariant is a property of every reachable history. The library only has the first. Section 5.3 uses the second.

The example in the package shows the cost. To loan a book it defines a registry, a command registry, a filter
helper, a precondition with four metadata strings, a command with six chained calls, registers it, and calls
`execute(input, undefined)` with `as any` on the backlinks because the input schema used plain strings. The honest
input schema (`registry.eventId("BookAdded")`) needs a store in context to decode.

### 2.4 The store interface (`EventStore`, `EventStoreReader`, `EventStoreWriter`)

**For:** append a chain; query, count and subscribe by lineage filters; get by id; capture a context for a command.

**Good.** `subscribe` has a real contract (attach before returning, backlog then arrivals, no gap and no repeat at the
seam) and an opaque `CursorToken` that only the issuing store can read. `AppendResult` states the determinism and
idempotence contracts clearly. Errors are tagged and specific.

**Problems.**

1. **The service is three interfaces in one.** Of about 30 members, the core is seven (`append`, `queryStream`,
   `queryCount`, `subscribe`, `getById`, `captureContext`, `registry`). The rest are a device's sync bookkeeping
   (`getPendingLocalEvents`, `getPendingChains(deviceId, ...)`, `markEventsSynced`, `recordSyncFailure`,
   `getParkedEvents`, `unparkEvents`, `scopeProgress`, `localStats`, `replicateFromRemote`, `insertReplicatedEvent`),
   pruning (`deleteEvents`), and Postgres-only reads for the projector feed (`safeFrontier`, `safeFrontierChanges`,
   `readRange`, `unregisteredTagsBetween`). The core file imports `SyncClient` and `SyncProtocol` types. Anyone
   writing a fifth store must implement a sync engine.
2. **Capabilities are optional members or comments.** `safeFrontier?` and friends are "Postgres only".
   `onUndecodable` is "Postgres only: the other stores ignore it". `InMemoryProjector`'s `subscribe` mode is "Postgres
   only". These should be separate services a store provides or does not (`Sequenced`, `Replicable`, `Prunable`,
   `RangeReadable`), so the type says what a deployment can do.
3. **Sequence numbers leak through positional arguments.** `queryStream(filters, maxSequenceNumber,
   fromSequenceNumber, readOptions)`. The KV store has no sequence numbers (`sequenceNumber` is 0 there), and
   `subscribe` already moved to opaque cursors for that reason. Queries should take the same kind of position.
4. **SQLite does not decode.** Its nodes carry the raw stored payload, so `revisePayload` upcasts are not applied and
   `payload` has a different meaning than in the other three stores. The doc comments say so, three times. This is
   the largest behavioural difference between stores and it breaks "swapping stores is a layer swap".
5. **`EventStoreReader` and `EventStoreWriter` are copies**, kept in step by hand (about 250 duplicated lines of
   signatures and comments). Derive them from the capability services instead.
6. **Method-level generics instead of a typed store.** Every method takes `Reg` as a type parameter and the service
   holds `registry: SealedEventRegistry` erased. `getById<Reg, T>(id)` lets the caller pick any tag without a check,
   and `makeGetByIdAndTag(registry)` exists to repair that. A store service parameterized once by its registry would
   remove most explicit type arguments.
7. **The doc comments are RouteLab's.** Examples name `TripCreated` and `networkModel`; several comments describe
   the phone app's sync screen or a dated incident. They are valuable as history and wrong as API documentation.

### 2.5 Lineage filters and queries

**For:** selecting events: one tag, a JSONLogic predicate over the payload, `tracesTo` (ancestors grouped by tag), an
`occurredAt` window, explicit ids, and the `advisory` flag.

**Good.** A filter is plain data. That is why it compiles to SQL, crosses the wire as a replication scope, and can be
compared for equality (context reads are deduplicated by a canonical key). `tracesTo` is typed: only tags in the
event's lineage are accepted. One shared matcher (`filterMatcher`) defines the semantics for every store.

**Problems.**

- **The combination rule surprises.** Within a filter list, tag, window, ids and predicate are evaluated per filter,
  but lineage is pooled: an event must descend from every ancestor named by any filter in the list. So two filters
  with different `tracesTo` do not give a union. Within one filter, several ids under `tracesTo` also mean "all of
  them". There is no "descends from any of these", which is what the chained-filters design of 2026-11-08 ran into.
  This needs either a real boolean structure or a very prominent statement.
- **One tag per filter.** A read of an entity's whole history is a list of filters, one per tag, and the pooled rule
  above then applies to the list.
- **Only "descendants of X" is expressible.** Ancestors are reached by walking ghosts (`node.backlinks.x.fetch`), one
  read per hop. Labelled paths (which backlink was followed) are not queryable; the design record covers this
  (`2026-10-28-graph-storage-for-folds-and-reachability`, `2026-10-28-authorization-as-path-queries`).
- **JSONLogic comes from a sibling package** (`json-logic-effect`) that is not on npm, and `json-logic-js` evaluates
  it in memory. The predicate language is part of the public contract and of the wire format; it should be
  documented as such, with its supported operators.
- **Naming.** `makeLineageEventFilter(registry, tag, options)` takes the registry only for inference. A method on a
  typed handle (`events.BookLoaned.where({ tracesTo, payload })`) would read better and need no registry argument.

### 2.6 Nodes: `LiveEventNode`, ghosts, ids

**For:** what a read returns. A node has the decoded payload, the stored payload, three timestamps, its direct
parents' ids, a lazy "ghost" graph of ancestors (`backlinks.x.fetch`, with `narrow` and `match` on unions), and its
ancestor closure.

**Problems.** Too many near-synonyms: `LiveEventNode`, `LiveEventNodeSingle`, `BasicLiveEventNode`, `GhostNode`,
`EncodedEventNode`, and on one node `backlinks` (ghosts), `immediateBacklinkIds` (ids, optional ones in `Option`) and
`encodedBacklinks` (as stored). "Live" does not mean live. `fetch` on a ghost needs a store in context, so a node is
not a plain value. `syncedAt` is on every node although most deployments never sync. A public version needs one
plain event type (id, tag, payload, time, parents), with stored forms and ghosts as separate, opt-in views.

### 2.7 Content addressing (`EventHash`)

**For:** an event's id is the multibase base32 SHA-256 multihash of its canonical tag, payload, `occurredAt` (whole
milliseconds) and backlinks. Backlink values are parent ids, so the log is a Merkle DAG.

**Good.** This is the property that makes everything else cheap: idempotent append, convergence of devices,
verification of replicated events, stable ids across stores, safe copying of shared ancestors into shards. The
module is small, pure, has no dependency beyond a hash, and has golden tests.

**To state clearly in public docs.** Two honest consequences: the same fact recorded twice at the same millisecond is
one event (the example has to work around this to show a refusal), and `occurredAt` is part of identity, so a
caller-supplied time is an input to the id. Hashing is over the encoded payload as stored, never a re-encoding;
the code is careful about this and the rule deserves one paragraph in the docs.

### 2.8 Projectors

There are four ways to build a read model.

| Builder | Target | Model | Status |
|---|---|---|---|
| `RelationalProjector` | Postgres | Handler per tag runs SQL in a transaction; checkpoint and latch managed | Old; still used |
| `FreeRelationalProjector` | Postgres | Handler receives the stream; steps | Old; still used |
| `Projector.for` (declared) | Postgres | Tables declared as DDL; handlers return intents (upsert, delta, delete, restate, with last-writer-wins stamps); a combiner merges them; batches, feed, freshness, catch-up, drain | Current |
| `InMemoryProjector` | Memory | `events` + `tracesTo` + fold; `execute` once or `executeLive` into a `SubscriptionRef` | Used on the phone |

**Good.** The declared projector has the right algebra. A handler does not write; it returns intents, and intents
are designed to commute, so the result does not depend on the order events arrive in. That is the property an
entity-less, syncing system needs, and it is already property-tested in a small way (`Combine.test.ts` uses
fast-check). Freshness as a declared latency requirement is a good idea that generalizes.

**Problems.**

- **Four builders, two entry points, and the old ones are exported from the root.** `import "graph-eventstore"` brings
  in `RelationalProjector`, leases, setup hashing and `effect-wide-event`. The README says only `./projector` depends
  on `effect-wide-event`; that is not true of the code.
- **The declared projector is a Postgres runtime, not an abstraction.** It carries a DDL parser (`pgsql-parser`), a
  catalog diff, PostGraphile smart tags, advisory-lock leases, a shared feed over `LISTEN`, tiered semaphores and a
  serverless drain. About 9,500 lines. Its tiers are documented in terms of RouteLab's GraphQL server
  (`CONSISTENCY_SCHEMAS`).
- **`projector/testing.ts` is published and hardcodes a database** named `routelab` on localhost with a password.
- **A projector cannot be scoped, and nothing connects it to a question.** It subscribes to tags globally, keeps one
  global checkpoint, and produces tables. Which read needs which table is known only to the application. This is the
  owner's "coarse, eager view".

### 2.9 Sync and replication

**For:** a device keeps a local store, pulls declared scopes (`ReplicationStream` descriptors converged by a
`Replicator`, with watermarks per seed) and pushes pending chains (`PushScheduler`, parking, budgets). The server
side is `SyncServer` behind an Effect RPC group with an auth middleware.

**Assessment.** The ideas are strong: a scope is closed under ancestors; a replicated event's closure is derived
locally from a device and accepted only from an authenticated server source (contract rule 1′); content is
re-hashed at the trust boundary. But the shape is one
application's: a hub and phones, `deviceId`, a `CurrentUser` with `sub` and `email`, a sync screen's counters on the
store interface. It should leave the core package entirely and return later as its own package on top of the
narrowed store contract.

### 2.10 `DisplayAlias`, testing helpers

`DisplayAlias` (short human handles derived from ids, in Jujutsu's alphabet) is 69 lines, pure and useful; it needs
no entry point of its own. Testing help for users barely exists: the in-memory store is the only tool, the contract
suites live under `src/test` and are not exported, and there is no scenario helper. Section 5.3 proposes one.

### 2.11 RouteLab leftovers to remove before publishing

| Where | What |
|---|---|
| `CommandBuilder`, `DomainPrecondition`, `CmdRegistry` | `userData`, `withUserData`, user-scoped preconditions |
| `SyncRpcMiddleware` | `CurrentUser { sub, email }` exported from the root |
| `GraphEventStoreClient` | Sync screen concepts (`scopeProgress`, `localStats`, parking), `deviceId` |
| `EventRegistry` | `HistoryGrade`; the `Created_v\d+` span attribute |
| `projector/Freshness`, `ReadFreshness`, `SmartTags` | gql-api and PostGraphile assumptions |
| `projector/testing` | Hardcoded `routelab` database |
| Doc comments across the stores | The phone app, MMKV, Hermes, questionnaires, XLSForm, dated incidents |
| `package.json` | `pg`, `@effect/sql-pg`, `pgsql-parser` as dependencies of every consumer |

---

## 3. Is the behaviour modular?

**What can be used alone today:** `EventHash`; `DisplayAlias`; `DraftEventChain` with a registry; `filterMatcher`;
the intent combiner (`projector/Combine`, `Intent`).

**What cannot:**

| Coupling | Consequence |
|---|---|
| Registry → store (`eventId`) | Definitions cannot be imported in a browser bundle or a test without a store service |
| Store interface → sync modules | A new store implements sync; a server-only user carries device concepts |
| Root entry → Postgres projectors, leases, `effect-wide-event` | "Core" import is not backend-neutral |
| Commands → full `EventStore` and positional user data | Cannot run a command against a reader and writer pair, or without RouteLab's auth shape |
| Declared projector → Postgres, PostGraphile tags, the drain | The good part (intents) is locked inside the heavy part |
| Four stores → one 1,330-line interface with optional members | Behaviour differences are comments, not types |
| `json-logic-effect` (workspace) | Cannot be installed outside a monorepo until that ships too |

The design record already names the cure: "definitions are pure code; effects are layers" and "every new port ships
with at least two implementations and a conformance test" (`concepts/architecture-roadmap-2026-10.md`). The code
followed the first rule for events and broke it for almost everything after.

---

## 4. Compared with Alchemy's domain package

Alchemy's package is about 12,000 lines. It was read at the vendored commit; a newer release may differ.

| Concept | Alchemy `@alchemy.run/domain` | graph-eventstore today | Verdict |
|---|---|---|---|
| Unit of consistency | Aggregate instance: one writer per key, no transaction across instances | The filters one command read, pinned at append | Ours is more general. Theirs needs "invariant-shaped aggregates" (a `UsernameClaim` aggregate keyed by username), reserve-then-commit policies and sagas for any rule that spans instances |
| Identity | An id schema per aggregate, chosen by the caller | The creation event's content address | Ours converges across devices; theirs is simpler to explain |
| Relationships between entities | Ids in payloads; no structure | Typed backlinks, a DAG, ancestor closure, commutativity rules | Ours; they have nothing comparable |
| Event definition | `class X extends Domain.Event("X", fields)` | `registry.add("X", { payload, backlinks })` | Theirs reads better and costs fewer types. Ours carries more |
| Command | A class: `target`, `input`, `events`, `rejects`, `reply`, `middleware`, span `attributes` | Builder chain, separate preconditions, `emits` unchecked, returns a sequence number | Theirs is clearer and complete (typed rejections, typed reply). Ours has the stronger consistency model underneath |
| Decision logic | `decide(state, command)` pure, returns events or a declared rejection | Preconditions over filtered streams, then a handler building a chain | Theirs is trivially testable. Ours needs the fold written inside each precondition |
| State for decisions | `evolve` fold per aggregate, kept by the platform | Re-read from events per command; folds are ad hoc | A gap: we have no named, reusable fold. The query registry fills it |
| Read model | `View`: sources, key, state, `evolve`, `validate` per read; `get`, `watch`, `list`, `events`, `snapshot` | Projectors to SQL tables, read through an application's GraphQL server | Theirs is a first-class, live, authorized read. Limited to one key: no cross-key query at all |
| Projection to outside stores | `Projection` with a port the application implements | Declared projector with intents, diffed DDL, freshness | Ours is far more capable, and Postgres-only |
| Reactions and processes | `Policy`, `Saga` (durable workflow, compensation, signals), `ExternalSystem`, scheduled commands | None | A gap. Out of scope for a first public release; say so |
| Read-your-writes | `atLeast: { stream, version }` per source, polled | A wait on projector checkpoints by sequence number, implemented in RouteLab's server | Theirs is per source; ours is global and lives outside the library |
| Generated API | `Domain.Api(name, ...commands, ...views)`: typed client methods, HTTP, WebSocket, in-process, middleware | GraphQL mutations generated in RouteLab's server (about 3,900 lines in `apps/gql-api/src/write`), not in the library | A gap, and the most visible one |
| MCP, tool generation | Not found in the vendored version | None | Open for both. Effect 4.1 ships `effect/ai` with `McpServer`, `Tool` and `Toolkit` modules, so a registry-driven generator has something to target |
| Testing | `Story`: given, when, then, rejected, replied, view, clock, stubbed external calls; fails on any unaccounted event. `Domain.verify(Model)` checks the declaration | In-memory store; contract suites internal | A gap in DX. Ours can go further (5.3) |
| Laws or property tests over orderings | Not found | Intent combiner is property-tested; commutativity rules are structural laws checked at append | Neither has a user-facing harness |
| Hosting | One `Platform` port with five factories; `InMemory` and Cloudflare Durable Objects (one object per aggregate instance, view key, policy key); `alchemy deploy` | Postgres server, SQLite, KV, memory; RouteLab runs on AWS Lambda with its own stack | Theirs is one command to deploy. Ours has more stores and no deployment story |
| Offline and local first | Offline intents queued and replayed; a local copy of aggregates is called out of scope | A local store with the same events and commands, convergent sync | Ours. This is the clearest thing aggregates cannot do |
| Schema evolution | None in the package | `revisePayload`, `addBacklink`, `deprecate` | Ours |
| Observability | Automatic spans per command, event, reaction; correlation id; metrics | Spans and wide events in commands and projectors | Comparable |
| Documentation | A manual by concept, a tutorial, an agent skill with templates | One README, one example | A gap |

**What Alchemy's design buys from aggregates,** to be fair to it: single-writer per key gives ordering, storage
transactions and a place to hold a WebSocket, for free, on a platform that sells exactly that unit. The cost is the
one the owner named. The boundary is chosen first and every cross-boundary rule becomes a process. Their own
documentation shows it: uniqueness needs a claim aggregate, a transfer needs a saga with compensation, and "there is
no cross-key query", so lists and search are "a projection into a store you own".

**What to take from it:** the class-per-definition style; rejections and replies declared on the command; request
context and middleware; the `Api` grouping by audience with a generated client; views that are live and authorized
per read; the `Platform` port whose kernel is pure and whose platforms only move JSON; stories.

**What the earlier analysis in the design record adds** (`history/2026-10-28-alchemy-domain-serverless-mechanics.md`):
a per-scope actor is a Durable Object with their commit-plus-outbox shape, with the event DAG as its state and our
folds as its kits.

---

## 5. The gaps, and options for each

### 5.1 The query layer

**What exists.** Five ways to read, none named as a query:

1. `store.queryStream(filters)`: events, not answers.
2. A precondition: filters computed from an input, then a function over the streams. This is a query with a boolean
   result.
3. A command's `.query()` and `.queryById()`: filters whose streams the handler folds by hand.
4. `InMemoryProjector`: tags, a `tracesTo` scope, an initial state, a handler per tag; `execute` or `executeLive`.
   This is a query without a name or parameters.
5. A SQL projector: an eager, global, materialized fold, read through someone else's query language.

RouteLab's `packages/commands/src/lineage.ts` holds "shared folds" that preconditions reuse (whether a direction is
still in the network, and so on). They are queries in everything but name, and they live outside the library.

**What a traced, derivable query needs.**

- **Sources as data.** `sources(params)` returns lineage filters. This is the query's trace: statically, the tags it
  can depend on (in the type); at runtime, the exact filters (with ids). Filters are already plain data, so nothing
  new is needed here.
- **A deterministic fold** over the matching events, whose result does not depend on arrival order. Either the fold
  is a commutative merge (the intent algebra already is one), or the engine sorts by a total order first (the stamp
  `(occurredAt, id)` exists for this).
- **A frontier.** The answer is "the fold of these sources up to this position". The position must be per query, not
  global: a `CursorToken` for the filter set, or a set of event ids the answer includes. "Does this answer include
  my write?" is then a membership test on the ids the command returned, with no sequence number involved.
- **Provenance** on demand: which events produced this row. Stamps already carry the last writer's event id per
  attribute group. Full provenance (every contributing event) is an opt-in the fold can record.

With those four, one definition yields: the one-shot answer (`queryStream` then fold); the live answer (`subscribe`
then fold each arrival, as `InMemoryProjector`'s changes mode does now); read-your-writes without waiting for a
projector (the engine folds the missing tail itself); a command precondition (the query plus a predicate, pinned by
the same filters); a replication scope (the same filters); and a cache (the fold state at a frontier, advanced and
never invalidated, in the words of `2026-10-28-read-side-without-postgres-and-plan-algebra`: "cache fold states at
a frontier, never answers").

**Options.**

| | Option | What it is | For | Against |
|---|---|---|---|---|
| A | Keep projectors, add scope | Per-scope checkpoints and lazy materialization for the declared projector; reads still go through an external SQL or GraphQL layer | Smallest change; keeps the fast path | Does not give a query concept; stays Postgres-bound; nothing to publish |
| B | **Query registry over folds** | `Query(name, { params, result, sources, fold })`; an in-memory engine as the reference; materialization as a per-query policy | One concept replaces five; works on every store; testable against itself; the projector becomes a derived thing | Cross-scope and unbounded reads (search, global statistics) still need an eager store; every read is a named query, no ad hoc joins |
| C | A relational plan algebra in the library | Queries compose (join, filter, aggregate) over fold states; a planner picks fold or table | Ad hoc composition; a GraphQL schema falls out | This is a query engine. Large, slow to get right, and the design record's own verdict on Grafast was that its main win needs a backend that answers composed questions |
| D | Incremental view maintenance | Queries as dataflow (differential or DBSP style) maintained per event | The theoretically right answer to "views that are always fresh" | A research-grade runtime in TypeScript; pg_trickle was this bet and it was withdrawn |

**Recommendation: B, designed so C can grow from it.** Make the fold's state a set of keyed rows written through
the existing intent algebra (upsert, delta, delete, with stamps). Then the same query definition runs in memory (rows
in a map) and in SQL (rows in a declared table, through the existing emitter), and a later composition layer has
relations to compose. Start with the in-memory engine and the memory store. It is the smallest thing that
demonstrates the claim "a query is served from its events, with no projector to wait for", and it is the conformance
oracle for everything faster.

**Is it worth building a query engine?** For B, yes: it is mostly a renaming and unification of code that exists
(`InMemoryProjector`, `ContextReads`, `captureContext`, the intent combiner, `ReadFreshness`). C should wait for
evidence from real queries written against B.

**RPC or GraphQL.** With a query registry the question changes. Both are surfaces over the same entries. An RPC group
has one procedure per query, with a stream variant for live reads. A GraphQL schema has one field per query and one
type per result schema, and RouteLab's existing schema-to-SDL code is the start of that generator. PostGraphile over
projection tables remains valid for queries whose policy is "always materialized in Postgres". The two are not at
odds as long as neither is the definition.

**Limits to state plainly.** A lazily folded query costs time proportional to its sources. Bounded scopes (one
project, one network) are fine; "all events of a tag" is not, and must be declared eager. The design record's rule is
the right one: the split is bounded against unbounded input, not interactive against analytic.

### 5.2 API, client and MCP generation

**Today:** the registries hold enough to generate everything (input schemas, emitted tags, declared errors, summaries,
deprecation), and RouteLab generates GraphQL mutations from them, but outside the library. The command registry is
untyped at the type level, so no typed client can be derived.

**Needed:** a typed, immutable command registry and the query registry of 5.1; then generators as separate small
packages:

- an Effect `RpcGroup` (commands as procedures; queries as procedures and streams), which gives HTTP and WebSocket
  transports and a typed client;
- an `HttpApi` with OpenAPI for consumers outside Effect;
- an MCP server and tool definitions (each command a tool with its input schema and declared refusals; each query a
  tool or resource). Effect 4.1's `effect/ai` has `McpServer`, `Tool` and `Toolkit`; I confirmed the modules exist in
  the installed version and did not study their APIs, so treat this as "there is a target", not a design;
- GraphQL SDL and resolvers, extracted from RouteLab's server.

Grouping by audience, as Alchemy's `Api` does, is the right unit: a generated surface is a chosen subset of commands
and queries with middleware, not the whole registry.

### 5.3 Stories and laws

**Stories** (given events, when a command, then events, a refusal, or a query's value) are cheap here: `given` is a
`DraftEventChain`, `when` is `execute`, `then` compares appended events, and the in-memory store runs it. Adopting
Alchemy's strictness (a story fails on any event it did not expect) costs nothing.

**Laws** are where this library can lead, because the DAG defines legality: any topological order of the events is a
history some replica could have seen. A harness can generate histories from the registry (payloads from each schema's
arbitrary, backlinks from the schema graph), or take a story's history, and then check properties under every sampled
linear order and every split across replicas:

1. **Query determinism.** A query's answer is the same for every order. This catches order-dependent folds, which is
   the standing rule for projectors in the design record and is currently enforced by review.
2. **Conformance.** A materialized query equals its in-memory fold. The same harness tests every store against the
   memory store.
3. **Convergence.** Two stores that exchange their events in any order end with the same events and the same answers.
4. **Invariants.** A user-declared predicate over the whole event set ("a book has at most one open loan") holds
   after any sequence of accepted commands, including concurrent ones against stale snapshots. This is the true
   invariant that preconditions only approximate, and it tests the pinning itself: if a precondition forgot to pin a
   filter, a generated interleaving breaks the invariant.
5. **Evolution.** Old-shape payloads upcast to values the current schema accepts; a migrated backlink points into
   the event's causal past.

fast-check is already a dev dependency and already used for the intent combiner.

### 5.4 Deployment targets

Today: a long-running Postgres server, SQLite, a key-value store on a phone, memory. RouteLab's production runs on
AWS Lambda using code that is partly in this package (`projector/Drain`, `CatchUp`, `ReadFreshness`) and mostly not.

A public library needs one target that deploys in a command. The natural one is the unit the design record keeps
arriving at: **one actor per scope** (the cone of events under a root), holding that scope's log, its fold states and
its live subscriptions. On Cloudflare that is a Durable Object with SQLite storage, which the SQLite store nearly
serves already. It gives single-writer per scope, which makes the append lock and the safe frontier trivial there,
without giving up cross-scope history, because ids are content addresses and ancestors can be copied in. This is
also the honest bridge to Alchemy: their platform port hosts aggregates per key; ours would host scopes per root.

This comes last. It depends on the narrowed store contract and on queries.

### 5.5 Packaging

One package with subpath exports hides the weight and forces every consumer to install `pg`. Suggested split:

| Package | Contents | Depends on |
|---|---|---|
| core | Registry, ids, chains, filters, plain event type, store contract and capabilities, memory store, commands, queries, in-memory engine | `effect`, a hash |
| store-postgres, store-sqlite, store-kv | One store each, plus the capabilities it provides | core, its driver |
| testing | Stories, laws, the store conformance suite | core, fast-check |
| api | RPC, HTTP, MCP, GraphQL generators (may be several) | core |
| projection-sql | Intents, declarations, emitter, diff: the materialization of queries into SQL | core |
| sync | Replication streams, replicator, push scheduler, RPC protocol | core |
| (not published) | `RelationalProjector`, `FreeRelationalProjector`, leases, the drain, the feed | Stay in RouteLab until rebuilt on queries |

`json-logic-effect` ships alongside as its own package.

### 5.6 Documentation

Needed before a public release: a one-page statement of the model with its limits; a tutorial that builds one small
domain end to end (the library-loans example grown to include a return, a query and a story); one page per concept;
an evolution guide; a comparison page with aggregates, stream-per-entity stores, and Effect's own `effect/eventlog`,
which a reader will ask about. `concepts/01-event-sourcing-distilled.md` is a good base for the first.

---

## 6. Recommended direction

**Position the library as: events and their relationships are the model; commands and queries are both defined by
the events they read.** A command reads a context and appends. A query reads a context and folds. A precondition is
a query with a verdict. A projection is a query kept warm. A replication scope is a query's sources. That is one
idea, it is already latent in the code, and aggregates cannot express it.

**An illustration of the target surface** (a sketch to make the direction concrete; names are not proposals):

```ts
const OpenLoans = Query("OpenLoans", {
  params: { book: BookAdded.id },
  sources: ({ book }) => [BookLoaned.where({ tracesTo: book }), BookReturned.where({ tracesTo: book })],
  result: S.Array(Loan),
  fold: { BookLoaned: (rows, e) => upsert(rows, e.id, { member: e.parents.member }),
          BookReturned: (rows, e) => remove(rows, e.parents.loan) },
})

const LoanBook = Command("LoanBook", {
  input: { book: BookAdded.id, member: MemberRegistered.id },
  requires: [OpenLoans.isEmpty(({ book }) => ({ book }), BookAlreadyLoaned)],
  emits: [BookLoaned],
  reply: { loan: BookLoaned.id },
  handle: ({ input }) => BookLoaned.make({}, { book: input.book, member: input.member }),
})

const LibraryApi = Api("Library", LoanBook, OpenLoans)   // RPC, HTTP, MCP, typed client
```

What this fixes at once: the precondition is a named, reusable, testable query; the command declares its refusals
and its reply; `emits` can be checked because the handler returns typed events; the query's dependencies are
visible to the engine, the client and the sync layer.

### Staged rebuild

| Stage | Goal | Main work | Done when |
|---|---|---|---|
| 0. Hygiene | A package a stranger can install and read | Split packages (5.5). Root entry exports only the core. Remove the leftovers of 2.11. Publish `json-logic-effect`. Rewrite doc comments as API docs. Fix the README's claims | `core` installs without `pg`; the example has no cast; no RouteLab name outside `docs/history` |
| 1. Core contract | A store contract that four stores honour equally | Seven-member core service plus capability services. Opaque positions on queries. SQLite decodes like the others. Reader and writer derived. Store typed by its registry once. Export the conformance suite. Commands: return ids and a typed reply; enforce `emits`; request context replaces `userData`; immutable typed registry. Registry: store-free id schemas; composition; measure the cheaper definition form | One conformance suite passes on all four stores with no store-specific skips |
| 2. Queries | The read concept | `Query` definitions; in-memory engine (one-shot, live, frontier, single-flight per query and scope); preconditions rebuilt on queries; `InMemoryProjector` retired into it | The example answers "open loans for this book" live, with read-your-writes, on the memory store and one persistent store, with no projector |
| 3. Surfaces | Generated APIs | `Api` grouping; RPC group and typed client; HTTP with OpenAPI; MCP server; GraphQL SDL extracted from RouteLab | One declaration serves a web client and an agent |
| 4. Stories and laws | The testing claim | Story helper; history generator from the registry; the five laws of 5.3 | A deliberately order-dependent fold and an unpinned precondition are both caught by the harness |
| 5. Materialization | Speed where needed | Per-query policy (lazy, warm on activity, always warm). SQL target through the existing intent emitter (Postgres, then SQLite). Per-scope frontiers. Shadow reads comparing table and fold | A query moves from lazy to materialized by changing its policy only, and the conformance law holds |
| 6. Targets | One-command deployment | Scope actor on Durable Objects over the SQLite store; an Alchemy resource; sync rebuilt as a package on the new contract | The example deploys with one command and syncs with a browser store |

Stages 0 to 4 need no database server and no cloud account. They are the publishable argument: the same small
domain, written once, with relationships, cross-entity rules without sagas, queries traced to their events, generated
APIs and laws. Stage 5 is where RouteLab's production experience (feeds, freshness, catch-up) returns as an
implementation detail of a policy. Stage 6 is the conversation with Alchemy.

### Risks

- **Type-level cost** may decide the definition style. Measure before choosing between the chained registry and
  class-per-event; do it in stage 1, with a 300-event synthetic registry in CI.
- **Lazy folds on large scopes.** Without snapshots of fold state at a frontier, a cold read replays its sources.
  The engine needs fold-state checkpoints early, and a declared bound per query.
- **The filter semantics** (pooled lineage, one tag per filter) are baked into four stores and the wire format.
  Changing them is a breaking change best made in stage 1, before anything is published.
- **Scope is still undefined in code.** The design record uses it everywhere (authorization, sync, freshness,
  sharding) and no type represents it. Queries need it first; define it there.
- **Two migrations for RouteLab.** RouteLab depends on everything this evaluation proposes to move or remove. Keep
  the old projector builders and the sync modules in RouteLab's tree, on the old contract, until stages 2 and 5
  replace them.

---

## 7. Things I could not verify

- **Alchemy "laws" and MCP generation.** Not present in the vendored source or documentation (`bb8eaa23`,
  2026-10-27). They may exist in a newer release or elsewhere in Alchemy; I did not fetch anything (metered network).
- **Store internals.** Read by outline. Behavioural differences listed here are the ones the code documents about
  itself; a conformance run (stage 1) will likely find more.
- **Whether `.emits` is enforced anywhere else.** The handler type and `execute` do not enforce it; a consumer such as
  RouteLab's GraphQL generator may check it.
- **Type-checking cost of the proposed definition styles.** Not measured.
- **The 86 Postgres integration tests** were not run for this evaluation; nothing was changed that they cover.
