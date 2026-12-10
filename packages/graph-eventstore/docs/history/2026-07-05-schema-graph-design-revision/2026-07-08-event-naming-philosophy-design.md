> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-08-event-naming-philosophy-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Naming Philosophy — Design

**Status:** superseded by [2026-10-09-network-domain-design.md](../2026-10-09-network-domain-design.md) — verbs landed but canonical doc is later network-domain-design

> Outcome of a brainstorming session on event naming (2026-07-09). Establishes verb taxonomy, documents all renames and structural changes, and captures the reasoning — including approaches explored and rejected.

---

## Part 1: Verb Taxonomy

### Entry Into the Network Model

Entities enter the network model through deliberate editorial action:

| Family | Verb | Meaning | Backlink pattern |
|---|---|---|---|
| **Documentation** | `Documented` | Entity deliberately added to the model — from desk research, admin action, or analyst processing a field observation | → network model directly, optionally → identification observation |

### Epistemic Verbs for Knowledge Refinement

| Verb | Meaning |
|---|---|
| `NameCorrected` | Name/metadata was wrong, now fixed |
| `BoundaryCorrected` | Spatial definition changed (requires evidence backlink) |
| `EvidenceAttached` | Supporting material linked (URLs, photos, documents) |

### Exit Verbs — Why an Entity Leaves the Model

Each exit verb describes the real-world reason, not a model-centric status change:

| Verb | Meaning | Applies to |
|---|---|---|
| `Disproved` | Bad intel — entity never existed | Terminal, Route |
| `CeasedOperating` | Was real, stopped operating | Terminal, Route, Agency, StopArea |
| `Absorbed` | Merged into another entity (backlink to absorbing entity) | Terminal only |

### What Was Removed

The following exit verbs were discussed but not implemented (YAGNI):
- `IdentifiedAsDuplicate` — not meaningful for any entity type. Terminals get absorbed; agencies/vehicle types can just be left or deleted; routes are identified by their attributes so can't be duplicated; stop areas are spatially exclusive.
- `Descoped` — deferred. No current need to mark entities as "real but out of scope."
- `Disproved` for Agency, VehicleType, StopArea — removed. Only Terminal and Route get disproved.

### Confidence as Projection, Not Event

`ConfirmationStatusChanged` is removed for all network model entities. Confidence is derived from the event lineage:

- **Unconfirmed** — only `*Documented`, no survey lineage
- **Field-verified** — a successful survey touches this entity
- **Desk-verified** — `EvidenceAttached` with supporting material

This is more honest: confidence isn't something that "happens" — it's something inferred from what happened.

### Organizational Verbs (Unchanged)

CRUD verbs are appropriate for entities that don't exist independent of the system:

`Created`, `Scheduled`, `Canceled`, `Archived`, `Renamed`, `Assigned`, `Published`

These apply to projects, campaigns, assignments, schedules, traffic count zones.

### Observation Verbs (Unchanged)

Survey observation events describe the phenomenon, not the observer:

`Departed`, `BoardedAtStop`, `AlightedAtStop`, `EnteredQueue`, `StoppedEnRoute`

No "Observed" suffix — the survey context already implies observation.

---

## Part 2: Trip → Route Rename

### Rationale

In the GTFS standard, a **route** represents the service (a named path between terminals operated by an agency), while a **trip** represents an actual dispatched vehicle journey. RouteLab's network model models routes, not trips — a `RouteDocumented` entity represents "there is a service from Terminal A to Terminal B operated by Agency X using vehicle type Y."

The previous naming used `Trip*` for these entities, which conflicted with GTFS terminology and caused confusion with actual trips in the onboard survey domain (where `OnboardSurveyTripEnded` describes a real dispatched trip ending).

### What Changed

All network model entity events renamed from `Trip*` to `Route*`:
- `TripDocumented` → `RouteDocumented`
- `TripNameCorrected` → `RouteNameCorrected`
- `TripDisproved` → `RouteDisproved`
- `TripCeasedOperating` → `RouteCeasedOperating`
- `TripTraceSetManually` → `RouteTraceSetManually`
- `TripTraceSetFromSurvey` → `RouteTraceSetFromSurvey`
- All stop-route associations: `TripStopAssociation*` → `RouteStopAssociation*`
- All sampling overrides: `TripSamplingTargetOverride*` → `RouteSamplingTargetOverride*`
- All identification observations: `TripIdentified*` → `RouteIdentified*`
- Backlink key: `tripAddition` → `routeAddition` throughout
- `OnboardSurveyReassignedToTrip` → `OnboardSurveyReassignedToRoute`

### What Stayed as Trip

Events describing actual dispatched vehicle journeys keep "Trip":
- `OnboardSurveyTripEnded` — the actual observed trip ended
- `TripToSurveyLocationStarted` / `TripToSurveyLocationCanceled` — FR's journey to the survey site
- `TrafficCountTripToSegmentStarted` — FR's journey to a traffic count segment

### Route Identity

Route entity ID = creation event ID (`RouteDocumented`), following the standard pattern.

An earlier iteration considered deterministic IDs derived from immutable identity fields (origin + destination + agency + vehicleType). This was rejected because the route number (operator-assigned identifier) is part of the route's identity and can change via `RouteNameCorrected`. Two routes can share the same origin, destination, agency, and vehicle type but differ by route number. De-duplication is handled by the analyst during identification observation processing, not automatically by the projector.

### Return Route

An earlier iteration proposed a `ReturnRouteAssumed` event for inferred return routes. This was removed — the relationship between a route and its return route is a projector concern. The projector pairs routes by matching origin↔destination. If the return route should be in the model, the analyst documents it explicitly via `RouteDocumented`.

---

## Part 3: Name Model

### Canonical Name with Language and Type

All entity names across all events carry a language tag:

```typescript
{ name: string, language: string }
```

For terminals and stop areas, the canonical name additionally carries a type:

```typescript
{ name: string, language: string, type: "colloquial" | "official" | "historical" }
```

### Alternative Names (Terminal, StopArea)

- `*AlternativeNameAttached` — adds an alternative name with `{ name, language, type }`
- `*AlternativeNameRemoved` — removes an alternative name

Replaces the previous `nameEn` / `nameLocal` split. Every name has the same structure — the canonical one is the primary reference, alternatives are documented knowledge.

---

## Part 4: Observation-to-Model Pattern

Survey observations and network model changes live in separate DAG layers. Two approaches were considered.

### Approach A (Explored, Rejected): Events Directly Meaningful for the Model

This approach proposed making field observation events directly create or feed into network model entities:

1. **`TerminalDiscovered`** — a separate event when an FR learns a terminal exists during a survey
2. **`RouteObserved`** — the route observation would directly enter the network model
3. **`TerminalObservationAccepted`** — analyst accepts a discovery, creating the terminal in the model

**Why it was rejected:**

1. **Not faithful to the field experience.** The FR does not discover a terminal and then identify a route in two separate steps. It is one act: the FR observes a vehicle departing to a destination they haven't seen before. The route identification *is* the terminal discovery.

2. **Domain experts don't want implicit model changes.** Learning about a terminal through a route observation is not proof that the terminal exists with that name. To the domain experts, a terminal entering the network model is a deliberate editorial action.

3. **Projection complexity.** Deferring materialization until terminals are accepted adds complexity for a scenario the domain experts don't consider meaningful.

4. **The processing is inherently manual.** Domain experts rely on manual processing of identification survey observations. The system can surface undocumented terminals and do string distance matching, but the editorial judgment is human work.

### Approach B (Adopted): Observations as Raw Data, Model Changes as Editorial Acts

The adopted approach keeps field observations strictly as raw data. Network model changes are always deliberate editorial actions.

#### Observation DAG (DataCollection)

- `RouteIdentified` (variants by endpoint knowledge) → raw observation, does not change the network model
- Variants: `RouteIdentified`, `RouteIdentifiedToUndocumentedDestination`, `RouteIdentifiedFromUndocumentedOrigin`, `RouteIdentifiedWithUndocumentedEndpoints`

#### Processing Pipeline

1. Analyst links observations to terminals
2. Analyst adds route: `RouteDocumented` with backlink to observation
3. Analyst optionally documents the return route as a separate `RouteDocumented`

---

## Part 5: Frequency Observation Renames

### Rationale

The frequency survey workflow changed: an FR is stationed at a terminal and observes departures for multiple routes simultaneously. Previously, one frequency survey = one route. Now, a session is scheduled at a terminal level, and route-level observations happen within that session.

### What Changed

| Old | New | Reason |
|---|---|---|
| `FrequencySurveyScheduled` | `FrequencyObservationSessionScheduled` | Now targets a terminal, not a route. Session-level scheduling. |
| `FrequencySurveyStarted` | `FrequencyObservationStartedForRoute` | Per-route observation within a terminal session. Subsumes `ObservationTimerStarted`. |
| `ObservationTimerStarted` | *(removed)* | Merged into `FrequencyObservationStartedForRoute` — timer is implicit. |
| `FrequencySurveyCompleted` | `FrequencyObservationCompletedForRoute` | Per-route completion. |
| `FrequencySurveyAborted` | `FrequencyObservationAbortedForRoute` | Per-route abort. |
| `FrequencySurveyAccepted` | `FrequencyObservationForRouteAccepted` | Now backlinks to `surveyCompletion` instead of `surveyStart`. |
| `FrequencySurveyRejected` | `FrequencyObservationForRouteRejected` | Same backlink change. |

### Backlink Changes

- `FrequencyObservationSessionScheduled` now targets a terminal (`targetTerminalAddition`) instead of a route
- `FrequencyObservationStartedForRoute` backlinks to `routeAddition` + `scheduledSurveyAssignment`, with a commute rule ensuring the route's origin terminal matches the session's target terminal
- Acceptance/rejection events now backlink to `surveyCompletion` (the completed observation) instead of `surveyStart`, reflecting that validation is a judgment on completed work

---

## Part 6: FR Role and Assignment Changes

### Rationale

The generic `ProjectRoleAssignedToOrganizationMember` event with a role schema was replaced with explicit role-grant events. This makes each role type a first-class event with its own backlink structure, rather than a generic event with a string role field.

### What Changed

| Old | New |
|---|---|
| `ProjectRoleAssignedToOrganizationMember` | `FieldResearcherRoleGrantedToOrganizationMember` (explicit event per role type) |
| `ScheduledSurveyAssignedToMember` | `ScheduledSurveyAssignedToFR` (makes it clear the assignee is an FR) |

### Backlink Changes

- `ScheduledSurveyAssignedToFR` now requires `assigneeFRRoleGrant` → `FieldResearcherRoleGrantedToOrganizationMember` (instead of `assigneeMembership` → `OrganizationMemberJoined`). The assignment points to the role grant, not the org membership — the role grant already implies org membership.
- `IdentificationSurveyStarted` now requires `fieldResearcherProjectRoleGrant` → `FieldResearcherRoleGrantedToOrganizationMember`

### Onboard Survey Validation Backlink Change

- `OnboardSurveyAccepted` / `OnboardSurveyRejected` now backlink to `surveyCompletion` → `OnboardSurveyTripEnded` instead of `surveyStart` → `OnboardSurveyStarted`. Same pattern as frequency observations — validation is a judgment on completed work.

---

## Part 7: Complete Change Table (Final State)

### Network Model — Terminal

| Original | Final |
|---|---|
| `TerminalAdded` | `TerminalDocumented` |
| `TerminalCorrected` | `TerminalNameCorrected` (scope narrowed to name) |
| *(new)* | `TerminalBoundaryCorrected` (requires evidence backlink) |
| `TerminalConfirmationStatusChanged` | *(removed)* — projected |
| `TerminalInvalidated` | `TerminalDisproved` |
| `TerminalRetracted` | `TerminalCeasedOperating` |
| *(new)* | `TerminalAbsorbed` (backlink to absorbing terminal) |
| *(new)* | `TerminalAlternativeNameAttached` |
| *(new)* | `TerminalAlternativeNameRemoved` |

### Network Model — Route (was Trip)

| Original | Final |
|---|---|
| `TripAdded` | `RouteDocumented` |
| `TripCorrected` | `RouteNameCorrected` |
| `TripConfirmationStatusChanged` | *(removed)* — projected |
| `TripInvalidated` | `RouteDisproved` |
| `TripRetracted` | `RouteCeasedOperating` |
| `TripTraceSetManually` | `RouteTraceSetManually` |
| `TripTraceSetFromSurvey` | `RouteTraceSetFromSurvey` |

### Network Model — Agency

| Original | Final |
|---|---|
| `AgencyAdded` | `AgencyDocumented` |
| `AgencyCorrected` | `AgencyNameCorrected` |
| `AgencyConfirmationStatusChanged` | *(removed)* |
| `AgencyInvalidated` | *(removed)* |
| `AgencyRetracted` | `AgencyCeasedOperating` |

### Network Model — VehicleType

| Original | Final |
|---|---|
| `VehicleTypeAdded` | `VehicleTypeDocumented` |
| `VehicleTypeCorrected` | `VehicleTypeNameCorrected` |
| `VehicleTypeConfirmationStatusChanged` | *(removed)* |
| `VehicleTypeInvalidated` | *(removed)* |
| `VehicleTypeRetracted` | *(removed)* |

### Network Model — StopArea

| Original | Final |
|---|---|
| `StopAreaAdded` | `StopAreaDocumented` |
| `StopAreaCorrected` | `StopAreaNameCorrected` |
| `StopAreaConfirmationStatusChanged` | *(removed)* |
| `StopAreaInvalidated` | *(removed)* |
| `StopAreaRetracted` | `StopAreaCeasedOperating` |
| *(new)* | `StopAreaAlternativeNameAttached` |
| *(new)* | `StopAreaAlternativeNameRemoved` |

### Network Model — StopLocation

| Original | Final |
|---|---|
| `StopLocationAdded` | `StopLocationDocumented` |

### Stop-Route Associations (was Stop-Trip)

| Original | Final |
|---|---|
| `AutomaticStopTripMatchingEnabledInNetworkModel` | `AutomaticStopRouteMatchingEnabledInNetworkModel` |
| `TripStopAssociationAsserted` | `RouteStopAssociationAsserted` |
| `TripStopAssociationFlagged` | `RouteStopAssociationFlagged` |
| `FlaggedTripStopAssociationResolvedManually` | `FlaggedRouteStopAssociationResolvedManually` |
| `FlaggedTripStopAssociationResolvedAutomatically` | `FlaggedRouteStopAssociationResolvedAutomatically` |

### Identification Surveys

| Original | Final |
|---|---|
| `NewRouteIdentifiedWithKnownEndpoints` | `RouteIdentified` |
| `NewRouteIdentifiedWithKnownOrigin` | `RouteIdentifiedToUndocumentedDestination` |
| `NewRouteIdentifiedWithKnownDestination` | `RouteIdentifiedFromUndocumentedOrigin` |
| `NewRouteIdentifiedWithRawEndpoints` | `RouteIdentifiedWithUndocumentedEndpoints` |
| `KnownRouteObservedInSurvey` | `DocumentedRouteObservedInSurvey` |
| `PreviouslyObservedRouteNotFound` | *(removed)* |
| `TerminalConfirmedInIdentificationSurvey` | *(removed)* |
| `FieldResearcherConsultedTransitProfessional` | *(removed)* |

### Frequency Surveys

| Original | Final |
|---|---|
| `FrequencySurveyScheduled` | `FrequencyObservationSessionScheduled` |
| `FrequencySurveyStarted` | `FrequencyObservationStartedForRoute` |
| `ObservationTimerStarted` | *(removed)* — merged into above |
| `FrequencySurveyCompleted` | `FrequencyObservationCompletedForRoute` |
| `FrequencySurveyAborted` | `FrequencyObservationAbortedForRoute` |
| `FrequencySurveyAccepted` | `FrequencyObservationForRouteAccepted` |
| `FrequencySurveyRejected` | `FrequencyObservationForRouteRejected` |

### Onboard Surveys

| Original | Final |
|---|---|
| `VehicleStoppedInOnboardSurvey` | `VehicleStoppedEnRoute` |
| `VehicleContinuedTripInOnboardSurvey` | `VehicleContinuedEnRoute` |
| `OnboardPassengerCountCorrectedInSurvey` | `ObservedPassengerCountCorrected` |
| `OnboardSurveyReassignedToTrip` | `OnboardSurveyReassignedToRoute` |

### Sampling

| Original | Final |
|---|---|
| `TripSamplingTargetOverrideIncreased` | `RouteSamplingTargetOverrideIncreased` |
| `TripSamplingTargetOverrideDecreased` | `RouteSamplingTargetOverrideDecreased` |
| `TripSamplingTargetOverrideRemoved` | `RouteSamplingTargetOverrideRemoved` |

### Project Management

| Original | Final |
|---|---|
| `ProjectNameUpdated` | `ProjectRenamed` |
| `ScheduledSurveyMarkedUpForGrabs` | `ScheduledSurveyOpenedForSelfAssignment` |
| `ScheduledSurveyAssignedToMember` | `ScheduledSurveyAssignedToFR` |
| `ProjectRoleAssignedToOrganizationMember` | `FieldResearcherDesignatedOnProject` |
| `ProjectRoleAssignedToPlannedMember` | `FieldResearcherPlannedOnProject` |
| `ProjectRoleRevokedFromOrganizationMember` + `ProjectRoleRevokedFromPlannedMember` | `FieldResearcherRemovedFromProject` (single event, union backlink) |
| `ProjectTeamMemberPlanned` | *(removed)* — superseded by `FieldResearcherPlannedOnProject` |
| `PlannedMemberFulfilled` | *(removed)* — fulfillment is implicit: `FieldResearcherDesignatedOnProject` with `designatedBy` → `FieldResearcherPlannedOnProject` |

### Backlink Renames

| Original key | Final key |
|---|---|
| `assigneeFRRoleGrant` | `fieldResearcherDesignation` |
| `fieldResearcherProjectRoleGrant` | `fieldResearcherDesignation` |
| `roleAssignment` (on FR-related events) | `fieldResearcherDesignation` |

---

## Part 8: Project Access and Role Model

### Access Tiers

RouteLab follows a tiered access model inspired by Atlassian/GitLab patterns:

| Person | Scope | Access | Event |
|---|---|---|---|
| Core team (data manager, supervisor) | Org-wide | Full read/write on all projects | Org membership (via BetterAuth) |
| Field researcher | Project-scoped | Survey actions + limited reads | `FieldResearcherDesignatedOnProject` |
| External viewer (city official, donor) | Project-scoped | Read-only on specific project | `ProjectObserverDesignatedOnProject` *(future)* |

### The `[Role]DesignatedOnProject` Pattern

Each project role gets its own event type. This scales naturally:

- `FieldResearcherDesignatedOnProject` — can do surveys (implemented)
- `ProjectObserverDesignatedOnProject` — read-only access (future)
- `SupervisorDesignatedOnProject` — if supervision is ever project-scoped (future)
- `[Role]RemovedFromProject` — revocation, with union backlink to the designation

Each designation event backlinks to: `projectCreation` + `userAccountCreation` + `designatedBy` (union of actor or plan).

### Why FRs Don't Need Org Membership

Field researchers are project-scoped workers, potentially external. The domain experts think of them as employees on a specific project, not org members. Forcing FRs through org membership was a technical artifact of using BetterAuth's invitation machinery, not a domain concept.

The `FieldResearcherDesignatedOnProject` event backlinks directly to `UserAccountCreated` and `ProjectCreated` — no org membership in the chain. Authorization traces through the project, not the org.

### Planning (Pre-Signup Designation)

When an FR doesn't have an account yet:

1. `FieldResearcherPlannedOnProject` — carries `email` in payload, backlinks to project + actor
2. System sends invitation / onboarding email (infrastructure concern, not an event)
3. Person creates account → `FieldResearcherDesignatedOnProject` with `designatedBy` → `FieldResearcherPlannedOnProject`

The `designatedBy` backlink is a union:
- `UserAccountCreated` → manual designation by an actor
- `FieldResearcherPlannedOnProject` → automatic fulfillment from a plan

This replaces the previous `ProjectTeamMemberPlanned` → `PlannedMemberFulfilled` → `ProjectRoleAssigned*` chain with a simpler two-event lifecycle.

---

## Part 9: Design Decisions

### Why Not `FieldVerified` / `DeskVerified`?

Verification is not a deliberate act — it's a consequence of other events happening. A terminal becomes field-verified because a successful identification survey was conducted there. A route becomes field-verified because a successful onboard survey completed. Making verification a projection over the event graph is more honest than recording it as a separate event.

### Why `CeasedOperating` Instead of `Retracted`?

`Retracted` is model-centric ("removed from our model"). `CeasedOperating` is domain-centric ("stopped operating in the real world"). The verb describes what happened in reality, not what we did to our data.

### Why Observation-to-Model Separation?

Separating observation events from model events reflects the real workflow: FRs collect observations, then an analyst reviews and processes them before entities enter the network model. The processing is inherently manual — the system surfaces candidates, but the editorial judgment is human work.

### Why `TerminalBoundaryCorrected` as a Separate Event?

A terminal's spatial boundary is closer to its identity than its name. Changing it has significant downstream implications and should be backed by evidence. Simple name corrections don't require the same rigor.

### Why Canonical + Alternative Names?

The previous `nameEn` / `nameLocal` split was a false dichotomy. Terminals are known by multiple names across languages and contexts (official, colloquial, historical). A canonical name with language/type plus attachable alternatives reflects this reality.

### Why `RouteDocumented` (Not `RouteHypothesized`)?

Any route in the model is technically a hypothesis until observed. But encoding confidence into the event name would violate the principle that confidence is a projection concern. `Documented` describes the act honestly — someone documented this route in the model. The projector derives whether it's confirmed from the event lineage.

### Why Explicit FR Role Grant Events?

The generic `ProjectRoleAssignedToOrganizationMember` with a role string field collapsed all role types into one event. Explicit events like `FieldResearcherRoleGrantedToOrganizationMember` give each role type its own backlink structure and make the DAG more honest about what happened. Future role types get their own events rather than string values.

### Why Validation Events Backlink to Completion (Not Start)?

`OnboardSurveyAccepted` and `FrequencyObservationForRouteAccepted` now backlink to the completion event (`OnboardSurveyTripEnded`, `FrequencyObservationCompletedForRoute`) instead of the start event. This is more accurate — you validate completed work, not the act of starting.
