> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-12-10-eventstore-effect-progress.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# @routelab/eventstore-effect Implementation Progress

**Date Started:** 2025-12-10
**Status:** done — phases landed; package later renamed graph-eventstore
**Location:** `packages/eventstore-effect/`

## Overview

Implementation of the Effect-based event sourcing package as specified in [2025-12-10-eventstore-effect-design.md](./2025-12-10-eventstore-effect-design.md), following the architectural principles from [event-sourcing-distilled.md](../../event-sourcing-distilled.md).

## Progress Summary

### ✅ Phase 0: Package Setup (Complete)

**Files Created:**
- `packages/eventstore-effect/package.json` - Package manifest with Effect dependencies
- `packages/eventstore-effect/tsconfig.json` - TypeScript configuration
- `packages/eventstore-effect/tsup.config.ts` - Build configuration
- `packages/eventstore-effect/vitest.config.ts` - Test configuration

**Key Decisions:**
- Using Effect Schema (`Schema.Struct`) over `Schema.Class` for pure data structures
- TypeScript target: ES2022 with strict mode enabled
- Dependencies: `effect@^3.19.8`, `@effect/sql@^0.20.12`, `@effect/sql-pg@^0.21.12`

### ✅ Phase 1: Core Event Store (Complete)

**Files Created:**
- [src/Event.ts](../../packages/eventstore-effect/src/Event.ts) - Event schemas and query types
- [src/EventStore.ts](../../packages/eventstore-effect/src/EventStore.ts) - Service interface and errors
- [src/Memory.ts](../../packages/eventstore-effect/src/Memory.ts) - In-memory implementation
- [src/index.ts](../../packages/eventstore-effect/src/index.ts) - Public API exports

**Implementation Details:**

#### Event Types (Effect Schema)
```typescript
// Pure data structures using Schema.Struct
export const Event = Schema.Struct({
  eventType: Schema.String,
  payload: Schema.Unknown,
})

export const StoredEvent = Schema.Struct({
  eventId: Schema.UUID,
  eventType: Schema.String,
  payload: Schema.Unknown,
  sequenceNumber: Schema.Number,
  timestamp: Schema.DateTimeUtc,
})

export const EventFilter = Schema.Struct({
  eventTypes: Schema.Array(Schema.String),
  payloadPredicates: Schema.optional(
    Schema.Array(Schema.Record({ key: Schema.String, value: Schema.Unknown }))
  ),
})

export const EventQuery = Schema.Struct({
  filters: Schema.Array(EventFilter),
})
```

#### Error Types (Data.TaggedError)
```typescript
export class EventStoreError extends Data.TaggedError("EventStoreError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class OptimisticLockError extends Data.TaggedError("OptimisticLockError")<{
  readonly message: string
  readonly expectedMaxSequence: number
  readonly actualMaxSequence: number
}> {}
```

#### EventStore Service Interface
```typescript
export interface EventStoreService {
  readonly query: (query: EventQuery) => Effect.Effect<QueryResult, EventStoreError>

  readonly append: (
    events: ReadonlyArray<Event>,
    options?: AppendOptions
  ) => Effect.Effect<void, OptimisticLockError | EventStoreError>

  readonly withCCC: <A, E, R>(
    contextQuery: EventQuery,
    handler: (context: QueryResult) => Effect.Effect<
      { readonly events: ReadonlyArray<Event>; readonly result: A },
      E,
      R
    >
  ) => Effect.Effect<A, OptimisticLockError | E | EventStoreError, R>

  readonly stream: Stream.Stream<StoredEvent, EventStoreError>
}
```

#### Memory Implementation Highlights
- Uses `Ref` for thread-safe in-memory event storage
- Implements filter matching with OR semantics within arrays, AND between filters
- Event IDs assigned via `crypto.randomUUID()` at append time
- Timestamps assigned via `DateTime.unsafeNow()`
- PubSub queue for event streaming

### ✅ Phase 2: CCC Support (Complete - Integrated with Phase 1)

**Implementation in Memory.ts:**

#### Optimistic Locking
```typescript
append: (events, options) =>
  Effect.gen(function* () {
    // CCC check if needed
    if (options) {
      const current = yield* service.query(options.contextQuery)
      if (current.maxSequenceNumber !== options.expectedMaxSequence) {
        return yield* Effect.fail(
          new OptimisticLockError({
            message: "Context changed since query",
            expectedMaxSequence: options.expectedMaxSequence,
            actualMaxSequence: current.maxSequenceNumber,
          })
        )
      }
    }
    // ... append logic
  })
```

#### withCCC Helper
```typescript
withCCC: (contextQuery, handler) =>
  Effect.gen(function* () {
    const context = yield* service.query(contextQuery)
    const { events, result } = yield* handler(context)

    yield* service.append(events, {
      contextQuery,
      expectedMaxSequence: context.maxSequenceNumber,
    })

    return result
  }).pipe(
    Effect.retry({ times: 3 }) // Automatic retry on optimistic lock failures
  )
```

### 🧪 Testing (Complete for Phase 1-2)

**File:** [test/Memory.test.ts](../../packages/eventstore-effect/test/Memory.test.ts)

**Test Results:** ✅ 8/8 tests passing

**Test Coverage:**
1. ✅ Append events and assign sequence numbers
2. ✅ Filter events by type
3. ✅ Filter events by payload predicates
4. ✅ Handle multiple filters with OR semantics
5. ✅ Execute withCCC successfully when context unchanged
6. ✅ Fail with OptimisticLockError when context changes
7. ✅ Retry on optimistic lock failure
8. ✅ Emit appended events to subscribers via stream

**Key Testing Patterns:**
- Using `Effect.provide(TestLayer)` for dependency injection
- `Stream.take(n)` with `Fiber.join` for testing event streams
- `Effect.either` for testing error cases

### ⏸️ Phase 3: PostgreSQL Backend (Deferred)

**File Created:** [src/Postgres.ts](../../packages/eventstore-effect/src/Postgres.ts)

**Implementation Approach:**
Following Effect's `SqlEventJournal` pattern from `@effect/sql`:
- `sql.onDialectOrElse()` for multi-database support (PostgreSQL, MySQL, MSSQL, SQLite)
- `Schema.transform()` for SQL ↔ Domain type conversions
- `SqlSchema.void()` for insert operations
- `sql.withTransaction()` for transactional consistency
- `PubSub` for event streaming instead of polling

**Current Status:**
- Schema transformations implemented
- Multi-dialect table creation complete
- Query and append logic implemented
- **TypeScript compilation errors** blocking completion:
  1. Schema.transform missing `strict` property
  2. DateTime conversion issues
  3. Type narrowing in error handling
  4. SQL insert payload type compatibility

**Decision:** Deferred to focus on completing Phase 4 with working Memory implementation

**Remaining Work:**
- Fix TypeScript compilation errors
- Add Postgres integration tests
- Verify CCC works correctly with transactions
- Test multi-dialect support

### ✅ Phase 4: Slice Helpers (Complete)

**Files Created:**
- [src/CommandSlice.ts](../../packages/eventstore-effect/src/CommandSlice.ts) - Command handler utilities
- [src/QuerySlice.ts](../../packages/eventstore-effect/src/QuerySlice.ts) - Query projection utilities
- [src/ReactiveProjection.ts](../../packages/eventstore-effect/src/ReactiveProjection.ts) - Stream-based projections
- [test/SliceHelpers.test.ts](../../packages/eventstore-effect/test/SliceHelpers.test.ts) - Comprehensive tests

**Implementation Details:**

#### CommandSlice Utilities
```typescript
// Create command handlers with CCC support
export const makeCommandSlice = <C, R = void, E = never>(
  config: CommandSliceConfig<C, R, E>
) => {
  return (command: C): Effect.Effect<R, OptimisticLockError | EventStoreError | E, EventStore> =>
    Effect.gen(function* () {
      const store = yield* EventStore
      const contextQuery = config.contextQuery(command)
      return yield* store.withCCC(contextQuery, (context) =>
        config.handler(command, context)
      )
    })
}

// Helper to return events and result
export const decision = <R = void>(
  events: ReadonlyArray<Event>,
  result?: R
): { readonly events: ReadonlyArray<Event>; readonly result: R }

// Helper for idempotent commands
export const noOp = <R = void>(result?: R)

// Schema-based errors
export class CommandValidationError extends Schema.TaggedError<CommandValidationError>()
export class BusinessRuleError extends Schema.TaggedError<BusinessRuleError>()
```

#### QuerySlice Utilities
```typescript
// Project events into view models
export const makeQuerySlice = <S>(config: QuerySliceConfig<S>) => {
  return (): Effect.Effect<S, EventStoreError, EventStore> =>
    Effect.gen(function* () {
      const store = yield* EventStore
      const result = yield* store.query(config.query)
      return result.events.reduce((state, event) => {
        const handler = config.handlers[event.eventType]
        if (handler) {
          return handler(state, event)
        }
        return state
      }, config.initialState)
    })
}

// Utility functions
export const project = <S>(result: QueryResult, initialState: S, handlers: EventHandlers<S>): S
export const fold = <S>(events: ReadonlyArray<StoredEvent>, initialState: S, handlers: EventHandlers<S>): S
export const makeReducer = <S>(initialState: S, handlers: EventHandlers<S>): ((state: S, event: StoredEvent) => S)
export const queryAndProject = <S>(query: EventQuery, initialState: S, handlers: EventHandlers<S>): Effect.Effect<S, EventStoreError, EventStore>
```

#### ReactiveProjection Utilities
```typescript
// Create reactive projections that update in real-time
export const makeReactiveProjection = <S>(config: ReactiveProjectionConfig<S>) => {
  return (): Effect.Effect<
    {
      readonly get: Effect.Effect<S, never, never>
      readonly stream: Stream.Stream<S, EventStoreError, never>
    },
    EventStoreError,
    EventStore
  >
}

// With filtering
export const makeFilteredReactiveProjection = <S>(
  config: ReactiveProjectionConfig<S> & { readonly filter: (event: StoredEvent) => boolean }
)

// Simple reactive value
export const makeReactiveValue = <T>(
  initialValue: T,
  updateFn: (current: T, event: StoredEvent) => T
)

// Run projection as background fiber
export const runReactiveProjection = <S>(projection: Effect.Effect<...>)
```

**Key Implementation Details:**
- Command slices automatically use `withCCC` pattern for optimistic locking
- Query slices use reducer pattern to fold events into views
- Reactive projections use `Ref` for mutable state and `Stream.filterMap` to only emit when handlers match
- All utilities fully type-safe with Effect types

**Test Results:** ✅ 6/6 tests passing

**Test Coverage:**
1. ✅ Command handler with CCC successfully
2. ✅ Business rule enforcement (course capacity)
3. ✅ Event projection into view models
4. ✅ Fold helper for reducing events
5. ✅ QueryAndProject helper
6. ✅ Reactive projection with real-time updates

### 📋 Phase 5: Documentation & Examples (Not Started)

**Planned Files:**
- `README.md` - Package overview and quick start
- `docs/api.md` - Full API documentation
- `examples/enrollment-system.ts` - Complete example from design doc
- `docs/migration-guide.md` - From eventstore-typescript

## Key Design Decisions Made

### 1. Schema.Struct over Schema.Class
**Decision:** Use `Schema.Struct` for all pure data structures (Event, StoredEvent, etc.)
**Rationale:** Events are pure data without behavior. Structs are simpler and align with "events as facts" philosophy
**Impact:** Cleaner code, better type inference, more composable

### 2. Effect.gen with yield* Pattern
**Decision:** Use Effect.gen with yield* throughout (not async/await style)
**Rationale:** Idiomatic Effect pattern, better type inference, supports Effect operations
**Impact:** Learning curve but better Effect integration

### 3. Explicit Return in Optimistic Lock Failures
**Decision:** Use `return yield* Effect.fail(...)` for early exits
**Rationale:** Signals definitive exit point for type narrowing and tooling
**Impact:** Better IDE support, clearer control flow

### 4. Event ID Assignment at Storage Time
**Decision:** IDs assigned by EventStore during append, not in payload schema
**Rationale:** Follows Effect's EventJournal pattern, keeps schemas clean
**Impact:** Event schemas focused on domain data, storage concerns separated

### 5. Retry Logic in withCCC
**Decision:** Automatic retry (3 attempts) on optimistic lock failures
**Rationale:** Common pattern for handling concurrent modifications
**Impact:** Better developer experience, handles race conditions automatically

## Technical Challenges Encountered

### 1. TypeScript Iterator Issues with Effect
**Problem:** `yield* Effect.fork(...)` compilation errors about iterators
**Solution:** Chain operations with pipe instead: `stream.pipe(Stream.take(2), Stream.runCollect, Effect.fork)`

### 2. Stream Testing Timing
**Problem:** Race conditions in stream subscriber tests
**Solution:** Use `Stream.take(n)` to collect exact number of events, `Fiber.join` to wait for completion

### 3. Unused Import Warnings
**Problem:** TypeScript strict mode flagging unused type imports
**Solution:** Remove unused imports, rely on type inference where possible

### 4. Schema.transform Configuration (Ongoing - Phase 3)
**Problem:** TypeScript errors about missing `strict` property in transform config
**Solution:** Need to research proper Effect Schema transform configuration

### 5. Stream.filterMap with Option Types
**Problem:** Reactive projection tests timing out due to incorrect Option usage
**Solution:** Use `Option.some(event)` and `Option.none()` instead of `Effect.succeed` / `Effect.succeedNone` in Stream.filterMap

## Next Steps

### Immediate (Phase 3 - Deferred)
1. Fix Schema.transform configuration for Postgres
2. Resolve DateTime conversion in encode/decode
3. Fix error type narrowing in catchAll blocks
4. Add sql.json() helper for payload insertion
5. Write Postgres integration tests

### Short Term (Phase 5)
1. Write comprehensive README with quick start
2. Create API documentation
3. Build complete enrollment system example
4. Create migration guide from eventstore-typescript

### Long Term (Production Readiness)
1. Add architecture decision records
2. Performance benchmarking (Memory vs Postgres)
3. Production deployment guide
4. Monitoring and observability patterns
5. Multi-region considerations

## Files Structure

```
packages/eventstore-effect/
├── src/
│   ├── Event.ts                ✅ Event types & schemas
│   ├── EventStore.ts           ✅ Service interface & errors
│   ├── Memory.ts               ✅ In-memory implementation
│   ├── CommandSlice.ts         ✅ Command handler utilities
│   ├── QuerySlice.ts           ✅ Query projection utilities
│   ├── ReactiveProjection.ts   ✅ Stream-based projections
│   ├── Postgres.ts             ⏸️ PostgreSQL implementation (deferred - compilation errors)
│   └── index.ts                ✅ Public API (Postgres export commented out)
├── test/
│   ├── Memory.test.ts          ✅ 8/8 tests passing
│   └── SliceHelpers.test.ts    ✅ 6/6 tests passing
├── dist/                        ✅ Built successfully (ESM + CJS + types)
├── package.json                 ✅ Dependencies configured
├── tsconfig.json                ✅ TypeScript config
├── tsup.config.ts               ✅ Build config
└── vitest.config.ts             ✅ Test config
```

**Total Test Coverage:** 14/14 tests passing

## Build & Test Commands

```bash
# Build
pnpm build

# Test
pnpm test

# Watch mode
pnpm test:watch

# Development
pnpm dev
```

## Dependencies

```json
{
  "dependencies": {
    "effect": "^3.19.8"
  },
  "devDependencies": {
    "@effect/sql": "^0.20.12",
    "@effect/sql-pg": "^0.21.12",
    "@effect/vitest": "^0.27.0"
  }
}
```

## References

- [Design Document](./2025-12-10-eventstore-effect-design.md) - Full architectural specification
- [Event Sourcing Distilled](../../event-sourcing-distilled.md) - Theoretical foundation
- [Effect SQL EventJournal](https://github.com/Effect-TS/effect/blob/main/packages/sql/src/SqlEventJournal.ts) - Pattern reference
- [Effect Documentation](https://effect.website/) - Effect ecosystem docs

## Summary

### Completed Features
✅ **Core EventStore** - Full Effect-based implementation with Memory backend
✅ **CCC Pattern** - Command Context Consistency with optimistic locking
✅ **Event Streaming** - Real-time event streams using Effect Queue
✅ **CommandSlice** - Type-safe command handlers with automatic CCC
✅ **QuerySlice** - Event projection utilities (fold, reduce, project)
✅ **ReactiveProjection** - Stream-based real-time views with Ref caching
✅ **Comprehensive Tests** - 14/14 tests passing
✅ **Package Build** - Successfully builds ESM + CJS + TypeScript declarations

### Deferred
⏸️ **PostgreSQL Backend** - Implementation complete but TypeScript compilation errors need resolution

### Ready for Use
The package is **fully functional** with the Memory implementation and all slice helper utilities. It can be used for:
- Local development and testing
- Single-instance applications
- Learning and prototyping event sourcing patterns
- Building event-sourced features with Effect-TS

PostgreSQL support will enable:
- Production deployments with persistence
- Multi-instance horizontal scaling
- Event replay and time-travel debugging

## Contributors

- Initial implementation: Claude (AI Assistant)
- Design: Based on event-sourcing-distilled.md architecture
- Status: Phases 1, 2, 4 complete; Phase 3 deferred; Phase 5 pending

---

**Last Updated:** 2025-12-10
**Next Review:** After documentation (Phase 5) or PostgreSQL fixes (Phase 3)
