> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-11-one-replication-api-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# One Replication API — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Per the project's working rules, implement every task directly in-session (no subagent-driven execution).

**Goal:** Every way an event reaches a device goes through one primitive — a `ReplicationStream` descriptor run by the `Replicator` with ancestor closure — by adding id-seeded streams and multi-valued backlinks, then remodelling traffic-count categories onto those backlinks and deleting the hand-written replication paths.

**Architecture:** Three phases, each shippable on its own.
- **Phase A** adds `ReplicationStream.events` (a stream seeded by explicit event ids) to `graph-eventstore` and moves the observer's ad-hoc fetches onto it.
- **Phase B** adds a `many("Tag")` backlink to the event registry: a non-empty set of ids of one tag, hashed as a sorted set, participating in `flat_ids`, the DAG parent check, replication closure and lineage queries, across all four stores and the wire.
- **Phase C** moves traffic-count category references from payloads to `categories: many("TrafficCountCategoryCreated")`, then deletes `replicateWithAncestry`, `payloadReferences` and `features/traffic-count/replication.ts`.

**Tech Stack:** TypeScript, Effect 3, `@effect/vitest`, graph-eventstore (Memory / KV / SQLite / Postgres stores), PostGraphile-facing projectors, pg_trickle projections, Expo observer app.

**Background:** the reasoning is in the 2026-10-10/11 design conversation (one replication primitive under every deployment profile). The traffic-count docs already anticipated this feature: `docs/plans/2026-08-18-traffic-count-locations-and-schemes-design.md` §3.2 line 161 ("canonical member ordering inside the content-address hash (sort by event id); `commutes` generalized over all members; `tracesTo` traversal through any member") and `docs/plans/2026-08-18-traffic-count-execution-layer-design.md` §2.

---

## Ground rules for the executor

- **Shared working tree.** Never run `git checkout --`, `git restore`, `git stash` or `git reset`; other sessions keep uncommitted edits on disk. Work in a worktree (Task 0.1).
- **Commits:** stage only inside the path-limited commit command: `git add <new files> && git commit -m "…" -- <every path touched>`. **Never push.**
- **Typecheck per package only**, never repo-wide: `cd <pkg> && pnpm run typecheck`. Record error counts before and after; a task may not raise any count.
- **Tests:** `@effect/vitest` with `it.effect` + `Effect.provide`. Backend tests only (no frontend tests). Single file: `cd packages/graph-eventstore && pnpm vitest run src/test/<file>.test.ts`. Postgres suites need the local DB (`localhost:5432`, db `routelab`, user `postgres`, password `password`).
- **Effect style:** no `for`/`while` loops in Effect code, no `switch` (use `Match` or lookups), `HashMap`/`HashSet` over `Map`/`Set` where state is Effect-managed, never cast errors to `never`. Existing imperative store internals that already use `for` loops may be edited in place in the same style; do not add new loops to Effect generators.
- **Edit files with the Edit/Write tools**, never `sed`/`python`/`cat >`. After any multi-site edit, grep to confirm every site changed.
- **Never run the pg_trickle deploy CLI**; `pg-trickle check` is fine.
- **Registry type depth:** the registry type sits at TypeScript's instantiation limit. After every registry or registry-type change, rebuild `@routelab/events` and typecheck `apps/observer` (TS2589 shows up there, not in the events package).

---

## Phase 0 — Setup

### Task 0.1: Worktree and baselines

**Step 1: Commit or carry the pending traffic-count cursor fix.** `apps/observer/features/traffic-count/replication.ts` has an uncommitted fix (paging `fetchByFilter` over `nextCursor`) in the main tree. Phase C deletes this file, so either commit it on the current branch first (`git commit -m "fix(observer): page traffic-count staffing fetch over nextCursor" -- apps/observer/features/traffic-count/replication.ts`) or accept it is superseded.

**Step 2: Create the worktree.**
```bash
cd <routelab-monorepo>
git worktree add ../routelab-one-replication-api -b feat/one-replication-api
cd ../routelab-one-replication-api
pnpm install --frozen-lockfile
```

**Step 3: Record baselines.** Run and write the counts into a scratch note (not committed):
```bash
for d in packages/graph-eventstore packages/events packages/commands packages/pg-trickle-projector packages/seed-eventstore apps/observer apps/projectors-runner; do
  (cd $d && echo "== $d" && pnpm run typecheck 2>&1 | grep -c "error TS")
done
cd packages/graph-eventstore && pnpm vitest run 2>&1 | tail -5
```
Expected: counts recorded (likely 0 for most). Note any pre-existing test failures so they are not attributed to this work.

---

## Phase A — Id-seeded replication streams

Design decisions (fixed for this phase):
- A descriptor gains `ids: ReadonlyArray<string>` (default `[]`). A stream may have seeds, ids, or both.
- Each id gets a **scope key** `deriveIdKey(id)` that sits beside seed keys in `StreamState` and `RunStats.remoteCounts`. An id's remote count is `1` once replicated.
- Ids are immutable, so once every id key is recorded, `probe` reports "unchanged" with **no network call**.
- `resolve` cannot batch-fetch ids (there is no by-id filter RPC, and `FetchEventResponse` has no `flatIds`). `run` therefore calls `replicateOne` per id; each store's `replicateFromRemote` already walks ancestors depth-first, so closure is preserved at one round trip per missing ancestor.
- Id streams are **pull-only**. `PushScheduler` must refuse them as push scopes.

### Task A1: Descriptor support for ids

**Files:**
- Modify: `packages/graph-eventstore/src/ReplicationStream.ts` (descriptor 114-125, `deriveStreamKey` 91-97, `isUnfiltered` 191; add new exports)
- Test: `packages/graph-eventstore/src/test/ReplicationStream.test.ts`

**Step 1: Write the failing tests.** Append a describe block:
```ts
describe("id-seeded streams", () => {
	it("derives the key from the ids, order-insensitively", () => {
		const a = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["bx", "by"] })
		const b = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["by", "bx", "bx"] })
		expect(a.key).toBe(b.key)
		expect(a.ids).toEqual(["bx", "by"])
		expect(a.seeds).toEqual([])
	})

	it("is not unfiltered", () => {
		const d = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["bx"] })
		expect(isUnfiltered(d)).toBe(false)
		expect(isUnfiltered(constant("allPending", []))).toBe(true)
	})

	it("lists a scope key per seed and per id", () => {
		const d = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["bx", "by"] })
		expect(scopeKeys(d)).toEqual([deriveIdKey("bx"), deriveIdKey("by")])
		expect(deriveIdKey("bx")).not.toBe(deriveIdKey("by"))
	})

	it("keeps tag-seeded keys unchanged", () => {
		const seeds = [
			{ eventTag: "SurveyAssigned", payloadPredicate: true, tracesTo: { UserAccountCreated: ["bu"] } },
		]
		// The id list is omitted from the preimage when empty, so existing keys do not move.
		expect(deriveStreamKey("myWork", seeds)).toBe(deriveStreamKey("myWork", seeds, []))
	})
})
```
Add `events, scopeKeys, deriveIdKey` to the `../ReplicationStream.js` import.

**Step 2: Run them to verify they fail.**
Run: `cd packages/graph-eventstore && pnpm vitest run src/test/ReplicationStream.test.ts`
Expected: FAIL (`events`/`scopeKeys`/`deriveIdKey` not exported).

**Step 3: Implement.** In `ReplicationStream.ts`:

1. Add `ids` to the descriptor:
```ts
export class ReplicationStreamDescriptor extends Data.Class<{
	/** Human-readable scope name — diagnostics and logs only. */
	readonly name: string
	/** The seeds this scope resolves to, in wire shape. */
	readonly seeds: ReadonlyArray<StreamSeed>
	/**
	 * Explicit event ids this scope pins, sorted and de-duplicated. Each one is
	 * replicated with its full ancestor closure. Ids are immutable, so an id
	 * that has converged never needs probing again.
	 */
	readonly ids: ReadonlyArray<string>
	/** Content address of `{ name, seeds, ids }` — the identity of this scope. */
	readonly key: StreamKey
}> {
	toString(): string {
		return `${this.name}@${this.key.slice(0, 12)}`
	}
}
```
2. Extend `deriveStreamKey` so empty `ids` leaves existing keys untouched:
```ts
export const deriveStreamKey = (
	name: string,
	seeds: ReadonlyArray<StreamSeed>,
	ids: ReadonlyArray<string> = []
): StreamKey => {
	const canonical = seeds
		.map(canonicalizeSeed)
		.map((s) => JSON.stringify([s.eventTag, s.payloadPredicate, s.tracesTo]))
		.sort()
	return (
		ids.length === 0 ? hashCanonical({ name, seeds: canonical }) : hashCanonical({ name, seeds: canonical, ids })
	) as StreamKey
}
```
(Keep the existing body's exact canonicalization; only add the `ids` parameter and the branch.)

3. Add the id key, scope keys and the constructor:
```ts
/** Scope key of a pinned id. Distinct namespace from seed keys. */
export const deriveIdKey = (id: string): string => hashCanonical({ id })

/** Every key this scope records watermarks under: seeds first, then ids. */
export const scopeKeys = (d: ReplicationStreamDescriptor): ReadonlyArray<string> => [
	...d.seeds.map(deriveSeedKey),
	...d.ids.map(deriveIdKey),
]

const canonicalIds = (ids: ReadonlyArray<string>): ReadonlyArray<string> => Array.from(new Set(ids)).sort()

/**
 * A scope pinned to explicit events: "these ids and everything they descend
 * from". For what a person just picked, or what a server command returned.
 */
export const events =
	<P>(name: string, build: (params: P) => ReadonlyArray<string>) =>
	(params: P): ReplicationStreamDescriptor => {
		const ids = canonicalIds(build(params))
		return new ReplicationStreamDescriptor({ name, seeds: [], ids, key: deriveStreamKey(name, [], ids) })
	}
```
4. Update `define` to pass `ids: []`, and `isUnfiltered`:
```ts
export const isUnfiltered = (d: ReplicationStreamDescriptor): boolean => d.seeds.length === 0 && d.ids.length === 0
```

**Step 4: Run the tests.** Expected: PASS, and every pre-existing test in the file still passes.

**Step 5: Typecheck** `packages/graph-eventstore`. Fix any other `new ReplicationStreamDescriptor({...})` construction (grep `new ReplicationStreamDescriptor`) by adding `ids: []`.

**Step 6: Commit.**
```bash
git commit -m "feat(graph-eventstore): id-seeded replication stream descriptors" -- packages/graph-eventstore/src/ReplicationStream.ts packages/graph-eventstore/src/test/ReplicationStream.test.ts
```

### Task A2: Stream state keyed by scope keys

**Files:**
- Modify: `packages/graph-eventstore/src/StreamState.ts` (`get` ~243 builds `seedKeys`; `recordConfirmed` ~299)
- Test: `packages/graph-eventstore/src/test/StreamState.test.ts`

**Step 1: Failing test.**
```ts
it.effect("tracks pinned ids as scope keys", () =>
	Effect.gen(function* () {
		const store = yield* makeMemoryStreamStateStore
		const d = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["bx"] })
		const cold = yield* store.get(d)
		expect(cold.seedKeys).toEqual([deriveIdKey("bx")])
		expect(isCold(cold)).toBe(true)
	})
)
```
**Step 2:** Run `pnpm vitest run src/test/StreamState.test.ts` → FAIL (`seedKeys` is `[]`).

**Step 3: Implement.** In `get` and `recordConfirmed`, replace `descriptor.seeds.map(deriveSeedKey)` (or the equivalent) with `scopeKeys(descriptor)` imported from `./ReplicationStream.js`. Apply to both the memory and the KV implementation (grep `seeds.map` in the file to find every site).

**Step 4:** Run the file → PASS.

**Step 5: Commit.**
```bash
git commit -m "feat(graph-eventstore): stream state records watermarks per pinned id" -- packages/graph-eventstore/src/StreamState.ts packages/graph-eventstore/src/test/StreamState.test.ts
```

### Task A3: Replicator runs and probes ids

**Files:**
- Modify: `packages/graph-eventstore/src/Replicator.ts` (`resolve` 397-445, `run` 447-505, `probe` 507-521)
- Test: `packages/graph-eventstore/src/test/ReplicationStream.test.ts`

**Step 1: Failing tests.** In the `convergence` describe block (uses `makeRemote`, `seedGraph`, `localLayer` from the existing harness):
```ts
it.effect("pulls pinned ids and their full ancestor closure", () =>
	Effect.gen(function* () {
		const { seeded, sourceLayer } = yield* makeRemote(seedGraph)
		const picked = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)

		const stats = yield* Effect.gen(function* () {
			const replicator = yield* makeReplicator
			const stats = yield* replicator.run(picked({ ids: [String(seeded.assignment)] }))
			const store = yield* EventStore
			const assignment = yield* store.getById(String(seeded.assignment))
			const user =
				yield* assignment.backlinks.terminal.backlinks.networkModelCreation.backlinks.createdBy.fetch
			expect(String(user.id)).toBe(String(seeded.user))
			return stats
		}).pipe(Effect.provide(Layer.mergeAll(localLayer, sourceLayer)))

		expect(stats.seedsSeen).toBe(1)
		expect(stats.remoteCounts).toEqual({ [deriveIdKey(String(seeded.assignment))]: 1 })
	}).pipe(Effect.scoped)
)

it.effect("never probes the network for converged pinned ids", () =>
	Effect.gen(function* () {
		const { seeded, sourceLayer } = yield* makeRemote(seedGraph)
		const picked = events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)
		const d = picked({ ids: [String(seeded.assignment)] })
		const failing = Layer.succeed(RemoteSource, {
			fetchEvent: () => Effect.die("probe must not fetch"),
			fetchByFilter: () => Effect.die("probe must not fetch"),
		})
		const stale = yield* Effect.gen(function* () {
			const replicator = yield* makeReplicator
			return yield* replicator.probe(d, { [deriveIdKey(String(seeded.assignment))]: 1 })
		}).pipe(Effect.provide(Layer.mergeAll(localLayer, failing)))
		expect(stale).toBe(false)
		void sourceLayer
	}).pipe(Effect.scoped)
)
```

**Step 2:** Run → FAIL (`run` on an id-only descriptor fails with `ReplicationUnsupported`).

**Step 3: Implement.**
- `resolve`: the `isUnfiltered` guard now passes id-only descriptors. Run `drainSeed` only over `descriptor.seeds` (an empty list gives empty results). Leave `seedEvents`/`ancestorIds` as computed from seeds. Build `remoteCounts` from seeds as today, then add `...Object.fromEntries(descriptor.ids.map((id) => [deriveIdKey(id), 1]))`.
- `run`: after the existing seed pass, add:
```ts
			const idResults = yield* Effect.forEach(descriptor.ids, (id) => replicateOne(descriptor.key, id), {
				concurrency: 5,
			})
			const all = [...ancestorResults, ...seedResults, ...idResults]
```
  and set `seedsSeen: plan.seedEvents.length + descriptor.ids.length`.
- `probe`: id keys never grow. Replace the body with:
```ts
	const probe = (
		descriptor: ReplicationStreamDescriptor,
		since: RemoteCounts | undefined
	): Effect.Effect<boolean, ReplicationError> =>
		since === undefined
			? Effect.succeed(true)
			: descriptor.ids.some((id) => since[deriveIdKey(id)] !== 1)
				? Effect.succeed(true)
				: Effect.forEach(
						descriptor.seeds,
						(seed) =>
							source.fetchByFilter([seed], 1).pipe(
								Effect.mapError(transportFailure(descriptor.key, "probe")),
								Effect.map((page) => page.totalCount !== (since[deriveSeedKey(seed)] ?? -1))
							),
						{ concurrency: 3 }
					).pipe(Effect.map((grew) => grew.includes(true)))
```
  Import `deriveIdKey` from `./ReplicationStream.js`.

**Step 4:** Run the whole `ReplicationStream.test.ts` → PASS.

**Step 5: Commit.**
```bash
git commit -m "feat(graph-eventstore): replicator converges and probes pinned ids" -- packages/graph-eventstore/src/Replicator.ts packages/graph-eventstore/src/test/ReplicationStream.test.ts
```

### Task A4: Push scheduler refuses id streams; exports

**Files:**
- Modify: `packages/graph-eventstore/src/PushScheduler.ts` (`asSelector` ~271)
- Modify: `packages/graph-eventstore/src/index.ts` (replication exports, lines 46-96)

**Step 1: Implement the guard.** Id streams are pull-only; a push scope built from one would silently select nothing.
```ts
const asSelector = (
	descriptor: ReplicationStreamDescriptor
): ReadonlyArray<LineageEventFilter<SealedEventRegistry>> => {
	if (descriptor.ids.length > 0) {
		throw new Error(`[PushScheduler] ${descriptor.toString()} pins event ids; id streams are pull-only`)
	}
	return descriptor.seeds as unknown as ReadonlyArray<LineageEventFilter<SealedEventRegistry>>
}
```
(A defect is correct here: it is a programming error, caught the first time such a scope is registered.)

**Step 2: Export.** In `index.ts`, extend the ReplicationStream export:
```ts
export {
	constant as constantReplicationStream,
	define as defineReplicationStream,
	events as defineEventReplicationStream,
	deriveIdKey,
	deriveSeedKey,
	deriveStreamKey,
	isUnfiltered,
	ReplicationStreamDescriptor,
	scopeKeys,
	seedOf,
	type StreamKey,
	type StreamSeed,
} from "./ReplicationStream.js"
```

**Step 3:** `cd packages/graph-eventstore && pnpm run typecheck && pnpm vitest run src/test/PushScheduler.test.ts` → clean, PASS.

**Step 4: Commit.**
```bash
git commit -m "feat(graph-eventstore): export id streams; push scheduler refuses them" -- packages/graph-eventstore/src/PushScheduler.ts packages/graph-eventstore/src/index.ts
```

### Task A5: SQLite `replicateFromRemote` keeps transport failures typed

The SQLite store maps every fetch error to `PersistedStorageError` (`GraphEventStoreClientSqlite.ts` ~1039-1110), so over SQLite a `ReplicationUnavailable`/`ReplicationDenied` raised by the Replicator's `withFetcher` surfaces as `ReplicationStorageError`. Memory and KV map only specific remote error tags.

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` (`replicateFromRemote` fetch step)
- Test: `packages/graph-eventstore/src/test/ReplicationStream.test.ts`

**Step 1: Failing test.** Add a describe that runs a replicator over the SQLite store with an unreachable remote:
```ts
describe("transport failures over SQLite", () => {
	const sqliteLayer = SqliteStoreLayerWith(registry).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
		Layer.provide(GetRandomValues.PseudoRandom)
	)
	it.effect("surface as ReplicationUnavailable, not a storage error", () =>
		Effect.gen(function* () {
			const offline = Layer.succeed(RemoteSource, {
				fetchEvent: () => Effect.fail(new Error("ECONNREFUSED")),
				fetchByFilter: () => Effect.fail(new Error("ECONNREFUSED")),
			})
			const error = yield* Effect.gen(function* () {
				const replicator = yield* makeReplicator
				return yield* replicator.run(
					events("picked", (p: { ids: ReadonlyArray<string> }) => p.ids)({ ids: ["bmissing"] })
				)
			}).pipe(Effect.flip, Effect.provide(Layer.mergeAll(sqliteLayer, offline)))
			expect(error._tag).toBe("ReplicationUnavailable")
		})
	)
})
```
Copy the `SqliteStoreLayerWith`, `SqliteClient` and `GetRandomValues` imports from `src/test/registry-evolution.test.ts`.

**Step 2:** Run → FAIL (`_tag` is `ReplicationStorageError`).

**Step 3: Implement.** Open the KV store's `replicateFromRemote` (`GraphEventStoreClientKV.ts` ~1354) and copy its fetch-error mapping (it `catchTags` only the named remote errors into `PersistedStorageError`). Replace the SQLite blanket `Effect.mapError(e => new PersistedStorageError(...))` on the `Fetcher.fetchEvent` call with that same `catchTags` block, so other errors (the Replicator's typed errors) pass through unchanged. Keep the method's declared error type; the Replicator's errors flow through the `Fetcher` it provides.

**Step 4:** Run → PASS. Run `pnpm vitest run src/test/SqliteGraphEventStore.test.ts` → PASS.

**Step 5: Commit.**
```bash
git commit -m "fix(graph-eventstore): sqlite replicateFromRemote keeps transport failures typed" -- packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts packages/graph-eventstore/src/test/ReplicationStream.test.ts
```

### Task A6: Observer call sites move to id streams

**Files:**
- Modify: `apps/observer/core/replication/streams.ts` (add `pickedEvents`)
- Modify: `apps/observer/core/replication/index.ts` (export it)
- Modify: `apps/observer/core/replication/atoms.ts` (`seedSummary` ~161)
- Modify: `apps/observer/features/find-assignments/self-assign.ts` (~212)
- Modify: `apps/observer/core/projector/moduleMutation.ts` (`replicateServerEvents` 93-101)
- Modify: `apps/observer/features/traffic-count/replication.ts` (delete `replicateMyWorkFn`, which has no callers)

**Step 1: Rebuild graph-eventstore** so the observer sees the new exports: `cd packages/graph-eventstore && pnpm run build`.

**Step 2: Add the stream.** In `streams.ts`, import `defineEventReplicationStream` next to `defineReplicationStream`, and add:
```ts
/**
 * Events someone just picked, or a server command just returned: those ids and
 * everything they descend from. The one scope seeded by id rather than lineage.
 */
export const pickedEvents = defineEventReplicationStream(
	"pickedEvents",
	(p: { ids: ReadonlyArray<string> }) => p.ids
)
```
Export `pickedEvents` from `core/replication/index.ts`.

**Step 3: Seed summary.** In `atoms.ts` `seedSummary`, include pinned ids so story logs stay meaningful, e.g. append `descriptor.ids.length > 0 ? [`ids:${descriptor.ids.length}`] : []` to whatever it returns (match its existing return shape).

**Step 4: Self-assign target.** Replace `yield* store.replicateFromRemote(params.targetId)` with:
```ts
			// The target (terminal/trip/zone/segment) and its ancestry, so the new
			// chain's backlinks resolve locally. `converge` skips the network in
			// training or without a session, so confirm the target is local after.
			yield* ensureReplicated(pickedEvents({ ids: [params.targetId] }))
			yield* store.getById(params.targetId)
```
Add `pickedEvents` to the existing `import { ensureReplicated, myWork } from "@/core/replication"`. Leave the `replicateWithAncestry` calls in the claim-post mutation alone until Task C6 (they still walk payload category ids).

**Step 5: Server-returned ids.** In `moduleMutation.ts`, replace `replicateServerEvents` with:
```ts
const replicateServerEvents = (eventIds: readonly string[]) =>
	eventIds.length === 0 ? Effect.void : ensureReplicated(pickedEvents({ ids: eventIds })).pipe(Effect.asVoid)
```
Import `ensureReplicated, pickedEvents` from `@/core/replication`. Check that the error and requirement types still fit `executeStrategy`'s signature (`EventStoreRuntimeServices` must include `Replicator` and `StreamStateStore`; if not, see Open Question 2). These branches (`remote-only`, `remote-with-local-fallback`) currently have no users; the change keeps them on the one API.

**Step 6: Delete `replicateMyWorkFn`.** Remove it and any imports only it used (`Chunk`, `Option`, `Stream`, `selectedProjectIdAtom`, `fetchByFilter`, `config`, `resolveIdentity`, `Atom` type, `sessionEventStoreRuntime`). Grep `replicateMyWorkFn` across `apps/observer` → no matches.

**Step 7: Typecheck the observer.** `cd apps/observer && pnpm run typecheck` → count ≤ baseline.

**Step 8: Commit.**
```bash
git commit -m "refactor(observer): self-assign and server results replicate via pickedEvents" -- apps/observer/core/replication/streams.ts apps/observer/core/replication/index.ts apps/observer/core/replication/atoms.ts apps/observer/features/find-assignments/self-assign.ts apps/observer/core/projector/moduleMutation.ts apps/observer/features/traffic-count/replication.ts
```

---

## Phase B — Multi-valued backlinks: `many("Tag")`

Design decisions (fixed for this phase):
- **Marker.** `ManyBacklink<T, Optional extends boolean>` with its own brand. Declared through the backlinks callback: `backlinks: (opt, many) => ({ categories: many("X"), maybe: many.optional("X") })`. The plain-record form stays as it is (no markers), as with `opt`.
- **Semantics.** A non-empty set of ids, all of one tag (no union-of-tags `many` for now). Optional `many` = the key may be absent; if present, it is non-empty.
- **Stored value.** A sorted, de-duplicated JSON array of ids. Single backlinks stay plain strings, so **every existing event id is unchanged**.
- **DAG.** Every member is a parent: it must exist (`MissingCausalParent`), it contributes to `flat_ids`, and `replicateFromRemote` recurses into every member.
- **Commutes.** `many` keys cannot appear in commutativity paths (type-level: they are omitted from `PathBuilder`). They are not written into `backlink_paths`.
- **Chains.** A `many` value in `DraftEventChain` is a non-empty tuple of `EventIdBrand<T> | NodeRef<T>`. Input slots are not allowed inside a set (keeps `compose`/`provide` single-valued).
- **Registry evolution.** `addBacklink` does not support `many`. Add one later if needed.
- **Wire.** Backlink values become `EventId | NonEmptyArray<EventId>` in every schema.

### Task B1: Shared runtime helpers

**Files:**
- Create: `packages/graph-eventstore/src/BacklinkValues.ts`
- Test: `packages/graph-eventstore/src/test/BacklinkValues.test.ts`

**Step 1: Failing test.**
```ts
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import {
	BacklinkValueSchema,
	backlinkEntries,
	backlinkIds,
	canonicalBacklinks,
} from "../BacklinkValues.js"

describe("BacklinkValues", () => {
	it("flattens single and set values into parent ids", () => {
		expect(backlinkIds({ a: "bx", b: ["by", "bz"] })).toEqual(["bx", "by", "bz"])
	})
	it("pairs every member with its key", () => {
		expect(backlinkEntries({ a: "bx", b: ["by", "bz"] })).toEqual([
			["a", "bx"],
			["b", "by"],
			["b", "bz"],
		])
	})
	it("canonicalizes sets as sorted and de-duplicated, leaving singles alone", () => {
		expect(canonicalBacklinks({ b: ["bz", "by", "bz"], a: "bx" })).toEqual({ a: "bx", b: ["by", "bz"] })
	})
	it("decodes a single id or a non-empty id array, and rejects an empty array", () => {
		const decode = S.decodeUnknownSync(S.Record({ key: S.String, value: BacklinkValueSchema }))
		expect(decode({ a: "bx", b: ["by"] })).toEqual({ a: "bx", b: ["by"] })
		expect(() => decode({ b: [] })).toThrow()
	})
})
```

**Step 2:** Run → FAIL (module missing).

**Step 3: Implement.**
```ts
/**
 * Backlink values on the storage and wire side: a single parent id, or a
 * non-empty set of parent ids (a `many` backlink, stored sorted and unique).
 *
 * Every place that turns backlinks into parents goes through these helpers, so
 * a set is never mistaken for one id.
 */
import { Array as Arr, Order, Schema as S } from "effect"

import { EventIdSchema } from "./EventHash.js"

export type BacklinkValue = string | ReadonlyArray<string>

export const BacklinkValueSchema = S.Union(EventIdSchema, S.NonEmptyArray(EventIdSchema))

const members = (value: BacklinkValue): ReadonlyArray<string> => (typeof value === "string" ? [value] : value)

/** Every parent id, in key order then member order. */
export const backlinkIds = (backlinks: Readonly<Record<string, BacklinkValue>>): ReadonlyArray<string> =>
	Object.values(backlinks).flatMap(members)

/** Every `(key, parentId)` pair; a set contributes one pair per member. */
export const backlinkEntries = (
	backlinks: Readonly<Record<string, BacklinkValue>>
): ReadonlyArray<readonly [string, string]> =>
	Object.entries(backlinks).flatMap(([key, value]) => members(value).map((id) => [key, id] as const))

/** Sets sorted and de-duplicated; singles untouched. The form that is hashed and stored. */
export const canonicalBacklinks = (
	backlinks: Readonly<Record<string, BacklinkValue>>
): Record<string, BacklinkValue> =>
	Object.fromEntries(
		Object.entries(backlinks).map(([key, value]) => [
			key,
			typeof value === "string" ? value : Arr.sort(Arr.dedupe(value), Order.string),
		])
	)
```
Export the module from `src/index.ts` (`export * from "./BacklinkValues.js"`).

**Step 4:** Run → PASS.

**Step 5: Commit.**
```bash
git add packages/graph-eventstore/src/BacklinkValues.ts packages/graph-eventstore/src/test/BacklinkValues.test.ts
git commit -m "feat(graph-eventstore): backlink value helpers for single and set backlinks" -- packages/graph-eventstore/src/BacklinkValues.ts packages/graph-eventstore/src/test/BacklinkValues.test.ts packages/graph-eventstore/src/index.ts
```

### Task B2: Hash sets canonically, keep single-id hashes stable

**Files:**
- Modify: `packages/graph-eventstore/src/EventHash.ts` (`hashEvent` 143-170)
- Test: `packages/graph-eventstore/src/test/EventHash.test.ts`

**Step 1: Capture a golden id before changing anything.** In a scratch test (or the node REPL via `pnpm vitest`), compute
`hashEvent({ tag: "T", payload: { a: 1 }, occurredAt: DateTime.unsafeMake(0), backlinks: { x: "bx", y: "by" } })`
and paste the resulting string into the test below as `GOLDEN`.

**Step 2: Failing tests.**
```ts
describe("hashEvent with set backlinks", () => {
	const base = { tag: "T", payload: { a: 1 }, occurredAt: DateTime.unsafeMake(0) }
	it("leaves single-id hashes unchanged", () => {
		expect(hashEvent({ ...base, backlinks: { x: "bx", y: "by" } })).toBe(GOLDEN)
	})
	it("hashes a set independently of member order and duplicates", () => {
		const a = hashEvent({ ...base, backlinks: { cats: ["bz", "by"] } })
		const b = hashEvent({ ...base, backlinks: { cats: ["by", "bz", "by"] } })
		expect(a).toBe(b)
	})
	it("distinguishes a one-member set from a single id", () => {
		expect(hashEvent({ ...base, backlinks: { cats: ["by"] } })).not.toBe(
			hashEvent({ ...base, backlinks: { cats: "by" } })
		)
	})
})
```
**Step 3:** Run → the set tests FAIL to compile (backlinks typed `Record<string, string>`).

**Step 4: Implement.** Change the parameter to `readonly backlinks: Readonly<Record<string, BacklinkValue>>` and build `sortedBacklinks` from `canonicalBacklinks(event.backlinks)` (keys still sorted as today). Import from `./BacklinkValues.js`. `canonicalStringify` already serialises arrays in order, so canonicalizing first is enough.

**Step 5:** Run `EventHash.test.ts` → PASS, including the golden test.

**Step 6: Commit.**
```bash
git commit -m "feat(graph-eventstore): hash set backlinks as sorted unique arrays" -- packages/graph-eventstore/src/EventHash.ts packages/graph-eventstore/src/test/EventHash.test.ts
```

### Task B3: The `many` marker in the registry

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts` (marker 45-110; spec unions at 118, 150, 213, 301, 325, 401, 480, 491, 1104, 1114; `add()` 508-621; `tagsReaching` 1222-1251; `RegistryEventUnion` 1183-1197; `PathBuilder` 321-346; `GetFlattenedTransitive` 114-140; `GetNestedTransitive` 200-233)
- Modify: `packages/graph-eventstore/src/LineageEventFilter.ts` (spec unions 14, 41, 57; `GetLineageUnion` 10-30; `GetLineageTags` 53-71)
- Modify: `packages/graph-eventstore/src/BacklinkMigration.ts` (spec union 51; `BacklinkTargets` 56-61; `ClosureBacklinks` 97-109)
- Test: `packages/graph-eventstore/src/test/many-backlinks.test.ts` (new)

**Step 1: Failing test (registry level).**
```ts
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import { EventRegistry, isManyBacklink, isOptionalBacklink } from "../EventRegistry.js"

export const manyRegistry = new EventRegistry()
	.add("UserAccountCreated", { group: "G", payload: S.Struct({}), backlinks: {} })
	.add("CategoryCreated", {
		group: "G",
		payload: S.Struct({ name: S.String }),
		backlinks: { createdBy: "UserAccountCreated" },
	})
	.add("PostDefined", {
		group: "G",
		payload: S.Struct({}),
		backlinks: (_opt, many) => ({ categories: many("CategoryCreated"), definedBy: "UserAccountCreated" }),
	})
	.add("PostRevised", {
		group: "G",
		payload: S.Struct({}),
		backlinks: (_opt, many) => ({ post: "PostDefined", categories: many.optional("CategoryCreated") }),
	})
	.seal()

describe("many backlinks: registry", () => {
	it("stores a branded marker distinct from optional", () => {
		const spec = manyRegistry.events.PostDefined.backlinks.categories
		expect(isManyBacklink(spec)).toBe(true)
		expect(isOptionalBacklink(spec)).toBe(false)
	})
	it("reaches the member tag in tagsReaching", () => {
		expect(manyRegistry.tagsReaching("CategoryCreated")).toContain("PostDefined")
	})
})
```
(Adjust the `group`/registry construction to the exact `EventRegistry` constructor the other tests use, e.g. `registryEvolutionFixtures.ts`; and `tagsReaching`'s actual call form.)

**Step 2:** Run → FAIL.

**Step 3: Implement the marker.** Next to `OptionalBacklink`:
```ts
const ManyBacklinkBrand: unique symbol = Symbol.for("graph-eventstore/ManyBacklinkBrand")

/** A backlink holding a non-empty SET of ids, all of tag `T`. */
export type ManyBacklink<T extends string, Optional extends boolean = false> = {
	readonly [ManyBacklinkBrand]: true
	readonly tag: T
	readonly optional: Optional
}

function mkMany<T extends string>(tag: T): ManyBacklink<T, false> {
	return { [ManyBacklinkBrand]: true, tag, optional: false } as ManyBacklink<T, false>
}
mkMany.optional = <T extends string>(tag: T): ManyBacklink<T, true> =>
	({ [ManyBacklinkBrand]: true, tag, optional: true }) as ManyBacklink<T, true>

export function isManyBacklink(value: unknown): value is ManyBacklink<string, boolean> {
	return typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[ManyBacklinkBrand] === true
}

export type ManyFn<RegisteredEvents> = {
	<T extends keyof RegisteredEvents & string>(tag: T): ManyBacklink<T, false>
	readonly optional: <T extends keyof RegisteredEvents & string>(tag: T) => ManyBacklink<T, true>
}

/** Unwrap any marker to its target tag (or tag union). */
export type UnwrapBacklinkTarget<T> =
	T extends OptionalBacklink<infer Tag> ? Tag : T extends ManyBacklink<infer Tag, boolean> ? Tag : T

/** Keys whose value is a required `many` set. */
export type ManyBacklinkKeys<B extends Record<string, unknown>> = {
	[K in keyof B]: B[K] extends ManyBacklink<any, false> ? K : never
}[keyof B]
/** Keys whose value is an optional `many` set. */
export type OptionalManyBacklinkKeys<B extends Record<string, unknown>> = {
	[K in keyof B]: B[K] extends ManyBacklink<any, true> ? K : never
}[keyof B]
```
Change `RequiredBacklinkKeys` to exclude `ManyBacklink<any, boolean>` as well as `OptionalBacklink<any>`; `OptionalBacklinkKeys` stays as it is (single optionals only).

**Step 4: Widen every spec-value union** at the listed lines from `string | readonly string[] | OptionalBacklink<string>` to `string | readonly string[] | OptionalBacklink<string> | ManyBacklink<string, boolean>`. To avoid repeating it, add and use:
```ts
export type BacklinkSpec = string | readonly string[] | OptionalBacklink<string> | ManyBacklink<string, boolean>
```

**Step 5: `add()`.** Accept the marker in `Links` and pass `mkMany` as the callback's second argument:
```ts
				| ((opt: OptFn<RegisteredEvents>, many: ManyFn<RegisteredEvents>) => Links)
…
		const resolvedBacklinks: Record<string, any> =
			typeof options.backlinks === "function" ? options.backlinks(mkOptional, mkMany) : options.backlinks
```
In the schema-graph edge loop, unwrap both markers:
```ts
			const rawTarget =
				isOptionalBacklink(targetTags) || isManyBacklink(targetTags) ? targetTags.tag : targetTags
```
Add `isManyBacklink(target)` → `[target.tag]` to `tagsReaching`.

**Step 6: Type maps.**
- `GetLineageTags` / `GetLineageUnion`: map each value through `UnwrapBacklinkTarget<…>` before the existing `extends readonly string[]` test. This also fixes the existing gap where optional backlinks vanished from lineage types.
- `RegistryEventUnion` read type: for `ManyBacklinkKeys` → `NonEmptyReadonlyArray<EventIdBrand<T>>`; for `OptionalManyBacklinkKeys` → optional property of the same type.
- `PathBuilder`: map `ManyBacklink` keys to `never` (omit them), so commutes rules cannot traverse a set.
- `GetFlattenedTransitive` / `GetNestedTransitive`: exclude `many` keys (they would be arrays).
- `BacklinkMigration.ts`: `BacklinkTargets` unwraps `ManyBacklink`; `ClosureBacklinks` maps `many` keys to `NonEmptyReadonlyArray<EventIdBrand<T>>` (read-only; `addBacklink` stays single-valued).

**Step 7:** Run the registry test → PASS. `pnpm run typecheck` in graph-eventstore → no new errors.

**Step 8: Commit.**
```bash
git add packages/graph-eventstore/src/test/many-backlinks.test.ts
git commit -m "feat(graph-eventstore): many() backlink marker in the registry" -- packages/graph-eventstore/src/EventRegistry.ts packages/graph-eventstore/src/LineageEventFilter.ts packages/graph-eventstore/src/BacklinkMigration.ts packages/graph-eventstore/src/test/many-backlinks.test.ts
```

### Task B4: Write and read types for `many`

**Files:**
- Modify: `packages/graph-eventstore/src/DraftEventChain.ts` (`ChainBacklinks` 107-115, `ConstrainedBacklinks` 151-189)
- Modify: `packages/graph-eventstore/src/GraphNode.ts` (`GetGhostTransitive` 26-47, `immediateBacklinkIds` in `BasicLiveEventNode` 157-166 and `LiveEventNodeSingle` 213-222, `encodedBacklinks` 204)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClient.ts` (`DraftRegistryEventUnionWithNow` 69-84, `AnyEmittableEvent.backlinks` 359)
- Test: `packages/graph-eventstore/src/test/many-backlinks.test.types.ts` (new; checked by `pnpm run typecheck`)

**Step 1: Write the type test.**
```ts
import type { NonEmptyReadonlyArray } from "effect/Array"
import type { Effect, Option } from "effect"

import type { EventIdBrand } from "../GraphNode.js"
import type { LiveEventNode } from "../GraphNode.js"
import type { manyRegistry } from "./many-backlinks.test.js"

type Post = LiveEventNode<typeof manyRegistry, "PostDefined">
type Revised = LiveEventNode<typeof manyRegistry, "PostRevised">

declare const post: Post
declare const revised: Revised

const ids: NonEmptyReadonlyArray<EventIdBrand<"CategoryCreated">> = post.immediateBacklinkIds.categories
const maybe: Option.Option<NonEmptyReadonlyArray<EventIdBrand<"CategoryCreated">>> =
	revised.immediateBacklinkIds.categories
const ghosts: Effect.Effect<ReadonlyArray<unknown>, unknown, unknown> = post.backlinks.categories
// @ts-expect-error -- a set is not a single id
const single: EventIdBrand<"CategoryCreated"> = post.immediateBacklinkIds.categories
void [ids, maybe, ghosts, single]
```
Also add a `DraftEventChain` case: building a `PostDefined` with `categories: [catId]` type-checks; `categories: []` does not (`@ts-expect-error`); `categories: [ctx.input("c", "CategoryCreated")]` does not.

**Step 2:** `pnpm run typecheck` → errors in the type test.

**Step 3: Implement.**
- `ConstrainedBacklinks`: add two mapped blocks.
```ts
} & {
	// Many backlinks — a non-empty set of ids or in-chain refs (no input slots)
	readonly [K in ManyBacklinkKeys<EReg["events"][Tag]["backlinks"]> & string]: readonly [
		ManyMember<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string, Defined>,
		...ManyMember<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string, Defined>[],
	]
} & {
	readonly [K in OptionalManyBacklinkKeys<EReg["events"][Tag]["backlinks"]> & string]?: readonly [
		ManyMember<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string, Defined>,
		...ManyMember<UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string, Defined>[],
	]
}
```
with `type ManyMember<T extends string, Defined extends DefinedNodes> = EventIdBrand<T> | ValidNodeRefForBacklink<T, Defined>`. Mirror the same keys (without `Defined`) in `ChainBacklinks` and `DraftRegistryEventUnionWithNow`.
- `GraphNode.ts` `immediateBacklinkIds`: add `ManyBacklinkKeys` → `NonEmptyReadonlyArray<EventIdBrand<T>>` and `OptionalManyBacklinkKeys` → `Option.Option<NonEmptyReadonlyArray<EventIdBrand<T>>>`.
- `GetGhostTransitive`: `ManyBacklinkKeys` → `Effect.Effect<NonEmptyReadonlyArray<GhostNode<Reg, T>>, PersistedStorageError | EventNotFoundError, EventStoreReader>`; optional many → `Effect.Effect<ReadonlyArray<GhostNode<Reg, T>>, …>` (empty when absent).
- `encodedBacklinks` and `AnyEmittableEvent.backlinks`: `Readonly<Record<string, BacklinkValue>>`.

**Step 4:** `pnpm run typecheck` → clean.

**Step 5: Commit.**
```bash
git add packages/graph-eventstore/src/test/many-backlinks.test.types.ts
git commit -m "feat(graph-eventstore): write and read types for many backlinks" -- packages/graph-eventstore/src/DraftEventChain.ts packages/graph-eventstore/src/GraphNode.ts packages/graph-eventstore/src/GraphEventStoreClient.ts packages/graph-eventstore/src/test/many-backlinks.test.types.ts
```

### Task B5: Wire and row schemas

**Files:**
- Modify: `packages/graph-eventstore/src/EventChain.ts` (`PersistedEventSchema` 52-62; helpers `getExternalBacklinks` 140-157, `validateInternal` 171-195, `getRoots` 221-228, `getLeaves` 233-243)
- Modify: `packages/graph-eventstore/src/SyncProtocol.ts` (`FetchEventResponseSchema` 280-287)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (`EntrySql` 79)
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` (`EntrySql` 63)
- Modify: `packages/graph-eventstore/src/EventHash.ts` (`toWireBacklinks` 221-229)
- Modify: `packages/graph-eventstore/src/SyncServer.ts` (`buildDependencyGraph` loop 170, `validateExternalBacklinks` 258-290)

**Step 1: Implement.**
- Each `backlinks: S.Record({ key: S.String, value: EventIdSchema })` → `backlinks: S.Record({ key: S.String, value: BacklinkValueSchema })`.
- `toWireBacklinks(backlinks: Readonly<Record<string, BacklinkValue>>): Record<string, EventId | ReadonlyArray<EventId>>` (still a cast; the values are already ids).
- Every `for (const [key, targetId] of Object.entries(event.backlinks))` in `EventChain.ts` and `SyncServer.ts` iterates `backlinkEntries(event.backlinks)` instead. `ExternalBacklink` keeps one record per member.

**Step 2: Verify.** `pnpm run typecheck` → clean. `pnpm vitest run src/test/SyncRpc.test.ts src/test/DistributedSync.test.ts` → PASS (single-id behaviour unchanged).

**Step 3: Commit.**
```bash
git commit -m "feat(graph-eventstore): wire schemas carry set backlinks" -- packages/graph-eventstore/src/EventChain.ts packages/graph-eventstore/src/SyncProtocol.ts packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts packages/graph-eventstore/src/EventHash.ts packages/graph-eventstore/src/SyncServer.ts
```

### Task B6: Cross-store behaviour tests (written first, failing)

**Files:**
- Modify: `packages/graph-eventstore/src/test/many-backlinks.test.ts`

**Step 1: Add the store matrix and behaviour tests.** Reuse `manyRegistry` from Task B3 and the `stores` pattern from `registry-evolution.test.ts:44-62` (memory, KV, SQLite):
```ts
const seed = Effect.gen(function* () {
	const store = yield* EventStore
	const chain = DraftEventChain.create(manyRegistry)
		.addWithRef("user", { tag: "UserAccountCreated", payload: {}, backlinks: {} })
		.addWithRef("catA", (ctx) => ({ tag: "CategoryCreated", payload: { name: "A" }, backlinks: { createdBy: ctx.refs.user } }))
		.addWithRef("catB", (ctx) => ({ tag: "CategoryCreated", payload: { name: "B" }, backlinks: { createdBy: ctx.refs.user } }))
		.addWithRef("post", (ctx) => ({
			tag: "PostDefined",
			payload: {},
			backlinks: { categories: [ctx.refs.catB, ctx.refs.catA, ctx.refs.catB], definedBy: ctx.refs.user },
		}))
	return (yield* store.append(chain)).namedIds
})

describe("many backlinks: stores", () => {
	stores.forEach(([name, layer]) => {
		it.effect(`${name}: stores the set sorted and unique, and exposes it`, () =>
			Effect.gen(function* () {
				const ids = yield* seed
				const store = yield* EventStore
				const post = yield* store.getByIdAndTag(String(ids.post), "PostDefined")
				const expected = [String(ids.catA), String(ids.catB)].sort()
				expect(post.immediateBacklinkIds.categories.map(String)).toEqual(expected)
				expect(post.encodedBacklinks.categories).toEqual(expected)
				const ghosts = yield* post.backlinks.categories
				expect(ghosts.map((g) => String(g.id)).sort()).toEqual(expected)
			}).pipe(Effect.provide(layer(manyRegistry)))
		)

		it.effect(`${name}: every member and its ancestors enter flat_ids`, () =>
			Effect.gen(function* () {
				const ids = yield* seed
				const store = yield* EventStore
				const post = yield* store.getById(String(ids.post))
				expect(post.ancestorClosure).toEqual(
					expect.arrayContaining([String(ids.catA), String(ids.catB), String(ids.user)])
				)
				const viaCatA = yield* store
					.queryStream([makeLineageEventFilter(manyRegistry, "PostDefined", { tracesTo: { CategoryCreated: [ids.catA] } })])
					.pipe(Stream.runCollect)
				expect(Chunk.size(viaCatA)).toBe(1)
			}).pipe(Effect.provide(layer(manyRegistry)))
		)

		it.effect(`${name}: re-hashes the stored record to its id`, () =>
			Effect.gen(function* () {
				const ids = yield* seed
				const store = yield* EventStore
				const post = yield* store.getById(String(ids.post))
				expect(
					hashEvent({ tag: post.tag, payload: post.encodedPayload, occurredAt: post.occurredAt, backlinks: post.encodedBacklinks })
				).toBe(post.id)
			}).pipe(Effect.provide(layer(manyRegistry)))
		)

		it.effect(`${name}: refuses a replicated event with a missing member`, () =>
			Effect.gen(function* () {
				const ids = yield* seed
				const store = yield* EventStore
				const error = yield* store
					.insertReplicatedEvent({
						id: "bforged" as never,
						tag: "PostDefined",
						payload: {},
						occurredAt: DateTime.unsafeMake(0),
						persistedAt: DateTime.unsafeMake(0),
						backlinks: { categories: [String(ids.catA), "bnotlocal"], definedBy: String(ids.user) } as never,
					})
					.pipe(Effect.flip)
				expect(error._tag).toBe("MissingCausalParent")
			}).pipe(Effect.provide(layer(manyRegistry)))
		)
	})
})
```
Add a replication test in the same file using the harness from `ReplicationStream.test.ts` (`SyncServerLive` + `RemoteSourceFromSyncServer` over two stores): run `events("picked", …)({ ids: [post] })` against an empty local store and assert both categories arrive.

**Step 2:** Run → FAIL (stores treat the array as one id).

**Step 3: Commit the failing tests? No.** Keep them uncommitted and make them pass in B7-B10, committing per store.

### Task B7: Memory store

**Files:** `packages/graph-eventstore/src/GraphEventStoreClientMemory.ts`

Change each site (line numbers from the mapping; re-grep `Object.values(` and `Object.entries(` on backlinks to be sure nothing is missed: 559, 571, 661, 811, 948, 1030, 1061, 1081):

1. **Append, resolve (946-1005).** For a value that is an array, resolve each element the same way a single value is resolved (NodeRef via `nameToId`, otherwise an id), fail with `ChainExecutionError` on an empty array, and store the resolved array. Then pass `canonicalBacklinks(resolvedBacklinks)` into `hashEvent` and persist that canonical form.
```ts
const resolveOne = (value: unknown, key: string) => /* existing NodeRef / slot / null / id branches, returning Effect<string> */
const resolved = Array.isArray(value)
	? value.length === 0
		? yield* Effect.fail(new ChainExecutionError({ refName: node.name ?? node.tag, message: `Backlink "${key}" is an empty set.` }))
		: yield* Effect.forEach(value, (member) => resolveOne(member, key))
	: yield* resolveOne(value, key)
resolvedBacklinks[key] = resolved
```
2. **External parents (1027-1056) and flat_ids (1058-1077):** iterate `backlinkIds(node.resolvedBacklinks)` instead of `Object.values(...)`.
3. **`backlink_paths` (1079-1110):** iterate `Object.entries` but `continue` past array values (sets are not commutes-traversable).
4. **Graph edges (1207-1218):** iterate `backlinkEntries(...)`.
5. **`insertReplicatedEvent` (656-720):** parent list from `backlinkIds(event.backlinks)`.
6. **`replicateFromRemote` (800-814):** re-hash with the stored backlinks (unchanged code path; `hashEvent` now accepts sets); recurse over `backlinkIds(fetchedEvent.backlinks)`.
7. **Unsynced roots (557-575):** `backlinkIds(...)`.
8. **`toLiveEventNode` (123-186):** before the existing optional/union branches, handle `isManyBacklink(target)`:
```ts
		if (isManyBacklink(target)) {
			const raw = immediateBacklinks[key] as ReadonlyArray<string> | undefined
			typedBacklinkIds[key] = target.optional ? Option.fromNullable(raw) : raw
			ghostBacklinks[key] = Effect.succeed((raw ?? []).map((id) => makeGhost(registry, target.tag as any, id as any)))
			continue
		}
```
   (Adapt to the loop style the function uses; there are two loops, one for ids and one for ghosts. Put the branch first in both.)

**Run:** `pnpm vitest run src/test/many-backlinks.test.ts -t memory` → memory cases PASS; `pnpm vitest run src/test/MemoryGraphEventStore.test.ts src/test/commutativity.test.ts` → PASS.

**Commit:**
```bash
git commit -m "feat(graph-eventstore): memory store supports many backlinks" -- packages/graph-eventstore/src/GraphEventStoreClientMemory.ts
```

### Task B8: KV store

**Files:** `packages/graph-eventstore/src/GraphEventStoreClientKV.ts` (sites 1178, 1190, 1284, 1402, 1484, 1548, 1568, 1584; `toLiveEventNode` 185-246; `insertReplicatedEvent` 1279-1330; `StoredEvent`/`StoredMeta` 92-115 `backlinks: Record<string, BacklinkValue>`).

Apply the same seven changes as B7: resolve arrays per element, then `canonicalBacklinks`; `backlinkIds` for external-parent lookup (which already fails with `MissingCausalParent`), flat_ids, replication and unsynced roots; skip arrays in `backlinkPaths`; `isManyBacklink` branch first in `toLiveEventNode`.

**Run:** `-t KV` cases → PASS; `pnpm vitest run src/test/KVGraphEventStore.test.ts` → PASS.

**Commit:** `git commit -m "feat(graph-eventstore): KV store supports many backlinks" -- packages/graph-eventstore/src/GraphEventStoreClientKV.ts`

### Task B9: SQLite store

**Files:** `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts` (sites 776, 951, 963, 1060, 1106, 1255, 1352, 1381, 1384, 1403; `toLiveEventNode` 2015-2088).

Same changes. SQLite has no `backlink_paths` and no commutes check. Also fix the missing-parent detail builder (1377-1398): find the referencing node and key with `backlinkEntries(...)` rather than `Object.values(...).includes` / `Object.entries(...).find(([, v]) => v === parentId)`.

**Run:** `-t SQLite` cases → PASS; `pnpm vitest run src/test/SqliteGraphEventStore.test.ts` → PASS.

**Commit:** `git commit -m "feat(graph-eventstore): sqlite store supports many backlinks" -- packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts`

### Task B10: Postgres store

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (sites 1170, 1336, 1347, 1750, 1865, 1895, 1917; resolve 1745-1808; flat_ids/backlink_paths 1857-1947; `insertReplicatedEvent` 1152-1239; `toLiveEventNode` 2525-2597; post-commit `lacksMigratedKey` call 2100-2110)
- Create: `packages/graph-eventstore/src/test/PostgresManyBacklinks.test.ts` (mirror `PostgresRegistryEvolution.test.ts` setup; reuse the four behaviour tests from B6 against the Postgres layer)

Same changes as B7. Notes specific to Postgres:
- No schema change: `backlinks` and `flat_ids` are already JSONB; arrays fit. The `_effective_backlinks` view (`COALESCE(m.migrated,'{}') || e.backlinks`) merges objects and is unaffected. The migration side table stays single-valued (no `many` in `addBacklink`).
- The external-parent append path falls back to `?? []` for a missing parent (an existing silent gap). Leave that behaviour unchanged here (out of scope), but make sure every member of a set is included in `externalParentIds`.
- `lacksMigratedKey(…, backlinks as Record<string,string>)`: widen the cast to `Record<string, BacklinkValue>` and widen `lacksMigratedKey`'s parameter in `BacklinkMigration.ts` (it only checks key presence).

**Run:** `pnpm vitest run src/test/PostgresManyBacklinks.test.ts src/test/PostgresGraphEventStore.test.ts src/test/PostgresRegistryEvolution.test.ts` → PASS.

**Commit:**
```bash
git add packages/graph-eventstore/src/test/PostgresManyBacklinks.test.ts
git commit -m "feat(graph-eventstore): postgres store supports many backlinks" -- packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts packages/graph-eventstore/src/BacklinkMigration.ts packages/graph-eventstore/src/test/PostgresManyBacklinks.test.ts
```

### Task B11: Ghost runtime and chain builder runtime

**Files:**
- Modify: `packages/graph-eventstore/src/GraphNode.ts` (`makeGhost` 277-440; duck-typed optional checks at ~356 and ~377)
- Modify: `packages/graph-eventstore/src/DraftEventChain.ts` (slot extraction 336, 398; concat rename map 706-720)

**Step 1: Ghost runtime.** Replace the duck-typed `"tag" in val` checks with `isOptionalBacklink(val)` and add a `many` branch before the required-backlink path:
```ts
			const isMany = tagMembers.some((member) => isManyBacklink((registry.events as any)[member]?.backlinks?.[key]))
			if (isMany) {
				return fetch.pipe(
					Effect.map((node) => {
						const raw = (node.immediateBacklinkIds as any)[key]
						const ids: ReadonlyArray<string> = Option.isOption(raw) ? Option.getOrElse(raw, () => []) : (raw ?? [])
						return ids.map((id) => makeGhost(registry, targetTag as any, id as any))
					})
				)
			}
```
In `resolveBacklinkTarget`, unwrap `isManyBacklink(val)` → `val.tag` alongside optionals.

**Step 2: Chain runtime.** Slot extraction loops only look at top-level values; arrays never contain slots (type-enforced), so they need no change beyond ignoring arrays. In `concat`'s NodeRef rename, map arrays element-wise:
```ts
const renameValue = (value: unknown) => (isNodeRef(value) ? renameRef(value) : value)
backlinks[key] = Array.isArray(value) ? value.map(renameValue) : renameValue(value)
```
(Use the function's existing rename helper names.)

**Step 3: Add a test** to `many-backlinks.test.ts`: chained ghost hop `post.backlinks.categories` then `.fetch` each → returns `CategoryCreated` nodes, plus a `DraftEventChain.concat` case where a `many` value references a node defined in the first chain. Run → PASS across all stores.

**Step 4: Commit:**
```bash
git commit -m "feat(graph-eventstore): ghost and chain runtime for many backlinks" -- packages/graph-eventstore/src/GraphNode.ts packages/graph-eventstore/src/DraftEventChain.ts packages/graph-eventstore/src/test/many-backlinks.test.ts
```

### Task B12: Downstream tooling

**Files:**
- Modify: `packages/pg-trickle-projector/src/AutoCast.ts` (401-407)
- Modify: `apps/domain-docs/src/…/transformer.ts` (18, 192-193, 236-265), `DetailPanel.tsx` (78-100), `App.tsx` (149-151) (find exact paths with `grep -rn "backlinks" apps/domain-docs/src`)

**Step 1: pg_trickle silvers.** A `many` key's column holds the JSON array as text (jsonb is forbidden in silvers). Make it explicit, keyed by the registry spec rather than guessing from data:
```ts
	const backlinkCols: ReadonlyArray<ColumnSpec> = Object.entries(input.backlinks).map(([key, spec]) => ({
		name: snakeCase(key),
		// A many backlink is a JSON array of ids, carried as text like other JSON.
		sql: isManyBacklink(spec) ? `backlinks->'${key}'` : `backlinks->>'${key}'`,
		sqlType: "text",
	}))
```
`backlinks->'key'` is jsonb; wrap as `(backlinks->'${key}')::text` so the column stays text. Import `isManyBacklink` from `graph-eventstore`. Run `cd packages/pg-trickle-projector && pnpm vitest run && pnpm run typecheck`.

**Step 2: domain-docs.** Wherever a backlink spec is turned into targets, unwrap markers instead of casting:
```ts
const targetsOf = (spec: unknown): ReadonlyArray<string> =>
	Array.isArray(spec) ? spec : isOptionalBacklink(spec) || isManyBacklink(spec) ? [spec.tag] : [spec as string]
```
Label `many` edges "many" (style like the "(union)" edge). This also fixes the existing mis-rendering of optional backlinks. Build: `cd apps/domain-docs && pnpm run build`.

**Step 3: Commit:**
```bash
git commit -m "feat: many backlinks in pg_trickle silvers and domain docs" -- packages/pg-trickle-projector/src/AutoCast.ts apps/domain-docs/src
```

### Task B13: Consumer typecheck sweep

**Step 1:** Rebuild and typecheck in order, comparing with the Phase 0 baseline:
```bash
(cd packages/graph-eventstore && pnpm run build && pnpm run typecheck && pnpm vitest run)
(cd packages/events && pnpm run build && pnpm run typecheck)
(cd packages/commands && pnpm run typecheck && pnpm vitest run)
(cd apps/observer && pnpm run typecheck)
(cd apps/projectors-runner && pnpm run typecheck)
(cd packages/seed-eventstore && pnpm run typecheck)
```
**Watch for TS2589 in `apps/observer`.** If it appears, the cause is the added branches in `GetLineageTags`/`GetLineageUnion`. Mitigation: compute `UnwrapBacklinkTarget` once into a helper type per key rather than nesting conditionals; do not add registry revisions.

**Step 2:** Commit any consumer fixes with a path-limited commit.

---

## Phase C — Traffic-count categories as backlinks

Design decisions (fixed for this phase):
- **Posts:** `categories: many("TrafficCountCategoryCreated")`; the payload becomes `S.Struct({})`.
- **Schemes:** each slot still needs its own category set (the projector's `scheme_slot_categories`, `CountingResults`' `window_seg.category_ids` and the observer's `ResolvedSlot.categoryIds` all read it). So slots **keep** `categoryIds` in the payload as references into the event's backlinked set, and the event gains `categories: many(...)` = the union of all slots' categories. The command handler derives the backlink from the slots, so the two never disagree on the write path. The backlink is what gives existence checks, closure, replication and lineage queries.
- `TrafficCountSchemeRevised`: `categories: many.optional(...)`, present exactly when `slots` is present.
- **Command inputs and projected columns keep their shapes** (`categoryIds` inputs; `posts.category_ids`, `trafficCountWindow.categoryIds`), so GraphQL, the dashboard and observer queries do not change.
- Events are not in production, so ids changing is a remodel, not a migration.

### Task C1: Event definitions

**Files:** `packages/events/src/events.ts` (`TrafficCountSchemeSlot` 586-608, `TrafficCountSchemeCreated` 3052-3065, `TrafficCountSchemeRevised` 3066-3079, `TrafficCountPostDefined` 3141-3182)

**Step 1: Implement.**
```ts
	.add("TrafficCountSchemeCreated", {
		group: "TrafficCounts",
		description:
			"A reusable partial-day counting scheme: time-slots × categories × sampling cycles. Movement-agnostic; assigned to locations. `categories` is every category any slot observes; each slot's `categoryIds` picks from that set.",
		payload: S.Struct({
			name: S.NonEmptyTrimmedString,
			slots: S.NonEmptyArray(TrafficCountSchemeSlot),
			lateStartToleranceMinutes: S.optional(S.Number.pipe(S.nonNegative())),
		}),
		backlinks: (_opt, many) => ({
			projectCreation: "TrafficCountProjectCreated",
			categories: many("TrafficCountCategoryCreated"),
			actorAccountCreation: "UserAccountCreated",
		}),
	})
	.add("TrafficCountSchemeRevised", {
		…same payload…,
		backlinks: (_opt, many) => ({
			schemeCreation: "TrafficCountSchemeCreated",
			categories: many.optional("TrafficCountCategoryCreated"),
			actorAccountCreation: "UserAccountCreated",
		}),
	})
	.add("TrafficCountPostDefined", {
		group: "TrafficCounts",
		description:
			"A counting post: ONE flow requirement × a category-set a field researcher watches from one gaze point. … Both the flow and the categories are backlinks.",
		payload: S.Struct({}),
		backlinks: (_opt, many) => ({
			schemeLocationAssignment: "TrafficCountSchemeAssignedToLocation",
			flowRequirement: [
				"TrafficCountOvertureSegmentUnidirectionalFlowRequired",
				"TrafficCountOvertureSegmentBidirectionalFlowRequired",
				"TrafficCountManualSegmentFlowRequired",
			],
			categories: many("TrafficCountCategoryCreated"),
			actorAccountCreation: "UserAccountCreated",
		}),
		commutes: /* unchanged */,
	})
```
Update the `TrafficCountSchemeSlot` doc comment ("references into the scheme's `categories` backlink") and the post block comment at 3141 (remove "N-ary references ride in the payload").

**Step 2:** `cd packages/events && pnpm run build && pnpm run typecheck`, then `cd apps/observer && pnpm run typecheck` (TS2589 check; expect new errors only at the call sites fixed in C3-C5).

**Step 3: Commit:** `git commit -m "feat(events): traffic-count categories as many backlinks" -- packages/events/src/events.ts`

### Task C2: Commands

**Files:**
- Modify: `packages/commands/src/commands.ts` (`toSchemeSlotPayload` 2318-2339; `CreateTrafficCountScheme` 2341-2383; `ReviseTrafficCountScheme` 2385-2436; `ScheduleTrafficCountSurveyWithPosts` handler 2697-2715; comments 2279, 2322, 2595-2599)
- Test: `packages/commands/src/test/commands.test.ts`

**Step 1: Failing tests** (follow the existing command-test helpers in `src/test/helpers.ts`):
- `CreateTrafficCountScheme` with two slots `[A, B]` and `[B, C]` emits `TrafficCountSchemeCreated` whose `immediateBacklinkIds.categories` is the sorted set `{A, B, C}` and whose slots keep their own `categoryIds`.
- `ReviseTrafficCountScheme` with `slots` sets `categories`; without `slots` the key is absent (`Option.none()`).
- `ScheduleTrafficCountSurveyWithPosts` emits a `TrafficCountPostDefined` per post with `categories` = that post's input `categoryIds` and an empty payload.

**Step 2:** Run `cd packages/commands && pnpm vitest run src/test/commands.test.ts` → FAIL.

**Step 3: Implement.** Add a helper and use it in both scheme handlers:
```ts
/** Every category any slot observes: the scheme's `categories` backlink. */
const slotCategories = (
	slots: Arr.NonEmptyReadonlyArray<typeof SchemeSlotInput.Type>
): Arr.NonEmptyReadonlyArray<EventIdBrand<"TrafficCountCategoryCreated">> =>
	Arr.dedupe(Arr.flatMapNullable(slots, (slot) => slot.categoryIds)) as unknown as Arr.NonEmptyReadonlyArray<
		EventIdBrand<"TrafficCountCategoryCreated">
	>
```
(Use `Arr.flatMap` over `slot.categoryIds`; every slot's array is non-empty, so the union is non-empty. Keep the cast narrow and documented as above.)
- Create: `backlinks: { projectCreation, categories: slotCategories(payload.slots), actorAccountCreation }`.
- Revise: `...(payload.slots !== undefined ? { categories: slotCategories(payload.slots) } : {})`.
- Schedule posts: `payload: {}` and `categories: post.categoryIds` in backlinks.
Update the comments that say categories "ride in the payload".

**Step 4:** Run → PASS. `pnpm run typecheck` → clean.

**Step 5: Commit:** `git commit -m "feat(commands): emit traffic-count category backlinks" -- packages/commands/src/commands.ts packages/commands/src/test/commands.test.ts`

### Task C3: Projections

**Files:**
- Modify: `apps/projectors-runner/src/TrafficCountPlanningProjector.ts` (`TrafficCountPostDefined` handler 742-760)
- Modify: `packages/pg-trickle-projector/src/projections/CountingSurveys.ts` (unregistered; ~113)

**Step 1: Imperative projector.** Keep the column shape; read the backlink:
```ts
			${JSON.stringify(event.immediateBacklinkIds.categories)}::jsonb,
```
Scheme handlers keep reading `slot.categoryIds` from the payload (unchanged).

**Step 2: pg_trickle.** `CountingResults.ts` reads slot categories from the scheme payload: unchanged. In the unregistered `CountingSurveys.ts`, replace `p.category_ids` with `p.categories::jsonb AS category_ids` (the post silver now has a text `categories` column and no `category_ids`). Run `cd packages/pg-trickle-projector && pnpm vitest run && pnpm run typecheck` and the projector's `check` command (never `deploy`).

**Step 3:** `cd apps/projectors-runner && pnpm run typecheck` → clean.

**Step 4: Commit:** `git commit -m "feat(projections): read post categories from the backlink" -- apps/projectors-runner/src/TrafficCountPlanningProjector.ts packages/pg-trickle-projector/src/projections/CountingSurveys.ts`

### Task C4: Observer and seed producers

**Files:**
- Modify: `apps/observer/features/my-assignments/section-counts.ts` (207-237)
- Modify: `apps/observer/features/traffic-count/training.ts` (comment 13-15; 230-280)
- Modify: `packages/seed-eventstore/src/scenarios/field-ops-traffic.ts` (284-291, 299-311, 336-347)
- Modify: `apps/observer/features/traffic-count/__tests__/grid.test.ts` (comment at 49 only)

**Step 1: `section-counts.ts`.** `Arr.dedupe(post.payload.categoryIds)` → `post.immediateBacklinkIds.categories` (already unique). Slot reads at 245-250 stay on `scheme.payload.slots`.

**Step 2: `training.ts`.** Add `categories` to the scheme backlinks (union of its slot's categories) and move the post's categories from the payload into `backlinks.categories`. Because categories are now backlinks, the two chains can become one: define the categories with `addWithRef` and reference them via `ctx.refs` in both the scheme and the post. Update the module comment accordingly. Remove the `as never` casts that existed only for payload references.

**Step 3: Seed scenario.** Same change in `field-ops-traffic.ts`: scheme gets `categories: categories`, post moves `categoryIds` to `backlinks.categories`.

**Step 4:** Typecheck `apps/observer` and `packages/seed-eventstore` → at or below baseline. Rebuild `packages/scenarios` if it re-exports the seed types (`pnpm --filter <scenarios pkg> run build`).

**Step 5: Commit:**
```bash
git commit -m "refactor: traffic-count producers and readers use category backlinks" -- apps/observer/features/my-assignments/section-counts.ts apps/observer/features/traffic-count/training.ts apps/observer/features/traffic-count/__tests__/grid.test.ts packages/seed-eventstore/src/scenarios/field-ops-traffic.ts
```

### Task C5: Delete the hand-written replication

**Files:**
- Delete: `apps/observer/features/traffic-count/replication.ts`
- Modify: `apps/observer/features/find-assignments/self-assign.ts` (claim-post, ~297-300; import line 16)

**Step 1: Claim-post.** Replace:
```ts
			const visited = new Set<string>()
			yield* replicateWithAncestry(params.surveyId, visited)
			yield* replicateWithAncestry(params.postId, visited)
```
with:
```ts
			// The survey, the post and everything they descend from — categories
			// included, now that they are backlinks rather than payload ids.
			yield* ensureReplicated(pickedEvents({ ids: [params.surveyId, params.postId] }))
			yield* store.getById(params.postId)
```
(`store` = `yield* EventStore` at the top of this generator if not already present.) Remove the `replicateWithAncestry` import.

**Step 2: Delete the module** with plain `rm` (not `git rm`, which stages outside the commit command); the path-limited commit in Step 4 records the deletion. Grep `traffic-count/replication`, `replicateWithAncestry`, `payloadReferences` across `apps/observer` → no matches.

**Step 3:** `cd apps/observer && pnpm run typecheck` → at or below baseline.

**Step 4: Commit:**
```bash
rm apps/observer/features/traffic-count/replication.ts
git commit -m "refactor(observer): claim-post replicates via pickedEvents; delete manual ancestry walk" -- apps/observer/features/find-assignments/self-assign.ts apps/observer/features/traffic-count/replication.ts
```

### Task C6: Docs

**Files:**
- `docs/plans/2026-08-18-traffic-count-execution-layer-design.md` (§2, lines 44-56)
- `docs/plans/2026-08-18-traffic-count-locations-and-schemes-design.md` (§3 124-127; §3.2 line 161)
- `packages/graph-eventstore/README.md` (add a short "Multi-valued backlinks" section: declaration, semantics, set hashing, no commutes, no input slots)

Add a dated note ("2026-10-11: implemented") recording what landed: posts' categories are a `many` backlink; schemes carry the union as a backlink and keep per-slot `categoryIds` as references into it; movements were never implemented. Note that the project-membership check the design called for is still not enforced (see Open Question 3).

**Commit:** `git commit -m "docs: record many backlinks and the traffic-count remodel" -- docs/plans/2026-08-18-traffic-count-execution-layer-design.md docs/plans/2026-08-18-traffic-count-locations-and-schemes-design.md packages/graph-eventstore/README.md`

### Task C7: Final verification

**Step 1:** Run the full matrix from Task B13 plus `cd packages/graph-eventstore && pnpm vitest run` (Postgres suites included). Compare every count with the Phase 0 baseline.

**Step 2:** Grep for leftovers:
```bash
grep -rn "payload.categoryIds\|replicateWithAncestry\|payloadReferences\|replicateMyWorkFn" apps packages --include=*.ts --include=*.tsx | grep -v node_modules
```
Expected: only slot reads (`slot.categoryIds`, `slots[].categoryIds`) remain.

**Step 3:** Hand over to the user for an end-to-end check (they verify; do not run the app yourself): dashboard creates a scheme and schedules posts; the observer's My Posts shows categories after a refresh; claiming a counting post works offline after one online refresh.

---

## Open questions (decide before or during execution)

1. **Optional `many` vs splitting the revision event.** This plan adds `many.optional` so `TrafficCountSchemeRevised` can carry categories only when it carries slots. The alternative, closer to the "acts" rule, is two events (`…SchemeSlotsRevised` with required `many`, and a name/tolerance revision without it). That removes `OptionalManyBacklinkKeys` from Phase B but touches the projector and `CountingResults`' `ws_eff` SQL.
2. **Unused mutation strategies.** `moduleMutation`'s `remote-only` and `remote-with-local-fallback` strategies have no users. Task A6 moves them onto `pickedEvents`; deleting them is simpler if they are not planned. If `EventStoreRuntimeServices` lacks `Replicator`/`StreamStateStore`, deleting them is also the easiest fix.
3. **Category validity on write.** Nothing checks that a post's or scheme's categories belong to the project, are not retired, or (for posts) are a subset of the scheme's slot categories. The design doc assigned this to the write path. With categories as backlinks, project membership is cheap (`categoryNode.ancestorClosure` contains the project id). Follow-up, not in this plan.
4. **`SyncTestScreen`** keeps calling `replicateFromRemoteFn` directly; it is a diagnostics screen for the primitive itself and is deliberately left alone.
5. **Existing store inconsistencies found while mapping** (not fixed here): on append, Postgres and Memory silently store an empty closure when an external parent is missing, while KV fails with `MissingCausalParent` and SQLite with `ChainExecutionError`; SQLite has no commutativity check; replicated inserts store empty `backlink_paths`. Worth a separate hardening pass.
