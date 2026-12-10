> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-04-replication-memory-demo-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Replication Protocol (Memory Store) + Offline Sync Demo — Implementation Plan

**Status:** proposed — never executed; no apps/sync-demo; Tier 0 is re-entry start per memory

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Implement the six-message replication protocol from
[2026-08-03-p2p-replication-streams-design.md](./2026-08-03-p2p-replication-streams-design.md)
for the **in-memory store only** (Postgres/SQLite get `Effect.dieMessage` stubs), then build
`apps/sync-demo` — a todo app where two browser-rendered peers operate offline and converge
when reconnected, showcasing the framework.

**Architecture:** New `ReplicationProtocol.ts` (schemas) + `ReplicationSession.ts` (symmetric
session over `@effect/platform` `Socket`) in `packages/graph-eventstore`. The session is
transport-agnostic; tests and the demo use in-process socket pairs
(`Socket.fromTransformStream`). The demo wires N peer stores + one hub store in one page, each
peer with an online/offline toggle; UI state flows through `InMemoryProjector` → atoms.

**Tech Stack:** Effect 3.21, `@effect/platform` 0.96 (`Socket`, `Ndjson`), `@effect/vitest`,
Vite + React 19 + `@effect-atom/atom-react` (demo).

---

## Context primer (read these before starting)

- **Design doc:** `docs/plans/2026-08-03-p2p-replication-streams-design.md` — §4 (messages),
  §4.1 (staging + WireEvent), §4.2 (offered-set, half-close, limits), §4.3 (sequence
  diagrams — these are the integration test scenarios).
- **Store interfaces:** `packages/graph-eventstore/src/GraphEventStoreClient.ts` —
  `EventStore` tag at `:210` (methods: `append`, `subscribe:252`, `queryStream:377`,
  `subscribeToLatestSequence:468`, `insertReplicatedEvent:507`). We ADD methods here.
- **Memory store:** `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts` —
  `make` at `:272`, `InMemoryStoreLayer` at `:1271`. Internal state is a `TRef` holding a
  `Graph` + `idToIndex` HashMap. `getPendingChains` (~`:630`) already does
  in-scope/topo analysis — reuse its traversal idioms for `getHeads`.
- **Hashing:** `packages/graph-eventstore/src/EventHash.ts` — `hashEvent:132`,
  `EventIdSchema:62`, internal base32/multihash helpers near the top.
- **Filters:** `packages/graph-eventstore/src/LineageEventFilter.ts` —
  `makeLineageEventFilter:102`; wire shape precedent: `LineageEventFilterWireSchema` in
  `SyncRpc.ts` (do **not** import from there — SyncRpc dissolves later; define fresh).
- **Test precedent:** `packages/graph-eventstore/src/test/DistributedSync.test.ts` — test
  registry pattern, `InMemoryStoreLayer`, `@effect/vitest` usage. Copy its registry style.
- **Effect API gotchas (memory `effect-api-gotchas`):** `yield* DateTime.now` (not a call);
  `S.DateTimeUtc` for **wire** (string-encoded — correct here); no imperative for-loops in
  Effect code (memory `feedback_no_for_loops`); `Match` instead of switch
  (`feedback_no_switch`); HashMap/HashSet over Map/Set
  (`feedback_effect_option_hashmap_piping`).
- **Run commands from** `packages/graph-eventstore/` unless stated. Tests:
  `pnpm test -- <file>`; typecheck: `pnpm typecheck`; lint: `pnpm lint`.

## Testing strategy — three tiers, not uniform TDD

Not every task earns test-first. Apply the tier named in each task header; do **not** wrap
scaffolding or glue in the 5-step TDD ritual.

- **Tier A — Unit-TDD (tests are the spec).** Write the failing test first; it shapes the
  design. For: pure logic that is easy to get subtly wrong and cheap to pin. Tasks **2**
  (filterKey), **3** (store surface — heads/flatIds derivation/MissingParents), **5a** (the
  pure session transitions), **8** (flow-control bounds).
- **Tier B — Scenario/integration tests (contract, coarse-grained).** Write the §4.3
  sequence-diagram scenarios as executable tests; they are the protocol's contract. Not
  micro-TDD — one test per scenario, exercising the whole wired session. For: Tasks **5b**
  (session reconciliation), **6** (adversarial: tamper/violation/partial-grant — these paths
  are NEVER hit by the demo, so they must be tested here), **7** (live push).
- **Tier C — No tests; verify by build/run.** A test would only restate types or smoke-check
  glue already covered elsewhere. For: Tasks **1** (schemas — keep exactly ONE test: the
  `flatIds`-rejection invariant; drop the encode-every-variant round-trip, the union type +
  `typecheck` already prove shape), **4** (socket-pair kit — it IS test infra; one sanity
  assertion, not TDD), **9–12** (demo scaffold, wiring, UI, docs — verified by
  `pnpm dev`/`build`; memory `feedback_build_dont_verify`: the user validates the demo by
  using it).

**Rule of thumb:** if the test would assert something the type system or a `typecheck`
already guarantees, don't write it. If the bug it catches would otherwise surface only in the
demo (or not at all), write it first.

## Explicitly OUT of scope

- Deleting `SyncRpc/SyncClient/SyncServer/EventChain` — the old surface stays until the new
  path replaces it end-to-end. This plan is **additive** in the package.
- Postgres/SQLite implementations — `Effect.dieMessage` stubs only.
- WebSocket/TCP transports, `ReplicationServer.ts` accept loop, Level-1
  `sync_peer_frontier`, cross-session inflight registry, real auth (demo grants everything).
- Adaptive flow-control windows (static negotiated `limits` only).

---

### Task 1: `ReplicationProtocol.ts` — the six message schemas · **Tier C** (implement-first)

These are declarative `Schema.Struct`s; the type system + `typecheck` prove their shape, so
there is nothing to TDD. Write the schemas, then add **one** test that guards a real
invariant the types cannot express: a `WireEvent` carrying `flatIds` must be rejected (§4.2 —
derived data must never cross the wire). Do **not** write an "encode every variant" round-trip
test — it restates the union and buys nothing over `typecheck`.

**Files:**
- Create: `packages/graph-eventstore/src/ReplicationProtocol.ts`
- Test: `packages/graph-eventstore/src/test/ReplicationProtocol.test.ts`

**Step 1: Write the implementation**

```ts
/**
 * ReplicationProtocol — the six symmetric wire messages.
 * Design: docs/plans/2026-08-03-p2p-replication-streams-design.md §4, §4.1, §4.2.
 * The wire event is exactly the hash preimage plus its hash — no derived fields
 * (flatIds) and no local fields (persistedAt).
 */
import { Schema as S } from "effect"

import { EventIdSchema } from "./EventHash.js"

export const PROTOCOL_VERSION = 1

export const DEFAULT_LIMITS = {
	maxIdsPerMessage: 512,
	maxOutstandingWants: 64,
} as const

// Wire shape of a LineageEventFilter (fresh definition — SyncRpc.ts dissolves later).
export const WireScopeFilterSchema = S.Struct({
	eventTag: S.NonEmptyTrimmedString,
	payloadPredicate: S.Unknown,
	tracesTo: S.Record({ key: S.String, value: S.Array(EventIdSchema) }),
})
export type WireScopeFilter = typeof WireScopeFilterSchema.Type

export const WireEventSchema = S.Struct({
	id: EventIdSchema,
	tag: S.NonEmptyTrimmedString,
	payload: S.Unknown,
	occurredAt: S.DateTimeUtc,
	backlinks: S.Record({ key: S.String, value: EventIdSchema }),
}).annotations({
	identifier: "WireEvent",
	parseOptions: { onExcessProperty: "error" },
})
export type WireEvent = typeof WireEventSchema.Type

export const SessionModeSchema = S.Literal("once", "live")
export type SessionMode = typeof SessionModeSchema.Type

export const LimitsSchema = S.Struct({
	maxIdsPerMessage: S.Positive,
	maxOutstandingWants: S.Positive,
})
export type Limits = typeof LimitsSchema.Type

export const ByeReasonSchema = S.Literal(
	"DRAINED",
	"AUTH_DENIED",
	"VERSION_MISMATCH",
	"PROTOCOL_VIOLATION",
	"SHUTDOWN"
)
export type ByeReason = typeof ByeReasonSchema.Type

export const HelloSchema = S.TaggedStruct("Hello", {
	peerId: S.NonEmptyTrimmedString,
	protocolVersion: S.Positive,
	scope: S.Array(WireScopeFilterSchema),
	mode: SessionModeSchema,
	limits: LimitsSchema,
})

export const HeadsSchema = S.TaggedStruct("Heads", {
	entries: S.Array(
		S.Struct({ filterKey: S.String, heads: S.Array(EventIdSchema) })
	),
})

export const WantSchema = S.TaggedStruct("Want", { ids: S.Array(EventIdSchema) })

export const DataSchema = S.TaggedStruct("Data", { event: WireEventSchema })

export const HaveSchema = S.TaggedStruct("Have", {
	filterKey: S.String,
	ids: S.Array(EventIdSchema),
})

export const ByeSchema = S.TaggedStruct("Bye", { reason: ByeReasonSchema })

export const ReplicationMessageSchema = S.Union(
	HelloSchema,
	HeadsSchema,
	WantSchema,
	DataSchema,
	HaveSchema,
	ByeSchema
)
export type ReplicationMessage = typeof ReplicationMessageSchema.Type
```

Note: the `parseOptions` annotation (verified present in effect 3.21,
`Schema.d.ts:2202`) applies `onExcessProperty: "error"` at every decode of this schema —
the invariant that matters: a `Data` carrying `flatIds` is rejected.

**Step 2: Write the one invariant test**

```ts
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { WireEventSchema } from "../ReplicationProtocol.js"

describe("ReplicationProtocol", () => {
	it.effect("WireEvent rejects unknown fields (flatIds must not cross the wire)", () =>
		Effect.gen(function* () {
			const result = yield* S.decodeUnknown(WireEventSchema)({
				id: "bciqluiubjmz3c3taucgeaqhy24hnb6efh2q3plaisamn2ol6cybhq3y",
				tag: "TodoAdded",
				payload: {},
				occurredAt: "2026-01-01T00:00:00.000Z",
				backlinks: {},
				flatIds: [],
			}).pipe(Effect.flip)
			expect(result._tag).toBe("ParseError")
		})
	)
})
```

**Step 3: Verify**

Run: `pnpm test -- ReplicationProtocol` → PASS. Then `pnpm typecheck` → clean (this is what
proves the six message shapes; no per-variant test needed).

**Step 4: Commit**

```bash
git add src/ReplicationProtocol.ts src/test/ReplicationProtocol.test.ts
git commit -m "feat(graph-eventstore): six replication message schemas + WireEvent"
```

---

### Task 2: `filterKey` — content-hash of a canonical scope filter · **Tier A** (unit-TDD)

Pure function, three easy-to-break properties (order-independence, distinctness, format).
Textbook TDD fit — test first.

**Files:**
- Modify: `packages/graph-eventstore/src/EventHash.ts` (export the canonical-JSON +
  multihash-base32 helpers if not already exported — check top of file first)
- Modify: `packages/graph-eventstore/src/ReplicationProtocol.ts`
- Test: append to `packages/graph-eventstore/src/test/ReplicationProtocol.test.ts`

**Step 1: Failing test**

```ts
import { filterKeyOf } from "../ReplicationProtocol.js"

it("filterKey is stable across property order and distinct across filters", () => {
	const a = { eventTag: "TodoAdded", payloadPredicate: true, tracesTo: {} }
	const b = { tracesTo: {}, payloadPredicate: true, eventTag: "TodoAdded" }
	const c = { eventTag: "TodoRemoved", payloadPredicate: true, tracesTo: {} }
	expect(filterKeyOf(a)).toBe(filterKeyOf(b))
	expect(filterKeyOf(a)).not.toBe(filterKeyOf(c))
	expect(filterKeyOf(a)).toMatch(/^b[a-z2-7]+$/)
})
```

**Step 2:** `pnpm test -- ReplicationProtocol` → FAIL (`filterKeyOf` not exported).

**Step 3: Implement.** `EventHash.ts` already canonicalizes + multihashes for `hashEvent`
— extract/export its canonical-stringify and digest steps (e.g.
`export const hashCanonicalJson = (value: unknown): string`) rather than duplicating
`@noble/hashes` wiring. Then in `ReplicationProtocol.ts`:

```ts
import { hashCanonicalJson } from "./EventHash.js"

export const filterKeyOf = (filter: WireScopeFilter): string =>
	hashCanonicalJson({
		eventTag: filter.eventTag,
		payloadPredicate: filter.payloadPredicate,
		tracesTo: filter.tracesTo,
	})
```

**Step 4:** `pnpm test -- ReplicationProtocol` and `pnpm test -- EventHash` (no
regressions) → PASS.

**Step 5: Commit** — `feat(graph-eventstore): filterKey = content-hash of canonical filter`

---

### Task 3: Store surface — `getHeads` / `getWireEvents` / `hasEvent` / `insertWireEvent` · **Tier A** (unit-TDD)

Real DAG logic — heads computation, local flatIds derivation, MissingParents. These are the
highest-value tests in the plan; the tests ARE the spec. Test first, one behavior at a time.

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClient.ts` (EventStore tag `:210`
  and EventStoreWriter/Reader projections as appropriate)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts` (real impl)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (die stubs)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` (die stubs)
- Test: `packages/graph-eventstore/src/test/ReplicationStoreSurface.test.ts`

New `EventStore` interface members (types reference `WireEvent`, `WireScopeFilter` from
`ReplicationProtocol.ts` — import type only to avoid cycles; both files are leaf-ish):

```ts
/** DAG tips under the given scope: in-scope events not backlinked by any other in-scope event. */
readonly getHeads: (
	filters: ReadonlyArray<WireScopeFilter>
) => Effect.Effect<ReadonlyArray<EventId>, PersistedStorageError>

/** Serve events by id in hash-preimage form. Missing ids are omitted (session treats a shortfall as its own bug — see closure-completeness invariant). */
readonly getWireEvents: (
	ids: ReadonlyArray<EventId>
) => Effect.Effect<ReadonlyArray<WireEvent>, PersistedStorageError>

readonly hasEvent: (id: EventId) => Effect.Effect<boolean, PersistedStorageError>

/**
 * Receiver-side insert: parents MUST already be present (session staging guarantees it).
 * Derives flatIds locally (union of parents' flatIds + parent ids — same as append).
 * Idempotent: existing id is a no-op. Does NOT verify the hash — the session does that
 * before staging (design §4.2 finding 5).
 */
readonly insertWireEvent: (
	event: WireEvent
) => Effect.Effect<void, PersistedStorageError | MissingParents>
```

Add `export class MissingParents extends S.TaggedError<MissingParents>()("MissingParents", { id: EventIdSchema, missing: S.Array(EventIdSchema) }) {}` next to the other store errors.

**Step 1: Failing tests** (use the Task-5 test registry — write it now in a shared helper,
see Task 4 Step 0):

```ts
// ReplicationStoreSurface.test.ts — all via InMemoryStoreLayer(testRegistry)
it.effect("getHeads: single chain → only the tip", ...)
	// append User → Board(creator:User) → Todo(board:Board); scope = all three tags;
	// expect heads = [todoId]
it.effect("getHeads: two independent components → two heads", ...)
it.effect("getHeads: scope filter excludes tags → heads computed within scope only", ...)
	// scope = only Todo tag → the Todo IS the head even though Board exists
it.effect("hasEvent: true for appended, false for random id", ...)
it.effect("getWireEvents: returns preimage form, omits unknown ids", ...)
	// assert NO flatIds/persistedAt keys on the result objects
it.effect("insertWireEvent: derives flatIds locally", ...)
	// build event on store A (append), read wire form, insertWireEvent into store B
	// after inserting parents first; then query B and assert the event's flatIds equal A's
it.effect("insertWireEvent: fails MissingParents when parent absent", ...)
it.effect("insertWireEvent: idempotent on existing id", ...)
```

Write them fully (follow `DistributedSync.test.ts` for append/DraftEventChain idioms —
`DraftEventChain.create(registry).addWithRef(...)` then `store.append`).

**Step 2:** `pnpm test -- ReplicationStoreSurface` → FAIL (methods missing).

**Step 3: Implement.**
- **Memory:** in `make` (`GraphEventStoreClientMemory.ts:272`): the state graph already
  indexes events and backlinks (see `getPendingChains` ~`:630` for traversal idioms and
  `toWireEventId`/`toWireBacklinks` for brand conversion).
  - `matchesScope(event, filters)`: tag ∈ filter tags AND payload predicate (reuse the
    existing filter-matching used by `queryStream` — find it and call it, do not re-implement
    json-logic) AND tracesTo check against `flatIds`.
  - `getHeads`: collect in-scope events → subtract every id referenced by another in-scope
    event's backlinks → return wire ids.
  - `getWireEvents`: map ids through `idToIndex`, project `{id, tag, payload, occurredAt,
    backlinks}` (payload in **encoded** form — mirror what `getPendingChains` puts in
    `PersistedEvent.payload`).
  - `insertWireEvent`: if exists → void. Else resolve each backlink target; any missing →
    `MissingParents`. Derive `flatIds = dedupe(parents.flatMap(p => [p.id, ...p.flatIds]))`,
    stamp `persistedAt = yield* DateTime.now`, insert node + edges (mirror the existing
	  `insertReplicatedEvent` body minus trusting `event.flatIds`).
- **Postgres/SQLite:** each new method:
  `() => Effect.dieMessage("replication protocol not implemented for <postgres|sqlite> store — memory only (see docs/plans/2026-08-04-replication-memory-demo-implementation.md)")`.
- Wire the new methods through `EventStoreReader`/`EventStoreWriter` projections in all
  three layer factories (`getHeads`/`getWireEvents`/`hasEvent` → Reader; `insertWireEvent`
  → Writer; all four → EventStore).

**Step 4:** `pnpm test -- ReplicationStoreSurface` → PASS. `pnpm typecheck` → clean (this
catches missed projections). `pnpm test` → full suite still green.

**Step 5: Commit** — `feat(graph-eventstore): replication store surface (memory impl, die stubs elsewhere)`

---

### Task 4: In-process socket pair test helper · **Tier C** (this IS test infra)

Don't TDD test infrastructure. Write the `~8`-line helper, add one sanity assertion that
bytes cross, move on. The "test" here is a smoke check, not a spec.

**Files:**
- Create: `packages/graph-eventstore/src/test/replicationTestKit.ts`
- Test: `packages/graph-eventstore/src/test/ReplicationSession.test.ts` (starts here, grows
  through Tasks 5–8)

**Step 0 (shared):** move/define the test registry in `replicationTestKit.ts` so store-surface
and session tests share it:

```ts
export const testRegistry = new EventRegistry()
	.defineGroups({ Demo: { label: "Demo", description: "" } })
	.add("UserJoined", { group: "Demo", payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("BoardCreated", { group: "Demo", payload: S.Struct({ name: S.String }), backlinks: { creator: "UserJoined" } })
	.add("TodoAdded", { group: "Demo", payload: S.Struct({ title: S.String }), backlinks: { board: "BoardCreated" } })
	.add("TodoCompleted", { group: "Demo", payload: S.Struct({}), backlinks: { todo: "TodoAdded" } })
	.seal()
```

**Step 1: Write the helper (implementation-first — see Step 3), then one sanity check**

```ts
import { Socket } from "@effect/platform"
import { makeSocketPair } from "./replicationTestKit.js"

it.scoped("socket pair: bytes written on A arrive on B", () =>
	Effect.gen(function* () {
		const { a, b } = yield* makeSocketPair
		const received = yield* Deferred.make<Uint8Array>()
		yield* b.run((chunk) => Deferred.succeed(received, chunk)).pipe(Effect.forkScoped)
		const write = yield* a.writer
		yield* write(new TextEncoder().encode("ping"))
		const chunk = yield* Deferred.await(received)
		expect(new TextDecoder().decode(chunk)).toBe("ping")
	})
)
```

**Step 2:** FAIL (`makeSocketPair` missing).

**Step 3: Implement** in `replicationTestKit.ts`:

```ts
import { Socket } from "@effect/platform"
import { Effect } from "effect"

/** Two Sockets whose bytes flow into each other — the in-process transport (design §5). */
export const makeSocketPair = Effect.gen(function* () {
	const ab = new TransformStream<Uint8Array, Uint8Array>()
	const ba = new TransformStream<Uint8Array, Uint8Array>()
	const a = yield* Socket.fromTransformStream(
		Effect.succeed({ readable: ba.readable, writable: ab.writable })
	)
	const b = yield* Socket.fromTransformStream(
		Effect.succeed({ readable: ab.readable, writable: ba.writable })
	)
	return { a, b }
})
```

(`Socket.fromTransformStream` takes an **acquire Effect**, not a bare pair — design §5.)

**Step 4:** PASS. **Step 5: Commit** — `test(graph-eventstore): in-process socket pair kit`

---

### Task 5: `ReplicationSession.ts` — once-mode reconciliation (the core) · **Tier A + B**

The crux task, tested in two layers (see Testing Strategy):

- **5a — Tier A, unit-TDD the pure transitions.** The pure core (`reveal`, `enqueueWants`,
  `takeWantBatch`, `stage`, `unblock`, `settle`, `isLocallySatisfied`, `intersectByFilterKey`)
  is where the subtle bugs live and is testable with zero IO. Test these FIRST — they shape
  the transition design. Do them before writing the effectful interpreter.
- **5b — Tier B, scenario-test the wired session.** The §4.3 sequence diagrams become
  integration tests over `runPair`. One test per scenario; these are the protocol contract.

**Files:**
- Create: `packages/graph-eventstore/src/ReplicationSession.ts`
- Test: `packages/graph-eventstore/src/test/ReplicationTransitions.test.ts` (5a — pure)
- Test: grow `packages/graph-eventstore/src/test/ReplicationSession.test.ts` (5b — scenarios)

**Step 1 (5a): Unit-TDD the pure transitions — a few examples (write the full set).** These
import only from `ReplicationSession.ts`'s exported pure functions; no store, no socket, no
`Effect`. Export the transitions and `SessionState`/`initialState` from the module for this.

```ts
import { describe, expect, it } from "@effect/vitest"
import { HashMap, HashSet, pipe } from "effect"

import {
	enqueueWants, initialState, isLocallySatisfied, stage, takeWantBatch,
} from "../ReplicationSession.js"

describe("ReplicationSession transitions", () => {
	it("takeWantBatch respects maxOutstandingWants and maxIdsPerMessage", () => {
		const s = pipe(
			{ ...initialState, peerLimits: { maxIdsPerMessage: 3, maxOutstandingWants: 5 } },
			enqueueWants(["a", "b", "c", "d", "e", "f", "g"] as never)
		)
		const [batch, s2] = takeWantBatch(s)
		expect(batch.length).toBe(3)                        // capped by maxIdsPerMessage
		expect(HashSet.size(s2.outstanding)).toBe(3)
		const [batch2] = takeWantBatch(s2)
		expect(batch2.length).toBe(2)                       // window room = 5 − 3
	})

	it("enqueueWants excludes ids already outstanding or staged", () => {
		const s = pipe(initialState, enqueueWants(["a", "b"] as never), (s0) =>
			takeWantBatch(s0)[1] // a,b now outstanding
		)
		const s2 = enqueueWants(["a", "b", "c"] as never)(s)
		expect(HashSet.has(s2.wantQueue, "c" as never)).toBe(true)
		expect(HashSet.has(s2.wantQueue, "a" as never)).toBe(false)
	})

	it("stage records a blockedOn edge per missing parent; not locally satisfied while staged", () => {
		const ev = { id: "child", backlinks: { p: "parent" } } as never
		const s = pipe({ ...initialState, headsReceived: true }, stage(ev, ["parent"] as never))
		expect(HashMap.has(s.staged, "child" as never)).toBe(true)
		expect(HashSet.has(HashMap.unsafeGet(s.blockedOn, "parent" as never), "child" as never)).toBe(true)
		expect(isLocallySatisfied(s)).toBe(false)
	})
	// ...also: reveal grows offered; unblock returns children + settles parent;
	//    isLocallySatisfied true only when headsReceived && all three sets empty;
	//    intersectByFilterKey keeps only shared filterKeys.
})
```

Implement the pure functions to green (they already exist in the Step 3 reference — this
step just pins them independently). Commit: `test(graph-eventstore): pure session transitions`.

**Step 1b (5b): Failing scenario tests — design §4.3.** Test harness shape (reuse everywhere):

```ts
type Seed = (store: EventStore["Type"]) => Effect.Effect<unknown, unknown>
const noSeed: Seed = () => Effect.void

const runPair = (opts: {
	seedA?: Seed
	seedB?: Seed
	scope: ReadonlyArray<WireScopeFilter>
	modeA?: SessionMode; modeB?: SessionMode
}) =>
	Effect.gen(function* () {
		const { seedA = noSeed, seedB = noSeed } = opts
		const storeA = yield* makeStore(testRegistry) // InMemoryStoreLayer via Layer.build, or make() directly
		const storeB = yield* makeStore(testRegistry)
		yield* seedA(storeA)
		yield* seedB(storeB)
		const { a, b } = yield* makeSocketPair
		const sessionA = yield* replicate(a, { peerId: "A", scope: opts.scope, mode: opts.modeA ?? "once" })
			.pipe(Effect.provideService(EventStore, storeA))
		const sessionB = yield* replicate(b, { peerId: "B", scope: opts.scope, mode: opts.modeB ?? "once" })
			.pipe(Effect.provideService(EventStore, storeB))
		return { storeA, storeB, sessionA, sessionB }
	})
```

Tests:

```ts
it.scoped("once: one-sided catch-up converges and both close DRAINED", ...)
	// seed B: User→Board→Todo chain; A empty; scope = all four tags
	// await both sessionX.awaitClose → "DRAINED"
	// assert storeA.hasEvent(todoId) && counts equal
it.scoped("once: bidirectional divergence — both sides receive the other's events", ...)
	// A has Todo1 chain, B has Todo2 chain sharing NOTHING; after close both stores hold both
it.scoped("once: deep closure staged out of order, flatIds derived locally", ...)
	// B: chain of depth 4 (User→Board→Todo→Completed); A empty
	// after convergence assert A's Completed node flatIds == B's (queried, not transferred)
it.scoped("once: already-converged stores exchange no Data", ...)
	// seed BOTH with the same deterministic events (fixed occurredAt → same content ids);
	// count Data messages via a tap/spy on one socket if cheap, else assert close + equal counts
```

**Step 2:** FAIL (`replicate` missing).

**Step 3: Implement.** Reference implementation — internals may deviate, the tests are the
contract. Key constraints: no `for`-loop-with-mutation in Effect code (use
`Effect.forEach`/`Stream`), `Match.value` over switch, HashSet/HashMap.

```ts
import { Ndjson, Socket } from "@effect/platform"
import {
	Array as Arr, Deferred, Effect, HashMap, HashSet, Mailbox, Match,
	Option, Ref, Schema as S, Stream, pipe,
} from "effect"

import { EventStore } from "./GraphEventStoreClient.js"
import type { EventId } from "./EventHash.js"
import {
	DEFAULT_LIMITS, PROTOCOL_VERSION, ReplicationMessageSchema, filterKeyOf,
} from "./ReplicationProtocol.js"
import type {
	ByeReason, Limits, ReplicationMessage, SessionMode, WireEvent, WireScopeFilter,
} from "./ReplicationProtocol.js"

export class ReplicationError extends S.TaggedError<ReplicationError>()(
	"ReplicationError",
	{ reason: S.String }
) {}

export interface ReplicateOptions {
	readonly peerId: string
	readonly scope: ReadonlyArray<WireScopeFilter>
	readonly mode: SessionMode
	readonly limits?: Partial<Limits>
	/** Hello-time gate: filters this side will serve to that peer. Default: everything requested. */
	readonly grantScope?: (
		peerId: string,
		requested: ReadonlyArray<WireScopeFilter>
	) => Effect.Effect<ReadonlyArray<WireScopeFilter>>
}

export interface ReplicationSessionHandle {
	/** Resolves with the close reason (DRAINED on clean once-completion). */
	readonly awaitClose: Effect.Effect<ByeReason, ReplicationError>
}

// ════════════════════════════════════════════════════════════════════
// Pure session state + transitions — no IO, unit-testable in isolation.
// One immutable record behind ONE Ref; every mutation is a pure function
// applied via Ref.update / Ref.modify (atomic, no scattered-Ref races).
// ════════════════════════════════════════════════════════════════════

interface SessionState {
	readonly offered: HashSet.HashSet<EventId>      // ids revealed to peer
	readonly outstanding: HashSet.HashSet<EventId>  // my Wants awaiting Data
	readonly wantQueue: HashSet.HashSet<EventId>    // discovered, not yet Wanted
	readonly staged: HashMap.HashMap<EventId, WireEvent>
	readonly blockedOn: HashMap.HashMap<EventId, HashSet.HashSet<EventId>> // parent → staged children
	readonly peerLimits: Limits
	readonly headsReceived: boolean
	readonly selfByeSent: boolean
	readonly peerByeSeen: boolean
}

const initialState: SessionState = {
	offered: HashSet.empty(),
	outstanding: HashSet.empty(),
	wantQueue: HashSet.empty(),
	staged: HashMap.empty(),
	blockedOn: HashMap.empty(),
	peerLimits: DEFAULT_LIMITS,
	headsReceived: false,
	selfByeSent: false,
	peerByeSeen: false,
}

const backlinkTargets = (event: WireEvent): ReadonlyArray<EventId> =>
	Arr.dedupe(Object.values(event.backlinks))

const reveal =
	(ids: Iterable<EventId>) =>
	(s: SessionState): SessionState => ({
		...s,
		offered: HashSet.union(s.offered, HashSet.fromIterable(ids)),
	})

/** Enqueue ids for Wanting — minus anything already outstanding, staged, or queued. */
const enqueueWants =
	(ids: Iterable<EventId>) =>
	(s: SessionState): SessionState => ({
		...s,
		wantQueue: pipe(
			HashSet.fromIterable(ids),
			HashSet.difference(s.outstanding),
			HashSet.difference(HashSet.fromIterable(HashMap.keys(s.staged))),
			(fresh) => HashSet.union(s.wantQueue, fresh)
		),
	})

/** Move a bounded batch from wantQueue to outstanding (peer's advertised window). */
const takeWantBatch = (
	s: SessionState
): [ReadonlyArray<EventId>, SessionState] => {
	const room = s.peerLimits.maxOutstandingWants - HashSet.size(s.outstanding)
	const batch = pipe(
		HashSet.toValues(s.wantQueue),
		Arr.take(Math.max(0, Math.min(room, s.peerLimits.maxIdsPerMessage)))
	)
	return [
		batch,
		{
			...s,
			wantQueue: HashSet.difference(s.wantQueue, HashSet.fromIterable(batch)),
			outstanding: HashSet.union(s.outstanding, HashSet.fromIterable(batch)),
		},
	]
}

const settle =
	(id: EventId) =>
	(s: SessionState): SessionState => ({
		...s,
		outstanding: HashSet.remove(s.outstanding, id),
	})

const stage =
	(event: WireEvent, missing: ReadonlyArray<EventId>) =>
	(s: SessionState): SessionState => ({
		...settle(event.id)(s),
		staged: HashMap.set(s.staged, event.id, event),
		blockedOn: Arr.reduce(missing, s.blockedOn, (m, parentId) =>
			HashMap.set(
				m,
				parentId,
				pipe(
					HashMap.get(m, parentId),
					Option.getOrElse(() => HashSet.empty<EventId>()),
					HashSet.add(event.id)
				)
			)
		),
	})

/** Children blocked on this parent, and the state with the parent settled. */
const unblock = (
	parentId: EventId
): ((s: SessionState) => [HashSet.HashSet<EventId>, SessionState]) =>
	(s) => [
		pipe(
			HashMap.get(s.blockedOn, parentId),
			Option.getOrElse(() => HashSet.empty<EventId>())
		),
		{
			...settle(parentId)(s),
			blockedOn: HashMap.remove(s.blockedOn, parentId),
		},
	]

const unstage =
	(id: EventId) =>
	(s: SessionState): SessionState => ({
		...s,
		staged: HashMap.remove(s.staged, id),
	})

const isLocallySatisfied = (s: SessionState): boolean =>
	s.headsReceived &&
	HashSet.size(s.outstanding) === 0 &&
	HashSet.size(s.wantQueue) === 0 &&
	HashMap.size(s.staged) === 0

const intersectByFilterKey = (
	mine: ReadonlyArray<WireScopeFilter>,
	theirs: ReadonlyArray<WireScopeFilter>
): ReadonlyArray<WireScopeFilter> => {
	const theirKeys = HashSet.fromIterable(theirs.map(filterKeyOf))
	return mine.filter((f) => HashSet.has(theirKeys, filterKeyOf(f)))
}

// ════════════════════════════════════════════════════════════════════
// The session — effectful interpreter around the pure core.
// ════════════════════════════════════════════════════════════════════

export const replicate = (
	socket: Socket.Socket,
	options: ReplicateOptions
): Effect.Effect<ReplicationSessionHandle, never, EventStore | Scope.Scope> =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits }
		const outbox = yield* Mailbox.make<ReplicationMessage>()
		const closed = yield* Deferred.make<ByeReason, ReplicationError>()
		const state = yield* Ref.make(initialState)

		const send = (m: ReplicationMessage) => outbox.offer(m).pipe(Effect.asVoid)

		const abort = (reason: ByeReason) =>
			Deferred.succeed(closed, reason).pipe(Effect.zipRight(outbox.end))

		const missingParents = (event: WireEvent) =>
			Effect.filter(backlinkTargets(event), (parentId) =>
				store.hasEvent(parentId).pipe(Effect.orDie, Effect.map((has) => !has))
			)

		const pumpWants = Ref.modify(state, takeWantBatch).pipe(
			Effect.flatMap((batch) =>
				send({ _tag: "Want", ids: batch }).pipe(
					Effect.when(() => batch.length > 0)
				)
			)
		)

		const maybeClose = Ref.get(state).pipe(
			Effect.flatMap((s) =>
				abort("DRAINED").pipe(
					Effect.when(() => s.selfByeSent && s.peerByeSeen)
				)
			)
		)

		const maybeDrain = Ref.modify(state, (s) =>
			options.mode === "once" && !s.selfByeSent && isLocallySatisfied(s)
				? [true, { ...s, selfByeSent: true }]
				: [false, s]
		).pipe(
			Effect.flatMap((drain) =>
				send({ _tag: "Bye", reason: "DRAINED" }).pipe(
					Effect.zipRight(maybeClose),
					Effect.when(() => drain)
				)
			)
		)

		// Insert an event whose parents are all present; cascade unblocked stragglers.
		const insertReady = (event: WireEvent): Effect.Effect<void> =>
			store.insertWireEvent(event).pipe(
				Effect.orDie, // parents guaranteed by staging; storage failure = defect
				Effect.zipRight(Ref.modify(state, unblock(event.id))),
				Effect.flatMap((children) =>
					Effect.forEach(HashSet.toValues(children), tryUnstage, {
						discard: true,
					})
				)
			)

		const tryUnstage = (childId: EventId): Effect.Effect<void> =>
			Ref.get(state).pipe(
				Effect.map((s) => HashMap.get(s.staged, childId)),
				Effect.flatMap(
					Option.match({
						onNone: () => Effect.void,
						onSome: (event) =>
							missingParents(event).pipe(
								Effect.flatMap((missing) =>
									Ref.update(state, unstage(childId)).pipe(
										Effect.zipRight(insertReady(event)),
										Effect.when(() => missing.length === 0),
										Effect.asVoid
									)
								)
							),
					})
				)
			)

		const onData = (event: WireEvent): Effect.Effect<void> =>
			Effect.gen(function* () {
				// Verify BEFORE staging (§4.2 finding 5): recompute the content address.
				const valid = yield* verifyWireEvent(store.registry, event)
				const exists = yield* store.hasEvent(event.id).pipe(Effect.orDie)
				yield* Match.value({ valid, exists }).pipe(
					Match.when({ valid: false }, () =>
						Ref.update(state, settle(event.id))  // drop; free the window slot
					),
					Match.when({ exists: true }, () =>
						Ref.update(state, settle(event.id))
					),
					Match.orElse(() =>
						missingParents(event).pipe(
							Effect.flatMap((missing) =>
								missing.length === 0
									? insertReady(event)
									: Ref.update(state, (s) =>
											pipe(s, stage(event, missing), enqueueWants(missing))
										)
							)
						)
					)
				)
				yield* pumpWants
				yield* maybeDrain
			})

		const wantMissing = (ids: ReadonlyArray<EventId>) =>
			Effect.filter(ids, (id) =>
				store.hasEvent(id).pipe(Effect.orDie, Effect.map((has) => !has))
			).pipe(
				Effect.flatMap((missing) =>
					Ref.update(state, enqueueWants(missing))
				),
				Effect.zipRight(pumpWants)
			)

		const handleMessage = (msg: ReplicationMessage): Effect.Effect<void> =>
			Match.value(msg).pipe(
				Match.tag("Hello", (hello) =>
					Effect.gen(function* () {
						if (hello.protocolVersion !== PROTOCOL_VERSION) {
							yield* send({ _tag: "Bye", reason: "VERSION_MISMATCH" })
							return yield* abort("VERSION_MISMATCH")
						}
						yield* Ref.update(state, (s) => ({ ...s, peerLimits: hello.limits }))
						const granted = yield* (
							options.grantScope ?? ((_, requested) => Effect.succeed(requested))
						)(hello.peerId, intersectByFilterKey(options.scope, hello.scope))
						const entries = yield* Effect.forEach(granted, (filter) =>
							store.getHeads([filter]).pipe(
								Effect.orDie,
								Effect.map((heads) => ({ filterKey: filterKeyOf(filter), heads }))
							)
						)
						yield* Ref.update(state, reveal(entries.flatMap((e) => e.heads)))
						yield* send({ _tag: "Heads", entries })
					})
				),
				Match.tag("Heads", ({ entries }) =>
					Ref.update(state, (s) => ({ ...s, headsReceived: true })).pipe(
						Effect.zipRight(wantMissing(entries.flatMap((e) => e.heads))),
						Effect.zipRight(maybeDrain)
					)
				),
				Match.tag("Want", ({ ids }) =>
					Effect.gen(function* () {
						const s = yield* Ref.get(state)
						if (!HashSet.isSubset(HashSet.fromIterable(ids), s.offered)) {
							yield* send({ _tag: "Bye", reason: "PROTOCOL_VIOLATION" })
							return yield* abort("PROTOCOL_VIOLATION")
						}
						const events = yield* store.getWireEvents(ids).pipe(Effect.orDie)
						// The offered-set grows through the backlinks of served Data (§4.2).
						yield* Ref.update(state, reveal(events.flatMap(backlinkTargets)))
						yield* Effect.forEach(events, (event) => send({ _tag: "Data", event }), {
							discard: true,
						})
					})
				),
				Match.tag("Data", ({ event }) => onData(event)),
				Match.tag("Have", ({ ids }) => wantMissing(ids)),
				Match.tag("Bye", ({ reason }) =>
					Ref.update(state, (s) => ({ ...s, peerByeSeen: true })).pipe(
						Effect.zipRight(
							reason === "DRAINED"
								? maybeClose.pipe(Effect.zipRight(maybeDrain))
								: abort(reason)
						)
					)
				),
				Match.exhaustive
			)

		// ── Wire it up: outbox → ndjson duplex over socket → inbound handler ──
		const duplex = Socket.toChannel(socket).pipe(
			Ndjson.duplexSchema({
				inputSchema: ReplicationMessageSchema,
				outputSchema: ReplicationMessageSchema,
			})
		)
		const inbound = Mailbox.toStream(outbox).pipe(Stream.pipeThroughChannel(duplex))

		yield* send({
			_tag: "Hello",
			peerId: options.peerId,
			protocolVersion: PROTOCOL_VERSION,
			scope: options.scope,
			mode: options.mode,
			limits,
		})

		yield* Stream.runForEach(inbound, handleMessage).pipe(
			Effect.catchAll((cause) =>
				Deferred.fail(closed, new ReplicationError({ reason: String(cause) }))
			),
			Effect.ensuring(Deferred.succeed(closed, "SHUTDOWN")),
			Effect.forkScoped
		)

		return { awaitClose: Deferred.await(closed) }
	})
```

Remaining helper: `verifyWireEvent(registry, wireEvent)` — decode the payload with the
registry's schema for the tag, recompute via `hashEvent`, compare to `event.id`; mirror
however `replicateFromRemote` verifies today (read that code first, reuse its pieces).
**Mode/live handling is Task 7 — for now `mode: "live"` simply never sends `Bye`.**

Type notes: internal ids are wire `EventId`s — keep them as `EventId` end-to-end, don't
convert to `EventIdBrand` in the session (the store methods take wire ids). No `as never`
/ `as any` casts anywhere; if a type fights you, the model is wrong — fix the model.

**Coding-rules checklist for this task** (from the repo memories — self-audit before the
commit):

- ONE `Ref<SessionState>` with pure transition functions; never scattered `Ref`s per field
  (atomicity + testability — the transitions are unit-testable without IO).
- `HashSet`/`HashMap` only — no native `Set`/`Map`, no `[...new Set(...)]`
  (memory `feedback_effect_option_hashmap_piping`); set algebra via
  `union`/`difference`/`isSubset`, not `reduce`.
- `Option.match` for effectful branches on `Option` — no `isNone` + early return.
- `Effect.forEach`/`Effect.filter`/`Stream` — no `for`/`while` in Effect code
  (memory `feedback_no_for_loops`).
- `Match.value(...).pipe(Match.tag(...), Match.exhaustive)` — no `switch`
  (memory `feedback_no_switch`).
- `Effect.when(() => cond)` for conditional effects instead of `if` where it reads well;
  plain guard-`if` inside `Effect.gen` is acceptable only for abort paths.
- `Effect.orDie` on store errors is deliberate (storage failure inside a session = defect),
  NOT an error-channel cast (memory `feedback_no_never_error_cast` — casting is banned,
  `orDie` is the explicit, sanctioned form).

**Step 4:** `pnpm test -- ReplicationSession` → the four tests PASS. Expect iteration here —
this is the crux task; debug with `Effect.tap(Effect.log)` on `handleMessage` if stuck, and
consult §4.3 scenario 1 message-by-message.

**Step 5: Commit** — `feat(graph-eventstore): ReplicationSession once-mode reconciliation`

---

### Task 6: Violations, tampering, partial grant · **Tier B** (scenario, test-first — non-negotiable)

These adversarial paths are NEVER exercised by the demo (a tampered event silently accepted,
a hang on partial grant). If they aren't tested here, they aren't tested at all. Test-first.

**Step 1: Failing tests** (append to `ReplicationSession.test.ts`):

```ts
it.scoped("tampered Data is dropped (hash mismatch), session continues", ...)
	// run a raw half-session: drive one socket end manually (encode messages with
	// Ndjson yourself via the test kit) — send Hello, respond to Want with a Data whose
	// payload was mutated; assert store never contains the id and session still closes
it.scoped("Want outside offered-set → Bye(PROTOCOL_VIOLATION)", ...)
	// manual peer sends Want for a random id right after Heads; assert awaitClose
	// resolves PROTOCOL_VIOLATION on the honest side
it.scoped("partial grant: denied filter absent from Heads, requester proceeds", ...)
	// grantScope on B returns only filter1 of [filter1, filter2]; A converges on
	// filter1's events and closes DRAINED (no hang) — assert filter2 events absent on A
```

Add to `replicationTestKit.ts` a `manualPeer(socket)` helper: returns
`{ send: (msg) => Effect, messages: Stream }` built from the same
`Ndjson.duplexSchema` + `Mailbox` composition — lets tests speak raw protocol.

**Steps 2–4:** FAIL → implement gaps (most of this already falls out of Task 5's code) →
PASS. **Step 5: Commit** — `test(graph-eventstore): protocol violation, tamper, partial-grant coverage`

---

### Task 7: Live mode · **Tier B** (scenario)

One integration assertion: append after convergence propagates to the peer. Coarse-grained,
not micro-TDD.

**Step 1: Failing test:**

```ts
it.scoped("live: append after convergence pushes to peer via Have/Want/Data", () =>
	// modeA = modeB = "live"; converge (poll until equal counts — use TestClock-free
	// Effect.repeat with tiny sleeps, or await a projected count), then append TodoAdded
	// on A; assert B eventually holds it. Close by interrupting the scope.
it.scoped("live sessions do not self-terminate after convergence", ...)
	// after convergence, sessions still open (awaitClose not resolved); scope interrupt ends them
```

**Step 3: Implement** in `ReplicationSession.ts`: when `options.mode === "live"` (and after
our `Heads` was sent), fork a scoped fiber:

```ts
// outbound live driver: announce new local in-scope heads
const liveOutbound = Effect.gen(function* () {
	const granted = yield* Ref.get(grantedRef) // set in Hello handler
	// store.subscribe(filters) — check exact signature at GraphEventStoreClient.ts:252;
	// convert granted wire filters via makeLineageEventFilter
	const stream = yield* store.subscribe(/* converted filters */)
	yield* Stream.runForEach(stream, (event) =>
		Effect.gen(function* () {
			const id = toWireEventId(event.id)
			yield* Ref.update(offered, HashSet.add(id))
			yield* send({ _tag: "Have", filterKey: filterKeyFor(event, granted), ids: [id] })
		})
	)
}).pipe(Effect.forkScoped)
```

Echo note: events inserted FROM this peer will re-emit as `Have` back to it — harmless
(peer's membership check ignores them); do not build suppression (YAGNI, design §8 gossip).

**Step 4:** PASS, full suite green. **Step 5: Commit** — `feat(graph-eventstore): live-mode Have push`

---

### Task 8: Flow-control limits + exports · **Tier A** (unit-TDD)

Off-by-one-prone bounds; the test pins `≤N ids per Want` and `≤M outstanding`. Note: the pure
side of this is already covered by the Task 5a `takeWantBatch` unit test — Task 8 adds the
*wire-level* assertion (a real peer never receives an over-budget `Want`) plus the exports.

**Step 1: Failing tests:**

```ts
it.scoped("Want batches respect peer's maxIdsPerMessage and maxOutstandingWants", ...)
	// B seeds 20 independent chains; A sets limits via manualPeer Hello
	// {maxIdsPerMessage: 3, maxOutstandingWants: 5}; assert every received Want has ≤3 ids
	// and outstanding never exceeds 5 (track in the manual peer)
```

**Step 3:** Should already pass from Task 5's `pumpWants`; fix if not.

Then add exports to `packages/graph-eventstore/src/index.ts`:

```ts
export * from "./ReplicationProtocol.js"
export * from "./ReplicationSession.js"
```

**Step 4:** `pnpm test && pnpm typecheck && pnpm lint && pnpm build` — all green. The
`build` matters: the demo app imports from `graph-eventstore` **dist** (memory
`domain_content_addressing_convergence`: consumers import from dist).

**Step 5: Commit** — `feat(graph-eventstore): flow-control test + public replication exports`

---

### Task 9: Demo app scaffold — `apps/sync-demo` · **Tier C** (no tests)

Verify by `pnpm dev` rendering. Testing scaffolding is pure ceremony.

**Files:**
- Create: `apps/sync-demo/package.json`, `vite.config.ts`, `tsconfig.json`, `index.html`,
  `src/main.tsx`, `src/App.tsx` (placeholder), `src/index.css`

**Step 1:** Scaffold by hand (no `create-vite` — match workspace conventions):

`package.json` (versions: copy exact ones from `apps/react-tanstarter/package.json` for
react/vite/effect/@effect-atom; `graph-eventstore: "workspace:*"`, `@effect/platform` same
as the package):

```json
{
	"name": "sync-demo",
	"private": true,
	"type": "module",
	"scripts": {
		"dev": "vite",
		"build": "vite build",
		"typecheck": "tsc --noEmit",
		"lint": "oxlint ."
	},
	"dependencies": {
		"@effect-atom/atom-react": "^0.5.0",
		"@effect/platform": "0.96.0",
		"effect": "3.21.0",
		"graph-eventstore": "workspace:*",
		"react": "^19.1.1",
		"react-dom": "^19.1.1"
	},
	"devDependencies": {
		"@routelab/typescript-config": "workspace:*",
		"@types/react": "^19.1.9",
		"@types/react-dom": "^19.1.7",
		"@vitejs/plugin-react": "^4.7.0",
		"typescript": "^5.9.3",
		"vite": "^7.0.6"
	}
}
```

Plain CSS in `src/index.css` (no Tailwind — one-page demo, YAGNI). `tsconfig.json` extends
`@routelab/typescript-config` (copy the shape from another app; jsx: react-jsx).
`src/App.tsx`: `export const App = () => <h1>sync-demo</h1>`.

**Step 2:** `pnpm install` (repo root), then `cd apps/sync-demo && pnpm dev` — page renders.
`pnpm typecheck` clean.

**Step 3: Commit** — `feat(sync-demo): vite scaffold`

---

### Task 10: Demo domain — registry, deterministic seed, peer runtime · **Tier C** (no unit tests)

Integration glue over an already-tested protocol (Tasks 1–8). Verify by the demo working, not
by unit tests on wiring.

**Files:**
- Create: `apps/sync-demo/src/domain.ts`, `apps/sync-demo/src/peer.ts`

**Step 1: `domain.ts`** — same registry as the test kit (UserJoined / BoardCreated /
TodoAdded / TodoCompleted) **plus the convergence showcase**: a deterministic seed chain
with **fixed** `occurredAt`, so every peer independently computes identical content
addresses and the board converges as one entity without coordination:

```ts
export const SEED_AT = DateTime.unsafeMake("2026-01-01T00:00:00Z")

export const seedBoard = Effect.gen(function* () {
	const store = yield* EventStore
	const chain = DraftEventChain.create(registry)
		.addWithRef("user", { tag: "UserJoined", payload: { name: "demo" }, occurredAt: SEED_AT, backlinks: {} })
		.addWithRef("board", (ctx) => ({
			tag: "BoardCreated", payload: { name: "Shared Board" }, occurredAt: SEED_AT,
			backlinks: { creator: ctx.refs.user },
		}))
	return yield* store.append(chain) // → same ids on every peer; re-seed converges (no-op)
})
```

(Check `DraftEventChain` node shape for the `occurredAt` field name — see
`DraftEventChain.ts`; `append` resolves occurredAt per node.)

Scope: `export const demoScope: WireScopeFilter[]` — one entry per tag,
`payloadPredicate: true`, `tracesTo: {}`.

**Step 2: `peer.ts`** — one store+runtime per peer, plus the hub:

```ts
export interface Peer {
	readonly name: string
	readonly runtime: ManagedRuntime.ManagedRuntime<EventStore | EventStoreReader | EventStoreWriter, never>
	readonly connect: () => Promise<void>     // build socket pair to hub, run live sessions both ends
	readonly disconnect: () => Promise<void>  // close the connection scope
	readonly connected: SubscriptionRef.SubscriptionRef<boolean>
	readonly todos: SubscriptionRef.SubscriptionRef<HashMap.HashMap<string, TodoView>> // Task 11 Step 1
}

// The hub is a peer-less store the UI also inspects (getLatestSequenceNumber, getHeads,
// hasEvent for badge derivation). Expose its runtime so Task 11 can read it.
export const hubRuntime = ManagedRuntime.make(InMemoryStoreLayer(registry))

export const makePeer = (name: string): Peer => { /*
	- runtime = ManagedRuntime.make(InMemoryStoreLayer(registry))
	- on creation: runtime.runPromise(seedBoard) and hubRuntime.runPromise(seedBoard once)
	- todos = the SubscriptionRef from the Task 11 todosProjector.executeLive, built here
	- connect(): const {a,b} = await makeSocketPair (move helper to graph-eventstore
	  src/SocketPair.ts and export it — it is runtime code now, not test kit; do that move
	  in this step and re-export from index.ts)
	  scope = Effect.runFork on each runtime:
	    peer side:  Effect.scoped(replicate(a, {peerId: name, scope: demoScope, mode: "live"})
	                  .pipe(Effect.flatMap(h => h.awaitClose)))
	    hub side:   same with socket b, peerId "hub", inside hubRuntime.runFork
	  keep both Fiber handles; set connected=true
	- disconnect(): Fiber.interrupt both; connected=false
*/ }
export const peers = [makePeer("Peer A"), makePeer("Peer B")]
```

**Step 3:** `pnpm typecheck` in the app → clean. **Commit** —
`feat(sync-demo): domain registry, deterministic seed, peer runtimes`

---

### Task 11: Projection → atoms → UI · **Tier C** (no tests; build-clean is the gate)

Memory `feedback_build_dont_verify`: the user validates the demo by using it. `typecheck` +
`build` clean is the gate here.

**Files:**
- Create: `apps/sync-demo/src/atoms.ts`, `apps/sync-demo/src/HubStrip.tsx`,
  `apps/sync-demo/src/TodoPane.tsx`, `apps/sync-demo/src/TodoItem.tsx`,
  `apps/sync-demo/src/ConvergenceToast.tsx`
- Modify: `apps/sync-demo/src/App.tsx`, `apps/sync-demo/src/index.css`

**Step 1: `atoms.ts`** — todos via `InMemoryProjector` (the showcase requirement):

```ts
export interface TodoView { readonly id: string; readonly title: string; readonly done: boolean }

const todosProjector = InMemoryProjector.for(registry)
	.events(["TodoAdded", "TodoCompleted"])
	.withInitialState(() => HashMap.empty<string, TodoView>())
	.handle("TodoAdded", (state, event) =>
		Effect.succeed(HashMap.set(state, String(event.id), {
			id: String(event.id), title: event.payload.title, done: false,
		})))
	.handle("TodoCompleted", (state, event) =>
		Effect.succeed(HashMap.modify(state, todoIdOf(event), (t) => ({ ...t, done: true }))))
	// todoIdOf: read the backlink target id off the LiveEventNode — check the accessor
	// shape in GraphNode.ts FIRST and write one small pure helper; no `?? `-chain guessing.
	.build()
	// NOTE: check LiveEventNode backlink accessor shape in GraphNode.ts before writing
	// the Completed handler — backlinks may be live nodes, not raw ids.
```

Per peer: `executeLive({ mode: "subscribe" })` (memory store implements
`subscribeToLatestSequence` — `GraphEventStoreClientMemory.ts:487`), run inside the peer's
runtime at module init, exposing a `SubscriptionRef<HashMap<...>>`. Bridge to React with
`@effect-atom`: follow the atom patterns in `apps/react-tanstarter` (grep `Atom.make` /
`Atom.family` there; **wrap family keys in `Data.struct`** — memory
`feedback_atom_family_structural_keys`) or, if the bridge fights you, a
`useSyncExternalStore` hook over `SubscriptionRef.changes` is acceptable for this demo —
note which you chose in the commit message.

Actions (plain effects run via peer runtime, no forms):

```ts
export const addTodo = (peer: Peer, title: string) =>
	peer.runtime.runPromise(Effect.gen(function* () {
		const store = yield* EventStore
		const boardId = /* the deterministic board id — export it from domain.ts by
			computing the seed chain's ids once (seedBoard returns namedIds) */
		yield* store.append(DraftEventChain.create(registry).add(() => ({
			tag: "TodoAdded", payload: { title }, backlinks: { board: boardId },
		})))
	}))
export const completeTodo = (peer: Peer, todoId: string) => /* analogous, backlink todo */
```

**Step 1b: sync-state derivation — the badges.** The UI's job is to make offline divergence
and convergence *visible*, so each todo needs a `synced | local-only` status. Definition:
a todo is **synced** iff the **hub** holds its event id (`hubRuntime` → `store.hasEvent(todoId)`), else
**local-only**. This is derived, cheap, and itself showcases `hasEvent`. Model it as a second
per-peer live projection that, on each change, cross-checks the hub:

```ts
export type TodoStatus = "synced" | "local-only"
export interface TodoRow extends TodoView { readonly status: TodoStatus }

// Combine a peer's todos with hub membership. Runs in the peer runtime; reads the hub store.
export const todoRowsRef = (peer: Peer) =>
	Effect.gen(function* () {
		const todos = yield* peer.todos // SubscriptionRef<HashMap<id, TodoView>> from Step 1
		// derive a SubscriptionRef<ReadonlyArray<TodoRow>> that re-derives on todos change
		// OR on hub-frontier change: subscribe to BOTH peer.todos.changes and a hub
		// sequence tick, and recompute status via hubRuntime.runPromise(store.hasEvent(id)).
		// Keep it declarative: Stream.merge the two change signals → Effect (recompute) →
		// SubscriptionRef.set. No useEffect, no manual polling loop in React.
	})
```

(Recomputing on the hub tick is what flips badges from `local-only` → `synced` the instant a
reconnect converges — the visible climax.)

**Step 2: The UI — layout & mockup.** Side-by-side peer columns under a full-width hub strip.
Build toward this (plain CSS grid; `Match.value(...).pipe(...)` for all conditionals per
memory `feedback_match_api_for_conditionals`; no `useEffect` for data per
`feedback_no_useeffect_for_atoms`):

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  RouteLab Sync Demo   ·   Shared Board: "Groceries"                            │
│  ┌───────────────────────────── HUB ──────────────────────────────────────┐   │
│  │  ● online   ·   42 events   ·   heads: a3f1, b7c2        [ pause hub ]   │   │
│  └─────────────────────────────────────────────────────────────────────────┘  │
├────────────────────────────────────┬───────────────────────────────────────────┤
│  PEER A            ● online   ⇅ live │  PEER B           ○ offline   ⇅ paused    │
│  21 events · head a3f1               │  19 events · head b7c2 (2 ahead, unsynced)│
│  ┌─────────────────────────────────┐ │  ┌──────────────────────────────────────┐│
│  │ [ add a todo…            ] (+)   │ │  │ [ add a todo…             ] (+)       ││
│  ├─────────────────────────────────┤ │  ├──────────────────────────────────────┤│
│  │ ☑  Buy milk            ·synced   │ │  │ ☑  Buy milk             ·synced       ││
│  │ ☐  Call plumber        ·synced   │ │  │ ☐  Call plumber         ·synced       ││
│  │ ☐  Pick up parcel      ·synced   │ │  │ ☐  Pick up parcel       ·synced       ││
│  │                                  │ │  │ ☐  Water plants     ◐ local-only      ││
│  │                                  │ │  │ ☐  Book dentist     ◐ local-only      ││
│  └─────────────────────────────────┘ │  └──────────────────────────────────────┘│
│  [ ● go offline ]                    │  [ ○ go online ]  ← will push 2, pull 0    │
└────────────────────────────────────┴───────────────────────────────────────────┘
   Legend:  ·synced = present on hub    ◐ local-only = not yet replicated
```

Components:
- `App.tsx` — `<HubStrip/>` full width, then `<div class="peers-grid">{peers.map(p =>
  <TodoPane peer={p}/>)}</div>` (CSS grid, `grid-auto-flow: column`, equal columns).
- `HubStrip.tsx` — hub online dot, event count (`hub` `getLatestSequenceNumber`), heads
  (`getHeads(demoScope)`, show first 4 chars of each), a `pause hub` button (interrupts all
  hub-side sessions — lets you show a peer queuing offline even while "connected").
- `TodoPane.tsx` — header row (peer name · connection dot · `⇅ live|paused`), event-count +
  head line (with `(N ahead, unsynced)` when local-only count > 0), add-todo input, the todo
  list (`<TodoItem/>` per row: checkbox → `completeTodo`, title, status badge), and the
  online/offline toggle button whose label previews the pending delta (`will push N, pull M`
  — N = local-only count; M optional, can omit for v1).
- `TodoItem.tsx` — `Match.value(row.status).pipe(Match.when("synced", …), Match.when(
  "local-only", …), Match.exhaustive)` for the badge; checkbox disabled when already done.

**Step 3: The convergence toast — the climax.** When a peer goes online and its session
drains, show a transient toast naming the exchange, then let the badges settle:

```
   Peer B  [ ○ go online ]  clicked
   ┌────────────────────────────────────────────────────────┐
   │  ⇅  syncing…   Hello → Heads → Want ×2 → Data ×2 → Bye   │
   └────────────────────────────────────────────────────────┘
```

Cheapest honest version (no wire-tap — that's the deferred "log panel" option): derive the
toast from observable state at reconnect — `pushed = local-only count at connect time`,
`pulled = hub events the peer lacked`. Show `⇅ syncing… pushed N · pulled M`, then on
`awaitClose`/first converged tick swap to `✓ converged` and fade. Keep it a dumb timed
component fed by the connect action; do NOT thread protocol internals into React.

**Step 4: Verify build only** (memory `feedback_build_dont_verify` — the user demos it):
`pnpm typecheck && pnpm build` in `apps/sync-demo` → clean. Then eyeball the demo script
(Task 12) once by hand.

**Step 5: Commit** — `feat(sync-demo): hub strip, peer panes, sync badges, convergence toast`

---

### Task 12: README + final gates · **Tier C** (no tests)

**Files:** Create `apps/sync-demo/README.md`

**Step 1:** README: what it demonstrates (offline-first append → reconnect → convergence;
deterministic seed = content-address convergence; live push while connected), how to run
(`pnpm --filter sync-demo dev`), and the demo script:

1. Both peers online, seeded board converged — all todos show `·synced`.
2. Take **Peer B offline** (toggle). Add "Water plants" + "Book dentist" on B — they appear
   `◐ local-only`; B's header shows `(2 ahead, unsynced)`. A does not see them.
3. Add / complete a todo on **A** (still online) — it syncs to the hub instantly (`·synced`),
   but B (offline) doesn't receive it.
4. Bring **Peer B online**. The convergence toast flashes `⇅ syncing… pushed 2 · pulled 1`,
   then `✓ converged`; B's two todos flip to `·synced`, A receives them, A's earlier change
   lands on B, both head/event counts equalize.
5. (Optional) `pause hub` to show a peer queuing local-only writes even while "connected".

**Step 2: Final gates**, from repo root:

```bash
pnpm --filter graph-eventstore test
pnpm --filter graph-eventstore typecheck && pnpm --filter graph-eventstore lint
pnpm --filter graph-eventstore build
pnpm --filter sync-demo typecheck && pnpm --filter sync-demo build
```

All green. **Do NOT push** (memory `feedback_no_push`).

**Step 3: Commit** — `docs(sync-demo): README + demo script`

---

## Task order & independence

1→2→3 are sequential (each builds on the last). 4 is independent of 3. 5 needs 1–4.
6–8 need 5. 9 is independent. 10–12 need 8+9. Commit after every task; run the full
package test suite (`pnpm test`) at tasks 5, 8, and 12.

## Testing-tier summary

| Task | Tier | Posture |
|---|---|---|
| 1 schemas | C | implement-first; ONE invariant test (`flatIds` rejected) |
| 2 filterKey | A | unit-TDD (pure, 3 properties) |
| 3 store surface | A | unit-TDD (DAG logic — highest-value tests) |
| 4 socket kit | C | test infra; one sanity check |
| 5a transitions | A | unit-TDD the pure core, first |
| 5b session | B | §4.3 scenarios as integration tests |
| 6 adversarial | B | test-first, non-negotiable (demo never hits these) |
| 7 live | B | one scenario assertion |
| 8 flow-control | A | unit-TDD bounds (wire-level) |
| 9 scaffold | C | `pnpm dev` renders |
| 10 domain/runtime | C | verify by demo |
| 11 UI | C | build-clean gate |
| 12 docs/gates | C | — |

Six tasks carry genuine test-first work (2, 3, 5a, 5b, 6, 8) plus two coarse scenario tests
(7, and 6's three cases). The other five are verified by build/run, not tests.

## Deferred (file follow-ups, do not build now)

- `ReplicationServer.ts` (WS accept loop on event-sync-server) — next milestone.
- Old sync surface deletion (SyncRpc/SyncClient/SyncServer/EventChain) — after the server
  milestone replaces it end-to-end.
- Postgres/SQLite `getHeads`/`insertWireEvent` (SQL implementations), Level-1 frontier,
  cross-session inflight registry.
