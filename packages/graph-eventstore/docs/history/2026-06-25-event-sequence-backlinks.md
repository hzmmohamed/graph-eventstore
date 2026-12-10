> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-06-25-event-sequence-backlinks.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Sequence Backlinks

**Status:** proposed — obsolete, never built: narrow() used instead

## Problem

Events form chains representing business processes (e.g., TripStarted → ArrivedAtSegment → StandbyReady → StintBegun → ObservationRecorded). Currently each event declares its own backlinks independently. When a union backlink appears in the middle of a chain (e.g., `segment: ["SegmentCreated_v1", "SegmentFromOSMCreated_v1"]`), all downstream events lose the information about which variant started the chain. This forces command handlers to do runtime narrowing (`.narrow()`, `catchTag("EventTagMismatchError")`) for what is really a structural constraint.

## Solution

Extend backlink values to support **sequences** — ordered chains of event types walking backwards through the DAG. A sequence is a first-class backlink value alongside single tags and union arrays.

## Backlink Value Types

```typescript
// The three backlink value types:
type BacklinkValue =
  | string                        // single event type
  | readonly string[]             // union — one of multiple event types
  | Seq<readonly string[]>        // sequence — ordered chain walking backwards

// Seq is a branded wrapper
interface Seq<Steps extends readonly string[]> {
  readonly _tag: "Seq"
  readonly steps: Steps
}
```

## API

The `backlinks` field on `.add()` accepts either a plain object (backward compatible) or a callback that receives a context with a `seq` builder:

```typescript
backlinks: Links | ((ctx: SeqContext<RegisteredEvents>) => Links)
```

Events that don't need sequences keep their current plain object form. Events that need sequences use the callback:

```typescript
.add("StintBegun_v1", {
  payload: S.Struct({ ... }),
  backlinks: (ctx) => ({
    createdBy: "UserAccountCreated_v1",
    standby: ctx.seq("TrafficCountStandbyReady_v1")
      .to("arrival", "TrafficCountArrivedAtSegment_v1")
      .to("trip", "TrafficCountTripToSegmentStarted_v1")
  })
})
```

### Reading the chain

- `ctx.seq("StandbyReady_v1")` — "my immediate parent is a StandbyReady_v1"
- `.to("arrival", "ArrivedAtSegment_v1")` — "which followed its `arrival` backlink to an ArrivedAtSegment_v1"
- `.to("trip", "TripStarted_v1")` — "which followed its `trip` backlink to a TripStarted_v1"

### Two `.to()` Variants

#### Simple hop
`.to("key", "Target_v1")` — follow a single backlink key on the current head.

#### Walk-through hop (diamond)
`.to("key.childKey", "Target_v1")` — follow a union backlink `key`, then follow `childKey` on whichever variant is reached. TypeScript verifies that **all** variants in the union have `childKey` pointing to `Target_v1`. This allows sequences to walk through unions without narrowing when all branches converge to the same destination.

Example:
```typescript
// ArrivedAtSegment has: segment: ["SegmentCreated_v1", "SegmentFromOSMCreated_v1"]
// Both segment types have: trafficCountModule: "TrafficCountsEnabledInProject_v1"
arrival: ctx.seq("TrafficCountArrivedAtSegment_v1")
  .to("segment.trafficCountModule", "TrafficCountsEnabledInProject_v1")
```

### `seq` Builder Type Mechanics

Each `.to()` call is constrained by the previous step's registered backlinks:

```typescript
interface SeqBuilder<
  Events extends RegisteredEvents,
  Head extends string,             // current position in the chain
  Steps extends readonly string[]  // accumulated steps
> {
  // Simple hop: follow a direct backlink key
  to<
    Key extends keyof Events[Head]["backlinks"] & string,
    Target extends Events[Head]["backlinks"][Key] extends readonly string[]
      ? Events[Head]["backlinks"][Key][number]
      : Events[Head]["backlinks"][Key] & string
  >(
    key: Key,
    target: Target
  ): SeqBuilder<Events, Target, [...Steps, Target]>

  // Walk-through hop: "key.childKey" follows a union then a shared key
  // TypeScript verifies childKey exists on ALL union variants and points to Target
  to<
    DottedKey extends `${string}.${string}`,
    Target extends string
  >(
    key: DottedKey,
    target: Target
  ): SeqBuilder<Events, Target, [...Steps, Target]>
}
```

- `.to("key", "Target")` checks at compile time that `Head` has a backlink named `key` pointing to `Target`.
- `.to("key.childKey", "Target")` checks that `Head` has a union backlink `key`, and that every variant in the union has `childKey` pointing to `Target`.
- If any constraint fails, it's a compile error.
- The builder itself is assignable as a `Seq` value (carries `_tag: "Seq"` and `steps` at runtime). No `.done()` call needed.

## Event Store Append Verification

When appending an event with a `Seq` backlink, the event store verifies the full chain:

1. **Hop 0**: Resolve the referenced event ID. Verify it has the expected tag. (Same as today for plain backlinks.)
2. **Hop 1**: Read the head event's backlink at `key`. Fetch that event. Verify tag matches.
3. **Hop N**: Continue walking backlinks until the chain is exhausted.

For walk-through hops (`key.childKey`): resolve the union backlink at `key`, then follow `childKey` on the resolved event.

If any hop fails (wrong tag, missing event), the append is rejected.

**Performance**: N extra reads per sequence backlink where N = number of `.to()` hops. Sequences are short in practice (2-6 hops). Can be optimized with a single recursive CTE query.

**Storage**: Only the immediate parent ID is stored in the event's backlinks (same as today). The sequence is a schema-level constraint verified at append time. Intermediate ancestor IDs are reachable by traversing the graph.

## Type-Level Impact

Sequences improve `GetFlattenedTransitive` and related types by eliminating union ambiguity along the declared path.

**Today** (plain backlinks, union in the middle):
```typescript
// StintBegun_v1's transitive ancestors:
{
  arrival: EventIdBrand<"StandbyReady_v1">
  segment: EventIdBrand<"SegmentCreated_v1" | "SegmentFromOSMCreated_v1">  // union leaks
  trip: EventIdBrand<"TripStarted_v1">
}
```

**With sequences** (chain narrows through declared path):
```typescript
{
  arrival: EventIdBrand<"StandbyReady_v1">
  trip: EventIdBrand<"TripStarted_v1">  // pinned by sequence
}
```

The sequence constrains the declared path. Sibling backlinks (like `segment`) are unaffected. Command handlers working with `StintBegun_v1` know the exact ancestry along the sequence path without runtime narrowing.

Result: fewer `.narrow()` calls, fewer `catchTag("EventTagMismatchError")` guards, handler code focuses on value-based invariants.

## Backward Compatibility

The `backlinks` field accepts both plain objects and callbacks. Existing event definitions are unchanged — no migration needed. Events opt into the callback form only when they need `ctx.seq()`.

---

## Migration Candidates

### Chain 1: Traffic Count Field Execution

```
FRAssigned → TripToSegmentStarted → ArrivedAtSegment → StandbyReady → StintBegun
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `TrafficCountStandbyReady_v1` | `arrival` | `seq("ArrivedAtSegment").to("trip", "TripToSegmentStarted")` |
| `TrafficCountStintBegun_v1` | `standby` | `seq("StandbyReady").to("arrival", "ArrivedAtSegment").to("trip", "TripToSegmentStarted")` |
| `TrafficCountObservationRecorded_v1` | `stint` | `seq("StintBegun").to("standby", "StandbyReady").to("arrival", "ArrivedAtSegment").to("trip", "TripToSegmentStarted")` |
| `TrafficCountObservationUndone_v1` | `observation` | `seq("ObservationRecorded").to(...)` (full chain) |
| `TrafficCountStintPaused_v1` | `stint` | same as StintBegun's sequence |
| `TrafficCountStintResumed_v1` | `stint` | same as StintBegun's sequence |
| `TrafficCountStintAborted_v1` | `stint` | same as StintBegun's sequence |

### Chain 2: Onboard Survey (Full Provenance)

```
OnboardSurveyAssignmentCreated → AssignmentAssigned → ArrivedAtSurveyStartLocation → VehicleEnteredQueue → VehicleBoardingStarted → VehicleDepartedWithObserverOnboard
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `VehicleEnteredQueue_v1` | `survey` | `seq("ArrivedAtSurveyStartLocation").to("assignedVia", "AssignmentAssigned").to("assignment", "OnboardSurveyAssignmentCreated")` |
| `VehicleBoardingStarted_v1` | `vehicleEntered` | `seq("VehicleEnteredQueue").to("survey", "ArrivedAtSurveyStartLocation").to(...)` |
| `VehicleDepartedFromQueueWithObserverOnboard_v1` | `vehicleBoardingStarted` | full chain to `OnboardSurveyAssignmentCreated` |
| `OnboardSurveyTripEnded_v1` | `vehicleDeparted` | `seq("VehicleDepartedWithObserverOnboard").to(...)` |
| `VehicleStoppedInOnboardSurvey_v1` | `vehicleDeparted` | same |
| `EndOfLineSurveyCompleted_v1` | `tripEnded` | `seq("TripEnded").to("vehicleDeparted", "VehicleDepartedWithObserverOnboard").to(...)` |
| `PassengerBoardedVehicle_v1` | `vehicleBoardingStarted` | sequence through boarding chain |
| `PassengerGroupBoardedVehicle_v1` | `vehicleBoardingStarted` | same |

### Chain 3: Frequency Survey (Full Provenance)

```
FrequencySurveyAssignmentCreated → AssignmentAssigned → ArrivedAtSurveyStartLocation → VehicleEnteredQueue → VehicleBoardingStarted → VehicleDepartedFromQueue
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `VehicleDepartedFromQueue_v1` | `vehicleBoardingStarted` | full chain to `FrequencySurveyAssignmentCreated` |
| `FrequencySurveyCompleted_v1` | `survey` | `seq("ArrivedAtSurveyStartLocation").to("assignedVia", "AssignmentAssigned").to("assignment", "FrequencySurveyAssignmentCreated")` |
| `FrequencySurveyAborted_v1` | `survey` | same |
| `ObservationTimerStarted_v1` | `survey` | same |

### Chain 4: Traffic Count Planning

```
Segment(union) → CoverageSchedule → CoverageSlot → CategoryObservation
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `TrafficCountCoverageSlotDefined_v1` | `coverageSchedule` | `seq("CoverageScheduleCreated").to("segment.trafficCountModule", "TrafficCountsEnabledInProject")` (walk-through) |
| `TrafficCountCategoryObservationRequired_v1` | `coverageSlot` | `seq("CoverageSlotDefined").to("coverageSchedule", "CoverageScheduleCreated").to(...)` |

### Chain 5: Questionnaire Response

```
QuestionnaireCampaignCreated → ZoneCreated → ArrivedAtZone → ResponseStarted → ResponseSubmitted
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `QuestionnaireResponseStarted_v1` | `arrivedAt` | `seq("ArrivedAtQuestionnaireCampaignZone").to("inTransit", "TripToSurveyLocationStarted").to("assignedVia", "AssignmentAssigned").to("assignment", "QuestionnaireSurveyAssignmentCreated")` |
| `QuestionnaireResponseSubmitted_v1` | `response` | `seq("ResponseStarted").to(...)` |
| `QuestionnaireResponseAbandoned_v1` | `response` | same |
| `QuestionnaireResponseSectionEntered_v1` | `response` | same |

### Chain 6: Identification Survey

```
IdentificationSurveyAssignmentCreated → AssignmentAssigned → IdentificationSurveyStarted → observations...
```

| Event | Backlink | Sequence |
|-------|----------|----------|
| `IdentificationSurveyStarted_v1` | `assignedVia` | `seq("AssignmentAssigned").to("assignment", "IdentificationSurveyAssignmentCreated")` |
| All observation events (`NewRouteIdentified*`, `KnownRouteObserved*`, etc.) | `survey` | `seq("IdentificationSurveyStarted").to("assignedVia", "AssignmentAssigned").to("assignment", "IdentificationSurveyAssignmentCreated")` |

### Not Migrating

Events with single-hop backlinks or star patterns (multiple events pointing to a single parent like `terminal: "TerminalAdded_v1"`) don't benefit from sequences. These include:
- All entity lifecycle events (Corrected, Invalidated, Retracted, etc.)
- Configuration events (TimeWindow*, SamplingTarget*, etc.)
- Assignment state events (Discarded, Canceled, MarkedUpForGrabs, etc.)
- Device management events
