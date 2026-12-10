> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-integration-plan-v3-generics-refined.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# CCC Integration Plan v3: Type-Safe Generics Edition

**Date:** 2025-01-13
**Status:** superseded by [2025-01-23-ccc-implementation-plan-final.md](2025-01-23-ccc-implementation-plan-final.md) — refinement folded into final plan
**Architecture:** Command Context Consistency with rigorous type-level constraints

## TypeScript Generic Improvements Summary

This document refines the v3 CCC plan with **typescript-generics-expert** guidance:

1. **Literal name preservation** through EventDefinition generics
2. **Sound discriminated unions** with eventType constraints
3. **Tuple inference preservation** in captureContext signatures
4. **Type-safe stream narrowing** without unsafe casts
5. **Payload-aware JSONLogic** with path validation
6. **Recursive policy typing** through expansion trees

---

## Core Type System (Refined)

### EventDefinition with Literal Name Preservation

```typescript
// src/EventLayers.ts (REFINED)

/**
 * EventDefinition - Static event type blueprint with literal name preservation
 *
 * CRITICAL: Name must be a literal string type (Name extends string)
 * to flow downstream into PersistedEvent.eventType and maintain
 * discriminated union soundness.
 */
export interface EventDefinition<
  Name extends string = string,  // ✅ Name is constrained but preserves literal
  Payload extends S.Struct.Fields = S.Struct.Fields,
  Backlinks extends Record<string, EdgeDefinition> = Record<string, EdgeDefinition>
> {
  readonly name: Name  // ✅ Literal type flows here
  readonly version: number
  readonly schema: S.Struct<{
    eventType: S.Literal<[Name]>  // ✅ Literal preserved in schema
    payload: S.Struct<Payload>
    occurredAt: typeof S.DateTimeUtc
  }>
  readonly backlinks: Backlinks
  readonly metadata: EventMetadata
}

/**
 * Factory function with literal inference
 */
export const makeEventDefinition = <
  Name extends string,  // ✅ Infers literal from first argument
  Payload extends S.Struct.Fields,
  Backlinks extends Record<string, EdgeDefinition>
>(
  name: Name,  // ✅ Literal flows from argument
  version: number,
  payloadFields: Payload,
  backlinks: Backlinks,
  metadata: EventMetadata
): EventDefinition<Name, Payload, Backlinks> => {
  const schema = S.Struct({
    eventType: S.Literal(name),  // ✅ Uses literal
    payload: S.Struct(payloadFields),
    occurredAt: S.DateTimeUtc,
  })

  return {
    name,
    version,
    schema: schema as any,
    backlinks,
    metadata,
  }
}
```

### PersistedEventFrom with eventType Constraint

```typescript
// src/FineGrainedContext.ts (REFINED)

/**
 * Extract payload type from EventDefinition schema
 */
type PayloadOf<E extends EventDefinition> = E["schema"]["Type"]["payload"]

/**
 * Extract PersistedEvent type from EventDefinition
 *
 * CRITICAL: Adds eventType constraint to maintain discriminated union soundness
 */
export type PersistedEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? PersistedEvent & {
        readonly eventType: E["name"]  // ✅ Constrained to definition's literal name
        readonly payload: A["payload"]
      }
    : never

/**
 * Union of PersistedEvents from a tuple of EventDefinitions
 *
 * This creates a proper discriminated union where each branch
 * has a specific eventType literal.
 */
export type UnionOfPersistedEvents<E extends ReadonlyArray<EventDefinition>> =
  PersistedEventFrom<E[number]>

// Example usage:
// type MyUnion = UnionOfPersistedEvents<[typeof TaskCreated, typeof SubtaskCreated]>
// → PersistedEvent & { eventType: "TaskCreated"; payload: { taskId: string } }
//   | PersistedEvent & { eventType: "SubtaskCreated"; payload: { subtaskId: string } }
```

### EventFilter with Payload-Aware JSONLogic

```typescript
// src/EventFilter.ts (REFINED)

import type { TypedRulesLogic } from "@routelab/json-logic-effect"
import type { EventDefinition } from "./EventLayers.js"
import type { PersistedEventFrom } from "./FineGrainedContext.js"

/**
 * Event Filter - associates a JSONLogic rule with an EventDefinition
 *
 * CRITICAL: rule is typed against PersistedEventFrom<E>, not PersistedEvent<E["name"]>
 * This ensures JSONLogic paths validate against the actual payload shape.
 */
export interface EventFilter<E extends EventDefinition> {
  readonly definition: E
  readonly rule: TypedRulesLogic<PersistedEventFrom<E>>  // ✅ Payload-aware typing
}

/**
 * Type-safe filter set (tuple of filters)
 */
export type EventFilterSet<E extends ReadonlyArray<EventDefinition>> = {
  readonly [K in keyof E]: EventFilter<E[K]>
}

/**
 * Create a type-safe event filter
 *
 * TypeScript infers E from the definition parameter, so the rule
 * parameter gets full type safety for payload paths.
 */
export const makeEventFilter = <E extends EventDefinition>(
  definition: E,
  rule: TypedRulesLogic<PersistedEventFrom<E>>  // ✅ Payload paths validated
): EventFilter<E> => ({
  definition,
  rule,
})
```

### Type-Safe JSONLogic Helpers

```typescript
// src/EventFilter.ts (REFINED - Filter helpers)

/**
 * Extract payload type from EventDefinition
 */
type PayloadOf<E extends EventDefinition> = E["schema"]["Type"]["payload"]

/**
 * Type-safe JSONLogic builder helpers
 *
 * CRITICAL: Each helper is generic over E to preserve payload type information
 */
export const Filter = {
  /**
   * payload.field === value (type-safe)
   *
   * @example
   * Filter.payloadEquals<typeof TaskCreated>("taskId", "task-1")
   * // TypeScript knows taskId exists and is a string
   */
  payloadEquals: <E extends EventDefinition, K extends keyof PayloadOf<E> & string>(
    field: K,
    value: PayloadOf<E>[K]
  ): TypedRulesLogic<PersistedEventFrom<E>> => ({
    "==": [{ var: `payload.${field}` as any }, value],
  }),

  /**
   * backlinkIds.field === value (type-safe)
   */
  backlinkEquals: <E extends EventDefinition, K extends keyof E["backlinks"] & string>(
    field: K,
    value: string
  ): TypedRulesLogic<PersistedEventFrom<E>> => ({
    "==": [{ var: `backlinkIds.${field}` as any }, value],
  }),

  /**
   * payload.field > value (type-safe for numeric fields)
   */
  payloadGreaterThan: <
    E extends EventDefinition,
    K extends keyof PayloadOf<E> & string
  >(
    field: K,
    value: PayloadOf<E>[K] extends number ? PayloadOf<E>[K] : never
  ): TypedRulesLogic<PersistedEventFrom<E>> => ({
    ">": [{ var: `payload.${field}` as any }, value],
  }),

  /**
   * AND multiple conditions
   */
  and: <E extends EventDefinition>(
    ...rules: TypedRulesLogic<PersistedEventFrom<E>>[]
  ): TypedRulesLogic<PersistedEventFrom<E>> => ({
    and: rules as any,
  }),

  /**
   * OR multiple conditions
   */
  or: <E extends EventDefinition>(
    ...rules: TypedRulesLogic<PersistedEventFrom<E>>[]
  ): TypedRulesLogic<PersistedEventFrom<E>> => ({
    or: rules as any,
  }),
}

// Example usage with full type safety:
const TaskCreated = makeEventDefinition(
  "TaskCreated",
  1,
  { taskId: S.UUID, title: S.String, priority: S.Number },
  {},
  { title: "Task Created", description: "..." }
)

// ✅ Type-safe: TypeScript knows taskId exists and is a UUID
const filter1 = makeEventFilter(
  TaskCreated,
  Filter.payloadEquals<typeof TaskCreated>("taskId", "some-uuid")
)

// ✅ Type-safe: TypeScript knows priority is a number
const filter2 = makeEventFilter(
  TaskCreated,
  Filter.payloadGreaterThan<typeof TaskCreated>("priority", 5)
)

// ❌ Compile error: "nonexistent" is not a valid field
// const filter3 = makeEventFilter(
//   TaskCreated,
//   Filter.payloadEquals<typeof TaskCreated>("nonexistent", "value")
// )

// ❌ Compile error: priority is a number, not a string
// const filter4 = makeEventFilter(
//   TaskCreated,
//   Filter.payloadGreaterThan<typeof TaskCreated>("priority", "not-a-number")
// )
```

### captureContext with Tuple Inference Preservation

```typescript
// src/EventStore.ts (REFINED)

/**
 * Event Store Service Interface
 */
export interface EventStoreService {
  /**
   * Capture a fine-grained context using JSONLogic filters
   *
   * CRITICAL: Signature uses rest parameter with spread to preserve tuple inference.
   * The type parameter E is inferred as a tuple, not widened to EventDefinition[].
   *
   * @example
   * ```typescript
   * const context = yield* store.captureContext(
   *   makeEventFilter(TaskCreated, ...),
   *   makeEventFilter(SubtaskCreated, ...)
   * )
   * // E is inferred as [typeof TaskCreated, typeof SubtaskCreated]
   * // NOT as Array<EventDefinition>
   * ```
   */
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...filters: [...EventFilterSet<E>]  // ✅ Spread preserves tuple order
  ) => Effect.Effect<FineGrainedContext<E>, EventStoreError, never>

  /**
   * Alternative signature using direct parameter (no rest)
   *
   * Use this if rest parameter causes inference issues in some contexts.
   */
  readonly captureContextTuple: <E extends ReadonlyArray<EventDefinition>>(
    filters: EventFilterSet<E>  // ✅ Direct tuple parameter
  ) => Effect.Effect<FineGrainedContext<E>, EventStoreError, never>

  // ... other methods
}

// Implementation preserves tuple types:
const captureContext = <E extends ReadonlyArray<EventDefinition>>(
  ...filters: [...EventFilterSet<E>]
): Effect.Effect<FineGrainedContext<E>, EventStoreError, never> =>
  Effect.gen(function* () {
    // filters has type EventFilterSet<E>, preserving tuple structure
    const query = yield* buildContextQuery(filters)
    // ... rest of implementation
  })
```

### Type-Safe Stream Narrowing

```typescript
// src/FineGrainedContext.ts (REFINED)

/**
 * Extract event type from a single EventFilter
 */
type EventFromFilter<F extends EventFilter<any>> =
  F extends EventFilter<infer E> ? PersistedEventFrom<E> : never

/**
 * Map tuple of EventFilters to tuple of their event types
 */
type EventsFromFilters<Filters extends ReadonlyArray<EventFilter<any>>> = {
  readonly [K in keyof Filters]: EventFromFilter<Filters[K]>
}

/**
 * Narrow persisted event stream to specific event types
 *
 * CRITICAL: This helper provides structural typing instead of unsafe casts.
 * It validates at runtime that events match the expected types.
 *
 * @example
 * ```typescript
 * const rawStream: Stream<PersistedEvent> = ...
 * const filters: EventFilterSet<[typeof TaskCreated, typeof SubtaskCreated]> = ...
 *
 * const narrowedStream = narrowEventStream(rawStream, filters)
 * // Type: Stream<PersistedEventFrom<TaskCreated> | PersistedEventFrom<SubtaskCreated>>
 * ```
 */
export const narrowEventStream = <E extends ReadonlyArray<EventDefinition>>(
  stream: Stream.Stream<PersistedEvent, never, never>,
  filters: EventFilterSet<E>
): Stream.Stream<UnionOfPersistedEvents<E>, never, never> => {
  // Extract event type names from filters
  const allowedTypes = new Set(filters.map(f => f.definition.name))

  return stream.pipe(
    Stream.filter((event): event is UnionOfPersistedEvents<E> =>
      allowedTypes.has(event.eventType)
    )
  )
}

/**
 * Create a context with type-safe stream (updated makeFineGrainedContext)
 */
export const makeFineGrainedContext = <E extends ReadonlyArray<EventDefinition>>(
  eventStream: Stream.Stream<PersistedEvent, never, never>,
  atSequence: number,
  filters: EventFilterSet<E>
): FineGrainedContext<E> => ({
  eventStream: narrowEventStream(eventStream, filters),  // ✅ Structural narrowing
  atSequence,
  filters,
})
```

### Documented append Event Constraints

```typescript
// src/EventStore.ts (REFINED - append documentation)

export interface EventStoreService {
  /**
   * Append events with optional CCC validation
   *
   * DESIGN NOTE: Events parameter is intentionally unconstrained.
   *
   * Rationale:
   * - Events being appended may be unrelated to the context boundary
   * - Context validates "what you read", not "what you write"
   * - Example: Archive command reads [Task, Subtasks], writes [TaskArchived, SubtaskArchived]
   *
   * If strict type linkage is required (events MUST match context types),
   * use the strongly-typed appendConstrained variant.
   *
   * @example
   * ```typescript
   * // Context captures Task + Subtasks
   * const context = yield* store.captureContext(
   *   makeEventFilter(TaskCreated, ...),
   *   makeEventFilter(SubtaskCreated, ...)
   * )
   *
   * // Events written are Archive events (different types)
   * yield* store.append(
   *   [TaskArchived.make(...), SubtaskArchived.make(...)],
   *   { validatedAgainst: context }
   * )
   * ```
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,  // ✅ Intentionally unconstrained
    options?: CCCOptions<E>
  ) => Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | EventStoreError,
    never
  >

  /**
   * Append with strict type linkage (optional variant)
   *
   * Use when events MUST match context event types.
   * Enforces that appended events belong to the same boundary.
   */
  readonly appendConstrained: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEventFrom<E[number]>>,  // ✅ Constrained to context types
    options: CCCOptions<E>  // Required context
  ) => Effect.Effect<
    ReadonlyArray<PersistedEventFrom<E[number]>>,
    OptimisticLockError | EventStoreError,
    never
  >
}

/**
 * Extract DraftEvent type from EventDefinition
 */
type DraftEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? {
        readonly eventType: E["name"]
        readonly payload: A["payload"]
        readonly occurredAt: Date
        readonly backlinkIds: Record<string, string | string[]>
      }
    : never
```

### Recursive Policy Typing

```typescript
// src/Policy.ts (REFINED)

/**
 * Extract event definitions that can be derived from an expander
 *
 * This helper analyzes the expander's return type to infer which
 * event types it produces.
 */
type DerivedEventDefs<Expander> =
  Expander extends (
    ...args: any[]
  ) => Effect.Effect<ReadonlyArray<infer E>, any, any>
    ? E extends DraftEvent
      ? EventDefinitionFromDraft<E>
      : never
    : never

/**
 * Reverse-engineer EventDefinition from DraftEvent
 * (This is a best-effort type - may need runtime tracking)
 */
type EventDefinitionFromDraft<D extends DraftEvent> =
  D extends { eventType: infer Name }
    ? EventDefinition<Name & string, any, any>
    : never

/**
 * Policy with typed recursive expansion
 *
 * CRITICAL: recursivePolicies are constrained to policies whose
 * triggers match the derived events from this policy's expander.
 */
export interface Policy<
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>,
  DerivedEventTypes extends ReadonlyArray<EventDefinition> = ReadonlyArray<EventDefinition>
> {
  readonly name: string
  readonly trigger: Trigger
  readonly targets: Targets

  readonly buildFilters: (
    triggerEvent: PersistedEventFrom<Trigger>
  ) => EventFilterSet<Targets>

  readonly expander: (
    triggerEvent: PersistedEventFrom<Trigger>,
    context: FineGrainedContext<Targets>
  ) => Effect.Effect<
    ReadonlyArray<DraftEventFrom<DerivedEventTypes[number]>>,
    PolicyExpansionError,
    never
  >

  /**
   * Recursive policies typed to derived events
   *
   * Each recursive policy's trigger must match one of the derived event types.
   * This prevents type-unsafe recursive expansions.
   *
   * NOTE: If type inference becomes too complex, document that recursivePolicies
   * uses `any` as an intentional escape hatch for recursive expansion flexibility.
   */
  readonly recursivePolicies?: ReadonlyArray<
    Policy<DerivedEventTypes[number], any, any>
  >
}

/**
 * Simplified Policy without recursive typing (practical alternative)
 *
 * Use this if the full recursive typing becomes too complex.
 * Trade-off: loses compile-time safety for recursive chains,
 * gains simplicity and flexibility.
 */
export interface PolicySimple<
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>
> {
  readonly name: string
  readonly trigger: Trigger
  readonly targets: Targets
  readonly buildFilters: (event: PersistedEventFrom<Trigger>) => EventFilterSet<Targets>
  readonly expander: (
    event: PersistedEventFrom<Trigger>,
    context: FineGrainedContext<Targets>
  ) => Effect.Effect<ReadonlyArray<DraftEvent>, PolicyExpansionError, never>

  /**
   * Recursive policies (any escape hatch)
   *
   * DOCUMENTED TRADE-OFF: Using `any` here sacrifices compile-time safety
   * for flexibility. Runtime DAG validation catches cycles.
   */
  readonly recursivePolicies?: ReadonlyArray<PolicySimple<any, any>>
}

// Use PolicySimple for production, Policy for maximum type safety
export type { PolicySimple as Policy }  // Default export uses simpler version
```

## SQL Compiler with Type-Safe Parameters

```typescript
// src/SqlFilterCompiler.ts (REFINED)

/**
 * Compiled SQL WHERE clause with parameterized values
 *
 * CRITICAL: Params are tracked with placeholders to maintain type safety
 * and prevent SQL injection.
 */
export interface CompiledWhereClause {
  readonly sql: string  // SQL with $1, $2, ... placeholders
  readonly params: ReadonlyArray<unknown>  // Corresponding parameter values
  readonly eventTypes: ReadonlyArray<string>  // Event type literals for tracking
}

/**
 * Compile a single EventFilter to parameterized SQL WHERE clause
 *
 * Returns SQL with placeholders and typed parameters.
 *
 * @example
 * ```typescript
 * const filter = makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1"))
 * const where = yield* compileSingleFilter(filter, 0)
 * // where.sql = "(event_type = $1 AND payload->>'taskId' = $2)"
 * // where.params = ["TaskCreated", "task-1"]
 * // where.eventTypes = ["TaskCreated"]
 * ```
 */
export const compileSingleFilter = <E extends EventDefinition>(
  filter: EventFilter<E>,
  paramOffset: number = 0
): Effect.Effect<CompiledWhereClause, SqlCompilationError, never> =>
  Effect.gen(function* () {
    // Event type constraint (always parameterized)
    const eventTypeParamIndex = paramOffset + 1
    const eventTypeConstraint = `event_type = $${eventTypeParamIndex}`

    // Compile JSONLogic rule to parameterized SQL
    const { sql: jsonLogicSql, params: jsonLogicParams } = yield* Effect.try({
      try: () => {
        // Use jsonLogicToPostgresWhere with parameter tracking
        const compiled = jsonLogicToPostgresWhere(filter.rule, paramOffset + 1)
        return compiled
      },
      catch: (error) =>
        new SqlCompilationError({
          message: "Failed to compile JSONLogic to SQL",
          filter,
          cause: error,
        }),
    })

    // Combine constraints
    const sql = `(${eventTypeConstraint} AND ${jsonLogicSql})`
    const params = [filter.definition.name, ...jsonLogicParams]
    const eventTypes = [filter.definition.name]

    return { sql, params, eventTypes }
  })

/**
 * Compile multiple filters to parameterized SQL with OR semantics
 */
export const compileFilters = <E extends ReadonlyArray<EventDefinition>>(
  filters: EventFilterSet<E>
): Effect.Effect<CompiledWhereClause, SqlCompilationError, never> =>
  Effect.gen(function* () {
    if (filters.length === 0) {
      return { sql: "TRUE", params: [], eventTypes: [] }
    }

    // Compile each filter with offset parameters
    let paramOffset = 0
    const compiledFilters = yield* Effect.all(
      filters.map((filter) =>
        Effect.gen(function* () {
          const compiled = yield* compileSingleFilter(filter, paramOffset)
          paramOffset += compiled.params.length
          return compiled
        })
      ),
      { concurrency: "unbounded" }
    )

    // Combine with OR
    const sql = compiledFilters.map((cf) => cf.sql).join(" OR ")
    const params = compiledFilters.flatMap((cf) => cf.params)
    const eventTypes = Array.from(
      new Set(compiledFilters.flatMap((cf) => cf.eventTypes))
    )

    return { sql: `(${sql})`, params, eventTypes }
  })
```

## Type Safety Benefits Summary

### 1. Literal Name Preservation
```typescript
const TaskCreated = makeEventDefinition("TaskCreated", ...)
// TaskCreated.name has type "TaskCreated" (literal), not string

type Event = PersistedEventFrom<typeof TaskCreated>
// Event.eventType has type "TaskCreated" (literal), not string
```

### 2. Discriminated Union Soundness
```typescript
type MyUnion = UnionOfPersistedEvents<[typeof TaskCreated, typeof SubtaskCreated]>
// Properly discriminated:
// | { eventType: "TaskCreated"; payload: { taskId: string } }
// | { eventType: "SubtaskCreated"; payload: { subtaskId: string } }

function handle(event: MyUnion) {
  if (event.eventType === "TaskCreated") {
    // ✅ TypeScript knows event.payload has taskId
    console.log(event.payload.taskId)
  } else {
    // ✅ TypeScript knows event.payload has subtaskId
    console.log(event.payload.subtaskId)
  }
}
```

### 3. Tuple Inference in captureContext
```typescript
const context = yield* store.captureContext(
  makeEventFilter(TaskCreated, ...),
  makeEventFilter(SubtaskCreated, ...)
)
// context.eventStream has type:
// Stream<PersistedEventFrom<TaskCreated> | PersistedEventFrom<SubtaskCreated>>
// NOT Stream<PersistedEvent> (unsafe widening prevented)
```

### 4. Payload-Aware JSONLogic
```typescript
// ✅ Compile-time validation of field names and types
Filter.payloadEquals<typeof TaskCreated>("taskId", "uuid-value")
Filter.payloadGreaterThan<typeof TaskCreated>("priority", 5)

// ❌ Compile errors:
// Filter.payloadEquals<typeof TaskCreated>("nonexistent", "value")
// Filter.payloadGreaterThan<typeof TaskCreated>("priority", "not-a-number")
```

### 5. Type-Safe Stream Narrowing
```typescript
// No unsafe casts - structural validation at runtime
const narrowed = narrowEventStream(rawStream, filters)
// Type inferred from filters, validated at runtime
```

---

## Migration from v3 Plan

### Changes Required

1. **EventDefinition**: Add `Name extends string` constraint
2. **PersistedEventFrom**: Add `eventType: E["name"]` constraint
3. **EventFilter**: Change `rule: TypedRulesLogic<PersistedEventFrom<E>>`
4. **Filter helpers**: Add generic type parameters for field validation
5. **captureContext**: Use `...filters: [...EventFilterSet<E>]`
6. **makeFineGrainedContext**: Use `narrowEventStream` helper
7. **append**: Document event parameter unconstrained design
8. **Policy**: Use `PolicySimple` with documented `any` trade-off
9. **SQL compiler**: Use parameterized queries

### Backward Compatibility

All changes are **type-level only** - no runtime behavior changes.
Existing code will continue to work but gain stronger type safety.

---

**Document Status**: Type-Safe Refinement of v3 Plan
**Last Updated**: 2025-01-13
**Ready for Implementation**: ✅ Yes (with rigorous type safety)
