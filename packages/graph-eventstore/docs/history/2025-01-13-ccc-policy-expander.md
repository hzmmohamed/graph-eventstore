> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-13-ccc-policy-expander.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Policy-Based Event Expansion with Recursive Effects

**Date:** 2025-01-13
**Status:** superseded by [2025-01-23-ccc-implementation-plan-final.md](2025-01-23-ccc-implementation-plan-final.md) — folded into final plan
**Architecture:** Reified Policies with DAG-validated expansion

## Overview

This document specifies the **Policy** abstraction for CCC-based event stores. Policies are **atomic cascades** that expand a single event into multiple derived events within the same transaction, with:

1. **Recursive Effect-based expansion** through event hierarchies
2. **DAG validation** to prevent cyclic policies
3. **Composite filter accumulation** for fine-grained consistency
4. **Type-safe policy composition**

## Architectural Taxonomy

### 1. Domain Invariants (Gatekeepers)

**Purpose:** Strict rules that must be true to accept a command

**Examples:**
- "Cannot archive a completed task"
- "Course capacity must not exceed 10 students"
- "User must be in the same organization as the resource"

**Implementation:** Checked during command validation, before event generation

```typescript
const courseCapacityInvariant = makeInvariant(
  "CourseCapacityNotExceeded",
  "Course must have available capacity",
  (cmd, context) => Effect.succeed(() => {
    const enrollments = context.events.filter(e => e.eventType === "StudentEnrolled")
    return enrollments.length < 10
  })
)
```

### 2. Policies (Atomic Cascades)

**Purpose:** "If-Then" logic that expands events within the same transaction

**Examples:**
- "If Parent task is archived → archive all child tasks"
- "If Folder is deleted → delete all files in folder"
- "If Order is cancelled → release all reserved inventory"

**Implementation:** Event Expander with recursive traversal

**Key Property:** Policies form a **DAG** - no cycles allowed

```typescript
const archiveTaskPolicy = makePolicy(
  TaskArchived,
  [SubtaskCreated],  // Expands into subtasks
  (archivedTask, context) => Effect.gen(function* () {
    // Recursively archive all subtasks
    return context.events
      .filter(e => e.eventType === "SubtaskCreated")
      .map(subtask => ({
        eventType: "SubtaskArchived",
        payload: { subtaskId: subtask.payload.subtaskId },
        occurredAt: new Date(),
        backlinkIds: { subtask: subtask.id }
      }))
  })
)
```

### 3. Reactors (Asynchronous)

**Purpose:** Side effects that happen after the fact, outside the transaction

**Examples:**
- "When task is archived → send email notification"
- "When order is placed → update analytics dashboard"
- "When file is uploaded → trigger virus scan"

**Implementation:** Projectors subscribing to event stream

**Key Property:** Reactors are **eventually consistent** - they don't block command execution

## Policy Type System

### Core Policy Types

```typescript
// src/Policy.ts

import { Effect, Schema as S, Data, Stream, Option, Chunk } from "effect"
import type { EventDefinition, DraftEvent, PersistedEvent } from "./EventLayers.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { EventFilterSet, EventFilter } from "./EventFilter.js"
import type { UnionOfPersistedEvents } from "./FineGrainedContext.js"

/**
 * Policy expansion error
 */
export class PolicyExpansionError extends S.TaggedError<PolicyExpansionError>()(
  "PolicyExpansionError",
  {
    message: S.String,
    policyName: S.String,
    triggerEvent: S.Unknown,
    cause: S.Unknown,
  }
) {}

/**
 * Policy cycle detection error
 */
export class PolicyCycleError extends S.TaggedError<PolicyCycleError>()(
  "PolicyCycleError",
  {
    message: S.String,
    cycle: S.Array(S.String),
  }
) {}

/**
 * Policy - atomic cascade from one event type to derived events
 *
 * A policy is a reified "If-Then" rule that expands a trigger event
 * into multiple derived events within the same transaction.
 *
 * @template Trigger - The EventDefinition that triggers this policy
 * @template Targets - Tuple of EventDefinitions this policy queries for expansion
 */
export interface Policy<
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>
> {
  /**
   * Unique name for this policy
   */
  readonly name: string

  /**
   * The event definition that triggers this policy
   */
  readonly trigger: Trigger

  /**
   * Event definitions this policy queries for context
   */
  readonly targets: Targets

  /**
   * Build filters for context capture
   *
   * Given the trigger event, return filters to query for target events.
   *
   * @example
   * ```typescript
   * // For "Archive Task" policy:
   * buildFilters: (archivedTask) => [
   *   makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", archivedTask.id))
   * ]
   * ```
   */
  readonly buildFilters: (
    triggerEvent: PersistedEventFrom<Trigger>
  ) => EventFilterSet<Targets>

  /**
   * Expand the trigger event into derived events
   *
   * Given the trigger event and its context, return an Effect that
   * produces derived events. The Effect can be recursive if nested
   * expansion is required.
   *
   * @example
   * ```typescript
   * expander: (archivedTask, context) => Effect.gen(function* () {
   *   const subtaskArchives = context.events.map(subtask => ({
   *     eventType: "SubtaskArchived",
   *     payload: { subtaskId: subtask.payload.subtaskId },
   *     occurredAt: new Date(),
   *     backlinkIds: { subtask: subtask.id }
   *   }))
   *
   *   return subtaskArchives
   * })
   * ```
   */
  readonly expander: (
    triggerEvent: PersistedEventFrom<Trigger>,
    context: FineGrainedContext<Targets>
  ) => Effect.Effect<ReadonlyArray<DraftEvent>, PolicyExpansionError, never>

  /**
   * Optional recursive policies to apply to derived events
   *
   * If provided, these policies are applied recursively to each
   * derived event, creating a tree of expansions.
   */
  readonly recursivePolicies?: ReadonlyArray<Policy<any, any>>
}

/**
 * Extract PersistedEvent type from EventDefinition
 */
type PersistedEventFrom<E extends EventDefinition> =
  E["schema"] extends S.Schema<infer A, any, any>
    ? PersistedEvent<E["name"]> & { payload: A["payload"] }
    : never

/**
 * Create a policy (pure data construction)
 *
 * @example
 * ```typescript
 * const archiveSubtasksPolicy = makePolicy(
 *   "ArchiveSubtasksWhenParentArchived",
 *   TaskArchived,
 *   [SubtaskCreated],
 *   (archivedTask) => [
 *     makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", archivedTask.id))
 *   ],
 *   (archivedTask, context) => Effect.succeed(
 *     context.events.map(subtask => ({
 *       eventType: "SubtaskArchived",
 *       payload: { subtaskId: subtask.payload.subtaskId },
 *       occurredAt: new Date(),
 *       backlinkIds: { subtask: subtask.id }
 *     }))
 *   )
 * )
 * ```
 */
export const makePolicy = <
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>
>(
  name: string,
  trigger: Trigger,
  targets: Targets,
  buildFilters: (event: PersistedEventFrom<Trigger>) => EventFilterSet<Targets>,
  expander: (
    event: PersistedEventFrom<Trigger>,
    context: FineGrainedContext<Targets>
  ) => Effect.Effect<ReadonlyArray<DraftEvent>, PolicyExpansionError, never>,
  recursivePolicies?: ReadonlyArray<Policy<any, any>>
): Policy<Trigger, Targets> => ({
  name,
  trigger,
  targets,
  buildFilters,
  expander,
  recursivePolicies,
})
```

## Recursive Policy Expansion

### Expansion Algorithm

The expansion algorithm performs a **depth-first traversal** of the policy tree, accumulating:
1. **All derived events** from recursive expansion
2. **Composite filter set** for CCC validation

```typescript
// src/PolicyExpander.ts

import { Effect, Stream, Chunk, Option } from "effect"
import type { Policy, PolicyExpansionError, PolicyCycleError } from "./Policy.js"
import type { EventDefinition, DraftEvent, PersistedEvent } from "./EventLayers.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import type { EventFilterSet } from "./EventFilter.js"
import { EventStore } from "./EventStore.js"

/**
 * Expansion result with accumulated context
 */
export interface ExpansionResult {
  /**
   * All derived events (flattened from recursive expansion)
   */
  readonly events: ReadonlyArray<DraftEvent>

  /**
   * Composite filter set for CCC validation
   *
   * Includes all filters used during recursive expansion.
   * The append operation validates that ALL these contexts remain unchanged.
   */
  readonly compositeFilters: ReadonlyArray<EventFilterSet<any>>
}

/**
 * Validate that policies form a DAG (no cycles)
 *
 * Returns an Effect that checks for cycles in the policy graph.
 * Cycles would cause infinite expansion.
 *
 * @example
 * ```typescript
 * // Valid DAG:
 * // TaskArchived -> SubtaskArchived -> FileArchived
 *
 * // Invalid (cycle):
 * // TaskArchived -> SubtaskArchived -> TaskArchived (CYCLE!)
 * ```
 */
export const validatePolicyDAG = (
  policies: ReadonlyArray<Policy<any, any>>
): Effect.Effect<void, PolicyCycleError, never> =>
  Effect.gen(function* () {
    const visited = new Set<string>()
    const recursionStack = new Set<string>()

    const detectCycle = (
      policy: Policy<any, any>,
      path: string[]
    ): Effect.Effect<void, PolicyCycleError, never> =>
      Effect.gen(function* () {
        const triggerName = policy.trigger.name

        if (recursionStack.has(triggerName)) {
          // Cycle detected!
          return yield* Effect.fail(
            new PolicyCycleError({
              message: `Policy cycle detected: ${[...path, triggerName].join(" -> ")}`,
              cycle: [...path, triggerName],
            })
          )
        }

        if (visited.has(triggerName)) {
          return
        }

        visited.add(triggerName)
        recursionStack.add(triggerName)

        if (policy.recursivePolicies) {
          yield* Effect.all(
            policy.recursivePolicies.map((childPolicy) =>
              detectCycle(childPolicy, [...path, triggerName])
            ),
            { concurrency: "unbounded" }
          )
        }

        recursionStack.delete(triggerName)
      })

    yield* Effect.all(
      policies.map((policy) => detectCycle(policy, [])),
      { concurrency: "unbounded" }
    )
  })

/**
 * Recursively expand a policy
 *
 * Returns an Effect that:
 * 1. Captures context for the trigger event using policy filters
 * 2. Expands the trigger into derived events
 * 3. Recursively expands each derived event using child policies
 * 4. Accumulates all derived events and composite filters
 *
 * @example
 * ```typescript
 * // Expand "Archive Task" with recursive subtask archival:
 * const result = yield* expandPolicy(
 *   archiveSubtasksPolicy,
 *   archivedTaskEvent,
 *   0  // Initial depth
 * )
 *
 * // result.events contains:
 * // - SubtaskArchived events (depth 1)
 * // - FileArchived events from subtasks (depth 2)
 * // - etc.
 *
 * // result.compositeFilters contains:
 * // - Filters for all levels of expansion
 * ```
 */
export const expandPolicy = <
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>
>(
  policy: Policy<Trigger, Targets>,
  triggerEvent: PersistedEvent,
  depth: number,
  maxDepth: number = 10
): Effect.Effect<ExpansionResult, PolicyExpansionError, EventStore> =>
  Effect.gen(function* () {
    // Prevent infinite recursion
    if (depth >= maxDepth) {
      return yield* Effect.fail(
        new PolicyExpansionError({
          message: `Max expansion depth (${maxDepth}) exceeded`,
          policyName: policy.name,
          triggerEvent,
          cause: "MAX_DEPTH",
        })
      )
    }

    const store = yield* EventStore

    // Step 1: Build filters for this policy's context
    const filters = policy.buildFilters(triggerEvent as any)

    // Step 2: Capture context
    const context = yield* store.captureContext(...filters).pipe(
      Effect.mapError(
        (err) =>
          new PolicyExpansionError({
            message: `Failed to capture context for policy ${policy.name}`,
            policyName: policy.name,
            triggerEvent,
            cause: err,
          })
      )
    )

    // Step 3: Expand trigger event into derived events
    const derivedEvents = yield* policy.expander(triggerEvent as any, context)

    // Step 4: Accumulate composite filters (for CCC validation)
    let compositeFilters: ReadonlyArray<EventFilterSet<any>> = [filters]

    // Step 5: Recursively expand derived events using child policies
    let allDerivedEvents = derivedEvents

    if (policy.recursivePolicies && policy.recursivePolicies.length > 0) {
      // For each derived event, check if any child policy applies
      const recursiveResults = yield* Effect.all(
        derivedEvents.map((derivedEvent) =>
          Effect.gen(function* () {
            // Find child policies whose trigger matches this derived event
            const matchingPolicies = policy.recursivePolicies!.filter(
              (childPolicy) => childPolicy.trigger.name === derivedEvent.eventType
            )

            if (matchingPolicies.length === 0) {
              return { events: [], compositeFilters: [] }
            }

            // Create a temporary persisted event for recursive expansion
            // (In reality, these would be the actual persisted events after append)
            const tempPersistedEvent: PersistedEvent = {
              ...derivedEvent,
              id: crypto.randomUUID() as any,
              persistedAt: new Date(),
              sequenceNumber: -1, // Placeholder
            }

            // Recursively expand with each matching policy
            const childResults = yield* Effect.all(
              matchingPolicies.map((childPolicy) =>
                expandPolicy(childPolicy, tempPersistedEvent, depth + 1, maxDepth)
              ),
              { concurrency: "unbounded" }
            )

            // Merge child results
            return {
              events: childResults.flatMap((r) => r.events),
              compositeFilters: childResults.flatMap((r) => r.compositeFilters),
            }
          })
        ),
        { concurrency: "unbounded" }
      )

      // Merge recursive results
      allDerivedEvents = [
        ...derivedEvents,
        ...recursiveResults.flatMap((r) => r.events),
      ]

      compositeFilters = [
        ...compositeFilters,
        ...recursiveResults.flatMap((r) => r.compositeFilters),
      ]
    }

    return {
      events: allDerivedEvents,
      compositeFilters,
    }
  })

/**
 * Expand using stream-based processing (for large expansions)
 *
 * Returns a Stream of derived events with composite filters accumulated.
 * Useful when expansion produces many events and streaming is preferred.
 */
export const expandPolicyStream = <
  Trigger extends EventDefinition,
  Targets extends ReadonlyArray<EventDefinition>
>(
  policy: Policy<Trigger, Targets>,
  triggerEvent: PersistedEvent,
  maxDepth: number = 10
): Stream.Stream<ExpansionResult, PolicyExpansionError, EventStore> =>
  Stream.fromEffect(expandPolicy(policy, triggerEvent, 0, maxDepth))
```

## Composite Filter Accumulation

The key insight: **All filters used during recursive expansion must be validated during append**.

```typescript
// src/CompositeContext.ts

import { Effect } from "effect"
import type { EventFilterSet } from "./EventFilter.js"
import type { FineGrainedContext } from "./FineGrainedContext.js"
import { EventStore, OptimisticLockError } from "./EventStore.js"

/**
 * Composite CCC Options
 *
 * When policies expand recursively, each level captures its own context.
 * The append operation must validate ALL these contexts remain unchanged.
 */
export interface CompositeCCCOptions {
  readonly compositeContexts: ReadonlyArray<{
    readonly filters: EventFilterSet<any>
    readonly atSequence: number
  }>
}

/**
 * Append with composite CCC validation
 *
 * Returns an Effect that validates ALL accumulated contexts before append.
 * This ensures that the entire expansion tree's context is unchanged.
 *
 * @example
 * ```typescript
 * // After recursive expansion:
 * const result = yield* expandPolicy(archiveTaskPolicy, taskEvent, 0)
 *
 * // Validate ALL contexts from the expansion tree:
 * yield* appendWithCompositeValidation(
 *   result.events,
 *   result.compositeFilters
 * )
 * ```
 */
export const appendWithCompositeValidation = (
  events: ReadonlyArray<DraftEvent>,
  compositeFilters: ReadonlyArray<EventFilterSet<any>>
): Effect.Effect<
  ReadonlyArray<PersistedEvent>,
  OptimisticLockError | EventStoreError,
  EventStore
> =>
  Effect.gen(function* () {
    const store = yield* EventStore

    // Validate each context in the composite set
    const compositeContexts = yield* Effect.all(
      compositeFilters.map((filters) =>
        Effect.gen(function* () {
          const context = yield* store.captureContext(...filters)
          return {
            filters,
            atSequence: context.atSequence,
          }
        })
      ),
      { concurrency: "unbounded" }
    )

    // Append with composite validation
    // The EventStore checks ALL contexts during append
    return yield* store.append(events, {
      validatedAgainst: {
        compositeContexts,
      },
    })
  })
```

## Updated EventStore Interface

The EventStore must support **composite CCC validation**:

```typescript
// src/EventStore.ts (updated)

/**
 * Composite CCC options (for policy expansion)
 */
export interface CompositeCCCOptions {
  readonly compositeContexts: ReadonlyArray<{
    readonly filters: EventFilterSet<any>
    readonly atSequence: number
  }>
}

/**
 * CCC options (single context OR composite)
 */
export type CCCOptions<E extends ReadonlyArray<EventDefinition>> =
  | { readonly validatedAgainst: FineGrainedContext<E> }
  | { readonly validatedAgainst: CompositeCCCOptions }

/**
 * Event Store Service Interface (updated)
 */
export interface EventStoreService {
  // ... existing methods ...

  /**
   * Append with CCC validation (single or composite)
   */
  readonly append: <E extends ReadonlyArray<EventDefinition>>(
    events: ReadonlyArray<DraftEvent>,
    options?: CCCOptions<E>
  ) => Effect.Effect<
    ReadonlyArray<PersistedEvent>,
    OptimisticLockError | EventStoreError,
    never
  >
}
```

## Example: Recursive Task Archival

```typescript
// examples/recursive-task-archival.ts

import { Effect } from "effect"
import {
  makeEventDefinition,
  makePolicy,
  expandPolicy,
  appendWithCompositeValidation,
  EventStore,
} from "@routelab/eventstore-effect"

// Event definitions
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

const FileCreated = makeEventDefinition(
  "FileCreated",
  1,
  { fileId: S.UUID, name: S.String },
  { task: Link.to("SubtaskCreated", "Parent subtask") },
  { title: "File Created", description: "..." }
)

const TaskArchived = makeEventDefinition(
  "TaskArchived",
  1,
  { taskId: S.UUID },
  { task: Link.to("TaskCreated", "Archived task") },
  { title: "Task Archived", description: "..." }
)

const SubtaskArchived = makeEventDefinition(
  "SubtaskArchived",
  1,
  { subtaskId: S.UUID },
  { subtask: Link.to("SubtaskCreated", "Archived subtask") },
  { title: "Subtask Archived", description: "..." }
)

const FileArchived = makeEventDefinition(
  "FileArchived",
  1,
  { fileId: S.UUID },
  { file: Link.to("FileCreated", "Archived file") },
  { title: "File Archived", description: "..." }
)

// Policy: Archive files when subtask is archived
const archiveFilesPolicy = makePolicy(
  "ArchiveFilesWhenSubtaskArchived",
  SubtaskArchived,
  [FileCreated],
  (archivedSubtask) => [
    makeEventFilter(FileCreated, Filter.backlinkEquals("task", archivedSubtask.id)),
  ],
  (archivedSubtask, context) =>
    Effect.succeed(
      context.events.map((file) => ({
        eventType: "FileArchived",
        payload: { fileId: file.payload.fileId },
        occurredAt: new Date(),
        backlinkIds: { file: file.id },
      }))
    )
)

// Policy: Archive subtasks when task is archived (with recursive file archival)
const archiveSubtasksPolicy = makePolicy(
  "ArchiveSubtasksWhenTaskArchived",
  TaskArchived,
  [SubtaskCreated],
  (archivedTask) => [
    makeEventFilter(SubtaskCreated, Filter.backlinkEquals("parent", archivedTask.id)),
  ],
  (archivedTask, context) =>
    Effect.succeed(
      context.events.map((subtask) => ({
        eventType: "SubtaskArchived",
        payload: { subtaskId: subtask.payload.subtaskId },
        occurredAt: new Date(),
        backlinkIds: { subtask: subtask.id },
      }))
    ),
  [archiveFilesPolicy] // Recursive: archive files for each subtask
)

// Execute recursive archival
const program = Effect.gen(function* () {
  const store = yield* EventStore

  // Seed data: Task -> 2 Subtasks -> 3 Files each
  yield* store.append([
    {
      eventType: "TaskCreated",
      payload: { taskId: "task-1", title: "Main Task" },
      occurredAt: new Date(),
      backlinkIds: {},
    },
  ])

  const taskCreatedEvents = yield* store.readByIds(["task-1" as any])
  const taskId = taskCreatedEvents[0].id

  yield* store.append([
    {
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-1", title: "Subtask 1" },
      occurredAt: new Date(),
      backlinkIds: { parent: taskId },
    },
    {
      eventType: "SubtaskCreated",
      payload: { subtaskId: "sub-2", title: "Subtask 2" },
      occurredAt: new Date(),
      backlinkIds: { parent: taskId },
    },
  ])

  // Add files to subtasks
  // ... (omitted for brevity)

  // Archive the parent task
  const archivedTaskEvent: DraftEvent = {
    eventType: "TaskArchived",
    payload: { taskId: "task-1" },
    occurredAt: new Date(),
    backlinkIds: { task: taskId },
  }

  // Persist the trigger event first
  const [persistedArchiveEvent] = yield* store.append([archivedTaskEvent])

  // Recursively expand using policy
  const expansionResult = yield* expandPolicy(
    archiveSubtasksPolicy,
    persistedArchiveEvent,
    0
  )

  console.log(`Generated ${expansionResult.events.length} derived events`)
  console.log(
    `Composite filters: ${expansionResult.compositeFilters.length} contexts`
  )

  // Append all derived events with composite CCC validation
  yield* appendWithCompositeValidation(
    expansionResult.events,
    expansionResult.compositeFilters
  )

  console.log("Recursive archival complete!")
})
```

## Key Design Properties

### 1. **Policies Form a DAG**

Before expansion, validate that policies don't have cycles:
```typescript
yield* validatePolicyDAG([archiveSubtasksPolicy, archiveFilesPolicy])
```

### 2. **Recursive Expansion with Depth Limiting**

Prevent infinite recursion with `maxDepth`:
```typescript
const result = yield* expandPolicy(policy, event, 0, maxDepth = 10)
```

### 3. **Composite Filter Accumulation**

All contexts from the expansion tree are validated:
```typescript
// Expansion captures contexts at each level:
// Level 0: [TaskCreated, SubtaskCreated]
// Level 1: [SubtaskCreated, FileCreated]
// Level 2: ...

// Composite validation ensures ALL contexts are unchanged
yield* appendWithCompositeValidation(events, compositeFilters)
```

### 4. **Type-Safe Policy Composition**

Policies are strongly typed to their trigger and target events:
```typescript
const policy: Policy<TaskArchived, [SubtaskCreated]> = makePolicy(...)
```

---

**Document Status**: Design Specification
**Last Updated**: 2025-01-13
**Integration**: Extends CCC Integration Plan v3
