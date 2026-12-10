> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-27-event-store-subscribe-and-cursors.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Store Subscriptions, Cursor Tokens and Display Aliases: Implementation Plan

**Status:** done — CursorToken, Cursor.ts implemented in graph-eventstore

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:**
- Every event store gets one `subscribe(filters, { from, until })`. It delivers new events (never rewrites) with an opaque resume token.
- Postgres appends commit in sequence order.
- Filters can carry an `occurredAt` window.
- `EventStoreChanges` is retired.
- The observer's location trace runs on `subscribe`.
- Event ids get short, stable, user-facing display aliases.

**Architecture:**
- **`subscribe`.** It returns a scoped stream of `Delivered<Node>`, meaning `{ event, cursor }`. `cursor` is a branded `CursorToken` that only the issuing store can read: a sequence number on Postgres, SQLite and memory, and a per-writer vector on KV. All four stores implement it.
- **Postgres ordering.** Appends take a transaction advisory lock, so commits land in sequence order. That fixes invariant write skew and keeps integer projector checkpoints sound.
- **Relational projectors** keep integer checkpoints through a Postgres-only `sequenceCursor`, so the read-your-writes protocol is unchanged.
- **KV.** The store stamps each event with `(writer, n)` from a per-role counter, and publishes new index entries from its listener. That replaces `EventStoreChanges`.
- **Display aliases** are 16-letter reverse-hex prefixes of the id. The hub assigns them, and the first holder of an alias keeps it.

**Tech stack:** Effect (`Stream`, `PubSub`, `TPubSub`, `Schema`, `Scope`), `@effect/sql-pg`, `@effect/sql-sqlite-node`, `@effect/vitest`, effect-atom, Postgraphile v4, TanStack Router, React Native (observer).

**Decisions already made (do not revisit):**
- **Postgres safety:** an advisory lock, not an `xid8` visibility horizon.
- **SQLite:** the store is **kept** and gets everything the other stores get.
- **Checkpoints and sequence parameters:** relational checkpoints stay integers, and `queryStream`'s sequence parameters stay. Write-side optimistic concurrency, `SyncServer` and `InMemoryProjector` depend on them.
- **Display aliases:**
  - Alphabet `zyxwvutsrqponmlk`, which maps hex 0 to `z` through f to `k`, as Jujutsu does.
  - Scope is one kind per project, or per network model for network entities.
  - Default length is 7 letters for every kind.
  - The first holder keeps its alias.
  - No check letter.

---

## Conventions (read before every task)

- **Where you work.** In the main checkout (`<routelab-monorepo>`), on the **current branch as it is**. Don't create branches or worktrees. Other agents work in this same checkout at the same time, and the next bullet is how you avoid breaking their work. Paths in this plan are relative to the repo root, except inside `packages/graph-eventstore` commands, which use that package's paths.
- **Sharing the checkout with other agents:**
  - **Never** run `git add -A`, `git add .`, `git add <directory>`, `git commit -a`, `git stash`, `git reset`, `git checkout -- <file>`, `git restore`, `git rebase`, `git merge`, `git pull` or `git clean`. Never switch branches.
  - Never revert, reformat or "tidy" changes you didn't make, even inside files you edit.
  - **Before editing a file**, run `git diff --quiet -- <file>`. If it exits non-zero, the file already has uncommitted changes from someone else. Note that file as *shared*, make your edits around their changes, and leave theirs byte-for-byte intact.
  - **Commit only by explicit path, never through the shared index.** Every commit in this plan is `git add <paths>` (so new files are tracked) followed by `git commit -m "…" -- <the same paths>`. The `-- <paths>` form commits exactly those paths and nothing another agent has staged.
  - **Shared files are not committed.** If a path you'd commit is *shared*, drop it from both commands. Leave your changes to it uncommitted, and list it in your task report under "Left uncommitted (shared file)". The user resolves those.
  - Another agent may be editing the same file right now. Re-read a file immediately before each edit. If an edit is rejected because the file changed since you read it, re-read it and re-apply your change on top of theirs. Never overwrite a file wholesale unless this plan says to replace the whole file; the only such file is `apps/observer/core/location/trace.ts` in E1, and even there, check first that nobody else has changed it.
  - If a test or typecheck fails in a file you didn't touch, another agent may be mid-edit. Re-run once. If it still fails, compare against your Task 0 baseline and report it, but don't fix it.
- **Working directory.** Package commands run from `packages/graph-eventstore` unless stated. Run one test file with `pnpm vitest run src/test/<File>.test.ts`, and the whole suite with `pnpm test`. Each commit block runs from the directory its paths are relative to: `src/…` paths from `packages/graph-eventstore`, and `apps/…` or `packages/…` paths from the repo root.
- **Tests that involve time.** Any test that subscribes, sleeps or times out, or that goes through a debounce or `groupedWithin`, **must** use `it.scopedLive` (or `it.live`). Never use `it.effect` or `it.scoped` for these: they run on a test clock that doesn't advance on its own, so the test hangs. See `src/test/InMemoryProjector.test.ts`.
- **Postgres tests** need the local test database: `localhost:5432/routelab`, user `postgres` (see `src/test/fixtures.ts`). If it isn't running, say so in your report. Don't skip, delete or mock these tests.
- **SQLite tests** use an in-memory database through `@effect/sql-sqlite-node`, which is already a dependency. If `better-sqlite3`'s native binding won't load, run `pnpm rebuild better-sqlite3` at the repo root. If it still fails, stop and report. Don't skip.
- **Consumers read `graph-eventstore` from `dist`.** If the user's `turbo dev` is running (`pgrep -f 'turbo.*dev'`), it rebuilds `dist` on change: wait a few seconds after editing before typechecking consumers. Otherwise run `pnpm run build` in `packages/graph-eventstore` first.
- **Commits.** One per task, with the message given, by explicit path as described above. End every message with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push.
- **Check your edits.** A prettier hook rewrites files. After a scripted edit, grep for the new text before claiming it landed.
- **Code rules:**
  - No `switch`.
  - No `for`/`while` loops in Effect code. Plain synchronous helpers may use `forEach`, `map` and `reduce`.
  - Never cast an Effect error channel to `never`.
  - Relative imports inside a package; `@/…` or `~/…` only across modules in apps.
- **Line numbers** are from the commit this plan was written against. If they've drifted, find the quoted code.

---

## Context for a fresh agent

- **Why this work exists:** the design exploration doc "Event store subscriptions & cursors (WIP)" at (private link removed) Read it with the docs connector if you have one. This plan is self-contained, so the doc is background, not a prerequisite.
- **Project conventions:** read the repo's `CLAUDE.md`. Your auto-memory (`MEMORY.md`) holds the user's standing rules. The ones that bite here:
  - Never `git push`.
  - Never run the pg_trickle deploy CLI.
  - Never run `pnpm run export-schema` in gql-api.
  - No `switch` statements.
  - effect-atom family keys must be structural (`Data.struct` / `Data.array`).
  - Implement every event-store interface change on all four stores (KV, memory, Postgres, SQLite).
- **Stop points:**
  - Task G3 (wait for the user to confirm the alias scope table).
  - Task G5 (the user has to restart the gql-api dev server).
  - Anything that contradicts this plan: stop and report rather than improvise.
- **Reporting:** after each task, give the exact test and typecheck commands you ran and their results. Say plainly when something failed or was skipped.

## Task 0: Orient in the shared checkout

**Step 1: Confirm where you are, and record the shared files.**

```bash
cd <routelab-monorepo>
git branch --show-current
git status --short
```

Work on whatever branch is checked out, without switching. Save the `git status --short` output in your notes. Every file listed there already has someone else's uncommitted changes, so treat it as *shared* (see Conventions). When this plan was written, those included:
- `packages/graph-eventstore/src/RelationalProjector.ts`
- `packages/graph-eventstore/src/index.ts`
- `apps/gql-api/index.ts`, `apps/gql-api/export-schema.ts`, `apps/gql-api/schema.graphql`
- `apps/projectors-runner/src/index.ts`

Re-check with `git diff --quiet -- <file>` right before you edit each file, because other agents keep working.

**Step 2: Commit this plan.** It's untracked in `docs/plans/`. Commit it by path:

```bash
git add docs/plans/2026-09-27-event-store-subscribe-and-cursors.md
git commit -m "docs: event store subscribe, cursor tokens and display aliases plan" -- docs/plans/2026-09-27-event-store-subscribe-and-cursors.md
```

**Step 3: Workspace builds.** Dependencies are already installed; don't run `pnpm install`. Before typechecking an app for the first time, make sure its workspace dependencies have a `dist` (the user's `turbo dev` normally keeps them current). If one is missing, build only that app's dependencies:
- `pnpm turbo run build --filter='observer^...'`
- `pnpm turbo run build --filter='tanstarter^...'`
- `pnpm turbo run build --filter='@routelab/projectors-runner^...'`

Package names: `observer`, `tanstarter` (react-tanstarter), `@routelab/projectors-runner`, `gql-api`, `observer-write-api`, `@routelab/event-sync-server`, `@routelab/billing`, `@routelab/commands`, `graph-eventstore`, `json-logic-effect`, `@routelab/events`.

**Step 4: Database for the Postgres tests.** It's the `db-primary` service in `docker-compose.yml`, published on `localhost:5432` (`postgres`/`password`, database `routelab`). Check it with `docker compose ps db-primary`. If it's down, ask the user before starting it, since other agents may depend on it. The tests use their own tables (`test_events`, `window_contract_events`, `subscribe_contract_events`) and don't touch `public.events`.

**Step 5: Baseline.** Record the results before changing anything, so later failures can be compared against them:

```bash
cd packages/graph-eventstore && pnpm run typecheck && pnpm test; cd ../..
```

Report the baseline, including any failures that already exist.

---

## Phase A: Correctness fixes

### Task A1: Serialise Postgres appends with an advisory lock

**Why:** Postgres `append` runs under `READ COMMITTED` with no lock. The OCC check (`checkConflicts`) only sees committed rows, so two concurrent commands can both pass an invariant and both commit. That is write skew. Separately, `sequence_number` is assigned at insert but only becomes visible at commit. Commits that land out of order can therefore move a projector checkpoint past an event that commits later. A transaction-scoped advisory lock, taken before the conflict check and held until commit, fixes both.

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`
- Test: `packages/graph-eventstore/src/test/PostgresGraphEventStore.test.ts`

**Step 1: Write the failing test.** Append it to the end of `PostgresGraphEventStore.test.ts`, and add `Either` to the `effect` import:

```ts
describe("PostgresGraphEventStore concurrency", () => {
	it.layer(MainTestLayer)("advisory append lock", (it) =>
		it.effect("two appends validated against one context cannot both commit", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore
				const { namedIds } = yield* store.append(
					DraftEventChain.create(stressRegistry).addWithRef("org", {
						tag: "Organization",
						payload: {},
						backlinks: {},
					})
				)
				const posts = makeLineageEventFilter(stressRegistry, "Post", {
					tracesTo: { Organization: [namedIds.org] },
				})
				const context = yield* store.captureContext({ posts })

				// Distinct titles give distinct content ids, so neither can converge
				// with the other; each invalidates the other's context.
				const appendPost = (title: string) =>
					store
						.append(
							DraftEventChain.create(stressRegistry).addWithRef("post", {
								tag: "Post",
								payload: { title },
								backlinks: { org: namedIds.org },
							}),
							{ validatedAgainst: context }
						)
						.pipe(Effect.either)

				const results = yield* Effect.all([appendPost("a"), appendPost("b")], {
					concurrency: "unbounded",
				})
				const failures = results.filter(Either.isLeft)
				expect(failures).toHaveLength(1)
				expect(failures[0]?.left._tag).toBe("OptimisticLockError")
			})
		)
	)
})
```

**Step 2: Run it and watch it fail.**

Run: `pnpm vitest run src/test/PostgresGraphEventStore.test.ts -t "cannot both commit"`, 3 times.
Expected: at least one FAIL with `failures` of length 0, meaning both appends committed. This is a race, so a run can pass by luck. If all 3 pass, report that and continue.

**Step 3: Take the lock in `append`.** Work inside `append`'s `Effect.gen`, the one wrapped in `sql.withTransaction` near line 1722. Insert this **immediately above** the comment `// 3. Conflict check. Deferred until here (rather than the top of` (near line 1440). No SQL runs before that point, so this becomes the transaction's first statement. It runs whether or not `validatedAgainst` is set.

```ts
						// Serialise appends. Held until this transaction commits, so:
						// (1) the conflict check below sees every earlier commit, which is
						//     what makes invariants hold under concurrency (READ COMMITTED
						//     alone lets two commands both pass, then both commit), and
						// (2) commits land in sequence_number order, so a checkpoint "up
						//     to N" can never overtake an N-1 still in flight.
						// Keyed per table, so separate stores never contend.
						yield* sql`SELECT pg_advisory_xact_lock(hashtext(${`graph_eventstore.append:${table}`}))`.withoutTransform.pipe(
							Effect.mapError(
								(e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })
							)
						)
```

**Step 4: Take the lock in `insertReplicatedEvent`** (near line 949). It isn't in a transaction today, so do two things:
- Add the same lock statement as the first line of its `Effect.gen` body.
- Change its tail from `}).pipe(Effect.withSpan("postgres_eventstore.insert_replicated_event", …))` to `}).pipe(sql.withTransaction, Effect.withSpan("postgres_eventstore.insert_replicated_event", …))`.

If the error type changes, map `SqlError` to `PersistedStorageError` the way `append` does (`Effect.catchTag("SqlError", …)`).

SQLite needs no lock. It writes through one connection whose transactions are serialised, and it assigns `sequence_number` inside the transaction.

**Step 5: Run the file.**

Run: `pnpm vitest run src/test/PostgresGraphEventStore.test.ts`, 3 times.
Expected: PASS every time.

**Step 6: Commit.**

```bash
git add src/GraphEventStoreClientPostgres.ts src/test/PostgresGraphEventStore.test.ts
git commit -m "fix(graph-eventstore): serialise Postgres appends so invariants and checkpoints hold" -- src/GraphEventStoreClientPostgres.ts src/test/PostgresGraphEventStore.test.ts
```

---

### Task A2: Live replication ticks publish their status

**Why:** `streamAtom` in `apps/observer/core/replication/atoms.ts` returns the first convergence, then forks ticks (on a cadence and on triggers) that never write back to the atom. So the project picker's `fromCache` badge, which reads it through `userProjectsAtom`, stays frozen at the first result. The module doc also claims that replicated events wake `['eventStore']` atoms; they don't.

**Files:** Modify: `apps/observer/core/replication/atoms.ts`

**Step 1: Import `Result` as a value.** Change `import type * as Result from '@effect-atom/atom/Result';` to `import * as Result from '@effect-atom/atom/Result';`.

**Step 2: Give the effect access to `get`.** In `streamAtom`, change `Effect.fnUntraced(function* () {` to `Effect.fnUntraced(function* (get: Atom.Context) {`. This is the same pattern as `core/replication/push-atoms.ts:146`.

**Step 3: Replace the tick.** Find this:

```ts
					const tick = gate.withPermits(1)(
						converge(descriptor, true).pipe(
							Effect.tapErrorCause((cause) =>
								Effect.sync(() => logger.warn(`${descriptor.name} tick failed`, { cause }))
							),
							// A failed re-check must not tear down a scope that has
							// already converged — the screen keeps its local data and
							// the next tick tries again.
							Effect.ignore
						)
					);
```

and replace it with:

```ts
					// The last status this scope published: ticks update and re-publish
					// it, so a live scope's freshness stays current instead of frozen at
					// its first convergence.
					let latest = first;
					const tick = gate.withPermits(1)(
						Effect.gen(function* () {
							// Keep the value and flag the re-check, so screens never flash back
							// to loading for a check that finds nothing new.
							get.setSelf(Result.waiting(Result.success(latest)));
							const next = yield* converge(descriptor, true).pipe(
								Effect.tapErrorCause((cause) =>
									Effect.sync(() => logger.warn(`${descriptor.name} tick failed`, { cause }))
								),
								Effect.option
							);
							// A failed re-check confirms nothing: report the last convergence
							// as stale rather than keep claiming it's confirmed. It never tears
							// the scope down.
							latest = Option.getOrElse(next, () => ({ ...latest, freshness: 'stale' as const }));
							get.setSelf(Result.success(latest));
						})
					);
```

**Step 4: Correct the module doc.** In the top comment, replace the paragraph under `## The atom's value is status, never data` with:

```
 * Replicated events land in the event store; this atom only reports whether
 * the scope converged. Screens that need the data read it from the store.
 * Replication does NOT invalidate `['eventStore']` atom reactivity: only local
 * writes through `Atom.fn` with `reactivityKeys` do.
 *
 * A live scope stays `Result.success` with `waiting` set while it re-checks,
 * then publishes the new status (or `stale` if the check failed), so the
 * screen never flashes back to loading.
```

**Step 5: Check it.** In `apps/observer`, run `pnpm run typecheck`, then `pnpm exec oxlint core/replication/atoms.ts`.
Expected: no errors in this file.

**Step 6: Commit.**

```bash
git add apps/observer/core/replication/atoms.ts
git commit -m "fix(observer): live replication scopes publish each tick's status" -- apps/observer/core/replication/atoms.ts
```

---

### Task A3: A test harness for the SQLite store

**Why:** the SQLite store stays and has to meet the same contracts as the others, but it has no test file.

**Files:** Create: `packages/graph-eventstore/src/test/SqliteGraphEventStore.test.ts`

**Step 1: Write the smoke test.**

```ts
import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { GetRandomValues } from "@typed/id"
import { Effect, Layer, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { SqliteStoreLayerWith } from "../GraphEventStoreClientSqlite.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { SealedEventRegistry } from "../EventRegistry.js"

/**
 * A fresh in-memory SQLite store per layer build. `SqliteClient.layer` can fail
 * with ConfigError, which is why the contract helpers accept a failable layer.
 */
const sqliteTestLayer = (registry: SealedEventRegistry) =>
	SqliteStoreLayerWith(registry).pipe(
		Layer.provide(SqliteClient.layer({ filename: ":memory:" })),
		Layer.provide(GetRandomValues.PseudoRandom)
	)

const registry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Thing", { group: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })

describe("SQLite store", () => {
	it.effect("appends and counts", () =>
		Effect.gen(function* () {
			const store = yield* EventStore
			yield* store.append(
				DraftEventChain.create(registry).addWithRef("t", {
					tag: "Thing",
					payload: { name: "a" },
					backlinks: {},
				})
			)
			expect(yield* store.queryCount([makeLineageEventFilter(registry, "Thing")])).toBe(1)
		}).pipe(Effect.provide(sqliteTestLayer(registry)))
	)
})
```

**Step 2: Run it.**

Run: `pnpm vitest run src/test/SqliteGraphEventStore.test.ts`
Expected: PASS. If it fails to load, see the SQLite item in Conventions.

**Step 3: Commit.**

```bash
git add src/test/SqliteGraphEventStore.test.ts
git commit -m "test(graph-eventstore): an in-memory SQLite harness" -- src/test/SqliteGraphEventStore.test.ts
```

---

## Phase B: Foundations

### Task B1: An `occurredAt` window on filters, and one shared matcher

**Why:**
- A window on the filter means every read honours it (`queryStream`, `queryCount` and `subscribe`) without changing any of the 137 `queryStream` call sites.
- One exact matcher replaces three copies that had started to drift.

**Files:**
- Create: `packages/graph-eventstore/src/FilterMatch.ts`
- Modify: `packages/graph-eventstore/src/LineageEventFilter.ts`, `packages/graph-eventstore/src/index.ts`
- Test: `packages/graph-eventstore/src/test/FilterMatch.test.ts`

**Step 1: Extend the filter type.** In `LineageEventFilter.ts`, change the effect import to `import type { DateTime, Schema } from "effect"`. Above `export interface LineageEventFilter`, add:

```ts
/** A half-open `[from, to)` window on `occurredAt`; either end may be open. */
export interface OccurredAtWindow {
	readonly from?: DateTime.Utc
	readonly to?: DateTime.Utc
}
```

Inside `LineageEventFilter`, after `tracesTo`, add:

```ts
	/**
	 * Only events whose `occurredAt` falls in this window. It filters; it is
	 * never a position. It never ends a subscription, because an offline device
	 * can sync an event into any past window. Replication scopes don't carry
	 * it: their wire schema holds tag, predicate and lineage and drops extra
	 * properties, so a windowed seed fetches a superset.
	 */
	readonly occurredAt?: OccurredAtWindow
```

In `makeLineageEventFilter`, add `readonly occurredAt?: OccurredAtWindow` to the `options` type. In the returned object, after `tracesTo: options?.tracesTo ?? {},`, add:

```ts
	...(options?.occurredAt === undefined ? {} : { occurredAt: options.occurredAt }),
```

`index.ts` already has `export * from "./LineageEventFilter.js"`, so `OccurredAtWindow` is exported automatically.

**Step 2: Write the failing tests** in `src/test/FilterMatch.test.ts`:

```ts
import { describe, expect, it } from "vitest"
import { DateTime, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { filterMatcher, windowContains } from "../FilterMatch.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { EventIdBrand } from "../GraphNode.js"

const registry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Root", { group: "Test", payload: S.Struct({}), backlinks: {} })
	.add("Leaf", { group: "Test", payload: S.Struct({ n: S.Number }), backlinks: { root: "Root" } })

const at = (ms: number) => DateTime.unsafeMake(ms)
const rootId = "root-1" as EventIdBrand<"Root">

const leaf = (n: number, occurredAt: number, ancestors: ReadonlyArray<string> = [rootId]) => ({
	tag: "Leaf",
	occurredAt,
	payload: { n },
	ancestors,
})

describe("windowContains", () => {
	it("is half-open and treats a missing end as open", () => {
		const inWindow = windowContains({ from: at(10), to: at(20) })
		expect([9, 10, 19, 20].map(inWindow)).toEqual([false, true, true, false])
		expect(windowContains(undefined)(-1e15)).toBe(true)
		expect(windowContains({ from: at(10) })(1e15)).toBe(true)
	})
})

describe("filterMatcher", () => {
	it("pairs each filter's window with its own payload predicate", () => {
		const matches = filterMatcher([
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 1] },
				occurredAt: { from: at(0), to: at(100) },
			}),
			makeLineageEventFilter(registry, "Leaf", {
				payload: { "==": [{ var: "n" }, 2] },
				occurredAt: { from: at(100), to: at(200) },
			}),
		])
		expect(matches(leaf(1, 50))).toBe(true)
		expect(matches(leaf(2, 150))).toBe(true)
		// n=1 inside the SECOND filter's window: no single filter accepts it.
		expect(matches(leaf(1, 150))).toBe(false)
	})

	it("requires every filter's lineage (pooled, as the stores do today)", () => {
		const matches = filterMatcher([makeLineageEventFilter(registry, "Leaf", { tracesTo: { Root: [rootId] } })])
		expect(matches(leaf(1, 0))).toBe(true)
		expect(matches(leaf(1, 0, ["root-2"]))).toBe(false)
	})

	it("rejects other tags; admitsWithoutPayload ignores the predicate", () => {
		const matches = filterMatcher([makeLineageEventFilter(registry, "Leaf", { payload: { "==": [{ var: "n" }, 9] } })])
		expect(matches({ ...leaf(1, 0), tag: "Root" })).toBe(false)
		expect(matches(leaf(1, 0))).toBe(false)
		expect(matches.admitsWithoutPayload({ tag: "Leaf", occurredAt: 0, ancestors: [] })).toBe(true)
	})
})
```

Run: `pnpm vitest run src/test/FilterMatch.test.ts`
Expected: FAIL, because `../FilterMatch.js` doesn't exist yet.

**Step 3: Implement `src/FilterMatch.ts`.**

```ts
import { DateTime } from "effect"

// eslint-disable-next-line import-x/default
import jsonLogicJs from "json-logic-js"

import type { SealedEventRegistry } from "./EventRegistry.js"
import type { LineageEventFilter, OccurredAtWindow } from "./LineageEventFilter.js"

const { apply: jsonLogicApply } = jsonLogicJs

/** Compile a window once into a predicate over epoch millis. */
export const windowContains = (window: OccurredAtWindow | undefined): ((occurredAtMs: number) => boolean) => {
	const lo = window?.from === undefined ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(window.from)
	const hi = window?.to === undefined ? Number.POSITIVE_INFINITY : DateTime.toEpochMillis(window.to)
	return (occurredAtMs) => occurredAtMs >= lo && occurredAtMs < hi
}

export const matchesPayload = (payload: unknown, predicate: unknown): boolean => {
	if (predicate === true) return true
	try {
		return !!jsonLogicApply(predicate as never, payload)
	} catch {
		return false
	}
}

/** The minimum a store must know about an event to match it. */
export interface MatchableEvent {
	readonly tag: string
	/** Epoch millis. */
	readonly occurredAt: number
	readonly payload: unknown
	/** Transitive ancestor ids (`flatIds` / `ancestorClosure`). */
	readonly ancestors: ReadonlyArray<string>
}

interface CompiledFilter {
	readonly inWindow: (occurredAtMs: number) => boolean
	readonly predicate: unknown
}

/**
 * Exact match of one event against a filter set, shared by every store.
 *
 * - tag: any filter's tag;
 * - lineage: every ancestor named by ANY filter must be present (pooled, the
 *   stores' existing semantics);
 * - window AND payload: evaluated per filter, so one filter's window never
 *   combines with another filter's predicate.
 *
 * `matcher.admitsWithoutPayload` answers from tag, lineage and window alone, so
 * a store can skip payload reads for events no filter could accept.
 */
export const filterMatcher = <Reg extends SealedEventRegistry>(filters: ReadonlyArray<LineageEventFilter<Reg>>) => {
	const ancestors = filters.flatMap((f) => Object.values(f.tracesTo).flat()) as ReadonlyArray<string>
	const byTag = filters.reduce<Map<string, ReadonlyArray<CompiledFilter>>>((acc, f) => {
		acc.set(f.eventTag, [
			...(acc.get(f.eventTag) ?? []),
			{ inWindow: windowContains(f.occurredAt), predicate: f.payloadPredicate },
		])
		return acc
	}, new Map())

	const lineageOk = (event: Pick<MatchableEvent, "ancestors">) => ancestors.every((id) => event.ancestors.includes(id))

	const admitsWithoutPayload = (event: Omit<MatchableEvent, "payload">): boolean =>
		lineageOk(event) && (byTag.get(event.tag) ?? []).some((f) => f.inWindow(event.occurredAt))

	const matches = (event: MatchableEvent): boolean =>
		lineageOk(event) &&
		(byTag.get(event.tag) ?? []).some((f) => f.inWindow(event.occurredAt) && matchesPayload(event.payload, f.predicate))

	return Object.assign(matches, { admitsWithoutPayload })
}

export type FilterMatcher = ReturnType<typeof filterMatcher>
```

If lint flags the `import-x/default` disable as unused, remove it. `GraphEventStoreClientKV.ts` imports `json-logic-js` the same way.

**Step 4: Export it.** In `src/index.ts`, add `export * from "./FilterMatch.js"`.

**Step 5: Run.**

Run: `pnpm vitest run src/test/FilterMatch.test.ts && pnpm run typecheck`
Expected: PASS, exit 0.

**Step 6: Commit.**

```bash
git add src/FilterMatch.ts src/LineageEventFilter.ts src/index.ts src/test/FilterMatch.test.ts
git commit -m "feat(graph-eventstore): occurredAt window on filters, one shared matcher" -- src/FilterMatch.ts src/LineageEventFilter.ts src/index.ts src/test/FilterMatch.test.ts
```

---

### Task B2: Honour the window in `queryStream` and `queryCount` on all four stores

**Files:**
- Create: `packages/graph-eventstore/src/test/queryWindowContract.ts`
- Modify: `src/GraphEventStoreClientKV.ts`, `src/GraphEventStoreClientMemory.ts`, `src/GraphEventStoreClientPostgres.ts`, `src/GraphEventStoreClientSqlite.ts`
- Modify (to register the contract): `src/test/KVGraphEventStore.test.ts`, `src/test/MemoryGraphEventStore.test.ts`, `src/test/PostgresGraphEventStore.test.ts`, `src/test/SqliteGraphEventStore.test.ts`
- Modify: `src/test/fixtures.ts` (export `TestSqlLayer`)

**Step 1: Write the contract (it will fail).** Create `src/test/queryWindowContract.ts`:

```ts
import { describe, expect, it } from "@effect/vitest"
import { Chunk, DateTime, Effect, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { Layer } from "effect"
import type { SealedEventRegistry } from "../EventRegistry.js"

export type StoreLayerFactory = (registry: SealedEventRegistry) => Layer.Layer<EventStore, unknown>

export const windowRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Tick", { group: "Test", payload: S.Struct({ n: S.Number }), backlinks: {} })

const at = (ms: number) => DateTime.unsafeMake(ms)
const T0 = 1_700_000_000_000

export const describeQueryWindowContract = (storeName: string, makeLayer: StoreLayerFactory) =>
	describe(`${storeName}: query window`, () => {
		it.effect("queryStream and queryCount honour a half-open occurredAt window", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				yield* Effect.forEach([0, 1, 2, 3], (n) =>
					store.append(
						DraftEventChain.create(windowRegistry).addWithRef("t", {
							tag: "Tick",
							payload: { n },
							backlinks: {},
							occurredAt: at(T0 + n * 1_000),
						})
					)
				)
				const filter = makeLineageEventFilter(windowRegistry, "Tick", {
					occurredAt: { from: at(T0 + 1_000), to: at(T0 + 3_000) },
				})
				const got = yield* store
					.queryStream([filter])
					.pipe(Effect.flatMap(Stream.runCollect), Effect.map(Chunk.toReadonlyArray))
				expect(got.map((e) => (e.payload as { n: number }).n)).toEqual([1, 2])
				expect(yield* store.queryCount([filter])).toBe(2)
			}).pipe(Effect.provide(makeLayer(windowRegistry)))
		)
	})
```

In `src/test/fixtures.ts`, change `const TestSqlLayer = PgClient.layer({` to `export const TestSqlLayer = PgClient.layer({`.

Register the contract in each store's test file, adding whatever imports that file needs:
- **KV** (`KVGraphEventStore.test.ts`, end of file):
  ```ts
  describeQueryWindowContract("KV store", (registry) =>
  	KVStoreLayer(registry, { kv: makeMemoryListenableKV() }).pipe(Layer.provide(GetRandomValues.PseudoRandom))
  )
  ```
- **Memory** (`MemoryGraphEventStore.test.ts`, end of file):
  ```ts
  describeQueryWindowContract("in-memory store", (registry) => InMemoryStoreLayer(registry))
  ```
- **SQLite** (`SqliteGraphEventStore.test.ts`, end of file):
  ```ts
  describeQueryWindowContract("SQLite store", sqliteTestLayer)
  ```
- **Postgres** (`PostgresGraphEventStore.test.ts`). Add this helper near the top, then register the contract. Imports: `SqlClient` from `@effect/sql`; `Layer` from `effect`; `PostgresStoreLayer` from `../GraphEventStoreClientPostgres.js`; `TestSqlLayer` from `./fixtures.js`; `describeQueryWindowContract` and `type StoreLayerFactory` from `./queryWindowContract.js`.
  ```ts
  /** A Postgres store on its own table, emptied every time the layer builds. */
  const postgresTestLayer =
  	(tableName: string): StoreLayerFactory =>
  	(registry) =>
  		PostgresStoreLayer(registry, { tableName }).pipe(
  			Layer.provideMerge(TestSqlLayer),
  			Layer.tap((context) =>
  				Effect.gen(function* () {
  					const sql = yield* SqlClient.SqlClient
  					yield* sql`DELETE FROM ${sql(`${tableName}_sync_status`)}`
  					yield* sql`DELETE FROM ${sql(tableName)}`
  				}).pipe(Effect.provide(context), Effect.orDie)
  			)
  		)

  describeQueryWindowContract("Postgres store", postgresTestLayer("window_contract_events"))
  ```

Run: `pnpm vitest run -t "query window"`
Expected: FAIL on every store, because all four ticks come back.

**Step 2: KV** (`GraphEventStoreClientKV.ts`):

1. Add `import { filterMatcher } from "./FilterMatch.js"` and `import type { FilterMatcher } from "./FilterMatch.js"`. Once nothing else uses the KV-local `matchesPayload` (near line 342), delete it.
2. Replace `filterIndex` (near lines 353–382) with:
   ```ts
   		/**
   		 * Index-level filtering shared by queryStream/queryCount: tag, pooled
   		 * lineage and each filter's window, sorted canonically. Payload
   		 * predicates are NOT applied here, since they need the payload.
   		 */
   		const filterIndex = (matcher: FilterMatcher): IndexEntry[] =>
   			[...ensureIndex().values()]
   				.filter((entry) =>
   					matcher.admitsWithoutPayload({ tag: entry.tag, occurredAt: entry.occurredAt, ancestors: entry.flatIds })
   				)
   				.sort(byOccurredAtThenId)
   ```
3. Replace `materializeIfMatching` (near lines 394–409) with:
   ```ts
   		/** Read the stored records and apply the exact match; null when either fails. */
   		const materializeIfMatching = (
   			entry: IndexEntry,
   			matcher: FilterMatcher
   		): { event: StoredEvent; meta: StoredMeta } | null => {
   			const stored = readStored(entry.id)
   			if (stored === null) return null
   			return matcher({
   				tag: entry.tag,
   				occurredAt: entry.occurredAt,
   				payload: stored.event.payload,
   				ancestors: entry.flatIds,
   			})
   				? stored
   				: null
   		}
   ```
4. In `queryStream`'s `try`: create `const matcher = filterMatcher(filters)`, then call `filterIndex(matcher)` and `materializeIfMatching(entry, matcher)`.
5. In `queryCount`'s `try`: the same. Keep the fast path (`if (allTrivial) return entries.length`). It stays exact, because the window is applied at index level.

**Step 3: Memory** (`GraphEventStoreClientMemory.ts`):

1. Add `import { filterMatcher, matchesPayload } from "./FilterMatch.js"` and delete the memory-local `matchesPayload` (near line 134). The old `subscribe` still calls it; that call now resolves to the import.
2. In `filterEvents` (near line 218), create `const matcher = filterMatcher(filters)` before the loop. Keep both sequence-bound checks, and replace the tag, lineage and payload checks with:
   ```ts
   		if (
   			!matcher({
   				tag: nodeData.tag,
   				occurredAt: DateTime.toEpochMillis(nodeData.occurredAt),
   				payload: nodeData.payload,
   				ancestors: nodeData.flatIds,
   			})
   		)
   			continue
   ```
   Remove the now-unused `allEventTags` and `allAncestors`. The `for` loop is plain synchronous code and may stay.

**Step 4: Postgres** (`GraphEventStoreClientPostgres.ts`):

1. Next to `buildSingleFilterCondition` (near line 566), add:
   ```ts
   			/**
   			 * The occurredAt windows, OR-ed per filter so one filter's window never
   			 * restricts another's tag. Empty when no filter has one. Values are
   			 * bound as ISO text with an explicit cast, so the parameter type is
   			 * unambiguous.
   			 */
   			const windowClause = (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>) =>
   				filters.some((f) => f.occurredAt !== undefined)
   					? sql`AND (${filters
   							.map(
   								(f) => sql`(tag = ${f.eventTag}
   									${f.occurredAt?.from === undefined ? sql`` : sql`AND occurred_at >= ${DateTime.formatIso(f.occurredAt.from)}::timestamptz`}
   									${f.occurredAt?.to === undefined ? sql`` : sql`AND occurred_at < ${DateTime.formatIso(f.occurredAt.to)}::timestamptz`})`
   							)
   							.reduce((acc, cond) => sql`${acc} OR ${cond}`, sql`false`)})`
   					: sql``
   ```
2. In `queryCount`'s `SELECT COUNT(*)` (near line 710) and `queryStream`'s `SELECT id, tag, …` (near line 787), add `${windowClause(filters)}` on its own line, directly after the `sequence_number <= ${maxSequenceNumber}` fragment.
3. In `buildSingleFilterCondition`, add these after the `maxSequence` fragment, so OCC contexts honour windows too:
   ```ts
       ${filter.occurredAt?.from === undefined ? sql`` : sql`AND occurred_at >= ${DateTime.formatIso(filter.occurredAt.from)}::timestamptz`}
       ${filter.occurredAt?.to === undefined ? sql`` : sql`AND occurred_at < ${DateTime.formatIso(filter.occurredAt.to)}::timestamptz`}
   ```
4. Above `sql.unsafe(payloadWhereStatements.join(" AND "))` in `queryStream`, add only this comment:
   ```ts
   				// TODO(pre-existing): predicates are AND-ed across ALL filters, so a
   				// multi-tag query with non-trivial predicates can drop valid events.
   				// `subscribe` avoids depending on this (see its history query).
   ```

**Step 5: SQLite** (`GraphEventStoreClientSqlite.ts`). Add this helper inside `make`, before `queryStream`:

```ts
			/**
			 * The occurredAt windows, OR-ed per filter. `occurred_at` is stored as
			 * `DateTime.formatIso` text: fixed-width UTC, so string comparison
			 * orders correctly. Tags are inlined exactly as the `tag IN (...)`
			 * condition below inlines them.
			 */
			const windowCondition = (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>): ReadonlyArray<string> =>
				filters.some((f) => f.occurredAt !== undefined)
					? [
							`(${filters
								.map((f) =>
									[
										`tag = '${f.eventTag.replace(/'/g, "''")}'`,
										f.occurredAt?.from === undefined ? null : `occurred_at >= '${DateTime.formatIso(f.occurredAt.from)}'`,
										f.occurredAt?.to === undefined ? null : `occurred_at < '${DateTime.formatIso(f.occurredAt.to)}'`,
									]
										.filter((part): part is string => part !== null)
										.join(" AND ")
								)
								.map((cond) => `(${cond})`)
								.join(" OR ")})`,
						]
					: []
```

In both `queryStream` (near line 570) and `queryCount` (near line 669), after the `conditions` array and its sequence-bound pushes, add `conditions.push(...windowCondition(filters))`.

**Step 6: Run.**

Run: `pnpm vitest run -t "query window"`, then `pnpm test`
Expected: the contract passes on all four stores, and every existing test still passes.

**Step 7: Commit.**

```bash
git add src/test/queryWindowContract.ts src/test/fixtures.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts src/test/PostgresGraphEventStore.test.ts src/test/SqliteGraphEventStore.test.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts
git commit -m "feat(graph-eventstore): every store honours the occurredAt window in queries" -- src/test/queryWindowContract.ts src/test/fixtures.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts src/test/PostgresGraphEventStore.test.ts src/test/SqliteGraphEventStore.test.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts
```

---

### Task B3: The cursor token module

**Files:**
- Create: `packages/graph-eventstore/src/Cursor.ts`
- Modify: `src/index.ts`, `src/postgres.ts`, `src/memory.ts`, `src/sqlite.ts`
- Test: `packages/graph-eventstore/src/test/Cursor.test.ts`

**Step 1: Write the failing tests.**

```ts
import { describe, expect, it } from "vitest"
import { Option } from "effect"

import { CursorToken, decodeCursor, encodeCursor, sequenceCursor, sequenceStart } from "../Cursor.js"

describe("CursorToken", () => {
	it("round-trips a sequence envelope", () => {
		const env = { v: 1, kind: "seq", instance: "i1", seq: 42 } as const
		expect(decodeCursor(encodeCursor(env))).toEqual(Option.some(env))
	})

	it("round-trips a KV envelope", () => {
		const env = { v: 1, kind: "kv", instance: "i1", heads: { main: 3, headless: 9 } } as const
		expect(decodeCursor(encodeCursor(env))).toEqual(Option.some(env))
	})

	it("decodes anything unreadable to None, so the store replays instead of failing", () => {
		expect(decodeCursor(CursorToken.make("not json"))).toEqual(Option.none())
		expect(decodeCursor(CursorToken.make('{"v":99,"kind":"seq","seq":1}'))).toEqual(Option.none())
	})

	it("sequenceCursor carries no instance: trusted, store-specific construction", () => {
		expect(decodeCursor(sequenceCursor(7))).toEqual(Option.some({ v: 1, kind: "seq", seq: 7 }))
	})

	it("sequenceStart resolves every kind of `from`", () => {
		expect(sequenceStart(undefined, "i1", 50)).toBe(0)
		expect(sequenceStart("beginning", "i1", 50)).toBe(0)
		expect(sequenceStart("now", "i1", 50)).toBe(50)
		expect(sequenceStart(sequenceCursor(7), "i1", 50)).toBe(7)
		expect(sequenceStart(encodeCursor({ v: 1, kind: "seq", instance: "i1", seq: 9 }), "i1", 50)).toBe(9)
		// Another instance, a KV token, or garbage: replay from the beginning.
		expect(sequenceStart(encodeCursor({ v: 1, kind: "seq", instance: "other", seq: 9 }), "i1", 50)).toBe(0)
		expect(sequenceStart(encodeCursor({ v: 1, kind: "kv", instance: "i1", heads: {} }), "i1", 50)).toBe(0)
		expect(sequenceStart(CursorToken.make("garbage"), "i1", 50)).toBe(0)
	})
})
```

Run: `pnpm vitest run src/test/Cursor.test.ts`
Expected: FAIL, because the module is missing.

**Step 2: Implement `src/Cursor.ts`.**

```ts
import { Option, Schema } from "effect"

/**
 * An opaque resume position. Only the store that issued it can read it.
 *
 * Consumers get a token with each delivered event, save it, and hand it back;
 * they never build or read one. The contents (a sequence number, a per-writer
 * vector) are the issuing store's private, versioned encoding.
 *
 * Contract: resuming from a token never skips an event the holder hasn't
 * received. A token from another store instance, in an older format, or just
 * garbage, replays from the beginning instead (at-least-once delivery).
 */
export const CursorToken = Schema.String.pipe(Schema.brand("CursorToken"))
export type CursorToken = typeof CursorToken.Type

const SeqEnvelope = Schema.Struct({
	v: Schema.Literal(1),
	kind: Schema.Literal("seq"),
	/** Omitted only by `sequenceCursor`: trusted, store-specific construction. */
	instance: Schema.optional(Schema.String),
	seq: Schema.NonNegativeInt,
})

const KVEnvelope = Schema.Struct({
	v: Schema.Literal(1),
	kind: Schema.Literal("kv"),
	instance: Schema.String,
	/** The highest per-writer counter the holder has passed. */
	heads: Schema.Record({ key: Schema.String, value: Schema.NonNegativeInt }),
})

/** @internal: stores only. */
export const CursorEnvelope = Schema.Union(SeqEnvelope, KVEnvelope)
export type CursorEnvelope = typeof CursorEnvelope.Type

const EnvelopeJson = Schema.parseJson(CursorEnvelope)

/** @internal: stores only. */
export const encodeCursor = (envelope: CursorEnvelope): CursorToken =>
	CursorToken.make(Schema.encodeSync(EnvelopeJson)(envelope))

/** @internal: stores only. None means unreadable; the store answers by replaying. */
export const decodeCursor = (token: CursorToken): Option.Option<CursorEnvelope> =>
	Schema.decodeUnknownOption(EnvelopeJson)(token)

/**
 * A sequence-store position AFTER `seq`. Exported only from the Postgres,
 * SQLite and memory entry points, so that store-specific code can build its own
 * store's tokens. The relational projectors need this, because the
 * read-your-writes protocol depends on their integer checkpoints. Generic
 * consumers never build tokens.
 */
export const sequenceCursor = (seq: number): CursorToken => encodeCursor({ v: 1, kind: "seq", seq })

/** Where a subscription starts. */
export type SubscribeFrom = CursorToken | "beginning" | "now"

export interface SubscribeOptions {
	/** Default `"beginning"`. */
	readonly from?: SubscribeFrom
	/**
	 * An event id. The stream completes once that event is held: at the end of
	 * the backlog if it's already there, otherwise when it arrives. It doesn't
	 * have to match the filters.
	 */
	readonly until?: string
}

/** One delivered event and the position after it. Save the cursor with your writes. */
export interface Delivered<N> {
	readonly event: N
	readonly cursor: CursorToken
}

/**
 * @internal. For sequence stores: deliver events whose sequence number is
 * greater than the result. Foreign or unreadable tokens replay from 0.
 */
export const sequenceStart = (from: SubscribeFrom | undefined, instanceId: string, cutoff: number): number => {
	if (from === undefined || from === "beginning") return 0
	if (from === "now") return cutoff
	return Option.match(decodeCursor(from), {
		onNone: () => 0,
		onSome: (env) => (env.kind === "seq" && (env.instance === undefined || env.instance === instanceId) ? env.seq : 0),
	})
}

/** @internal */
export const seqCursorFor =
	(instanceId: string) =>
	(seq: number): CursorToken =>
		encodeCursor({ v: 1, kind: "seq", instance: instanceId, seq })
```

**Step 3: Export.**
- In `src/index.ts`: `export { CursorToken, type Delivered, type SubscribeFrom, type SubscribeOptions } from "./Cursor.js"`. Don't export the `@internal` helpers from the root.
- In `src/postgres.ts`, `src/memory.ts` and `src/sqlite.ts`: `export { sequenceCursor } from "./Cursor.js"`.

**Step 4: Run.**

Run: `pnpm vitest run src/test/Cursor.test.ts && pnpm run typecheck`
Expected: PASS, exit 0.

**Step 5: Commit.**

```bash
git add src/Cursor.ts src/index.ts src/postgres.ts src/memory.ts src/sqlite.ts src/test/Cursor.test.ts
git commit -m "feat(graph-eventstore): opaque, versioned CursorToken" -- src/Cursor.ts src/index.ts src/postgres.ts src/memory.ts src/sqlite.ts src/test/Cursor.test.ts
```

---

## Phase C: The new `subscribe`

### Task C1: Rename the old method and declare the new one

This task is mechanical. Everything must still compile and pass at the end of it.

**Files:** `src/GraphEventStoreClient.ts`, the four store files, `src/RelationalProjector.ts`, `packages/billing/src/BillingProjector.ts`, `src/test/KVGraphEventStore.test.ts`, `src/test/MemoryGraphEventStore.test.ts`

**Step 1: Rename the old method to `subscribeFromSequence`.**
- **Tags.** In `GraphEventStoreClient.ts`, the `EventStore` tag (near line 350) and the `EventStoreReader` tag (near line 760): `readonly subscribe:` becomes `readonly subscribeFromSequence:`.
- **KV** (near line 1448): `subscribeFromSequence: (() => dieSeqUnsupported("subscribeFromSequence")) as any,`
- **Memory:** `const subscribe =` (near line 396) becomes `const subscribeFromSequence =`, and the returned object's `subscribe,` becomes `subscribeFromSequence,`.
- **Postgres** (near line 1752) and **SQLite** (near line 1664): the inline `subscribe: <` becomes `subscribeFromSequence: <`.
- **Reader projections:** every `subscribe: store.subscribe,` becomes `subscribeFromSequence: store.subscribeFromSequence,`. Afterwards, `grep -n "subscribe: store.subscribe," src/*.ts` must print nothing.
- **Callers:** `store.subscribe(` becomes `store.subscribeFromSequence(` in `RelationalProjector.ts` (at ~670, ~753, ~1602 and ~1704) and in `packages/billing/src/BillingProjector.ts` (~99).
- **Tests:**
  - `KVGraphEventStore.test.ts`, die surface (~680): the label becomes `"subscribeFromSequence"` and the call becomes `s.subscribeFromSequence(0, [anyFilter()])`.
  - `MemoryGraphEventStore.test.ts` (~282): `store.subscribeFromSequence(0, [allFilter])`.

**Step 2: Declare the new `subscribe` in both tags.** Add `import type { Delivered, SubscribeOptions } from "./Cursor.js"`, and change the effect type import to `import type { DateTime, Scope, Stream } from "effect"`. Then, directly after `subscribeFromSequence` in both tags, add:

```ts
		/**
		 * Matching events as they are held: the backlog, then arrivals.
		 *
		 * Delivers NEW events only; a rewrite of an event already held (sync
		 * bookkeeping) is never delivered. It attaches before returning, so a
		 * write after this resolves is delivered however late the stream is
		 * first pulled, and the backlog/tail seam neither drops nor repeats an
		 * event. The backlog puts parents before children; arrivals come in
		 * arrival order. See `SubscribeOptions` and `Delivered` for `from`,
		 * `until` and the cursor contract.
		 */
		readonly subscribe: <
			Reg extends SealedEventRegistry,
			Tag extends keyof Reg["events"] & string,
			Filters extends ReadonlyArray<LineageEventFilter<Reg, Tag>>,
		>(
			filters: Filters,
			options?: SubscribeOptions
		) => Effect.Effect<
			Stream.Stream<Delivered<LiveEventNode<Reg, TagsFromFilters<Reg, Filters>>>, PersistedStorageError>,
			PersistedStorageError,
			Scope.Scope
		>
```

**Step 3: Stub it in each store, and project it.** In each store's returned object, next to `subscribeFromSequence`, add the stub below. Use that store's own name in the message.

```ts
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- stubbed until implemented
			subscribe: (() => Effect.dieMessage("subscribe is not implemented by the <KV|in-memory|Postgres|SQLite> store yet")) as any,
```

In every reader projection, add `subscribe: store.subscribe,` next to `subscribeFromSequence: store.subscribeFromSequence,`. Then check:

```bash
grep -c "subscribe: store.subscribe," src/GraphEventStoreClient*.ts
grep -c "subscribeFromSequence: store.subscribeFromSequence," src/GraphEventStoreClient*.ts
```

The two per-file counts must be equal.

**Step 4: Check.** Run `pnpm run typecheck && pnpm test && pnpm run build`, then `pnpm run typecheck` in `packages/billing`.
Expected: exit 0 everywhere.

**Step 5: Commit.**

```bash
git add src/GraphEventStoreClient.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts src/RelationalProjector.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts ../billing/src/BillingProjector.ts
git commit -m "refactor(graph-eventstore): rename subscribe to subscribeFromSequence; declare the new subscribe" -- src/GraphEventStoreClient.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts src/RelationalProjector.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts ../billing/src/BillingProjector.ts
```

---

### Task C2: The `subscribe` contract suite (it will fail)

**Files:**
- Create: `packages/graph-eventstore/src/test/subscribeContract.ts`
- Modify: the four store test files, to register the suite

**Step 1: Write `src/test/subscribeContract.ts`.** Every case uses `it.scopedLive` (see Conventions).

```ts
import { describe, expect, it } from "@effect/vitest"
import { Chunk, DateTime, Effect, Fiber, Schema as S, Stream } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { hashEvent } from "../EventHash.js"
import { EventRegistry } from "../EventRegistry.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"

import type { CursorToken } from "../Cursor.js"
import type { StoreLayerFactory } from "./queryWindowContract.js"

/** A login and the location fixes under it: siblings, the widest shape in the real DAG. */
export const subscribeRegistry = new EventRegistry()
	.defineGroups({ Test: { label: "Test", description: "" } })
	.add("Login", { group: "Test", payload: S.Struct({ device: S.String }), backlinks: {} })
	.add("Fix", { group: "Test", payload: S.Struct({ n: S.Number }), backlinks: { login: "Login" } })

const T0 = 1_700_000_000_000
const at = (ms: number) => DateTime.unsafeMake(ms)
const logins = makeLineageEventFilter(subscribeRegistry, "Login", { tracesTo: {} })
const fixes = makeLineageEventFilter(subscribeRegistry, "Fix", { tracesTo: {} })

const appendLogin = (occurredAtMs: number, device = "d1") =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(subscribeRegistry).addWithRef("login", {
				tag: "Login",
				payload: { device },
				backlinks: {},
				occurredAt: at(occurredAtMs),
			})
		)
	).pipe(Effect.map((r) => r.namedIds.login))

type LoginId = Effect.Effect.Success<ReturnType<typeof appendLogin>>

const appendFix = (login: LoginId, n: number, occurredAtMs: number) =>
	Effect.flatMap(EventStore, (store) =>
		store.append(
			DraftEventChain.create(subscribeRegistry).addWithRef("fix", {
				tag: "Fix",
				payload: { n },
				backlinks: { login },
				occurredAt: at(occurredAtMs),
			})
		)
	).pipe(Effect.map((r) => r.namedIds.fix))

/** A live stream never ends: take what the test expects, and fail fast if it doesn't come. */
const takeN = <A, E>(stream: Stream.Stream<A, E>, n: number) =>
	Stream.runCollect(Stream.take(stream, n)).pipe(Effect.map(Chunk.toReadonlyArray), Effect.timeout("3 seconds"))

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload shape varies per tag
const ns = (delivered: ReadonlyArray<{ readonly event: any }>) => delivered.map((d) => d.event.payload.n)

export const describeSubscribeContract = (storeName: string, makeLayer: StoreLayerFactory) =>
	describe(`${storeName}: subscribe`, () => {
		const run = <A, E>(self: Effect.Effect<A, E, EventStore>) => self.pipe(Effect.provide(makeLayer(subscribeRegistry)))

		it.scopedLive("beginning: backlog then arrivals, filtered by tag; attaches before return", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const stream = yield* store.subscribe([fixes])
					yield* appendFix(login, 2, T0 + 2_000) // before the first pull
					expect(ns(yield* takeN(stream, 2))).toEqual([1, 2])
				})
			)
		)

		it.scopedLive("the backlog puts parents first even when clocks disagree", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0 + 60_000) // this clock runs a minute ahead
					yield* appendFix(login, 1, T0)
					const got = yield* takeN(yield* store.subscribe([logins, fixes]), 2)
					expect(got.map((d) => d.event.tag)).toEqual(["Login", "Fix"])
				})
			)
		)

		it.scopedLive("now: arrivals only", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const stream = yield* store.subscribe([fixes], { from: "now" })
					yield* appendFix(login, 2, T0 + 2_000)
					expect(ns(yield* takeN(stream, 1))).toEqual([2])
				})
			)
		)

		it.scopedLive("a rewrite of an event already held is not delivered", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					const stream = yield* store.subscribe([fixes], { from: "now" })
					const first = yield* appendFix(login, 1, T0 + 1_000)
					yield* store.markEventsSynced([first])
					yield* appendFix(login, 2, T0 + 2_000) // sentinel
					expect(ns(yield* takeN(stream, 2))).toEqual([1, 2])
				})
			)
		)

		it.scopedLive("a filter's window applies to backlog and tail and never ends the stream", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 0, T0)
					yield* appendFix(login, 1, T0 + 1_000) // on `from`: in
					yield* appendFix(login, 3, T0 + 3_000) // on `to`: out
					const windowed = makeLineageEventFilter(subscribeRegistry, "Fix", {
						occurredAt: { from: at(T0 + 1_000), to: at(T0 + 3_000) },
					})
					const stream = yield* store.subscribe([windowed])
					yield* appendFix(login, 2, T0 + 2_000) // live, in
					yield* appendFix(login, 4, T0 + 500) // live, late, out
					yield* appendFix(login, 5, T0 + 2_500) // sentinel, in
					expect(ns(yield* takeN(stream, 3))).toEqual([1, 2, 5])
				})
			)
		)

		it.scopedLive("resuming from the last backlog cursor delivers only what came after", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					yield* appendFix(login, 2, T0 + 2_000)
					const first = yield* takeN(yield* store.subscribe([fixes]), 2)
					const saved: CursorToken = first[1]!.cursor
					yield* appendFix(login, 3, T0 + 3_000)
					const resumed = yield* takeN(yield* store.subscribe([fixes], { from: saved }), 1)
					expect(ns(resumed)).toEqual([3])
				})
			)
		)

		it.scopedLive("a cursor saved mid-backlog repeats, never skips", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					yield* appendFix(login, 2, T0 + 2_000)
					const first = yield* takeN(yield* store.subscribe([fixes]), 1)
					const resumed = yield* takeN(yield* store.subscribe([fixes], { from: first[0]!.cursor }), 1)
					// Sequence stores resume at 2; the KV store may repeat 1. Never past 2.
					expect(ns(resumed)[0]).toBeLessThanOrEqual(2)
				})
			)
		)

		it.scopedLive("an unreadable cursor replays from the beginning", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					yield* appendFix(login, 1, T0 + 1_000)
					const got = yield* takeN(yield* store.subscribe([fixes], { from: "garbage" as CursorToken }), 1)
					expect(ns(got)).toEqual([1])
				})
			)
		)

		it.scopedLive("until: completes at the end of the backlog when the event is already held", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					const login = yield* appendLogin(T0)
					const target = yield* appendFix(login, 1, T0 + 1_000)
					const all = yield* Stream.runCollect(yield* store.subscribe([fixes], { until: target })).pipe(
						Effect.timeout("3 seconds")
					)
					expect(ns(Chunk.toReadonlyArray(all))).toEqual([1])
				})
			)
		)

		it.scopedLive("until: completes when the named event arrives, even if it matches no filter", () =>
			run(
				Effect.gen(function* () {
					const store = yield* EventStore
					yield* appendLogin(T0)
					// Ids are content hashes, so an event's id is known before it's written.
					const targetId = hashEvent({ tag: "Login", payload: { device: "d2" }, occurredAt: at(T0 + 9_000), backlinks: {} })
					const stream = yield* store.subscribe([fixes], { from: "now", until: targetId })
					const done = yield* Effect.fork(Stream.runCollect(stream))
					yield* appendLogin(T0 + 9_000, "d2")
					const got = yield* Fiber.join(done).pipe(Effect.timeout("3 seconds"))
					expect(Chunk.size(got)).toBe(0)
				})
			)
		)
	})
```

**Step 2: Register the suite in each store's test file**, reusing the factories from B2:
- **KV:** `describeSubscribeContract("KV store", (registry) => KVStoreLayer(registry, { kv: makeMemoryListenableKV() }).pipe(Layer.provide(GetRandomValues.PseudoRandom)))`
- **Memory:** `describeSubscribeContract("in-memory store", (registry) => InMemoryStoreLayer(registry))`
- **SQLite:** `describeSubscribeContract("SQLite store", sqliteTestLayer)`
- **Postgres:** `describeSubscribeContract("Postgres store", postgresTestLayer("subscribe_contract_events"))`

**Step 3: Run it and watch it fail.**

Run: `pnpm vitest run -t "subscribe"`
Expected: every contract case fails with `subscribe is not implemented by the … store yet`. The old `subscribeFromSequence` tests still pass.

**Step 4: Commit.**

```bash
git add src/test/subscribeContract.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts src/test/PostgresGraphEventStore.test.ts src/test/SqliteGraphEventStore.test.ts
git commit -m "test(graph-eventstore): the subscribe contract, failing on every store" -- src/test/subscribeContract.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts src/test/PostgresGraphEventStore.test.ts src/test/SqliteGraphEventStore.test.ts
```

---

### Task C3: KV writer roles, per-writer counters and the instance id

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientKV.ts`
- Modify: `apps/observer/core/location/service.ts`
- Test: `packages/graph-eventstore/src/test/KVGraphEventStore.test.ts`

**Step 1: Write the failing tests** at the end of `KVGraphEventStore.test.ts`:

```ts
describe("KV writer stamps", () => {
	const layerOn = (kv: ListenableKV, writer?: string) =>
		KVStoreLayer(testRegistry, writer === undefined ? { kv } : { kv, writer }).pipe(Layer.provide(GetRandomValues.PseudoRandom))
	const appendAs = (kv: ListenableKV, writer: string, name: string) =>
		Effect.flatMap(EventStore, (s) =>
			s.append(DraftEventChain.create(testRegistry).addWithRef("u", { tag: "UserAccountCreated", payload: { name }, backlinks: {} }))
		).pipe(Effect.provide(layerOn(kv, writer)))

	it.effect("each writer role numbers its own events 1, 2, 3 in one shared KV", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			yield* appendAs(kv, "main", "a")
			yield* appendAs(kv, "headless", "b")
			yield* appendAs(kv, "main", "c")
			const stamps = kv
				.getAllKeys()
				.filter((k) => k.startsWith("ges:m:"))
				.map((k) => JSON.parse(Option.getOrThrow(kv.getString(k))) as { writer: string; n: number })
				.map((m) => `${m.writer}#${m.n}`)
				.sort()
			expect(stamps).toEqual(["headless#1", "main#1", "main#2"])
		})
	)

	it.effect("the instance id is minted once and shared by every layer on the KV", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			yield* Effect.provide(EventStore, layerOn(kv))
			const first = kv.getString("ges:instance")
			yield* Effect.provide(EventStore, layerOn(kv))
			expect(Option.isSome(first)).toBe(true)
			expect(kv.getString("ges:instance")).toEqual(first)
		})
	)
})
```

Run: `pnpm vitest run src/test/KVGraphEventStore.test.ts -t "writer stamps"`
Expected: FAIL.

**Step 2: Keys, stored shapes and options.** In `GraphEventStoreClientKV.ts`:

1. Under the key-layout constants (near line 73), add:
   ```ts
   // ges:w:<writer> is that writer role's last-used counter.
   // ges:instance is this store's identity, minted once and shared by every runtime.
   const WRITER_COUNTER_PREFIX = "ges:w:"
   const INSTANCE_KEY = "ges:instance"
   /** Records written before writer stamps existed. Always inside any backlog, never "after" a cursor. */
   const LEGACY_WRITER = "legacy"
   ```
2. Add to `interface StoredMeta`:
   ```ts
   	/**
   	 * Which runtime role wrote this event, and its place in that role's own
   	 * numbering. Local-only and never hashed, like `isSynced`. Together they
   	 * make a per-writer vector cursor: each role counts on its own, so the
   	 * main runtime and the headless task never coordinate.
   	 */
   	readonly writer?: string
   	readonly n?: number
   ```
3. Add to `KVStoreOptions`:
   ```ts
   	/**
   	 * This runtime's writer ROLE, not its run: one persisted counter per role,
   	 * so a restart continues the same numbering. Two live instances must never
   	 * share a role. Default `"main"`; the Expo headless task passes
   	 * `"headless"`.
   	 */
   	readonly writer?: string
   ```
4. Add `readonly writer: string` and `readonly n: number` to `interface IndexEntry`. In `toIndexEntry`, add `writer: meta.writer ?? LEGACY_WRITER,` and `n: meta.n ?? 0,`.

**Step 3: Mint the instance id and the counter in `make`.** Directly after `generateIds` is defined (near line 257), add:

```ts
		const writer = options?.writer ?? "main"

		/**
		 * Minted on first open, then read back. If two runtimes race to mint it,
		 * the write that lands last wins; the loser hasn't issued any tokens yet.
		 */
		const instanceId: string = yield* Option.match(kv.getString(INSTANCE_KEY), {
			onSome: (existing) => Effect.succeed(existing),
			onNone: () =>
				generateIds(1).pipe(
					Effect.map(([minted]) => {
						kv.set(INSTANCE_KEY, String(minted))
						return Option.getOrElse(kv.getString(INSTANCE_KEY), () => String(minted))
					})
				),
		})

		/**
		 * The next number in this role's sequence. The counter is written BEFORE
		 * the event, so a crash can leave a gap in the numbering but never reuse a
		 * number. Gaps are harmless, because cursors compare with `>`.
		 */
		const nextWriterSeq = (): number => {
			const key = `${WRITER_COUNTER_PREFIX}${writer}`
			const next = Option.match(kv.getString(key), { onNone: () => 1, onSome: (raw) => Number(raw) + 1 })
			kv.set(key, String(next))
			return next
		}
```

**Step 4: Stamp both write paths.**
- **`append`'s write phase** (near line 1386): after `if (kv.contains(metaKey(id))) continue`, add `const n = nextWriterSeq()`, and add `writer,` and `n,` to the `StoredMeta` literal.
- **`insertReplicatedEvent`** (near line 1012): inside its `Effect.try` block, add `const n = nextWriterSeq()` before `const meta: StoredMeta = {`, and add `writer,` and `n,` to that literal.

**Step 5: Name the headless role.** In `apps/observer/core/location/service.ts`, `headlessStoreLayer` (near line 56):

```ts
	KVStoreLayer(routeLabEventsRegistry, {
		kv: makeMmkvListenableKV(eventStoreKvId(userId)),
		// Its own counter: the main runtime and this task write the same file and
		// must never share a writer role.
		writer: 'headless',
	}).pipe(Layer.provide(GetRandomValues.PseudoRandom));
```

**Step 6: Run.**

Run: `pnpm vitest run src/test/KVGraphEventStore.test.ts`
Expected: the new tests pass, and every existing KV test passes. The subscribe contract cases still fail with the stub message.

**Step 7: Commit.**

```bash
git add src/GraphEventStoreClientKV.ts src/test/KVGraphEventStore.test.ts ../../apps/observer/core/location/service.ts
git commit -m "feat(graph-eventstore): KV events carry a per-role writer stamp; the store has an instance id" -- src/GraphEventStoreClientKV.ts src/test/KVGraphEventStore.test.ts ../../apps/observer/core/location/service.ts
```

---

### Task C4: KV `subscribe`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientKV.ts`
- Test: `packages/graph-eventstore/src/test/KVGraphEventStore.test.ts`

**Step 1: Add the cross-runtime test (it will fail)** at the end of `KVGraphEventStore.test.ts`:

```ts
describe("KV subscribe across runtimes", () => {
	it.scopedLive("delivers what another runtime writes, and resumes across writer roles", () =>
		Effect.gen(function* () {
			const kv = makeMemoryListenableKV()
			const layerAs = (writer: string) => KVStoreLayer(testRegistry, { kv, writer }).pipe(Layer.provide(GetRandomValues.PseudoRandom))
			const users = makeLineageEventFilter(testRegistry, "UserAccountCreated", { tracesTo: {} })
			const appendAs = (writer: string, name: string) =>
				Effect.flatMap(EventStore, (s) =>
					s.append(DraftEventChain.create(testRegistry).addWithRef("u", { tag: "UserAccountCreated", payload: { name }, backlinks: {} }))
				).pipe(Effect.provide(layerAs(writer)))

			const cursor = yield* Effect.gen(function* () {
				const reader = yield* EventStore
				const stream = yield* reader.subscribe([users], { from: "now" })
				yield* appendAs("headless", "from headless")
				const got = yield* Stream.runCollect(Stream.take(stream, 1)).pipe(Effect.timeout("3 seconds"))
				const delivered = Chunk.unsafeHead(got)
				expect(delivered.event.payload.name).toBe("from headless")
				return delivered.cursor
			}).pipe(Effect.provide(layerAs("main")))

			yield* appendAs("main", "while away")
			const resumed = yield* Effect.flatMap(EventStore, (reader) =>
				reader
					.subscribe([users], { from: cursor })
					.pipe(Effect.flatMap((s) => Stream.runCollect(Stream.take(s, 1))), Effect.timeout("3 seconds"))
			).pipe(Effect.provide(layerAs("main")))
			expect(Chunk.unsafeHead(resumed).event.payload.name).toBe("while away")
		})
	)
})
```

**Step 2: Publish arrivals from the index listener.**

1. Directly above `let index: Map<string, IndexEntry> | null = null` (near line 286), add:
   ```ts
   		/**
   		 * New events only, for `subscribe`. Published from the index listener,
   		 * the one place that can tell a new event from a rewrite: sync
   		 * bookkeeping rewrites the `m:` record of events the index already holds.
   		 */
   		const arrivals = yield* PubSub.unbounded<IndexEntry>()
   ```
2. Replace the listener in `ensureIndex` (near lines 316–320) with:
   ```ts
   			indexListener = kv.listen((changedKey) => {
   				if (!changedKey.startsWith(META_KEY_PREFIX)) return
   				const id = changedKey.slice(META_KEY_PREFIX.length)
   				// Checked BEFORE the upsert: an id the index already holds is a rewrite.
   				const isNew = !idx.has(id)
   				upsertIndexEntry(idx, changedKey)
   				const entry = idx.get(id)
   				if (isNew && entry !== undefined) {
   					Effect.runSync(PubSub.publish(arrivals, entry))
   				}
   			})
   ```
3. Change the finalizer (near line 330) to:
   ```ts
   		yield* Effect.addFinalizer(() =>
   			Effect.sync(() => {
   				indexListener?.remove()
   				indexListener = null
   				index = null
   			}).pipe(Effect.zipRight(PubSub.shutdown(arrivals)))
   		)
   ```

**Step 3: Causal order, with time as the tiebreak.** Directly below `byOccurredAtThenId`, add:

```ts
		/**
		 * Time order, except that an event never comes before its ancestors.
		 * Walks entries in (occurredAt, id) order and, before emitting one, emits
		 * its not-yet-emitted in-set ancestors, also in time order. With
		 * consistent clocks this IS time order; with a skewed clock it pulls the
		 * parent forward instead of delivering an orphan. `flatIds` is the
		 * transitive closure, so no graph walk is needed.
		 */
		const causalTimeOrder = (entries: ReadonlyArray<IndexEntry>): IndexEntry[] => {
			const byId = new Map(entries.map((e) => [e.id, e]))
			const emitted = new Set<string>()
			const out: IndexEntry[] = []
			const emit = (entry: IndexEntry): void => {
				if (emitted.has(entry.id)) return
				emitted.add(entry.id)
				entry.flatIds
					.flatMap((id) => {
						const ancestor = byId.get(id)
						return ancestor === undefined ? [] : [ancestor]
					})
					.sort(byOccurredAtThenId)
					.forEach(emit)
				out.push(entry)
			}
			;[...entries].sort(byOccurredAtThenId).forEach(emit)
			return out
		}
```

**Step 4: Cursor helpers.** Add these imports:

```ts
import { decodeCursor, encodeCursor } from "./Cursor.js"
import type { CursorToken, SubscribeFrom, SubscribeOptions } from "./Cursor.js"
```

Below `causalTimeOrder`, add:

```ts
		type Heads = Readonly<Record<string, number>>

		const headsOf = (entries: ReadonlyArray<IndexEntry>): Heads =>
			entries.reduce<Record<string, number>>((heads, e) => {
				if (e.n > (heads[e.writer] ?? 0)) heads[e.writer] = e.n
				return heads
			}, {})

		const kvCursor = (heads: Heads): CursorToken => encodeCursor({ v: 1, kind: "kv", instance: instanceId, heads: { ...heads } })

		/**
		 * Where a subscription starts: which held entries count as unseen, and
		 * which heads the backlog's cursors carry. A token from elsewhere, or an
		 * unreadable one, replays; it never skips.
		 */
		const resolveStart = (
			from: SubscribeFrom | undefined,
			snapshot: Heads
		): { readonly unseen: (e: IndexEntry) => boolean; readonly startHeads: Heads } => {
			if (from === undefined || from === "beginning") return { unseen: () => true, startHeads: {} }
			if (from === "now") return { unseen: () => false, startHeads: snapshot }
			return Option.match(decodeCursor(from), {
				onNone: () => ({ unseen: () => true, startHeads: {} }),
				onSome: (env) =>
					env.kind === "kv" && env.instance === instanceId
						? { unseen: (e: IndexEntry) => e.n > (env.heads[e.writer] ?? 0), startHeads: env.heads }
						: { unseen: () => true, startHeads: {} },
			})
		}
```

**Step 5: `subscribe`.** Add it after `queryCount`:

```ts
		const subscribe = (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>, options?: SubscribeOptions) =>
			Effect.gen(function* () {
				const idx = yield* Effect.try({ try: ensureIndex, catch: (e) => new PersistedStorageError({ cause: e }) })

				// Attach BEFORE the snapshot. A write after this point reaches the
				// queue; one before it is in the snapshot; one in between is in both,
				// and gets dropped from the tail by id.
				const tail = yield* PubSub.subscribe(arrivals)

				const snapshot = [...idx.values()]
				const snapshotHeads = headsOf(snapshot)
				const { unseen, startHeads } = resolveStart(options?.from, snapshotHeads)
				const matcher = filterMatcher(filters)
				const admits = (e: IndexEntry) =>
					matcher.admitsWithoutPayload({ tag: e.tag, occurredAt: e.occurredAt, ancestors: e.flatIds })
				const inSnapshot = new Set(snapshot.map((e) => e.id))
				const until = options?.until
				const untilHeld = until !== undefined && inSnapshot.has(until)

				const toNode = (entry: IndexEntry) =>
					Option.map(Option.fromNullable(materializeIfMatching(entry, matcher)), (stored) =>
						toLiveEventNode(eventRegistry, entry.id, stored.event, stored.meta)
					)

				// A causally ordered backlog isn't a per-writer prefix, so a
				// mid-backlog cursor carries the START position: resuming from it
				// repeats, never skips. The last delivered backlog event carries the
				// snapshot, because by then everything held has been passed.
				const startCursor = kvCursor(startHeads)
				const snapshotCursor = kvCursor(snapshotHeads)
				const backlog = Stream.fromIterable(causalTimeOrder(snapshot.filter((e) => unseen(e) && admits(e)))).pipe(
					Stream.filterMap(toNode),
					Stream.zipWithNext,
					Stream.map(([event, next]) => ({ event, cursor: Option.isNone(next) ? snapshotCursor : startCursor }))
				)

				// Arrivals come in each writer's own order, so advancing that writer's
				// head for each delivered event keeps the cut consistent.
				const queued = Stream.fromQueue(tail)
				const bounded = until === undefined ? queued : Stream.takeUntil(queued, (e: IndexEntry) => e.id === until)
				const live = untilHeld
					? Stream.empty
					: bounded.pipe(
							Stream.filter((e) => !inSnapshot.has(e.id) && admits(e)),
							Stream.filterMap((e) => Option.map(toNode(e), (event) => ({ entry: e, event }))),
							Stream.mapAccum(snapshotHeads, (heads, { entry, event }) => {
								const next: Heads = { ...heads, [entry.writer]: entry.n }
								return [next, { event, cursor: kvCursor(next) }] as const
							})
						)

				return Stream.concat(backlog, live)
			})
```

If `filterMatcher` isn't imported yet from B2, import it. In the returned object, replace the stub with:

```ts
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- registry generic narrowing requires cast
			subscribe: subscribe as any,
```

**Step 6: Run.**

Run: `pnpm vitest run src/test/KVGraphEventStore.test.ts`
Expected: every KV subscribe contract case, the cross-runtime case and all existing KV tests pass.

**Step 7: Commit.**

```bash
git add src/GraphEventStoreClientKV.ts src/test/KVGraphEventStore.test.ts
git commit -m "feat(graph-eventstore): KV subscribe with per-writer cursors" -- src/GraphEventStoreClientKV.ts src/test/KVGraphEventStore.test.ts
```

---

### Task C5: Memory, Postgres and SQLite `subscribe`

All three are sequence stores. Each delivered event's cursor is its own sequence number, and sequence order is causal. Imports for each file:

```ts
import { filterMatcher } from "./FilterMatch.js"
import { seqCursorFor, sequenceStart } from "./Cursor.js"
import type { SubscribeOptions } from "./Cursor.js"
```

**Step 1: Memory** (`GraphEventStoreClientMemory.ts`).

1. Directly after `generateIds` is defined (near line 287), add:
   ```ts
   		/** An ephemeral store, so a fresh identity per instance: tokens from a previous instance replay. */
   		const [instanceId] = yield* generateIds(1)
   ```
2. Directly after `subscribeToLatestSequence`, add:
   ```ts
   		const subscribe = <R extends Reg, T extends keyof R["events"] & string, Filters extends ReadonlyArray<LineageEventFilter<R, T>>>(
   			filters: Filters,
   			options?: SubscribeOptions
   		) =>
   			Effect.gen(function* () {
   				// Attach, THEN read the cutoff. At or below the cutoff comes from the
   				// backlog, above it from the queue: no gap, no overlap.
   				const dequeue = yield* TPubSub.subscribeScoped(pubsub)
   				const cutoff = yield* getLatestSequenceNumber
   				const start = sequenceStart(options?.from, String(instanceId), cutoff)
   				const cursorOf = seqCursorFor(String(instanceId))
   				const until = options?.until
   				const state = yield* STM.commit(TRef.get(stateRef))
   				const untilHeld = until !== undefined && HashMap.has(state.idToIndex, until)
   				// eslint-disable-next-line @typescript-eslint/no-explicit-any -- filter generic narrowing requires cast
   				const matcher = filterMatcher(filters as any)

   				const backlog = start >= cutoff ? Stream.empty : Stream.unwrap(queryStream(filters, cutoff, start + 1))

   				const notified = Stream.fromTQueue(dequeue).pipe(Stream.filter((n) => n.sequence_number > cutoff))
   				const bounded = until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
   				const live = untilHeld
   					? Stream.empty
   					: bounded.pipe(
   							Stream.mapEffect((n) =>
   								STM.commit(TRef.get(stateRef)).pipe(
   									Effect.map((s) => Option.flatMap(HashMap.get(s.idToIndex, n.id), (i) => Graph.getNode(s.graph, i)))
   								)
   							),
   							Stream.filterMap((node) => node),
   							Stream.filter((node) =>
   								matcher({
   									tag: node.tag,
   									occurredAt: DateTime.toEpochMillis(node.occurredAt),
   									payload: node.payload,
   									ancestors: node.flatIds,
   								})
   							),
   							Stream.map((node) => toLiveEventNode<Reg, TagsFromFilters<Reg, Filters>>(eventRegistry, node))
   						)

   				return Stream.concat(backlog, live).pipe(Stream.map((event) => ({ event, cursor: cursorOf(event.sequenceNumber) })))
   			})
   ```
3. In the returned object, replace the stub with `subscribe,`.

Run: `pnpm vitest run src/test/MemoryGraphEventStore.test.ts`
Expected: the memory subscribe contract passes.

**Step 2: Postgres** (`GraphEventStoreClientPostgres.ts`).

1. **Instance id.** In `make`'s init, directly after the `CREATE TABLE IF NOT EXISTS ${sql(schemaMetaTable)}` statement (near line 417), add:
   ```ts
   			// DML on the meta table, not DDL on the events table, so pg_trickle's
   			// block_source_ddl doesn't apply.
   			yield* sql`
   				INSERT INTO ${sql(schemaMetaTable)} (key, value)
   				VALUES ('instance_id', gen_random_uuid()::text)
   				ON CONFLICT (key) DO NOTHING
   			`.withoutTransform
   			const instanceId = yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.withoutTransform.pipe(
   				Effect.map((rows) => String(rows[0]?.value))
   			)
   ```
2. **Hoist the retry schedule.** Move `liveQueryRetrySchedule` out of `subscribeFromSequence` into `make` scope, so both methods can use it.
3. **Replace the stub** with the implementation below. It keeps the old method's structure (use `subscribeFromSequence` as the reference for logging and decoding), with these differences:
   ```ts
   				subscribe: (filters: ReadonlyArray<LineageEventFilter<SealedEventRegistry>>, options?: SubscribeOptions) =>
   					Effect.gen(function* () {
   						// Attach first, THEN read the cutoff: no gap, no overlap.
   						const notifications = yield* PubSub.subscribe(notificationPubSub)
   						const cutoff = yield* getLatestSequenceNumber
   						const start = sequenceStart(options?.from, instanceId, cutoff)
   						const cursorOf = seqCursorFor(instanceId)
   						const matcher = filterMatcher(filters)
   						const tags = [...new Set(filters.map((f) => f.eventTag))]
   						const until = options?.until
   						const untilHeld =
   							until !== undefined &&
   							(yield* sql`SELECT 1 FROM ${sql(table)} WHERE id = ${until} LIMIT 1`.pipe(
   								Effect.map((rows) => rows.length > 0),
   								Effect.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e }))
   							))

   						const decodeRow = (row: unknown) => decodeEntry(row).pipe(Effect.map((e) => toLiveEventNode(eventRegistry, e)))

   						// History by tag and sequence range only, matched in JS. This
   						// avoids the AND-of-predicates issue in queryStream (see its TODO).
   						const history =
   							start >= cutoff
   								? Stream.empty
   								: sql`
   										SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
   										FROM ${sql(table)}
   										WHERE sequence_number > ${start} AND sequence_number <= ${cutoff}
   										  AND tag IN ${sql.in(tags)}
   										ORDER BY sequence_number ASC
   									`.stream.pipe(Stream.mapEffect(decodeRow))

   						// Every store table in the database shares one LISTEN channel, so
   						// fetch the notified IDS from this table, never a sequence range:
   						// another table's numbers must not pull this table's rows in early
   						// and then deliver them twice.
   						const notified = Stream.fromQueue(notifications).pipe(Stream.filter((n) => n.sequence_number > cutoff))
   						const bounded = until === undefined ? notified : Stream.takeUntil(notified, (n) => n.id === until)
   						const live = untilHeld
   							? Stream.empty
   							: bounded.pipe(
   									Stream.groupedWithin(100, Duration.millis(200)),
   									Stream.mapEffect((chunk) =>
   										sql`
   											SELECT id, tag, payload, backlinks, flat_ids, sequence_number, occurred_at, persisted_at, synced_at
   											FROM ${sql(table)}
   											WHERE id IN ${sql.in(Chunk.toArray(chunk).map((n) => n.id))}
   											  AND sequence_number > ${cutoff}
   											ORDER BY sequence_number ASC
   										`.pipe(Effect.retry(liveQueryRetrySchedule))
   									),
   									Stream.flatMap((rows) => Stream.fromIterable(rows)),
   									Stream.mapEffect(decodeRow)
   								)

   						return Stream.concat(history, live).pipe(
   							Stream.mapError((e) => new PersistedStorageError({ message: describeSqlError(e), cause: e })),
   							Stream.filter((n) =>
   								matcher({
   									tag: n.tag,
   									occurredAt: DateTime.toEpochMillis(n.occurredAt),
   									payload: n.payload,
   									ancestors: n.ancestorClosure,
   								})
   							),
   							Stream.map((event) => ({ event, cursor: cursorOf(event.sequenceNumber) }))
   						)
   					}).pipe(Effect.withSpan("graph_eventstore.subscribe")),
   ```
   If `.stream` isn't available on this fragment, use the same streaming call the existing `queryStream` uses (`query.stream`). Cast the property with `as any` and the eslint comment, as the other stores do.

**Step 3: SQLite** (`GraphEventStoreClientSqlite.ts`). Same shape as Postgres, with these differences:
- **Instance id.** After `CREATE TABLE IF NOT EXISTS ${schemaMetaTable}` (near line 424), add:
  ```ts
  yield* sql`INSERT OR IGNORE INTO ${sql(schemaMetaTable)} (key, value) VALUES ('instance_id', lower(hex(randomblob(16))))`
  const instanceId = yield* sql`SELECT value FROM ${sql(schemaMetaTable)} WHERE key = 'instance_id'`.pipe(Effect.map((rows) => String(rows[0]?.value)))
  ```
- **Notifications** come from the in-process `notificationPubSub` (near line 313). Attach with `PubSub.subscribe(notificationPubSub)`, then read `getLatestSequenceNumber` (near line 751).
- **History.** SQLite doesn't stream. Run the same query through `sql.unsafe`, as the file's `queryStream` does. Inline the tags the same way: `tag IN (${tags.map((t) => `'${t}'`).join(", ")})`. Then decode with `parseJsonFields`, `decodeEntry` and `toLiveEventNode`, exactly as `queryStream` does.
- **Live.** Fetch the notified ids (`WHERE id IN (...)`, each id quoted the way the file quotes tags), plus `AND sequence_number > ${cutoff}`, and decode with the same pipeline.
- **`until` check:** `` sql`SELECT 1 FROM ${sql(table)} WHERE id = ${until} LIMIT 1` ``.
- Keep the old method's `activeSubscriptionsRef` registration and its debug logging.

**Step 4: Run.**

Run: `pnpm vitest run -t "subscribe"`, then `pnpm test`
Expected: the contract passes on all four stores (Postgres with the database up), and every existing test passes.

**Step 5: Commit.**

```bash
git add src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts
git commit -m "feat(graph-eventstore): subscribe on the memory, Postgres and SQLite stores" -- src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts
```

---

### Task C6: Move the server consumers over, then delete `subscribeFromSequence`

**Files:** `src/RelationalProjector.ts`, `packages/billing/src/BillingProjector.ts`, `src/GraphEventStoreClient.ts`, the four store files, `src/test/KVGraphEventStore.test.ts`, `src/test/MemoryGraphEventStore.test.ts`

Every old call takes an **inclusive** start (`sequence_number >= x`), while `sequenceCursor(s)` means "after `s`". So an inclusive start `x` becomes `sequenceCursor(x - 1)`. Import `sequenceCursor` from `./Cursor.js` in `RelationalProjector.ts`, and from `graph-eventstore/postgres` in billing.

| Site | Old call | New `from` |
|---|---|---|
| `RelationalProjector.ts` ~670 | `subscribeFromSequence(initialCheckpoint + 1, filters)` | `sequenceCursor(initialCheckpoint)` |
| `RelationalProjector.ts` ~753 (gap filler) | `subscribeFromSequence(gapFillerStartSequenceNumber, …)` = `currentCheckpoint + 1` | `sequenceCursor(currentCheckpoint)` |
| `RelationalProjector.ts` ~1602 (`FreeRelationalProjector`) | `subscribeFromSequence(initialCheckpoint, filters)` (re-delivers the checkpointed event) | `sequenceCursor(Math.max(0, initialCheckpoint - 1))` |
| `RelationalProjector.ts` ~1704 (its gap filler) | `subscribeFromSequence(gapFillerFromSequenceNumber, …)` = `currentCheckpoint + 1` | `sequenceCursor(currentCheckpoint)` |
| `BillingProjector.ts` ~99 | `subscribeFromSequence(startSequence, filters)`, where `startSequence` = last + 1, or 0 | `sequenceCursor(Math.max(0, startSequence - 1))` |

**Step 1: Rewrite each call.** The new method returns the stream directly, and its elements are `{ event, cursor }`. Map each element to `.event` so the rest of each loop stays unchanged. For example, at ~670:

```ts
			const subscription = (yield* store.subscribe(filters, { from: sequenceCursor(initialCheckpoint) })).pipe(
				Stream.map((delivered) => delivered.event)
			)
```

At ~1602, the old code also destructured `subscriptionBacklogSize` for the latch. Replace it with the same count the old method computed:

```ts
				// Preserves the previous behaviour, which re-delivered the checkpointed
				// event itself (an inclusive start).
				const subscription = (yield* store.subscribe(filters, {
					from: sequenceCursor(Math.max(0, initialCheckpoint - 1)),
				})).pipe(Stream.map((delivered) => delivered.event))
				const subscriptionBacklogSize = yield* store.queryCount(filters, undefined, initialCheckpoint)
```

Billing:

```ts
		const subscriptionStream = (yield* store.subscribe(filters, {
			from: sequenceCursor(Math.max(0, startSequence - 1)),
		})).pipe(Stream.map((delivered) => delivered.event))
```

Checkpoints still use `event.sequenceNumber`, so `projection_checkpoints`, the `pg_notify` payload and read-your-writes are all unchanged.

**Step 2: Delete `subscribeFromSequence`** from both tags, all four stores (including the memory, Postgres and SQLite implementations) and every reader projection. In tests, delete:
- the KV die-surface `expectSeqDie("subscribeFromSequence", …)` entry;
- the `describe("subscribe", …)` block in `MemoryGraphEventStore.test.ts` (~270–296), which the contract now covers.

Then check:

```bash
grep -rn "subscribeFromSequence" ../../packages ../../apps --include=*.ts | grep -v node_modules | grep -v /dist/
```

Expected: no hits.

**Step 3: Check every consumer.** Run `pnpm run typecheck && pnpm test && pnpm run build` here. Then run `pnpm run typecheck` in `packages/billing`, `packages/commands`, `apps/projectors-runner`, `apps/gql-api`, `apps/observer-write-api`, `apps/event-sync-server` and `apps/observer`.
Expected: exit 0. If a failure also happens on `main`, report it as pre-existing and leave it.

**Step 4: Commit.**

```bash
git add src/RelationalProjector.ts src/GraphEventStoreClient.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts ../billing/src/BillingProjector.ts
git commit -m "refactor: server projectors subscribe with sequence cursors; drop subscribeFromSequence" -- src/RelationalProjector.ts src/GraphEventStoreClient.ts src/GraphEventStoreClientKV.ts src/GraphEventStoreClientMemory.ts src/GraphEventStoreClientPostgres.ts src/GraphEventStoreClientSqlite.ts src/test/KVGraphEventStore.test.ts src/test/MemoryGraphEventStore.test.ts ../billing/src/BillingProjector.ts
```

---

## Phase D: Retire `EventStoreChanges`

### Task D1: `InMemoryProjector` refolds on arrivals, not on every write

**Why:** refolding on every `m:` write also refolds on sync bookkeeping. Refolding once per new event keeps today's semantics without that noise: it is still a full refold in `queryStream` order, so order-sensitive folds are unaffected. Incremental folding would change results for order-sensitive folds when events arrive late, so it stays out of scope.

**Files:**
- Modify: `packages/graph-eventstore/src/InMemoryProjector.ts`
- Test: `packages/graph-eventstore/src/test/InMemoryProjector.test.ts`

**Step 1: Write the failing test** inside the existing `describe("InMemoryProjector over the KV store", …)`:

```ts
	it.scopedLive("changes mode refolds on new events, not on sync bookkeeping", () =>
		Effect.gen(function* () {
			let handlerCalls = 0
			const counting = InMemoryProjector.for(registry)
				.events(["UserAccountCreated"])
				.withInitialState((): number => 0)
				.handle("UserAccountCreated", (n) =>
					Effect.sync(() => {
						handlerCalls++
						return n + 1
					})
				)
				.build()

			yield* appendUser("Alice")
			const ref = yield* counting.executeLive({ mode: "changes", debounce: "10 millis" })
			// Two initial folds over one event: before attaching and after.
			expect(handlerCalls).toBe(2)

			const bob = yield* appendUser("Bob")
			yield* Effect.sleep("200 millis")
			expect(yield* SubscriptionRef.get(ref)).toBe(2)
			const afterArrival = handlerCalls

			// A rewrite of Bob's metadata: must NOT refold.
			yield* Effect.flatMap(EventStore, (s) => s.markEventsSynced([bob.namedIds.user]))
			yield* Effect.sleep("200 millis")
			expect(handlerCalls).toBe(afterArrival)
		}).pipe(Effect.provide(storeLayer()))
	)
```

Run: `pnpm vitest run src/test/InMemoryProjector.test.ts`
Expected: FAIL. The last assertion sees one extra fold.

**Step 2: Re-implement the `changes` branch.** In `makeExecuteLive`, replace the whole `else if (strategy.mode === "changes") { … }` block with:

```ts
		} else if (strategy.mode === "changes") {
			// One refold per ARRIVAL: new events from any runtime, never rewrites.
			// Every tag, not just this projector's, because handlers may read other
			// events through the store, and the old signal covered every write.
			const everyTag = Object.keys(store.registry.events).map((tag) => makeLineageEventFilter(store.registry, tag))
			// Attach before the refold below, so a write landing between the
			// initial fold and here is still seen.
			const arrivals = yield* store.subscribe(everyTag, { from: "now" })
			yield* SubscriptionRef.set(ref, yield* execute)
			yield* Stream.runForEach(arrivals.pipe(Stream.debounce(strategy.debounce ?? "100 millis")), () => refold).pipe(forkSupervised)
		} else {
```

Then:
- Remove `import { EventStoreChanges } from "./EventStoreChanges.js"`.
- Remove `EventStoreChanges` from the `R` type of `BuiltInMemoryProjector.executeLive` (it becomes `EventStoreReader | Scope.Scope`) and of `makeExecuteLive`'s return (it becomes `R | EventStoreReader | Scope.Scope`).
- Update the `LiveStrategy` doc for `"changes"` to: `Re-project once per newly held event (any runtime; never on rewrites). The only mode for the KV store.`
- In the `executeLive` doc, add a `{ mode: "changes" }` bullet with the same wording.

If `makeLineageEventFilter(store.registry, tag)` rejects `tag: string`, cast the keys: `(Object.keys(store.registry.events) as Array<keyof typeof store.registry.events & string>)`.

**Step 3: Run.**

Run: `pnpm vitest run src/test/InMemoryProjector.test.ts && pnpm run typecheck`
Expected: PASS.

**Step 4: Commit.**

```bash
git add src/InMemoryProjector.ts src/test/InMemoryProjector.test.ts
git commit -m "feat(graph-eventstore): live in-memory projections refold on arrivals only" -- src/InMemoryProjector.ts src/test/InMemoryProjector.test.ts
```

---

### Task D2: Delete `EventStoreChanges`

**Files:**
- Delete: `packages/graph-eventstore/src/EventStoreChanges.ts`, `packages/graph-eventstore/src/test/EventStoreChanges.test.ts`
- Modify: `src/index.ts`, `src/GraphEventStoreClientKV.ts`, `src/GraphEventStoreClientMemory.ts`
- Modify: `apps/observer/core/session/atoms.ts`, `apps/observer/screens/diagnostics/EventStoreProbe.tsx`, `apps/observer/screens/diagnostics/EventStoreRaceScreen.tsx`

**Step 1: The package.**
- **`index.ts`:** delete the `export { EventStoreChanges, EventStoreChangesFromSequence } from "./EventStoreChanges.js"` block (lines 19–22).
- **KV:** delete `import { EventStoreChanges } from "./EventStoreChanges.js"`, the whole `KVChangesLayer` including its docblock (near lines 1474–1501), and the `KVChangesLayer(options.kv),` line in `KVStoreLayer`'s `Layer.mergeAll`.
- **Memory:**
  - Delete the `EventStoreChanges` import.
  - Delete the `changes` constant and its comment (near lines 1374–1388), and the `changes,` entry in the returned object.
  - Delete the `Layer.project(base, EventStore, EventStoreChanges, …)` entry and its comment in `InMemoryStoreLayer`.
  - Near line 440, reword the comment that mentions `EventStoreChanges` to say that live projections ride `subscribe`.
- Delete the two files.

Run: `pnpm run typecheck && pnpm test && pnpm run build`
Expected: exit 0.

**Step 2: Observer session atoms** (`apps/observer/core/session/atoms.ts`):
- Remove `type EventStoreChanges,` from the `graph-eventstore` import (line 8).
- Remove `| EventStoreChanges` and its comment from `EventStoreRuntimeServices` (lines 56–58).
- In the comment near line 244 that ends "…EventStoreChanges (and therefore live projectors) is built on.", change the ending to "…the store's `subscribe` (and therefore live projections) is built on.".

**Step 3: The probe** (`screens/diagnostics/EventStoreProbe.tsx`). Replace:

```ts
		const { changes } = yield* EventStoreChanges;
		const stream = yield* changes;
```

with:

```ts
		const store = yield* EventStoreReader;
		const everyTag = (Object.keys(routeLabEventsRegistry.events) as Array<keyof typeof routeLabEventsRegistry.events & string>).map((tag) =>
			makeLineageEventFilter(routeLabEventsRegistry, tag)
		);
		const stream = yield* store.subscribe(everyTag, { from: 'now' });
```

In the `graph-eventstore` import, replace `EventStoreChanges` with `EventStoreReader` (unless it's already there) and `makeLineageEventFilter`. Update the file's docstring lines that say "EventStoreChanges signal" or "Raw EventStoreChanges notifications" to say "arrivals (new events from `subscribe`)". The `notifications` counter keeps its name; change its comment to say it counts arrivals.

**Step 4: The race screen** (`screens/diagnostics/EventStoreRaceScreen.tsx`). It runs on its own `diagRuntime` over `InMemoryStoreLayer(diagRegistry)`, which provides `EventStoreReader`. In both RAW (near line 186) and MIRRORED (near line 214), replace the two `changes` lines with:

```ts
		const store = yield* EventStoreReader;
		const everyTag = (Object.keys(diagRegistry.events) as Array<keyof typeof diagRegistry.events & string>).map((tag) =>
			makeLineageEventFilter(diagRegistry, tag)
		);
		const stream = yield* store.subscribe(everyTag, { from: 'now' });
```

Adjust the imports as in Step 3. In the header comment, change "RAW — subscribes to EventStoreChanges and only counts" to "RAW — subscribes to arrivals and only counts". Leave STOCK unchanged.

**Step 5: Check.** Build `graph-eventstore` (see Conventions). Then, in `apps/observer`, run `pnpm run typecheck` and `pnpm exec oxlint core/session/atoms.ts screens/diagnostics/EventStoreProbe.tsx screens/diagnostics/EventStoreRaceScreen.tsx`. From the repo root, run:

```bash
grep -rn "EventStoreChanges\|KVChangesLayer" apps packages --include=*.ts --include=*.tsx | grep -v node_modules | grep -v /dist/
```

Expected: no type or lint errors in these files, and no grep hits.

**Step 6: Commit.**

```bash
# Deleted files are staged by path too (git add records the deletion).
git add packages/graph-eventstore/src/EventStoreChanges.ts packages/graph-eventstore/src/test/EventStoreChanges.test.ts packages/graph-eventstore/src/index.ts packages/graph-eventstore/src/GraphEventStoreClientKV.ts packages/graph-eventstore/src/GraphEventStoreClientMemory.ts apps/observer/core/session/atoms.ts apps/observer/screens/diagnostics/EventStoreProbe.tsx apps/observer/screens/diagnostics/EventStoreRaceScreen.tsx
git commit -m "refactor: retire EventStoreChanges; arrivals ride subscribe" -- packages/graph-eventstore/src/EventStoreChanges.ts packages/graph-eventstore/src/test/EventStoreChanges.test.ts packages/graph-eventstore/src/index.ts packages/graph-eventstore/src/GraphEventStoreClientKV.ts packages/graph-eventstore/src/GraphEventStoreClientMemory.ts apps/observer/core/session/atoms.ts apps/observer/screens/diagnostics/EventStoreProbe.tsx apps/observer/screens/diagnostics/EventStoreRaceScreen.tsx
```

---

## Phase E: Observer trace atoms

### Task E1: One `subscribe` per trace window

**Files:** Modify: `apps/observer/core/location/trace.ts` (the whole file)

Consumers keep their imports and types:
- `features/my-assignments/detail/CommuteView.tsx:78` and `features/frequency-survey/components/GeofenceMapModal.tsx:113` use `makeLiveTraceAtom`.
- `features/frequency-survey/components/ActivityLogModal.tsx:179` uses `makeTimestampedTraceAtom`.
- `screens/diagnostics/LocationTrackingTestScreen.tsx` uses both.

`core/location/index.ts` needs no change.

**Step 1: Replace the file with:**

```ts
import * as Atom from '@effect-atom/atom/Atom';
import * as Result from '@effect-atom/atom/Result';
import { type Chunk, DateTime, Effect, Stream } from 'effect';
import { EventStoreReader, makeLineageEventFilter } from 'graph-eventstore';
import { routeLabEventsRegistry } from '@routelab/events';
import { sessionEventStoreRuntime } from '@/core/session/atoms';

export interface TracePoint {
	readonly coord: readonly [number, number];
	readonly atMs: number;
}

const NO_POINTS: readonly TracePoint[] = [];

const inTimeOrder = (points: readonly TracePoint[]) =>
	points.every((point, i) => i === 0 || (points.at(i - 1)?.atMs ?? point.atMs) <= point.atMs);

/**
 * Fixes arrive in arrival order, which is almost always time order. A late
 * batch (one the OS held back) would draw the line backwards, so re-sort only
 * when that happens.
 */
const appendPoints = (trace: readonly TracePoint[], batch: Chunk.Chunk<TracePoint>): readonly TracePoint[] => {
	const next = [...trace, ...batch];
	return inTimeOrder(next) ? next : next.sort((a, b) => a.atMs - b.atMs);
};

/**
 * Location fixes in a half-open `[from, to)` window, as a growing trace.
 *
 * One store subscription covers history and what comes next: the backlog
 * replays what's held, then each fix the tracker appends (from this runtime or
 * the headless one) arrives as it's written. Fixes written while the app was in
 * the background show up as soon as they land. The window is on the filter, so
 * the store drops out-of-range fixes before reading any payload.
 *
 * The trace follows the TRACKER's cadence; the map puck still follows the
 * sensor through `liveLocationAtom`. Chunked, so the backlog lands in a single
 * update.
 */
const traceAtom = Atom.family((key: string) => {
	const [fromMs = '0', toMs = ''] = key.split(':');
	const fixes = makeLineageEventFilter(routeLabEventsRegistry, 'UserLocationCaptured', {
		tracesTo: {},
		occurredAt: {
			from: DateTime.unsafeMake(Number(fromMs)),
			...(toMs === '' ? {} : { to: DateTime.unsafeMake(Number(toMs)) }),
		},
	});

	return sessionEventStoreRuntime
		.atom(
			Stream.unwrapScoped(Effect.flatMap(EventStoreReader, (store) => store.subscribe([fixes], { from: 'beginning' }))).pipe(
				Stream.map(({ event }): TracePoint => {
					const [lng, lat] = event.payload.gps.coordinates;
					return { coord: [lng, lat] as const, atMs: DateTime.toEpochMillis(event.occurredAt) };
				}),
				Stream.chunks,
				Stream.scan(NO_POINTS, appendPoints)
			)
		)
		.pipe(Atom.withLabel(`trace(${key})`));
});

/** The same trace as bare coordinates, memoised per key so consumers get a stable atom. */
const coordsAtom = Atom.family((key: string) =>
	Atom.map(traceAtom(key), (result) =>
		Result.map(result, (points) => points.map((point): [number, number] => [point.coord[0], point.coord[1]]))
	).pipe(Atom.withLabel(`traceCoords(${key})`))
);

const keyOf = (startAfter: DateTime.Utc, endBefore?: DateTime.Utc) =>
	`${DateTime.toEpochMillis(startAfter)}:${endBefore === undefined ? '' : DateTime.toEpochMillis(endBefore)}`;

/** Timestamped trace since `startAfter`, for placing events where the FR stood. Live. */
export function makeTimestampedTraceAtom(startAfter: DateTime.Utc) {
	return traceAtom(keyOf(startAfter));
}

/** Nearest recorded position at-or-before `atMs`; earliest point as fallback. */
export const positionAt = (trace: readonly TracePoint[], atMs: number): readonly [number, number] | undefined => {
	if (trace.length === 0) return undefined;
	let best: TracePoint | undefined;
	for (const point of trace) {
		if (point.atMs > atMs) break;
		best = point;
	}
	return (best ?? trace[0]).coord;
};

/** Live trace for an ongoing session: the backlog since `startAfter`, then each new fix. */
export function makeLiveTraceAtom(startAfter: DateTime.Utc) {
	return coordsAtom(keyOf(startAfter));
}

/** Trace for a completed session, `[startAfter, endBefore)`. */
export function makeHistoricalTraceAtom(startAfter: DateTime.Utc, endBefore: DateTime.Utc) {
	return coordsAtom(keyOf(startAfter, endBefore));
}
```

Notes:
- `positionAt` is copied unchanged from the current file. It's plain array code with an early break, not Effect code.
- The payload is `{ gps: { coordinates: Position2D, … } }` (`packages/events/src/events.ts:370`), where `Position2D` is `[lng, lat]`.

**Step 2: Check.** Build `graph-eventstore` if needed. Then, in `apps/observer`, run `pnpm run typecheck` and `pnpm exec oxlint core/location/trace.ts`.
Expected: no errors in this file or its consumers. If `event.payload.gps` comes out untyped because the registry generic didn't narrow, narrow it the way `core/location/tracking-session.ts` narrows `queryStream` results. Never use `any`.

**Step 3: Commit.**

```bash
git add apps/observer/core/location/trace.ts
git commit -m "feat(observer): trace atoms subscribe to the store over a filter window" -- apps/observer/core/location/trace.ts
```

---

## Phase G: Short display aliases for event ids

**Decisions (made by the user, 2026-09-27):**
- **Alphabet:** 16 lowercase letters. Hex 0 maps to `z` through f to `k`, giving `zyxwvutsrqponmlk`, as Jujutsu does. Each letter carries 4 bits, so a shorter alias is always a prefix of a longer one.
- **Scope:** one entity kind within one project, or within one network model for network entities.
- **Collisions:** the first holder keeps its alias. A later entity that collides gets the shortest free longer prefix. Aliases never change.
- **No check letter:** users copy and paste ids.

**Parameters:**

| | Value |
|---|---|
| Source bits | id characters 5–16 (12 base32 characters = 60 bits). This skips the constant `bciq` header and the fifth character, which only carries 4 bits. |
| Default length | **7 letters for every kind** (28 bits) |
| Maximum length | 15 letters |
| Display | One unbroken token such as `pqsryyx`: a double-click selects all of it, and it pastes cleanly into URLs |

An alias can never be confused with a full id: full ids start with `b`, and `b` isn't in the alias alphabet.

**How the dashboard gets aliases without an N+1 of requests:**
- **Display:** compute `displayAlias(id, 7)` locally, and override it from one cached query of the *extended* aliases (the few longer than 7).
- **Copy:** fetch the confirmed alias for that one id at click time.
- **Links:** links the dashboard generates keep using full ids. URLs that users paste may contain either form.

### Task G1: `displayAlias`, with its own entry point

**Files:**
- Create: `packages/graph-eventstore/src/DisplayAlias.ts`, `packages/graph-eventstore/src/display-alias.ts`
- Modify: `packages/graph-eventstore/src/index.ts`, `packages/graph-eventstore/tsup.config.ts`, `packages/graph-eventstore/package.json`
- Test: `packages/graph-eventstore/src/test/DisplayAlias.test.ts`

**Step 1: Write the failing test.** The reference vectors below were computed independently in Python from `hashEvent`'s format.

```ts
import { describe, expect, it } from "vitest"

import { ALIAS_DEFAULT_LENGTH, ALIAS_MAX_LENGTH, displayAlias, isDisplayAlias } from "../DisplayAlias.js"

const VECTORS = [
	{ id: "bciqmvf4bclfbxpok7lbddm42epoe3j4g574bi7cook4ya54fv7xeroy", a7: "pqsryyx", a8: "pqsryyxn", a15: "pqsryyxnpyoomnp" },
	{ id: "bciqd4i7icyadswkkgoeu6zle4gytjc55piairvbmjlfxh3vo2woabhi", a7: "lxwlryt", a8: "lxwlrytz", a15: "lxwlrytzzwquqvp" },
	{ id: "bciqab7566bjm7q3w4524x642xdtjv2jiz2vbdsiq3i4d5jrjdu5yhma", a7: "zkkolkz", a8: "zkkolkzu", a15: "zkkolkzuxnknwst" },
] as const

describe("displayAlias", () => {
	it("matches the reference vectors", () => {
		VECTORS.forEach((v) => {
			expect(displayAlias(v.id, 7)).toBe(v.a7)
			expect(displayAlias(v.id, 8)).toBe(v.a8)
			expect(displayAlias(v.id, 15)).toBe(v.a15)
		})
	})

	it("a shorter alias is always a prefix of a longer one", () => {
		VECTORS.forEach((v) => {
			const full = displayAlias(v.id, ALIAS_MAX_LENGTH)
			Array.from({ length: ALIAS_MAX_LENGTH }, (_, i) => i + 1).forEach((k) => expect(full.startsWith(displayAlias(v.id, k))).toBe(true))
		})
	})

	it("rejects lengths outside 1..15", () => {
		expect(() => displayAlias(VECTORS[0].id, 0)).toThrow()
		expect(() => displayAlias(VECTORS[0].id, 16)).toThrow()
	})

	it("tells an alias from a full id", () => {
		expect(ALIAS_DEFAULT_LENGTH).toBe(7)
		expect(isDisplayAlias("pqsryyx")).toBe(true)
		expect(isDisplayAlias("pqsryyxnpyoomnp")).toBe(true)
		expect(isDisplayAlias(VECTORS[0].id)).toBe(false)
		expect(isDisplayAlias("pqsryy")).toBe(false) // shorter than any assigned alias
		expect(isDisplayAlias("pqsryya")).toBe(false) // `a` isn't in the alphabet
	})
})
```

Run: `pnpm vitest run src/test/DisplayAlias.test.ts`
Expected: FAIL, because the module is missing.

**Step 2: Implement `src/DisplayAlias.ts`.** It must have **no imports**, so it's safe to bundle into the browser.

```ts
/**
 * Short, user-facing aliases for content-addressed event ids.
 *
 * Identity stays the full 256-bit hash. An alias is a DISPLAY handle derived
 * from it, so every store and every offline device computes the same one.
 *
 * Alphabet: Jujutsu's "reverse hex" (hex 0 → z … f → k). Each letter is 4
 * bits, so a shorter alias is always a prefix of a longer one, and an alias can
 * grow one letter at a time without breaking the ones already shown. It never
 * contains `b`, so it can't be mistaken for a full id.
 *
 * Source bits: id characters 5–16 (12 base32 characters = 60 bits). Character
 * 0 is the multibase `b`; characters 1–3 encode the constant multihash header;
 * character 4 carries only 4 digest bits, and its top bit is always 0.
 *
 * Uniqueness is per SCOPE and decided by the hub (the display aliases
 * projector). This function gives the candidate alias at a given length;
 * `allocateAlias` picks the length.
 */

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567"
const ALPHABET = "zyxwvutsrqponmlk"

export const ALIAS_MAX_LENGTH = 15
export const ALIAS_DEFAULT_LENGTH = 7

const sourceBits = (eventId: string): bigint =>
	[...eventId.slice(5, 17)].reduce((acc, ch) => {
		const value = BASE32.indexOf(ch)
		if (value < 0) throw new Error(`not a content-addressed event id: ${eventId}`)
		return (acc << 5n) | BigInt(value)
	}, 0n)

export const displayAlias = (eventId: string, length: number): string => {
	if (!Number.isInteger(length) || length < 1 || length > ALIAS_MAX_LENGTH) {
		throw new Error(`alias length must be 1..${ALIAS_MAX_LENGTH}, got ${length}`)
	}
	const bits = sourceBits(eventId)
	return Array.from({ length }, (_, i) => ALPHABET.charAt(Number((bits >> BigInt(60 - 4 * (i + 1))) & 15n))).join("")
}

const ALIAS_PATTERN = new RegExp(`^[${ALPHABET}]{${ALIAS_DEFAULT_LENGTH},${ALIAS_MAX_LENGTH}}$`)

/** Whether a string is shaped like an alias. A full id starts with `b`, so it never matches. */
export const isDisplayAlias = (value: string): boolean => ALIAS_PATTERN.test(value)
```

The throws here signal programming errors, not domain failures. If lint rejects them, return `undefined` instead and update the tests.

**Step 3: Add a browser-safe entry point.**
- Create `src/display-alias.ts` containing `export * from "./DisplayAlias.js"`.
- In `tsup.config.ts`, add `"./src/display-alias.ts",` to `entry`.
- In `package.json` `exports`, add a `"./display-alias"` block that mirrors `"./kv"`: `"types": "./dist/display-alias.d.ts"`, `"import": "./dist/display-alias.js"`, `"require": "./dist/display-alias.cjs"`.
- In `src/index.ts`, add `export * from "./DisplayAlias.js"`.

**Step 4: Run and build.**

Run: `pnpm vitest run src/test/DisplayAlias.test.ts && pnpm run build && ls dist/display-alias.js`
Expected: the tests PASS and the file exists.

**Step 5: Commit.**

```bash
git add src/DisplayAlias.ts src/display-alias.ts src/index.ts src/test/DisplayAlias.test.ts tsup.config.ts package.json
git commit -m "feat(graph-eventstore): displayAlias, prefix-stable reverse-hex aliases" -- src/DisplayAlias.ts src/display-alias.ts src/index.ts src/test/DisplayAlias.test.ts tsup.config.ts package.json
```

---

### Task G2: Allocation, where the first holder keeps its alias

**Why this is correct:** an entity only ever gets an alias that no earlier entity in its scope holds, and assigned aliases never change. So an exact match can only return the original holder, and a new entity's shortest free prefix is always unique.

**Files:** Modify: `src/DisplayAlias.ts`, `src/test/DisplayAlias.test.ts`

**Step 1: Write the failing tests.** Append them to `DisplayAlias.test.ts`, and add `allocateAlias` to the import. The ids are synthetic; only characters 5–16 matter.

```ts
describe("allocateAlias", () => {
	// The first 30 source bits (characters 5–10) are shared, so the 7-letter aliases collide.
	const earlier = "bciqa" + "abcdef" + "ghijkl" + "a".repeat(39)
	const later = "bciqa" + "abcdef" + "zzzzzz" + "a".repeat(39)

	it("gives the first holder the default length", () => {
		expect(allocateAlias(earlier, () => false)).toBe(displayAlias(earlier, 7))
	})

	it("grows a later collider by one letter; the first holder keeps its alias", () => {
		expect(displayAlias(later, 7)).toBe(displayAlias(earlier, 7))
		const held = new Set([displayAlias(earlier, 7)])
		expect(allocateAlias(later, (a) => held.has(a))).toBe(displayAlias(later, 8))
	})

	it("fails loudly when every length is taken, instead of reusing an alias", () => {
		expect(() => allocateAlias(earlier, () => true)).toThrow()
	})
})
```

Run: `pnpm vitest run src/test/DisplayAlias.test.ts`
Expected: FAIL.

**Step 2: Implement.** Append to `DisplayAlias.ts`:

```ts
/**
 * The alias this entity gets in its scope: the shortest prefix of at least
 * `minLength` letters that no earlier entity holds. Aliases already handed out
 * never change, so an alias, once shown, keeps naming the same entity.
 *
 * `isHeld` must reflect everything assigned EARLIER in the same scope, in one
 * total order (the hub's sequence order). That is what makes the result
 * deterministic.
 */
export const allocateAlias = (eventId: string, isHeld: (alias: string) => boolean, minLength: number = ALIAS_DEFAULT_LENGTH): string => {
	const free = Array.from({ length: ALIAS_MAX_LENGTH - minLength + 1 }, (_, i) => displayAlias(eventId, minLength + i)).find(
		(candidate) => !isHeld(candidate)
	)
	if (free === undefined) throw new Error(`no free alias for ${eventId}: all 60 source bits collide`)
	return free
}
```

**Step 3: Run and commit.**

Run: `pnpm vitest run src/test/DisplayAlias.test.ts`
Expected: PASS.

```bash
git add src/DisplayAlias.ts src/test/DisplayAlias.test.ts
git commit -m "feat(graph-eventstore): allocateAlias, first holder keeps its alias" -- src/DisplayAlias.ts src/test/DisplayAlias.test.ts
```

---

### Task G3: List user-facing ids and their scopes (STOP for confirmation)

**Files:** Create: `apps/projectors-runner/src/display-aliases/scopes.ts`

**Step 1: The call sites we know about.** Check each one, and search for more.

| Call site | What it shortens |
|---|---|
| `apps/react-tanstarter/src/components/dispatch/planner/planner-panel.tsx:1137,1142` | scheduling refs (`refId(a.scheduling)`, orderings) |
| `…/dispatch/planner/coverage-details-dialog.tsx:229,259` | route ids |
| `…/counting-results/results-panel.tsx:102` | ids that fall back from a names map |
| `…/ops-day/survey-detail-panel.tsx:65` | ids that fall back from a names map |
| `…/scheme-assignments/store.ts:92` | segment ids |
| `…/snapper/survey-card.tsx:99` | survey id (`slice(-3)`) |
| `…/data-table/truncated-id.tsx` (`TruncatedId`, used in many columns) | whatever each column holds |
| Routes: `observer/$orgSlug/$projectSlug/data/counting-location.$locationId.tsx`, `…/plan/survey-day.$surveyId.tsx`, `…/frequency/survey.$surveyId.tsx` | ids in URL params |

Search for more with:

```bash
cd apps/react-tanstarter/src
grep -rn "\.slice(0, [0-9]*)\|\.slice(-[0-9]*)" --include=*.tsx --include=*.ts . | grep -iv "gql/graphql" | grep -i "id"
grep -rn "<TruncatedId" --include=*.tsx . | wc -l
```

**Step 2: Find each id's creation event, then decide its scope.** Trace each GraphQL field back to its projection and to the event that creates the entity, and confirm the tag in `packages/events/src/events.ts`. The scope is the project creation tag for project-scoped entities, and the network-model creation tag for routes and segments. Then write the table:

```ts
import type { routeLabEventsRegistry } from '@routelab/events';

type Tag = keyof typeof routeLabEventsRegistry.events & string;

/**
 * Entity kinds that get a display alias, and the ancestor that scopes them. An
 * entity's scope is whichever of its ancestors has one of `scopeTags`. Each tag
 * appears in at most one row, so each entity has exactly one alias.
 */
export interface AliasScope {
	readonly kind: string;
	readonly entityTags: ReadonlyArray<Tag>;
	readonly scopeTags: ReadonlyArray<Tag>;
}

export const ALIAS_SCOPES: ReadonlyArray<AliasScope> = [
	// One row per kind, filled in from Step 2.
];
```

**Step 3: STOP.** Show the user the filled table and wait for confirmation before Task G4. How entities are scoped is a product decision.

**Step 4: Commit** once confirmed:

```bash
git add apps/projectors-runner/src/display-aliases/scopes.ts
git commit -m "feat(projectors): inventory of user-facing ids and their alias scopes" -- apps/projectors-runner/src/display-aliases/scopes.ts
```

---

### Task G4: The hub assigns aliases

**Why a relational projector and not pg_trickle:** assignment depends on order, because the first holder in sequence order wins. That's an imperative allocation over a total order, not a declarative view. With A1's lock in place, sequence order equals commit order, so a replay assigns exactly the same aliases.

**Files:**
- Create: `apps/projectors-runner/src/DisplayAliasesProjector.ts`
- Modify: `apps/projectors-runner/src/index.ts` (import it and add it to the `projectors` array near line 116)

**Step 1: Write the projector.** Model it on `OnboardSurveyValidationsProjector.ts`. The builder is typed per tag, so write one `.handle` for each tag in `ALIAS_SCOPES`.

```ts
import { routeLabEventsRegistry } from '@routelab/events';
import { Effect } from 'effect';
import { ALIAS_DEFAULT_LENGTH, allocateAlias, displayAlias, RelationalProjector } from 'graph-eventstore';
import type { SqlClient } from '@effect/sql';
import { resolveOrgContext } from './resolveOrgId.js';

/**
 * Display aliases: short, user-facing names for event ids, unique per (scope,
 * kind). The first holder of an alias keeps it; a later entity that collides
 * gets the shortest free longer prefix. Rows are never updated, so an alias,
 * once shown, keeps naming the same entity. See DisplayAlias.ts.
 */
const registerScope = (event: { readonly id: string }, _sql: SqlClient.SqlClient, schemaSql: SqlClient.SqlClient) =>
	Effect.asVoid(schemaSql`INSERT INTO scopes (scope_id) VALUES (${event.id}) ON CONFLICT DO NOTHING`);

const assignAlias =
	(kind: string) =>
	(event: { readonly id: string; readonly ancestorClosure: ReadonlyArray<string> }, _sql: SqlClient.SqlClient, schemaSql: SqlClient.SqlClient) =>
		Effect.gen(function* () {
			if (event.ancestorClosure.length === 0) {
				return yield* Effect.logWarning(`display alias: ${kind} ${event.id} has no ancestors, skipped`);
			}
			const scopes = yield* schemaSql<{ scope_id: string }>`
				SELECT scope_id FROM scopes WHERE scope_id IN ${schemaSql.in([...event.ancestorClosure])}`;
			if (scopes.length !== 1) {
				return yield* Effect.logWarning(`display alias: ${kind} ${event.id} has ${scopes.length} scopes, expected 1; skipped`);
			}
			const scopeId = scopes[0]!.scope_id;
			const prefix = displayAlias(event.id, ALIAS_DEFAULT_LENGTH);
			// Alias letters are k–z, so LIKE has no wildcards to escape.
			const held = yield* schemaSql<{ alias: string }>`
				SELECT alias FROM aliases WHERE scope_id = ${scopeId} AND kind = ${kind} AND alias LIKE ${`${prefix}%`}`;
			const heldSet = new Set(held.map((r) => r.alias));
			const alias = allocateAlias(event.id, (a) => heldSet.has(a));
			yield* schemaSql`
				INSERT INTO aliases (scope_id, kind, alias, event_id)
				VALUES (${scopeId}, ${kind}, ${alias}, ${event.id})
				ON CONFLICT (event_id) DO NOTHING`;
		});

export const displayAliasesProjector = RelationalProjector.for(routeLabEventsRegistry)
	.withId('display_aliases')
	.withName('Display Aliases Projector')
	.withSchema('display_aliases')
	.description('Short, stable, user-facing aliases for event ids: first holder keeps it.')
	.withWideEventContext(resolveOrgContext)
	.events([
		// Every scopeTag and entityTag from display-aliases/scopes.ts.
	])
	.setup((_sql, schemaSql) =>
		Effect.gen(function* () {
			yield* schemaSql`
				CREATE TABLE IF NOT EXISTS aliases (
					scope_id TEXT NOT NULL,
					kind     TEXT NOT NULL,
					alias    TEXT NOT NULL,
					event_id TEXT NOT NULL UNIQUE,
					extended BOOLEAN GENERATED ALWAYS AS (length(alias) > 7) STORED,
					PRIMARY KEY (scope_id, kind, alias)
				)`;
			// @name keeps the GraphQL type distinct: "aliases" is a generic table
			// name, and Postgraphile names types by table, ignoring the schema.
			yield* schemaSql`COMMENT ON TABLE aliases IS E'@name displayAlias\nShort user-facing alias per event id, unique per (scope, kind). First holder keeps it; never updated.'`;
			yield* schemaSql`CREATE INDEX IF NOT EXISTS idx_aliases_extended ON aliases(event_id) WHERE extended`;
			yield* schemaSql`CREATE TABLE IF NOT EXISTS scopes (scope_id TEXT PRIMARY KEY)`;
			yield* schemaSql`COMMENT ON TABLE scopes IS E'@omit'`;
		})
	)
	// One per scope tag:  .handle('<ScopeTag>', registerScope)
	// One per entity tag: .handle('<EntityTag>', assignAlias('<kind>'))
	.build();
```

Notes:
- Fill `.events([...])` and the `.handle` calls from the confirmed `ALIAS_SCOPES` table.
- The generated column hard-codes `7` because it has to be a constant. It equals `ALIAS_DEFAULT_LENGTH`.
- Scope creation events are ancestors of their entities, and the subscription is causal, so every scope is registered before any of its entities.
- If `withWideEventContext(resolveOrgContext)` doesn't typecheck for these tags, drop it. It only feeds telemetry.

**Step 2: Register it.** In `apps/projectors-runner/src/index.ts`, import `displayAliasesProjector` and add it to the `projectors` array.

**Step 3: Check.** Build `graph-eventstore`, then run `pnpm run typecheck` in `apps/projectors-runner`.
Expected: exit 0. Don't start the runner yourself; give the user the command to run it locally.

**Step 4: Commit.**

```bash
git add apps/projectors-runner/src/DisplayAliasesProjector.ts apps/projectors-runner/src/index.ts
git commit -m "feat(projectors): hub assigns display aliases, first holder keeps it" -- apps/projectors-runner/src/DisplayAliasesProjector.ts apps/projectors-runner/src/index.ts
```

---

### Task G5: Serve aliases through GraphQL

**Files:** Modify: `apps/gql-api/index.ts`, `apps/gql-api/export-schema.ts`

**Step 1: Add the schema.** Add `"display_aliases",` to the imperative section of the schema list in `apps/gql-api/index.ts` (the array starting near line 178, after `"frequency_survey_validations",`). Add it **also** to the mirror list in `apps/gql-api/export-schema.ts` (near line 32). Do **not** add it to `consistencySchemas`: aliases don't need read-your-writes, because the dashboard computes one locally.

**Step 2: Regenerate the schema (STOP and ask the user).** `apps/gql-api/schema.graphql` is written by the *running* gql-api dev server. **Never** run `pnpm run export-schema`. Ask the user to restart their gql-api dev server, after projectors-runner has created the `display_aliases` schema (it does so on start). Wait for them. Then confirm these fields exist in `schema.graphql`:
- `displayAliases(`: a connection with `filter` and `condition`.
- `displayAliasByScopeIdAndKindAndAlias(scopeId: String!, kind: String!, alias: String!)`
- `displayAliasByEventId(eventId: String!)`

These names follow the schema's existing inflection; compare `projectMembershipByProjectIdAndInviteeId` and `onboardSurveyValidationBySurveyId`. If the real names differ, use them in G6.

**What this deliberately doesn't do:**
- **No Postgraphile plugin, and no change to the `…ById` fields.** Those fields have no scope argument, and an alias is only unique within its scope.
- **No prefix matching.** An alias isn't a text prefix of the id; it re-encodes characters 5–16 into a different alphabet.
- **No alias column in each projection.** Projections must not read other schemas, and alias allocation depends on order.

**Step 3: Commit.**

```bash
git add apps/gql-api/index.ts apps/gql-api/export-schema.ts apps/gql-api/schema.graphql
git commit -m "feat(gql-api): expose display aliases" -- apps/gql-api/index.ts apps/gql-api/export-schema.ts apps/gql-api/schema.graphql
```

---

### Task G6: Dashboard: show aliases, copy them, and accept them in URLs

**Files:**
- Modify: `apps/react-tanstarter/src/lib/graphql/queries.ts`, `apps/react-tanstarter/src/lib/graphql/query-atoms.ts`
- Create: `apps/react-tanstarter/src/lib/display-alias/atoms.ts`, `apps/react-tanstarter/src/components/display-id.tsx`
- Modify: `apps/react-tanstarter/src/components/data-table/truncated-id.tsx`, every call site in G3's table, and the three routes

**Step 1: Queries.** Append to `queries.ts`:

```ts
export const extendedDisplayAliases = graphql(`
	query extendedDisplayAliases {
		displayAliases(condition: { extended: true }) {
			nodes {
				eventId
				alias
			}
		}
	}
`)

export const displayAliasByEventId = graphql(`
	query displayAliasByEventId($eventId: String!) {
		displayAliasByEventId(eventId: $eventId) {
			alias
		}
	}
`)

export const eventIdByDisplayAlias = graphql(`
	query eventIdByDisplayAlias($scopeId: String!, $kind: String!, $alias: String!) {
		displayAliasByScopeIdAndKindAndAlias(scopeId: $scopeId, kind: $kind, alias: $alias) {
			eventId
		}
	}
`)
```

Run `pnpm run codegen` in `apps/react-tanstarter`; it reads `../gql-api/schema.graphql`. Then import the documents into `query-atoms.ts` and add these to `queryAtoms`:

```ts
	extendedDisplayAliases: makeQueryAtom('extendedDisplayAliases', extendedDisplayAliases, { skipSeq: true, idleTTL: '10 minutes' }),
	eventIdByDisplayAlias: makeQueryAtom('eventIdByDisplayAlias', eventIdByDisplayAlias, { skipSeq: true }),
```

**Step 2: Create `src/lib/display-alias/atoms.ts`.**

```ts
import { Atom } from '@effect-atom/atom';
import { Data, Effect, HashMap, Option } from 'effect';
import { ALIAS_DEFAULT_LENGTH, displayAlias, isDisplayAlias } from 'graph-eventstore/display-alias';

import { queryAtoms } from '~/lib/graphql/query-atoms';
import { displayAliasByEventId } from '~/lib/graphql/queries';
import { runQuery } from '~/lib/graphql/runtime';

/**
 * The aliases that grew past the default length. There are few: about 1 in
 * 100,000 new entities collides. Every other alias equals
 * `displayAlias(id, 7)`, so the dashboard computes those locally and needs no
 * request per row.
 */
export const extendedAliasesAtom = Atom.make((get) =>
	get
		.result(queryAtoms.extendedDisplayAliases(Data.struct({})))
		.pipe(Effect.map((data) => HashMap.fromIterable((data.displayAliases?.nodes ?? []).map((n) => [n.eventId, n.alias] as const))))
);

/** What to SHOW for an id. */
export const shownAlias = (eventId: string, extended: HashMap.HashMap<string, string>): string =>
	Option.getOrElse(HashMap.get(extended, eventId), () => displayAlias(eventId, ALIAS_DEFAULT_LENGTH));

/**
 * What to COPY: the hub's confirmed alias. It is fetched at click time, so a
 * brand-new entity can never be copied under a colliding alias. Until the
 * projector assigns one, it falls back to the full id, which is always safe.
 */
export const confirmedAlias = (eventId: string): Promise<string> =>
	runQuery(displayAliasByEventId, { eventId }).then((r) => r.displayAliasByEventId?.alias ?? eventId);

/**
 * A route param that may be an alias (pasted URL) or a full id (anything the
 * dashboard generates). Resolves to the full id. The key is a `Data.struct`, so
 * the family key compares by value.
 */
export const resolvedIdAtom = Atom.family((key: { readonly scopeId: string; readonly kind: string; readonly param: string }) =>
	Atom.make((get) =>
		isDisplayAlias(key.param)
			? get
					.result(queryAtoms.eventIdByDisplayAlias(Data.struct({ scopeId: key.scopeId, kind: key.kind, alias: key.param })))
					.pipe(Effect.map((r) => r.displayAliasByScopeIdAndKindAndAlias?.eventId ?? key.param))
			: Effect.succeed(key.param)
	)
);
```

If `Atom.make` with `get.result` requires a runtime in this codebase, build these with `graphqlRuntime.atom(Effect.fnUntraced(function* (get) { … }))` instead, following `makeQueryAtom` in `query-atoms.ts`.

**Step 3: Create `src/components/display-id.tsx`.** It renders a monospace token from `shownAlias`, with the full id in a tooltip and a copy button. Use `TruncatedId`'s layout (tooltip, copy icon, toast), with these differences:
- Read `extendedAliasesAtom` with `useAtomValue` and render with `Result.builder`. On success, use `shownAlias(id, map)`. While it's initial, or on failure, use `displayAlias(id, 7)` in a muted style.
- The copy button awaits `confirmedAlias(id)` and writes **that** to the clipboard. The toast shows the same value.
- Props: `{ id: string | null | undefined; className?: string }`. A null id renders `—`, as `TruncatedId` does.

Then change `TruncatedId` to render `<DisplayId>` when `id` looks like an event id (`/^b[a-z2-7]{50,}$/`). For anything else (numbers, UUIDs, other strings), keep its current behaviour.

**Step 4: Replace the `slice()` call sites** from G3. Use `<DisplayId id={…} />`, or `shownAlias(id, extended)` where a plain string is needed, such as inside a sentence.

**Step 5: Routes accept an alias.** In each of the three routes:
- Read the param with `Route.useParams()` and the project id with `Route.useRouteContext()`. `projectId` comes from the `$projectSlug` route's `beforeLoad`.
- Call `resolvedIdAtom(Data.struct({ scopeId: projectId, kind: '<kind from G3>', param }))` and use the resolved id wherever the raw param was used.
- For network-scoped kinds, pass the network model id as `scopeId` instead of the project id. G3's table says which kinds those are.
- Links the dashboard generates keep using full ids.

**Step 6: Check.** Build `graph-eventstore`. Then, in `apps/react-tanstarter`, run `pnpm run typecheck` and lint the changed files.
Expected: no new errors.

**Step 7: Commit.**

```bash
git add apps/react-tanstarter/src/lib/graphql/queries.ts apps/react-tanstarter/src/lib/graphql/query-atoms.ts apps/react-tanstarter/src/lib/display-alias/atoms.ts apps/react-tanstarter/src/components/display-id.tsx apps/react-tanstarter/src/components/data-table/truncated-id.tsx apps/react-tanstarter/src/gql/gql.ts apps/react-tanstarter/src/gql/graphql.ts <every call-site and route file you changed in Steps 4-5, listed explicitly>
git commit -m "feat(dashboard): short display ids, copyable and usable in URLs" -- apps/react-tanstarter/src/lib/graphql/queries.ts apps/react-tanstarter/src/lib/graphql/query-atoms.ts apps/react-tanstarter/src/lib/display-alias/atoms.ts apps/react-tanstarter/src/components/display-id.tsx apps/react-tanstarter/src/components/data-table/truncated-id.tsx apps/react-tanstarter/src/gql/gql.ts apps/react-tanstarter/src/gql/graphql.ts <every call-site and route file you changed in Steps 4-5, listed explicitly>
```

---

## Phase F: Wrap-up

### Task F1: Full verification

Run these and report the exact results:
- In `packages/graph-eventstore`: `pnpm run typecheck && pnpm test && pnpm run build`
- `pnpm run typecheck` in `packages/billing`, `packages/commands`, `apps/projectors-runner`, `apps/gql-api`, `apps/observer-write-api`, `apps/event-sync-server`, `apps/observer` and `apps/react-tanstarter`.

Before attributing any failure to this branch, check whether it also happens on `main`.

### Task F2: Manual verification (for the user)

List these in the hand-off, but don't run them:
1. **Dashboard read-your-writes:** a mutation followed by an immediate read still shows the new data.
2. **Projector restart:** restart `projectors-runner` mid-stream. Checkpoints resume with no replay and no skip (watch the `lag` gauge).
3. **Concurrent commands:** two rapid identical creates (for example, the same zone name) give one success and one conflict.
4. **Commute view in the background:** background the app mid-commute, then return. The trace includes the time spent in the background, without remounting the screen.
5. **Project picker badge:** start offline (the cache badge shows), then go online. The badge clears within about 45 seconds without reopening the picker.
6. **Live projections:** survey screens update as before, and syncing (marking events synced) no longer causes visible refolds.
7. **Training mode:** map screens in practice mode don't error. This exercises the memory store's `subscribe`.
8. **Diagnostics:** the event store probe and the race screen show arrival counts.
9. **Display ids:** the planner, coverage, results and ops-day panels show 7-letter ids such as `pqsryyx`. Copying one and pasting it into a route URL opens the same entity. The tooltip shows the full id.

### Task F3: Update the design doc

In the "Event store subscriptions & cursors (WIP)" doc, change the status summary to say what shipped, and record these deviations from the original design:
- The window lives on the filter.
- Relational checkpoints stay integers, via `sequenceCursor`.
- Postgres safety comes from the advisory lock.
- Display aliases use one default length, 7.

Also list what stayed out of scope.

---

## Out of scope

- Relational checkpoints as `TEXT` tokens, or any change to the read-your-writes protocol.
- Retiring `queryStream`'s sequence parameters.
- Driving the my-assignments lists from arrivals.
- Carrying filter windows in replication scopes (the wire format and descriptor keys).
- Fixing Postgres `queryStream`'s AND-of-predicates across filters. It's marked `TODO(pre-existing)` in B2.
- Incremental (non-refold) live projections.
- Display aliases in the mobile app. `displayAlias` is available there, but the device shows no ids today.
- A SQL version of `displayAlias`. Nothing needs it yet.
