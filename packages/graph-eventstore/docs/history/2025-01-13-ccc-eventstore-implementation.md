> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-eventstore-implementation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Command Context Consistency (CCC) Event Store Implementation Plan

**Date:** 2025-01-13
**Status:** superseded by [2025-12-10-eventstore-effect-design.md](2025-12-10-eventstore-effect-design.md) — early CCC draft, dormant then revived
**Architecture:** Aggregateless Event Sourcing with Fine-grained Context

## Overview

This document describes the complete implementation of `@routelab/eventstore-effect` implementing **Command Context Consistency (CCC)** - an aggregateless event sourcing architecture where consistency boundaries are defined dynamically through predicates rather than static aggregate IDs.

## Core Architectural Principles

### 1. Fine-grained Context as Proof of State

A **Fine-grained Context** is not a query result - it's a **proof** that:
- At sequence number X
- These specific predicates
- Yielded these specific events

This context acts as a "lease on a logical space" that must remain unchanged for a command to execute.

### 2. Streaming Logical Boundaries

Contexts are represented as Effect Streams, not arrays:
- **Memory Efficiency**: Process large contexts incrementally
- **Composability**: Use stream combinators for domain logic
- **Type Safety**: Stream is typed to the union of filtered event types

### 3. The Calculus of Acceptance

Every command append follows this protocol:
1. **Capture Context**: Define predicates that constitute the command's logical boundary
2. **Process Context Stream**: Transform context into command decisions
3. **Validate & Append**: Re-execute predicates atomically; append only if context unchanged

### 4. Type-Safe Event Boundaries

TypeScript types flow through the entire pipeline:
- Predicates determine which event types are visible
- Context stream is typed to the union of those specific events
- Command handlers get full type safety and exhaustiveness checking

## Type System Architecture

### Core Types Hierarchy

```typescript
// ============================================================================
// Layer 1: Event Definitions (Static Schema)
// ============================================================================

/**
 * Event Definition - the compile-time blueprint for an event type
 */
export interface EventDefinition<
  Name extends string = string,
  Payload extends Record<string, any> = Record<string, any>,
  Backlinks extends Record<string, EdgeDefinition> = Record<string, EdgeDefinition>
> {
  readonly name: Name
  readonly version: number
  readonly schema: S.Schema<
    {
      eventType: Name
      payload: Payload
      occurredAt: DateTime.DateTime
    },
    any,
    never
  >
  readonly backlinks: Backlinks
  readonly metadata: {
    readonly title: string
    readonly description: string
  }
}

/**
 * Backlink edge definition
 */
export interface EdgeDefinition {
  readonly target: string // Target event definition name
  readonly requirement: "required" | "optional"
  readonly quantity: "single" | "many"
  readonly meaning?: string // Semantic relationship description
}

// ============================================================================
// Layer 2: Draft Events (Pre-Persistence)
// ============================================================================

/**
 * Draft Event - an event ready to be persisted
 */
export interface DraftEvent<T extends string = string> {
  readonly eventType: T
  readonly payload: unknown // Will be validated against EventDefinition schema
  readonly occurredAt: DateTime.DateTime
  readonly backlinkIds: Record<string, string | ReadonlyArray<string>>
}

// ============================================================================
// Layer 3: Persisted Events (In Event Store)
// ============================================================================

/**
 * Unique identifier for persisted events
 */
export type PersistedEventId = string & Brand.Brand<"PersistedEventId">

/**
 * Persisted Event - proof that an event exists in durable storage
 */
export interface PersistedEvent<T extends string = string> extends DraftEvent<T> {
  readonly id: PersistedEventId
  readonly persistedAt: DateTime.DateTime
  readonly sequenceNumber: number
}

/**
 * Utility to extract the specific PersistedEvent type from an EventDefinition
 */
export type PersistedEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? A & {
        readonly id: PersistedEventId
        readonly persistedAt: DateTime.DateTime
        readonly sequenceNumber: number
      }
    : never

/**
 * Maps a tuple of EventDefinitions to a union of their PersistedEvent types
 */
export type UnionOfPersistedEvents<E extends ReadonlyArray<EventDefinition>> =
  PersistedEventFrom<E[number]>

// ============================================================================
// Layer 4: Event Filters (Predicate Definitions)
// ============================================================================

/**
 * JSONLogic-style predicate for filtering events
 */
export interface EventPredicate {
  readonly field: string // e.g., "payload.folderId", "eventType"
  readonly operator: "equals" | "in" | "contains" | "exists"
  readonly value: unknown
}

/**
 * Event Filter - defines which events match a specific EventDefinition
 */
export interface EventFilter<E extends EventDefinition> {
  readonly definition: E
  readonly predicates: ReadonlyArray<EventPredicate>
}

/**
 * Helper to create type-safe filters
 */
export const makeEventFilter = <E extends EventDefinition>(
  definition: E,
  predicates: ReadonlyArray<EventPredicate>
): EventFilter<E> => ({
  definition,
  predicates,
})

// ============================================================================
// Layer 5: Fine-grained Context (Proof of Logical State)
// ============================================================================

/**
 * Fine-grained Context - a streaming proof of logical state
 *
 * This is NOT a query result. It is a claim that:
 * "At sequence X, these predicates yielded this stream of events"
 *
 * @template E - Tuple of EventDefinitions that define this context's boundary
 */
export interface FineGrainedContext<E extends ReadonlyArray<EventDefinition>> {
  /**
   * Stream of events matching the predicates
   * Typed to the union of the specific event types requested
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
  readonly predicates: { readonly [K in keyof E]: EventFilter<E[K]> }
}

/**
 * Options for Command Context Consistency validation
 */
export interface CCCOptions<E extends ReadonlyArray<EventDefinition>> {
  readonly validatedAgainst: FineGrainedContext<E>
}

// ============================================================================
// Layer 6: Event Store Service
// ============================================================================

/**
 * Optimistic lock error - thrown when context has changed
 */
export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedSequence: number
  readonly actualSequence: number
  readonly affectedPredicates: ReadonlyArray<string>
}> {}

/**
 * Event Store service interface
 */
export interface EventStoreService {
  /**
   * Capture a fine-grained context based on predicates
   *
   * Returns a streaming proof of the logical state at the current sequence
   *
   * @example
   * ```typescript
   * const context = yield* store.captureContext(
   *   makeEventFilter(TaskCreated, [{ field: "payload.taskId", operator: "equals", value: taskId }]),
   *   makeEventFilter(SubtaskCreated, [{ field: "payload.scopes.parent", operator: "equals", value: taskId }])
   * )
   * ```
   */
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: { [K in keyof E]: EventFilter<E[K]> }
  ) => Effect.Effect<FineGrainedContext<E>, never, never>

  /**
   * Append events with optional CCC validation
   *
   * If CCCOptions provided, re-executes predicates atomically to ensure
   * the logical context has not changed since capture.
   *
   * @example
   * ```typescript
   * yield* store.append(
   *   [TaskArchived.make({ taskId }), ...derivedEvents],
   *   { validatedAgainst: context }
   * )
   * ```
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never>

  /**
   * Read a stream of events by ID (for expansion/hydration)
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

export class EventStore extends Context.Tag("@routelab/EventStore")<
  EventStore,
  EventStoreService
>() {}
```

## Implementation Phases

### Phase 1: Core Type System & Event Definitions

**Files:**
- `packages/eventstore-effect/src/EventDefinition.ts` - Event definition types
- `packages/eventstore-effect/src/PersistedEvent.ts` - Persisted event types
- `packages/eventstore-effect/src/EventFilter.ts` - Filter and predicate types
- `packages/eventstore-effect/src/FineGrainedContext.ts` - Context types
- `packages/eventstore-effect/src/index.ts` - Public exports

**Implementation Steps:**

1. Create `EventDefinition.ts` with core definition types
2. Create `PersistedEvent.ts` with branded ID and type utilities
3. Create `EventFilter.ts` with predicate DSL and filter constructors
4. Create `FineGrainedContext.ts` with context types and CCC options
5. Export all types from `index.ts`

**Run:** `pnpm build`
**Expected:** Type system compiles with no errors

**Tests:** None yet (pure type definitions)

---

### Phase 2: In-Memory Event Store Implementation

**Files:**
- `packages/eventstore-effect/src/MemoryEventStore.ts` - Core implementation
- `packages/eventstore-effect/src/PredicateEngine.ts` - JSONLogic-style evaluation
- `packages/eventstore-effect/test/MemoryEventStore.test.ts` - Tests

**Implementation Steps:**

#### Step 1: Create PredicateEngine

```typescript
// src/PredicateEngine.ts

/**
 * Evaluate a single predicate against an event
 */
const evaluatePredicate = (
  event: PersistedEvent,
  predicate: EventPredicate
): boolean => {
  // Extract field value using lodash-style path (e.g., "payload.folderId")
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
    default:
      return false
  }
}

/**
 * Check if an event matches ALL predicates in a filter
 */
const matchesFilter = <E extends EventDefinition>(
  event: PersistedEvent,
  filter: EventFilter<E>
): boolean => {
  if (event.eventType !== filter.definition.name) {
    return false
  }

  return filter.predicates.every(predicate =>
    evaluatePredicate(event, predicate)
  )
}

/**
 * Filter events using multiple filters (OR semantics)
 * An event matches if it satisfies ANY of the provided filters
 */
export const filterEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: { readonly [K in keyof E]: EventFilter<E[K]> }
): ReadonlyArray<PersistedEvent> => {
  return events.filter(event =>
    filters.some(filter => matchesFilter(event, filter))
  )
}
```

**Run:** `pnpm build`
**Expected:** Predicate engine compiles

#### Step 2: Implement MemoryEventStore.captureContext

```typescript
// src/MemoryEventStore.ts

export const makeMemoryEventStore = Effect.gen(function* () {
  // In-memory storage
  const eventsRef = yield* Ref.make<ReadonlyArray<PersistedEvent>>([])
  const sequenceRef = yield* Ref.make(0)

  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: { [K in keyof E]: EventFilter<E[K]> }
  ): Effect.Effect<FineGrainedContext<E>, never, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      const filtered = filterEvents(allEvents, predicates)

      const atSequence = filtered.length > 0
        ? filtered[filtered.length - 1].sequenceNumber
        : 0

      return {
        eventStream: Stream.fromIterable(filtered) as Stream.Stream<
          UnionOfPersistedEvents<E>,
          never,
          never
        >,
        atSequence,
        predicates,
      }
    })

  return { captureContext }
})
```

**Run:** `pnpm build`
**Expected:** captureContext implementation compiles

#### Step 3: Implement MemoryEventStore.append with CCC

```typescript
// src/MemoryEventStore.ts (continued)

const append = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<DraftEvent>,
  options?: CCCOptions<E>
): Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never> =>
  Effect.gen(function* () {
    // CCC Validation: Re-execute predicates if context provided
    if (options) {
      const allEvents = yield* Ref.get(eventsRef)
      const currentFiltered = filterEvents(allEvents, options.validatedAgainst.predicates)

      const currentSequence = currentFiltered.length > 0
        ? currentFiltered[currentFiltered.length - 1].sequenceNumber
        : 0

      if (currentSequence !== options.validatedAgainst.atSequence) {
        yield* Effect.fail(
          new OptimisticLockError({
            message: "Context has changed: concurrent modification detected",
            expectedSequence: options.validatedAgainst.atSequence,
            actualSequence: currentSequence,
            affectedPredicates: options.validatedAgainst.predicates.map(
              p => p.definition.name
            ),
          })
        )
      }
    }

    // Atomic append: assign IDs and sequence numbers
    const nextSeq = yield* Ref.getAndUpdate(sequenceRef, n => n + events.length)
    const now = yield* DateTime.now

    const persistedEvents = events.map((event, i) => ({
      ...event,
      id: crypto.randomUUID() as PersistedEventId,
      persistedAt: now,
      sequenceNumber: nextSeq + i + 1,
    }))

    yield* Ref.update(eventsRef, current => [...current, ...persistedEvents])

    return persistedEvents
  })
```

**Run:** `pnpm build`
**Expected:** Full MemoryEventStore compiles

#### Step 4: Write comprehensive tests

```typescript
// test/MemoryEventStore.test.ts

import { describe, it, expect } from "vitest"
import { Effect, Stream } from "effect"

describe("MemoryEventStore - Fine-grained Context", () => {
  // Define test event definitions
  const TaskCreated = makeEventDefinition(
    "TaskCreated",
    1,
    { taskId: S.UUID, title: S.String },
    {},
    { title: "Task Created", description: "A task was created" }
  )

  const SubtaskCreated = makeEventDefinition(
    "SubtaskCreated",
    1,
    { subtaskId: S.UUID, title: S.String },
    { parent: Link.to("TaskCreated") },
    { title: "Subtask Created", description: "A subtask was created" }
  )

  it.effect("should capture context with type-safe stream", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      // Seed data
      yield* store.append([
        { eventType: "TaskCreated", payload: { taskId: "task-1", title: "Main" }, occurredAt: DateTime.now, backlinkIds: {} },
        { eventType: "SubtaskCreated", payload: { subtaskId: "sub-1", title: "Sub 1" }, occurredAt: DateTime.now, backlinkIds: { parent: "task-1" } },
        { eventType: "SubtaskCreated", payload: { subtaskId: "sub-2", title: "Sub 2" }, occurredAt: DateTime.now, backlinkIds: { parent: "task-1" } },
      ])

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [
          { field: "payload.taskId", operator: "equals", value: "task-1" },
        ]),
        makeEventFilter(SubtaskCreated, [
          { field: "payload.backlinkIds.parent", operator: "equals", value: "task-1" },
        ])
      )

      // Collect stream
      const events = yield* Stream.runCollect(context.eventStream)

      expect(events.length).toBe(3)
      expect(context.atSequence).toBe(3)
    })
  )

  it.effect("should detect concurrent modifications with CCC", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      // Seed task
      yield* store.append([
        { eventType: "TaskCreated", payload: { taskId: "task-1", title: "Main" }, occurredAt: DateTime.now, backlinkIds: {} },
      ])

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [
          { field: "payload.taskId", operator: "equals", value: "task-1" },
        ]),
        makeEventFilter(SubtaskCreated, [
          { field: "payload.backlinkIds.parent", operator: "equals", value: "task-1" },
        ])
      )

      // Concurrent modification: another process adds a subtask
      yield* store.append([
        { eventType: "SubtaskCreated", payload: { subtaskId: "sub-3", title: "Sub 3" }, occurredAt: DateTime.now, backlinkIds: { parent: "task-1" } },
      ])

      // Try to append with stale context - should fail
      const result = yield* Effect.either(
        store.append(
          [{ eventType: "TaskArchived", payload: { taskId: "task-1" }, occurredAt: DateTime.now, backlinkIds: {} }],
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
        { eventType: "TaskCreated", payload: { taskId: "task-1", title: "Main" }, occurredAt: DateTime.now, backlinkIds: {} },
      ])

      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, [
          { field: "payload.taskId", operator: "equals", value: "task-1" },
        ])
      )

      // No concurrent modifications - append should succeed
      const result = yield* store.append(
        [{ eventType: "TaskArchived", payload: { taskId: "task-1" }, occurredAt: DateTime.now, backlinkIds: {} }],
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

### Phase 3: Command Handler Pattern & Event Expander

**Files:**
- `packages/eventstore-effect/src/CommandSlice.ts` - Command handler utilities
- `packages/eventstore-effect/test/CommandSlice.test.ts` - Command handler tests

**Implementation:**

```typescript
// src/CommandSlice.ts

/**
 * Command handler function type
 *
 * Takes a command and a context stream, produces new events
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
  readonly contextPredicates: (cmd: Cmd) => {
    readonly [K in keyof E]: EventFilter<E[K]>
  }

  /**
   * Handle the command given its captured context
   */
  readonly handler: CommandHandler<Cmd, E, Err>
}

/**
 * Create a command slice that automatically captures context and validates CCC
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
 * @example Archive all files in a folder
 */
export const expandEvents = <E extends ReadonlyArray<EventDefinition>>(
  context: FineGrainedContext<E>,
  expander: (event: UnionOfPersistedEvents<E>) => Option.Option<DraftEvent>
): Effect.Effect<ReadonlyArray<DraftEvent>, never, never> =>
  context.eventStream.pipe(
    Stream.filterMap(expander),
    Stream.runCollect,
    Effect.map(chunk => Array.from(chunk))
  )
```

**Test: Archive Folder Command**

```typescript
// test/CommandSlice.test.ts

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
    { folder: Link.to("FolderCreated") },
    { title: "File Created", description: "..." }
  )

  const FolderArchived = makeEventDefinition(
    "FolderArchived",
    1,
    { folderId: S.UUID },
    { folder: Link.to("FolderCreated") },
    { title: "Folder Archived", description: "..." }
  )

  const FileArchived = makeEventDefinition(
    "FileArchived",
    1,
    { fileId: S.UUID },
    { file: Link.to("FileCreated") },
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
        { field: "payload.folderId", operator: "equals", value: cmd.folderId },
      ]),
      makeEventFilter(FileCreated, [
        { field: "backlinkIds.folder", operator: "equals", value: cmd.folderId },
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
              occurredAt: DateTime.now,
              backlinkIds: { file: event.id },
            })
          }
          if (event.eventType === "FolderCreated") {
            return Option.some({
              eventType: "FolderArchived",
              payload: { folderId: event.payload.folderId },
              occurredAt: DateTime.now,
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
          occurredAt: DateTime.now,
          backlinkIds: {},
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-1", name: "doc1.txt" },
          occurredAt: DateTime.now,
          backlinkIds: { folder: "folder-1" },
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-2", name: "doc2.txt" },
          occurredAt: DateTime.now,
          backlinkIds: { folder: "folder-1" },
        },
        {
          eventType: "FileCreated",
          payload: { fileId: "file-3", name: "doc3.txt" },
          occurredAt: DateTime.now,
          backlinkIds: { folder: "folder-1" },
        },
      ])

      // Execute archive command
      const result = yield* archiveFolderSlice({ folderId: "folder-1" }).pipe(
        Effect.provideService(EventStore, store)
      )

      // Should generate 4 archive events (1 folder + 3 files)
      expect(result.length).toBe(4)
      expect(result.filter(e => e.eventType === "FolderArchived").length).toBe(1)
      expect(result.filter(e => e.eventType === "FileArchived").length).toBe(3)
    })
  )

  it.effect("should fail if a file is added concurrently", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore

      yield* store.append([
        {
          eventType: "FolderCreated",
          payload: { folderId: "folder-1", name: "Documents" },
          occurredAt: DateTime.now,
          backlinkIds: {},
        },
      ])

      // Simulate concurrent file addition during command execution
      // This is tricky to test - we need to intercept the command handler
      // For now, we'll manually demonstrate the CCC failure

      const context = yield* store.captureContext(
        makeEventFilter(FolderCreated, [
          { field: "payload.folderId", operator: "equals", value: "folder-1" },
        ]),
        makeEventFilter(FileCreated, [
          { field: "backlinkIds.folder", operator: "equals", value: "folder-1" },
        ])
      )

      // Concurrent modification
      yield* store.append([
        {
          eventType: "FileCreated",
          payload: { fileId: "file-concurrent", name: "concurrent.txt" },
          occurredAt: DateTime.now,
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
              occurredAt: DateTime.now,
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

### Phase 4: Effect Request Batching for Context Capture

**Files:**
- `packages/eventstore-effect/src/ContextBatcher.ts` - Request-based batching
- `packages/eventstore-effect/test/ContextBatcher.test.ts` - Batching tests

**Rationale:**
When multiple command handlers execute concurrently, they may request overlapping contexts. Effect Requests allow us to batch these context captures into a single query.

**Implementation:**

```typescript
// src/ContextBatcher.ts

/**
 * Request for capturing a context
 */
export interface ContextCaptureRequest<E extends ReadonlyArray<EventDefinition>>
  extends Request.Request<FineGrainedContext<E>, never> {
  readonly _tag: "ContextCaptureRequest"
  readonly predicates: { readonly [K in keyof E]: EventFilter<E[K]> }
}

export const ContextCaptureRequest = Request.tagged<ContextCaptureRequest<any>>(
  "ContextCaptureRequest"
)

/**
 * Create a resolver that batches context captures
 */
export const makeContextResolver = (
  store: EventStoreService
): Effect.Effect<
  RequestResolver.RequestResolver<ContextCaptureRequest<any>>,
  never,
  never
> =>
  Effect.gen(function* () {
    return RequestResolver.makeBatched((requests: Array<ContextCaptureRequest<any>>) =>
      Effect.gen(function* () {
        // Deduplicate predicates by hashing
        const uniqueRequests = deduplicateRequests(requests)

        // Execute all unique context captures
        const results = yield* Effect.all(
          uniqueRequests.map(req =>
            store.captureContext(...req.predicates).pipe(
              Effect.map(context => [req, context] as const)
            )
          ),
          { concurrency: "unbounded" }
        )

        // Fulfill all requests (including duplicates)
        return Effect.forEach(requests, req => {
          const result = results.find(([r]) => isSameRequest(r, req))
          return result
            ? Request.succeed(req, result[1])
            : Request.fail(req, new Error("Context not captured"))
        })
      })
    )
  })

/**
 * Capture context using batched requests
 */
export const captureContextBatched = <E extends ReadonlyArray<EventDefinition>>(
  ...predicates: { [K in keyof E]: EventFilter<E[K]> }
): Effect.Effect<FineGrainedContext<E>, never, RequestResolver.RequestResolver<ContextCaptureRequest<any>>> =>
  Effect.request(
    ContextCaptureRequest({ predicates }),
    makeContextResolver // Will be provided as a layer
  )
```

**Test:**

```typescript
// test/ContextBatcher.test.ts

describe("ContextBatcher - Request Batching", () => {
  it.effect("should batch multiple concurrent context captures", () =>
    Effect.gen(function* () {
      const store = yield* makeMemoryEventStore
      const resolver = yield* makeContextResolver(store)

      // Seed data
      yield* store.append([
        { eventType: "TaskCreated", payload: { taskId: "task-1", title: "Task 1" }, occurredAt: DateTime.now, backlinkIds: {} },
        { eventType: "TaskCreated", payload: { taskId: "task-2", title: "Task 2" }, occurredAt: DateTime.now, backlinkIds: {} },
      ])

      // Execute 10 concurrent commands requesting the same context
      const commands = Array.from({ length: 10 }, (_, i) =>
        captureContextBatched(
          makeEventFilter(TaskCreated, [
            { field: "payload.taskId", operator: "equals", value: "task-1" },
          ])
        )
      )

      const results = yield* Effect.all(commands, { concurrency: "unbounded" }).pipe(
        Effect.provide(Layer.succeed(RequestResolver.RequestResolver, resolver))
      )

      // All should get the same context
      expect(results.length).toBe(10)
      expect(results.every(r => r.atSequence === 1)).toBe(true)
    })
  )
})
```

**Run:** `pnpm test -- ContextBatcher.test.ts`
**Expected:** Batching tests pass

---

### Phase 5: PostgreSQL Implementation

**Files:**
- `packages/eventstore-effect/src/PostgresEventStore.ts` - Postgres implementation
- `packages/eventstore-effect/test/PostgresEventStore.test.ts` - Integration tests

**Implementation Highlights:**

```typescript
// src/PostgresEventStore.ts

export const makePostgresEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  // Initialize schema
  yield* sql`
    CREATE TABLE IF NOT EXISTS events (
      id UUID PRIMARY KEY,
      event_type VARCHAR(255) NOT NULL,
      payload JSONB NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      backlink_ids JSONB NOT NULL,
      persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sequence_number BIGSERIAL UNIQUE NOT NULL,

      INDEX idx_event_type ON event_type,
      INDEX idx_payload_gin ON payload USING GIN,
      INDEX idx_backlink_ids_gin ON backlink_ids USING GIN
    )
  `

  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...predicates: { [K in keyof E]: EventFilter<E[K]> }
  ): Effect.Effect<FineGrainedContext<E>, never, never> =>
    Effect.gen(function* () {
      // Build SQL WHERE clause from predicates
      const whereClause = buildSqlWhereClause(predicates)

      const rows = yield* sql`
        SELECT * FROM events
        WHERE ${whereClause}
        ORDER BY sequence_number
      `

      const events = rows.map(rowToPersistedEvent)
      const atSequence = events.length > 0
        ? events[events.length - 1].sequenceNumber
        : 0

      return {
        eventStream: Stream.fromIterable(events) as any,
        atSequence,
        predicates,
      }
    })

  const append = <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, OptimisticLockError, never> =>
    sql.withTransaction(
      Effect.gen(function* () {
        // CCC validation
        if (options) {
          const whereClause = buildSqlWhereClause(options.validatedAgainst.predicates)

          const rows = yield* sql`
            SELECT sequence_number FROM events
            WHERE ${whereClause}
            ORDER BY sequence_number DESC
            LIMIT 1
            FOR UPDATE -- Lock rows for CCC check
          `

          const currentSequence = rows.length > 0 ? rows[0].sequence_number : 0

          if (currentSequence !== options.validatedAgainst.atSequence) {
            yield* Effect.fail(new OptimisticLockError({ /* ... */ }))
          }
        }

        // Insert events
        const insertedRows = yield* Effect.all(
          events.map(event =>
            sql`
              INSERT INTO events (id, event_type, payload, occurred_at, backlink_ids)
              VALUES (
                gen_random_uuid(),
                ${event.eventType},
                ${JSON.stringify(event.payload)},
                ${event.occurredAt},
                ${JSON.stringify(event.backlinkIds)}
              )
              RETURNING *
            `
          ),
          { concurrency: 1 } // Sequential to maintain order
        )

        return insertedRows.flat().map(rowToPersistedEvent)
      })
    )

  return { captureContext, append, /* readByIds, subscribeFromSequence */ }
})
```

**Run:** `pnpm test -- PostgresEventStore.test.ts`
**Expected:** PostgreSQL integration tests pass

---

### Phase 6: Documentation & Examples

**Files:**
- `packages/eventstore-effect/README.md` - Package documentation
- `packages/eventstore-effect/examples/task-management.ts` - Full example
- Update `event-sourcing-distilled.md` with CCC implementation references

**Example: Task Management System**

```typescript
// examples/task-management.ts

/**
 * Complete example: Task management with CCC
 */

// 1. Define Events
const TaskCreated = makeEventDefinition(
  "TaskCreated",
  1,
  { taskId: S.UUID, title: S.String, description: S.String },
  {},
  { title: "Task Created", description: "A new task was created" }
)

const SubtaskCreated = makeEventDefinition(
  "SubtaskCreated",
  1,
  { subtaskId: S.UUID, title: S.String },
  { parent: Link.to("TaskCreated") },
  { title: "Subtask Created", description: "A subtask was created under a task" }
)

const TaskArchived = makeEventDefinition(
  "TaskArchived",
  1,
  { taskId: S.UUID, reason: S.String },
  { task: Link.to("TaskCreated") },
  { title: "Task Archived", description: "Task was archived" }
)

const SubtaskArchived = makeEventDefinition(
  "SubtaskArchived",
  1,
  { subtaskId: S.UUID },
  { subtask: Link.to("SubtaskCreated") },
  { title: "Subtask Archived", description: "Subtask was archived" }
)

// 2. Define Commands
interface CreateTaskCommand {
  taskId: string
  title: string
  description: string
}

interface ArchiveTaskCommand {
  taskId: string
  reason: string
}

// 3. Implement Command Slices
const createTaskSlice = makeCommandSlice<CreateTaskCommand, []>({
  contextPredicates: () => [],
  handler: (cmd) =>
    Effect.succeed([
      {
        eventType: "TaskCreated",
        payload: {
          taskId: cmd.taskId,
          title: cmd.title,
          description: cmd.description,
        },
        occurredAt: DateTime.now,
        backlinkIds: {},
      },
    ]),
})

const archiveTaskSlice = makeCommandSlice<
  ArchiveTaskCommand,
  [typeof TaskCreated, typeof SubtaskCreated]
>({
  contextPredicates: (cmd) => [
    makeEventFilter(TaskCreated, [
      { field: "payload.taskId", operator: "equals", value: cmd.taskId },
    ]),
    makeEventFilter(SubtaskCreated, [
      { field: "backlinkIds.parent", operator: "equals", value: cmd.taskId },
    ]),
  ],

  handler: (cmd, context) =>
    Effect.gen(function* () {
      // Expand: archive task and all subtasks
      const archiveEvents = yield* expandEvents(context, (event) => {
        if (event.eventType === "TaskCreated") {
          return Option.some({
            eventType: "TaskArchived",
            payload: { taskId: event.payload.taskId, reason: cmd.reason },
            occurredAt: DateTime.now,
            backlinkIds: { task: event.id },
          })
        }
        if (event.eventType === "SubtaskCreated") {
          return Option.some({
            eventType: "SubtaskArchived",
            payload: { subtaskId: event.payload.subtaskId },
            occurredAt: DateTime.now,
            backlinkIds: { subtask: event.id },
          })
        }
        return Option.none()
      })

      return archiveEvents
    }),
})

// 4. Run Program
const program = Effect.gen(function* () {
  const store = yield* makeMemoryEventStore

  // Create task
  yield* createTaskSlice({ taskId: "task-1", title: "Build Feature", description: "..." }).pipe(
    Effect.provideService(EventStore, store)
  )

  // Add subtasks
  yield* store.append([
    {
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-1", title: "Design" },
      occurredAt: DateTime.now,
      backlinkIds: { parent: "task-1" },
    },
    {
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-2", title: "Implementation" },
      occurredAt: DateTime.now,
      backlinkIds: { parent: "task-1" },
    },
  ])

  // Archive task (will cascade to subtasks with CCC guarantee)
  yield* archiveTaskSlice({ taskId: "task-1", reason: "Completed" }).pipe(
    Effect.provideService(EventStore, store)
  )

  // Verify
  const allEvents = yield* Ref.get(store.eventsRef)
  console.log(`Total events: ${allEvents.length}`) // Should be 5 (1 task + 2 subtasks + 2 archives)
})

Effect.runPromise(program)
```

---

## Key Design Decisions

### 1. Why "Fine-grained Context" instead of "QueryResult"?

**Terminology matters.** "Query" implies a passive request. "Context" implies a claim about logical state that must hold for a command to succeed.

### 2. Why Stream instead of Array?

**Memory & Composability.** Large contexts (e.g., "all files in a folder with 10,000 files") should not be loaded into memory. Streams allow functional composition with Effect combinators.

### 3. Why re-execute predicates during append?

**Phantom Read Prevention.** The context could change between capture and append. Re-executing the predicates ensures the "logical boundary" is unchanged, providing true optimistic locking.

### 4. Why typed unions for event streams?

**Type Safety.** Command handlers should only see events they filtered for. TypeScript ensures exhaustiveness checking and autocomplete for domain logic.

### 5. Why Effect Requests for batching?

**Performance.** Multiple commands executing concurrently may request overlapping contexts. Batching reduces database queries while maintaining correctness.

## Testing Strategy

### Unit Tests
- Predicate engine evaluation
- Context capture type safety
- CCC validation logic

### Integration Tests
- Concurrent command execution
- Optimistic lock detection
- Event expander patterns
- Postgres transaction isolation

### Property Tests
- CCC never allows inconsistent appends
- Context capture is idempotent
- Predicate evaluation is deterministic

## Migration Path from Existing System

### For `@routelab/eventstore-effect` Users

1. **Event Definitions**: No changes required (already using `makeEventDefinition`)
2. **Queries**: Replace `store.query()` with `store.captureContext()`
3. **Commands**: Wrap handlers in `makeCommandSlice` to get automatic CCC
4. **Projectors**: No changes (subscribeFromSequence works the same)

### For Aggregate-Based Systems

1. **Step 1**: Define predicates that replicate aggregate boundaries
2. **Step 2**: Use CCC with aggregate-like filters initially
3. **Step 3**: Gradually refine predicates to true fine-grained boundaries
4. **Step 4**: Remove aggregate ID constraints entirely

## Performance Considerations

### Indexing Strategy

PostgreSQL GIN indexes on `payload` and `backlink_ids` enable efficient predicate evaluation:

```sql
CREATE INDEX idx_payload_gin ON events USING GIN(payload jsonb_path_ops);
CREATE INDEX idx_backlink_ids_gin ON events USING GIN(backlink_ids jsonb_path_ops);
```

### Batching Contexts

Effect Requests deduplicate overlapping context captures, reducing database load.

### Streaming Large Contexts

For contexts with >1000 events, use `Stream.run` instead of `Stream.runCollect` to avoid memory pressure.

## Observability

### Tracing

All operations include Effect spans:
- `EventStore.captureContext` with predicate count
- `EventStore.append` with CCC validation info
- `OptimisticLockError` annotations with conflict details

### Metrics

Track:
- Context capture latency
- Append success/failure rate
- CCC conflict frequency
- Average context size

## Future Enhancements

1. **Predicate Optimization**: Analyze predicate patterns to suggest indexes
2. **Context Caching**: Memoize frequently-requested contexts
3. **Distributed CCC**: Cross-service consistency with distributed locks
4. **Visual Debugger**: UI showing context boundaries and conflicts
5. **Schema Migration**: Automatic upcasting for event evolution

---

**Total Implementation:** 6 phases, ~40 steps
**Estimated Complexity:** High (distributed systems + type-level programming)
**Prerequisites:** Deep understanding of Effect-TS, event sourcing, optimistic locking

**Success Criteria:**
- ✅ Type-safe context capture with union types
- ✅ CCC prevents all phantom reads in tests
- ✅ Event expander pattern demonstrated
- ✅ PostgreSQL implementation matches Memory semantics
- ✅ Effect Request batching reduces query load
- ✅ Full documentation with examples

---

**Document Status**: Comprehensive Design & Implementation Plan
**Last Updated**: 2025-01-13
**Next Step**: Begin Phase 1 - Core Type System
