> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-integration-plan.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# CCC Integration Plan: Building on Existing Event Store

**Date:** 2025-01-13
**Status:** superseded by [2025-01-13-ccc-integration-plan-v2.md](2025-01-13-ccc-integration-plan-v2.md) — iterated to v2
**Architecture:** Command Context Consistency (CCC) layer on top of existing DAG event store

## Executive Summary

This plan integrates **Command Context Consistency (CCC)** into the existing `@routelab/eventstore-effect` implementation. Rather than replacing the current DAG expansion system, CCC adds a **consistency layer** that:

1. Captures **fine-grained contexts** through predicate-based event queries
2. Validates contexts haven't changed using **optimistic locking**
3. Enables **aggregateless command handling** without aggregate boundaries

## Architecture Overview

### Existing Foundation (Already Implemented)

```
EventDefinition → DraftEvent → PersistedEvent → ExpandedEvent
        ↓              ↓             ↓                ↓
   Schema DSL    In-Memory     Event Store      Backlink Graph
                                                  (with batching)
```

**Key Components:**
- **EventLayers.ts**: Three-layer type system with Effect Schema validation
- **Backlink.ts**: `Link.to()`, `Link.manyTo()` DSL for relationships
- **DAG.ts**: Type-level depth tracking with `Depth10` and `Prev` mappings
- **Expander.ts**: Recursive expansion using Effect Requests for batching

### New CCC Layer

```
Command → Fine-grained Context → Context Validation → Event Generation → Append with CCC
   ↓            ↓                       ↓                    ↓                 ↓
Predicates   Stream of         Re-execute query      Draft Events    Atomic write
             PersistedEvents   (atSequence check)                    with lock check
```

**Key Additions:**
- **EventPredicate.ts**: JSONLogic-style predicates for filtering PersistedEvents
- **FineGrainedContext.ts**: Streaming proof of logical state at a sequence
- **EventStore.ts**: Service interface with `captureContext` and `append` operations
- **CommandSlice.ts**: Command handler pattern with automatic CCC

## Core Types Architecture

### Layer 4: Event Predicates (NEW)

```typescript
// src/EventPredicate.ts

/**
 * JSONLogic-style predicate for filtering persisted events
 */
export interface EventPredicate {
  readonly field: string // e.g., "payload.taskId", "eventType", "backlinkIds.parent"
  readonly operator: "equals" | "in" | "contains" | "exists" | "gt" | "lt"
  readonly value: unknown
}

/**
 * Event filter - associates predicates with an EventDefinition
 *
 * This ensures type safety: you can only filter for events that
 * match the EventDefinition's schema.
 */
export interface EventFilter<E extends EventDefinition> {
  readonly definition: E
  readonly predicates: ReadonlyArray<EventPredicate>
}

/**
 * Helper to create type-safe event filters
 */
export const makeEventFilter = <E extends EventDefinition>(
  definition: E,
  predicates: ReadonlyArray<EventPredicate>
): EventFilter<E> => ({
  definition,
  predicates,
})

/**
 * Combine multiple filters with OR semantics
 * An event matches if it satisfies ANY of the provided filters
 */
export type EventFilterSet<E extends ReadonlyArray<EventDefinition>> = {
  readonly [K in keyof E]: EventFilter<E[K]>
}
```

### Layer 5: Fine-grained Context (NEW)

```typescript
// src/FineGrainedContext.ts

import { Stream } from "effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"
import type { EventFilterSet } from "./EventPredicate.js"

/**
 * Extract PersistedEvent type from EventDefinition
 */
export type PersistedEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? PersistedEvent<E["name"]> & { payload: A["payload"] }
    : never

/**
 * Union of PersistedEvents from a tuple of EventDefinitions
 */
export type UnionOfPersistedEvents<E extends ReadonlyArray<EventDefinition>> =
  PersistedEventFrom<E[number]>

/**
 * Fine-grained Context - a streaming proof of logical state
 *
 * This is NOT a query result. It is a CLAIM that:
 * "At sequence X, these predicates yielded this stream of events"
 *
 * The context acts as a "lease on a logical space" that must remain
 * unchanged for a command to execute successfully.
 *
 * @template E - Tuple of EventDefinitions defining this context's boundary
 */
export interface FineGrainedContext<E extends ReadonlyArray<EventDefinition>> {
  /**
   * Stream of events matching the predicates
   * Typed to the union of specific event types requested
   */
  readonly eventStream: Stream.Stream<UnionOfPersistedEvents<E>, never, never>

  /**
   * The sequence number at which this context was captured
   * Acts as the "temporal lock" for optimistic concurrency control
   */
  readonly atSequence: number

  /**
   * The predicates that define this context's logical boundary
   * Used for re-validation during append
   */
  readonly predicates: EventFilterSet<E>
}

/**
 * Options for Command Context Consistency validation
 */
export interface CCCOptions<E extends ReadonlyArray<EventDefinition>> {
  readonly validatedAgainst: FineGrainedContext<E>
}
```

### Layer 6: Event Store Service (NEW)

```typescript
// src/EventStore.ts

import { Context, Data, Effect, Stream } from "effect"
import type { DraftEvent, PersistedEvent, PersistedEventId } from "./EventLayers.js"
import type { EventDefinition } from "./EventLayers.js"
import type { FineGrainedContext, CCCOptions } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventPredicate.js"

/**
 * Optimistic lock error - context has changed
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedSequence: number
  readonly actualSequence: number
  readonly affectedPredicates: ReadonlyArray<string>
}> {}

/**
 * Event Store Service Interface
 */
export interface EventStoreService {
  /**
   * Capture a fine-grained context based on predicates
   *
   * Returns a streaming proof of the logical state at the current sequence.
   * The stream is typed to the union of the specific event types requested.
   *
   * @example
   * ```typescript
   * const context = yield* store.captureContext(
   *   makeEventFilter(TaskCreated, [
   *     { field: "payload.taskId", operator: "equals", value: taskId }
   *   ]),
   *   makeEventFilter(SubtaskCreated, [
   *     { field: "backlinkIds.parent", operator: "equals", value: taskId }
   *   ])
   * )
   *
   * // context.eventStream is typed as:
   * // Stream<PersistedEventFrom<TaskCreated> | PersistedEventFrom<SubtaskCreated>>
   * ```
   */
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: EventFilterSet<E>
  ) => Effect.Effect<FineGrainedContext<E>, never, never>

  /**
   * Append events with optional CCC validation
   *
   * If CCCOptions provided:
   * 1. Re-executes the context's predicates atomically
   * 2. Compares sequence numbers to detect concurrent modifications
   * 3. Only appends if context is unchanged (optimistic locking)
   *
   * @example
   * ```typescript
   * const newEvents = [
   *   TaskArchived.make({ taskId }),
   *   ...derivedEvents
   * ]
   *
   * yield* store.append(newEvents, { validatedAgainst: context })
   * ```
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never>

  /**
   * Read events by IDs (for expansion/hydration)
   * Used by the existing Expander.ts module
   */
  readonly readByIds: (
    ids: ReadonlyArray<PersistedEventId>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, never, never>

  /**
   * Subscribe to all events from a given sequence
   * Used by projectors
   */
  readonly subscribeFromSequence: (
    fromSequence: number
  ) => Stream.Stream<PersistedEvent, never, never>
}

/**
 * Event Store Context Tag
 */
export class EventStore extends Context.Tag("@routelab/EventStore")<
  EventStore,
  EventStoreService
>() {}
```

## Implementation Phases

### Phase 1: Predicate Engine

**Files:**
- `src/EventPredicate.ts` - Predicate types and filter constructors
- `src/PredicateEngine.ts` - Evaluation logic for predicates
- `test/PredicateEngine.test.ts` - Unit tests

#### Step 1.1: Create EventPredicate.ts

**Implementation:**

```typescript
// src/EventPredicate.ts

import type { EventDefinition } from "./EventLayers.js"

/**
 * Predicate operators for filtering events
 */
export type PredicateOperator =
  | "equals"      // field === value
  | "in"          // value.includes(field)
  | "contains"    // field.includes(value) (for arrays)
  | "exists"      // field !== undefined
  | "gt"          // field > value (numbers/dates)
  | "lt"          // field < value (numbers/dates)
  | "gte"         // field >= value
  | "lte"         // field <= value

/**
 * JSONLogic-style predicate for filtering persisted events
 */
export interface EventPredicate {
  readonly field: string
  readonly operator: PredicateOperator
  readonly value: unknown
}

/**
 * Event filter - predicates associated with an EventDefinition
 */
export interface EventFilter<E extends EventDefinition> {
  readonly definition: E
  readonly predicates: ReadonlyArray<EventPredicate>
}

/**
 * Type-safe filter set (tuple of filters)
 */
export type EventFilterSet<E extends ReadonlyArray<EventDefinition>> = {
  readonly [K in keyof E]: EventFilter<E[K]>
}

/**
 * Create a type-safe event filter
 */
export const makeEventFilter = <E extends EventDefinition>(
  definition: E,
  predicates: ReadonlyArray<EventPredicate>
): EventFilter<E> => ({
  definition,
  predicates,
})

/**
 * Predicate builder helpers for common patterns
 */
export const P = {
  /** field === value */
  equals: (field: string, value: unknown): EventPredicate => ({
    field,
    operator: "equals",
    value,
  }),

  /** value.includes(field) */
  in: (field: string, values: ReadonlyArray<unknown>): EventPredicate => ({
    field,
    operator: "in",
    value: values,
  }),

  /** field.includes(value) */
  contains: (field: string, value: unknown): EventPredicate => ({
    field,
    operator: "contains",
    value,
  }),

  /** field !== undefined */
  exists: (field: string): EventPredicate => ({
    field,
    operator: "exists",
    value: true,
  }),

  /** field > value */
  gt: (field: string, value: number | Date): EventPredicate => ({
    field,
    operator: "gt",
    value,
  }),

  /** field < value */
  lt: (field: string, value: number | Date): EventPredicate => ({
    field,
    operator: "lt",
    value,
  }),
}
```

**Run:** `pnpm build`
**Expected:** Types compile successfully

#### Step 1.2: Create PredicateEngine.ts

**Implementation:**

```typescript
// src/PredicateEngine.ts

import type { PersistedEvent } from "./EventLayers.js"
import type { EventPredicate, EventFilter, EventFilterSet } from "./EventPredicate.js"
import type { EventDefinition } from "./EventLayers.js"

/**
 * Extract nested value from object using lodash-style path
 *
 * @example
 * getNestedValue({ payload: { taskId: "123" } }, "payload.taskId") // "123"
 * getNestedValue({ backlinkIds: { parent: "abc" } }, "backlinkIds.parent") // "abc"
 */
const getNestedValue = (obj: any, path: string): unknown => {
  const parts = path.split(".")
  let current = obj

  for (const part of parts) {
    if (current == null) return undefined
    current = current[part]
  }

  return current
}

/**
 * Evaluate a single predicate against a persisted event
 */
const evaluatePredicate = (
  event: PersistedEvent,
  predicate: EventPredicate
): boolean => {
  const value = getNestedValue(event, predicate.field)

  switch (predicate.operator) {
    case "equals":
      return value === predicate.value

    case "in":
      return Array.isArray(predicate.value) && predicate.value.includes(value)

    case "contains":
      return Array.isArray(value) && value.includes(predicate.value)

    case "exists":
      return value !== undefined

    case "gt":
      if (typeof value === "number" && typeof predicate.value === "number") {
        return value > predicate.value
      }
      if (value instanceof Date && predicate.value instanceof Date) {
        return value.getTime() > predicate.value.getTime()
      }
      return false

    case "lt":
      if (typeof value === "number" && typeof predicate.value === "number") {
        return value < predicate.value
      }
      if (value instanceof Date && predicate.value instanceof Date) {
        return value.getTime() < predicate.value.getTime()
      }
      return false

    case "gte":
      if (typeof value === "number" && typeof predicate.value === "number") {
        return value >= predicate.value
      }
      if (value instanceof Date && predicate.value instanceof Date) {
        return value.getTime() >= predicate.value.getTime()
      }
      return false

    case "lte":
      if (typeof value === "number" && typeof predicate.value === "number") {
        return value <= predicate.value
      }
      if (value instanceof Date && predicate.value instanceof Date) {
        return value.getTime() <= predicate.value.getTime()
      }
      return false

    default:
      return false
  }
}

/**
 * Check if an event matches ALL predicates in a filter (AND semantics)
 */
const matchesFilter = <E extends EventDefinition>(
  event: PersistedEvent,
  filter: EventFilter<E>
): boolean => {
  // First check: event type must match
  if (event.eventType !== filter.definition.name) {
    return false
  }

  // Then check: all predicates must be true (AND)
  return filter.predicates.every((predicate) =>
    evaluatePredicate(event, predicate)
  )
}

/**
 * Filter events using multiple filters (OR semantics)
 *
 * An event matches if it satisfies ANY of the provided filters.
 * Within a filter, ALL predicates must match (AND).
 *
 * This gives us: (Filter1 AND) OR (Filter2 AND) OR (Filter3 AND)
 */
export const filterEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
): ReadonlyArray<PersistedEvent> => {
  return events.filter((event) =>
    filters.some((filter) => matchesFilter(event, filter))
  )
}

/**
 * Count events matching filters (for optimizations)
 */
export const countMatchingEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
): number => {
  return filterEvents(events, filters).length
}
```

**Run:** `pnpm build`
**Expected:** Predicate engine compiles

#### Step 1.3: Write predicate engine tests

```typescript
// test/PredicateEngine.test.ts

import { describe, it, expect } from "vitest"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, P } from "../src/EventPredicate.js"
import { filterEvents } from "../src/PredicateEngine.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"

describe("PredicateEngine", () => {
  const TaskCreated = makeEventDefinition(
    "TaskCreated",
    1,
    { taskId: S.UUID, title: S.String, priority: S.Number },
    {},
    { title: "Task Created", description: "..." }
  )

  const SubtaskCreated = makeEventDefinition(
    "SubtaskCreated",
    1,
    { subtaskId: S.UUID, title: S.String },
    { parent: Link.to("TaskCreated", "Parent task") },
    { title: "Subtask Created", description: "..." }
  )

  const mockEvents: Array<PersistedEvent> = [
    {
      id: "event-1" as any,
      eventType: "TaskCreated",
      payload: { taskId: "task-1", title: "Main Task", priority: 3 },
      occurredAt: new Date("2024-01-01"),
      persistedAt: new Date("2024-01-01"),
      sequenceNumber: 1,
      backlinkIds: {},
    },
    {
      id: "event-2" as any,
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-1", title: "Subtask 1" },
      occurredAt: new Date("2024-01-02"),
      persistedAt: new Date("2024-01-02"),
      sequenceNumber: 2,
      backlinkIds: { parent: "event-1" },
    },
    {
      id: "event-3" as any,
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-2", title: "Subtask 2" },
      occurredAt: new Date("2024-01-03"),
      persistedAt: new Date("2024-01-03"),
      sequenceNumber: 3,
      backlinkIds: { parent: "event-1" },
    },
  ]

  it("should filter events by eventType and payload field", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
    ])

    expect(filtered.length).toBe(1)
    expect(filtered[0].eventType).toBe("TaskCreated")
  })

  it("should filter events by backlinkIds", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(SubtaskCreated, [
        P.equals("backlinkIds.parent", "event-1"),
      ]),
    ])

    expect(filtered.length).toBe(2)
    expect(filtered.every((e) => e.eventType === "SubtaskCreated")).toBe(true)
  })

  it("should support OR semantics across multiple filters", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
      makeEventFilter(SubtaskCreated, [
        P.equals("payload.subtaskId", "sub-1"),
      ]),
    ])

    expect(filtered.length).toBe(2) // TaskCreated + 1 SubtaskCreated
  })

  it("should support AND semantics within a filter", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(TaskCreated, [
        P.equals("payload.taskId", "task-1"),
        P.gt("payload.priority", 2),
      ]),
    ])

    expect(filtered.length).toBe(1)
  })

  it("should return empty array when no events match", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(TaskCreated, [P.equals("payload.taskId", "nonexistent")]),
    ])

    expect(filtered.length).toBe(0)
  })

  it("should support 'in' operator", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(SubtaskCreated, [
        P.in("payload.subtaskId", ["sub-1", "sub-2"]),
      ]),
    ])

    expect(filtered.length).toBe(2)
  })

  it("should support 'exists' operator", () => {
    const filtered = filterEvents(mockEvents, [
      makeEventFilter(SubtaskCreated, [P.exists("backlinkIds.parent")]),
    ])

    expect(filtered.length).toBe(2)
  })
})
```

**Run:** `pnpm test -- PredicateEngine.test.ts`
**Expected:** All predicate tests pass

---

### Phase 2: Fine-grained Context

**Files:**
- `src/FineGrainedContext.ts` - Context types and utilities
- `test/FineGrainedContext.test.ts` - Type safety tests

#### Step 2.1: Create FineGrainedContext.ts

```typescript
// src/FineGrainedContext.ts

import { Stream, Schema as S } from "effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"
import type { EventFilterSet } from "./EventPredicate.js"

/**
 * Extract the PersistedEvent type from an EventDefinition
 *
 * This utility ensures the stream is typed to the specific events
 * requested by the filters.
 */
export type PersistedEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? PersistedEvent<E["name"]> & {
        readonly payload: A["payload"]
      }
    : never

/**
 * Union of PersistedEvents from a tuple of EventDefinitions
 */
export type UnionOfPersistedEvents<E extends ReadonlyArray<EventDefinition>> =
  PersistedEventFrom<E[number]>

/**
 * Fine-grained Context - a streaming proof of logical state
 *
 * This is NOT a query result. It is a CLAIM that:
 * "At sequence X, these predicates yielded this stream of events"
 *
 * The context acts as a "lease on a logical space" that must remain
 * unchanged for a command to execute successfully.
 *
 * @template E - Tuple of EventDefinitions defining this context's boundary
 */
export interface FineGrainedContext<E extends ReadonlyArray<EventDefinition>> {
  /**
   * Stream of events matching the predicates
   * Typed to the union of specific event types requested
   */
  readonly eventStream: Stream.Stream<UnionOfPersistedEvents<E>, never, never>

  /**
   * The sequence number at which this context was captured
   * Acts as the "temporal lock" for optimistic concurrency control
   */
  readonly atSequence: number

  /**
   * The predicates that define this context's logical boundary
   * Used for re-validation during append
   */
  readonly predicates: EventFilterSet<E>
}

/**
 * Options for Command Context Consistency validation
 */
export interface CCCOptions<E extends ReadonlyArray<EventDefinition>> {
  readonly validatedAgainst: FineGrainedContext<E>
}

/**
 * Create a context from filtered events
 *
 * Helper for in-memory implementations
 */
export const makeFineGrainedContext = <
  E extends ReadonlyArray<EventDefinition>
>(
  events: ReadonlyArray<PersistedEvent>,
  predicates: EventFilterSet<E>
): FineGrainedContext<E> => {
  const atSequence =
    events.length > 0 ? events[events.length - 1].sequenceNumber : 0

  return {
    eventStream: Stream.fromIterable(events) as Stream.Stream<
      UnionOfPersistedEvents<E>,
      never,
      never
    >,
    atSequence,
    predicates,
  }
}
```

**Run:** `pnpm build`
**Expected:** Fine-grained context types compile

#### Step 2.2: Write context type tests

```typescript
// test/FineGrainedContext.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Stream } from "effect"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, P } from "../src/EventPredicate.js"
import { makeFineGrainedContext } from "../src/FineGrainedContext.ts"
import { Schema as S } from "effect"
import type { PersistedEvent } from "../src/EventLayers.js"

describe("FineGrainedContext - Type Safety", () => {
  const TaskCreated = makeEventDefinition(
    "TaskCreated",
    1,
    { taskId: S.UUID, title: S.String },
    {},
    { title: "Task Created", description: "..." }
  )

  const SubtaskCreated = makeEventDefinition(
    "SubtaskCreated",
    1,
    { subtaskId: S.UUID, title: S.String },
    {},
    { title: "Subtask Created", description: "..." }
  )

  const mockEvents: Array<PersistedEvent> = [
    {
      id: "event-1" as any,
      eventType: "TaskCreated",
      payload: { taskId: "task-1", title: "Main Task" },
      occurredAt: new Date(),
      persistedAt: new Date(),
      sequenceNumber: 1,
      backlinkIds: {},
    },
    {
      id: "event-2" as any,
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-1", title: "Subtask 1" },
      occurredAt: new Date(),
      persistedAt: new Date(),
      sequenceNumber: 2,
      backlinkIds: {},
    },
  ]

  it("should create context with correct atSequence", () => {
    const context = makeFineGrainedContext(mockEvents, [
      makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
    ])

    expect(context.atSequence).toBe(2)
  })

  it("should provide type-safe stream access", async () => {
    const context = makeFineGrainedContext(mockEvents, [
      makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
      makeEventFilter(SubtaskCreated, [
        P.equals("payload.subtaskId", "sub-1"),
      ]),
    ])

    // TypeScript should know the stream type is:
    // Stream<PersistedEventFrom<TaskCreated> | PersistedEventFrom<SubtaskCreated>>

    const collected = await Effect.runPromise(
      Stream.runCollect(context.eventStream)
    )

    expect(collected.length).toBe(2)
  })
})
```

**Run:** `pnpm test -- FineGrainedContext.test.ts`
**Expected:** Type safety tests pass

---

### Phase 3: Memory Event Store with CCC

**Files:**
- `src/MemoryEventStore.ts` - In-memory implementation
- `test/MemoryEventStore.test.ts` - CCC behavior tests

#### Step 3.1: Create MemoryEventStore.ts

```typescript
// src/MemoryEventStore.ts

import { Context, Data, Effect, Ref, Stream } from "effect"
import type { EventDefinition, DraftEvent, PersistedEvent, PersistedEventId } from "./EventLayers.js"
import type { EventFilterSet } from "./EventPredicate.js"
import { filterEvents } from "./PredicateEngine.js"
import { makeFineGrainedContext } from "./FineGrainedContext.js"
import type { FineGrainedContext, CCCOptions } from "./FineGrainedContext.js"

/**
 * Optimistic lock error - context has changed
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedSequence: number
  readonly actualSequence: number
  readonly affectedPredicates: ReadonlyArray<string>
}> {}

/**
 * Event Store Service Interface
 */
export interface EventStoreService {
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: EventFilterSet<E>
  ) => Effect.Effect<FineGrainedContext<E>, never, never>

  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never>

  readonly readByIds: (
    ids: ReadonlyArray<PersistedEventId>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, never, never>

  readonly subscribeFromSequence: (
    fromSequence: number
  ) => Stream.Stream<PersistedEvent, never, never>
}

/**
 * Event Store Context Tag
 */
export class EventStore extends Context.Tag("@routelab/EventStore")<
  EventStore,
  EventStoreService
>() {}

/**
 * Create an in-memory Event Store implementation
 */
export const makeMemoryEventStore = Effect.gen(function* () {
  // In-memory storage
  const eventsRef = yield* Ref.make<ReadonlyArray<PersistedEvent>>([])
  const sequenceRef = yield* Ref.make(0)

  /**
   * Capture a fine-grained context
   */
  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: EventFilterSet<E>
  ): Effect.Effect<FineGrainedContext<E>, never, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      const filtered = filterEvents(allEvents, predicates)

      return makeFineGrainedContext(filtered, predicates)
    })

  /**
   * Append events with optional CCC validation
   */
  const append = <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never> =>
    Effect.gen(function* () {
      // CCC Validation: Re-execute predicates if context provided
      if (options) {
        const allEvents = yield* Ref.get(eventsRef)
        const currentFiltered = filterEvents(
          allEvents,
          options.validatedAgainst.predicates
        )

        const currentSequence =
          currentFiltered.length > 0
            ? currentFiltered[currentFiltered.length - 1].sequenceNumber
            : 0

        if (currentSequence !== options.validatedAgainst.atSequence) {
          yield* Effect.fail(
            new OptimisticLockError({
              message: "Context has changed: concurrent modification detected",
              expectedSequence: options.validatedAgainst.atSequence,
              actualSequence: currentSequence,
              affectedPredicates: options.validatedAgainst.predicates.map(
                (p) => p.definition.name
              ),
            })
          )
        }
      }

      // Atomic append: assign IDs and sequence numbers
      const nextSeq = yield* Ref.getAndUpdate(
        sequenceRef,
        (n) => n + events.length
      )
      const now = new Date()

      const persistedEvents = events.map((event, i) => ({
        ...event,
        id: crypto.randomUUID() as PersistedEventId,
        persistedAt: now,
        sequenceNumber: nextSeq + i + 1,
      }))

      yield* Ref.update(eventsRef, (current) => [
        ...current,
        ...persistedEvents,
      ])

      return persistedEvents
    })

  /**
   * Read events by IDs
   */
  const readByIds = (
    ids: ReadonlyArray<PersistedEventId>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, never, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      return allEvents.filter((e) => ids.includes(e.id))
    })

  /**
   * Subscribe to events from a sequence
   */
  const subscribeFromSequence = (
    fromSequence: number
  ): Stream.Stream<PersistedEvent, never, never> =>
    Stream.fromEffect(Ref.get(eventsRef)).pipe(
      Stream.flatMap(events =>
        Stream.fromIterable(events.filter(e => e.sequenceNumber >= fromSequence))
      )
    )

  return EventStore.of({
    captureContext,
    append,
    readByIds,
    subscribeFromSequence,
  })
})

/**
 * Memory Event Store Layer
 */
export const MemoryEventStoreLayer = Layer.effect(EventStore, makeMemoryEventStore)
```

**Run:** `pnpm build`
**Expected:** Memory event store compiles

#### Step 3.2: Write CCC behavior tests

```typescript
// test/MemoryEventStore.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Either, Stream, Layer } from "effect"
import { makeMemoryEventStore, EventStore, OptimisticLockError } from "../src/MemoryEventStore.js"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, P } from "../src/EventPredicate.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"

describe("MemoryEventStore - CCC Behavior", () => {
  const TaskCreated = makeEventDefinition(
    "TaskCreated",
    1,
    { taskId: S.UUID, title: S.String },
    {},
    { title: "Task Created", description: "..." }
  )

  const SubtaskCreated = makeEventDefinition(
    "SubtaskCreated",
    1,
    { subtaskId: S.UUID, title: S.String },
    { parent: Link.to("TaskCreated", "Parent task") },
    { title: "Subtask Created", description: "..." }
  )

  it.effect("should capture context with type-safe stream", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      // Seed data
      yield* store.append([
        {
          eventType: "TaskCreated",
          payload: { taskId: "task-1", title: "Main" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
        {
          eventType: "SubtaskCreated",
          payload: { subtaskId: "sub-1", title: "Sub 1" },
          occurredAt: new Date(),
          backlinkIds: { parent: "task-1" },
        },
      ])

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
        makeEventFilter(SubtaskCreated, [
          P.equals("backlinkIds.parent", "task-1"),
        ])
      )

      // Collect stream
      const events = yield* Stream.runCollect(context.eventStream)

      expect(events.length).toBe(2)
      expect(context.atSequence).toBe(2)
    })
  )

  it.effect("should detect concurrent modifications with CCC", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      // Seed task
      yield* store.append([
        {
          eventType: "TaskCreated",
          payload: { taskId: "task-1", title: "Main" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
      ])

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")]),
        makeEventFilter(SubtaskCreated, [
          P.equals("backlinkIds.parent", "task-1"),
        ])
      )

      // Concurrent modification: another process adds a subtask
      yield* store.append([
        {
          eventType: "SubtaskCreated",
          payload: { subtaskId: "sub-3", title: "Sub 3" },
          occurredAt: new Date(),
          backlinkIds: { parent: "task-1" },
        },
      ])

      // Try to append with stale context - should fail
      const result = yield* Effect.either(
        store.append(
          [
            {
              eventType: "TaskArchived",
              payload: { taskId: "task-1" },
              occurredAt: new Date(),
              backlinkIds: {},
            },
          ],
          { validatedAgainst: context }
        )
      )

      expect(Either.isLeft(result)).toBe(true)
      if (Either.isLeft(result)) {
        expect(result.left).toBeInstanceOf(OptimisticLockError)
        expect(result.left.expectedSequence).toBe(1)
        expect(result.left.actualSequence).toBe(2)
      }
    })
  )

  it.effect("should allow append when context is unchanged", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      yield* store.append([
        {
          eventType: "TaskCreated",
          payload: { taskId: "task-1", title: "Main" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
      ])

      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [P.equals("payload.taskId", "task-1")])
      )

      // No concurrent modifications - append should succeed
      const result = yield* store.append(
        [
          {
            eventType: "TaskArchived",
            payload: { taskId: "task-1" },
            occurredAt: new Date(),
            backlinkIds: {},
          },
        ],
        { validatedAgainst: context }
      )

      expect(result.length).toBe(1)
      expect(result[0].eventType).toBe("TaskArchived")
    })
  )
})
```

**Run:** `pnpm test -- MemoryEventStore.test.ts`
**Expected:** All CCC tests pass

---

### Phase 4: Command Slice Pattern

**Files:**
- `src/CommandSlice.ts` - Command handler utilities
- `test/CommandSlice.test.ts` - Event expander tests

#### Step 4.1: Create CommandSlice.ts

```typescript
// src/CommandSlice.ts

import { Effect, Option, Stream } from "effect"
import type { EventDefinition, DraftEvent, PersistedEvent } from "./EventLayers.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventPredicate.js"
import type { EventStoreService, OptimisticLockError } from "./MemoryEventStore.js"
import { EventStore } from "./MemoryEventStore.js"

/**
 * Command handler function type
 *
 * Takes a command and its captured context stream, produces new events
 */
export type CommandHandler<
  Cmd,
  E extends ReadonlyArray<EventDefinition>,
  Err = never
> = (
  command: Cmd,
  context: FineGrainedContext<E>
) => Effect.Effect<ReadonlyArray<DraftEvent>, Err, never>

/**
 * Command slice configuration
 */
export interface CommandSliceConfig<
  Cmd,
  E extends ReadonlyArray<EventDefinition>,
  Err = never
> {
  /**
   * Define the predicates that constitute this command's logical boundary
   */
  readonly contextPredicates: (cmd: Cmd) => EventFilterSet<E>

  /**
   * Handle the command given its captured context
   */
  readonly handler: CommandHandler<Cmd, E, Err>
}

/**
 * Create a command slice with automatic CCC
 *
 * This pattern:
 * 1. Captures context based on command-specific predicates
 * 2. Runs command handler to derive events from context
 * 3. Appends with CCC validation
 *
 * @example
 * ```typescript
 * const archiveTaskSlice = makeCommandSlice({
 *   contextPredicates: (cmd) => [
 *     makeEventFilter(TaskCreated, [P.equals("payload.taskId", cmd.taskId)]),
 *     makeEventFilter(SubtaskCreated, [P.equals("backlinkIds.parent", cmd.taskId)])
 *   ],
 *   handler: (cmd, context) => expandEvents(context, ...)
 * })
 *
 * // Usage:
 * yield* archiveTaskSlice({ taskId: "task-1" })
 * ```
 */
export const makeCommandSlice = <
  Cmd,
  E extends ReadonlyArray<EventDefinition>,
  Err = never
>(
  config: CommandSliceConfig<Cmd, E, Err>
) => {
  return (command: Cmd): Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | Err,
    EventStore
  > =>
    Effect.gen(function* () {
      const store = yield* EventStore

      // 1. Capture context based on command-specific predicates
      const predicates = config.contextPredicates(command)
      const context = yield* store.captureContext(...predicates)

      // 2. Run command handler to derive events from context
      const newEvents = yield* config.handler(command, context)

      // 3. Append with CCC validation
      return yield* store.append(newEvents, { validatedAgainst: context })
    })
}

/**
 * Event Expander pattern - derive multiple events from a context stream
 *
 * This is a common pattern in aggregateless event sourcing where a single
 * command cascades into multiple events by processing the context stream.
 *
 * @example Archive all files in a folder
 * ```typescript
 * const archiveEvents = yield* expandEvents(context, (event) => {
 *   if (event.eventType === "FileCreated") {
 *     return Option.some({
 *       eventType: "FileArchived",
 *       payload: { fileId: event.payload.fileId },
 *       occurredAt: new Date(),
 *       backlinkIds: { file: event.id }
 *     })
 *   }
 *   return Option.none()
 * })
 * ```
 */
export const expandEvents = <E extends ReadonlyArray<EventDefinition>>(
  context: FineGrainedContext<E>,
  expander: (
    event: UnionOfPersistedEvents<E>
  ) => Option.Option<DraftEvent>
): Effect.Effect<ReadonlyArray<DraftEvent>, never, never> =>
  context.eventStream.pipe(
    Stream.filterMap(expander),
    Stream.runCollect,
    Effect.map((chunk) => Array.from(chunk))
  )
```

**Run:** `pnpm build`
**Expected:** Command slice pattern compiles

#### Step 4.2: Write event expander tests

```typescript
// test/CommandSlice.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Option, Layer } from "effect"
import { makeMemoryEventStore, EventStore } from "../src/MemoryEventStore.js"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, P } from "../src/EventPredicate.js"
import { makeCommandSlice, expandEvents } from "../src/CommandSlice.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"

describe("CommandSlice - Event Expander Pattern", () => {
  const FolderCreated = makeEventDefinition(
    "FolderCreated",
    1,
    { folderId: S.UUID, name: S.String },
    {},
    { title: "Folder Created", description: "..." }
  )

  const FileCreated = makeEventDefinition(
    "FileCreated",
    1,
    { fileId: S.UUID, name: S.String },
    { folder: Link.to("FolderCreated", "Parent folder") },
    { title: "File Created", description: "..." }
  )

  const FolderArchived = makeEventDefinition(
    "FolderArchived",
    1,
    { folderId: S.UUID },
    { folder: Link.to("FolderCreated", "Archived folder") },
    { title: "Folder Archived", description: "..." }
  )

  const FileArchived = makeEventDefinition(
    "FileArchived",
    1,
    { fileId: S.UUID },
    { file: Link.to("FileCreated", "Archived file") },
    { title: "File Archived", description: "..." }
  )

  interface ArchiveFolderCommand {
    folderId: string
  }

  const archiveFolderSlice = makeCommandSlice<
    ArchiveFolderCommand,
    [typeof FolderCreated, typeof FileCreated]
  >({
    contextPredicates: (cmd) => [
      makeEventFilter(FolderCreated, [
        P.equals("payload.folderId", cmd.folderId),
      ]),
      makeEventFilter(FileCreated, [
        P.equals("backlinkIds.folder", cmd.folderId),
      ]),
    ],

    handler: (cmd, context) =>
      Effect.gen(function* () {
        // Expand context stream into archive events
        const archiveEvents = yield* expandEvents(context, (event) => {
          if (event.eventType === "FileCreated") {
            return Option.some({
              eventType: "FileArchived",
              payload: { fileId: event.payload.fileId },
              occurredAt: new Date(),
              backlinkIds: { file: event.id },
            })
          }
          if (event.eventType === "FolderCreated") {
            return Option.some({
              eventType: "FolderArchived",
              payload: { folderId: event.payload.folderId },
              occurredAt: new Date(),
              backlinkIds: { folder: event.id },
            })
          }
          return Option.none()
        })

        return archiveEvents
      }),
  })

  it.effect("should archive folder and all its files atomically", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      // Seed data: folder with 3 files
      yield* store.append([
        {
          eventType: "FolderCreated",
          payload: { folderId: "folder-1", name: "Documents" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-1", name: "doc1.txt" },
          occurredAt: new Date(),
          backlinkIds: { folder: "folder-1" },
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-2", name: "doc2.txt" },
          occurredAt: new Date(),
          backlinkIds: { folder: "folder-1" },
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-3", name: "doc3.txt" },
          occurredAt: new Date(),
          backlinkIds: { folder: "folder-1" },
        },
      ])

      // Execute archive command
      const result = yield* archiveFolderSlice({ folderId: "folder-1" }).pipe(
        Effect.provideService(EventStore, store)
      )

      // Should generate 4 archive events (1 folder + 3 files)
      expect(result.length).toBe(4)
      expect(result.filter((e) => e.eventType === "FolderArchived").length).toBe(
        1
      )
      expect(result.filter((e) => e.eventType === "FileArchived").length).toBe(3)
    })
  )

  it.effect("should fail if a file is added concurrently", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      yield* store.append([
        {
          eventType: "FolderCreated",
          payload: { folderId: "folder-1", name: "Documents" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
      ])

      // Capture context manually
      const context = yield* store.captureContext(
        makeEventFilter(FolderCreated, [
          P.equals("payload.folderId", "folder-1"),
        ]),
        makeEventFilter(FileCreated, [
          P.equals("backlinkIds.folder", "folder-1"),
        ])
      )

      // Concurrent modification
      yield* store.append([
        {
          eventType: "FileCreated",
          payload: { fileId: "file-concurrent", name: "concurrent.txt" },
          occurredAt: new Date(),
          backlinkIds: { folder: "folder-1" },
        },
      ])

      // Try to append with stale context
      const result = yield* Effect.either(
        store.append(
          [
            {
              eventType: "FolderArchived",
              payload: { folderId: "folder-1" },
              occurredAt: new Date(),
              backlinkIds: {},
            },
          ],
          { validatedAgainst: context }
        )
      )

      expect(Either.isLeft(result)).toBe(true)
    })
  )
})
```

**Run:** `pnpm test -- CommandSlice.test.ts`
**Expected:** Event expander tests pass

---

### Phase 5: Integration & Documentation

**Files:**
- `src/index.ts` - Public exports
- `README.md` - Updated documentation
- `examples/task-management.ts` - Complete example

#### Step 5.1: Update exports

```typescript
// src/index.ts

// Re-export existing modules
export * from "./EventLayers.js"
export * from "./Backlink.js"
export * from "./DAG.js"
export * from "./Expander.js"

// Export new CCC modules
export * from "./EventPredicate.js"
export * from "./PredicateEngine.js"
export * from "./FineGrainedContext.js"
export * from "./MemoryEventStore.js"
export * from "./CommandSlice.js"

// Re-export key types for convenience
export type {
  EventDefinition,
  DraftEvent,
  PersistedEvent,
  PersistedEventId,
} from "./EventLayers.js"

export type {
  FineGrainedContext,
  CCCOptions,
} from "./FineGrainedContext.js"

export type {
  EventFilter,
  EventFilterSet,
  EventPredicate,
} from "./EventPredicate.js"

export type {
  CommandHandler,
  CommandSliceConfig,
} from "./CommandSlice.js"
```

**Run:** `pnpm build`
**Expected:** Package builds with all exports

#### Step 5.2: Create comprehensive example

See the full example in the original plan document (`examples/task-management.ts`)

#### Step 5.3: Update README.md

Add sections on:
- CCC architecture overview
- Fine-grained contexts as proofs
- Command slice pattern
- Event expander examples
- Migration from aggregate-based systems

---

## Integration with Existing System

### How CCC Complements DAG Expansion

The CCC layer and the DAG expansion system serve **different purposes**:

1. **CCC (Command Context Consistency)**:
   - **Purpose**: Ensure consistency during command execution
   - **Operates on**: PersistedEvents (flat, queryable)
   - **Used by**: Command handlers to validate logical boundaries
   - **Pattern**: Predicates → Context → Validation → Append

2. **DAG Expansion**:
   - **Purpose**: Navigate event graphs for projections/queries
   - **Operates on**: PersistedEvents → ExpandedEvents (nested, hydrated)
   - **Used by**: Projectors, read models, UI queries
   - **Pattern**: Event ID → Resolve backlinks → Recursive expansion

### Using Both Together

```typescript
// Command handler uses CCC for consistency
const archiveTaskCommand = makeCommandSlice({
  contextPredicates: (cmd) => [
    makeEventFilter(TaskCreated, [P.equals("payload.taskId", cmd.taskId)]),
    makeEventFilter(SubtaskCreated, [P.equals("backlinkIds.parent", cmd.taskId)])
  ],
  handler: (cmd, context) => expandEvents(context, ...)
})

// Projector uses DAG expansion for read models
const projectTask = (event: PersistedEvent<"TaskCreated">) =>
  Effect.gen(function* () {
    // Expand task with all subtasks (depth 2)
    const task = yield* expand(event, MyRegistry, resolver, 2)

    // Now we have nested structure for display
    const subtasks = task.backlinks.subtasks // Fully typed array

    // Write to read model
    yield* db.insert("tasks", {
      id: task.payload.taskId,
      title: task.payload.title,
      subtask_count: subtasks.length
    })
  })
```

### Compatibility with Existing Code

**No Breaking Changes:**
- All existing `expand()` and `makeEventResolver()` code works unchanged
- Event definitions using `makeEventDefinition()` and `Link` DSL remain the same
- Existing projectors continue to work without modification

**New Capabilities:**
- Commands can now use CCC for fine-grained consistency
- No need to design aggregate boundaries upfront
- Context boundaries are dynamic (determined by predicates at runtime)

---

## Testing Strategy

### Unit Tests
- ✅ Predicate evaluation (all operators)
- ✅ Filter matching (AND/OR semantics)
- ✅ Context capture type safety
- ✅ CCC validation logic

### Integration Tests
- ✅ Concurrent command execution
- ✅ Optimistic lock detection
- ✅ Event expander patterns
- ✅ Stream-based context processing

### Property Tests (Future)
- CCC never allows inconsistent appends
- Context capture is idempotent
- Predicate evaluation is deterministic

---

## Success Criteria

- ✅ Type-safe context capture with union types
- ✅ CCC prevents all phantom reads in tests
- ✅ Event expander pattern demonstrated
- ✅ No breaking changes to existing DAG expansion
- ✅ Full documentation with examples
- ✅ All tests pass with >90% coverage

---

## Next Steps

1. **Phase 1**: Implement predicate engine (2-3 hours)
2. **Phase 2**: Implement fine-grained context types (1-2 hours)
3. **Phase 3**: Implement memory event store with CCC (3-4 hours)
4. **Phase 4**: Implement command slice pattern (2-3 hours)
5. **Phase 5**: Documentation and examples (2-3 hours)

**Total Estimated Time**: 10-15 hours

**Dependencies**: None (builds on existing foundation)

---

**Document Status**: Implementation Plan
**Last Updated**: 2025-01-13
**Architecture**: CCC integration on top of existing DAG event store
**Ready for Implementation**: ✅ Yes
