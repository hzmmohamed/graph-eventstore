---
"graph-eventstore": minor
---

Command execution reports every failed requirement and reads only inside its context (T34). Requirements run with bounded concurrency (`DEFAULT_REQUIREMENT_CONCURRENCY`, 8; set per command with `.limits({ requirementConcurrency })`, new, which also takes `contextRowBudget`) and all of them run: `PreconditionViolationError` gains `violations`, every failure in declaration order (`PreconditionViolation`, new), its other fields the first's. `.queryById` reads its event inside the captured context, as a filter on the id and tag; an id that names no event of the tag is `Result.fail(SchemaError)` instead of an `EventNotFoundError` defect. A `.queryById` key that a `.query()` also declares, or a `.query()` key declared twice, does not compile; a computed `.query()` key that clashes dies at run time. `require`, `query`, `queryById`, `uses` and `reply` after `handler`, and `build` before it, no longer compile. A command that reads nothing skips `captureContext`, and one that pins nothing appends without `validatedAgainst`. `.retryOnConflict(n)` (new) re-runs the whole pipeline up to `n` more times on an `OptimisticLockError`. A requirement's `resolve` step (`.resolvedFilters`) takes a `FactReader` (new) as its second argument, with `getById`, `follow` and `followOptional` only, and its effect needs no services: the full `EventStoreReader` is no longer in its environment (B-14).

**Migrating a `resolve` that read the store:** take the reader as an argument.

```ts
// Before
.resolvedFilters(
  ({ direction }) => Effect.flatMap(EventStoreReader, (store) => store.getById(direction)) /* … */,
  (input, network) => ({ … }),
)

// After
.resolvedFilters(
  ({ direction }, facts) => facts.getById(direction, "DirectionNamed") /* … */,
  (input, network) => ({ … }),
)
```
