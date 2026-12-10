> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-12-10-eventstore-effect-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# @routelab/eventstore-effect Design

**Date:** 2025-12-10
**Status:** done — evolved into packages/graph-eventstore (CmdRegistry/EventRegistry)
**Architecture:** Aggregateless Event Sourcing with CCC (Command Context Consistency)

## Overview

This document describes the design for `@routelab/eventstore-effect`, a new Effect-based event sourcing package implementing the full architecture from [event-sourcing-distilled.md](../../event-sourcing-distilled.md). The package will be built entirely with Effect-TS, utilizing `@effect/sql` and Effect data structures, refs, and streams.

## Core Principles

1. **Aggregateless Event Sourcing** - No aggregate boundaries, single event stream
2. **Command Context Consistency (CCC)** - Fine-grained optimistic locking via query filters
3. **Event Scoping** - Backlinks between events form a DAG, no artificial entity IDs
4. **Vertical Slicing** - Features organized as self-contained Effect Services
5. **Effect-First** - Idiomatic Effect patterns throughout

## Package Structure

```
packages/eventstore-effect/
├── src/
│   ├── EventStore.ts          # Core service tag & interface
│   ├── Event.ts               # Event types, StoredEvent, EventQuery
│   ├── Memory.ts              # In-memory implementation
│   ├── Postgres.ts            # PostgreSQL implementation
│   ├── CommandSlice.ts        # CCC pipeline builder helpers
│   ├── QuerySlice.ts          # Read model projection helpers
│   └── index.ts               # Public API
├── test/
└── package.json
```

## Event Model

### Event Structure

Events are defined using Effect Schema with optional scope backlinks:

```typescript
import { Schema } from "effect"

// Events are simple schemas - no event ID in payload
const CoursePublished = Schema.Struct({
  title: Schema.String,
  instructor: Schema.String
})

const StudentEnrolled = Schema.Struct({
  studentName: Schema.String,
  courseTitle: Schema.String,
  scopes: Schema.Struct({
    studentRegisteredId: Schema.UUID,
    coursePublishedId: Schema.UUID
  })
})

// Event IDs assigned by EventStore on persistence
interface StoredEvent {
  readonly eventId: string        // UUID assigned at storage time
  readonly eventType: string       // Event discriminator
  readonly payload: unknown        // Schema-validated payload
  readonly sequenceNumber: number  // Global ordering
  readonly timestamp: DateTime.DateTime
}
```

### Key Event Principles

- **Event IDs are assigned on persistence**, not part of the payload schema
- **Scopes are optional backlinks** - unidirectional references to earlier events
- **Any event can become a scope root** retroactively when later events reference it
- **No entity invention** - events reference events that actually occurred
- **Use Schema.Struct** for simplicity (not Schema.Class)

### Event Union Schema

For type-safe queries, define a union of all application events:

```typescript
const AllEvents = Schema.Union(
  Schema.Struct({
    eventType: Schema.Literal("CoursePublished"),
    payload: CoursePublished
  }),
  Schema.Struct({
    eventType: Schema.Literal("StudentEnrolled"),
    payload: StudentEnrolled
  })
  // ... all other events
)

type AllEvents = typeof AllEvents.Type
```

## EventStore Service

### Service Definition

```typescript
import { Context, Effect, Stream, Layer } from "effect"
import * as Sql from "@effect/sql"

class EventStore extends Context.Tag("@routelab/EventStore")<EventStore, {
  // Query events with declarative filter
  readonly query: (
    query: EventQuery
  ) => Effect.Effect<QueryResult, EventStoreError>

  // Low-level append with optional CCC
  readonly append: (
    events: ReadonlyArray<Event>,
    options?: {
      readonly contextQuery: EventQuery
      readonly expectedMaxSequence: number
    }
  ) => Effect.Effect<void, OptimisticLockError | EventStoreError>

  // High-level CCC wrapper for command handlers
  readonly withCCC: <A, E, R>(
    contextQuery: EventQuery,
    handler: (context: QueryResult) => Effect.Effect<
      { readonly events: ReadonlyArray<Event>, readonly result: A },
      E,
      R
    >
  ) => Effect.Effect<A, OptimisticLockError | E | EventStoreError, R>

  // Stream of all events (for projections)
  readonly stream: Stream.Stream<StoredEvent, EventStoreError>
}>() {
  static readonly Memory: Layer.Layer<EventStore>
  static readonly Postgres: Layer.Layer<EventStore, never, Sql.SqlClient>
}
```

### Query API

Declarative event queries work uniformly across Memory and Postgres backends:

```typescript
// EventFilter - single filter criterion
interface EventFilter {
  readonly eventTypes: ReadonlyArray<string>  // OR within this array
  readonly payloadPredicates?: ReadonlyArray<Record<string, unknown>>  // OR within this array
  // AND between eventTypes and payloadPredicates
}

// EventQuery - multiple filters
interface EventQuery {
  readonly filters: ReadonlyArray<EventFilter>  // OR between filters
}

interface QueryResult {
  readonly events: ReadonlyArray<StoredEvent>
  readonly maxSequenceNumber: number
}

// Type-safe filter construction
const makeFilter = <Events extends { eventType: string; payload: any }>() =>
  <Tag extends Events["eventType"]>(
    eventTypes: ReadonlyArray<Tag>,
    payloadPredicates?: ReadonlyArray<
      Partial<Extract<Events, { eventType: Tag }>["payload"]>
    >
  ): EventFilter

const makeQuery = (...filters: ReadonlyArray<EventFilter>): EventQuery

// Usage
const enrollmentQuery = makeQuery(
  makeFilter<AllEvents>()(
    ['StudentEnrolled', 'StudentUnenrolled'],
    [{ studentName: 'Mary' }, { courseTitle: 'Event Sourcing 101' }]
  )
)
```

## Command Slices

Command slices implement state-changing operations following the CCC pattern. Each slice is an Effect Service.

### Schema Definitions

```typescript
import { Schema, Data, Effect } from "effect"

// Command schema
const EnrollStudentCommand = Schema.Struct({
  studentName: Schema.String,
  courseTitle: Schema.String
})

// Context model schema (projection of retrieved events)
const EnrollmentContext = Schema.Struct({
  studentCourseCount: Schema.Number,
  courseTotalStudents: Schema.Number,
  studentRegisteredId: Schema.optionalWith(Schema.UUID, { nullable: true }),
  coursePublishedId: Schema.optionalWith(Schema.UUID, { nullable: true })
})

// Result schema
const EnrollStudentResult = Schema.Struct({
  success: Schema.Literal(true),
  studentEnrolledId: Schema.UUID
})

// Errors using Data.TaggedError
class EnrollmentError extends Data.TaggedError("EnrollmentError")<{
  reason: string
}> {}
```

### CommandSlice Service

```typescript
class EnrollStudent extends Effect.Service<EnrollStudent>()("EnrollStudent", {
  effect: Effect.gen(function*() {
    const store = yield* EventStore

    return {
      execute: (cmd: typeof EnrollStudentCommand.Type) =>
        store.withCCC(
          // Step 1: Build context query
          makeQuery(
            makeFilter<AllEvents>()(
              ['StudentEnrolled', 'StudentUnenrolled'],
              [{ studentName: cmd.studentName }, { courseTitle: cmd.courseTitle }]
            )
          ),
          // CCC handler: project → validate → generate
          (context) => Effect.gen(function*() {
            // Step 2: Project events to context model
            const model: typeof EnrollmentContext.Type = {
              studentCourseCount: context.events.filter((e) =>
                e.eventType === 'StudentEnrolled' &&
                e.payload.studentName === cmd.studentName
              ).length,
              courseTotalStudents: context.events.filter((e) =>
                e.eventType === 'StudentEnrolled' &&
                e.payload.courseTitle === cmd.courseTitle
              ).length,
              studentRegisteredId: context.events.find((e) =>
                e.eventType === 'StudentRegistered'
              )?.payload.studentRegisteredId,
              coursePublishedId: context.events.find((e) =>
                e.eventType === 'CoursePublished'
              )?.payload.coursePublishedId
            }

            // Step 3: Validate business rules
            if (model.studentCourseCount >= 3) {
              yield* Effect.fail(new EnrollmentError({
                reason: 'Student already in 3 courses'
              }))
            }
            if (model.courseTotalStudents >= 10) {
              yield* Effect.fail(new EnrollmentError({
                reason: 'Course is full'
              }))
            }

            // Step 4: Generate events
            const events = [{
              eventType: 'StudentEnrolled',
              payload: {
                studentName: cmd.studentName,
                courseTitle: cmd.courseTitle,
                enrolledAt: new Date().toISOString(),
                scopes: {
                  studentRegisteredId: model.studentRegisteredId!,
                  coursePublishedId: model.coursePublishedId!
                }
              }
            }]

            // Step 5: Build result
            const result: typeof EnrollStudentResult.Type = {
              success: true,
              studentEnrolledId: events[0].payload.studentEnrolledId
            }

            return { events, result }
          })
        )
    }
  }),
  dependencies: [EventStore.Default]
}) {}
```

### CCC Pipeline

The CCC pattern enforces consistency through a two-phase process:

1. **Query** - Retrieve context events matching the filter
2. **Project** - Build command-specific context model from events
3. **Validate** - Check business rules against context
4. **Generate** - Create new events if validation passes
5. **Re-query & Append** - Atomically verify context unchanged and persist events

The `EventStore.withCCC` method handles the two-phase consistency check with automatic retry on optimistic lock failures.

## Query Slices

Query slices project events into read models for display. They are also Effect Services.

### Basic Query Slice

```typescript
import { Schema, Effect } from "effect"

// Query input schema
const GetStudentTranscriptQuery = Schema.Struct({
  studentName: Schema.String
})

// View model schemas
const CourseGrade = Schema.Struct({
  courseTitle: Schema.String,
  enrolledAt: Schema.String,
  grade: Schema.Union(Schema.String, Schema.Literal("In Progress"))
})

const StudentTranscript = Schema.Struct({
  studentName: Schema.String,
  courses: Schema.Array(CourseGrade),
  gpa: Schema.Number
})

// Query slice service
class GetStudentTranscript extends Effect.Service<GetStudentTranscript>()(
  "GetStudentTranscript",
  {
    effect: Effect.gen(function*() {
      const store = yield* EventStore

      return {
        execute: (query: typeof GetStudentTranscriptQuery.Type) =>
          Effect.gen(function*() {
            const result = yield* store.query(
              makeQuery(
                makeFilter<AllEvents>()(
                  ['StudentRegistered', 'StudentEnrolled', 'GradeAssigned'],
                  [{ studentName: query.studentName }]
                )
              )
            )

            // Project to view model
            const registration = result.events.find((e) =>
              e.eventType === 'StudentRegistered' &&
              e.payload.name === query.studentName
            )

            if (!registration) return null

            const enrollments = result.events.filter((e) =>
              e.eventType === 'StudentEnrolled' &&
              e.payload.studentName === query.studentName
            )

            const courses = enrollments.map((enrollment) => {
              const grade = result.events.find((e) =>
                e.eventType === 'GradeAssigned' &&
                e.payload.scopes?.studentEnrolledId === enrollment.eventId
              )

              return {
                courseTitle: enrollment.payload.courseTitle,
                enrolledAt: enrollment.payload.enrolledAt,
                grade: grade?.payload.grade ?? "In Progress"
              }
            })

            return {
              studentName: query.studentName,
              courses,
              gpa: calculateGPA(courses)
            }
          })
      }
    }),
    dependencies: [EventStore.Default]
  }
) {}
```

### Reactive Projections with Streams

For real-time updates, query slices can maintain cached projections updated from the event stream:

```typescript
import { Ref, Stream } from "effect"

class StudentTranscriptProjection extends Effect.Service<StudentTranscriptProjection>()(
  "StudentTranscriptProjection",
  {
    effect: Effect.gen(function*() {
      const store = yield* EventStore
      const getTranscript = yield* GetStudentTranscript
      const cache = yield* Ref.make<Map<string, typeof StudentTranscript.Type>>(new Map())

      // Subscribe to relevant events and update cache
      yield* store.stream.pipe(
        Stream.filter((event) =>
          event.eventType === 'StudentEnrolled' ||
          event.eventType === 'GradeAssigned'
        ),
        Stream.tap((event) =>
          Effect.gen(function*() {
            const studentName = event.payload.studentName
            const updated = yield* getTranscript.execute({ studentName })
            if (updated) {
              yield* Ref.update(cache, (m) => new Map(m).set(studentName, updated))
            }
          })
        ),
        Stream.runDrain,
        Effect.forkScoped
      )

      return {
        get: (studentName: string) =>
          Ref.get(cache).pipe(
            Effect.map((m) => m.get(studentName) ?? null)
          )
      }
    }),
    dependencies: [EventStore.Default, GetStudentTranscript.Default]
  }
) {}
```

## Storage Implementations

### Memory Implementation

The in-memory implementation uses Effect's `Ref` for thread-safe state:

```typescript
import { Effect, Layer, Ref, Stream, Queue } from "effect"

const makeMemoryEventStore = Effect.gen(function*() {
  const eventsRef = yield* Ref.make<ReadonlyArray<StoredEvent>>([])
  const sequenceRef = yield* Ref.make(0)
  const subscribersQueue = yield* Queue.unbounded<StoredEvent>()

  return EventStore.of({
    query: (query) =>
      Effect.gen(function*() {
        const events = yield* Ref.get(eventsRef)
        const filtered = filterEvents(events, query)
        return {
          events: filtered,
          maxSequenceNumber: filtered.length > 0
            ? filtered[filtered.length - 1].sequenceNumber
            : 0
        }
      }),

    append: (events, options) =>
      Effect.gen(function*() {
        // CCC check if needed
        if (options) {
          const current = yield* this.query(options.contextQuery)
          if (current.maxSequenceNumber !== options.expectedMaxSequence) {
            yield* Effect.fail(new OptimisticLockError())
          }
        }

        // Append events
        const nextSeq = yield* Ref.getAndUpdate(sequenceRef, (n) => n + events.length)
        const storedEvents = events.map((event, i) => ({
          eventId: crypto.randomUUID(),
          sequenceNumber: nextSeq + i + 1,
          timestamp: DateTime.now,
          ...event
        }))

        yield* Ref.update(eventsRef, (current) => [...current, ...storedEvents])

        // Notify subscribers
        yield* Effect.all(
          storedEvents.map((e) => Queue.offer(subscribersQueue, e)),
          { concurrency: "unbounded" }
        )
      }),

    withCCC: (contextQuery, handler) =>
      Effect.gen(function*() {
        const context = yield* this.query(contextQuery)
        const { events, result } = yield* handler(context)
        yield* this.append(events, {
          contextQuery,
          expectedMaxSequence: context.maxSequenceNumber
        })
        return result
      }).pipe(
        Effect.retry({ times: 3 }) // Retry on optimistic lock failures
      ),

    stream: Stream.fromQueue(subscribersQueue)
  })
})

const MemoryEventStoreLayer = Layer.effect(EventStore, makeMemoryEventStore)
```

### PostgreSQL Implementation

Uses `@effect/sql` for database operations:

```typescript
import { Effect, Layer, Stream } from "effect"
import * as Sql from "@effect/sql"
import * as PgClient from "@effect/sql-pg"

const makePostgresEventStore = Effect.gen(function*() {
  const sql = yield* Sql.SqlClient

  // Initialize schema
  yield* sql`
    CREATE TABLE IF NOT EXISTS events (
      event_id UUID PRIMARY KEY,
      sequence_number BIGSERIAL UNIQUE,
      event_type VARCHAR(255) NOT NULL,
      payload JSONB NOT NULL,
      timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),

      INDEX idx_event_type ON event_type,
      INDEX idx_payload_gin ON payload USING GIN
    )
  `

  return EventStore.of({
    query: (query) =>
      Effect.gen(function*() {
        const conditions = buildSqlConditions(query)
        const rows = yield* sql`
          SELECT * FROM events
          WHERE ${conditions}
          ORDER BY sequence_number
        `

        return {
          events: rows.map(rowToStoredEvent),
          maxSequenceNumber: rows.length > 0
            ? rows[rows.length - 1].sequence_number
            : 0
        }
      }),

    append: (events, options) =>
      sql.withTransaction(
        Effect.gen(function*() {
          // CCC check if needed
          if (options) {
            const current = yield* this.query(options.contextQuery)
            if (current.maxSequenceNumber !== options.expectedMaxSequence) {
              yield* Effect.fail(new OptimisticLockError())
            }
          }

          // Insert events sequentially to maintain order
          yield* Effect.all(
            events.map((event) =>
              sql`
                INSERT INTO events (event_id, event_type, payload)
                VALUES (
                  ${crypto.randomUUID()},
                  ${event.eventType},
                  ${JSON.stringify(event.payload)}
                )
              `
            ),
            { concurrency: 1 }
          )
        })
      ),

    withCCC: (contextQuery, handler) =>
      sql.withTransaction(
        Effect.gen(function*() {
          const context = yield* this.query(contextQuery)
          const { events, result } = yield* handler(context)
          yield* this.append(events, {
            contextQuery,
            expectedMaxSequence: context.maxSequenceNumber
          })
          return result
        })
      ).pipe(
        Effect.retry({ times: 3 })
      ),

    stream: Stream.async<StoredEvent>((emit) => {
      // Implement PostgreSQL LISTEN/NOTIFY for real-time stream
      // Actual implementation would use pg LISTEN on events channel
      return Effect.void
    })
  })
})

const PostgresEventStoreLayer = Layer.unwrapEffect(
  Effect.gen(function*() {
    return Layer.effect(EventStore, makePostgresEventStore)
  })
).pipe(Layer.provide(PgClient.layer))
```

## Application Assembly

### Layer Composition

```typescript
import { Effect, Layer } from "effect"

// Application layer combining all services
const AppLayer = Layer.mergeAll(
  EventStore.Memory,  // or EventStore.Postgres
  EnrollStudent.Default,
  GetStudentTranscript.Default,
  StudentTranscriptProjection.Default
)

// Example program
const program = Effect.gen(function*() {
  const enrollStudent = yield* EnrollStudent
  const getTranscript = yield* GetStudentTranscript

  // Enroll a student
  yield* enrollStudent.execute({
    studentName: "Mary",
    courseTitle: "Event Sourcing 101"
  })

  // Query transcript
  const transcript = yield* getTranscript.execute({
    studentName: "Mary"
  })

  return transcript
})

// Run with dependencies
const runnable = program.pipe(Effect.provide(AppLayer))
Effect.runPromise(runnable)
```

### Testing

Testing is straightforward with in-memory backend:

```typescript
import { Effect, it, describe } from "effect"

describe("EnrollStudent", () => {
  it.effect("should enroll student when under capacity", () =>
    Effect.gen(function*() {
      const enrollStudent = yield* EnrollStudent

      const result = yield* enrollStudent.execute({
        studentName: "Mary",
        courseTitle: "Event Sourcing 101"
      })

      expect(result.success).toBe(true)
    }).pipe(
      Effect.provide(Layer.mergeAll(
        EventStore.Memory,
        EnrollStudent.Default
      ))
    )
  )

  it.effect("should reject when course is full", () =>
    Effect.gen(function*() {
      const enrollStudent = yield* EnrollStudent

      // Set up: enroll 10 students first
      yield* Effect.all(
        Array.from({ length: 10 }, (_, i) =>
          enrollStudent.execute({
            studentName: `Student${i}`,
            courseTitle: "Event Sourcing 101"
          })
        )
      )

      // Attempt to enroll 11th student
      const result = yield* enrollStudent.execute({
        studentName: "Mary",
        courseTitle: "Event Sourcing 101"
      }).pipe(Effect.either)

      expect(Either.isLeft(result)).toBe(true)
      if (Either.isLeft(result)) {
        expect(result.left).toBeInstanceOf(EnrollmentError)
        expect(result.left.reason).toBe("Course is full")
      }
    }).pipe(
      Effect.provide(Layer.mergeAll(
        EventStore.Memory,
        EnrollStudent.Default
      ))
    )
  )
})
```

## Effect Patterns Used

### Schemas for Data Validation

All commands, context models, results, and events use Effect Schema:
- `Schema.Struct` for simple data structures
- `Schema.UUID` for identifiers
- `Schema.Literal` for discriminated unions
- Type extraction via `typeof Schema.Type`

### Data.TaggedError for Errors

All domain errors extend `Data.TaggedError` for:
- Automatic `_tag` discrimination
- Yieldable errors in `Effect.gen`
- Pattern matching with `Effect.catchTag`

### Services for Dependency Injection

All slices (command and query) are Effect Services:
- Automatic dependency resolution
- Composable via Layer system
- Testable with layer substitution

### Refs for Concurrent State

Memory backend uses `Ref` for:
- Thread-safe mutable state
- Atomic updates
- Lock-free concurrency

### Streams for Reactivity

Event subscriptions use `Stream`:
- Backpressure-aware
- Composable transformations
- Integration with Effect ecosystem

### Type Inference Over Explicit Types

Rely on TypeScript inference instead of explicit `Effect<A, E, R>`:
- Let schemas drive types
- Avoid redundant type annotations
- Cleaner, more maintainable code

## Key Design Decisions

### 1. Event IDs Assigned at Storage Time

Event IDs are not part of the payload schema. They are assigned by the EventStore during persistence, similar to Effect's EventJournal pattern.

**Rationale:** Keeps event schemas clean and focused on domain data. The ID is a storage concern, not a domain concern.

### 2. Declarative Query Objects

Use EventQuery/EventFilter data structures instead of SQL predicates or functions.

**Rationale:** Uniform API across Memory and Postgres backends. Easier to serialize, cache, and reason about.

### 3. Schema.Struct over Schema.Class

Use simple structs for events and data.

**Rationale:** Events are pure data without behavior. Structs are simpler, more composable, and align with the "events as facts" philosophy.

### 4. Services for Slices

Command and query slices are Effect Services.

**Rationale:** Natural fit with Effect's DI system. Clear dependency graph. Easy composition and testing.

### 5. withCCC Helper

High-level CCC wrapper abstracts the two-phase consistency check.

**Rationale:** Reduces boilerplate in command handlers. Automatic retry logic. Consistent pattern across all commands.

### 6. Stream-Based Subscriptions

Event subscriptions use Stream instead of callback-based API.

**Rationale:** More composable, backpressure-aware, and idiomatic Effect. Easier to build reactive projections.

## Implementation Phases

### Phase 1: Core Event Store
- Event types and schemas
- EventQuery/EventFilter API
- Memory implementation
- Basic tests

### Phase 2: CCC Support
- `withCCC` implementation
- Optimistic locking
- Retry logic
- CCC tests

### Phase 3: PostgreSQL Backend
- `@effect/sql` integration
- Schema initialization
- Query compilation to SQL
- Transaction support

### Phase 4: Slice Helpers
- CommandSlice patterns
- QuerySlice patterns
- Reactive projections
- Example slices

### Phase 5: Documentation & Examples
- API documentation
- Tutorial examples
- Migration guide from eventstore-typescript
- Best practices guide

## Migration from eventstore-typescript

For users of the existing `eventstore-typescript` package:

### API Mapping

| eventstore-typescript | eventstore-effect |
|-----------------------|-------------------|
| `EventStore.query()` | `EventStore.query()` |
| `EventStore.append()` | `EventStore.append()` |
| `EventStore.subscribe()` | `EventStore.stream` |
| Promise-based | Effect-based |
| Class instances | Effect Services |

### Key Differences

1. **Effect instead of Promise** - All operations return Effect
2. **Services instead of classes** - Slices are Effect Services with DI
3. **Schemas for validation** - Use Effect Schema for all data
4. **Streams for subscriptions** - Replace callback-based subscribe
5. **Layer composition** - Dependency management via Layer system

### Gradual Migration Strategy

1. Start with new features using `eventstore-effect`
2. Keep existing code on `eventstore-typescript`
3. Share the same PostgreSQL database (compatible schemas)
4. Gradually migrate slices to Effect Services
5. Eventually remove `eventstore-typescript` dependency

## References

- [Event Sourcing Distilled](../../event-sourcing-distilled.md) - Full architectural vision
- [Effect Documentation](https://effect.website/docs/introduction) - Effect ecosystem
- [@effect/sql](https://effect.website/docs/sql/introduction) - SQL integration
- [Effect Schema](https://effect.website/docs/schema/introduction) - Schema validation
- [EventJournal](https://github.com/Effect-TS/effect/blob/main/packages/experimental/src/EventJournal.ts) - Inspiration for event storage patterns
