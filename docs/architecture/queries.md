# Queries, positions and tokens

**Status:** accepted by the owner on 2026-12-11 (DR-07). Written for review round 1 (finding C-02). It is todo
Q01's note and absorbs todo T26 (the positions design note); its acceptance settles both, and §4.1 lists the
signatures T27 changes. It gathers what was spread
over the interface evaluation §5.1 (option B), `target-api.md` §3, the Alchemy comparison §3 and
`dynamic-placement.md` §4.5, and decides the one thing they each designed separately: **where an answer is up
to**. Amended by review round 2 (R2A-05, R2B-05, R2B-09, R2B-10, R2B-12, R2C-16, R2C-18, R2C-20).

## 1. What a query is

A query is the one read concept. It has a name, parameters, **sources** (a filter expression computed from the
parameters) and a **fold**:

```ts
const { Query, Filter, Id } = Model.kit(library)   // definitions are typed by the registry they hang off

export const OpenLoans = Query.make("OpenLoans", {
  params: S.Struct({ book: Id("BookAdded") }),
  sources: ({ book }) => Filter.tag("BookLoaned", "BookReturned").tracesTo(book, { via: "book" }),
  fold: (f) => f.reduce(Loans.empty, Loans.apply),   // f is a fold kit typed by the sources' events
  result: Loans.Schema,
  bound: { events: 10_000 },              // optional: refuse or warn beyond it (section 6)
  freshness: Freshness.INTERACTIVE,      // optional: the latency requirement (section 7)
})
```

**Why the fold takes a kit** (finding R2B-10, checked with `tsgo` and `tsc` 5.9). Written as
`fold: Fold.reduce(init, (s, e) => …)`, the lambda's `e` infers as `unknown`: TypeScript does not carry the event
type from `sources` into a context-sensitive lambda nested in a separate generic call. `fold: (f) => f.reduce(…)`
with `f: FoldKit<Event<T>>` checks on both compilers, and so does `Match.exhaustive` inside it. The curried form
`Query.make(name, { params, sources }).fold(…)` is the alternative T04 measures. Likewise `Query`, `Command`,
`Filter` and `Id` come from the registry they are typed by (`Model.kit(registry)` or `registry.query(…)`), never
as free functions that would need one global registry.

From that one definition the library derives: the one-shot answer, the live answer, the requirement a command
pins (section 5), the selection a device or replica syncs, and, later, a materialised table as a policy.

**Folds** (`Fold.*`), each with a deterministic order over the sources:

| Fold | Answer | Order-independent by construction |
|---|---|---|
| `exists()` | `boolean` | yes |
| `count()` | `number` | yes |
| `list(f)` | `ReadonlyArray<A>` in `(occurredAt, id)` order | yes (the order is part of the answer) |
| `reduce(init, step)` | `S` folded in `(occurredAt, id)` order | no: checked by `Verify.orderIndependent` (V04) |
| `rows(handlers)` | a `ModelTable` built through the intent algebra | yes, when the creating-event rule holds (T36a, finding B-09) |

`(occurredAt, id)` is a total order every store can produce, so a `reduce` gives the same answer everywhere even
when it is not order-independent; what V04 checks is that it does not depend on *arrival* order.

**A fold's answer does not depend on who holds keys.** Personal values reach a fold only as opaque `Personal<A>`
(`personal-data.md` §4), so an answer is the same on the hub and on a phone without the key, and before and after
erasure. **On a copy**, a query whose leaf can select a tag the copy holds only as stubs fails with
`BeyondHorizon` (warned at `Model.make`), never with a silent empty or partial answer (contract rule 1′).

**Role paths.** A `tracesTo` leaf names the backlink path it follows (`{ via: "book" }`); path-free lineage is
`anyRole`. With actor backlinks on every act (identity decision 4), path-free lineage matches events where the
person appears in another role (finding B-10). A leaf must name a path when its target tag is reachable from the
leaf's tag by more than one backlink path; the stores match on the stored backlink paths, which Postgres, the
key-value store and memory already keep (SQLite gains them in T23). Decision register DR-06.

## 2. An answer

```ts
interface Answer<A> {
  readonly value: A
  readonly frontier: Frontier          // what the answer includes (section 4); until positions land (T27a), the
                                       // store head as a `Sequenced` value, replaced by a position in T27a
  readonly pendingLocal?: number       // on a device: how many of the folded events are not yet acknowledged by the hub
}
```

Provenance (the ids folded) is available as `Queries.explain`, not on every answer.

## 3. Running

| Call | Meaning |
|---|---|
| `Queries.run(q, params)` | Fold the sources as of the store's current head |
| `Queries.run(q, params, { after: token })` | The answer includes every event the token names (read-your-writes) |
| `Queries.run(q, params, { upTo: frontier })` | The answer as of a frontier (used by `Verify` and by reproducible reports) |
| `Queries.watch(q, params)` | A stream of answers; one subscription per `(query, params)` however many watchers. Milestone 0.2 (U03), with its first consumers; 0.1 ships `run` only |

The reference engine (Q02) folds `store.query(sources)` in process; it is the oracle every faster path (fold
caches, SQL accelerators) is tested against.

## 4. Positions, frontiers and tokens: one family

Four designs of "up to where" existed: T26's opaque position, P06's key-vector positions, P09's commit tokens and
the evaluation's per-query frontier. They are one family, each a refinement of the one before:

| Value | Shape | Issued by | Used for |
|---|---|---|---|
| **Position** | opaque bytes with a store instance id; ordered within that instance | a store, on every append and read | `captureContext`'s `at`; `query({ from, upTo })`; subscription resume; a projector's checkpoint |
| **Frontier** | a map from source (a store instance, later a unit) to a position | an answer; a replica | "this answer includes everything up to these positions" |
| **Commit token** | a frontier restricted to the writer's source, plus the ids written | a command's result | `run(…, { after: token })` |
| **Key frontier** (later, placement) | per conflict key: `(unit, epoch, position)` | a placement unit | contexts that leave a store (P06) |

Decisions, which T27 implements:

- `Position` is opaque to callers and comparable only within one store instance. A store with a total order
  issues its sequence number inside it (`Sequenced` keeps the numeric view as a capability, contract rule 2). The
  key-value store issues a vector of per-writer heads it already tracks (KV near 578-597); its comparison is the
  pointwise order.
- `captureContext` returns `{ at: Position, … }`; `append({ validatedAgainst })` asks "any event matching the
  pinned expression after `at`?". `AppendResult.lastSequenceNumber` becomes `position`.
- A store instance id changes on restore from backup, so positions from before the restore are refused
  (`PositionFromAnotherInstance`), never silently compared.
- **Read-your-writes waits by position, not by id presence** (finding B-08). A token carries the writer's position
  per source; a replica answers once its applied position for that source has passed the token's, and a feed
  sends watermarks past events its filter drops. Checking that the token's ids are held is only a fast path. So a
  replica whose feed filters the written event out, or a reader not allowed to receive it, does not hang.
- On one store (milestone 0.1) the token's frontier is one position, and `after` needs no waiting: the engine
  reads at or past it. Across replicas (placement) the same token works unchanged.
- **Tokens written on a device.** A token a device issues names the device's own store instance, which the hub
  cannot wait on. The sync acknowledgement returns a hub token for the events it admitted, and the client swaps
  its local token for it.
- **Tokens that cannot be met fail fast.** A token naming a position beyond the issuing source's known head is
  refused at once (`PositionAhead`), and one naming a source the reader does not know fails at once, so a forged
  token never holds a server wait until its timeout.
- A token crosses the wire in a header the generated client sets. (RouteLab's `x-required-event-seq` becomes it
  at RouteLab's migration milestone, `docs/plans/routelab-migration.md`.)

### 4.1 Signatures T27 changes (R2C-21)

Every exported function, method or type in `packages/graph-eventstore/src` whose signature changes when positions
land, found on 2026-12-11 by grepping for `lastSequenceNumber`, `atSequence`, `fromSequence`, `sequenceNumber`
parameters, `CursorToken`, `captureContext`, `queryStream(`, `queryCount(`, `subscribe(` and
`getLatestSequenceNumber`. The key-value store is left out (KV00; T27d is 0.2). T27a adds the new forms in the
contract and the memory store and moves the callers; T27b and T27c implement them in Postgres and SQLite; T27c also
removes the old positional arguments (plan, R2C-04). The numeric view stays as the `Sequenced` capability (contract
rule 2), which T28 moves. Where this section's §4 does not settle a shape, the row says "decided by T27a's PR".

| Symbol (file) | Today | After T27 | Changed by |
|---|---|---|---|
| `CursorToken` (`Cursor.ts`, exported from `index.ts`) | branded `string`, the store's private envelope; a foreign token replays from the beginning | `Position` in `Position.ts`: opaque, carries the store instance id, ordered within that instance | T27a |
| `CursorEnvelope`, `encodeCursor`, `decodeCursor`, `sequenceStart` (`Cursor.ts`, `@internal`) | `seq` and `kv` envelopes; `sequenceStart(from, instanceId, cutoff): number` | `Position`'s encoding, `seq` only in 0.1 (the `kv` envelope goes with KV00); names decided by T27a's PR | T27a |
| `sequenceCursor` (`Cursor.ts`; exported from `memory.ts`, `postgres.ts`, `sqlite.ts`) | `(seq: number) => CursorToken` | builds a `Position` from a sequence number on a `Sequenced` store; name decided by T27a's PR | T27a |
| `SubscribeFrom` (`Cursor.ts`) | `CursorToken \| "beginning" \| "now"` | `Position \| "beginning" \| "now"` | T27a |
| `Delivered<N>` (`Cursor.ts`) | `{ event, cursor: CursorToken }` | carries a `Position`; field name decided by T27a's PR | T27a |
| `FineGrainedContext<Reg, F>` (`FineGrainedContext.ts`) | `{ streams, atSequence: number, filters }` | `ReadContext<Reg, F>` in `ReadContext.ts`: `{ streams, at: Position, filters }` | T27a |
| `EventStore.captureContext`, `EventStoreReader.captureContext` (`GraphEventStoreClient.ts`) | `(filters: F) => Effect<FineGrainedContext<Reg, F>, PersistedStorageError>` | `(filters: F) => Effect<ReadContext<Reg, F>, PersistedStorageError>`, `at` issued by the store | T27a (memory), T27b, T27c |
| `EventStore.append` (`GraphEventStoreClient.ts`) | `options?: { validatedAgainst?: FineGrainedContext<Reg> }`; conflict = an event matching the pinned filters past `atSequence` | `options?: { validatedAgainst?: ReadContext<Reg> }`; conflict = an event matching the pinned expression after `at`; a context from another instance fails with `PositionFromAnotherInstance` | T27a (memory), T27b, T27c |
| `AppendResult.lastSequenceNumber` (`GraphEventStoreClient.ts`) | `lastSequenceNumber: SequenceNumber` | `position: Position` | T27a |
| `EventStore.queryStream`, `EventStoreReader.queryStream` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?: number, fromSequenceNumber?: number, options?: ReadOptions)` | bounds `from` and `upTo` as `Position` (§4's `query({ from, upTo })`; the rename to `query` is T28's); the argument shape decided by T27a's PR | T27a adds; T27c removes the positional numbers |
| `EventStore.queryEncodedStream`, `EventStoreReader.queryEncodedStream` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?, fromSequenceNumber?)` | as `queryStream` | T27a adds; T27c removes the positional numbers |
| `EventStore.queryCount`, `EventStoreReader.queryCount` (`GraphEventStoreClient.ts`) | `(filters, maxSequenceNumber?, fromSequenceNumber?)` | as `queryStream` (`count` is T28's name) | T27a adds; T27c removes the positional numbers |
| `EventStore.subscribe`, `EventStoreReader.subscribe` (`GraphEventStoreClient.ts`) | `options?: SubscribeOptions` with `from?: SubscribeFrom` (a `CursorToken`) | `from` takes a `Position`; whether a position from another instance replays from the beginning (today's cursor contract) or fails with `PositionFromAnotherInstance` (§4) is decided by T27a's PR | T27a (memory), T27b, T27c |
| `readContext` (`ContextReads.ts`) | `capture: (filters) => Effect<FineGrainedContext<Reg, …>, PersistedStorageError>` | `capture` returns a `ReadContext`; replays at `at` | T27a |
| `CommandDefinition.execute` (`CommandBuilder.ts`) | returns `Result<SequenceNumber, CommandDomainError>` (the append's `lastSequenceNumber`) | returns the append's `position` or a commit token: decided by T27a's PR | T27a |
| `PositionFromAnotherInstance` (new error) | — | refused comparison of a position from another store instance | T27a |
| `FetchByFilter` request `cursor` (`SyncRpc.ts`, read in `SyncServer.ts`) | `string` parsed with `parseInt` as a sequence number | the same `string` on the wire, holding an encoded `Position`; an unreadable or foreign one is refused | T27a |

Decided by T27a's PR (PR65): the encoding is `Position.ts`'s versioned `seq` envelope (`PositionEnvelope`,
`encodePosition`, `decodePosition`; `sequenceStart` keeps its name); `sequenceCursor` is `sequencePosition`, which
builds a position without an instance id that a sequence store reads as its own (the `Sequenced` view);
`Delivered`'s field is `position`; reads take a `QueryBounds` `{ from?, upTo? }` (`from` exclusive, `upTo`
inclusive) in the slot of `maxSequenceNumber`, as an overload whose only extra error is
`PositionFromAnotherInstance`; and `subscribe` from another instance's position replays from the beginning, as
today's cursor contract does (delivery is at least once, and a replay compares nothing). `ReadContext.atSequence`
and `AppendResult.lastSequenceNumber` stay, deprecated, beside `at` and `position` until T27c. `CommandDefinition.execute`
and the `FetchByFilter` cursor are the callers' half (PR67).

Decided by the callers' half (PR67): `CommandSuccess.position` is the append's `Position`, and with `ids` it is the
commit token; `Answer.frontier` is the head as a position (an empty context's `at`). The `FetchByFilter` cursor is
`sequencePosition` of the page's last event; one that does not decode is refused. Code that keeps integer checkpoints
on a `Sequenced` store (the relational projectors, the sync hub) reads by `sequenceRange({ after, upTo })`, so the
Postgres and SQLite stores read position bounds from PR67; their conflict check moves onto `at` in T27b and T27c.

Decided by read-your-writes on one store (PR70, Q03): the token `run` takes is `{ position }` (`Queries.CommitToken`),
so a command's result is passed as is; the ids it carries are the replica fast path and unused on one store. The
unknown-source error is `PositionFromAnotherInstance`, the error a read bounded by another instance's position already
fails with. `after` and `upTo` are exclusive: an answer as of a frontier before the token could not include its writes.

Callers T27a moves without an exported signature of their own changing: `CommandBuilder.ts` (`atSequence` in the
span attribute, `lastSequenceNumber` from the append), `InMemoryProjector.ts` (`queryStream(filters, undefined,
startSeq)`), `SyncServer.ts` (`queryCount` and `queryStream` with `fromSeq`), `RelationalProjector.ts`
(`sequenceCursor(checkpoint)`, `queryCount(filters, frontier, checkpoint + 1)`), and `projector/CatchUp.ts`,
`projector/Feed.ts`, `projector/Runtime.ts` and `projector/testing.ts` (`queryStream(filters, upTo, after + 1, …)`).
A relational projector's checkpoint stays an integer on a `Sequenced` store, as the read-your-writes protocol needs.

Checked and **not** changed by T27: `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier` and
`safeFrontierChanges` are the numeric view; they stay on `Sequenced` and T28 replaces them with `head`.
`readRange` (`RangeReadOptions.after`/`upTo`) and `unregisteredTagsBetween(after, upTo)` are numeric reads of a
`Sequenced` store. `sequenceNumber` on `BasicLiveEventNode`, `EncodedEventNode` and `UndecodableEvent` is a field,
not a parameter; §4 does not move it (T29 reshapes the event type). `SequenceNumber` the type stays; T28 deletes
the `SequenceNumberSchema` value.

## 5. Requirements are queries

A requirement is a predicate over a query's answer, with an error:

```ts
export const BookNotOnLoan = Requirement.make("BookNotOnLoan", {
  over: OpenLoans,
  holds: (loans) => loans.length === 0,
  fails: ({ book }) => new BookAlreadyLoaned({ book }),
})
```

Its pinned sources are the query's sources, so a command's consistency boundary is exactly what its requirements
read (contract rule 3). Requirements never see the actor (identity-and-access item 7).

**`resolve` reads are narrowed** (finding B-14). Today a requirement's `resolve` step gets the full reader, and
the filters it builds from "the current X" are not pinned. In the query design, inputs to a requirement's
parameters can be computed only from `getById` and backlink walks (immutable facts); a read of a mutable answer
must be its own pinned query. The reader type says so, which turns today's comment into a type.

## 6. Bounds

A query may declare `bound: { events }`. Beyond it `run` fails with `QueryBoundExceeded` unless the query has a
materialisation policy (0.3), and `Model.make` warns about an exposed query with neither a bound nor a policy.
This is how "never wait on catch-up" stays honest: a cold fold over a million events is refused, not slow.

## 7. Freshness per query (finding C-23)

`freshness` moves from projectors to queries. Each query with a materialisation policy reports one metric,
`lag / requirement`, with a health state (`ok`, `late`, `stale`), and that replaces the per-projector freshness
gauges. Span and metric names follow `docs/architecture/operations.md` §2.

## 8. Reactions (finding C-14)

"When X happens, do Y" is a reaction:

```ts
export const RemindOverdue = Reaction.make("RemindOverdue", {
  on: Filter.tag("LoanBecameOverdue"),
  run: (event) => Commands.run(SendReminder, { loan: event.parents.loan }),
})
```

The emitted events backlink the triggering event and take its `occurredAt`, and their nonces and salts derive from
a seed computed from the trigger and the reaction's name (`spec/event-id.md` §4.1, §5), so a retry, a duplicate
delivery or a second replica running the same reaction produces the same ids: exactly-once append comes from
content addressing, with no outbox table. That holds only under those derivation rules (decision register DR-33). A reaction runs over `subscribe` with a durable cursor (memory and Postgres
first). Schedules are reactions to time-bucket events appended by a `Schedule` port; bucket tags declare
`identity: { key: ["bucket"] }`, so every replica's port appends the same event. Long-running sagas with
compensation are not offered; a process that needs one is modelled as request events and reactions. Milestone
0.3 (RX01–RX03), because a durable cursor and a host to run it on come with the serverless work.

## 9. Client bindings and offline answers (finding C-15)

`graph-eventstore-atom` (UI01, milestone 0.2) gives `Query.atom(query, params)`, backed by the in-process engine on
a device or browser store, or by the surfaces' `watch`. Its value carries `frontier`, `pendingLocal` and
`lastSyncedAt`. A command atom returns the token and makes dependent query atoms read after it. On a device an
answer is **provisional** while `pendingLocal > 0`; a request event the hub later rejects shows as a rejection
event in the same query, not as a rollback (UI02 documents the pattern).

## 10. The registry of queries

`queries.add(q)` builds a typed registry, as T35 does for commands (Q05, milestone 0.1: a typed registry only).
Later, if modules land, modules contribute queries and R07's merge covers both. The surfaces (U01, U02) take exposed queries from it from the start. A query's **fingerprint** (its
sources' shape and its fold's declared version) is in the deployment manifest (L02), so a changed fold is a
visible change and, under a materialisation policy, a replay.

## 11. What comes later

| Later | Todo | Milestone |
|---|---|---|
| Fold-state caches at a frontier ("cache fold states, never answers") | Q06 | 0.3 |
| Materialisation policies (`lazy`, `warmOnActivity`, `alwaysWarm`) and the SQL accelerator, shadow-read tested | Q07 | 0.3 |
| Declared projectors as queries kept warm, byte-compatible tables | Q08 | 0.3 |
| Freshness metrics per query | Q09 | 0.3 |
| Access paths for storage classes (`Query.requireIndexed`) | SC10 | later |
| Composition and joins across queries (evaluation option C) | — | later |

## 12. Worked example

RouteLab's `packages/commands/src/lineage.ts` folds ("still in the network", "not archived", "not retracted") are
each a query over `Filter.tag(created, retracted, archived).tracesTo(entity, { via })` with `Fold.reduce`, and the
preconditions built on them become requirements over those queries. The migration plan lists them.
