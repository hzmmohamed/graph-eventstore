> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-08-typed-commutativity-paths-plan.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Typed Commutativity Paths — Implementation Plan

**Status:** done — PathBuilder/createPathBuilder landed in EventRegistry.ts

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace untyped `PathStep = string` in commutativity rules with a builder API that validates path steps against the schema graph at compile time.

**Architecture:** Define a `PathBuilder<Events, Tag, Depth>` nested object type in `EventRegistry.ts` that mirrors the backlink graph. Each property access follows a backlink and returns a deeper builder. A `createPathBuilder()` Proxy records accesses at runtime and produces `ReadonlyArray<PathStep>`. The `.add()` method accepts either raw arrays (backward compat) or a builder callback `(path) => [...]`.

**Tech Stack:** TypeScript type-level programming, ES Proxy for runtime path recording.

---

### Task 1: Define the PathBuilder type and PathTerminal

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Add PathTerminal branded type and PathBuilder recursive type**

Add after the existing `CommutativityRule` type (line ~197):

```typescript
/**
 * Terminal value produced by the path builder. Carries the recorded
 * path steps at runtime. At the type level, it's a branded symbol
 * so the builder chain can be "stopped" at any depth.
 */
declare const PathTerminalSymbol: unique symbol
export type PathTerminal = {
	readonly [PathTerminalSymbol]: true
	readonly __steps: ReadonlyArray<PathStep>
}

/**
 * Increment helper for depth limiting (0→1→2→...→10).
 */
type Increment<N extends number> = [1,2,3,4,5,6,7,8,9,10,10][N]

/**
 * Resolves the target tag for a backlink value.
 * - Single tag string → that tag
 * - Union array → never (must use .narrow())
 */
type ResolveSingleTarget<T> = T extends readonly string[] ? never : T & string

/**
 * For union backlink arrays, provides a .narrow() method that
 * picks one variant and continues the builder chain.
 */
type NarrowAccessor<
	Events extends Record<string, { backlinks: Record<string, string | readonly string[]> }>,
	Targets extends readonly string[],
	Depth extends number,
> = {
	readonly narrow: <T extends Targets[number]>(
		tag: T
	) => PathBuilder<Events, T, Depth>
}

/**
 * Recursive path builder type. Each property corresponds to a backlink
 * key on the current event tag. Accessing a property "follows" the
 * backlink and returns a new builder for the target event's backlinks.
 *
 * For union backlinks (target is string[]), the property returns a
 * NarrowAccessor instead — the caller must .narrow("Tag") to continue.
 *
 * Every level also extends PathTerminal so the chain can stop anywhere.
 *
 * Depth is limited to 10 to avoid infinite type instantiation.
 */
export type PathBuilder<
	Events extends Record<string, { backlinks: Record<string, string | readonly string[]> }>,
	Tag extends string,
	Depth extends number = 0,
> = Depth extends 10
	? PathTerminal
	: {
			readonly [K in keyof Events[Tag]["backlinks"] & string]:
				Events[Tag]["backlinks"][K] extends readonly string[]
					? NarrowAccessor<Events, Events[Tag]["backlinks"][K] & readonly string[], Increment<Depth>> & PathTerminal
					: PathBuilder<Events, ResolveSingleTarget<Events[Tag]["backlinks"][K]>, Increment<Depth>>
		} & PathTerminal
```

**Step 2: Verify the file still compiles**

Run: `cd packages/graph-eventstore && pnpm exec tsc --noEmit`
Expected: PASS (new types are only definitions, not used yet)

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/EventRegistry.ts
git commit -m "feat(graph-eventstore): add PathBuilder and PathTerminal types for typed commutativity paths"
```

---

### Task 2: Implement the runtime path builder (Proxy)

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Add createPathBuilder function**

Add after the `PathBuilder` type definition:

```typescript
/**
 * Creates a runtime path builder using ES Proxy.
 * Each property access records the step name. .narrow(tag) records
 * a { key, narrow } step. The final value's __steps array contains
 * the recorded PathStep[].
 *
 * The returned proxy satisfies PathBuilder<...> at the type level
 * and records steps for runtime extraction.
 */
export function createPathBuilder(): PathTerminal {
	return _createPathBuilderProxy([])
}

function _createPathBuilderProxy(steps: PathStep[]): any {
	return new Proxy(
		{},
		{
			get(_, prop: string | symbol) {
				if (prop === PathTerminalSymbol) return true
				if (prop === "__steps") return steps
				if (prop === "narrow") {
					// Return a function that records a { key, narrow } step.
					// The key is the PREVIOUS step (already pushed), so we need
					// a different approach: narrow is called on a union property,
					// meaning the last step pushed was the union key.
					// Actually — narrow is accessed ON the union property node,
					// so the union key hasn't been pushed yet. The user does:
					//   path.agencyDesignation.narrow("AgencyAdded")
					// But at the type level, agencyDesignation returns NarrowAccessor,
					// not a further builder. So `path.agencyDesignation` triggers
					// a get for "agencyDesignation", and then `.narrow` is accessed
					// on that result.
					//
					// We handle this by: when a property is accessed, we DON'T
					// immediately push it — we return a new proxy that will push
					// it either as a plain step (if further properties are accessed)
					// or as { key, narrow } (if .narrow() is called).
					//
					// REVISED APPROACH: We use a two-phase proxy. See below.
					return (tag: string) => {
						// The last step was the key for this narrow.
						// Pop it and re-push as { key, narrow }.
						const key = steps[steps.length - 1]
						if (typeof key === "string") {
							const newSteps = [...steps.slice(0, -1), { key, narrow: tag }]
							return _createPathBuilderProxy(newSteps)
						}
						return _createPathBuilderProxy(steps)
					}
				}
				// Regular property access — push the step
				const newSteps = [...steps, prop]
				return _createPathBuilderProxy(newSteps)
			},
		}
	)
}

/**
 * Extract the recorded path steps from a PathTerminal value.
 */
export function extractPathSteps(terminal: PathTerminal): ReadonlyArray<PathStep> {
	return (terminal as any).__steps ?? []
}
```

**Step 2: Verify compilation**

Run: `cd packages/graph-eventstore && pnpm exec tsc --noEmit`
Expected: PASS

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/EventRegistry.ts
git commit -m "feat(graph-eventstore): implement runtime path builder with ES Proxy"
```

---

### Task 3: Update CommutativityRule and `.add()` to accept builder callbacks

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Add typed commutativity rule types**

Add a `TypedCommutativityRule` type and update the `commutes` option on `.add()`:

```typescript
/**
 * A typed commutativity rule produced by the path builder.
 * pathA and pathB are PathTerminal values carrying their steps.
 */
export type TypedCommutativityRule = {
	readonly pathA: PathTerminal
	readonly pathB: PathTerminal
}

/**
 * The commutes option: either raw arrays (backward compat) or
 * a callback receiving a typed PathBuilder.
 */
export type CommutesOption<
	Events extends Record<string, { backlinks: Record<string, string | readonly string[]> }>,
	Tag extends string,
> =
	| ReadonlyArray<CommutativityRule>
	| ((path: PathBuilder<Events, Tag>) => ReadonlyArray<TypedCommutativityRule | CommutativityRule>)
```

**Step 2: Update the `.add()` method signature**

Change the `commutes` property in the `options` parameter of `.add()`:

```typescript
// In the options parameter of .add():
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
```

**Step 3: Update `.add()` body to resolve builder callbacks**

In the `.add()` method body, replace the `commutes: options.commutes ?? []` line:

```typescript
// Resolve commutes: if it's a callback, invoke it with a path builder
// and extract PathStep arrays from the PathTerminal results.
const rawCommutes = options.commutes
const resolvedCommutes: ReadonlyArray<CommutativityRule> = (() => {
	if (rawCommutes === undefined) return []
	if (Array.isArray(rawCommutes)) return rawCommutes as ReadonlyArray<CommutativityRule>
	// It's a callback — invoke with a path builder
	const builder = createPathBuilder()
	const rules = (rawCommutes as Function)(builder)
	return (rules as ReadonlyArray<TypedCommutativityRule | CommutativityRule>).map(
		(rule): CommutativityRule => {
			if ("convergesTo" in rule) return rule as CommutativityRule
			if ("__steps" in (rule as any).pathA) {
				// TypedCommutativityRule — extract steps
				return {
					pathA: extractPathSteps((rule as TypedCommutativityRule).pathA),
					pathB: extractPathSteps((rule as TypedCommutativityRule).pathB),
				}
			}
			return rule as CommutativityRule
		}
	)
})()
```

Then use `resolvedCommutes` in the registry entry:

```typescript
commutes: resolvedCommutes,
```

**Step 4: Verify compilation**

Run: `cd packages/graph-eventstore && pnpm exec tsc --noEmit`
Expected: PASS

**Step 5: Commit**

```bash
git add packages/graph-eventstore/src/EventRegistry.ts
git commit -m "feat(graph-eventstore): update .add() to accept typed commutativity builder callbacks"
```

---

### Task 4: Write a compile-time validation test

**Files:**
- Modify: `packages/graph-eventstore/src/test/commutativity.test.ts`

**Step 1: Add a typed-builder test using the existing test registry**

Add a new describe block after the existing tests:

```typescript
describe("typed commutativity paths", () => {
	it("valid builder paths compile and produce correct steps", () => {
		// Create a registry that uses the builder syntax
		const typedRegistry = new EventRegistry()
			.defineGroups({})
			.add("Org", { payload: S.Struct({}), backlinks: {} })
			.add("Network", { payload: S.Struct({}), backlinks: { org: "Org" } })
			.add("Terminal", { payload: S.Struct({}), backlinks: { network: "Network" } })
			.add("Agency", { payload: S.Struct({}), backlinks: { network: "Network" } })
			.add("Trip", {
				payload: S.Struct({}),
				backlinks: {
					origin: "Terminal",
					destination: "Terminal",
					agency: "Agency",
				},
				commutes: (path) => [
					{ pathA: path.origin.network, pathB: path.destination.network },
					{ pathA: path.origin.network, pathB: path.agency.network },
				],
			})

		// Verify the resolved rules are correct PathStep arrays
		const rules = (typedRegistry.events.Trip as any).commutes
		expect(rules).toEqual([
			{ pathA: ["origin", "network"], pathB: ["destination", "network"] },
			{ pathA: ["origin", "network"], pathB: ["agency", "network"] },
		])
	})

	it("union backlinks require .narrow() and produce { key, narrow } steps", () => {
		const typedRegistry = new EventRegistry()
			.defineGroups({})
			.add("Org", { payload: S.Struct({}), backlinks: {} })
			.add("Network", { payload: S.Struct({}), backlinks: { org: "Org" } })
			.add("Terminal", { payload: S.Struct({}), backlinks: { network: "Network" } })
			.add("Agency", { payload: S.Struct({}), backlinks: { network: "Network" } })
			.add("UnionEvent", {
				payload: S.Struct({}),
				backlinks: { ref: ["Terminal", "Agency"] as const, network: "Network" },
				commutes: (path) => [
					{
						pathA: path.ref.narrow("Terminal").network,
						pathB: path.network,
					},
				],
			})

		const rules = (typedRegistry.events.UnionEvent as any).commutes
		expect(rules).toEqual([
			{
				pathA: [{ key: "ref", narrow: "Terminal" }, "network"],
				pathB: ["network"],
			},
		])
	})

	// This test verifies that INVALID paths cause compile errors.
	// Uncomment the lines below one at a time to verify they fail:
	//
	// it("compile error: nonExistent backlink key", () => {
	//   new EventRegistry()
	//     .defineGroups({})
	//     .add("Org", { payload: S.Struct({}), backlinks: {} })
	//     .add("Terminal", { payload: S.Struct({}), backlinks: { org: "Org" } })
	//     .add("Trip", {
	//       payload: S.Struct({}),
	//       backlinks: { origin: "Terminal" },
	//       commutes: (path) => [
	//         // @ts-expect-error — "nonExistent" is not a backlink of Trip
	//         { pathA: path.nonExistent, pathB: path.origin },
	//       ],
	//     })
	// })
})
```

**Step 2: Run tests**

Run: `cd packages/graph-eventstore && pnpm exec vitest run src/test/commutativity.test.ts`
Expected: New tests PASS, existing tests still PASS

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/test/commutativity.test.ts
git commit -m "test(graph-eventstore): add typed commutativity path builder tests"
```

---

### Task 5: Migrate `packages/events/src/events.ts` to builder syntax

**Files:**
- Modify: `packages/events/src/events.ts`

This is the large mechanical migration — 44 events with `commutes` declarations. Each `commutes: [...]` becomes `commutes: (path) => [...]` where string arrays become chained property accesses and `{ key, narrow }` objects become `.narrow()` calls.

**Translation rules:**

| Old syntax | New syntax |
|---|---|
| `pathA: ["foo", "bar"]` | `pathA: path.foo.bar` |
| `pathA: [{ key: "foo", narrow: "Bar" }, "baz"]` | `pathA: path.foo.narrow("Bar").baz` |
| `{ convergesTo: "X", via: ["a", "b"] }` | `{ convergesTo: "X", via: ["a", "b"] }` (unchanged — no builder needed) |

**Step 1: Migrate all 44 `commutes` declarations**

Convert each `commutes: [...]` to `commutes: (path) => [...]` using the translation rules above. The `convergesTo` rules pass through unchanged inside the callback's returned array.

Example transformation:

```typescript
// BEFORE:
commutes: [
	{
		pathA: ["originTerminalAddition", "networkModelCreation"],
		pathB: ["destinationTerminalAddition", "networkModelCreation"],
	},
	{
		pathA: ["originTerminalAddition", "networkModelCreation"],
		pathB: [
			{ key: "agencyDesignation", narrow: "AgencyAdded" },
			"networkModelCreation",
		],
	},
],

// AFTER:
commutes: (path) => [
	{
		pathA: path.originTerminalAddition.networkModelCreation,
		pathB: path.destinationTerminalAddition.networkModelCreation,
	},
	{
		pathA: path.originTerminalAddition.networkModelCreation,
		pathB: path.agencyDesignation.narrow("AgencyAdded").networkModelCreation,
	},
],
```

**Step 2: Run typecheck on events package**

Run: `cd packages/events && pnpm exec tsc --noEmit`
Expected: PASS — this is the key validation that typed paths work at scale without OOM

**Step 3: Run typecheck on graph-eventstore (downstream consumer)**

Run: `cd packages/graph-eventstore && pnpm exec tsc --noEmit`
Expected: PASS

**Step 4: Commit**

```bash
git add packages/events/src/events.ts
git commit -m "refactor(events): migrate all commutativity rules to typed path builder syntax"
```

---

### Task 6: Remove backward compatibility and clean up

**Files:**
- Modify: `packages/graph-eventstore/src/EventRegistry.ts`

**Step 1: Update the NOTE comment on CommutativityRule**

Remove the note about PathStep being untyped (lines 185-187). The builder API is now implemented.

**Step 2: Verify full build**

Run: `cd packages/graph-eventstore && pnpm exec tsc --noEmit && cd ../../packages/events && pnpm exec tsc --noEmit`
Expected: PASS

**Step 3: Commit**

```bash
git add packages/graph-eventstore/src/EventRegistry.ts
git commit -m "chore(graph-eventstore): remove untyped PathStep note — builder API implemented"
```

---

## Notes

- **Backward compat is kept**: `CommutesOption` accepts both `ReadonlyArray<CommutativityRule>` and builder callbacks. The test file uses both styles. Old-style arrays still work — no need to migrate the test registry.
- **No OOM risk**: `PathBuilder` builds a single nested object type per property access chain (lazy), not a union of all paths (eager). TypeScript handles this efficiently.
- **`convergesTo` rules are unchanged**: They don't follow typed paths — they do dynamic ancestor search at runtime. The builder callback can return them alongside typed rules.
- **Runtime behavior preserved**: The `.add()` method resolves builder callbacks into `ReadonlyArray<CommutativityRule>` (same shape the Postgres store already reads). No changes needed to `GraphEventStoreClientPostgres.ts`.
