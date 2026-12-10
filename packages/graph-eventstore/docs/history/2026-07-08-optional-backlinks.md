> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-08-optional-backlinks.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Optional Backlinks + addBacklink Implementation Plan

**Status:** done — OptionalBacklink/opt()/addBacklink present in EventRegistry.ts

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add support for optional backlinks in the graph event store, and replace `reviseStructure` with `addBacklink` — a method that adds a single backlink to an existing event with a migration effect that fills it for pre-existing events.

**Architecture:**

Two ways to get optional backlinks:

1. **In `.add()` via callback form** — `backlinks` accepts a callback `(opt) => ({ ... })` where `opt("Tag")` marks a backlink as optional. Plain strings remain required. The `opt` function is type-safe — constrained to `keyof RegisteredEvents & string`. Existing events keep their plain record syntax (no migration).

2. **Via `.addBacklink()`** — adds a single backlink to an existing event. `required: true` adds to `backlinks` as required; `required: false` adds as optional. Includes a `migrate` callback for filling old events.

`reviseStructure` is deleted entirely (never used in production).

**Tech Stack:** Effect-TS (Option, Schema, Brand), TypeScript mapped types, Vitest, PostgreSQL, SQLite

---

## Task 1: Add OptionalBacklink type and callback-scoped `opt()` to EventRegistry

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Add the brand symbol, type, and internal `optional` function**

Add these right after the `EventTagSchema` export (line 36), before `GetFlattenedTransitive`:

```typescript
// ============================================================================
// Optional Backlinks
// ============================================================================

declare const OptionalBacklinkBrand: unique symbol

/**
 * Branded type marking a backlink as optional in the schema.
 * Created only via the `opt()` callback in `.add()` or internally by `.addBacklink()`.
 * Not exported — consumers never construct these directly.
 */
export type OptionalBacklink<T extends string> = {
	readonly [OptionalBacklinkBrand]: true
	readonly tag: T
}

/** Internal constructor for OptionalBacklink markers. */
function mkOptional<T extends string>(tag: T): OptionalBacklink<T> {
	return { [OptionalBacklinkBrand]: true, tag } as any
}

/**
 * Unwrap: if T is OptionalBacklink<Tag>, return Tag. Otherwise return T unchanged.
 */
export type UnwrapBacklinkTarget<T> = T extends OptionalBacklink<infer Tag>
	? Tag
	: T

/**
 * Extract keys of a backlinks record that are required (not wrapped in OptionalBacklink).
 */
export type RequiredBacklinkKeys<
	Backlinks extends Record<string, unknown>,
> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<any> ? never : K
}[keyof Backlinks]

/**
 * Extract keys of a backlinks record that are optional (wrapped in OptionalBacklink).
 */
export type OptionalBacklinkKeys<
	Backlinks extends Record<string, unknown>,
> = {
	[K in keyof Backlinks]: Backlinks[K] extends OptionalBacklink<any> ? K : never
}[keyof Backlinks]

/**
 * Runtime check: is this value an OptionalBacklink marker?
 */
export function isOptionalBacklink(value: unknown): value is OptionalBacklink<string> {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as any)[OptionalBacklinkBrand] === true
	)
}
```

**Step 2: Define the `BacklinksOption` type (plain record OR callback)**

Add this type near the `CommutesOption` type (around line 284):

```typescript
/**
 * Type for the `opt` callback parameter in the backlinks callback form.
 * Constrains to registered event tags for autocomplete and type safety.
 */
type OptFn<RegisteredEvents> = <T extends keyof RegisteredEvents & string>(
	tag: T
) => OptionalBacklink<T>

/**
 * The backlinks option in `.add()`: either a plain record (all required)
 * or a callback `(opt) => record` that gives access to `opt()` for optional backlinks.
 */
type BacklinksOption<
	RegisteredEvents extends Record<string, any>,
> =
	| Record<
			string,
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[]
	  >
	| ((
			opt: OptFn<RegisteredEvents>
	  ) => Record<
			string,
			| (keyof RegisteredEvents & string)
			| readonly (keyof RegisteredEvents & string)[]
			| OptionalBacklink<keyof RegisteredEvents & string>
	  >)
```

**Step 3: Update the `.add()` method signature**

Change the `Links` constraint and `backlinks` field. The key insight: when `backlinks` is a plain record, `Links` contains only strings/arrays (all required). When it's a callback, `Links` is the return type of that callback and may contain `OptionalBacklink`.

```typescript
add<
	Tag extends string,
	Payload extends Schema.Struct<any>,
	Links extends Record<
		string,
		| (keyof RegisteredEvents & string)
		| readonly (keyof RegisteredEvents & string)[]
		| OptionalBacklink<keyof RegisteredEvents & string>
	>,
	GroupName extends keyof Groups & string,
>(
	tag: Tag,
	options: {
		group?: GroupName
		description?: string
		payload: Payload
		backlinks:
			| (Links & Record<
					string,
					| (keyof RegisteredEvents & string)
					| readonly (keyof RegisteredEvents & string)[]
			  >)
			| ((opt: OptFn<RegisteredEvents>) => Links)
		commutes?: CommutesOption<
			RegisteredEvents & {
				[K in Tag]: {
					tag: Tag
					payload: Payload
					backlinks: Links
					group: GroupName
					description: string
				}
			},
			Tag
		>
	}
): EventRegistry<
	Groups,
	RegisteredEvents & {
		[K in Tag]: {
			tag: Tag
			payload: Payload
			backlinks: Links
			group: GroupName
			description: string
		}
	}
>
```

**Step 4: Update the `.add()` method body**

Resolve the callback form before processing:

```typescript
// Resolve backlinks — plain record or callback
const resolvedBacklinks: Record<string, any> =
	typeof options.backlinks === "function"
		? options.backlinks(mkOptional)
		: options.backlinks
```

Then use `resolvedBacklinks` (instead of `options.backlinks`) for graph edge construction. Update the edge loop to unwrap optional markers:

```typescript
for (const [linkKey, targetTags] of Object.entries(resolvedBacklinks)) {
	const rawTarget = isOptionalBacklink(targetTags) ? targetTags.tag : targetTags
	const targets = Array.isArray(rawTarget) ? rawTarget : [rawTarget]

	for (const targetTag of targets) {
		const targetIndex = this.findNodeIndexByTag(targetTag)
		if (targetIndex !== undefined) {
			Graph.addEdge(transaction, nodeIndex, targetIndex, linkKey)
		}
	}
}
```

And store `resolvedBacklinks` (not `options.backlinks`) in the events record:

```typescript
return new EventRegistry(
	this.groups,
	{
		...this.events,
		[tag]: {
			tag,
			payload: options.payload,
			backlinks: resolvedBacklinks,  // ← resolved, not raw
			group: options.group ?? ("" as GroupName),
			description: options.description ?? "",
		},
	} as any,
	Graph.endMutation(transaction)
)
```

**Step 5: Update the `RegisteredEvents` record type**

In the class definition (line 358), change:

```typescript
backlinks: Record<string, string | readonly string[]>
```

to:

```typescript
backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
```

Do this in ALL places where this constraint appears (the class generics default at line 362-370 as well).

**Step 6: Update `GetFlattenedTransitive`**

Exclude optional backlinks — they may not be present at runtime, so they cannot be in `allAncestorsIds`:

```typescript
export type GetFlattenedTransitive<
	Events extends Record<
		string,
		{ backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>> }
	>,
	Tag extends string,
> = Tag extends keyof Events
	? Pretty<
			{
				[K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> &
					string]: Events[Tag]["backlinks"][K] extends readonly string[]
					? EventIdBrand<Events[Tag]["backlinks"][K][number]>
					: EventIdBrand<Events[Tag]["backlinks"][K] & string>
			} & UnionToIntersection<
				{
					[K in RequiredBacklinkKeys<Events[Tag]["backlinks"]> &
						string]: Events[Tag]["backlinks"][K] extends readonly string[]
						? GetFlattenedTransitive<
								Events,
								Events[Tag]["backlinks"][K][number]
							>
						: GetFlattenedTransitive<
								Events,
								Events[Tag]["backlinks"][K] & string
							>
				}[RequiredBacklinkKeys<Events[Tag]["backlinks"]> & string]
			>
		>
	: {}
```

**Step 7: Update `GetFlattenedTransitiveAsTuple`**

Update its `Events` constraint to match:

```typescript
export type GetFlattenedTransitiveAsTuple<
	Events extends Record<
		string,
		{ backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>> }
	>,
	Tag extends string,
	Flattened = GetFlattenedTransitive<Events, Tag>,
> = Tag extends keyof Events ? ObjectValuesToTuple<Flattened> : []
```

**Step 8: Update `CommutesOption` Events constraint**

`CommutesOption` constrains `Events` to `{ backlinks: Record<string, string | readonly string[]> }`. Update to also accept `OptionalBacklink<string>`:

```typescript
export type CommutesOption<
	Events extends Record<
		string,
		{ backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>> }
	>,
	Tag extends string,
> = ...
```

Do the same for `PathBuilder` and any other types that constrain the `Events` record's backlinks shape.

**Step 9: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 10: Commit**

```
feat(graph-eventstore): add OptionalBacklink type with callback-scoped opt() in .add()
```

---

## Task 2: Replace `reviseStructure` with `addBacklink`

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Delete `reviseStructure`**

Remove the entire `reviseStructure` method (lines 551-635 — the JSDoc comment + method body).

**Step 2: Add `addBacklink` method**

Two modes:
- `required: true` — adds to `backlinks` as a plain string (required). Migration must return an `EventIdBrand<Target>`.
- `required: false` (default) — adds to `backlinks` as `OptionalBacklink<Target>` (optional). Migration returns `Option<EventIdBrand<Target>>`.

```typescript
/**
 * Adds a single backlink to an existing event definition.
 *
 * - `required: true` — The backlink is guaranteed present. The `migrate` effect
 *   MUST produce a valid ID for every pre-existing event (by finding an existing
 *   event or idempotently creating one). Consumers get `GhostNode`.
 * - `required: false` (default) — The backlink is best-effort. Old events without
 *   it are interpreted as absent. Consumers get `Effect<Option<GhostNode>>`.
 *
 * @example
 * ```typescript
 * registry
 *   .add("OnboardSurveyStarted", {
 *     payload: S.Struct({}),
 *     backlinks: { tripAddition: "TripAdded" }
 *   })
 *   .addBacklink("OnboardSurveyStarted", {
 *     key: "scheduledSurveyAssignment",
 *     target: "ScheduledSurveyAssignedToMember",
 *     required: false,
 *     migrate: (_event) => Effect.succeed(Option.none()),
 *   })
 * ```
 */
addBacklink<
	Tag extends keyof RegisteredEvents & string,
	Key extends string,
	Target extends keyof RegisteredEvents & string,
	Req extends boolean = false,
>(
	tag: Tag,
	options: {
		key: Key
		target: Target
		required?: Req
		migrate: (event: {
			id: EventIdBrand<Tag>
			payload: Schema.Schema.Type<RegisteredEvents[Tag]["payload"]>
			backlinks: RegisteredEvents[Tag]["backlinks"]
		}) => Effect.Effect<
			Req extends true
				? EventIdBrand<Target>
				: Option.Option<EventIdBrand<Target>>,
			never,
			any
		>
	}
): EventRegistry<
	Groups,
	Omit<RegisteredEvents, Tag> & {
		[K in Tag]: Omit<RegisteredEvents[Tag], "backlinks"> & {
			backlinks: RegisteredEvents[Tag]["backlinks"] & {
				[K2 in Key]: Req extends true ? Target : OptionalBacklink<Target>
			}
		}
	}
> {
	const updatedBacklinks = {
		...((this.events[tag] as any).backlinks ?? {}),
		[options.key]: options.required === true
			? options.target
			: mkOptional(options.target),
	}

	// Update the schema graph
	const transaction = Graph.beginMutation(this.schemaGraph)
	const nodeIndex = this.findNodeIndexByTag(tag)
	if (nodeIndex !== undefined) {
		const targetIndex = this.findNodeIndexByTag(options.target)
		if (targetIndex !== undefined) {
			Graph.addEdge(transaction, nodeIndex, targetIndex, options.key)
		}
	}

	return new EventRegistry(
		this.groups,
		{
			...this.events,
			[tag]: {
				...this.events[tag],
				backlinks: updatedBacklinks,
			},
		} as any,
		Graph.endMutation(transaction)
	)
}
```

**Step 3: Import `Option` in EventRegistry**

Add `Option` to the imports at the top so the `addBacklink` signature works:

```typescript
import { Option } from "effect"
```

**Step 4: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 5: Verify no callers of `reviseStructure` exist in source code**

Run: `grep -r "reviseStructure" packages/events/src/ packages/graph-eventstore/src/ --include="*.ts" -l`
Expected: No matches.

**Step 6: Update the comment in `events.ts`**

In `packages/events/src/events.ts` around line 250, the comment says:

```
use `.revisePayload()` or `.reviseStructure()` to append a new revision
```

Change `.reviseStructure()` to `.addBacklink()`.

**Step 7: Commit**

```
feat(graph-eventstore): replace reviseStructure with addBacklink

addBacklink adds a single backlink to an existing event with two modes:
- required: true — migration must fill for every old event, type is GhostNode
- required: false — best-effort migration, type is Option<GhostNode>

reviseStructure is deleted entirely.
```

---

## Task 3: Update GetGhostTransitive and LiveEventNodeSingle for optional backlinks

**Files:**
- Modify: `packages/graph-eventstore/src/GraphNode.ts`

**Step 1: Add Option import**

```typescript
import { DateTime, Effect, Metric, MetricBoundaries, Option } from "effect"
```

**Step 2: Import new types from EventRegistry**

```typescript
import type {
	GetFlattenedTransitiveAsTuple,
	SealedEventRegistry,
	OptionalBacklink,
	RequiredBacklinkKeys,
	OptionalBacklinkKeys,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
```

**Step 3: Update `GetGhostTransitive`**

Replace lines 26-37:

```typescript
export type GetGhostTransitive<
	Reg extends SealedEventRegistry,
	Tag extends keyof Reg["events"] & string,
> = {
	// Required backlinks — always a GhostNode
	readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
		? GhostNode<Reg, Reg["events"][Tag]["backlinks"][K][number] & string>
		: GhostNode<Reg, Reg["events"][Tag]["backlinks"][K] & string>
} & {
	// Optional backlinks — Effect<Option<GhostNode>>
	// Effect because GhostNode.backlinks uses a Proxy that doesn't know
	// if the backlink is present until the parent is fetched.
	// On LiveEventNode, toLiveEventNode wraps the known value in Effect.succeed().
	readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]: Effect.Effect<
		Option.Option<
			GhostNode<
				Reg,
				UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string
			>
		>,
		PersistedStorageError | EventNotFoundError,
		EventStoreReader
	>
}
```

**Step 4: Update `LiveEventNodeSingle.immediateBacklinkIds`**

```typescript
readonly immediateBacklinkIds: {
	readonly [K in RequiredBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]: Reg["events"][Tag]["backlinks"][K] extends readonly string[]
		? EventIdBrand<Reg["events"][Tag]["backlinks"][K][number]>
		: EventIdBrand<Reg["events"][Tag]["backlinks"][K] & string>
} & {
	readonly [K in OptionalBacklinkKeys<Reg["events"][Tag]["backlinks"]> &
		string]: Option.Option<
		EventIdBrand<
			UnwrapBacklinkTarget<Reg["events"][Tag]["backlinks"][K]> & string
		>
	>
}
```

**Step 5: Update `BasicLiveEventNode.immediateBacklinkIds`**

Same split as Step 4.

**Step 6: Update `resolveBacklinkTarget` in `makeGhost`**

Unwrap `OptionalBacklink` markers:

```typescript
const resolveBacklinkTarget = (key: string): string => {
	const targets = new Set<string>()
	for (const member of tagMembers) {
		const def = (registry.events as any)[member]
		if (!def?.backlinks?.[key]) continue
		const val = def.backlinks[key]
		if (Array.isArray(val)) {
			for (const t of val) targets.add(t)
		} else if (typeof val === "object" && val !== null && "tag" in val) {
			// OptionalBacklink marker — unwrap
			targets.add(val.tag)
		} else {
			targets.add(val)
		}
	}
	if (targets.size === 0) return "any"
	if (targets.size === 1) return [...targets][0]
	return [...targets].join(" | ")
}
```

**Step 7: Update the Proxy handler in `makeGhost`**

```typescript
const backlinks = new Proxy({} as any, {
	get(_, key: string) {
		const targetTag = resolveBacklinkTarget(key)

		// Check if this backlink is optional in any of the tag members
		const isOpt = tagMembers.some((member) => {
			const def = (registry.events as any)[member]
			const val = def?.backlinks?.[key]
			return (
				typeof val === "object" &&
				val !== null &&
				!Array.isArray(val) &&
				"tag" in val
			)
		})

		if (isOpt) {
			// Return Effect<Option<GhostNode>> — fetches parent to check presence
			return fetch.pipe(
				Effect.map((node) => {
					const backlinkId = (node.immediateBacklinkIds as any)[key]
					if (Option.isOption(backlinkId)) {
						return Option.map(backlinkId, (id: any) =>
							makeGhost(registry, targetTag as any, id)
						)
					}
					// Fallback for pre-optional data
					if (backlinkId == null) return Option.none()
					return Option.some(
						makeGhost(registry, targetTag as any, backlinkId as any)
					)
				})
			)
		}

		// Required backlink — existing behavior
		const nextIdSource = fetch.pipe(
			Effect.map((node) => (node.immediateBacklinkIds as any)[key])
		)

		return makeGhost(registry, targetTag as any, nextIdSource as any)
	},
})
```

**Step 8: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 9: Commit**

```
feat(graph-eventstore): update GetGhostTransitive and LiveEventNode for optional backlinks
```

---

## Task 4: Update DraftEventChain ConstrainedBacklinks for optional backlinks

**Files:**
- Modify: `packages/graph-eventstore/src/DraftEventChain.ts`

**Step 1: Import new types**

```typescript
import type {
	// ... existing imports
	OptionalBacklink,
	RequiredBacklinkKeys,
	OptionalBacklinkKeys,
	UnwrapBacklinkTarget,
} from "./EventRegistry.js"
```

**Step 2: Update `ConstrainedBacklinks`**

Replace lines 160-185:

```typescript
export type ConstrainedBacklinks<
	EReg extends SealedEventRegistry,
	Tag extends keyof EReg["events"] & string,
	Defined extends DefinedNodes,
> = {
	// Required backlinks — must be provided
	readonly [K in RequiredBacklinkKeys<EReg["events"][Tag]["backlinks"]> &
		string]: EReg["events"][Tag]["backlinks"][K] extends readonly string[]
		?
				| DistributedEventIdBrand<
						EReg["events"][Tag]["backlinks"][K][number] & string
				  >
				| ValidNodeRefForBacklink<
						EReg["events"][Tag]["backlinks"][K][number] & string,
						Defined
				  >
				| InputSlotForBacklink<
						EReg["events"][Tag]["backlinks"][K][number] & string
				  >
		:
				| EventIdBrand<EReg["events"][Tag]["backlinks"][K] & string>
				| ValidNodeRefForBacklink<
						EReg["events"][Tag]["backlinks"][K] & string,
						Defined
				  >
				| InputSlotForBacklink<EReg["events"][Tag]["backlinks"][K] & string>
} & {
	// Optional backlinks — may be omitted
	readonly [K in OptionalBacklinkKeys<EReg["events"][Tag]["backlinks"]> &
		string]?:
		| EventIdBrand<
				UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string
		  >
		| ValidNodeRefForBacklink<
				UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string,
				Defined
		  >
		| InputSlotForBacklink<
				UnwrapBacklinkTarget<EReg["events"][Tag]["backlinks"][K]> & string
		  >
}
```

**Step 3: No other changes needed**

Runtime code in `addWithRef`, `add`, `compose`, and `provide` iterates `Object.entries(node.backlinks)` — absent optional keys are not iterated.

**Step 4: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 5: Commit**

```
feat(graph-eventstore): update ConstrainedBacklinks to support optional backlink keys
```

---

## Task 5: Update PostgreSQL store for optional backlinks

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`

**Step 1: Import `isOptionalBacklink` and `Option`**

```typescript
import { isOptionalBacklink } from "./EventRegistry.js"
```

Add `Option` to the Effect imports.

**Step 2: No changes to append/validation**

The append code iterates `Object.entries(node.backlinks)` — absent optional keys produce no entries. `flat_ids` and `backlink_paths` computation are both correct as-is.

**Step 3: Update `toLiveEventNode` hydration**

Replace the ghost construction and immediateBacklinkIds logic:

```typescript
// Build immediateBacklinkIds with Option wrapping for optional backlinks
const typedBacklinkIds: Record<string, any> = {}
for (const key of Object.keys(definition.backlinks)) {
	const target = definition.backlinks[key]
	if (isOptionalBacklink(target)) {
		const id = immediateBacklinks[key]
		typedBacklinkIds[key] = id != null ? Option.some(id) : Option.none()
	} else {
		typedBacklinkIds[key] = immediateBacklinks[key]
	}
}

// Initialize the first layer of ghosts
for (const key of Object.keys(definition.backlinks)) {
	const target = definition.backlinks[key]

	if (isOptionalBacklink(target)) {
		const id = immediateBacklinks[key]
		if (id != null) {
			ghostBacklinks[key] = Effect.succeed(
				Option.some(makeGhost(registry, target.tag as any, id))
			)
		} else {
			ghostBacklinks[key] = Effect.succeed(Option.none())
		}
	} else {
		const id = immediateBacklinks[key]
		ghostBacklinks[key] = makeGhost(
			registry,
			(Array.isArray(target) ? target.join(" | ") : target) as any,
			id
		)
	}
}
```

Use `typedBacklinkIds` for `immediateBacklinkIds` in the return statement.

**Note:** On `LiveEventNode`, optional ghost backlinks are `Effect.succeed(Option.some/none(...))` — the Effect resolves immediately since we know at hydration time. This satisfies the `Effect<Option<GhostNode>>` type from `GetGhostTransitive`.

**Step 4: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 5: Commit**

```
feat(graph-eventstore): update PostgreSQL store hydration for optional backlinks
```

---

## Task 6: Update SQLite store for optional backlinks

**Files:**
- Modify: `packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts`

Mirror the exact same changes as Task 5:

1. Import `isOptionalBacklink` and `Option`
2. No changes to append/validation
3. Update `toLiveEventNode` with the same ghost/Option wrapping

**Step 4: Build and verify**

Run: `pnpm --filter graph-eventstore run build`
Expected: Build succeeds.

**Step 5: Commit**

```
feat(graph-eventstore): update SQLite store hydration for optional backlinks
```

---

## Task 7: Write tests

**Files:**
- Create: `packages/graph-eventstore/src/test/optional-backlinks.test.ts`

**Step 1: Write the test file**

```typescript
/** @effect-diagnostics missingEffectContext:skip-file */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Redacted, Schema as S } from "effect"

import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { EventRegistry } from "../EventRegistry.js"
import { PostgresStoreLayer } from "../GraphEventStoreClientPostgres.js"
import { SqlClient } from "@effect/sql"
import { PgClient } from "@effect/sql-pg"

// --- Test Registry: opt() callback in .add() ---
const callbackRegistry = new EventRegistry()
	.defineGroups({})
	.add("Org", { payload: S.Struct({}), backlinks: {} })
	.add("Project", {
		payload: S.Struct({}),
		backlinks: { org: "Org" },
	})
	.add("Assignment", {
		payload: S.Struct({}),
		backlinks: { project: "Project" },
	})
	.add("Survey", {
		payload: S.Struct({ note: S.String }),
		backlinks: (opt) => ({
			project: "Project" as const,
			assignment: opt("Assignment"),
		}),
	})

// --- Test Registry: addBacklink with required: false ---
const addBacklinkRegistry = new EventRegistry()
	.defineGroups({})
	.add("Org", { payload: S.Struct({}), backlinks: {} })
	.add("Project", {
		payload: S.Struct({}),
		backlinks: { org: "Org" },
	})
	.add("Assignment", {
		payload: S.Struct({}),
		backlinks: { project: "Project" },
	})
	.add("Survey", {
		payload: S.Struct({ note: S.String }),
		backlinks: { project: "Project" },
	})
	.addBacklink("Survey", {
		key: "assignment",
		target: "Assignment",
		required: false,
		migrate: (_event) => Effect.succeed(Option.none()),
	})

// --- Test Layer ---
const TestSqlLayer = PgClient.layer({
	host: "localhost",
	port: 5432,
	database: "routelab",
	username: "postgres",
	password: Redacted.make("password"),
})

const TestLayer1 = PostgresStoreLayer(callbackRegistry, {
	tableName: "optional_backlinks_callback_test",
}).pipe(Layer.provideMerge(TestSqlLayer))

const TestLayer2 = PostgresStoreLayer(addBacklinkRegistry, {
	tableName: "optional_backlinks_addbl_test",
}).pipe(Layer.provideMerge(TestSqlLayer))

const truncate = (table: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* sql`DELETE FROM ${sql(table)}`
	})

// --- Helper chains ---
const baseChain = (reg: typeof callbackRegistry) =>
	DraftEventChain.create(reg)
		.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
		.addWithRef("project", (ctx) => ({
			tag: "Project",
			payload: {},
			backlinks: { org: ctx.refs.org },
		}))

describe.sequential("Optional Backlinks — opt() callback in .add()", () => {
	it.layer(TestLayer1)("opt() callback form", (it) => {
		it.effect("append with optional backlink absent succeeds", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry).addWithRef(
					"survey",
					(ctx) => ({
						tag: "Survey",
						payload: { note: "no assignment" },
						backlinks: { project: ctx.refs.project },
					})
				)

				const ids = yield* store.appendChain(chain)
				expect(ids.survey).toBeDefined()
			})
		)

		it.effect("append with optional backlink present succeeds", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry)
					.addWithRef("assignment", (ctx) => ({
						tag: "Assignment",
						payload: {},
						backlinks: { project: ctx.refs.project },
					}))
					.addWithRef("survey", (ctx) => ({
						tag: "Survey",
						payload: { note: "with assignment" },
						backlinks: {
							project: ctx.refs.project,
							assignment: ctx.refs.assignment,
						},
					}))

				const ids = yield* store.appendChain(chain)
				expect(ids.survey).toBeDefined()
			})
		)

		it.effect("hydrate absent optional → Option.none in immediateBacklinkIds", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry).addWithRef(
					"survey",
					(ctx) => ({
						tag: "Survey",
						payload: { note: "no assignment" },
						backlinks: { project: ctx.refs.project },
					})
				)

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				expect(Option.isNone(node.immediateBacklinkIds.assignment)).toBe(true)
			})
		)

		it.effect("hydrate present optional → Option.some in immediateBacklinkIds", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry)
					.addWithRef("assignment", (ctx) => ({
						tag: "Assignment",
						payload: {},
						backlinks: { project: ctx.refs.project },
					}))
					.addWithRef("survey", (ctx) => ({
						tag: "Survey",
						payload: { note: "with assignment" },
						backlinks: {
							project: ctx.refs.project,
							assignment: ctx.refs.assignment,
						},
					}))

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				expect(Option.isSome(node.immediateBacklinkIds.assignment)).toBe(true)
				if (Option.isSome(node.immediateBacklinkIds.assignment)) {
					expect(node.immediateBacklinkIds.assignment.value).toBe(
						ids.assignment
					)
				}
			})
		)

		it.effect("flat_ids includes ancestors of present optional backlinks", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry)
					.addWithRef("assignment", (ctx) => ({
						tag: "Assignment",
						payload: {},
						backlinks: { project: ctx.refs.project },
					}))
					.addWithRef("survey", (ctx) => ({
						tag: "Survey",
						payload: { note: "with assignment" },
						backlinks: {
							project: ctx.refs.project,
							assignment: ctx.refs.assignment,
						},
					}))

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				const flatIds = node.allAncestorsIds as string[]
				expect(flatIds).toContain(ids.assignment)
				expect(flatIds).toContain(ids.project)
				expect(flatIds).toContain(ids.org)
			})
		)

		it.effect("flat_ids excludes ancestors of absent optional backlinks", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const setupChain = baseChain(callbackRegistry).addWithRef(
					"assignment",
					(ctx) => ({
						tag: "Assignment",
						payload: {},
						backlinks: { project: ctx.refs.project },
					})
				)
				const setupIds = yield* store.appendChain(setupChain)

				const surveyChain = DraftEventChain.create(
					callbackRegistry
				).addWithRef("survey", {
					tag: "Survey",
					payload: { note: "no assignment" },
					backlinks: { project: setupIds.project },
				})

				const surveyIds = yield* store.appendChain(surveyChain)
				const node = yield* store.getById(surveyIds.survey)
				const flatIds = node.allAncestorsIds as string[]
				expect(flatIds).toContain(setupIds.project)
				expect(flatIds).toContain(setupIds.org)
				expect(flatIds).not.toContain(setupIds.assignment)
			})
		)

		it.effect("ghost backlinks: optional present → yields Option.some", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry)
					.addWithRef("assignment", (ctx) => ({
						tag: "Assignment",
						payload: {},
						backlinks: { project: ctx.refs.project },
					}))
					.addWithRef("survey", (ctx) => ({
						tag: "Survey",
						payload: { note: "with assignment" },
						backlinks: {
							project: ctx.refs.project,
							assignment: ctx.refs.assignment,
						},
					}))

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				const assignmentOpt = yield* node.backlinks.assignment
				expect(Option.isSome(assignmentOpt)).toBe(true)
			})
		)

		it.effect("ghost backlinks: optional absent → yields Option.none", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_callback_test")
				const store = yield* EventStore

				const chain = baseChain(callbackRegistry).addWithRef(
					"survey",
					(ctx) => ({
						tag: "Survey",
						payload: { note: "no assignment" },
						backlinks: { project: ctx.refs.project },
					})
				)

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				const assignmentOpt = yield* node.backlinks.assignment
				expect(Option.isNone(assignmentOpt)).toBe(true)
			})
		)
	})
})

describe.sequential("addBacklink — required: false", () => {
	it.layer(TestLayer2)("addBacklink optional", (it) => {
		it.effect("addBacklink(required: false) behaves like opt() in .add()", () =>
			Effect.gen(function* () {
				yield* truncate("optional_backlinks_addbl_test")
				const store = yield* EventStore

				const chain = DraftEventChain.create(addBacklinkRegistry)
					.addWithRef("org", { tag: "Org", payload: {}, backlinks: {} })
					.addWithRef("project", (ctx) => ({
						tag: "Project",
						payload: {},
						backlinks: { org: ctx.refs.org },
					}))
					.addWithRef("survey", (ctx) => ({
						tag: "Survey",
						payload: { note: "via addBacklink" },
						backlinks: { project: ctx.refs.project },
						// assignment omitted — optional via addBacklink
					}))

				const ids = yield* store.appendChain(chain)
				const node = yield* store.getById(ids.survey)
				expect(Option.isNone(node.immediateBacklinkIds.assignment)).toBe(true)
			})
		)
	})
})
```

**Step 2: Run the tests**

Run: `pnpm --filter graph-eventstore run test -- --run src/test/optional-backlinks.test.ts`
Expected: All tests pass.

**Step 3: Commit**

```
test(graph-eventstore): add integration tests for optional backlinks and addBacklink
```

---

## Task 8: Final verification

**Step 1: Run the full build chain**

Run: `pnpm --filter graph-eventstore run build && pnpm --filter @routelab/events run typecheck`
Expected: Both succeed.

**Step 2: Run all graph-eventstore tests**

Run: `pnpm --filter graph-eventstore run test`
Expected: All tests pass (existing + new).

---

## Notes for the executor

1. **Do NOT use `opt()` callbacks or `addBacklink()` in `packages/events/src/events.ts` yet** — this plan only implements the infrastructure. Event definitions will be updated separately.

2. **Runtime detection of optional backlinks in `makeGhost`**: Use property-based detection: `typeof val === "object" && val !== null && !Array.isArray(val) && "tag" in val`. This works because only `OptionalBacklink` markers have a `tag` property among backlink values (strings and arrays don't).

3. **Commutativity with optional backlinks**: If a commutativity path starts from an absent optional backlink, `resolveCommutativityPath` returns `undefined`. The existing violation check already handles this — if either side is `undefined`, the rule is skipped. Verify during testing.

4. **The `Effect<Option<GhostNode>>` design**: On `LiveEventNode` (hydrated), optional ghost backlinks are `Effect.succeed(Option.some/none(...))` — resolves immediately. On `GhostNode.backlinks` (Proxy), the Effect fetches the parent first. Consumers always `yield*` the Effect, then pattern-match the Option.

5. **Storage format**: No database schema changes. Optional backlinks omit the key from the JSONB backlinks record when absent. Pre-existing events without the key are correctly interpreted as absent during hydration.

6. **`addBacklink` migration effect**: Stored but NOT wired into the read pipeline yet. Establishes the type contract: `required: true` → must return `EventIdBrand<Target>`, `required: false` → must return `Option<EventIdBrand<Target>>`.

7. **`reviseStructure` deletion**: Never used in production. Delete the method and update the JSDoc comment in `events.ts` (line ~250) to reference `addBacklink`.

8. **The `opt` callback in `.add()` is NOT exported** — it's only available inside the `backlinks` callback. The `OptionalBacklink` type IS exported (for use in type utilities), but `mkOptional` (the constructor) is not. Only `.add()` and `.addBacklink()` can create optional backlink markers.
