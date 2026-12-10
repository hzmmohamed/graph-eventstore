> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-invariant-naming-and-semantics.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Invariant Naming and Semantics — Analysis (WIP)

**Status:** done — renamed to Precondition terminology in code

> The current invariant names describe checks, not invariants. This document analyzes the gap and explores what an invariant actually means in DDD and in the context of command-driven event sourcing.

---

## 1. The Naming Problem

### Current names describe checks

| Current Name | What It Actually Checks |
|---|---|
| `QuestionnaireCampaignIsNotArchived` | Is the campaign active? |
| `TrafficCountSegmentIsNotArchived` | Is the segment active? |
| `TrafficCountCoverageSlotIsNotCancelled` | Is the slot active? |
| `ProjectNameIsUnique` | Does another project with this name exist? |
| `SingletonModuleNotAlreadyEnabled` | Has this module already been enabled? |
| `SurveyIsAccepted` | Has this survey been accepted? |

These names are **predicates** — boolean conditions that return true or false. They describe the *check*, not the *rule*. The name `QuestionnaireCampaignIsNotArchived` doesn't tell you what can't happen when the campaign is archived. It's a reusable check that 9 different commands happen to use, but the invariant's *meaning* only becomes complete when paired with its command.

### The real invariant is action + precondition

An invariant in DDD is a **rule that must hold for a domain mutation to be valid**. It's not a check in isolation — it's the binding of:

1. **An action** (the command / mutation) — "update the campaign schema"
2. **A precondition** (the check) — "the campaign must be active"

The invariant is: **"A campaign schema can only be updated if the campaign is active."**

Neither half alone is the invariant:
- "The campaign is active" is just a state query
- "Update the campaign schema" is just a command
- Together, they form the rule

### What the naming should express

The invariant name should express the rule, not the check:

| Current Name (check) | True Invariant (action + precondition) |
|---|---|
| `QuestionnaireCampaignIsNotArchived` | "Active campaigns only: schema updates, zone creation, ..." |
| `TrafficCountSegmentIsNotArchived` | "Active segments only: coverage scheduling, buffer editing, archival" |
| `ProjectNameIsUnique` | "Project names must be unique within an organization" |
| `SurveyIsAccepted` | "Map matching requires an accepted survey" |

But this creates a tension: the same check (`campaign is active`) is used by 9 commands with 9 different "actions." The invariant's full meaning is different for each command:
- "Campaign schema can only be updated if the campaign is active"
- "Campaign zones can only be created if the campaign is active"
- "Campaign offline collection can only be enabled if the campaign is active"

The check is shared. The invariant is command-specific.

---

## 2. Full Classification of Existing Invariants

### Shared invariants (used by 2+ commands) — 11 invariants

#### `requireActive` pattern (8 invariants)

These all check "entity is not terminated" — the entity must be in an active lifecycle state.

| Invariant | Precondition | Commands (count) |
|---|---|---|
| `QuestionnaireCampaignIsNotArchived` | Campaign is active (archived count == unarchived count) | 9 commands |
| `QuestionnaireCampaignZoneIsNotArchived` | Zone is active (archived == unarchived) | 6 commands |
| `OrgQuestionnaireSchemaPresetIsNotArchived` | Preset is active (archived == unarchived) | 5 commands |
| `TrafficCountSegmentCoverageScheduleIsNotCancelled` | Schedule is not cancelled | 5 commands |
| `TrafficCountAssignmentIsNotCancelled` | Assignment is not cancelled | 4 commands |
| `TrafficCountCategoryIsNotRetired` | Category is not retired | 3 commands |
| `TrafficCountSegmentIsNotArchived` | Segment is not archived | 3 commands |
| `TrafficCountCoverageSlotIsNotCancelled` | Slot is not cancelled | 3 commands |

These are all the same structural pattern: "the entity must be alive for any of these actions to proceed." The precondition is a **lifecycle guard**.

#### Other patterns (3 invariants)

| Invariant | Pattern | Precondition | Commands (count) |
|---|---|---|---|
| `SingletonModuleNotAlreadyEnabled` | `singleton` | Module not yet enabled in project | 4 (one per module type) |
| `ModuleIsEnabledInProject` | `requireExists` | Module must be enabled before module-specific operations | 5 |
| `TrafficCountAssignmentIsNotPublished` | `requireBalance` | Assignment is in draft state (not published) | 2 |

### Single-use invariants — 15 invariants (used by exactly 1 command)

#### Uniqueness checks (4 invariants)

| Invariant | What It Guards | Command |
|---|---|---|
| `ProjectNameIsUnique` | No duplicate project name in org | `CreateProjectWithNewNetwork` |
| `CampaignNameUniqueInProject` | No duplicate campaign name in project | `CreateQuestionnaireCampaign` |
| `ZoneNameUniqueInCampaign` | No duplicate zone name in campaign | `CreateQuestionnaireCampaignZone` |
| `QuotaCategoryNameUniqueInCampaign` | No duplicate quota category in campaign | `DefineQuestionnaireCampaignQuotaCategory` |

#### Lifecycle state checks (7 invariants)

| Invariant | What It Guards | Command |
|---|---|---|
| `TerminalNotAlreadyInvalidated` | Prevent double-invalidation | `InvalidateTerminal` |
| `AgencyNotAlreadyInvalidated` | Prevent double-invalidation | `InvalidateAgency` |
| `VehicleTypeNotAlreadyInvalidated` | Prevent double-invalidation | `InvalidateVehicleType` |
| `TripNotAlreadyInvalidated` | Prevent double-invalidation | `InvalidateTrip` |
| `StopAreaNotAlreadyInvalidated` | Prevent double-invalidation | `InvalidateStopArea` |
| `ProjectNotArchived` | Project must be active | `UpdateProjectName` |
| `QuestionnaireCampaignQuotaCategoryIsNotArchived` | Quota category must be active | `RenameQuotaCategory` |

#### Survey lifecycle checks (4 invariants)

| Invariant | What It Guards | Command |
|---|---|---|
| `SurveyNotYetValidated` | Survey has no acceptance/rejection | `ReassignSurveyToTrip` |
| `SurveyIsAccepted` | Survey has been accepted | `CompleteMapMatching` |
| `SurveyNotAlreadyMapMatched` | Survey hasn't been map-matched yet | `CompleteMapMatching` |
| `SurveyIsMapMatched` | Survey has been map-matched | `SetTripTraceFromSurvey` |

#### Complex/unique checks (3 invariants)

| Invariant | What It Guards | Command |
|---|---|---|
| `TimeWindowDoesNotOverlap` | No temporal overlap with existing windows | `DefineFieldResearchTimeWindow` |
| `TrafficCountCoverageSlotsBelongToSchedule` | All slots are children of the schedule | `CreateTrafficCountAssignment` |
| `TrafficCountAssignmentIsPublished` | Assignment is published (inverse of IsNotPublished) | `UnpublishTrafficCountAssignment` |

#### Balance check (1 invariant)

| Invariant | What It Guards | Command |
|---|---|---|
| `TrafficCountSegmentCoverageScheduleHasNoActiveSlots` | All slots cancelled before schedule cancellation | `CancelTrafficCountSegmentCoverageSchedule` |

### Unused invariants — 6 invariants (declared but never `.require()`'d)

| Invariant | Likely Reason |
|---|---|
| `TerminalNameIsUnique` | Check performed inline in idempotent `AddOrCorrectTerminal` command |
| `AgencyNameIsUnique` | Same — inline in idempotent command |
| `QuestionnaireNameIsUnique` | Deprecated — questionnaire module redesigned |
| `InfrastructureIsActive` | Superseded by per-entity invalidation checks |
| `TerminalHasNoActiveTrips` | Safety guard not yet wired |
| `_TagNameUniqueInProject` | Prefixed `_` — explicitly unused |

---

## 3. The Semantic Gap

### What an invariant actually is

In DDD, an invariant is a **business rule that constrains domain mutations**. It has two components:

1. **The action(s)** it governs — which commands or mutations it applies to
2. **The precondition** it enforces — what must be true for the action to proceed

The precondition is technically a **projection** — a query over the event history that derives a current state. "Is the campaign archived?" is answered by projecting the balance of `Archived` and `Unarchived` events. "Is the terminal name unique?" is answered by projecting all active terminals and checking for name collisions.

### The precondition is a reachability query

Most preconditions can be expressed as reachability queries on the event graph:

| Precondition type | Reachability query |
|---|---|
| "Entity is active" | No terminating event (Archived/Cancelled/Invalidated) reachable from the creation event |
| "Entity hasn't been X'd yet" | No event of type X reachable from the entity |
| "Prerequisite exists" | At least one event of type Y reachable from the ancestor |
| "Name is unique" | No other event of same type with same payload field value reachable from the same scope ancestor |
| "Paths commute" | Two backlink paths from an event resolve to the same ancestor |
| "Balance is zero" | Count of event type A == count of event type B reachable from the entity |

The **absence** of an event is as meaningful as its presence — "no `CampaignArchived` event exists" is a query about what hasn't happened.

### The invariant = action + precondition + scope

A complete invariant definition would be:

```
Invariant: "Active campaigns only"
  Actions: UpdateCampaignSchema, CreateZone, EnableOfflineCollection, ...
  Precondition: campaign is not archived (archived count == unarchived count)
  Scope: per campaign (scoped to QuestionnaireCampaignCreated)
```

Or for a uniqueness invariant:

```
Invariant: "Unique project names per organization"
  Actions: CreateProjectWithNewNetwork
  Precondition: no other active ProjectCreated with same name under same org
  Scope: per organization (scoped to OrganizationCreated)
```

### Why the current naming is misleading

The current names describe only the precondition: `QuestionnaireCampaignIsNotArchived`. This:
- Sounds like a state assertion, not a business rule
- Doesn't communicate *why* the check exists or *what it protects*
- Is identical whether the invariant guards schema updates, zone creation, or offline toggling
- Encourages thinking of invariants as reusable boolean functions rather than domain rules

---

## 4. What This Means for the API

### The shared check vs. the specific invariant

The analysis reveals a structural pattern:

- The **precondition** (check) is shared — `campaign is active` is used by 9 commands
- The **invariant** (rule) is command-specific — each command has its own reason for requiring an active campaign

This suggests the API should separate the two:

- **Preconditions** are reusable check definitions (what the current `defineInvariant()` / `InvariantBuilder` produces)
- **Invariants** are the binding of a precondition to a command's `.require()` call — the moment of binding is where the invariant's full meaning is created

The precondition is the *mechanism*. The invariant is the *meaning*. The current API conflates them by calling the precondition an "invariant."

### Naming implications

If we rename preconditions to be honest about what they are, and let the invariant meaning emerge at the binding site:

```typescript
// Precondition definition — reusable check
const CampaignIsActive = definePrecondition({
  rule: "requireActive",
  event: "QuestionnaireCampaignCreated",
  terminator: "QuestionnaireCampaignArchived",
  restorer: "QuestionnaireCampaignUnarchived",
})

// Invariant — emerges at the binding site
.require("campaignMustBeActive", CampaignIsActive, {
  code: "INV-QS-001",
  description: "Campaign schema can only be updated while the campaign is active",
  map: (input) => ({ campaignId: input.campaignId })
})
```

The precondition is "campaign is active" — a reusable check. The invariant metadata (code, description) lives at the binding site where the full meaning is known: "schema updates require an active campaign."

This separation means different commands using the same precondition can have different invariant codes and descriptions:
- `UpdateCampaignSchema`: "INV-QS-001: Campaign schema can only be updated while active"
- `CreateZone`: "INV-QS-002: Zones can only be created in active campaigns"
- Both use `CampaignIsActive` precondition, but with different business rule identities

---

## 5. `LineageEventFilter` Is Already the Invariant Engine

### The realization

`LineageEventFilter` already supports:
- **Tag matching** — find events of a specific type
- **`tracesTo`** — scope the query to events that trace to a specific ancestor via backlinks
- **Payload matching via JSON Logic** — filter by payload field values

This means every single-query invariant is expressible as a `LineageEventFilter` + a count assertion. The "invariant templates" (`requireActive`, `unique`, `singleton`, `requireExists`) are just syntactic sugar over one primitive: **filter + count**.

### 23 invariants as filter + count

All of these follow the same shape: construct a `LineageEventFilter`, run it, check the count.

**Count == 0 (thing must not exist):**

```typescript
// "Category is not retired"
.require("categoryActive", (input) => ({
  rule: "count",
  expected: 0,
  filter: makeLineageEventFilter(registry, "TrafficCountCategoryRetired", {
    tracesTo: { TrafficCountCategoryCreated: [input.categoryId] }
  })
}))

// "Terminal name is unique in network model"
.require("nameUnique", (input) => ({
  rule: "count",
  expected: 0,
  filter: makeLineageEventFilter(registry, "TerminalAdded", {
    tracesTo: { NetworkModelCreated: [input.networkId] },
    payloadMatches: { nameEn: input.nameEn }  // JSON Logic
  })
}))

// "Module not already enabled (singleton)"
.require("moduleNotEnabled", (input) => ({
  rule: "count",
  expected: 0,
  filter: makeLineageEventFilter(registry, moduleTypeToEventType(input.moduleType), {
    tracesTo: { ProjectCreated: [input.projectId] }
  })
}))
```

**Count > 0 (thing must exist):**

```typescript
// "Module is enabled in project"
.require("moduleEnabled", (input) => ({
  rule: "count",
  expected: { gt: 0 },
  filter: makeLineageEventFilter(registry, moduleTypeToEventType(input.moduleType), {
    tracesTo: { ProjectCreated: [input.projectId] }
  })
}))
```

No mapping function needed — the `.require()` callback receives `input` directly and constructs the filter inline. No separate invariant object. No `defineInvariant()`. The precondition is the filter itself.

### Uniqueness with lifecycle exclusion

Some uniqueness checks must exclude terminated entities (e.g., "unique name among *active* campaigns, not counting archived ones"). This requires either:

- A single filter that matches active entities only (if `LineageEventFilter` can express "has no descendant of type X"), or
- Two filters: one for matching entities, one for terminated entities, with a subtraction

The current uniqueness invariants handle this with two filters and manual subtraction in the validate effect. The inline API could support this as:

```typescript
.require("nameUnique", (input) => ({
  rule: "count",
  expected: 0,
  filter: makeLineageEventFilter(registry, "QuestionnaireCampaignCreated", {
    tracesTo: { ProjectCreated: [input.projectId] },
    payloadMatches: { name: input.name }
  }),
  unless: makeLineageEventFilter(registry, "QuestionnaireCampaignArchived", {
    tracesTo: { ProjectCreated: [input.projectId] }
  })
}))
```

Where `unless` subtracts matching entities from the main filter results.

### 9 invariants that need more than a single query

These cannot be expressed as a single filter + count:

**Balance checks (7 invariants)** — need two filters and arithmetic:

| Invariant | Filter A | Filter B | Assertion |
|---|---|---|---|
| `QuestionnaireCampaignIsNotArchived` | `CampaignArchived` count | `CampaignUnarchived` count | A == B |
| `QuestionnaireCampaignZoneIsNotArchived` | `ZoneArchived` count | `ZoneUnarchived` count | A == B |
| `QuestionnaireCampaignQuotaCategoryIsNotArchived` | `QuotaCategoryArchived` count | `QuotaCategoryUnarchived` count | A == B |
| `OrgQuestionnaireSchemaPresetIsNotArchived` | `PresetArchived` count | `PresetUnarchived` count | A == B |
| `TrafficCountAssignmentIsNotPublished` | `Published` count | `Unpublished` count | A <= B |
| `TrafficCountAssignmentIsPublished` | `Published` count | `Unpublished` count | A > B |
| `TrafficCountSegmentCoverageScheduleHasNoActiveSlots` | `SlotDefined` count | `SlotCancelled` count | A == B |

These could be expressed as:

```typescript
.require("campaignActive", (input) => ({
  rule: "balance",
  filterA: makeLineageEventFilter(registry, "QuestionnaireCampaignArchived", {
    tracesTo: { QuestionnaireCampaignCreated: [input.campaignId] }
  }),
  filterB: makeLineageEventFilter(registry, "QuestionnaireCampaignUnarchived", {
    tracesTo: { QuestionnaireCampaignCreated: [input.campaignId] }
  }),
  expected: "equal"  // countA == countB means currently active
}))
```

**Complex checks (2 invariants)** — need custom logic:

| Invariant | Why it can't be a filter + count |
|---|---|
| `TimeWindowDoesNotOverlap` | Requires payload extraction (day/time ranges) and temporal overlap comparison across all sibling events |
| `TrafficCountCoverageSlotsBelongToSchedule` | Requires set containment check — "all provided IDs exist in this set" |

These remain as custom validation effects, similar to the current `InvariantBuilder` pattern.

(`UserHasNoActiveSurvey` is also complex — cross-aggregate balance across 3 survey types — but it's already a `UserScopedInvariant` with its own API.)

### The simplified API

With `LineageEventFilter` as the engine, the invariant API collapses to:

| Rule | Inputs | Count |
|---|---|---|
| `count` | 1 filter + expected count (0, >0, ==1) | 23 invariants |
| `balance` | 2 filters + comparison (equal, aGreater, bGreater) | 7 invariants |
| `custom` | arbitrary Effect<boolean> | 2 invariants |

Three primitives cover all 32 invariants. No `defineInvariant()`. No separate invariant objects (except for the 11 shared preconditions, which are just reusable filter-construction functions).

### Shared preconditions become filter factories

For the 11 preconditions shared across multiple commands, the reusable object is just a function that constructs the filter given a scope ID:

```typescript
// Shared precondition — a function, not an object
const campaignIsActive = (campaignId: EventIdBrand<"QuestionnaireCampaignCreated">) => ({
  rule: "balance" as const,
  filterA: makeLineageEventFilter(registry, "QuestionnaireCampaignArchived", {
    tracesTo: { QuestionnaireCampaignCreated: [campaignId] }
  }),
  filterB: makeLineageEventFilter(registry, "QuestionnaireCampaignUnarchived", {
    tracesTo: { QuestionnaireCampaignCreated: [campaignId] }
  }),
  expected: "equal" as const,
})

// Usage in command — no mapping function, just pass the ID
.require("campaignActive", (input) => campaignIsActive(input.campaignId))
```

The "mapping function" disappears — it's absorbed into the precondition function's arguments. The precondition is a plain function, not a builder-produced object.

---

## 6. Open Questions

### Q1. Terminology

Is `definePrecondition` / `precondition` the right term? Or should we keep calling them invariants despite the semantic inaccuracy? Alternatives:
- `precondition` — accurate, aligns with DDD meaning
- `guard` — implies blocking, which is correct
- `check` — simple but generic
- `invariant` — technically incorrect but familiar

### Q2. Invariant metadata (code, name, description)

Where does the business rule metadata live? Options:
- On the `.require()` call — most accurate (the invariant meaning is command-specific)
- On the shared precondition function — less accurate but less verbose for the 11 shared cases
- Both — shared precondition has a generic description, `.require()` can override with command-specific text

### Q3. Error reporting

The structured error needs the invariant metadata (code, description) plus evidence (which events conflicted). If the precondition is just a filter + count, the evidence is the set of matching events. The error can be auto-generated from the filter results without custom error construction.
