> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-23-ccc-implementation-plan-final.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# CCC Event Store Implementation Plan - Final

**Date:** 2025-01-23
**Status:** superseded by [2025-12-10-eventstore-effect-design.md](2025-12-10-eventstore-effect-design.md) — dormant ~11mo, revived as eventstore-effect
**Architecture:** PostgreSQL-only, Pure Effects, DAG-validated Registry & Policies

## Overview

This plan implements `@routelab/eventstore-effect` with:
- **Single unified Event module** (merged EventDefinition + EventLayers + DAG + Expander + Backlink)
- **PostgreSQL-only** (no memory store)
- **Pure Effect APIs** (all operations return `Effect.Effect<A, E, R>`)
- **Registry DAG validation** on initialization using Effect Graph API
- **Policy DAG validation** on policy system initialization
- **Database event subset validation** on store initialization
- **Type-safe JSONLogic filters** compiling to parameterized SQL
- **No upcasting** (single registry only)

## Core Principles

1. **Effect-First**: All operations return Effects, no async/await or side effects in function bodies
2. **PostgreSQL Primary**: Postgres drives API design, production-only
3. **DAG Validation**: Registry and policy system validated as DAGs on initialization
4. **Minimal Abstraction**: No syntax sugar unless it abstracts significant logic
5. **Type Safety**: Literal name preservation, discriminated unions, tuple inference

## Module Structure (8 core modules)

```
src/
├── Event.ts                    # Unified: EventDefinition + Layers + DAG + Expander + Backlink
├── EventFilter.ts              # JSONLogic filters with EventDefinition association
├── FineGrainedContext.ts       # Streaming proof of logical state at sequence
├── EventStore.ts               # Service interface + Context tag
├── PostgresEventStore.ts       # PostgreSQL implementation with registry validation
├── SqlFilterCompiler.ts        # JSONLogic → parameterized SQL compilation
├── CommandSlice.ts             # Command handler pattern with automatic CCC
├── Policy.ts                   # Policy types + makePolicy + makePolicySystem
├── PolicyExpander.ts           # Recursive policy expansion with composite CCC
└── CompositeContext.ts         # Composite CCC validation for recursive expansion
```

## Implementation Phases

### Phase 1: Event Module (Unified)

**File:** `src/Event.ts`

**Contents:**
- `EventDefinition<Name, Payload, Backlinks>` - Literal name preservation
- `EventMetadata` - Title + description
- `makeEventDefinition()` - Factory with literal inference
- `EdgeDefinition<Target, TargetRegistry>` - Backlink relationship descriptor constrained to registry keys
- `Requirement`, `Quantity` - Type literals
- `Link<Reg>.to()`, `Link<Reg>.optionalTo()`, `Link<Reg>.manyTo()`, `Link<Reg>.optionalManyTo()` - Registry-bound backlink DSL
- `DraftEvent<T>`, `DraftEventSchema` - Pre-persistence events
- `PersistedEventId` - Branded UUID
- `PersistedEvent<T>`, `PersistedEventSchema` - With persistence metadata
- `PersistedEventFrom<E>` - Extract typed PersistedEvent with eventType constraint
- `UnionOfPersistedEvents<E>` - Discriminated union from tuple
- `DraftEventFrom<E>` - Extract typed DraftEvent
- `PayloadOf<E>`, `BacklinksFromEventDef<E>`, `NameFromEventDef<E>` - Type utilities
- `Depth10`, `Prev` - Depth limiting types
- `EventRegistry<T>` - Validated registry with definitions + DAG graph + type-safe makeDraft()
- `BacklinkIdsFrom<E>` - Extract type-safe backlink IDs structure from EventDefinition
- `DraftEventFromRegistry<T>` - Discriminated union of all draft events from registry
- `makeRegistry()` - Effect that validates backlinks form DAG, returns EventRegistry with graph + makeDraft
- `RegistryDAGError` - Error when registry contains cycles
- `HydratedEvent<K, Reg, T>` - Event with lazy Effect-based backlink loading
- `HydratedBacklinks<Reg, Backlinks>` - Transforms edges into Effect computations
- `ExpandedEvent<K, Reg, T, Depth>` - Fully realized recursive structure
- `ExpandedBacklinks<M, Reg, Backlinks, D>` - Recursively expanded backlinks
- `ResolveQuantity<Edge, TargetType>` - Resolves edge to correct type shape
- `EventNotFoundError`, `GetEventById`, `EventLoader` - Event loading infrastructure
- `makeEventResolver()` - Creates batched RequestResolver
- `EventDefinitionNotFoundError`, `MissingRequiredBacklinkError` - Expansion errors
- `expand()` - Recursively expands event with backlinks up to depth

**Key Implementation:**

```typescript
// Registry-bound backlink DSL
export const Link = <Reg extends Record<string, EventDefinition<any, any, any>>>() => ({
  to: <Target extends keyof Reg & string>(target: Target): EdgeDefinition<Target, Reg> => ({
    target,
    requirement: "required",
    quantity: "single",
    meaning: `References ${target}`,
  }),

  optionalTo: <Target extends keyof Reg & string>(target: Target): EdgeDefinition<Target, Reg> => ({
    target,
    requirement: "optional",
    quantity: "single",
    meaning: `Optionally references ${target}`,
  }),

  manyTo: <Target extends keyof Reg & string>(target: Target): EdgeDefinition<Target, Reg> => ({
    target,
    requirement: "required",
    quantity: "many",
    meaning: `References multiple ${target}`,
  }),

  optionalManyTo: <Target extends keyof Reg & string>(target: Target): EdgeDefinition<Target, Reg> => ({
    target,
    requirement: "optional",
    quantity: "many",
    meaning: `Optionally references multiple ${target}`,
  }),
})

// EdgeDefinition constrained to registry keys
export interface EdgeDefinition<Target extends string, Reg extends Record<string, EventDefinition<any, any, any>>> {
  readonly target: Target extends keyof Reg ? Target : never
  readonly requirement: "required" | "optional"
  readonly quantity: "single" | "many"
  readonly meaning: string
}

// Extract backlink IDs structure with branded PersistedEventId
type BacklinkIdsFrom<E extends EventDefinition> = {
  readonly [K in keyof E["backlinks"]]: E["backlinks"][K] extends { quantity: "many" }
    ? ReadonlyArray<PersistedEventId>
    : E["backlinks"][K] extends { requirement: "optional" }
      ? PersistedEventId | undefined
      : PersistedEventId
}

// Union of all draft events from registry
export type DraftEventFromRegistry<T extends Record<string, EventDefinition<any, any, any>>> = {
  [K in keyof T]: DraftEventFrom<T[K]>
}[keyof T]

// Union of all event definitions from registry (for use in filters/contexts)
export type EventDefFromRegistry<T extends Record<string, EventDefinition<any, any, any>>> = T[keyof T]

// EventRegistry - validated registry with DAG graph + draft event factory
export interface EventRegistry<T extends Record<string, EventDefinition<any, any, any>>> {
  readonly definitions: T
  readonly graph: Graph.DirectedGraph<string, string>

  // Type-safe draft event creation with branded backlink IDs
  readonly makeDraft: <K extends keyof T & string>(
    eventType: K,
    payload: PayloadOf<T[K]>,
    backlinkIds: BacklinkIdsFrom<T[K]>
  ) => DraftEvent<K>
}

// makeRegistry validates DAG structure and returns registry with graph + helpers
export const makeRegistry = <T extends Record<string, EventDefinition<any, any, any>>>(
  definitions: T
): Effect.Effect<EventRegistry<T>, RegistryDAGError, never> =>
  Effect.gen(function* () {
    // Build graph from backlinks
    const graph = Graph.directed<string, string>((mutable) => {
      const nodeIndices = new Map<string, Graph.NodeIndex>()

      // Add nodes
      for (const [name, def] of Object.entries(definitions)) {
        const idx = Graph.addNode(mutable, name)
        nodeIndices.set(name, idx)
      }

      // Add edges from backlinks
      for (const [name, def] of Object.entries(definitions)) {
        const sourceIdx = nodeIndices.get(name)!
        for (const [_, edge] of Object.entries(def.backlinks)) {
          const targetIdx = nodeIndices.get(edge.target)
          if (targetIdx !== undefined) {
            Graph.addEdge(mutable, sourceIdx, targetIdx, edge.target)
          }
        }
      }
    })

    // Validate DAG (no cycles)
    const hasCycle = yield* detectCycle(graph)
    if (hasCycle) {
      return yield* Effect.fail(new RegistryDAGError({ message: "Registry contains cycles", cycle: hasCycle }))
    }

    // Type-safe draft event factory
    const makeDraft = <K extends keyof T & string>(
      eventType: K,
      payload: PayloadOf<T[K]>,
      backlinkIds: BacklinkIdsFrom<T[K]>
    ): DraftEvent<K> => ({
      eventType,
      payload,
      occurredAt: DateTime.now(),
      backlinkIds: backlinkIds as Record<string, PersistedEventId | PersistedEventId[]>,
    })

    return { definitions, graph, makeDraft }
  })

// Hydrated/Expanded events bound to registry
export type HydratedEvent<K extends keyof Reg, Reg extends Record<string, EventDefinition<any, any, any>>> =
  PersistedEvent<K> & {
    readonly backlinks: HydratedBacklinks<Reg, Reg[K]["backlinks"]>
  }

export type HydratedBacklinks<
  Reg extends Record<string, EventDefinition<any, any, any>>,
  Backlinks extends Record<string, EdgeDefinition<any, Reg>>
> = {
  readonly [K in keyof Backlinks]: Backlinks[K] extends EdgeDefinition<infer Target, Reg>
    ? ResolveQuantity<Backlinks[K], Effect.Effect<PersistedEvent<Target & string>, EventNotFoundError, never>>
    : never
}

export type ExpandedEvent<
  K extends keyof Reg,
  Reg extends Record<string, EventDefinition<any, any, any>>,
  Depth extends number = 1
> = PersistedEvent<K> & {
  readonly backlinks: ExpandedBacklinks<Reg, Reg[K]["backlinks"], Depth>
}

export type ExpandedBacklinks<
  Reg extends Record<string, EventDefinition<any, any, any>>,
  Backlinks extends Record<string, EdgeDefinition<any, Reg>>,
  Depth extends number
> = {
  readonly [K in keyof Backlinks]: Backlinks[K] extends EdgeDefinition<infer Target, Reg>
    ? Depth extends 0
      ? never
      : ResolveQuantity<Backlinks[K], ExpandedEvent<Target & keyof Reg, Reg, Prev[Depth]>>
    : never
}
```

**Run:** `pnpm build`
**Expected:** Unified Event module compiles, registry validates DAG structure

---

### Phase 2: EventFilter Module

**File:** `src/EventFilter.ts`

**Contents:**
- `EventFilter<E, Reg>` - Associates JSONLogic rule with EventDefinition (registry-bound)
- `EventFilterSet<Reg>` - Tuple of filters from same registry
- `makeEventFilter<Reg>()` - Creates registry-bound type-safe filter with payload-aware typing
- `FilterValidationError` - Error for SQL compilation failures (not input validation)
- `EventFromFilter<F>`, `EventsFromFilters<Filters>` - Type utilities

**Example:**
```typescript
// EventFilter bound to specific registry
export interface EventFilter<
  E extends EventDefinition,
  Reg extends EventRegistry<any>
> {
  readonly definition: E extends EventDefFromRegistry<Reg["definitions"]> ? E : never
  readonly rule: TypedRulesLogic<PersistedEventFrom<E>>
}

// EventFilterSet ensures all filters come from same registry
export type EventFilterSet<Reg extends EventRegistry<any>> = ReadonlyArray<
  EventFilter<EventDefFromRegistry<Reg["definitions"]>, Reg>
>

// Factory function - registry parameter ensures type safety
export const makeEventFilter = <
  Reg extends EventRegistry<any>,
  E extends EventDefFromRegistry<Reg["definitions"]>
>(
  registry: Reg,
  definition: E,
  rule: TypedRulesLogic<PersistedEventFrom<E>>
): EventFilter<E, Reg> => ({ definition, rule })

// Type utilities
export type EventFromFilter<F extends EventFilter<any, any>> = F["definition"]
export type EventsFromFilters<Filters extends ReadonlyArray<EventFilter<any, any>>> = {
  [K in keyof Filters]: EventFromFilter<Filters[K]>
}
```

**Run:** `pnpm build`
**Expected:** EventFilter compiles with type-safe payload paths

---

### Phase 3: FineGrainedContext Module

**File:** `src/FineGrainedContext.ts`

**Contents:**
- `FineGrainedContext<Reg>` - Streaming proof of logical state at sequence (registry-bound)
- `CCCOptions<Reg>` - Options for CCC validation (registry-bound)
- Internal context creation (only `captureContext` creates contexts publicly)

**Example:**
```typescript
// FineGrainedContext bound to registry ensures all events come from same registry
export interface FineGrainedContext<Reg extends EventRegistry<any>> {
  readonly eventStream: Stream.Stream<
    PersistedEvent<keyof Reg["definitions"] & string>,
    never,
    never
  >
  readonly atSequence: number
  readonly filters: EventFilterSet<Reg>
}

// CCC options bound to registry
export interface CCCOptions<Reg extends EventRegistry<any>> {
  readonly validatedAgainst: FineGrainedContext<Reg>
}

// Internal only - not exported
const makeFineGrainedContext = <Reg extends EventRegistry<any>>(
  eventStream: Stream.Stream<PersistedEvent, never, never>,
  atSequence: number,
  filters: EventFilterSet<Reg>
): FineGrainedContext<Reg> => ({
  eventStream: eventStream as Stream.Stream<
    PersistedEvent<keyof Reg["definitions"] & string>,
    never,
    never
  >,
  atSequence,
  filters,
})
```

**Run:** `pnpm build`
**Expected:** FineGrainedContext compiles

---

### Phase 4: EventStore Interface

**File:** `src/EventStore.ts`

**Contents:**
- `OptimisticLockError` - Context changed during append
- `EventStoreError` - Generic database errors
- `SubscriptionFilter<E>` - Event type filter with optional JSONLogic payload filter
- `EventStoreService<Registry>` - Interface generic over registry type with:
  - `captureContext()` - Tuple inference preserved via `...filters: [...EventFilterSet<E>]`
  - `append()` - Type-safe: only accepts `DraftEventFromRegistry<Reg["definitions"]>` (events from registry)
    - Events constrained to registry definitions, don't need to match context types
    - Contexts used only for CCC validation
  - `subscribeFromSequence()` - Stream from sequence range with optional filters
- `EventStore` - Context tag for DI

**Example:**
```typescript
// SubscriptionFilter bound to registry event definitions
export interface SubscriptionFilter<
  E extends EventDefinition,
  Reg extends EventRegistry<any>
> {
  readonly eventType: E["name"]
  readonly payloadFilter?: TypedRulesLogic<PayloadOf<E>>
}

// Helper to create type-safe subscription filter
export const makeSubscriptionFilter = <
  Reg extends EventRegistry<any>,
  E extends EventDefFromRegistry<Reg["definitions"]>
>(
  registry: Reg,
  definition: E,
  payloadFilter?: TypedRulesLogic<PayloadOf<E>>
): SubscriptionFilter<E, Reg> => ({
  eventType: definition.name,
  payloadFilter,
})

export interface EventStoreService<Reg extends EventRegistry<any>> {
  readonly registry: Reg

  // captureContext bound to registry - all filters must be from same registry
  readonly captureContext: (
    ...filters: EventFilterSet<Reg>
  ) => Effect.Effect<FineGrainedContext<Reg>, EventStoreError, never>

  // append() type-safe: only accepts events from registry, contexts also registry-bound
  readonly append: (
    events: ReadonlyArray<DraftEventFromRegistry<Reg["definitions"]>>,
    options?: CCCOptions<Reg>
  ) => Effect.Effect<
    ReadonlyArray<PersistedEvent<keyof Reg["definitions"] & string>>,
    OptimisticLockError | EventStoreError,
    never
  >

  // subscribeFromSequence with registry-bound filters
  readonly subscribeFromSequence: (options: {
    readonly fromSequence: number
    readonly toSequence?: number
    readonly filters?: ReadonlyArray<SubscriptionFilter<EventDefFromRegistry<Reg["definitions"]>, Reg>>
  }) => Stream.Stream<PersistedEvent<keyof Reg["definitions"] & string>, EventStoreError, never>
}
```

**Usage Example:**
```typescript
// Define event definitions with registry-bound backlinks
const TaskDefs = {
  TaskCreated: makeEventDefinition(
    "TaskCreated",
    1,
    { title: S.String, description: S.String },
    {}, // no backlinks
    { title: "Task Created", description: "A new task was created" }
  ),
  TaskCompleted: makeEventDefinition(
    "TaskCompleted",
    1,
    { completedAt: S.DateTimeUtc },
    {
      task: Link<typeof TaskDefs>().to("TaskCreated"), // Compile-time checked!
    },
    { title: "Task Completed", description: "A task was completed" }
  ),
  TaskArchived: makeEventDefinition(
    "TaskArchived",
    1,
    { reason: S.String },
    {
      task: Link<typeof TaskDefs>().to("TaskCreated"),
    },
    { title: "Task Archived", description: "A task was archived" }
  ),
}

// Create registry (validates DAG)
const registry = makeRegistry(TaskDefs)
yield* registry.validateDAG

// Create event store (validates DB events ⊆ registry)
const store = yield* makePostgresEventStore(registry)

// Type-safe draft event creation via registry
const taskCreated = registry.makeDraft(
  "TaskCreated",
  { title: "Learn Effect", description: "..." },
  {} // no backlinks
)

// Type-safe append - only accepts events from registry
yield* store.append([taskCreated]) // ✅ OK
yield* store.append([
  { eventType: "UnknownEvent", payload: {}, occurredAt: new Date(), backlinkIds: {} }
]) // ❌ Type error: UnknownEvent not in registry

// Type-safe filters - only events from registry
const filter = makeEventFilter(
  registry,
  registry.definitions.TaskCreated,
  { "==": [{ var: "payload.title" }, "Learn Effect"] }
) // ✅ Filter bound to registry

const context = yield* store.captureContext(filter)

// Contexts don't constrain event types (used only for CCC validation)
yield* store.append(
  [registry.makeDraft("TaskArchived", { reason: "done" }, {
    task: "task-uuid" as PersistedEventId // Branded ID required!
  })],
  { validatedAgainst: context }
) // ✅ OK - event type differs from context, but both in registry
```

**Run:** `pnpm build`
**Expected:** EventStore interface compiles

---

### Phase 5: SqlFilterCompiler Module

**File:** `src/SqlFilterCompiler.ts`

**Contents:**
- `SqlCompilationError` - JSONLogic to SQL compilation error
- `CompiledWhereClause` - SQL with parameterized placeholders + event types
- `compileSingleFilter()` - Compiles single filter to parameterized SQL
- `compileFilters()` - Combines filters with OR semantics
- `buildContextQuery()` - Full SELECT query for context capture
- `buildContextCheckQuery()` - CCC validation query (max sequence)

**Example:**
```typescript
export interface CompiledWhereClause {
  readonly sql: string  // SQL with $1, $2, ... placeholders
  readonly params: ReadonlyArray<unknown>
  readonly eventTypes: ReadonlyArray<string>
}

export const compileSingleFilter = <E extends EventDefinition>(
  filter: EventFilter<E>,
  paramOffset: number = 0
): Effect.Effect<CompiledWhereClause, SqlCompilationError, never> =>
  Effect.gen(function* () {
    const eventTypeParamIndex = paramOffset + 1
    const eventTypeConstraint = `event_type = $${eventTypeParamIndex}`

    const { sql: jsonLogicSql, params: jsonLogicParams } = yield* Effect.try({
      try: () => jsonLogicToPostgresWhere(filter.rule, paramOffset + 1),
      catch: (error) => new SqlCompilationError({
        message: "Failed to compile JSONLogic to SQL",
        filter,
        cause: error,
      }),
    })

    const sql = `(${eventTypeConstraint} AND ${jsonLogicSql})`
    const params = [filter.definition.name, ...jsonLogicParams]
    const eventTypes = [filter.definition.name]

    return { sql, params, eventTypes }
  })
```

**Run:** `pnpm build`
**Expected:** SQL compiler compiles

---

### Phase 6: PostgresEventStore Implementation

**File:** `src/PostgresEventStore.ts`

**Contents:**
- `EventRow` - Database row type
- `rowToPersistedEvent()` - Row converter
- `makePostgresEventStore<Reg>()` - Function that:
  1. Takes `EventRegistry<Reg>` as argument (not layer - enables full generic type safety)
  2. Returns Effect that initializes schema (CREATE TABLE + indexes)
  3. Validates all events in DB are subset of registry
  4. Returns fully typed `EventStoreService<EventRegistry<Reg>>`
- `PostgresEventStoreLayer` - Helper to create layer from registry

**Key Implementation:**

```typescript
export const makePostgresEventStore = <Reg extends Record<string, EventDefinition<any, any, any>>>(
  registry: EventRegistry<Reg>
): Effect.Effect<
  EventStoreService<EventRegistry<Reg>>,
  EventStoreError,
  Sql.SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const sql = yield* Sql.SqlClient.SqlClient

    // Initialize schema
    yield* sql`
      CREATE TABLE IF NOT EXISTS events (
        id UUID PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload JSONB NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL,
        backlink_ids JSONB NOT NULL,
        persisted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        sequence_number BIGSERIAL
      )
    `.pipe(
      Effect.catchAll((error) =>
        Effect.fail(new EventStoreError({ message: "Schema init failed", cause: error }))
      )
    )

    // Create indexes
    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type)`
    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_sequence ON events(sequence_number)`
    yield* sql`CREATE INDEX IF NOT EXISTS idx_events_occurred ON events(occurred_at)`

    // Validate DB events are subset of registry
    const distinctTypes = yield* sql<{ event_type: string }>`
      SELECT DISTINCT event_type FROM events
    `
    const dbEventTypes = new Set(distinctTypes.map(row => row.event_type))
    const registryEventTypes = new Set(Object.keys(registry.definitions))

    for (const dbType of dbEventTypes) {
      if (!registryEventTypes.has(dbType)) {
        return yield* Effect.fail(new EventStoreError({
          message: `Event type "${dbType}" in database not found in registry`,
          cause: { dbType, registryTypes: Array.from(registryEventTypes) }
        }))
      }
    }

    // Implement service methods...
    const captureContext = (
      ...filters: EventFilterSet<EventRegistry<Reg>>
    ): Effect.Effect<FineGrainedContext<EventRegistry<Reg>>, EventStoreError, never> => {
      // Implementation using SqlFilterCompiler...
      // All filters guaranteed to be from same registry
    }

    const append = (
      events: ReadonlyArray<DraftEventFromRegistry<Reg>>,
      options?: CCCOptions<EventRegistry<Reg>>
    ): Effect.Effect<
      ReadonlyArray<PersistedEvent<keyof Reg & string>>,
      OptimisticLockError | EventStoreError,
      never
    > => {
      // Implementation with CCC validation...
      // Events constrained to registry definitions (compile-time type-safe)
      // Contexts (if provided) are for CCC validation only, events don't need to match context types
    }

    const subscribeFromSequence = (options: {
      readonly fromSequence: number
      readonly toSequence?: number
      readonly filters?: ReadonlyArray<
        SubscriptionFilter<EventDefFromRegistry<Reg>, EventRegistry<Reg>>
      >
    }): Stream.Stream<PersistedEvent<keyof Reg & string>, EventStoreError, never> => {
      // Implementation with optional filtering...
      // Filters guaranteed to be from registry
    }

    return {
      registry,
      captureContext,
      append,
      subscribeFromSequence,
    }
  })

// Helper to create layer from registry
export const PostgresEventStoreLayer = <Reg extends Record<string, EventDefinition<any, any, any>>>(
  registry: EventRegistry<Reg>
) => Layer.effect(
  EventStore,
  makePostgresEventStore(registry)
)
```

**Run:** `pnpm build`
**Expected:** PostgreSQL implementation compiles with full type safety from registry argument

---

### Phase 7: CommandSlice Module

**File:** `src/CommandSlice.ts`

**Contents:**
- `CommandHandler<Cmd, E, Err>` - Effect-returning handler function
- `CommandSliceConfig<Cmd, E, Err>` - Configuration
- `makeCommandSlice()` - Creates command with automatic CCC

**Example:**
```typescript
export const makeCommandSlice = <
  Cmd,
  E extends ReadonlyArray<EventDefinition>,
  Err = never
>(
  config: CommandSliceConfig<Cmd, E, Err>
) => (command: Cmd): Effect.Effect<
  ReadonlyArray<PersistedEvent>,
  OptimisticLockError | EventStoreError | Err,
  EventStore
> =>
  Effect.gen(function* () {
    const store = yield* EventStore
    const filters = config.contextFilters(command)
    const context = yield* store.captureContext(...filters)
    const newEvents = yield* config.handler(command, context)
    return yield* store.append(newEvents, { validatedAgainst: context })
  })
```

**Run:** `pnpm build`
**Expected:** CommandSlice compiles

---

### Phase 8: Policy System

**Files:** `src/Policy.ts`, `src/PolicyExpander.ts`, `src/CompositeContext.ts`

**Policy.ts Contents:**
- `PolicyExpansionError`, `PolicyCycleError`, `PolicyValidationError` - Errors
- `Policy<Trigger, Targets, Reg>` - Atomic cascade definition (registry-bound)
- `makePolicy<Reg>()` - Creates registry-bound policy
- `PolicySystem<Reg>` - Validated policy system bound to registry
- `makePolicySystem<Reg>()` - Effect that validates policies form DAG against registry

**Policy Type Definitions:**
```typescript
// Policy bound to registry - trigger and targets must be from registry
export interface Policy<
  Trigger extends EventDefFromRegistry<Reg["definitions"]>,
  Targets extends ReadonlyArray<EventDefFromRegistry<Reg["definitions"]>>,
  Reg extends EventRegistry<any>
> {
  readonly name: string
  readonly trigger: Trigger
  readonly targets: Targets
  readonly expander: (
    triggerEvent: PersistedEventFrom<Trigger>
  ) => Effect.Effect<
    ReadonlyArray<DraftEventFromRegistry<Reg["definitions"]>>,
    PolicyExpansionError,
    never
  >
  readonly recursivePolicies?: ReadonlyArray<Policy<any, any, Reg>>
}

// Factory function for creating registry-bound policies
export const makePolicy = <
  Reg extends EventRegistry<any>,
  Trigger extends EventDefFromRegistry<Reg["definitions"]>,
  Targets extends ReadonlyArray<EventDefFromRegistry<Reg["definitions"]>>
>(
  registry: Reg,
  config: {
    readonly name: string
    readonly trigger: Trigger
    readonly targets: Targets
    readonly expander: (
      triggerEvent: PersistedEventFrom<Trigger>
    ) => Effect.Effect<
      ReadonlyArray<DraftEventFromRegistry<Reg["definitions"]>>,
      PolicyExpansionError,
      never
    >
    readonly recursivePolicies?: ReadonlyArray<Policy<any, any, Reg>>
  }
): Policy<Trigger, Targets, Reg> => config

// PolicySystem - validated system of policies
export interface PolicySystem<Reg extends EventRegistry<any>> {
  readonly policies: ReadonlyArray<Policy<any, any, Reg>>
  readonly graph: Graph.DirectedGraph<string, string>
}

// makePolicySystem validates DAG and registry conformance
export const makePolicySystem = <Reg extends EventRegistry<any>>(
  registry: Reg,
  policies: ReadonlyArray<Policy<any, any, Reg>>
): Effect.Effect<PolicySystem<Reg>, PolicyCycleError | PolicyValidationError, never> =>
  Effect.gen(function* () {
    // Validate DAG structure
    const graph = Graph.directed<string, string>((mutable) => {
      const nodeIndices = new Map<string, Graph.NodeIndex>()

      // Add nodes for all trigger types
      for (const policy of policies) {
        if (!nodeIndices.has(policy.trigger.name)) {
          const idx = Graph.addNode(mutable, policy.trigger.name)
          nodeIndices.set(policy.trigger.name, idx)
        }
      }

      // Add edges for recursive policies
      for (const policy of policies) {
        if (policy.recursivePolicies) {
          const sourceIdx = nodeIndices.get(policy.trigger.name)!
          for (const childPolicy of policy.recursivePolicies) {
            const targetIdx = nodeIndices.get(childPolicy.trigger.name)
            if (targetIdx !== undefined) {
              Graph.addEdge(mutable, sourceIdx, targetIdx, childPolicy.trigger.name)
            }
          }
        }
      }
    })

    const hasCycle = yield* detectCycle(graph)
    if (hasCycle) {
      return yield* Effect.fail(new PolicyCycleError({
        message: "Policy system contains cycles",
        cycle: hasCycle
      }))
    }

    // Validate all policy events exist in registry (compile-time + runtime check)
    const registryEventTypes = new Set(Object.keys(registry.definitions))
    for (const policy of policies) {
      if (!registryEventTypes.has(policy.trigger.name)) {
        return yield* Effect.fail(new PolicyValidationError({
          message: `Policy trigger "${policy.trigger.name}" not in registry`,
          policyName: policy.name
        }))
      }
      for (const target of policy.targets) {
        if (!registryEventTypes.has(target.name)) {
          return yield* Effect.fail(new PolicyValidationError({
            message: `Policy target "${target.name}" not in registry`,
            policyName: policy.name
          }))
        }
      }
    }

    return { policies, graph }
  })
```

**PolicyExpander.ts Contents:**
- `ExpansionResult<Reg>` - Derived events + composite filters (registry-bound)
- `expandPolicy<Reg>()` - Recursive expansion with depth-first traversal (registry-bound)

```typescript
export interface ExpansionResult<Reg extends EventRegistry<any>> {
  readonly derivedEvents: ReadonlyArray<DraftEventFromRegistry<Reg["definitions"]>>
  readonly compositeFilters: ReadonlyArray<EventFilter<EventDefFromRegistry<Reg["definitions"]>, Reg>>
}

export const expandPolicy = <Reg extends EventRegistry<any>>(
  policySystem: PolicySystem<Reg>,
  triggerEvent: PersistedEvent<keyof Reg["definitions"] & string>
): Effect.Effect<ExpansionResult<Reg>, PolicyExpansionError, never> =>
  Effect.gen(function* () {
    // Find policy matching trigger event
    const policy = policySystem.policies.find(p => p.trigger.name === triggerEvent.eventType)
    if (!policy) {
      return { derivedEvents: [], compositeFilters: [] }
    }

    // Expand policy to get derived events
    const derivedEvents = yield* policy.expander(triggerEvent)

    // Recursively expand derived events if they trigger other policies
    const recursiveResults = yield* Effect.forEach(derivedEvents, (derivedEvent) =>
      // Need to persist first to get PersistedEvent for recursive expansion
      // This is handled by the event store's policy expansion integration
      Effect.succeed({ derivedEvents: [], compositeFilters: [] })
    )

    // Combine results
    const allDerivedEvents = [
      ...derivedEvents,
      ...recursiveResults.flatMap(r => r.derivedEvents)
    ]
    const allFilters = recursiveResults.flatMap(r => r.compositeFilters)

    return { derivedEvents: allDerivedEvents, compositeFilters: allFilters }
  })
```

**CompositeContext.ts Contents:**
- `CompositeCCCOptions<Reg>` - CCC validation for multiple contexts (registry-bound)
- `appendWithCompositeValidation<Reg>()` - Validates all contexts from recursive expansion

```typescript
export interface CompositeCCCOptions<Reg extends EventRegistry<any>> {
  readonly validatedAgainst: ReadonlyArray<FineGrainedContext<Reg>>
}

export const appendWithCompositeValidation = <Reg extends EventRegistry<any>>(
  store: EventStoreService<Reg>,
  events: ReadonlyArray<DraftEventFromRegistry<Reg["definitions"]>>,
  options: CompositeCCCOptions<Reg>
): Effect.Effect<
  ReadonlyArray<PersistedEvent<keyof Reg["definitions"] & string>>,
  OptimisticLockError | EventStoreError,
  never
> =>
  Effect.gen(function* () {
    // Validate each context hasn't changed
    for (const context of options.validatedAgainst) {
      // Re-execute context query to get current max sequence
      const currentContext = yield* store.captureContext(...context.filters)
      if (currentContext.atSequence !== context.atSequence) {
        return yield* Effect.fail(new OptimisticLockError({
          message: "Composite context changed during policy expansion",
          expectedSequence: context.atSequence,
          actualSequence: currentContext.atSequence
        }))
      }
    }

    // All contexts valid, append events
    return yield* store.append(events)
  })
```

**Run:** `pnpm build`
**Expected:** Policy system compiles with DAG and registry validation

---

### Phase 9: Integration Tests

**File:** `test/PostgresEventStore.test.ts`

Test scenarios:
1. Registry DAG validation (reject cycles)
2. DB event subset validation on store init
3. Context capture with SQL-compiled filters
4. CCC detection of concurrent modifications
5. Policy DAG validation
6. Policy system validates against registry
7. Recursive policy expansion with composite CCC

**Run:** `pnpm test`
**Expected:** All integration tests pass

---

### Phase 10: Package Export & Documentation

**File:** `src/index.ts`

```typescript
// Core event system
export * from "./Event.js"
export * from "./EventFilter.js"
export * from "./FineGrainedContext.js"
export * from "./EventStore.js"

// PostgreSQL implementation
export * from "./PostgresEventStore.js"
export * from "./SqlFilterCompiler.js"

// Command handling
export * from "./CommandSlice.js"

// Policy system
export * from "./Policy.js"
export * from "./PolicyExpander.js"
export * from "./CompositeContext.js"

// Re-export JSONLogic types
export type { TypedRulesLogic } from "@routelab/json-logic-effect"
```

**File:** `README.md`

Document:
- Architecture overview (PostgreSQL-only, DAG-validated)
- Registry creation with `makeRegistry()`
- Policy system creation with `makePolicySystem()`
- Event store initialization with registry + policy validation
- Command handler pattern
- Policy-based expansion
- Example: Task management with recursive archival

**Run:** `pnpm build`
**Expected:** Package builds successfully

---

## TypeScript Generics Improvements

All generics are now **registry-bound end-to-end** for complete compile-time type safety:

1. **Registry-Bound Backlinks** - `Link<Reg>()` DSL constrains targets to `keyof Reg`:
   - `Link<typeof TaskDefs>().to("TaskCreated")` ✅ compile-time checked
   - `Link<typeof TaskDefs>().to("UnknownEvent")` ❌ compile-time error
   - `EdgeDefinition<Target, Reg>` ensures `Target extends keyof Reg`

2. **Branded Backlink IDs** - `BacklinkIdsFrom<E>` uses `PersistedEventId` (not `string`):
   - Prevents unbranded strings from leaking into backlink references
   - `backlinkIds: { task: "uuid" }` ❌ compile-time error
   - `backlinkIds: { task: "uuid" as PersistedEventId }` ✅ type-safe

3. **Registry-Bound Filters** - `EventFilter<E, Reg>` ensures `E extends EventDefFromRegistry<Reg["definitions"]>`:
   - `makeEventFilter(registry, def, rule)` takes registry parameter
   - Filters can only be created for events in the registry
   - `EventFilterSet<Reg>` ensures all filters from same registry

4. **Registry-Bound Contexts** - `FineGrainedContext<Reg>` and `CCCOptions<Reg>`:
   - `captureContext(...filters: EventFilterSet<Reg>)` enforces registry consistency
   - `append(events, options?: CCCOptions<Reg>)` binds CCC to same registry
   - Prevents mixing contexts/events from different registries

5. **Registry-Bound Subscriptions** - `SubscriptionFilter<E, Reg>` with `makeSubscriptionFilter(registry, def, filter?)`:
   - `subscribeFromSequence({ filters })` only accepts registry-bound filters
   - Payload filters type-checked against event schema

6. **Registry-Bound Policies** - `Policy<Trigger, Targets, Reg>` ensures all events from registry:
   - `makePolicy(registry, { trigger, targets, expander })` takes registry parameter
   - Expander returns `DraftEventFromRegistry<Reg["definitions"]>`
   - `makePolicySystem(registry, policies)` validates triggers/targets exist in registry

7. **Registry-Bound Expansion** - `HydratedEvent<K extends keyof Reg, Reg>` and `ExpandedEvent<K, Reg, Depth>`:
   - Event loaders/resolvers parameterized by registry union
   - Depth types wired to registry definitions
   - Type-safe recursive expansion across registry boundaries

## Key Differences from Original Plans

1. **No Memory Store** - PostgreSQL only (testing uses test database)
2. **No Syntax Sugar** - Removed `Filter.payloadEquals()` etc. (user writes JSONLogic directly)
3. **No Helper Functions** - Removed `collectContext()`, `narrowEventStream()` etc. (user uses Effect Stream API)
4. **DAG Validation Required** - Registry and policy system validated on initialization
5. **Single Registry** - No upcasting, no storage vs domain registries
6. **DB Validation** - Store initialization validates DB events are registry subset
7. **Unified Event Module** - Single file instead of 5 separate modules
8. **Internal Helpers** - `makeFineGrainedContext()` not exported (only `captureContext` creates contexts)
9. **EventRegistry with Graph** - `makeRegistry()` returns `EventRegistry<T>` containing:
   - `definitions: T` - Event definitions
   - `graph: Graph.DirectedGraph<string, string>` - DAG for visualization/tooling
   - `makeDraft<K>(eventType, payload, backlinkIds)` - Type-safe draft event factory with branded IDs
10. **Registry as Argument** - `makePostgresEventStore(registry)` takes registry as argument (not layer) for full generic type safety
11. **Type-Safe append()** - `append()` constrained to `DraftEventFromRegistry<Reg["definitions"]>`:
    - Only accepts events defined in registry (compile-time type safety)
    - Events don't need to match context types (contexts used only for CCC validation)
    - Use `registry.makeDraft()` for fully type-safe event creation
12. **No readByIds** - Removed `readByIds()` method (widely-typed array not useful)
13. **Enhanced subscribeFromSequence** - Takes `{ fromSequence, toSequence?, filters? }` with event type + optional JSONLogic payload filters
14. **End-to-End Registry Binding** - All operations (filters, contexts, policies, expansion) bound to registry for complete type safety

## Success Criteria

- ✅ PostgreSQL implementation complete
- ✅ All APIs return `Effect.Effect<A, E, R>`
- ✅ Registry validates backlinks form DAG
- ✅ Policy system validates DAG and registry conformance
- ✅ Store initialization validates DB events subset
- ✅ JSONLogic compiles to parameterized SQL
- ✅ CCC prevents phantom reads
- ✅ Command slice pattern demonstrated
- ✅ Recursive policy expansion with composite CCC
- ✅ No memory store, no upcasting, minimal abstraction

## Dependencies

```json
{
  "dependencies": {
    "effect": "^3.19.8",
    "@effect/sql": "^0.20.0",
    "@effect/sql-pg": "^0.20.0",
    "@routelab/json-logic-effect": "workspace:*"
  }
}
```

---

**Document Status:** Implementation Ready
**Last Updated:** 2025-01-23
**Total Modules:** 8 core modules (reduced from 16)
**Ready for Implementation:** ✅ Yes
