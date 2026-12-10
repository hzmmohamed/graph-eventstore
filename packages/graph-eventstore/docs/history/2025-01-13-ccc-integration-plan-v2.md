> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-integration-plan-v2.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# CCC Integration Plan v2: Using JSONLogic-Effect

**Date:** 2025-01-13
**Status:** superseded by [2025-01-13-ccc-integration-plan-v3.md](2025-01-13-ccc-integration-plan-v3.md) — iterated to v3
**Architecture:** Command Context Consistency (CCC) layer using `@routelab/json-logic-effect`

## Executive Summary

This plan integrates **Command Context Consistency (CCC)** into `@routelab/eventstore-effect` by leveraging the existing `@routelab/json-logic-effect` package for type-safe predicate evaluation. This eliminates the need for a custom predicate engine while providing:

1. **Type-safe event filtering** using JSONLogic predicates
2. **Fine-grained contexts** as streaming proofs of logical state
3. **Optimistic locking** through context re-validation

## Architecture Overview

### Existing Foundation

```
EventDefinition → DraftEvent → PersistedEvent → ExpandedEvent
        ↓              ↓             ↓                ↓
   Schema DSL    In-Memory     Event Store      Backlink Graph
                                                  (with batching)
```

**Already Implemented:**
- **EventLayers.ts**: Three-layer type system
- **Backlink.ts**: `Link.to()` DSL for relationships
- **DAG.ts**: Type-level depth tracking
- **Expander.ts**: Recursive expansion with Effect Requests

### New CCC Layer with JSONLogic

```
Command → JSONLogic Predicates → Fine-grained Context → Validation → Append
   ↓              ↓                      ↓                   ↓           ↓
User Intent  TypedRulesLogic     Stream<PersistedEvent>  Re-execute  Atomic write
            (type-safe paths)    (typed to union)        (atSequence) with CCC check
```

**Key Components:**
- **`@routelab/json-logic-effect`**: Type-safe JSONLogic predicates with path validation
- **EventFilter.ts**: Associates JSONLogic rules with EventDefinitions
- **FineGrainedContext.ts**: Streaming proof of logical state
- **EventStore.ts**: Service with `captureContext` and CCC-enabled `append`
- **CommandSlice.ts**: Command handler pattern with automatic CCC

## Core Types Architecture

### Layer 4: JSONLogic Event Filters (NEW)

```typescript
// src/EventFilter.ts

import type { TypedRulesLogic } from "@routelab/json-logic-effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"

/**
 * Event Filter - associates a JSONLogic rule with an EventDefinition
 *
 * The JSONLogic rule is typed against the PersistedEvent structure,
 * providing compile-time path validation.
 *
 * @template E - The EventDefinition this filter targets
 */
export interface EventFilter<E extends EventDefinition> {
  readonly definition: E
  readonly rule: TypedRulesLogic<PersistedEvent<E["name"]>>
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
 * @example
 * ```typescript
 * const filter = makeEventFilter(TaskCreated, {
 *   "==": [
 *     { var: "payload.taskId" },
 *     "task-1"
 *   ]
 * })
 * ```
 */
export const makeEventFilter = <E extends EventDefinition>(
  definition: E,
  rule: TypedRulesLogic<PersistedEvent<E["name"]>>
): EventFilter<E> => ({
  definition,
  rule,
})

/**
 * JSONLogic builder helpers for common filter patterns
 */
export const Filter = {
  /** payload.field === value */
  payloadEquals: <T>(field: string, value: T): TypedRulesLogic<any> => ({
    "==": [{ var: `payload.${field}` }, value],
  }),

  /** backlinkIds.field === value */
  backlinkEquals: (field: string, value: string): TypedRulesLogic<any> => ({
    "==": [{ var: `backlinkIds.${field}` }, value],
  }),

  /** eventType === value */
  eventTypeEquals: (eventType: string): TypedRulesLogic<any> => ({
    "==": [{ var: "eventType" }, eventType],
  }),

  /** payload.field > value */
  payloadGreaterThan: <T>(field: string, value: T): TypedRulesLogic<any> => ({
    ">": [{ var: `payload.${field}` }, value],
  }),

  /** AND multiple conditions */
  and: (...rules: TypedRulesLogic<any>[]): TypedRulesLogic<any> => ({
    and: rules,
  }),

  /** OR multiple conditions */
  or: (...rules: TypedRulesLogic<any>[]): TypedRulesLogic<any> => ({
    or: rules,
  }),
}
```

### Layer 5: Fine-grained Context (UPDATED)

```typescript
// src/FineGrainedContext.ts

import { Stream, Schema as S } from "effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"
import type { EventFilterSet } from "./EventFilter.js"

/**
 * Extract PersistedEvent type from EventDefinition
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
 * "At sequence X, these JSONLogic rules yielded this stream of events"
 */
export interface FineGrainedContext<E extends ReadonlyArray<EventDefinition>> {
  readonly eventStream: Stream.Stream<UnionOfPersistedEvents<E>, never, never>
  readonly atSequence: number
  readonly filters: EventFilterSet<E>
}

/**
 * Options for Command Context Consistency validation
 */
export interface CCCOptions<E extends ReadonlyArray<EventDefinition>> {
  readonly validatedAgainst: FineGrainedContext<E>
}

/**
 * Create a context from filtered events (helper for in-memory implementations)
 */
export const makeFineGrainedContext = <
  E extends ReadonlyArray<EventDefinition>
>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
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
    filters,
  }
}
```

### Layer 6: Event Store Service (UPDATED)

```typescript
// src/EventStore.ts

import { Context, Data, Effect, Stream } from "effect"
import type { DraftEvent, PersistedEvent, PersistedEventId } from "./EventLayers.js"
import type { EventDefinition } from "./EventLayers.js"
import type { FineGrainedContext, CCCOptions } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventFilter.js"

/**
 * Optimistic lock error - context has changed
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedSequence: number
  readonly actualSequence: number
  readonly affectedFilters: ReadonlyArray<string>
}> {}

/**
 * Event Store Service Interface
 */
export interface EventStoreService {
  /**
   * Capture a fine-grained context using JSONLogic filters
   */
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
  ) => Effect.Effect<FineGrainedContext<E>, never, never>

  /**
   * Append events with optional CCC validation
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never>

  /**
   * Read events by IDs (for expansion/hydration)
   */
  readonly readByIds: (
    ids: ReadonlyArray<PersistedEventId>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, never, never>

  /**
   * Subscribe to all events from a given sequence
   */
  readonly subscribeFromSequence: (
    fromSequence: number
  ) => Stream.Stream<PersistedEvent, never, never>
}

export class EventStore extends Context.Tag("@routelab/EventStore")<
  EventStore,
  EventStoreService
>() {}
```

## Implementation Phases

### Phase 1: Event Filter Layer

**Files:**
- `packages/eventstore-effect/src/EventFilter.ts` - JSONLogic filter types
- `packages/eventstore-effect/test/EventFilter.test.ts` - Type safety tests

#### Step 1.1: Create EventFilter.ts

**Implementation:** (See full code above)

**Run:** `pnpm build`
**Expected:** Types compile successfully

#### Step 1.2: Write filter builder tests

```typescript
// test/EventFilter.test.ts

import { describe, it, expect } from "vitest"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, Filter } from "../src/EventFilter.js"
import { Schema as S } from "effect"

describe("EventFilter - JSONLogic Builders", () => {
  const TaskCreated = makeEventDefinition(
    "TaskCreated",
    1,
    { taskId: S.UUID, title: S.String, priority: S.Number },
    {},
    { title: "Task Created", description: "..." }
  )

  it("should create filter with type-safe paths", () => {
    const filter = makeEventFilter(TaskCreated, {
      "==": [{ var: "payload.taskId" }, "task-1"],
    })

    expect(filter.definition.name).toBe("TaskCreated")
    expect(filter.rule).toHaveProperty("==")
  })

  it("should provide builder helpers for common patterns", () => {
    const filter = makeEventFilter(
      TaskCreated,
      Filter.and(
        Filter.payloadEquals("taskId", "task-1"),
        Filter.payloadGreaterThan("priority", 2)
      )
    )

    expect(filter.rule).toHaveProperty("and")
  })

  it("should type-check paths at compile time", () => {
    // This should compile (valid path)
    const valid = makeEventFilter(TaskCreated, {
      "==": [{ var: "payload.title" }, "Test"],
    })

    // This would fail at compile time (invalid path)
    // const invalid = makeEventFilter(TaskCreated, {
    //   "==": [{ var: "payload.nonexistent" }, "Test"]
    // })
  })
})
```

**Run:** `pnpm test -- EventFilter.test.ts`
**Expected:** Type safety tests pass

---

### Phase 2: JSONLogic Evaluation Engine

**Files:**
- `packages/eventstore-effect/src/FilterEngine.ts` - Wrapper around `@routelab/json-logic-effect`
- `packages/eventstore-effect/test/FilterEngine.test.ts` - Evaluation tests

#### Step 2.1: Create FilterEngine.ts

```typescript
// src/FilterEngine.ts

import { Effect } from "effect"
import { evaluateJsonLogic } from "@routelab/json-logic-effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"
import type { EventFilter, EventFilterSet } from "./EventFilter.js"

/**
 * Evaluate a single filter against a persisted event
 *
 * Returns true if the event matches the filter's rule.
 */
const matchesFilter = <E extends EventDefinition>(
  event: PersistedEvent,
  filter: EventFilter<E>
): Effect.Effect<boolean, never, never> => {
  // First check: event type must match definition
  if (event.eventType !== filter.definition.name) {
    return Effect.succeed(false)
  }

  // Evaluate JSONLogic rule against event
  return evaluateJsonLogic(filter.rule, event).pipe(
    Effect.catchAll(() => Effect.succeed(false)) // Treat evaluation errors as non-matches
  )
}

/**
 * Filter events using multiple filters (OR semantics)
 *
 * An event matches if it satisfies ANY of the provided filters.
 * Within a filter, the JSONLogic rule determines the match.
 */
export const filterEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
): Effect.Effect<ReadonlyArray<PersistedEvent>, never, never> =>
  Effect.gen(function* () {
    const results = yield* Effect.all(
      events.map((event) =>
        Effect.gen(function* () {
          // Check if event matches ANY filter (OR)
          const matches = yield* Effect.all(
            filters.map((filter) => matchesFilter(event, filter))
          )

          return matches.some((m) => m) ? [event] : []
        })
      ),
      { concurrency: "unbounded" }
    )

    return results.flat()
  })

/**
 * Count events matching filters (for optimizations)
 */
export const countMatchingEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
): Effect.Effect<number, never, never> =>
  filterEvents(events, filters).pipe(Effect.map((filtered) => filtered.length))
```

**Run:** `pnpm build`
**Expected:** Filter engine compiles

#### Step 2.2: Write filter evaluation tests

```typescript
// test/FilterEngine.test.ts

import { describe, it, expect } from "vitest"
import { Effect } from "effect"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, Filter } from "../src/EventFilter.js"
import { filterEvents } from "../src/FilterEngine.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"
import type { PersistedEvent } from "../src/EventLayers.js"

describe("FilterEngine - JSONLogic Evaluation", () => {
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

  it.effect("should filter events by payload field", () =>
    Effect.gen(function* () {
      const filtered = yield* filterEvents(mockEvents, [
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
      ])

      expect(filtered.length).toBe(1)
      expect(filtered[0].eventType).toBe("TaskCreated")
    })
  )

  it.effect("should filter events by backlinkIds", () =>
    Effect.gen(function* () {
      const filtered = yield* filterEvents(mockEvents, [
        makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "event-1")),
      ])

      expect(filtered.length).toBe(2)
      expect(filtered.every((e) => e.eventType === "SubtaskCreated")).toBe(true)
    })
  )

  it.effect("should support OR semantics across multiple filters", () =>
    Effect.gen(function* () {
      const filtered = yield* filterEvents(mockEvents, [
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
        makeEventFilter(SubtaskCreated, Filter.payloadEquals("subtaskId", "sub-1")),
      ])

      expect(filtered.length).toBe(2) // TaskCreated + 1 SubtaskCreated
    })
  )

  it.effect("should support AND semantics within a filter", () =>
    Effect.gen(function* () {
      const filtered = yield* filterEvents(mockEvents, [
        makeEventFilter(
          TaskCreated,
          Filter.and(
            Filter.payloadEquals("taskId", "task-1"),
            Filter.payloadGreaterThan("priority", 2)
          )
        ),
      ])

      expect(filtered.length).toBe(1)
    })
  )

  it.effect("should return empty array when no events match", () =>
    Effect.gen(function* () {
      const filtered = yield* filterEvents(mockEvents, [
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "nonexistent")),
      ])

      expect(filtered.length).toBe(0)
    })
  )
})
```

**Run:** `pnpm test -- FilterEngine.test.ts`
**Expected:** All JSONLogic evaluation tests pass

---

### Phase 3: Fine-grained Context

**Files:**
- `packages/eventstore-effect/src/FineGrainedContext.ts` - Context types
- `packages/eventstore-effect/test/FineGrainedContext.test.ts` - Context tests

#### Step 3.1: Create FineGrainedContext.ts

**Implementation:** (See full code in Layer 5 above)

**Run:** `pnpm build`
**Expected:** Context types compile

#### Step 3.2: Write context tests

```typescript
// test/FineGrainedContext.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Stream } from "effect"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, Filter } from "../src/EventFilter.js"
import { makeFineGrainedContext } from "../src/FineGrainedContext.js"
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
  ]

  it("should create context with correct atSequence", () => {
    const context = makeFineGrainedContext(mockEvents, [
      makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
    ])

    expect(context.atSequence).toBe(1)
  })

  it.effect("should provide type-safe stream access", () =>
    Effect.gen(function* () {
      const context = makeFineGrainedContext(mockEvents, [
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
      ])

      const collected = yield* Stream.runCollect(context.eventStream)

      expect(collected.length).toBe(1)
    })
  )
})
```

**Run:** `pnpm test -- FineGrainedContext.test.ts`
**Expected:** Context tests pass

---

### Phase 4: Memory Event Store with CCC

**Files:**
- `packages/eventstore-effect/src/MemoryEventStore.ts` - Implementation
- `packages/eventstore-effect/test/MemoryEventStore.test.ts` - CCC tests

#### Step 4.1: Create MemoryEventStore.ts

```typescript
// src/MemoryEventStore.ts

import { Context, Data, Effect, Layer, Ref, Stream } from "effect"
import type {
  EventDefinition,
  DraftEvent,
  PersistedEvent,
  PersistedEventId,
} from "./EventLayers.js"
import type { EventFilterSet } from "./EventFilter.js"
import { filterEvents } from "./FilterEngine.js"
import { makeFineGrainedContext } from "./FineGrainedContext.js"
import type { FineGrainedContext, CCCOptions } from "./FineGrainedContext.js"

/**
 * Optimistic lock error - context has changed
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedSequence: number
  readonly actualSequence: number
  readonly affectedFilters: ReadonlyArray<string>
}> {}

/**
 * Event Store Service Interface
 */
export interface EventStoreService {
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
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

export class EventStore extends Context.Tag("@routelab/EventStore")<
  EventStore,
  EventStoreService
>() {}

/**
 * Create an in-memory Event Store implementation
 */
export const makeMemoryEventStore = Effect.gen(function* () {
  const eventsRef = yield* Ref.make<ReadonlyArray<PersistedEvent>>([])
  const sequenceRef = yield* Ref.make(0)

  /**
   * Capture a fine-grained context using JSONLogic filters
   */
  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
  ): Effect.Effect<FineGrainedContext<E>, never, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      const filtered = yield* filterEvents(allEvents, filters)

      return makeFineGrainedContext(filtered, filters)
    })

  /**
   * Append events with optional CCC validation
   */
  const append = <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never> =>
    Effect.gen(function* () {
      // CCC Validation: Re-execute filters if context provided
      if (options) {
        const allEvents = yield* Ref.get(eventsRef)
        const currentFiltered = yield* filterEvents(
          allEvents,
          options.validatedAgainst.filters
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
              affectedFilters: options.validatedAgainst.filters.map(
                (f) => f.definition.name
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
      Stream.flatMap((events) =>
        Stream.fromIterable(
          events.filter((e) => e.sequenceNumber >= fromSequence)
        )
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

#### Step 4.2: Write CCC behavior tests

```typescript
// test/MemoryEventStore.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Either, Stream } from "effect"
import {
  makeMemoryEventStore,
  EventStore,
  OptimisticLockError,
} from "../src/MemoryEventStore.js"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, Filter } from "../src/EventFilter.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"

describe("MemoryEventStore - CCC with JSONLogic", () => {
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

  it.effect("should capture context with JSONLogic filters", () =>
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

      // Capture context using JSONLogic
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
        makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-1"))
      )

      const events = yield* Stream.runCollect(context.eventStream)

      expect(events.length).toBe(2)
      expect(context.atSequence).toBe(2)
    })
  )

  it.effect("should detect concurrent modifications with CCC", () =>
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

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
        makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-1"))
      )

      // Concurrent modification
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
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1"))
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

### Phase 5: Command Slice Pattern

**Files:**
- `packages/eventstore-effect/src/CommandSlice.ts` - Command utilities
- `packages/eventstore-effect/test/CommandSlice.test.ts` - Event expander tests

#### Step 5.1: Create CommandSlice.ts

```typescript
// src/CommandSlice.ts

import { Effect, Option, Stream } from "effect"
import type {
  EventDefinition,
  DraftEvent,
  PersistedEvent,
} from "./EventLayers.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventFilter.js"
import type { OptimisticLockError } from "./MemoryEventStore.js"
import { EventStore } from "./MemoryEventStore.js"

/**
 * Command handler function type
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
  readonly contextFilters: (cmd: Cmd) => EventFilterSet<E>
  readonly handler: CommandHandler<Cmd, E, Err>
}

/**
 * Create a command slice with automatic CCC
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

      // 1. Capture context using JSONLogic filters
      const filters = config.contextFilters(command)
      const context = yield* store.captureContext(...filters)

      // 2. Run command handler to derive events
      const newEvents = yield* config.handler(command, context)

      // 3. Append with CCC validation
      return yield* store.append(newEvents, { validatedAgainst: context })
    })
}

/**
 * Event Expander pattern - derive multiple events from a context stream
 */
export const expandEvents = <E extends ReadonlyArray<EventDefinition>>(
  context: FineGrainedContext<E>,
  expander: (event: any) => Option.Option<DraftEvent>
): Effect.Effect<ReadonlyArray<DraftEvent>, never, never> =>
  context.eventStream.pipe(
    Stream.filterMap(expander),
    Stream.runCollect,
    Effect.map((chunk) => Array.from(chunk))
  )
```

**Run:** `pnpm build`
**Expected:** Command slice compiles

#### Step 5.2: Write event expander tests

See test from Phase 4 in v1 plan (adapted for JSONLogic filters)

---

### Phase 6: Package Integration

**Files:**
- `packages/eventstore-effect/package.json` - Add `@routelab/json-logic-effect` dependency
- `packages/eventstore-effect/src/index.ts` - Export new modules

#### Step 6.1: Add dependency

```json
// packages/eventstore-effect/package.json
{
  "dependencies": {
    "effect": "^3.19.8",
    "@routelab/json-logic-effect": "workspace:*"
  }
}
```

**Run:** `pnpm install`
**Expected:** Dependency installed

#### Step 6.2: Update exports

```typescript
// src/index.ts

// Existing exports
export * from "./EventLayers.js"
export * from "./Backlink.js"
export * from "./DAG.js"
export * from "./Expander.js"

// New CCC exports
export * from "./EventFilter.js"
export * from "./FilterEngine.js"
export * from "./FineGrainedContext.js"
export * from "./MemoryEventStore.js"
export * from "./CommandSlice.js"

// Re-export JSONLogic types from dependency
export type { TypedRulesLogic } from "@routelab/json-logic-effect"
```

**Run:** `pnpm build`
**Expected:** Package builds successfully

---

## Integration with Existing System

### Using JSONLogic for Type-Safe Filtering

**Advantages:**
1. **Compile-time path validation**: TypeScript knows which paths exist on `PersistedEvent<T>`
2. **Existing evaluator**: No need to build custom predicate engine
3. **SQL compilation**: `jsonLogicToPostgresWhere` can compile filters to SQL for Postgres implementation
4. **Standard format**: JSONLogic is well-documented and widely understood

**Example:**

```typescript
// Type-safe paths
const filter = makeEventFilter(TaskCreated, {
  "==": [
    { var: "payload.taskId" },  // ✅ Valid path
    "task-1"
  ]
})

// Compiler error on invalid paths
const invalidFilter = makeEventFilter(TaskCreated, {
  "==": [
    { var: "payload.nonexistent" },  // ❌ Type error
    "value"
  ]
})

// Complex logic with AND/OR
const complexFilter = makeEventFilter(TaskCreated, {
  and: [
    { "==": [{ var: "payload.taskId" }, "task-1"] },
    { ">": [{ var: "payload.priority" }, 2] }
  ]
})
```

### PostgreSQL Implementation (Future)

The `@routelab/json-logic-effect` package includes `jsonLogicToPostgresWhere` which can compile JSONLogic rules to SQL WHERE clauses:

```typescript
// Future Postgres implementation
const captureContext = <E extends ReadonlyArray<EventDefinition>>(
  ...filters: EventFilterSet<E>
): Effect.Effect<FineGrainedContext<E>, never, never> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    // Compile JSONLogic filters to SQL
    const whereClauses = filters.map(filter =>
      jsonLogicToPostgresWhere(filter.rule)
    )

    const whereClause = whereClauses.join(" OR ")

    const rows = yield* sql`
      SELECT * FROM events
      WHERE ${whereClause}
      ORDER BY sequence_number
    `

    // ... rest of implementation
  })
```

## Success Criteria

- ✅ Type-safe JSONLogic filters with path validation
- ✅ CCC prevents all phantom reads in tests
- ✅ Event expander pattern demonstrated
- ✅ No custom predicate engine needed
- ✅ Leverages existing `@routelab/json-logic-effect` package
- ✅ SQL compilation path available for Postgres
- ✅ All tests pass

---

## Estimated Timeline

**Phase 1**: Event Filter Layer - 1-2 hours
**Phase 2**: JSONLogic Evaluation - 1-2 hours
**Phase 3**: Fine-grained Context - 1 hour
**Phase 4**: Memory Event Store - 2-3 hours
**Phase 5**: Command Slice - 1-2 hours
**Phase 6**: Integration - 1 hour

**Total**: 7-11 hours

---

**Document Status**: Implementation Plan (Updated for JSONLogic)
**Last Updated**: 2025-01-13
**Ready for Implementation**: ✅ Yes
