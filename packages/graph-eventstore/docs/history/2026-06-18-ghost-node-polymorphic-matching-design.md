> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-06-18-ghost-node-polymorphic-matching-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Ghost Node Polymorphic Matching Design

**Date**: 2026-06-18
**Status:** done — .narrow( pattern implemented in GraphNode.ts

## Problem

When traversing polymorphic backlinks (backlinks that point to a union of event types), developers must manually fetch the ghost node and pattern match on the tag to determine which type they're dealing with. This breaks the fluent chaining pattern that ghost nodes otherwise provide.

```typescript
// Current: breaks the chain, manual fetch + match
const assignment = yield* e.backlinks.assignment.fetch
const result = yield* Match.value(assignment).pipe(
  Match.tag("IdentificationSurveyAssignmentCreated_v1", (node) => node.backlinks.terminal.id),
  Match.tag("OnboardSurveyAssignmentCreated_v1", (node) => node.backlinks.trip.id),
  Match.exhaustive
)
```

## Design

Two new methods on `GhostNode` — `match` and `narrow` — that appear **only when `Tag` is a union type** (polymorphic backlinks). Monomorphic ghosts keep their current clean surface.

### API

```typescript
// narrow — fetches, verifies tag, returns narrowed GhostNode for continued chaining
const terminal = yield* e.backlinks.assignment
  .narrow("IdentificationSurveyAssignmentCreated_v1")
  // => Effect<GhostNode<Reg, "IdentificationSurveyAssignmentCreated_v1">,
  //           EventTagMismatchError | EventNotFoundError | PersistedStorageError,
  //           EventStore>

// Continued chaining after narrow:
const terminalId = yield* e.backlinks.assignment
  .narrow("IdentificationSurveyAssignmentCreated_v1")
  .pipe(Effect.andThen(ghost => ghost.backlinks.terminal.id))

// match — fetches, discriminates, runs the matched branch (exhaustive)
const targetId = yield* e.backlinks.assignment
  .match({
    IdentificationSurveyAssignmentCreated_v1: (node) => node.backlinks.terminal.id,
    OnboardSurveyAssignmentCreated_v1: (node) => node.backlinks.trip.id,
    FrequencySurveyAssignmentCreated_v1: (node) => node.backlinks.trip.id,
    QuestionnaireSurveyAssignmentCreated_v1: (node) => node.backlinks.zone.id,
    SectionCountAssignmentCreated_v1: (node) => node.backlinks.zone.id,
  })
```

### Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| `match` callback receives | `LiveEventNodeSingle` (fetched) | Must fetch to discriminate; honest about what happened |
| `narrow` returns | `GhostNode` (narrowed) | Fetches to verify tag, then returns narrowed ghost for continued lazy chaining |
| `narrow` on wrong tag | Runtime `EventTagMismatchError` | Consistent with match semantics; silent type-only narrow is a bug magnet |
| Exhaustiveness | Required (no `_` fallback) | Catches missed branches at compile time |
| Where methods live | `GhostNode` only | `.backlinks` on `LiveEventNodeSingle` already returns `GhostNode`s |
| When methods appear | Only on polymorphic ghosts (Plan B) | Clean API; monomorphic ghosts don't show irrelevant methods |

### Type-Level Mechanics (Plan B — Preferred)

```typescript
// Union detection
type IsUnion<T, U = T> = T extends U ? [U] extends [T] ? false : true : never

// Methods only available on polymorphic ghosts
interface PolymorphicGhostMethods<
  Reg extends EventRegistry,
  Tag extends keyof Reg["events"] & string,
> {
  readonly narrow: <T extends Tag>(
    tag: T
  ) => Effect.Effect<
    GhostNode<Reg, T>,
    EventTagMismatchError | EventNotFoundError | PersistedStorageError,
    EventStore
  >

  readonly match: <R>(
    cases: {
      [K in Tag]: (node: LiveEventNodeSingle<Reg, K>) => R
    }
  ) => Effect.Effect<
    R extends Effect.Effect<infer A, infer E, infer Deps> ? A : R,
    | (R extends Effect.Effect<any, infer E, any> ? E : never)
    | EventNotFoundError | PersistedStorageError,
    | (R extends Effect.Effect<any, any, infer Deps> ? Deps : never)
    | EventStore
  >
}

// Composed ghost type — conditionally includes polymorphic methods
type GhostNode<Reg, Tag> =
  BaseGhostNode<Reg, Tag>
  & (IsUnion<Tag> extends true ? PolymorphicGhostMethods<Reg, Tag> : {})
```

Key type behaviors:
- `match` return type handles both plain values and Effects from callbacks
- When callbacks return Effects, error/dependency channels are merged
- `narrow` returns `GhostNode<Reg, T>` where `T` is a single tag, so `IsUnion<T>` is `false` — the narrowed ghost correctly won't have `match`/`narrow`

### Implementation in `makeGhost`

```typescript
export const makeGhost = <Reg, Tag>(registry, tag, idSource): GhostNode<Reg, Tag> => {
  const id = ...        // existing
  const fetch = ...     // existing
  const backlinks = ... // existing proxy

  const base = { id, fetch, backlinks }

  // Runtime union detection: proxy already joins array tags with " | "
  const isPolymorphic = tag.includes(" | ")
  if (!isPolymorphic) return base as any

  const narrow = (targetTag: string) =>
    fetch.pipe(
      Effect.flatMap((node) =>
        node.tag !== targetTag
          ? Effect.fail(new EventTagMismatchError({
              id: node.id, expectedTag: targetTag, actualTag: node.tag
            }))
          : Effect.succeed(makeGhost(registry, targetTag as any, node.id))
      )
    )

  const match = (cases: Record<string, Function>) =>
    fetch.pipe(
      Effect.flatMap((node) => {
        const handler = cases[node.tag]
        const result = handler(node)
        return Effect.isEffect(result) ? result : Effect.succeed(result)
      })
    )

  return { ...base, narrow, match } as any
}
```

### Fallback: Plan A — Methods on All GhostNodes

If the conditional type approach causes issues (TypeScript distribution failures, inference breaking in deeply nested chains, or cascading breakage from `interface` → `type` change):

- `GhostNode` stays as an `interface`
- `narrow` and `match` are always present on every `GhostNode`
- On monomorphic ghosts: `narrow` autocomplete shows one option, `match` requires one branch
- Implementation is identical but unconditional — no `isPolymorphic` check

```typescript
interface GhostNode<Reg extends EventRegistry, Tag extends ...> {
  readonly id: ...
  readonly backlinks: ...
  readonly fetch: ...
  readonly narrow: <T extends Tag>(tag: T) => Effect<GhostNode<Reg, T>, ...>
  readonly match: <R>(cases: { [K in Tag]: ... }) => Effect<...>
}
```

## Implementation Steps

1. Add `EventTagMismatchError` to `GraphEventStoreClient.ts` (already done)
2. Add `IsUnion` utility type to `GraphNode.ts`
3. Extract current `GhostNode` interface fields into `BaseGhostNode`
4. Define `PolymorphicGhostMethods` interface
5. Compose `GhostNode` as conditional type (`BaseGhostNode & (IsUnion ? Polymorphic : {})`)
6. Update `makeGhost` to conditionally attach `narrow` and `match`
7. If Plan B types don't work, fall back to Plan A (methods on all ghosts)
8. Typecheck across the monorepo
