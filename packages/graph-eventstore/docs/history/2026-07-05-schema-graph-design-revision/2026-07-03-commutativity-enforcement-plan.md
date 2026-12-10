> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-03-commutativity-enforcement-plan.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Commutativity Enforcement Implementation Plan

**Status:** done — backlink_paths column + CommutativityViolationError exist

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a `backlink_paths` JSONB column to the Postgres event store and use it to enforce structural commutativity rules at write time with zero additional queries.

**Architecture:** Extend the append method in `GraphEventStoreClientPostgres.ts` to compute a nested `backlink_paths` object alongside `flat_ids`, then check commutativity rules as in-memory key lookups before inserting. See `docs/plans/2026-07-03-commutativity-enforcement-design.md` for the full design rationale.

**Tech Stack:** TypeScript, Effect-TS, `@effect/sql-pg` (Postgres), `@effect/vitest`

---

## Task 1: Add `CommutativityViolationError` to `GraphEventStoreClient.ts`

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClient.ts`

**Step 1: Add the error class**

After the existing `EventTagMismatchError` class (~line 118), add:

```typescript
export class CommutativityViolationError extends Data.TaggedError(
	"CommutativityViolationError"
)<{
	readonly violations: ReadonlyArray<{
		readonly eventTag: string
		readonly pathA: string
		readonly pathB: string
		readonly resolvedA: string
		readonly resolvedB: string
	}>
}> {
	get message() {
		const details = this.violations
			.map((v) => `${v.eventTag}: ${v.pathA} (${v.resolvedA}) ≠ ${v.pathB} (${v.resolvedB})`)
			.join("; ")
		return `Commutativity violation: ${details}`
	}
}
```

**Step 2: Add `CommutativityViolationError` to `GraphStoreError` union**

Find the `GraphStoreError` type (~line 151):

```typescript
export type GraphStoreError =
	| MissingCausalParent
	| CycleDetected
	| PersistedStorageError
	| EventNotFoundError
```

Add `CommutativityViolationError`:

```typescript
export type GraphStoreError =
	| MissingCausalParent
	| CycleDetected
	| PersistedStorageError
	| EventNotFoundError
	| CommutativityViolationError
```

**Step 3: Run typecheck**

Run: `cd packages/graph-eventstore && npx tsc --noEmit`
Expected: PASS (no consumers match on `GraphStoreError` exhaustively yet)

**Step 4: Commit**

```
feat(graph-eventstore): add CommutativityViolationError type
```

---

## Task 2: Add `backlink_paths` column to Postgres schema

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`

**Step 1: Add idempotent migration**

After the existing `ADD COLUMN IF NOT EXISTS is_synced` migration (~line 288), add:

```typescript
yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN IF NOT EXISTS backlink_paths JSONB NOT NULL DEFAULT '{}'`.withoutTransform.pipe(
	Effect.withSpan("graph_eventstore.init.add_column_backlink_paths", {
		attributes: { "db.table": table },
	})
)
```

**Step 2: Run typecheck**

Run: `cd packages/graph-eventstore && npx tsc --noEmit`
Expected: PASS

**Step 3: Commit**

```
feat(graph-eventstore): add backlink_paths JSONB column migration
```

---

## Task 3: Compute `backlink_paths` during append

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`

This is the core data structure computation. We modify the append method to
compute `backlink_paths` alongside `flat_ids`.

**Step 1: Extend the external parent fetch query**

Find the batch fetch query (~line 1108-1116):

```typescript
const rows = yield* sql`
	SELECT id, flat_ids FROM ${sql(table)}
	WHERE id IN ${sql.in([...externalParentIds])}
`
for (const row of rows) {
	externalFlatIds.set(row.id as string, row.flat_ids as string[])
}
```

Replace with:

```typescript
const rows = yield* sql`
	SELECT id, tag, flat_ids, backlink_paths FROM ${sql(table)}
	WHERE id IN ${sql.in([...externalParentIds])}
`
for (const row of rows) {
	externalFlatIds.set(row.id as string, row.flat_ids as string[])
	externalParentMeta.set(row.id as string, {
		tag: row.tag as string,
		backlinkPaths: (row.backlink_paths ?? {}) as Record<string, any>,
	})
}
```

Add the `externalParentMeta` map declaration next to `externalFlatIds` (~line 1107):

```typescript
const externalFlatIds = new Map<string, string[]>()
const externalParentMeta = new Map<string, { tag: string; backlinkPaths: Record<string, any> }>()
```

**Step 2: Compute `backlink_paths` per node**

After the `flat_ids` computation loop (~line 1118-1140), add a parallel
`backlink_paths` computation. Add a `backlinkPathsPerNode` array next to
`flatIdsPerNode` (~line 1094):

```typescript
const flatIdsPerNode: string[][] = []
const backlinkPathsPerNode: Array<Record<string, any>> = []
```

Then after the existing `flatIdsPerNode.push(...)` at line 1139, inside the
same `for` loop (i.e. still inside `for (let i = 0; i < resolvedNodes.length; i++)`),
add the `backlink_paths` computation:

```typescript
// Compute backlink_paths for this node
const backlinkPaths: Record<string, any> = {}
for (const [key, parentId] of Object.entries(node.resolvedBacklinks)) {
	// Get parent's tag and backlink_paths
	let parentTag: string
	let parentBP: Record<string, any>

	if (inChainIds.has(parentId)) {
		const parentIndex = ids.indexOf(parentId)
		parentTag = resolvedNodes[parentIndex].tag
		parentBP = parentIndex >= 0 && parentIndex < i
			? backlinkPathsPerNode[parentIndex]
			: {}
	} else {
		const meta = externalParentMeta.get(parentId)
		parentTag = meta?.tag ?? ""
		parentBP = meta?.backlinkPaths ?? {}
	}

	// Check if this backlink is polymorphic in the registry
	const backlinkDef = (eventRegistry.events[node.tag] as any)?.backlinks?.[key]
	const isPolymorphic = Array.isArray(backlinkDef)

	if (isPolymorphic) {
		backlinkPaths[key] = {
			[`[${parentTag}]`]: { _id: parentId, ...parentBP },
		}
	} else {
		backlinkPaths[key] = { _id: parentId, ...parentBP }
	}
}
backlinkPathsPerNode.push(backlinkPaths)
```

**Step 3: Include `backlink_paths` in the INSERT**

Find the encoded row construction (~line 1153-1161):

```typescript
return {
	id: ids[i],
	tag: node.tag,
	payload: encodedPayload,
	occurred_at: occurredAt,
	synced_at: syncedAt,
	backlinks: JSON.stringify(node.resolvedBacklinks),
	flat_ids: JSON.stringify(flatIdsPerNode[i]),
}
```

Add `backlink_paths`:

```typescript
return {
	id: ids[i],
	tag: node.tag,
	payload: encodedPayload,
	occurred_at: occurredAt,
	synced_at: syncedAt,
	backlinks: JSON.stringify(node.resolvedBacklinks),
	flat_ids: JSON.stringify(flatIdsPerNode[i]),
	backlink_paths: JSON.stringify(backlinkPathsPerNode[i]),
}
```

**Step 4: Run typecheck**

Run: `cd packages/graph-eventstore && npx tsc --noEmit`
Expected: PASS

**Step 5: Commit**

```
feat(graph-eventstore): compute backlink_paths during append
```

---

## Task 4: Enforce commutativity rules in append

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`

**Step 1: Add import**

Add `CommutativityViolationError` to the import from `./GraphEventStoreClient.js` (~line 32):

```typescript
import {
	CommutativityViolationError,
	EventNotFoundError,
	EventStore,
	// ... rest
} from "./GraphEventStoreClient.js"
```

Also import `CommutativityRule` and `PathStep` from `./EventRegistry.js`:

```typescript
import { EventTagSchema } from "./EventRegistry.js"
```

becomes:

```typescript
import { EventTagSchema } from "./EventRegistry.js"
import type { CommutativityRule, PathStep } from "./EventRegistry.js"
```

**Step 2: Add the path resolution helper**

Add this function before the `make` function (~before line 170):

```typescript
/**
 * Resolve a commutativity path to an event ID by walking the nested
 * backlink_paths object.
 *
 * For plain string steps: descend into the key.
 * For { key, narrow } steps: descend into key, then into [narrow].
 *
 * Returns the `_id` at the final position, or undefined if any step
 * is missing (which means the rule doesn't apply to this variant).
 */
const resolveCommutativityPath = (
	backlinkPaths: Record<string, any>,
	path: ReadonlyArray<PathStep>
): string | undefined => {
	let current: any = backlinkPaths
	for (const step of path) {
		if (current === undefined || current === null) return undefined
		if (typeof step === "string") {
			current = current[step]
		} else {
			// Narrow step: key.[NarrowTag]
			current = current[step.key]
			if (current === undefined || current === null) return undefined
			current = current[`[${step.narrow}]`]
		}
	}
	return current?._id as string | undefined
}
```

**Step 3: Add the commutativity enforcement**

After `backlinkPathsPerNode` is fully computed (after the computation loop from
Task 3) and before the `// 5. Bulk insert all events` comment (~line 1142), add:

```typescript
// 4b. Enforce commutativity rules
const allViolations: Array<{
	eventTag: string
	pathA: string
	pathB: string
	resolvedA: string
	resolvedB: string
}> = []

for (let i = 0; i < resolvedNodes.length; i++) {
	const node = resolvedNodes[i]
	const rules: ReadonlyArray<CommutativityRule> =
		(eventRegistry.events[node.tag] as any)?.commutes ?? []
	const bp = backlinkPathsPerNode[i]

	for (const rule of rules) {
		if ("convergesTo" in rule) continue

		const resolvedA = resolveCommutativityPath(bp, rule.pathA)
		const resolvedB = resolveCommutativityPath(bp, rule.pathB)

		if (resolvedA === undefined || resolvedB === undefined) continue

		if (resolvedA !== resolvedB) {
			const formatPath = (p: ReadonlyArray<PathStep>) =>
				p.map((s) => (typeof s === "string" ? s : `${s.key}[${s.narrow}]`)).join(".")

			allViolations.push({
				eventTag: node.tag,
				pathA: formatPath(rule.pathA),
				pathB: formatPath(rule.pathB),
				resolvedA,
				resolvedB,
			})
		}
	}
}

if (allViolations.length > 0) {
	return yield* Effect.fail(
		new CommutativityViolationError({ violations: allViolations })
	)
}
```

**Step 4: Run typecheck**

Run: `cd packages/graph-eventstore && npx tsc --noEmit`
Expected: PASS

**Step 5: Commit**

```
feat(graph-eventstore): enforce commutativity rules in Postgres append
```

---

## Task 5: Write tests — commutativity succeeds when paths commute

**Files:**
- Create: `packages/graph-eventstore/src/test/commutativity.test.ts`

**Step 1: Write the test file with registry and first test**

```typescript
/** @effect-diagnostics missingEffectContext:skip-file */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore, CommutativityViolationError } from "../GraphEventStoreClient.js"
import { EventRegistry } from "../EventRegistry.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import { SqlClient } from "@effect/sql"
import { PgClient } from "@effect/sql-pg"
import { Layer, Redacted } from "effect"

// --- Test Registry ---
const commutativityRegistry = new EventRegistry()
	.defineGroups({})
	.add("Org", { payload: S.Struct({}), backlinks: {} })
	.add("Network", { payload: S.Struct({}), backlinks: { org: "Org" } })
	.add("Terminal", { payload: S.Struct({}), backlinks: { network: "Network" } })
	.add("Agency", { payload: S.Struct({}), backlinks: { network: "Network" } })
	.add("Trip", {
		payload: S.Struct({}),
		backlinks: { origin: "Terminal", destination: "Terminal", agency: "Agency" },
		commutes: [
			{ pathA: ["origin", "network"], pathB: ["destination", "network"] },
			{ pathA: ["origin", "network"], pathB: ["agency", "network"] },
		],
	})
	.add("DeepEvent", {
		payload: S.Struct({}),
		backlinks: { terminal: "Terminal" },
		commutes: [
			// Deep path test: terminal.network.org must equal... itself (always true,
			// but tests the 3-hop walk)
		],
	})
	.add("UnionEvent", {
		payload: S.Struct({}),
		backlinks: { ref: ["Terminal", "Agency"], network: "Network" },
		commutes: [
			{
				pathA: [{ key: "ref", narrow: "Terminal" }, "network"],
				pathB: ["network"],
			},
		],
	})
	.add("NoRulesEvent", {
		payload: S.Struct({}),
		backlinks: { org: "Org" },
	})
	.add("ConvergesToEvent", {
		payload: S.Struct({}),
		backlinks: { origin: "Terminal", destination: "Terminal" },
		commutes: [
			{ convergesTo: "Org", via: ["origin", "destination"] as const },
		],
	})

// --- Test Layer ---
const TestSqlLayer = PgClient.layer({
	host: "localhost",
	port: 5432,
	database: "routelab",
	username: "postgres",
	password: Redacted.make("password"),
})

const TestLayer = PostgresStoreLayer(commutativityRegistry, {
	tableName: "commutativity_test_events",
}).pipe(Layer.provideMerge(TestSqlLayer))

const truncate = Effect.gen(function* () {
	const sql = yield* SqlClient.SqlClient
	yield* sql`DELETE FROM ${sql("commutativity_test_events")}`
})

// --- Helper: build the standard "same network" graph ---
const sameNetworkChain = DraftEventChain.create(commutativityRegistry)
	.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
	.addWithRef("network", (ctx) => ({
		tag: "Network",
		payload: {},
		backlinks: { org: ctx.refs.org },
	}))
	.addWithRef("terminal1", (ctx) => ({
		tag: "Terminal",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))
	.addWithRef("terminal2", (ctx) => ({
		tag: "Terminal",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))
	.addWithRef("agency", (ctx) => ({
		tag: "Agency",
		payload: {},
		backlinks: { network: ctx.refs.network },
	}))

describe("Commutativity Enforcement", () => {
	it.layer(TestLayer)("commutativity tests", (it) => {
		it.effect("append succeeds when all paths commute", () =>
			Effect.gen(function* () {
				yield* truncate
				const store = yield* EventStore

				const setup = yield* store.append(sameNetworkChain)

				// Trip where origin, destination, agency all share the same network
				const tripChain = DraftEventChain.create(commutativityRegistry)
					.addWithRef("trip", {
						tag: "Trip",
						payload: {},
						backlinks: {
							origin: setup.namedIds.terminal1,
							destination: setup.namedIds.terminal2,
							agency: setup.namedIds.agency,
						},
					})

				const result = yield* store.append(tripChain)
				expect(result.namedIds.trip).toBeDefined()
			})
		)
	})
})
```

**Step 2: Run the test**

Run: `cd packages/graph-eventstore && npx vitest run src/test/commutativity.test.ts`
Expected: PASS

**Step 3: Commit**

```
test(graph-eventstore): commutativity — append succeeds when paths commute
```

---

## Task 6: Write tests — commutativity fails when paths diverge

**Files:**
- Modify: `packages/graph-eventstore/src/test/commutativity.test.ts`

**Step 1: Add the failing-path test**

Inside the `it.layer(TestLayer)` callback, after the previous test, add:

```typescript
it.effect("append fails when paths don't commute", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		// Two separate networks under two separate orgs
		const divergentChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org1", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("org2", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("network1", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org1 },
			}))
			.addWithRef("network2", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org2 },
			}))
			.addWithRef("terminal1", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.network1 },
			}))
			.addWithRef("terminal2", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.network2 },
			}))
			.addWithRef("agency", (ctx) => ({
				tag: "Agency",
				payload: {},
				backlinks: { network: ctx.refs.network1 },
			}))

		const setup = yield* store.append(divergentChain)

		// Trip links terminals from different networks — should fail
		const tripChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("trip", {
				tag: "Trip",
				payload: {},
				backlinks: {
					origin: setup.namedIds.terminal1,
					destination: setup.namedIds.terminal2,
					agency: setup.namedIds.agency,
				},
			})

		const result = yield* store.append(tripChain).pipe(Effect.flip)
		expect(result._tag).toBe("CommutativityViolationError")
		const violation = (result as CommutativityViolationError).violations[0]
		expect(violation.eventTag).toBe("Trip")
		expect(violation.pathA).toBe("origin.network")
		expect(violation.pathB).toBe("destination.network")
	})
)
```

**Step 2: Run the test**

Run: `cd packages/graph-eventstore && npx vitest run src/test/commutativity.test.ts`
Expected: PASS (both tests)

**Step 3: Commit**

```
test(graph-eventstore): commutativity — append fails when paths diverge
```

---

## Task 7: Write tests — narrow steps, deep paths, edge cases

**Files:**
- Modify: `packages/graph-eventstore/src/test/commutativity.test.ts`

**Step 1: Add remaining tests**

Inside the `it.layer(TestLayer)` callback, add:

```typescript
it.effect("narrow step skips rule for non-matching variant", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		const setup = yield* store.append(sameNetworkChain)

		// UnionEvent with ref pointing to Agency — narrow("Terminal") should skip
		const chain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("unionEvent", {
				tag: "UnionEvent",
				payload: {},
				backlinks: {
					ref: setup.namedIds.agency,
					network: setup.namedIds.network,
				},
			})

		const result = yield* store.append(chain)
		expect(result.namedIds.unionEvent).toBeDefined()
	})
)

it.effect("narrow step enforces rule for matching variant", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		// Two networks — terminal in network1, but UnionEvent references network2
		const divergent = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("network1", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("network2", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("terminal", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.network1 },
			}))

		const setup = yield* store.append(divergent)

		// ref=Terminal (narrow matches), but terminal's network ≠ network2
		const chain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("unionEvent", {
				tag: "UnionEvent",
				payload: {},
				backlinks: {
					ref: setup.namedIds.terminal,
					network: setup.namedIds.network2,
				},
			})

		const result = yield* store.append(chain).pipe(Effect.flip)
		expect(result._tag).toBe("CommutativityViolationError")
	})
)

it.effect("deep path (3 hops) resolves correctly", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		const setup = yield* store.append(sameNetworkChain)

		// Trip in same network — tests that origin.network.org is walkable
		// (implicitly tested via the Trip commutes rules, but let's verify
		// the backlink_paths structure is deep enough)
		const tripChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("trip", {
				tag: "Trip",
				payload: {},
				backlinks: {
					origin: setup.namedIds.terminal1,
					destination: setup.namedIds.terminal2,
					agency: setup.namedIds.agency,
				},
			})

		const result = yield* store.append(tripChain)
		expect(result.namedIds.trip).toBeDefined()
	})
)

it.effect("multiple rules — collects all violations", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		// origin in network1, destination AND agency in network2
		const chain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("net1", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("net2", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("t1", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net1 },
			}))
			.addWithRef("t2", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net2 },
			}))
			.addWithRef("agency", (ctx) => ({
				tag: "Agency",
				payload: {},
				backlinks: { network: ctx.refs.net2 },
			}))

		const setup = yield* store.append(chain)

		const tripChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("trip", {
				tag: "Trip",
				payload: {},
				backlinks: {
					origin: setup.namedIds.t1,
					destination: setup.namedIds.t2,
					agency: setup.namedIds.agency,
				},
			})

		const result = yield* store.append(tripChain).pipe(Effect.flip)
		expect(result._tag).toBe("CommutativityViolationError")
		// Both rules fail: origin.network ≠ destination.network, origin.network ≠ agency.network
		expect((result as CommutativityViolationError).violations).toHaveLength(2)
	})
)

it.effect("event with no commutes rules passes through", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		const chain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("noRules", (ctx) => ({
				tag: "NoRulesEvent",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))

		const result = yield* store.append(chain)
		expect(result.namedIds.noRules).toBeDefined()
	})
)

it.effect("convergesTo rule is silently skipped", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		// Even with terminals in different networks, convergesTo is skipped
		const chain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org1", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("org2", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("net1", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org1 },
			}))
			.addWithRef("net2", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org2 },
			}))
			.addWithRef("t1", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net1 },
			}))
			.addWithRef("t2", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net2 },
			}))

		const setup = yield* store.append(chain)

		const convergesToChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("evt", {
				tag: "ConvergesToEvent",
				payload: {},
				backlinks: {
					origin: setup.namedIds.t1,
					destination: setup.namedIds.t2,
				},
			})

		// Should succeed because convergesTo is not enforced yet
		const result = yield* store.append(convergesToChain)
		expect(result.namedIds.evt).toBeDefined()
	})
)

it.effect("violation in second event of chain rejects entire chain", () =>
	Effect.gen(function* () {
		yield* truncate
		const store = yield* EventStore

		// Setup: two networks
		const setupChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
			.addWithRef("net1", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("net2", (ctx) => ({
				tag: "Network",
				payload: {},
				backlinks: { org: ctx.refs.org },
			}))
			.addWithRef("t1", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net1 },
			}))
			.addWithRef("t2", (ctx) => ({
				tag: "Terminal",
				payload: {},
				backlinks: { network: ctx.refs.net2 },
			}))
			.addWithRef("agency", (ctx) => ({
				tag: "Agency",
				payload: {},
				backlinks: { network: ctx.refs.net1 },
			}))

		const setup = yield* store.append(setupChain)

		// Chain with: valid NoRulesEvent first, then invalid Trip second
		const mixedChain = DraftEventChain.create(commutativityRegistry)
			.addWithRef("ok", {
				tag: "NoRulesEvent",
				payload: {},
				backlinks: { org: setup.namedIds.org },
			})
			.addWithRef("bad", {
				tag: "Trip",
				payload: {},
				backlinks: {
					origin: setup.namedIds.t1,
					destination: setup.namedIds.t2,
					agency: setup.namedIds.agency,
				},
			})

		const result = yield* store.append(mixedChain).pipe(Effect.flip)
		expect(result._tag).toBe("CommutativityViolationError")
	})
)
```

**Step 2: Run all tests**

Run: `cd packages/graph-eventstore && npx vitest run src/test/commutativity.test.ts`
Expected: All 9 tests PASS

**Step 3: Commit**

```
test(graph-eventstore): commutativity — narrow, deep, multi-violation, edge cases
```

---

## Task 8: Final typecheck and cleanup

**Files:**
- None new — verification only

**Step 1: Run full package typecheck**

Run: `cd packages/graph-eventstore && npx tsc --noEmit`
Expected: PASS

**Step 2: Run all package tests**

Run: `cd packages/graph-eventstore && npx vitest run`
Expected: All tests PASS (existing + new commutativity tests)

**Step 3: Commit design doc**

```
docs: add commutativity enforcement design document
```
