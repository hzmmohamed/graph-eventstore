> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-04-07-protocols-lifecycle-stories-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Protocols: Lifecycle Stories for the EventRegistry

**Date**: 2026-04-07
**Status:** proposed — no ProtocolBuilder/defineProtocol in graph-eventstore
**Package**: `packages/graph-eventstore`
**Affected**: `EventRegistry`, `CmdRegistry`, `CommandBuilder`, schema visualization

---

## Table of Contents

1. [Motivation](#motivation)
2. [Design Decisions](#design-decisions)
3. [Protocol Builder API](#protocol-builder-api)
4. [Type-Level Tracking](#type-level-tracking)
5. [Protocol Metadata](#protocol-metadata)
6. [Integration with EventRegistry](#integration-with-eventregistry)
7. [Integration with CmdRegistry](#integration-with-cmdregistry)
8. [Relationship to DraftEventChain](#relationship-to-drafteventchain)
9. [Protocol Visualization](#protocol-visualization)
10. [Worked Examples from the Existing Domain](#worked-examples-from-the-existing-domain)
11. [Constraints and Non-Goals](#constraints-and-non-goals)
12. [Implementation Plan](#implementation-plan)
13. [Open Questions](#open-questions)
14. [Appendix: Comparison with Alternative Approaches](#appendix-comparison-with-alternative-approaches)

---

## Motivation

### The Problem

The RouteLab event registry (`packages/events/src/events.ts`) contains approximately 120 events organized by domain groups (`Identity`, `Network`, `TrafficCounts`, etc.). Many of these events participate in well-defined lifecycles, but the lifecycle semantics are invisible in the registry definition.

Consider the traffic count field execution flow, currently defined as seven separate `.add()` calls:

```
TripToSegmentStarted -> ArrivedAtSegment -> StandbyReady -> StintBegun
                                                              -> StintPaused
                                                              -> StintResumed
                                                              -> StintAborted
```

Today, the temporal ordering between these events is encoded entirely by backlink naming conventions. `TrafficCountArrivedAtSegment_v1` has a backlink `{ trip: "TrafficCountTripToSegmentStarted_v1" }`, and `TrafficCountStandbyReady_v1` has a backlink `{ arrival: "TrafficCountArrivedAtSegment_v1" }`. This chain of backlinks implicitly defines a state machine, but nothing in the code says "these events form a lifecycle." The lifecycle knowledge exists only in:

1. Developer comments in `events.ts` (e.g., "Travel -> Arrival -> Standby -> Stint")
2. The naming convention of the backlink keys (`trip`, `arrival`, `standby`)
3. Mental models held by the team

This creates several concrete problems:

**Discoverability**: A new developer reading `events.ts` sees 120 flat `.add()` calls. Identifying which events form a lifecycle requires tracing backlinks manually. The frequency survey lifecycle (`FrequencySurveyStarted -> ObservationStarted -> VehicleArrived -> VehicleDeparted -> Completed/Aborted`) is only discoverable through comments and backlink chain tracing.

**Visualization**: The schema graph (accessed via the `schemaGraph` property on `EventRegistry`) represents all events as nodes and all backlinks as edges. Lifecycle transitions are visually indistinguishable from structural parent-child links. A backlink from `StandbyReady` to `ArrivedAtSegment` (lifecycle transition) looks identical to a backlink from `ObservationRecorded` to `StintBegun` (scoped-event-to-lifecycle link).

**Command boilerplate**: Every lifecycle transition command follows a nearly identical pattern: accept the predecessor event ID, emit the next event with a `previousState` backlink. The `CmdRegistry` currently treats each transition as a fully independent command definition, even though they share structural patterns.

**Temporal ordering enforcement**: The system lacks a declarative way to say "event B must follow event A." Today, this is achieved by having B's backlink point to A, which works but does not distinguish "B is a lifecycle successor of A" from "B is structurally scoped under A."

### Why Now

Three concurrent development threads converge on the need for Protocols:

1. **Backlink Layers (Topic A)**: The planned backlink layers feature introduces the concept of separating structural backlinks (default layer) from other relationship types. Lifecycle transitions are a natural candidate for their own layer, but without Protocols, there is no metadata to determine which backlinks are lifecycle transitions.

2. **Schema Graph Visualization (Topic C)**: The planned schema graph explorer needs a way to group and highlight lifecycle units. Protocols provide the grouping metadata.

3. **Temporal backlinks brainstorming**: The team has been exploring "temporal backlinks" -- backlinks that enforce a preceding event must exist with certain constraints. This is exactly what a Protocol transition encodes.

### Goals

1. Provide a single place in the EventRegistry that describes a complete entity lifecycle
2. Distinguish lifecycle transitions from structural parent-child relationships at the schema level
3. Enable the CmdRegistry to simplify transition command definitions by reading lifecycle metadata
4. Support visualization tools in rendering lifecycle state machines as coherent units
5. Maintain full backward compatibility -- Protocols are purely additive

---

## Design Decisions

### Decision 1: Protocol as a Schema-Level Construct

A Protocol is a schema-level construct that lives within the `EventRegistry`. It defines:

- A set of events (their tags, payloads, structural backlinks)
- Transitions between those events (temporal ordering)
- External dependencies (backlinks to events defined outside the protocol)

A Protocol does NOT define commands. The `CmdRegistry` interprets protocol metadata from the `EventRegistry` to simplify command definitions.

**Rationale**: The event registry is the single source of truth for domain structure. Lifecycle semantics are a structural concern -- they describe what transitions are *possible*, not how to execute them. Keeping protocols in the registry ensures that all consumers (visualization, documentation, CmdRegistry) share a consistent view.

### Decision 2: Inline Definition via `defineProtocol()`

Protocols are defined inline on the `EventRegistry` builder chain via `.defineProtocol(name, builder)`:

```typescript
registry
  .add("ProjectCreated_v1", { ... })
  .defineProtocol("Task", (p) => p
    .event("TaskCreated_v1", { ... })
    .transition("TaskStarted_v1", { ... })
  )
  .add("AuditLogCreated_v1", { ... })  // can continue adding after protocol
```

Key properties:

- The protocol has access to previously registered events in the registry (for external backlinks)
- External backlinks (to events outside the protocol) are type-checked against the registry
- The protocol's events are merged into the flat registry -- they are NOT siloed into a separate namespace
- After `defineProtocol()`, the chain returns to normal `EventRegistry` building -- you can call `.add()` again
- Protocols are NOT reusable across registries -- they are a local grouping mechanism

**Rationale**: Inline definition mirrors how `.add()` works today. Events defined inside a protocol are first-class registry events -- they show up in `registry.events`, they can be referenced by backlinks from events outside the protocol, and they participate in the schema graph. The protocol is purely an organizational overlay.

### Decision 3: Implicit Layer Creation

Each Protocol implicitly creates a backlink layer with the protocol's name. This connects to the backlink layers design (Topic A):

- `defineProtocol("Task", ...)` implicitly calls the equivalent of `defineLayer("Task", { description: "Task lifecycle transitions" })`
- Transition edges (`from`) become backlinks on that layer with the key `previousState`
- This keeps lifecycle transitions separate from structural backlinks in ghost node traversal and visualization

In the flat graph, `TaskStarted_v1` would have:

```
Default layer backlinks: { /* whatever structural links it defines */ }
Layer "Task": { previousState: "TaskCreated_v1" }
```

**Rationale**: Without layers, lifecycle backlinks and structural backlinks are entangled. The ghost node traversal (used by `makeGhost` in `GraphNode.ts`) walks default-layer backlinks to build the causal tree. Lifecycle transitions should not participate in this traversal -- they represent temporal succession, not causal containment. A separate layer provides clean separation.

### Decision 4: `.event()` vs `.transition()` Methods

Inside a Protocol builder, there are two methods:

**`.event(tag, options)`** defines the entry point (initial event) of the lifecycle, or any event that does not have a lifecycle predecessor within this protocol. It is analogous to a regular `.add()` but scoped to the protocol for grouping purposes.

```typescript
.event("TaskCreated_v1", {
  group: "Planning",
  payload: S.Struct({ title: S.NonEmptyTrimmedString }),
  backlinks: { project: "ProjectCreated_v1" },
})
```

The options are identical to `.add()` on the EventRegistry: `group`, `payload`, `backlinks`, `description`.

**`.transition(tag, options)`** defines a lifecycle state change. It has a `from` field pointing to the preceding event type within the same protocol.

```typescript
.transition("TaskStarted_v1", {
  payload: S.Struct({ startTime: S.DateTimeUtc }),
  from: "TaskCreated_v1",
  backlinks: { /* optional additional structural backlinks */ },
})
```

Key differences between `.event()` and `.transition()`:

| Aspect | `.event()` | `.transition()` |
|--------|-----------|----------------|
| Lifecycle predecessor | None (entry point) | Required (`from` field) |
| Requires `group` | Yes (inherited from protocol or explicit) | Optional (inherits from protocol default) |
| Creates `previousState` backlink | No | Yes (on protocol layer) |
| Structural backlinks | Defined in `backlinks` | Defined in `backlinks` (additive to `previousState`) |

**Rationale**: The two-method approach makes lifecycles explicit. Entry points are visually distinct from transitions. The `from` constraint is type-checked at the protocol level, preventing references to events not yet defined within the protocol.

### Decision 5: Branching Transitions

A lifecycle may have branches -- multiple possible next states from a single state:

```typescript
.defineProtocol("Task", (p) => p
  .event("TaskCreated_v1", { ... })
  .transition("TaskStarted_v1", {
    from: "TaskCreated_v1",
    payload: S.Struct({ startTime: S.DateTimeUtc }),
  })
  .transition("TaskCompleted_v1", {
    from: "TaskStarted_v1",
    payload: S.Struct({ completionTime: S.DateTimeUtc }),
  })
  .transition("TaskPaused_v1", {
    from: "TaskStarted_v1",  // same "from" -- branch
    payload: S.Struct({ reason: S.NonEmptyString }),
  })
  .transition("TaskResumed_v1", {
    from: "TaskPaused_v1",
    payload: S.Struct({ resumeTime: S.DateTimeUtc }),
  })
)
```

This defines a state machine:

```
Created --> Started --> Completed
                   --> Paused --> Resumed
```

The protocol does NOT enforce exclusivity (i.e., it does not guarantee that only one branch is taken). Branch exclusivity is a business rule that belongs in the `CmdRegistry` as an invariant. The protocol describes the *possible* transition graph; invariants constrain the *allowed* transitions based on current state.

**Rationale**: Protocols describe structure, not business rules. Exclusivity is a runtime concern that depends on the current event history (e.g., "can't complete a task that is paused"). This is exactly the kind of thing invariants handle. Mixing structural definition with runtime constraints would conflate two levels of abstraction.

### Decision 6: `from` as a Union (Multi-Predecessor Transitions)

A transition may have multiple possible predecessors. This handles "convergence" or "join" patterns:

```typescript
.transition("TaskResumed_v1", {
  from: ["TaskPaused_v1", "TaskStarted_v1"],  // can resume from either state
  payload: S.Struct({ resumeTime: S.DateTimeUtc }),
})
```

When `from` is an array, the `previousState` backlink on the protocol layer becomes a polymorphic backlink -- exactly like union backlinks in the current registry (e.g., `agency: ["AgencyAdded_v1", "IndependentDriversDesignated_v1"]`).

**Rationale**: Real-world lifecycles are not always strict linear chains. The existing registry already supports polymorphic backlinks, so extending this to `from` is natural. The `previousState` backlink simply becomes `previousState: ["TaskPaused_v1", "TaskStarted_v1"]` on the protocol layer.

### Decision 7: Group Inheritance

Events defined within a protocol can optionally inherit the group from the protocol definition itself:

```typescript
.defineProtocol("FieldExecution", { group: "TrafficCounts" }, (p) => p
  .event("TripToSegmentStarted_v1", {
    // group: "TrafficCounts" -- inherited from protocol, does not need to be specified
    payload: S.Struct({}),
    backlinks: { frAssignment: "TrafficCountFieldResearcherAssigned_v1" },
  })
  .transition("ArrivedAtSegment_v1", {
    from: "TripToSegmentStarted_v1",
    payload: S.Struct({}),
    backlinks: {
      segment: ["TrafficCountSegmentCreated_v1", "TrafficCountSegmentFromOSMCreated_v1"],
    },
  })
)
```

Individual events can override the inherited group. Transitions inherit the group by default because they are typically in the same domain area as the protocol.

**Rationale**: All events in the current registry that participate in a lifecycle belong to the same group. Group inheritance reduces repetition. The override escape hatch handles edge cases where a lifecycle spans domain boundaries.

### Decision 8: Backward Compatibility

Protocols are purely additive. They do not change the behavior of:

- The flat event registry (`registry.events`)
- The schema graph (`registry.schemaGraph`)
- Ghost node traversal (`makeGhost`)
- Existing `.add()` calls

Events defined via `.event()` or `.transition()` inside a protocol are indistinguishable from `.add()` events in the flat registry. The only new data is the protocol metadata (stored separately) and the implicit layer creation.

Existing events can be retroactively organized into protocols without changing their definitions or behavior. The protocol simply adds metadata on top.

**Rationale**: The codebase has approximately 120 existing events. A non-backward-compatible change would require a rewrite of `events.ts`. Protocols must be adoptable incrementally -- teams can define protocols for new lifecycles and retroactively organize existing ones at their own pace.

---

## Protocol Builder API

### `ProtocolBuilder<EReg, ProtocolDefined, ProtocolTransitions>`

The protocol builder is a type-safe builder pattern that tracks defined events and transitions at the type level.

#### Type Parameters

```typescript
class ProtocolBuilder<
  EReg extends EventRegistry,
  ProtocolDefined extends Record<string, string> = {},
  ProtocolTransitions extends ReadonlyArray<{ from: string; to: string }> = [],
>
```

- `EReg`: The event registry at the point where `defineProtocol` was called (captures all previously registered events)
- `ProtocolDefined`: Maps event names to their tags for events defined within this protocol (analogous to `Defined` in `DraftEventChain`)
- `ProtocolTransitions`: Accumulates transition edges for metadata extraction

#### `.event(tag, options)`

Defines an entry point event within the protocol.

```typescript
event<
  Tag extends Schema.Schema.Type<typeof EventTagSchema>,
  Payload extends Schema.Struct<any>,
  Links extends Record<string, (keyof EReg["events"] & string) | readonly (keyof EReg["events"] & string)[]>,
  GroupName extends keyof EReg["groups"] & string,
>(
  tag: Tag,
  options: {
    group?: GroupName
    description?: string
    payload: Payload
    backlinks: Links
  }
): ProtocolBuilder<
  EReg & { events: { [K in Tag]: { ... } } },
  ProtocolDefined & { [K in Tag]: Tag },
  ProtocolTransitions
>
```

**Backlink type constraint**: The `Links` type constrains backlink targets to events already registered in `EReg` (the parent registry at protocol definition time) OR events already defined within this protocol (via `ProtocolDefined`). This means an `.event()` call can reference:

1. Events registered before `defineProtocol()` was called (e.g., `ProjectCreated_v1`)
2. Events defined by previous `.event()` or `.transition()` calls within the same protocol

But it cannot reference events that will be added after the protocol (since those don't exist in the type yet).

#### `.transition(tag, options)`

Defines a lifecycle transition event within the protocol.

```typescript
transition<
  Tag extends Schema.Schema.Type<typeof EventTagSchema>,
  Payload extends Schema.Struct<any>,
  From extends keyof ProtocolDefined & string | ReadonlyArray<keyof ProtocolDefined & string>,
  Links extends Record<string, ...>,
>(
  tag: Tag,
  options: {
    payload: Payload
    from: From
    description?: string
    group?: GroupName
    backlinks?: Links  // additional structural backlinks
  }
): ProtocolBuilder<
  EReg & { events: { [K in Tag]: { ... } } },
  ProtocolDefined & { [K in Tag]: Tag },
  [...ProtocolTransitions, ...TransitionEdges<From, Tag>]
>
```

**`from` type constraint**: The `from` field is constrained to `keyof ProtocolDefined & string` -- only events already defined within the same protocol (via `.event()` or previous `.transition()` calls). This ensures the transition references a valid predecessor.

**`from` as union**: When `from` is an array, it creates multiple transition edges. For example, `from: ["TaskPaused_v1", "TaskStarted_v1"]` creates two edges: `(TaskPaused_v1 -> Tag)` and `(TaskStarted_v1 -> Tag)`.

**Implicit backlink**: The `from` field does NOT appear in the `backlinks` option. Instead, the builder automatically creates a `previousState` backlink on the protocol's implicit layer. The `backlinks` option is for additional structural backlinks (e.g., references to a segment or user).

**Payload merging**: The transition event's effective registry entry has:
- Payload: as specified
- Default-layer backlinks: whatever is in `backlinks` (or empty)
- Protocol-layer backlinks: `{ previousState: From }`

#### Return to Registry

The `defineProtocol` method on `EventRegistry` accepts a name, optional options, and a builder function. It returns a new `EventRegistry` with:

1. All protocol events merged into the flat registry
2. Protocol metadata stored in a new `protocols` property
3. The implicit layer registered

```typescript
defineProtocol<Name extends string>(
  name: Name,
  options: { group?: keyof Groups & string; description?: string },
  builder: (p: ProtocolBuilder<Self, {}, []>) => ProtocolBuilder<any, any, any>
): EventRegistry<Groups, RegisteredEvents & ProtocolEvents, Protocols & { [K in Name]: ProtocolMetadata }>
```

The overload without options is also supported:

```typescript
defineProtocol<Name extends string>(
  name: Name,
  builder: (p: ProtocolBuilder<Self, {}, []>) => ProtocolBuilder<any, any, any>
): EventRegistry<...>
```

---

## Type-Level Tracking

The Protocol builder tracks two type-level concerns, analogous to `DraftEventChain`:

### Defined Events

`ProtocolDefined` is a record mapping tag strings to themselves. This is used to constrain the `from` field on `.transition()`:

```typescript
// After:
//   .event("TaskCreated_v1", ...)
//   .transition("TaskStarted_v1", { from: "TaskCreated_v1", ... })
//
// ProtocolDefined = {
//   "TaskCreated_v1": "TaskCreated_v1",
//   "TaskStarted_v1": "TaskStarted_v1",
// }
```

A `.transition()` call with `from: "TaskCompleted_v1"` would fail to type-check because `TaskCompleted_v1` is not yet in `ProtocolDefined`.

### External Dependencies

External dependencies are NOT tracked as a separate type parameter (unlike `Required` in `DraftEventChain`). Instead, external backlinks are immediately validated against `EReg` (the registry state at the time `defineProtocol` is called). If a backlink references an event that doesn't exist in the registry, the type system rejects it at the `.event()` or `.transition()` call site.

This is a deliberate simplification compared to `DraftEventChain`, which defers required-slot resolution. Protocols are defined at schema build time (module initialization), not at runtime. There is no composition step where slots would be filled later.

### Transition Graph

`ProtocolTransitions` is a tuple of `{ from: string; to: string }` objects accumulated at the type level. This is used by the metadata extraction to produce the protocol's transition graph without runtime reflection.

---

## Protocol Metadata

After a protocol is defined, the registry stores metadata that can be introspected by consumers.

### `ProtocolMetadata` Interface

```typescript
interface ProtocolMetadata {
  /** The protocol name (e.g., "Task", "FieldExecution") */
  readonly name: string

  /** Human-readable description */
  readonly description?: string

  /** Default group for events in this protocol */
  readonly defaultGroup?: string

  /** All event tags defined in this protocol (entry events + transitions) */
  readonly events: ReadonlyArray<string>

  /** Event tags defined via .event() -- the entry points */
  readonly entryEvents: ReadonlyArray<string>

  /** Event tags defined via .transition() -- the state changes */
  readonly transitionEvents: ReadonlyArray<string>

  /** Directed transition edges */
  readonly transitions: ReadonlyArray<{
    readonly from: string   // or ReadonlyArray<string> for union predecessors
    readonly to: string
  }>

  /** The name of the implicit backlink layer */
  readonly layerName: string
}
```

### Access Pattern

```typescript
// After finalization
const registry = new EventRegistry()
  .defineGroups({ ... })
  .add(...)
  .defineProtocol("Task", (p) => p.event(...).transition(...))
  .add(...)

// Introspect protocols
registry.protocols
// => { Task: { name: "Task", events: [...], transitions: [...], ... } }

registry.protocols.Task.transitions
// => [{ from: "TaskCreated_v1", to: "TaskStarted_v1" }, ...]

registry.protocols.Task.entryEvents
// => ["TaskCreated_v1"]
```

### Metadata Consumers

The protocol metadata is consumed by:

1. **CmdRegistry** (`packages/graph-eventstore/src/CmdRegistry.ts`): Reads transition edges to simplify command registration (see [Integration with CmdRegistry](#integration-with-cmdregistry))
2. **Schema graph visualization**: Uses protocol grouping for visual clustering and transition highlighting
3. **Event catalog generator** (`apps/event-catalog`): Generates lifecycle diagrams from protocol metadata
4. **Graphviz/Mermaid exporters** (`packages/events/src/` export scripts): Can produce lifecycle-specific diagrams

---

## Integration with EventRegistry

### Internal Mechanics

When `defineProtocol()` is called, the builder callback receives a `ProtocolBuilder` and returns it after chaining `.event()` and `.transition()` calls. The `EventRegistry.defineProtocol()` method then:

1. **Extracts events**: Iterates over the protocol builder's accumulated events
2. **Registers each event**: Calls the internal equivalent of `.add()` for each event, with:
   - For `.event()` calls: registered exactly as if `.add()` were called directly
   - For `.transition()` calls: registered with the `from` field converted to a `previousState` backlink on the protocol's layer
3. **Updates the schema graph**: Adds nodes and edges as `.add()` does today, plus additional edges on the protocol layer for transitions
4. **Stores protocol metadata**: Adds a `ProtocolMetadata` entry to the registry's `protocols` record

### Schema Graph Impact

The `EventRegistry` currently maintains a `schemaGraph: Graph.Graph<string, string>` where nodes are event tags and edges are backlink relationships. Protocols add new edges to this graph:

- Structural backlinks from `.event()` and `.transition()` `backlinks` options are added to the default layer (same as today)
- The `previousState` backlink from `.transition()` `from` fields are added to the protocol's named layer

The `Graph` type from Effect may need to support edge labels or multi-graph semantics to distinguish layers. If this is not feasible in the current `Graph` implementation, the protocol-layer edges can be stored in a parallel data structure:

```typescript
readonly protocolEdges: Map<string, ReadonlyArray<{ from: string; to: string; layer: string }>>
```

### Upcast Handling

The `EventRegistry.add()` method supports an `upcast` option for schema evolution (when a new version of an event is added). Protocol events support the same mechanism:

```typescript
.defineProtocol("Task", (p) => p
  .event("TaskCreated_v2", {
    payload: S.Struct({ title: S.NonEmptyTrimmedString, priority: S.Number }),
    backlinks: { project: "ProjectCreated_v1" },
    upcast: (old: { title: string }) => ({ ...old, priority: 0 }),
  })
)
```

This works identically to `.add()` because protocol events are ultimately registered via the same internal path.

---

## Integration with CmdRegistry

### Philosophy

The `CmdRegistry` does NOT auto-generate commands from protocols. Instead, it provides a convenience method that reads protocol metadata to reduce boilerplate for common transition command patterns.

**Why not auto-generate?** Commands often need:
- Custom invariants (e.g., "can't complete a paused task")
- Additional input fields beyond the predecessor event ID
- Custom user data schemas
- Effectful handlers (e.g., queries for additional context)

Auto-generating would either produce incomplete commands or require an override mechanism as complex as manual definition. The convenience method approach lets developers start with sensible defaults and customize as needed.

### `fromProtocolTransition()` Method

```typescript
class CommandRegistry<EReg extends EventRegistry> {
  fromProtocolTransition<
    ProtocolName extends keyof EReg["protocols"] & string,
    TransitionTag extends EReg["protocols"][ProtocolName]["transitionEvents"][number],
  >(
    protocolName: ProtocolName,
    transitionTag: TransitionTag,
    options?: {
      commandName?: string
      version?: string
      summary?: string
    }
  ): CommandBuilder<EReg, /* pre-configured */>
}
```

This method returns a `CommandBuilder` that is pre-configured with:

1. **Input schema**: Includes an `eventId` field for the predecessor event(s) (derived from the transition's `from` metadata)
2. **Emitted events**: Set to `[transitionTag]`
3. **Command name**: Derived from the transition tag (e.g., `"TaskStarted_v1"` becomes `"StartTask"`) unless overridden

The developer then chains additional configuration:

```typescript
cmdRegistry
  .fromProtocolTransition("Task", "TaskStarted_v1")
  .withInput(S.Struct({
    startTime: S.DateTimeUtc,
    // ... additional fields beyond what the protocol derives
  }))
  .require("notPaused", TaskNotPausedInvariant, ...)
  .withUserData(S.Struct({ id: eventId("UserAccountCreated_v1") }))
  .handler(({ payload, userData }, chain) =>
    chain.addWithRef("started", {
      tag: "TaskStarted_v1",
      payload: { startTime: payload.startTime },
      backlinks: { startedBy: userData.id },
    })
  )
  .build()
```

### What `fromProtocolTransition` Pre-Configures

Given a protocol "Task" with transition `TaskStarted_v1` from `TaskCreated_v1`:

| Aspect | Pre-Configured Value | Override? |
|--------|---------------------|-----------|
| Command name | `"StartTask"` (derived) | Yes, via `options.commandName` |
| Version | `"1.0.0"` | Yes, via `options.version` |
| Summary | `"Transition to TaskStarted_v1 in Task protocol"` | Yes, via `options.summary` |
| Input includes | `{ taskId: eventId("TaskCreated_v1") }` | Extended by `.withInput()` |
| Emits | `["TaskStarted_v1"]` | No (derived from protocol) |
| Handler backlinks | `{ previousState: payload.taskId }` on protocol layer | Extended by handler |

The pre-configured input field name is derived from the predecessor event tag: `TaskCreated_v1` becomes `taskId` (by stripping the suffix and lower-camel-casing). When `from` is a union, the input field accepts any of the union types:

```typescript
// from: ["TaskPaused_v1", "TaskStarted_v1"]
// Pre-configured input includes:
{ predecessorId: eventId(["TaskPaused_v1", "TaskStarted_v1"]) }
```

### Input Schema Merging

The pre-configured input from the protocol (e.g., `{ taskId: eventId("TaskCreated_v1") }`) is merged with the user-provided input schema from `.withInput()`. The merge strategy is:

- User-provided fields are added alongside the protocol-derived field
- If the user explicitly provides a field with the same name as the protocol-derived field, the user's version takes precedence (escape hatch)
- The protocol-derived field uses `eventId()` which validates existence in the event store

This merging happens at the type level and at runtime, similar to how `withUserData` works today.

### Optional: `fromProtocolEntry()` for Entry Commands

A parallel convenience method for entry events:

```typescript
cmdRegistry
  .fromProtocolEntry("Task", "TaskCreated_v1")
  // Pre-configured: emits ["TaskCreated_v1"], command name "CreateTask"
  // Developer provides: input, invariants, handler
```

This is simpler than `fromProtocolTransition` because entry events have no predecessor to derive input from. The main benefit is the pre-configured command name and emits list.

---

## Relationship to DraftEventChain

Protocols and `DraftEventChain` serve different purposes at different levels of abstraction:

| Aspect | Protocol | DraftEventChain |
|--------|----------|----------------|
| Level | Schema (compile-time) | Runtime (command execution) |
| Describes | What transitions are *possible* | What events are being *appended right now* |
| Scope | Entire lifecycle definition | Single command's event batch |
| Tracking | Defined events, transitions | Defined nodes, required inputs, appended tags |
| Composition | Not composable (registry-local) | Composable via `.compose()`, `.provide()` |
| Output | Metadata on the registry | Events ready for `store.append()` |

They compose naturally: a command derived from a protocol transition internally uses `DraftEventChain` to build the events being appended:

```typescript
// In the command handler (runtime):
cmdRegistry
  .fromProtocolTransition("Task", "TaskStarted_v1")
  .handler(({ payload, userData }, chain) =>
    // DraftEventChain building the actual event
    chain.addWithRef("started", {
      tag: "TaskStarted_v1",
      payload: { startTime: payload.startTime },
      backlinks: { startedBy: userData.id },
      // previousState backlink is auto-wired by the protocol-aware handler
    })
  )
  .build()
```

The protocol provides the metadata; the chain provides the execution mechanism.

---

## Protocol Visualization

### Schema Graph Explorer Integration

In the planned schema graph visualization (Topic C), protocols provide a first-class grouping unit:

1. **Protocol clusters**: Events belonging to a protocol are visually grouped (e.g., a dashed bounding box labeled "Task Lifecycle")
2. **Transition edges**: Directed arrows between protocol events, visually distinct from structural backlinks (e.g., thick colored arrows vs. thin gray lines)
3. **Entry point markers**: Events defined via `.event()` have a distinct visual marker (e.g., a double border or a special icon) indicating they are lifecycle entry points
4. **Branch visualization**: When multiple transitions share the same `from`, the visualization renders a fork

### Layer-Based Filtering

Because protocols create an implicit backlink layer, the visualization can:

- **Show/hide lifecycle edges independently**: Toggle the "Task" layer to show or hide the lifecycle transition arrows without affecting structural edges
- **Highlight a specific lifecycle**: Click a protocol name to highlight its events and transitions while dimming everything else
- **Compare lifecycles**: Show multiple protocol layers simultaneously to see how lifecycles interact (e.g., an assignment lifecycle interacting with a field execution lifecycle)

### Mermaid/Graphviz Export

The existing export utilities (`pnpm run export:graphviz`, `pnpm run export:mermaid`) can be extended to produce lifecycle-specific diagrams:

```mermaid
stateDiagram-v2
    [*] --> TaskCreated_v1
    TaskCreated_v1 --> TaskStarted_v1
    TaskStarted_v1 --> TaskCompleted_v1
    TaskStarted_v1 --> TaskPaused_v1
    TaskPaused_v1 --> TaskResumed_v1
```

This is derived directly from `registry.protocols.Task.transitions`.

---

## Worked Examples from the Existing Domain

These examples show how existing event definitions in `packages/events/src/events.ts` would be reorganized using protocols. No behavioral change occurs -- these are purely structural reorganizations.

### Example 1: Traffic Count Field Execution Lifecycle

**Current definition** (flat `.add()` calls, lines 1858-1939 of `events.ts`):

```typescript
// Currently: 7 separate .add() calls with lifecycle encoded in comments
.add("TrafficCountTripToSegmentStarted_v1", {
  group: "TrafficCounts", payload: S.Struct({}),
  backlinks: { frAssignment: "TrafficCountFieldResearcherAssigned_v1" },
})
.add("TrafficCountArrivedAtSegment_v1", {
  group: "TrafficCounts", payload: S.Struct({}),
  backlinks: { trip: "TrafficCountTripToSegmentStarted_v1", segment: [...] },
})
.add("TrafficCountStandbyReady_v1", {
  group: "TrafficCounts", payload: S.Struct({}),
  backlinks: { arrival: "TrafficCountArrivedAtSegment_v1" },
})
.add("TrafficCountStintBegun_v1", {
  group: "TrafficCounts", payload: S.Struct({}),
  backlinks: { standby: "TrafficCountStandbyReady_v1", slotAttachment: "..." },
})
// ... StintPaused, StintResumed, StintAborted
```

**With protocol**:

```typescript
.defineProtocol("FieldExecution", { group: "TrafficCounts", description: "FR field execution lifecycle: travel to segment, arrive, standby, counting stint" }, (p) => p
  .event("TrafficCountTripToSegmentStarted_v1", {
    payload: S.Struct({}),
    backlinks: { frAssignment: "TrafficCountFieldResearcherAssigned_v1" },
  })
  .transition("TrafficCountArrivedAtSegment_v1", {
    from: "TrafficCountTripToSegmentStarted_v1",
    payload: S.Struct({}),
    backlinks: {
      segment: ["TrafficCountSegmentCreated_v1", "TrafficCountSegmentFromOSMCreated_v1"],
    },
  })
  .transition("TrafficCountStandbyReady_v1", {
    from: "TrafficCountArrivedAtSegment_v1",
    payload: S.Struct({}),
  })
  .transition("TrafficCountStintBegun_v1", {
    from: "TrafficCountStandbyReady_v1",
    payload: S.Struct({}),
    backlinks: {
      slotAttachment: "TrafficCountCoverageSlotAttachedToAssignment_v1",
    },
  })
  .transition("TrafficCountStintPaused_v1", {
    from: "TrafficCountStintBegun_v1",
    payload: S.Struct({
      reason: S.Literal("outside_geofence", "app_in_background", "requested"),
    }),
  })
  .transition("TrafficCountStintResumed_v1", {
    from: "TrafficCountStintBegun_v1",
    payload: S.Struct({}),
  })
  .transition("TrafficCountStintAborted_v1", {
    from: "TrafficCountStintBegun_v1",
    payload: S.Struct({}),
  })
)
```

**Generated metadata**:

```typescript
registry.protocols.FieldExecution
// => {
//   name: "FieldExecution",
//   events: [
//     "TrafficCountTripToSegmentStarted_v1",
//     "TrafficCountArrivedAtSegment_v1",
//     "TrafficCountStandbyReady_v1",
//     "TrafficCountStintBegun_v1",
//     "TrafficCountStintPaused_v1",
//     "TrafficCountStintResumed_v1",
//     "TrafficCountStintAborted_v1",
//   ],
//   entryEvents: ["TrafficCountTripToSegmentStarted_v1"],
//   transitionEvents: [
//     "TrafficCountArrivedAtSegment_v1",
//     "TrafficCountStandbyReady_v1",
//     "TrafficCountStintBegun_v1",
//     "TrafficCountStintPaused_v1",
//     "TrafficCountStintResumed_v1",
//     "TrafficCountStintAborted_v1",
//   ],
//   transitions: [
//     { from: "TrafficCountTripToSegmentStarted_v1", to: "TrafficCountArrivedAtSegment_v1" },
//     { from: "TrafficCountArrivedAtSegment_v1", to: "TrafficCountStandbyReady_v1" },
//     { from: "TrafficCountStandbyReady_v1", to: "TrafficCountStintBegun_v1" },
//     { from: "TrafficCountStintBegun_v1", to: "TrafficCountStintPaused_v1" },
//     { from: "TrafficCountStintBegun_v1", to: "TrafficCountStintResumed_v1" },
//     { from: "TrafficCountStintBegun_v1", to: "TrafficCountStintAborted_v1" },
//   ],
//   layerName: "FieldExecution",
// }
```

**State machine diagram**:

```
TripToSegmentStarted --> ArrivedAtSegment --> StandbyReady --> StintBegun
                                                                --> StintPaused
                                                                --> StintResumed
                                                                --> StintAborted
```

**Note on scoped events**: `TrafficCountObservationRecorded_v1` and `TrafficCountObservationUndone_v1` are NOT part of this protocol. They are events that happen *within* a stint, not state transitions. They remain as regular `.add()` calls with a structural backlink to `TrafficCountStintBegun_v1`.

### Example 2: Frequency Survey Lifecycle

**Current definition** (lines 2243-2323 of `events.ts`):

```
FrequencySurveyStarted -> ObservationStarted -> VehicleArrived -> VehicleDeparted
FrequencySurveyStarted -> Completed
FrequencySurveyStarted -> Aborted
```

**With protocol**:

```typescript
.defineProtocol("FrequencySurvey", { group: "DataCollection", description: "Frequency survey lifecycle at a terminal" }, (p) => p
  .event("FrequencySurveyStarted_v1", {
    payload: S.Struct({}),
    backlinks: {
      arrivedAt: "ArrivedAtTerminal_v1",
      trip: "TripAdded_v1",
    },
  })
  .transition("ObservationStartedInFrequencySurvey_v1", {
    from: "FrequencySurveyStarted_v1",
    payload: S.Struct({}),
  })
  .transition("FrequencySurveyCompleted_v1", {
    from: "FrequencySurveyStarted_v1",
    payload: S.Struct({}),
  })
  .transition("FrequencySurveyAborted_v1", {
    from: "FrequencySurveyStarted_v1",
    payload: S.Struct({
      cancellationQuestionnaireResponse: S.NonEmptyTrimmedString,
    }),
  })
)
```

**Note**: `VehicleArrivedAtTerminal_v1` and `VehicleDepartedFromTerminal_v1` are scoped events (individual observations within the survey), not lifecycle transitions. They have structural backlinks to `FrequencySurveyStarted_v1` and remain as regular `.add()` calls.

### Example 3: Questionnaire Response Lifecycle

**Current definition** (lines 2140-2238):

```
QuestionnaireResponseStarted -> Submitted
                             -> Abandoned
                             -> ValidatedBySystem
                             -> FlaggedBySystem
                             -> ValidatedByTeamMember
                             -> Invalidated
```

**With protocol**:

```typescript
.defineProtocol("QuestionnaireResponse", { group: "DataCollection" }, (p) => p
  .event("QuestionnaireResponseStarted_v1", {
    payload: S.Struct({ gps: GpsReadingSchema }),
    backlinks: {
      arrivedAt: "ArrivedAtQuestionnaireCampaignZone_v1",
      schemaVersion: "QuestionnaireCampaignSchemaVersionPublished_v1",
      startedBy: "UserAccountCreated_v1",
    },
  })
  .transition("QuestionnaireResponseSubmitted_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({
      answers: S.Unknown,
      gps: GpsReadingSchema,
      categoryValues: S.Record({ key: S.NonEmptyTrimmedString, value: S.NonEmptyTrimmedString }),
    }),
    backlinks: { submittedBy: "UserAccountCreated_v1" },
  })
  .transition("QuestionnaireResponseAbandoned_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({
      reason: S.optional(S.NonEmptyTrimmedString),
      lastSectionReached: S.optional(S.NonEmptyTrimmedString),
      gps: S.optional(GpsReadingSchema),
    }),
    backlinks: { abandonedBy: "UserAccountCreated_v1" },
  })
  .transition("QuestionnaireResponseValidatedBySystem_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({}),
  })
  .transition("QuestionnaireResponseFlaggedBySystemForManualReview_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({ reasons: S.Array(S.NonEmptyTrimmedString) }),
  })
  .transition("QuestionnaireResponseValidatedByTeamMember_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({}),
    backlinks: { validatedBy: "UserAccountCreated_v1" },
  })
  .transition("QuestionnaireResponseInvalidated_v1", {
    from: "QuestionnaireResponseStarted_v1",
    payload: S.Struct({ reason: S.NonEmptyTrimmedString }),
    backlinks: { invalidatedBy: "UserAccountCreated_v1" },
  })
)
```

### Example 4: Traffic Count Assignment Lifecycle

**Current definition** (lines 1779-1856):

```
AssignmentCreated -> Published -> Unpublished
AssignmentCreated -> Cancelled
```

**With protocol**:

```typescript
.defineProtocol("TrafficCountAssignment", { group: "TrafficCounts" }, (p) => p
  .event("TrafficCountAssignmentCreated_v1", {
    payload: S.Struct({ scheduledDate: CalendarDateSchema }),
    backlinks: {
      coverageSchedule: "TrafficCountSegmentCoverageScheduleCreated_v1",
      createdBy: "UserAccountCreated_v1",
    },
  })
  .transition("TrafficCountAssignmentPublished_v1", {
    from: "TrafficCountAssignmentCreated_v1",
    payload: S.Struct({}),
    backlinks: { publishedBy: "UserAccountCreated_v1" },
  })
  .transition("TrafficCountAssignmentUnpublished_v1", {
    from: "TrafficCountAssignmentCreated_v1",
    payload: S.Struct({}),
    backlinks: { unpublishedBy: "UserAccountCreated_v1" },
  })
  .transition("TrafficCountAssignmentCancelled_v1", {
    from: "TrafficCountAssignmentCreated_v1",
    payload: S.Struct({}),
    backlinks: { cancelledBy: "UserAccountCreated_v1" },
  })
)
```

**Note**: Events like `TrafficCountCoverageSlotAttachedToAssignment_v1`, `TrafficCountFieldResearcherAssigned_v1`, and `TrafficCountCategoryAssignedToFieldResearcher_v1` are NOT part of the assignment lifecycle. They are scoped events (things that happen *within* an assignment) and remain as regular `.add()` calls with structural backlinks to the assignment.

### Example 5: Non-Lifecycle Event Patterns

Not everything should be a protocol. Many event groups in the existing registry represent star-shaped patterns (one creation event with multiple modification events), not linear lifecycles:

```
TrafficCountCategoryCreated_v1
  +-- MetadataUpdated
  +-- Revised
  +-- Retired
```

This is NOT a lifecycle -- these events can happen in any order and repeat any number of times. They are modifications, not state transitions. These should remain as regular `.add()` calls.

**Heuristic for when to use a protocol**: A protocol is appropriate when events represent a progression through states with temporal ordering. If events can happen in any order relative to each other, they are modifications, not lifecycle transitions.

---

## Constraints and Non-Goals

### What Protocols Are

- A schema-level organizational construct
- A grouping mechanism for lifecycle events
- A source of metadata for visualization and command simplification
- An implicit backlink layer for separating lifecycle edges from structural edges
- Backward-compatible and incrementally adoptable

### What Protocols Are NOT

- **NOT reusable across registries**: A protocol is defined within a specific registry builder chain. You cannot define a protocol once and import it into multiple registries. (If this becomes needed, extract the builder callback as a function.)

- **NOT a runtime state machine**: Protocols do not enforce state transitions at runtime. They do not check "is the entity in state X before allowing transition to state Y." That is the job of CmdRegistry invariants.

- **NOT a replacement for invariants**: Protocols define what transitions are structurally possible. Whether a specific transition is allowed given the current state (e.g., "can't complete a paused task") is an invariant concern.

- **NOT a replacement for DraftEventChain**: Protocols describe the lifecycle at schema time. DraftEventChain builds event batches at runtime. Different levels of abstraction, complementary purposes.

- **NOT a scope for contained events**: Events that happen *within* a lifecycle (e.g., individual observations within a counting stint) are not part of the protocol. They are regular events with structural backlinks to the lifecycle's events. Protocols only capture state transitions.

- **NOT exclusive**: The system does not guarantee that only one branch of a protocol is taken. If the protocol defines `Started -> Completed` and `Started -> Cancelled`, both events could theoretically be appended. Branch exclusivity is enforced by invariants, not by the protocol.

- **NOT auto-generating commands**: The CmdRegistry convenience method (`fromProtocolTransition`) simplifies command creation but does not auto-generate commands. Every command still requires explicit registration.

---

## Implementation Plan

### Phase 1: ProtocolBuilder and Metadata

**Files to create or modify**:

- `packages/graph-eventstore/src/ProtocolBuilder.ts` (new)
- `packages/graph-eventstore/src/EventRegistry.ts` (modify)
- `packages/graph-eventstore/src/index.ts` (export)

**Steps**:

1. Define the `ProtocolMetadata` interface
2. Implement the `ProtocolBuilder` class with `.event()` and `.transition()` methods
3. Add `defineProtocol()` method to `EventRegistry`
4. Ensure events from protocols are merged into the flat registry
5. Store protocol metadata on the registry instance
6. Export `ProtocolBuilder` and `ProtocolMetadata` from the package index

**Type-level work**:

- Track `ProtocolDefined` (accumulated event tags) at the type level
- Constrain `from` on `.transition()` to `keyof ProtocolDefined & string`
- Constrain external backlinks to `keyof EReg["events"] & string | keyof ProtocolDefined & string`
- Thread the augmented registry type back to `EventRegistry` on return

**Testing**:

- Unit tests for `ProtocolBuilder` construction
- Type-level tests (ts-expect-error) for invalid `from` references
- Type-level tests for external backlink validation
- Verify events appear in `registry.events` after protocol definition
- Verify protocol metadata is correct

### Phase 2: Implicit Layer Integration

**Depends on**: Backlink layers feature (Topic A)

**Steps**:

1. When `defineProtocol()` is called, implicitly create a layer with the protocol name
2. Store `previousState` backlinks on the protocol layer instead of the default layer
3. Ensure ghost node traversal (`makeGhost` in `GraphNode.ts`) only follows default-layer backlinks (not protocol-layer transitions)
4. Update the schema graph to support layered edges (or parallel edge storage)

**Note**: If the backlink layers feature is not yet implemented, Phase 2 can be deferred. In the interim, protocol transitions can be stored as metadata-only (not as actual backlinks), and the `previousState` relationship is available through protocol metadata rather than the backlink system. The transition's structural backlinks (the existing `from` -> `to` backlink that currently exists in the flat registry) continue to work as they do today.

### Phase 3: CmdRegistry Convenience Methods

**Files to modify**:

- `packages/graph-eventstore/src/CmdRegistry.ts`
- `packages/graph-eventstore/src/CommandBuilder.ts`

**Steps**:

1. Add `fromProtocolTransition()` to `CommandRegistry`
2. Implement input schema pre-configuration (predecessor event ID field)
3. Implement emits pre-configuration
4. Implement command name derivation
5. Add `fromProtocolEntry()` convenience method
6. Add tests for pre-configured command builders

### Phase 4: Visualization and Export

**Files to modify**:

- `packages/events/src/` export scripts (Graphviz, Mermaid)
- Visualization tools (when Topic C is implemented)

**Steps**:

1. Add protocol-aware Mermaid export: generates `stateDiagram-v2` blocks per protocol
2. Add protocol-aware Graphviz export: generates subgraph clusters per protocol
3. Integrate with schema graph explorer (Topic C) when available

### Phase 5: Migration of Existing Events

**Files to modify**:

- `packages/events/src/events.ts`

**Steps**:

1. Identify lifecycle patterns in existing events (candidates listed in [Worked Examples](#worked-examples-from-the-existing-domain))
2. Refactor identified patterns from flat `.add()` calls to `.defineProtocol()` blocks
3. Verify no behavioral change (same events in registry, same schema graph structure)
4. Update event catalog generator to render protocol information

**Candidate lifecycles for migration**:

| Protocol Name | Entry Event | Transitions | Event Count |
|--------------|-------------|-------------|-------------|
| FieldExecution | TripToSegmentStarted | Arrived, Standby, Stint, Paused, Resumed, Aborted | 7 |
| FrequencySurvey | FrequencySurveyStarted | ObservationStarted, Completed, Aborted | 4 |
| QuestionnaireResponse | ResponseStarted | Submitted, Abandoned, ValidatedBySystem, Flagged, ValidatedByTeam, Invalidated | 7 |
| TrafficCountAssignment | AssignmentCreated | Published, Unpublished, Cancelled | 4 |
| OnboardSurvey | OnboardSurveyStarted | (depends on existing events -- to be determined) | TBD |
| IdentificationSurvey | IdentificationSurveyStarted | Completed, Aborted | TBD |
| WorkingSession | WorkingSessionStarted | WorkingSessionEnded | 2 |

---

## Open Questions

### 1. Should `.transition()` support `from` as an array?

**Current recommendation**: Yes. See [Decision 6](#decision-6-from-as-a-union-multi-predecessor-transitions). Real-world lifecycles have convergence points (e.g., "can resume from either paused or started"). The existing registry already supports polymorphic backlinks, so this is a natural extension.

**Alternative**: Require separate `.transition()` calls for each predecessor. This is more verbose but simpler to implement. The downside is that it creates two separate transition events for what is semantically one state change.

### 2. Should protocols support a `terminal` annotation?

**Proposal**: Add an optional `terminal: true` flag to `.transition()`:

```typescript
.transition("TaskCompleted_v1", {
  from: "TaskStarted_v1",
  payload: S.Struct({ completionTime: S.DateTimeUtc }),
  terminal: true,  // marks this as an end state
})
```

**Current recommendation**: Defer. Terminal annotations are useful for visualization (rendering end-state markers) and documentation but have no runtime impact. They can be added in a follow-up without breaking changes.

### 3. Should the protocol builder support payload constraints on `from`?

**Proposal**: Allow transitions that are only valid when the predecessor's payload meets certain conditions:

```typescript
.transition("TaskCompletedEarly_v1", {
  from: "TaskStarted_v1",
  fromConstraint: { "<=": [{ var: "startTime" }, "2026-01-01T00:00:00Z"] },
  payload: S.Struct({}),
})
```

**Current recommendation**: No. Payload constraints on predecessors are invariant concerns, not schema concerns. The protocol describes structural possibilities; invariants enforce runtime conditions. Adding payload constraints to the protocol would conflate these two levels and duplicate logic that already belongs in the CmdRegistry.

### 4. Exact API shape of `fromProtocolTransition()`

See [Integration with CmdRegistry](#integration-with-cmdregistry) for the proposed shape. Key open points:

- Should the pre-configured input be an intersection with user input, or should it be a separate "context" field?
- Should the handler receive a pre-built chain with the transition event already wired, or should the developer always build the chain manually?
- Should there be a "simple handler" mode for transitions that only need the predecessor ID and additional payload fields?

### 5. Should protocols support cardinality annotations?

**Proposal**: Annotate transitions with cardinality constraints:

```typescript
.transition("TaskCompleted_v1", {
  from: "TaskStarted_v1",
  cardinality: "unique",  // at most one completion per start
  // or
  cardinality: "repeatable",  // multiple completions allowed (e.g., for retries)
})
```

**Current recommendation**: Defer. Cardinality is a runtime concern best handled by invariants. A "unique" cardinality annotation would need to check the event store for existing transitions, which is exactly what a uniqueness invariant does. Adding it to the protocol would create a new enforcement mechanism parallel to invariants.

### 6. Should the protocol implicit layer description be auto-generated or manually provided?

**Current recommendation**: Auto-generated with manual override:

```typescript
// Auto-generated: "Task lifecycle transitions"
.defineProtocol("Task", (p) => ...)

// Manual override:
.defineProtocol("Task", { description: "Custom description" }, (p) => ...)
```

### 7. How should protocols interact with event versioning (upcasting)?

When a new version of a protocol event is added (e.g., `TaskStarted_v2`), should the protocol automatically track the version evolution? Or should the developer manually update the protocol?

**Current recommendation**: Manual update. When `TaskStarted_v2` is added, the developer updates the protocol to use the new version. The `upcast` option ensures old events can be decoded as the new version. This is consistent with how event versioning works in the flat registry today.

### 8. Should protocols support re-entry transitions?

**Proposal**: Allow transitions that loop back to an earlier state:

```typescript
.transition("TaskRestarted_v1", {
  from: "TaskPaused_v1",
  to: "TaskStarted_v1",  // re-enters a previously defined state
})
```

**Current recommendation**: No. This changes the semantic model significantly -- it would mean `TaskStarted_v1` is both a creation-time event and a re-entry event, which complicates ID assignment and lifecycle reasoning. If a task can be restarted, model it as a separate event (`TaskRestarted_v1`) that is a transition from `TaskPaused_v1`:

```typescript
.transition("TaskRestarted_v1", {
  from: "TaskPaused_v1",
  payload: S.Struct({ restartTime: S.DateTimeUtc }),
})
```

This keeps the DAG acyclic and event IDs unique.

---

## Appendix: Comparison with Alternative Approaches

### Alternative A: State Machine DSL Separate from EventRegistry

Define lifecycles as a standalone DSL that references event tags by string:

```typescript
const taskLifecycle = StateMachine.define({
  name: "Task",
  states: {
    created: "TaskCreated_v1",
    started: "TaskStarted_v1",
    completed: "TaskCompleted_v1",
  },
  transitions: [
    { from: "created", to: "started" },
    { from: "started", to: "completed" },
  ],
})
```

**Rejected because**: Loses type safety. Event tags are strings, not type-checked against the registry. The state machine is disconnected from the event definitions -- if an event is renamed or removed, the state machine silently becomes invalid. Additionally, backlinks are not automatically generated; the developer must manually keep the state machine and event backlinks in sync.

### Alternative B: Decorator Pattern on Existing `.add()` Calls

Add lifecycle metadata as options to individual `.add()` calls:

```typescript
.add("TaskStarted_v1", {
  group: "Planning",
  payload: S.Struct({ startTime: S.DateTimeUtc }),
  backlinks: { task: "TaskCreated_v1" },
  lifecycle: { protocol: "Task", from: "TaskCreated_v1" },
})
```

**Rejected because**: The lifecycle definition is scattered across individual event definitions, which is the exact problem we are trying to solve. There is no single place to see the full lifecycle. The `lifecycle` option would also be easy to forget, creating partial/inconsistent protocol definitions.

### Alternative C: Auto-Generate Commands from Protocols

Make the protocol the source of truth for both events AND commands:

```typescript
.defineProtocol("Task", (p) => p
  .event("TaskCreated_v1", {
    payload: S.Struct({ title: S.NonEmptyString }),
    command: { name: "CreateTask", invariants: [...] },
  })
  .transition("TaskStarted_v1", {
    from: "TaskCreated_v1",
    payload: S.Struct({ startTime: S.DateTimeUtc }),
    command: { name: "StartTask", invariants: [...] },
  })
)
```

**Rejected because**: Commands often have input schemas that differ from event payloads (e.g., input uses `eventId()` for references, while payloads use `EventIdBrand`). Commands may emit multiple events. Commands may need effectful handlers, queries, and complex invariant wiring. Embedding all of this in the protocol definition would make protocols as complex as the CmdRegistry itself, defeating the purpose of separation.

The chosen approach (protocols provide metadata, CmdRegistry reads it) maintains the single-responsibility principle: protocols describe structure, CmdRegistry describes execution.

### Alternative D: Higher-Order Event Types

Instead of protocols, define "lifecycle event types" that carry predecessor metadata:

```typescript
.addTransition("TaskStarted_v1", {
  from: "TaskCreated_v1",
  payload: S.Struct({ startTime: S.DateTimeUtc }),
})
```

**Rejected because**: This adds transition semantics to the flat `.add()` API without providing a grouping mechanism. You still can't see "the Task lifecycle" at a glance -- you can only see that individual events have `from` fields. Protocols provide the grouping that makes lifecycles discoverable.

However, elements of this approach are incorporated: the `.transition()` method inside a protocol is essentially an `.addTransition()` scoped to a protocol context.
