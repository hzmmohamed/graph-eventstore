> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-12-24-concrete-implementation-code-elements.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

**Status:** done — catalog landed as EventRegistry/CmdRegistry API (renamed)

## Core Type System

### Event.ts (merged: EventDefinition + EventLayers + DAG + Expander + Backlink)
`EventDefinition<Name, Payload, Backlinks>` - Static blueprint for event types with literal name preservation
`EdgeDefinition<Target>` - Describes backlink relationships (target, requirement, quantity, meaning)
`EventMetadata` - Documentation metadata (title, description)
`makeEventDefinition()` - Factory function with literal type inference for creating event definitions
IGNORE (unnecessary sugar) `versionedEventName()` - Helper to create versioned event names (e.g., "Order_V2")
`makeRegistry()` - Effect that creates type-safe registry with DAG validation using Effect Graph API
`PayloadOf<E>` - Extracts payload type from EventDefinition schema
`BacklinksFromEventDef<E>` - Extracts backlinks type from EventDefinition
`NameFromEventDef<E>` - Extracts event name from EventDefinition
`Requirement` - Type literal: "required" | "optional"
`Quantity` - Type literal: "single" | "many"
`Link.to()` - Creates single required backlink
`Link.optionalTo()` - Creates single optional backlink
`Link.manyTo()` - Creates array of required backlinks
`Link.optionalManyTo()` - Creates array of optional backlinks
IGNORE (unnecessary type guard for simple object) `isEdgeDefinition()` - Type guard for EdgeDefinition
`DraftEvent<T>` - In-memory event ready for persistence
`DraftEventSchema` - Effect Schema for DraftEvent validation
`PersistedEventId` - Branded UUID for persisted events
`PersistedEvent<T>` - Event with persistence metadata (id, persistedAt, sequenceNumber)
`PersistedEventSchema` - Effect Schema for PersistedEvent
`PersistedEventFrom<E>` - Extracts typed PersistedEvent from EventDefinition with eventType constraint
`UnionOfPersistedEvents<E>` - Creates discriminated union from tuple of EventDefinitions
`DraftEventFrom<E>` - Extracts typed DraftEvent from EventDefinition
IGNORE (PersistedEvent should not be demoted to draft) `EventTypeFromDraft<E>` - Extracts event type from DraftEvent
IGNORE (PersistedEvent should not be demoted to draft) `EventTypeFromPersisted<E>` - Extracts event type from PersistedEvent
IGNORE (PersistedEvent should not be demoted to draft) `Persist<D>` - Adds persistence metadata to DraftEvent
IGNORE (PersistedEvent should not be demoted to draft) `Draft<P>` - Removes persistence metadata from PersistedEvent
`Depth10` - Type literal 0-10 for depth limiting
`Prev` - Type mapping for decrementing depth
`Registry<T>` - Maps event names to EventDefinitions
`EventName<E>` - Extracts name from EventDefinition
`HydratedEvent<K, Reg, T>` - Event with lazy Effect-based backlink loading
`HydratedBacklinks<Reg, Backlinks>` - Transforms edges into Effect computations
`ExpandedEvent<K, Reg, T, Depth>` - Fully realized recursive event structure
`ExpandedBacklinks<M, Reg, Backlinks, D>` - Recursively expanded backlinks
`ResolveQuantity<Edge, TargetType>` - Resolves edge to correct type shape
`EventNotFoundError` - Event not found by ID
`GetEventById` - Request to fetch event by ID
`EventLoader` - Type signature for event loader function
`makeEventResolver()` - Creates batched RequestResolver for event loading
`EventDefinitionNotFoundError` - Event definition not in registry
`MissingRequiredBacklinkError` - Required backlink missing from event
`expand()` - Recursively expands event with backlinks up to depth
IGNORE (No upcasting) `expandWithUpcast()` - Expansion with automatic upcasting
IGNORE (No upcasting) `makeProjector()` - Projector factory with implicit upcasting

### EventFilter.ts
`EventFilter<E>` - Associates JSONLogic rule with EventDefinition
`EventFilterSet<E>` - Tuple of filters preserving type information
`makeEventFilter()` - Creates type-safe event filter with payload-aware typing
IGNORE (Unnecessary syntax sugar) `Filter.payloadEquals()` - Type-safe payload field equality predicate
IGNORE (Unnecessary syntax sugar) `Filter.backlinkEquals()` - Type-safe backlink equality predicate
IGNORE (Unnecessary syntax sugar) `Filter.eventTypeEquals()` - Event type equality predicate
IGNORE (Unnecessary syntax sugar) `Filter.payloadGreaterThan()` - Type-safe numeric comparison predicate
IGNORE (Unnecessary syntax sugar) `Filter.payloadLessThan()` - Type-safe numeric comparison predicate
IGNORE (Unnecessary syntax sugar) `Filter.and()` - Combines predicates with AND logic
IGNORE (Unnecessary syntax sugar) `Filter.or()` - Combines predicates with OR logic
IGNORE (Unnecessary syntax sugar) `Filter.not()` - Negates predicate
IGNORE (Redundant validation - SQL compilation will fail with proper error) `validateFilter()` - Effect-based filter structure validation
`FilterValidationError` - Error for invalid filter structure

### FineGrainedContext.ts
`FineGrainedContext<E>` - Streaming proof of logical state at a sequence
`CCCOptions<E>` - Options for CCC validation with context
IGNORE (Only captureContext creates contexts) `makeFineGrainedContext()` - Creates context from stream and filters
IGNORE (User can use Stream API directly) `collectContext()` - Collects context stream into array (Effect-based)
IGNORE (User can use Stream API directly) `countContext()` - Counts events in context (Effect-based)
IGNORE (User can use Stream API directly) `mapContext()` - Maps over context stream
IGNORE (User can use Stream API directly) `filterContext()` - Filters context stream with predicate
IGNORE (User can use Stream API directly) `narrowEventStream()` - Narrows stream to specific event types with structural validation
`EventFromFilter<F>` - Extracts event type from single EventFilter
`EventsFromFilters<Filters>` - Maps tuple of filters to tuple of event types

## Event Store

### EventStore.ts
`OptimisticLockError` - Context changed during append (tagged error)
`EventStoreError` - Generic database error (tagged error)
`EventStoreService` - Interface for event store operations
`EventStore` - Context tag for dependency injection
`captureContext()` - Captures fine-grained context with tuple inference preservation
IGNORE (Redundant signature) `captureContextTuple()` - Alternative signature with direct tuple parameter
`append()` - Appends events with optional CCC validation
IGNORE (Unnecessary constraint variant) `appendConstrained()` - Appends with strict type linkage to context
`readByIds()` - Reads events by persistence IDs
`subscribeFromSequence()` - Stream of events from sequence number

### PostgresEventStore.ts
`EventRow` - Database row type from events table
`rowToPersistedEvent()` - Converts database row to PersistedEvent
`makePostgresEventStore` - Effect that creates PostgreSQL EventStore implementation (takes Registry layer, validates DB events subset)
`PostgresEventStoreLayer` - Layer providing PostgreSQL EventStore

IGNORE (No memory event store) ### MemoryEventStore.ts
IGNORE (No memory event store) `matchesFilter()` - Evaluates single filter against event (Effect-based)
IGNORE (No memory event store) `filterEvents()` - Filters events using JSONLogic (Effect-based)
IGNORE (No memory event store) `makeMemoryEventStore` - Effect that creates in-memory EventStore for testing
IGNORE (No memory event store) `MemoryEventStoreLayer` - Layer providing memory EventStore

### SqlFilterCompiler.ts
`SqlCompilationError` - JSONLogic to SQL compilation error
`CompiledWhereClause` - SQL with parameterized placeholders and event types
`compileSingleFilter()` - Compiles EventFilter to parameterized SQL WHERE clause
`compileFilters()` - Compiles multiple filters with OR semantics
`buildContextQuery()` - Builds full SELECT query for context capture
`buildContextCheckQuery()` - Builds query for CCC validation (max sequence check)

IGNORE (No memory/testing utilities) ### FilterEngine.ts (Memory implementation)
IGNORE (No memory/testing utilities) `matchesFilter()` - Checks if event matches filter using evaluateJsonLogic
IGNORE (No memory/testing utilities) `filterEvents()` - Filters events with OR semantics across filters
IGNORE (Unnecessary sugar) `countMatchingEvents()` - Counts events matching filters

## Command Handling

### CommandSlice.ts
`CommandHandler<Cmd, E, Err>` - Effect-returning command handler function
`CommandSliceConfig<Cmd, E, Err>` - Configuration for command slice
`makeCommandSlice()` - Creates command with automatic CCC capture and validation
IGNORE (User can use Stream API directly) `expandEvents()` - Derives multiple events from context stream (Effect-based)
IGNORE (User can use Stream API directly) `expandEventsPure()` - Convenience wrapper for pure expander functions

## Policy System

### Policy.ts
`PolicyExpansionError` - Error during policy expansion
`PolicyCycleError` - Cycle detected in policy DAG
`Policy<Trigger, Targets>` - Atomic cascade from trigger event to derived events
IGNORE (Use single Policy type) `PolicySimple<Trigger, Targets>` - Simplified policy with documented any trade-off
`makePolicy()` - Creates policy with typed expansion logic (validated against registry DAG)
`makePolicySystem()` - Effect that creates validated policy DAG system from policies array
IGNORE (Internal to makePolicy validation) `validatePolicyDAG()` - Validates policies form DAG with no cycles (internal, not public)
`PersistedEventFrom<E>` - (Local) Extracts PersistedEvent from EventDefinition
IGNORE (Unnecessary type inference) `DerivedEventDefs<Expander>` - Extracts event definitions from expander return type
IGNORE (Unnecessary type inference) `EventDefinitionFromDraft<D>` - Reverse-engineers EventDefinition from DraftEvent

### PolicyExpander.ts
`ExpansionResult` - Derived events plus composite filters for CCC
`expandPolicy()` - Recursively expands policy with depth-first traversal
IGNORE (User can use Stream API directly) `expandPolicyStream()` - Stream-based expansion for large results

### CompositeContext.ts
`CompositeCCCOptions` - CCC validation for multiple accumulated contexts
`appendWithCompositeValidation()` - Validates all contexts from recursive expansion

IGNORE (No upcasting) ### Upcaster.ts
IGNORE (No upcasting) `Upcaster<SReg, DReg>` - Maps storage events to domain events
IGNORE (No upcasting) `makeIdentityUpcaster()` - No-op upcaster for same registry

IGNORE (No memory event store) ## Testing Utilities

IGNORE (Replaced by JSONLogic) ### PredicateEngine.ts (v1 plan - replaced by JSONLogic)
IGNORE (Replaced by JSONLogic) `EventPredicate` - JSONLogic-style predicate structure
IGNORE (Replaced by JSONLogic) `PredicateOperator` - Operator type literal
IGNORE (Replaced by JSONLogic) `evaluatePredicate()` - Evaluates single predicate against event
IGNORE (Replaced by JSONLogic) `getNestedValue()` - Extracts nested values using lodash-style paths

IGNORE (Optional optimization, not core) ### ContextBatcher.ts (Optional batching)
IGNORE (Optional optimization, not core) `ContextCaptureRequest<E>` - Request for batching context captures
IGNORE (Optional optimization, not core) `makeContextResolver()` - Creates resolver that batches context captures
IGNORE (Optional optimization, not core) `captureContextBatched()` - Captures context using Effect Requests

## Summary Statistics

Core Modules: 8 (reduced from 16)
- Event.ts (merged from 5 modules)
- EventFilter.ts
- FineGrainedContext.ts
- EventStore.ts
- PostgresEventStore.ts
- SqlFilterCompiler.ts
- CommandSlice.ts
- Policy.ts
- PolicyExpander.ts
- CompositeContext.ts

The implementation prioritizes:
- PostgreSQL-only (no memory store)
- Pure Effect APIs
- Type-safe generics
- DAG validation on registry initialization
- Policy DAG validation on policy system initialization
- DB event subset validation on store initialization
- Minimal abstraction layers
- No upcasting
