> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-integration-plan-v3.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# CCC Integration Plan v3: PostgreSQL-First with Pure Effects

**Date:** 2025-01-13
**Status:** superseded by [2025-01-13-ccc-integration-plan-v3-generics-refined.md](2025-01-13-ccc-integration-plan-v3-generics-refined.md) — generics pass followed
**Architecture:** Command Context Consistency (CCC) with Effect-first PostgreSQL implementation

## Executive Summary

This plan implements **Command Context Consistency (CCC)** in `@routelab/eventstore-effect` with:

1. **PostgreSQL-first implementation** using `@effect/sql` and `@routelab/json-logic-effect`
2. **Pure Effect APIs** - all operations return `Effect.Effect<A, E, R>` (no async/await)
3. **Type-safe JSONLogic filters** with compile-time path validation
4. **SQL-compiled predicates** for efficient database queries

## Core Design Principles

### 1. Effect-First API Design

**All operations are Effects:**
```typescript
// ❌ Bad: Async/await or pure functions
const captureContext = async (...filters) => { ... }
const filterEvents = (events, filters) => events.filter(...)

// ✅ Good: Pure Effect-returning functions
const captureContext: (...filters) => Effect.Effect<Context, never, SqlClient>
const filterEvents: (filters) => Effect.Effect<Array<Event>, never, SqlClient>
```

**No side effects in function bodies:**
```typescript
// ❌ Bad: Side effect in function body
const makeFilter = (def, rule) => {
  console.log("Creating filter")  // Side effect!
  return { definition: def, rule }
}

// ✅ Good: Pure data construction, logging as Effect
const makeFilter = (def, rule): EventFilter<E> => ({ definition: def, rule })
const logFilter = (filter: EventFilter) => Effect.logInfo(`Filter: ${filter.definition.name}`)
```

### 2. PostgreSQL as Primary Implementation

**In-memory store is for testing only:**
- Postgres implementation drives API design
- Memory store implements same interface for unit tests
- Production systems use PostgreSQL exclusively

### 3. SQL-Compiled Filters

**JSONLogic compiles to SQL WHERE clauses:**
```typescript
// JSONLogic filter
const filter = makeEventFilter(TaskCreated, {
  "==": [{ var: "payload.taskId" }, "task-1"]
})

// Compiled to SQL
SELECT * FROM events
WHERE event_type = 'TaskCreated'
  AND payload->>'taskId' = 'task-1'
```

## Type System Architecture

### Layer 4: JSONLogic Event Filters

```typescript
// src/EventFilter.ts

import { Effect, Schema as S } from "effect"
import type { TypedRulesLogic } from "@routelab/json-logic-effect"
import type { EventDefinition, PersistedEvent } from "./EventLayers.js"

/**
 * Event Filter - associates a JSONLogic rule with an EventDefinition
 *
 * This is a pure data structure with no side effects.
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
 * Create a type-safe event filter (pure data construction)
 *
 * @example
 * ```typescript
 * const filter = makeEventFilter(TaskCreated, {
 *   "==": [{ var: "payload.taskId" }, "task-1"]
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
 * JSONLogic builder helpers (pure functions returning JSONLogic objects)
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

  /** payload.field < value */
  payloadLessThan: <T>(field: string, value: T): TypedRulesLogic<any> => ({
    "<": [{ var: `payload.${field}` }, value],
  }),

  /** AND multiple conditions */
  and: (...rules: TypedRulesLogic<any>[]): TypedRulesLogic<any> => ({
    and: rules,
  }),

  /** OR multiple conditions */
  or: (...rules: TypedRulesLogic<any>[]): TypedRulesLogic<any> => ({
    or: rules,
  }),

  /** NOT condition */
  not: (rule: TypedRulesLogic<any>): TypedRulesLogic<any> => ({
    "!": rule,
  }),
}

/**
 * Validate filter structure (Effect-based validation)
 */
export const validateFilter = <E extends EventDefinition>(
  filter: EventFilter<E>
): Effect.Effect<EventFilter<E>, FilterValidationError, never> =>
  Effect.gen(function* () {
    // Validate that rule is a valid JSONLogic object
    if (typeof filter.rule !== "object" || filter.rule === null) {
      return yield* Effect.fail(
        new FilterValidationError({
          message: "Filter rule must be a JSONLogic object",
          filter,
        })
      )
    }

    return filter
  })

/**
 * Filter validation error
 */
export class FilterValidationError extends S.TaggedError<FilterValidationError>()(
  "FilterValidationError",
  {
    message: S.String,
    filter: S.Unknown,
  }
) {}
```

### Layer 5: Fine-grained Context

```typescript
// src/FineGrainedContext.ts

import { Stream, Schema as S, Effect } from "effect"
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
 * This is a pure data structure representing a claim:
 * "At sequence X, these JSONLogic filters yielded this stream of events"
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
 * Create a context from a stream and filters (pure data construction)
 */
export const makeFineGrainedContext = <
  E extends ReadonlyArray<EventDefinition>
>(
  eventStream: Stream.Stream<PersistedEvent, never, never>,
  atSequence: number,
  filters: EventFilterSet<E>
): FineGrainedContext<E> => ({
  eventStream: eventStream as Stream.Stream<UnionOfPersistedEvents<E>, never, never>,
  atSequence,
  filters,
})
```

### Layer 6: Event Store Service Interface

```typescript
// src/EventStore.ts

import { Context, Data, Effect, Stream, Schema as S } from "effect"
import type { DraftEvent, PersistedEvent, PersistedEventId } from "./EventLayers.js"
import type { EventDefinition } from "./EventLayers.js"
import type { FineGrainedContext, CCCOptions } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventFilter.js"

/**
 * Optimistic lock error - context has changed
 */
export class OptimisticLockError extends S.TaggedError<OptimisticLockError>()(
  "OptimisticLockError",
  {
    message: S.String,
    expectedSequence: S.Number,
    actualSequence: S.Number,
    affectedFilters: S.Array(S.String),
  }
) {}

/**
 * Event store error (generic database errors)
 */
export class EventStoreError extends S.TaggedError<EventStoreError>()(
  "EventStoreError",
  {
    message: S.String,
    cause: S.Unknown,
  }
) {}

/**
 * Event Store Service Interface
 *
 * All operations return Effects - no async/await or side effects in function bodies
 */
export interface EventStoreService {
  /**
   * Capture a fine-grained context using JSONLogic filters
   *
   * Returns an Effect that, when executed, queries the event store
   * and returns a streaming context.
   *
   * @example
   * ```typescript
   * const contextEffect = store.captureContext(
   *   makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
   *   makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-1"))
   * )
   *
   * const context = yield* contextEffect
   * ```
   */
  readonly captureContext: <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
  ) => Effect.Effect<FineGrainedContext<E>, EventStoreError, never>

  /**
   * Append events with optional CCC validation
   *
   * Returns an Effect that, when executed, validates the context
   * (if provided) and atomically appends events.
   *
   * @example
   * ```typescript
   * const appendEffect = store.append(
   *   [TaskArchived.make({ taskId: "task-1" })],
   *   { validatedAgainst: context }
   * )
   *
   * const persistedEvents = yield* appendEffect
   * ```
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | EventStoreError,
    never
  >

  /**
   * Read events by IDs
   *
   * Returns an Effect that fetches events by their persistence IDs.
   */
  readonly readByIds: (
    ids: ReadonlyArray<PersistedEventId>
  ) => Effect.Effect<ReadonlyArray<PersistedEvent>, EventStoreError, never>

  /**
   * Subscribe to all events from a given sequence
   *
   * Returns a Stream of events starting from the specified sequence.
   * Used by projectors for continuous event processing.
   */
  readonly subscribeFromSequence: (
    fromSequence: number
  ) => Stream.Stream<PersistedEvent, EventStoreError, never>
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

### Phase 1: PostgreSQL Event Store Implementation

**Priority:** HIGH (Primary implementation)

**Files:**
- `packages/eventstore-effect/src/PostgresEventStore.ts` - Main implementation
- `packages/eventstore-effect/src/SqlFilterCompiler.ts` - JSONLogic to SQL compiler
- `packages/eventstore-effect/test/PostgresEventStore.test.ts` - Integration tests

#### Step 1.1: Create SqlFilterCompiler.ts

```typescript
// src/SqlFilterCompiler.ts

import { Effect, Data, Schema as S } from "effect"
import * as Sql from "@effect/sql"
import { jsonLogicToPostgresWhere } from "@routelab/json-logic-effect"
import type { EventFilter, EventFilterSet } from "./EventFilter.js"
import type { EventDefinition } from "./EventLayers.js"

/**
 * SQL compilation error
 */
export class SqlCompilationError extends S.TaggedError<SqlCompilationError>()(
  "SqlCompilationError",
  {
    message: S.String,
    filter: S.Unknown,
    cause: S.Unknown,
  }
) {}

/**
 * Compiled SQL WHERE clause
 */
export interface CompiledWhereClause {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

/**
 * Compile a single EventFilter to SQL WHERE clause
 *
 * Returns an Effect that compiles the JSONLogic rule to Postgres-compatible SQL.
 *
 * @example
 * ```typescript
 * const filter = makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1"))
 * const whereEffect = compileSingleFilter(filter)
 * const where = yield* whereEffect
 * // where.sql = "(event_type = $1 AND payload->>'taskId' = $2)"
 * // where.params = ["TaskCreated", "task-1"]
 * ```
 */
export const compileSingleFilter = <E extends EventDefinition>(
  filter: EventFilter<E>
): Effect.Effect<CompiledWhereClause, SqlCompilationError, never> =>
  Effect.gen(function* () {
    try {
      // Event type constraint (always required)
      const eventTypeConstraint = `event_type = '${filter.definition.name}'`

      // Compile JSONLogic rule to SQL
      const jsonLogicSql = yield* Effect.try({
        try: () => jsonLogicToPostgresWhere(filter.rule),
        catch: (error) =>
          new SqlCompilationError({
            message: "Failed to compile JSONLogic to SQL",
            filter,
            cause: error,
          }),
      })

      // Combine event type and rule constraints
      const sql = `(${eventTypeConstraint} AND ${jsonLogicSql})`

      return {
        sql,
        params: [], // Parameters are inlined in SQL for now (can be parameterized later)
      }
    } catch (error) {
      return yield* Effect.fail(
        new SqlCompilationError({
          message: "Unexpected error during SQL compilation",
          filter,
          cause: error,
        })
      )
    }
  })

/**
 * Compile multiple filters to SQL WHERE clause with OR semantics
 *
 * Returns an Effect that compiles all filters and combines them with OR.
 *
 * @example
 * ```typescript
 * const filters = [
 *   makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
 *   makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-1"))
 * ]
 * const whereEffect = compileFilters(filters)
 * const where = yield* whereEffect
 * // where.sql = "((event_type = 'TaskCreated' AND ...) OR (event_type = 'SubtaskCreated' AND ...))"
 * ```
 */
export const compileFilters = <E extends ReadonlyArray<EventDefinition>>(
  filters: EventFilterSet<E>
): Effect.Effect<CompiledWhereClause, SqlCompilationError, never> =>
  Effect.gen(function* () {
    if (filters.length === 0) {
      return { sql: "TRUE", params: [] }
    }

    // Compile each filter
    const compiledFilters = yield* Effect.all(
      filters.map((filter) => compileSingleFilter(filter)),
      { concurrency: "unbounded" }
    )

    // Combine with OR
    const sql = compiledFilters.map((cf) => cf.sql).join(" OR ")
    const params = compiledFilters.flatMap((cf) => cf.params)

    return { sql: `(${sql})`, params }
  })

/**
 * Create SQL query for context capture
 *
 * Returns an Effect that builds the full SELECT query for capturing a context.
 */
export const buildContextQuery = <E extends ReadonlyArray<EventDefinition>>(
  filters: EventFilterSet<E>
): Effect.Effect<string, SqlCompilationError, never> =>
  Effect.gen(function* () {
    const whereClause = yield* compileFilters(filters)

    return `
      SELECT
        id,
        event_type,
        payload,
        occurred_at,
        backlink_ids,
        persisted_at,
        sequence_number
      FROM events
      WHERE ${whereClause.sql}
      ORDER BY sequence_number
    `
  })

/**
 * Build SQL query to check if context has changed (for CCC)
 *
 * Returns an Effect that builds a query to get the max sequence number
 * of events matching the filters.
 */
export const buildContextCheckQuery = <E extends ReadonlyArray<EventDefinition>>(
  filters: EventFilterSet<E>
): Effect.Effect<string, SqlCompilationError, never> =>
  Effect.gen(function* () {
    const whereClause = yield* compileFilters(filters)

    return `
      SELECT COALESCE(MAX(sequence_number), 0) as max_sequence
      FROM events
      WHERE ${whereClause.sql}
    `
  })
```

**Run:** `pnpm build`
**Expected:** SQL compiler compiles successfully

#### Step 1.2: Create PostgresEventStore.ts

```typescript
// src/PostgresEventStore.ts

import { Effect, Layer, Stream, Schema as S } from "effect"
import * as Sql from "@effect/sql"
import type {
  EventDefinition,
  DraftEvent,
  PersistedEvent,
  PersistedEventId,
} from "./EventLayers.js"
import type { EventFilterSet } from "./EventFilter.js"
import {
  makeFineGrainedContext,
  type FineGrainedContext,
  type CCCOptions,
} from "./FineGrainedContext.js"
import {
  EventStore,
  EventStoreError,
  OptimisticLockError,
  type EventStoreService,
} from "./EventStore.js"
import { buildContextQuery, buildContextCheckQuery } from "./SqlFilterCompiler.js"

/**
 * Row type from events table
 */
interface EventRow {
  readonly id: string
  readonly event_type: string
  readonly payload: unknown
  readonly occurred_at: Date
  readonly backlink_ids: unknown
  readonly persisted_at: Date
  readonly sequence_number: number
}

/**
 * Convert database row to PersistedEvent (pure function)
 */
const rowToPersistedEvent = (row: EventRow): PersistedEvent => ({
  id: row.id as PersistedEventId,
  eventType: row.event_type,
  payload: row.payload,
  occurredAt: row.occurred_at,
  backlinkIds: (row.backlink_ids as Record<string, string | string[]>) || {},
  persistedAt: row.persisted_at,
  sequenceNumber: row.sequence_number,
})

/**
 * Make PostgreSQL Event Store implementation
 *
 * Returns an Effect that creates the EventStore service.
 * All methods return Effects - no async/await.
 */
export const makePostgresEventStore: Effect.Effect<
  EventStoreService,
  never,
  Sql.SqlClient.SqlClient
> = Effect.gen(function* () {
  const sql = yield* Sql.SqlClient.SqlClient

  // Initialize schema (Effect-based DDL)
  yield* sql`
    CREATE TABLE IF NOT EXISTS events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_type VARCHAR(255) NOT NULL,
      payload JSONB NOT NULL,
      occurred_at TIMESTAMPTZ NOT NULL,
      backlink_ids JSONB NOT NULL DEFAULT '{}'::jsonb,
      persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sequence_number BIGSERIAL UNIQUE NOT NULL
    )
  `.pipe(
    Effect.catchAll((error) =>
      Effect.logError("Failed to initialize events table").pipe(
        Effect.zipRight(Effect.fail(error))
      )
    )
  )

  // Create indexes (Effect-based)
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_events_type
    ON events(event_type)
  `.pipe(Effect.catchAll(() => Effect.void))

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_events_payload_gin
    ON events USING GIN(payload jsonb_path_ops)
  `.pipe(Effect.catchAll(() => Effect.void))

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_events_backlink_ids_gin
    ON events USING GIN(backlink_ids jsonb_path_ops)
  `.pipe(Effect.catchAll(() => Effect.void))

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_events_sequence
    ON events(sequence_number)
  `.pipe(Effect.catchAll(() => Effect.void))

  /**
   * Capture a fine-grained context using JSONLogic filters
   *
   * Returns an Effect that:
   * 1. Compiles filters to SQL
   * 2. Executes query against Postgres
   * 3. Returns streaming context
   */
  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
  ): Effect.Effect<FineGrainedContext<E>, EventStoreError, never> =>
    Effect.gen(function* () {
      // Build SQL query
      const query = yield* buildContextQuery(filters).pipe(
        Effect.mapError(
          (err) =>
            new EventStoreError({
              message: "Failed to compile filters to SQL",
              cause: err,
            })
        )
      )

      // Execute query
      const rows = yield* sql.unsafe(query).pipe(
        Effect.mapError(
          (err) =>
            new EventStoreError({
              message: "Failed to execute context query",
              cause: err,
            })
        )
      )

      // Convert rows to PersistedEvents
      const events = (rows as ReadonlyArray<EventRow>).map(rowToPersistedEvent)

      // Calculate max sequence
      const atSequence =
        events.length > 0 ? events[events.length - 1].sequenceNumber : 0

      // Create streaming context
      const eventStream = Stream.fromIterable(events)

      return makeFineGrainedContext(eventStream, atSequence, filters)
    })

  /**
   * Append events with optional CCC validation
   *
   * Returns an Effect that:
   * 1. Validates context if provided (CCC check)
   * 2. Atomically inserts events in a transaction
   * 3. Returns persisted events
   */
  const append = <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ): Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | EventStoreError,
    never
  > =>
    sql.withTransaction(
      Effect.gen(function* () {
        // CCC Validation: Re-execute filters if context provided
        if (options) {
          const checkQuery = yield* buildContextCheckQuery(
            options.validatedAgainst.filters
          ).pipe(
            Effect.mapError(
              (err) =>
                new EventStoreError({
                  message: "Failed to compile CCC check query",
                  cause: err,
                })
            )
          )

          const result = yield* sql.unsafe(checkQuery).pipe(
            Effect.mapError(
              (err) =>
                new EventStoreError({
                  message: "Failed to execute CCC check",
                  cause: err,
                })
            )
          )

          const currentSequence = (result as any)[0]?.max_sequence ?? 0

          if (currentSequence !== options.validatedAgainst.atSequence) {
            return yield* Effect.fail(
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

        // Insert events (one by one to maintain order)
        const insertedRows = yield* Effect.all(
          events.map((event) =>
            sql`
              INSERT INTO events (
                event_type,
                payload,
                occurred_at,
                backlink_ids
              ) VALUES (
                ${event.eventType},
                ${JSON.stringify(event.payload)}::jsonb,
                ${event.occurredAt},
                ${JSON.stringify(event.backlinkIds)}::jsonb
              )
              RETURNING *
            `.pipe(
              Effect.mapError(
                (err) =>
                  new EventStoreError({
                    message: `Failed to insert event: ${event.eventType}`,
                    cause: err,
                  })
              )
            )
          ),
          { concurrency: 1 } // Sequential to maintain order
        )

        // Convert rows to PersistedEvents
        return insertedRows.flatMap((rows) =>
          (rows as ReadonlyArray<EventRow>).map(rowToPersistedEvent)
        )
      })
    )

  /**
   * Read events by IDs
   *
   * Returns an Effect that fetches events by their IDs.
   */
  const readByIds = (
    ids: ReadonlyArray<PersistedEventId>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, EventStoreError, never> =>
    Effect.gen(function* () {
      if (ids.length === 0) {
        return []
      }

      const rows = yield* sql`
        SELECT * FROM events
        WHERE id = ANY(${ids})
        ORDER BY sequence_number
      `.pipe(
        Effect.mapError(
          (err) =>
            new EventStoreError({
              message: "Failed to read events by IDs",
              cause: err,
            })
        )
      )

      return (rows as ReadonlyArray<EventRow>).map(rowToPersistedEvent)
    })

  /**
   * Subscribe to events from a sequence
   *
   * Returns a Stream that continuously emits events.
   * For Postgres, this uses polling (can be upgraded to LISTEN/NOTIFY).
   */
  const subscribeFromSequence = (
    fromSequence: number
  ): Stream.Stream<PersistedEvent, EventStoreError, never> =>
    Stream.fromEffect(
      sql`
        SELECT * FROM events
        WHERE sequence_number >= ${fromSequence}
        ORDER BY sequence_number
      `.pipe(
        Effect.map((rows) =>
          (rows as ReadonlyArray<EventRow>).map(rowToPersistedEvent)
        ),
        Effect.mapError(
          (err) =>
            new EventStoreError({
              message: "Failed to subscribe to events",
              cause: err,
            })
        )
      )
    ).pipe(Stream.flatMap(Stream.fromIterable))

  return EventStore.of({
    captureContext,
    append,
    readByIds,
    subscribeFromSequence,
  })
})

/**
 * PostgreSQL Event Store Layer
 *
 * Requires SqlClient from @effect/sql
 */
export const PostgresEventStoreLayer = Layer.effect(
  EventStore,
  makePostgresEventStore
)
```

**Run:** `pnpm build`
**Expected:** PostgreSQL event store compiles

#### Step 1.3: Write PostgreSQL integration tests

```typescript
// test/PostgresEventStore.test.ts

import { describe, it, expect, beforeAll, afterAll } from "vitest"
import { Effect, Either, Stream, Layer } from "effect"
import * as Sql from "@effect/sql"
import * as PgClient from "@effect/sql-pg"
import { PostgresEventStoreLayer, EventStore } from "../src/PostgresEventStore.js"
import { makeEventDefinition } from "../src/EventLayers.js"
import { makeEventFilter, Filter } from "../src/EventFilter.js"
import { Schema as S } from "effect"
import { Link } from "../src/Backlink.js"

describe("PostgresEventStore - CCC with JSONLogic", () => {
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

  // Test layer with Postgres
  const TestLayer = Layer.mergeAll(
    PgClient.layer({
      host: "localhost",
      port: 5432,
      database: "eventstore_test",
      username: "postgres",
      password: "postgres",
    }),
    PostgresEventStoreLayer
  )

  beforeAll(async () => {
    // Clean database before tests
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* Sql.SqlClient.SqlClient
        yield* sql`DROP TABLE IF EXISTS events CASCADE`
      }).pipe(Effect.provide(TestLayer))
    )
  })

  it.effect("should capture context with SQL-compiled filters", () =>
    Effect.gen(function* () {
      const store = yield* EventStore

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

      // Capture context using JSONLogic (compiled to SQL)
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-1")),
        makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-1"))
      )

      const events = yield* Stream.runCollect(context.eventStream)

      expect(events.length).toBe(2)
      expect(context.atSequence).toBeGreaterThan(0)
    }).pipe(Effect.provide(TestLayer))
  )

  it.effect("should detect concurrent modifications with CCC", () =>
    Effect.gen(function* () {
      const store = yield* EventStore

      yield* store.append([
        {
          eventType: "TaskCreated",
          payload: { taskId: "task-2", title: "Task 2" },
          occurredAt: new Date(),
          backlinkIds: {},
        },
      ])

      // Capture context
      const context = yield* store.captureContext(
        makeEventFilter(TaskCreated, Filter.payloadEquals("taskId", "task-2")),
        makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", "task-2"))
      )

      // Concurrent modification
      yield* store.append([
        {
          eventType: "SubtaskCreated",
          payload: { subtaskId: "sub-2", title: "Sub 2" },
          occurredAt: new Date(),
          backlinkIds: { parent: "task-2" },
        },
      ])

      // Try to append with stale context - should fail
      const result = yield* Effect.either(
        store.append(
          [
            {
              eventType: "TaskArchived",
              payload: { taskId: "task-2" },
              occurredAt: new Date(),
              backlinkIds: {},
            },
          ],
          { validatedAgainst: context }
        )
      )

      expect(Either.isLeft(result)).toBe(true)
    }).pipe(Effect.provide(TestLayer))
  )
})
```

**Run:** `pnpm test -- PostgresEventStore.test.ts`
**Expected:** PostgreSQL integration tests pass

---

### Phase 2: Memory Event Store (Testing Only)

**Priority:** MEDIUM (For unit tests only)

**Files:**
- `packages/eventstore-effect/src/MemoryEventStore.ts` - In-memory implementation
- `packages/eventstore-effect/test/MemoryEventStore.test.ts` - Unit tests

#### Step 2.1: Create MemoryEventStore.ts

```typescript
// src/MemoryEventStore.ts

import { Effect, Layer, Ref, Stream } from "effect"
import { evaluateJsonLogic } from "@routelab/json-logic-effect"
import type {
  EventDefinition,
  DraftEvent,
  PersistedEvent,
  PersistedEventId,
} from "./EventLayers.js"
import type { EventFilterSet } from "./EventFilter.js"
import {
  makeFineGrainedContext,
  type FineGrainedContext,
  type CCCOptions,
} from "./FineGrainedContext.js"
import {
  EventStore,
  EventStoreError,
  OptimisticLockError,
  type EventStoreService,
} from "./EventStore.js"

/**
 * Evaluate a single filter against a persisted event (Effect-based)
 */
const matchesFilter = <E extends EventDefinition>(
  event: PersistedEvent,
  filter: EventFilter<E>
): Effect.Effect<boolean, never, never> => {
  // First check: event type must match
  if (event.eventType !== filter.definition.name) {
    return Effect.succeed(false)
  }

  // Evaluate JSONLogic rule against event
  return evaluateJsonLogic(filter.rule, event).pipe(
    Effect.catchAll(() => Effect.succeed(false))
  )
}

/**
 * Filter events using JSONLogic (Effect-based)
 */
const filterEvents = <E extends ReadonlyArray<EventDefinition>>(
  events: ReadonlyArray<PersistedEvent>,
  filters: EventFilterSet<E>
): Effect.Effect<ReadonlyArray<PersistedEvent>, never, never> =>
  Effect.gen(function* () {
    const results = yield* Effect.all(
      events.map((event) =>
        Effect.gen(function* () {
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
 * Make in-memory Event Store (for testing)
 *
 * Returns an Effect that creates an in-memory EventStore service.
 */
export const makeMemoryEventStore: Effect.Effect<
  EventStoreService,
  never,
  never
> = Effect.gen(function* () {
  const eventsRef = yield* Ref.make<ReadonlyArray<PersistedEvent>>([])
  const sequenceRef = yield* Ref.make(0)

  const captureContext = <E extends ReadonlyArray<EventDefinition>>(
    ...filters: EventFilterSet<E>
  ): Effect.Effect<FineGrainedContext<E>, EventStoreError, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      const filtered = yield* filterEvents(allEvents, filters)

      const atSequence =
        filtered.length > 0 ? filtered[filtered.length - 1].sequenceNumber : 0

      const eventStream = Stream.fromIterable(filtered)

      return makeFineGrainedContext(eventStream, atSequence, filters)
    })

  const append = <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ): Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | EventStoreError,
    never
  > =>
    Effect.gen(function* () {
      // CCC Validation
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
          return yield* Effect.fail(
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

      // Atomic append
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

  const readByIds = (
    ids: ReadonlyArray<PersistedEventId>
  ): Effect.Effect<ReadonlyArray<PersistedEvent>, EventStoreError, never> =>
    Effect.gen(function* () {
      const allEvents = yield* Ref.get(eventsRef)
      return allEvents.filter((e) => ids.includes(e.id))
    })

  const subscribeFromSequence = (
    fromSequence: number
  ): Stream.Stream<PersistedEvent, EventStoreError, never> =>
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
 * Memory Event Store Layer (for testing)
 */
export const MemoryEventStoreLayer = Layer.effect(EventStore, makeMemoryEventStore)
```

**Run:** `pnpm build`
**Expected:** Memory event store compiles

---

### Phase 3: Command Slice Pattern

**Files:**
- `packages/eventstore-effect/src/CommandSlice.ts` - Effect-based command utilities
- `packages/eventstore-effect/test/CommandSlice.test.ts` - Command tests

#### Step 3.1: Create CommandSlice.ts (Effect-based)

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
import type { EventStoreError, OptimisticLockError } from "./EventStore.js"
import { EventStore } from "./EventStore.js"

/**
 * Command handler function type (Effect-based)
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
   * Define filters for this command's context (pure function)
   */
  readonly contextFilters: (cmd: Cmd) => EventFilterSet<E>

  /**
   * Handle the command (Effect-returning function)
   */
  readonly handler: CommandHandler<Cmd, E, Err>
}

/**
 * Create a command slice with automatic CCC
 *
 * Returns a function that takes a command and returns an Effect.
 * The Effect, when executed, captures context and appends events.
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
    OptimisticLockError | EventStoreError | Err,
    EventStore
  > =>
    Effect.gen(function* () {
      const store = yield* EventStore

      // 1. Capture context
      const filters = config.contextFilters(command)
      const context = yield* store.captureContext(...filters)

      // 2. Run command handler
      const newEvents = yield* config.handler(command, context)

      // 3. Append with CCC
      return yield* store.append(newEvents, { validatedAgainst: context })
    })
}

/**
 * Event Expander pattern (Effect-based)
 *
 * Returns an Effect that processes the context stream and produces draft events.
 */
export const expandEvents = <E extends ReadonlyArray<EventDefinition>>(
  context: FineGrainedContext<E>,
  expander: (event: any) => Effect.Effect<Option.Option<DraftEvent>, never, never>
): Effect.Effect<ReadonlyArray<DraftEvent>, never, never> =>
  context.eventStream.pipe(
    Stream.mapEffect(expander),
    Stream.filterMap((opt) => opt),
    Stream.runCollect,
    Effect.map((chunk) => Array.from(chunk))
  )

/**
 * Event Expander with pure function (convenience wrapper)
 *
 * For when the expander logic doesn't need Effect capabilities.
 */
export const expandEventsPure = <E extends ReadonlyArray<EventDefinition>>(
  context: FineGrainedContext<E>,
  expander: (event: any) => Option.Option<DraftEvent>
): Effect.Effect<ReadonlyArray<DraftEvent>, never, never> =>
  expandEvents(context, (event) => Effect.succeed(expander(event)))
```

**Run:** `pnpm build`
**Expected:** Command slice compiles

---

### Phase 4: Package Integration & Documentation

**Files:**
- `packages/eventstore-effect/package.json` - Dependencies
- `packages/eventstore-effect/src/index.ts` - Exports
- `packages/eventstore-effect/README.md` - Documentation

#### Step 4.1: Update package.json

```json
{
  "name": "@routelab/eventstore-effect",
  "dependencies": {
    "effect": "^3.19.8",
    "@effect/sql": "^0.20.0",
    "@effect/sql-pg": "^0.20.0",
    "@routelab/json-logic-effect": "workspace:*"
  }
}
```

**Run:** `pnpm install`

#### Step 4.2: Update exports

```typescript
// src/index.ts

// Existing DAG exports
export * from "./EventLayers.js"
export * from "./Backlink.js"
export * from "./DAG.js"
export * from "./Expander.js"

// New CCC exports
export * from "./EventFilter.js"
export * from "./SqlFilterCompiler.js"
export * from "./FineGrainedContext.js"
export * from "./EventStore.js"
export * from "./PostgresEventStore.js"
export * from "./MemoryEventStore.js"
export * from "./CommandSlice.js"

// Re-export JSONLogic types
export type { TypedRulesLogic } from "@routelab/json-logic-effect"
```

**Run:** `pnpm build`
**Expected:** Package builds successfully

---

## Key API Patterns

### 1. All Functions Return Effects

```typescript
// ❌ Bad: Async/await
const captureContext = async (...filters) => {
  const events = await queryDatabase(filters)
  return makeContext(events)
}

// ✅ Good: Effect-returning function
const captureContext = (...filters): Effect.Effect<Context, Error, SqlClient> =>
  Effect.gen(function* () {
    const events = yield* queryDatabase(filters)
    return makeContext(events)
  })
```

### 2. Pure Data Construction

```typescript
// ❌ Bad: Side effects during construction
const makeFilter = (def, rule) => {
  console.log("Creating filter") // Side effect!
  return { definition: def, rule }
}

// ✅ Good: Pure data construction
const makeFilter = (def, rule): EventFilter<E> => ({
  definition: def,
  rule,
})
```

### 3. Effect-Based Transformations

```typescript
// ❌ Bad: Pure array operations
const filterEvents = (events, filters) =>
  events.filter(e => /* logic */)

// ✅ Good: Effect-based filtering
const filterEvents = (events, filters): Effect.Effect<Array<Event>, never, never> =>
  Effect.gen(function* () {
    // Effect-based filtering logic
  })
```

## Success Criteria

- ✅ PostgreSQL implementation complete and tested
- ✅ All APIs return `Effect.Effect<A, E, R>`
- ✅ No async/await or side effects in function bodies
- ✅ JSONLogic filters compile to SQL
- ✅ CCC prevents phantom reads in Postgres tests
- ✅ Memory store available for unit tests
- ✅ Command slice pattern demonstrated

## Estimated Timeline

**Phase 1**: PostgreSQL Implementation - 4-6 hours
**Phase 2**: Memory Store (testing) - 1-2 hours
**Phase 3**: Command Slice - 1-2 hours
**Phase 4**: Integration & Docs - 1 hour

**Total**: 7-11 hours

---

**Document Status**: Implementation Plan (PostgreSQL-First, Pure Effects)
**Last Updated**: 2025-01-13
**Ready for Implementation**: ✅ Yes
