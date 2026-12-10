> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-structural-commutativity-catalogue.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Structural Commutativity Catalogue

**Status:** done — commutes field enforced, 42 occurrences

> Complete catalogue of events requiring structural commutativity — backlink paths that must converge to a common ancestor for the event to be semantically coherent. Uses the `{ pathA, pathB }` format with `{ key, narrow }` for union backlinks. Companion to [backlink-naming-and-structural-commutativity.md](./2026-06-30-backlink-naming-and-structural-commutativity.md).

---

## Summary

- **50 events** have structural commutativity requirements (21% of 235 events)
- **8 common ancestors** serve as convergence points
- Enforcement should be on **read and write paths**, plus startup validation
- `performedBy` (via `.addBacklinkToAll()`) has no commutativity — authorization is a command-level precondition

---

## Convergence Ancestors (ranked by frequency)

| Ancestor | Events converging to it | Domain |
|---|---|---|
| `NetworkModelCreated` | 18 events | Trips, terminals, agencies, vehicle types, stop areas, surveys |
| `ProjectCreated` | 12 events | Time windows, modules, assignments, sampling targets |
| `TrafficCountsEnabledInProject` | 6 events | Segments, tags, categories, schedules |
| `OrganizationCreated` | 6 events | Roles, devices, assignees, presets |
| `OnboardSurveyStarted` | 4 events | Post-departure onboard survey chain |
| Survey events (union) | 2 events | Passenger-vehicle boarding |
| `QuestionnaireCampaignCreated` | 2 events | Zone-schema relationships |
| `TrafficCountAssignmentCreated` | 3 events | FR-category-stint relationships |

---

## Full Catalogue with `commutes` Definitions

### Converge to `NetworkModelCreated`

#### 1. `TripAdded`

All four entity backlinks must trace to the same network model. Agency is a union (`AgencyAdded` | `IndependentDriversDesignated`), both of which have `networkModel`.

```typescript
commutes: [
  { pathA: ["originTerminal", "networkModel"], pathB: ["destinationTerminal", "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "AgencyAdded" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "IndependentDriversDesignated" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: ["vehicleType", "networkModel"] },
]
```

#### 2. `TripStopAssociationAsserted`

Trip and stop location must be in the same network.

```typescript
commutes: [
  { pathA: ["trip", "originTerminal", "networkModel"], pathB: ["stopLocation", "stopArea", "networkModel"] },
]
```

#### 3. `TripStopAssociationFlagged`

Same as above.

```typescript
commutes: [
  { pathA: ["trip", "originTerminal", "networkModel"], pathB: ["stopLocation", "stopArea", "networkModel"] },
]
```

#### 4. `FlaggedTripStopAssociationResolvedManually`

The flag and the assertion must address the same trip-stop pair. Both trace through trip and stopLocation to `NetworkModelCreated`.

```typescript
commutes: [
  { pathA: ["flag", "trip"], pathB: ["assertion", "trip"] },
  { pathA: ["flag", "stopLocation"], pathB: ["assertion", "stopLocation"] },
]
```

Note: this is identity commutativity (same event, not same ancestor) — both paths must resolve to the **same** trip event and the **same** stopLocation event.

#### 5. `NewRouteIdentifiedWithKnownEndpoints`

Four entities in same network. Agency is a union.

```typescript
commutes: [
  { pathA: ["originTerminal", "networkModel"], pathB: ["destinationTerminal", "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "AgencyAdded" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "IndependentDriversDesignated" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: ["vehicleType", "networkModel"] },
]
```

#### 6. `NewRouteIdentifiedWithKnownOrigin`

```typescript
commutes: [
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "AgencyAdded" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "IndependentDriversDesignated" }, "networkModel"] },
  { pathA: ["originTerminal", "networkModel"], pathB: ["vehicleType", "networkModel"] },
]
```

#### 7. `NewRouteIdentifiedWithKnownDestination`

```typescript
commutes: [
  { pathA: ["destinationTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "AgencyAdded" }, "networkModel"] },
  { pathA: ["destinationTerminal", "networkModel"], pathB: [{ key: "agency", narrow: "IndependentDriversDesignated" }, "networkModel"] },
  { pathA: ["destinationTerminal", "networkModel"], pathB: ["vehicleType", "networkModel"] },
]
```

#### 8. `NewRouteIdentifiedWithRawEndpoints`

```typescript
commutes: [
  { pathA: [{ key: "agency", narrow: "AgencyAdded" }, "networkModel"], pathB: ["vehicleType", "networkModel"] },
  { pathA: [{ key: "agency", narrow: "IndependentDriversDesignated" }, "networkModel"], pathB: ["vehicleType", "networkModel"] },
]
```

#### 9. `IdentificationSurveyAssignmentCreated`

Terminal must be in the project's network.

```typescript
commutes: [
  { pathA: ["terminal", "networkModel"], pathB: ["project", "network"] },
]
```

#### 10. `ArrivedAtTerminal`

Terminal must be relevant to the assignment's network.

```typescript
commutes: [
  { pathA: ["terminal", "networkModel"], pathB: ["inTransit", { key: "assignedVia", narrow: "AssignmentAssigned" }, { key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "network"] },
  { pathA: ["terminal", "networkModel"], pathB: ["inTransit", { key: "assignedVia", narrow: "AssignmentSelfAssigned" }, { key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "network"] },
]
```

#### 11. `TerminalConfirmedInIdentificationSurvey`

Survey, terminal, and arrival must all describe the same physical observation in the same network.

```typescript
commutes: [
  { pathA: ["terminal", "networkModel"], pathB: ["survey", { key: "assignedVia", narrow: "AssignmentAssigned" }, { key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "network"] },
  { pathA: ["terminal", "networkModel"], pathB: ["survey", { key: "assignedVia", narrow: "AssignmentSelfAssigned" }, { key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "network"] },
  { pathA: ["arrivedAt", "terminal"], pathB: ["terminal"] },  // identity — arrived at the same terminal being confirmed
]
```

#### 12. `OnboardSurveyReassignedToTrip`

Survey's trip and new trip must be in the same network.

```typescript
commutes: [
  { pathA: ["survey", "trip", "originTerminal", "networkModel"], pathB: ["newTrip", "originTerminal", "networkModel"] },
]
```

#### 13. `TripTraceSetFromSurvey`

Survey trace and trip in the same network.

```typescript
commutes: [
  { pathA: ["surveyTrace", "surveyAccepted", "surveyStarted", "trip", "originTerminal", "networkModel"], pathB: ["trip", "originTerminal", "networkModel"] },
]
```

#### 14. `EvidenceFromSurveyDataAttached`

Edit and survey in the same network. Both `edit` and `survey` are large unions. All network model edit events trace to `NetworkModelCreated` through various paths (e.g., `TerminalAdded` → `networkModel`, `TripAdded` → `originTerminal` → `networkModel`). All survey types trace through `trip` → `originTerminal` → `networkModel` (or `terminal` → `networkModel` for identification).

The commutativity rules would need narrow steps for each combination of edit variant × survey variant. Given the 29-element edit union and 3-element survey union, this produces many rules. The `convergesTo` shorthand handles this:

```typescript
commutes: [
  { convergesTo: "NetworkModelCreated", via: ["edit", "survey"] },
]
```

This says: "walk any path from `edit` and any path from `survey` until reaching a `NetworkModelCreated` event. Both must reach the **same** one." See [backlink-naming-and-structural-commutativity.md](./2026-06-30-backlink-naming-and-structural-commutativity.md) Section 2 for the `convergesTo` type definition.

#### 15. `FrequencySurveyDurationOverriddenForTrip`

Module's project network must contain the trip.

```typescript
commutes: [
  { pathA: ["module", "project", "network"], pathB: ["trip", "originTerminal", "networkModel"] },
]
```

#### 16–17. `TripSamplingTargetOverrideIncreased` / `Decreased`

Sampling target's project network must contain the trip.

```typescript
commutes: [
  { pathA: ["samplingTarget", { key: "module", narrow: "OnboardSurveysEnabledInProject" }, "project", "network"], pathB: ["trip", "originTerminal", "networkModel"] },
  { pathA: ["samplingTarget", { key: "module", narrow: "FrequencySurveysEnabledInProject" }, "project", "network"], pathB: ["trip", "originTerminal", "networkModel"] },
  { pathA: ["samplingTarget", { key: "module", narrow: "IdentificationSurveysEnabledInProject" }, "project", "network"], pathB: ["trip", "originTerminal", "networkModel"] },
]
```

#### 18. `SectionCountAssignmentCreated`

Segment must be in the project's TC module.

```typescript
commutes: [
  { pathA: [{ key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule", "project"], pathB: ["project"] },
  { pathA: [{ key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule", "project"], pathB: ["project"] },
]
```

---

### Converge to `ProjectCreated`

#### 19. `SamplingTargetSet`

Module and time window in the same project. Module is a 3-way union.

```typescript
commutes: [
  { pathA: [{ key: "module", narrow: "OnboardSurveysEnabledInProject" }, "project"], pathB: ["timeWindow", "project"] },
  { pathA: [{ key: "module", narrow: "FrequencySurveysEnabledInProject" }, "project"], pathB: ["timeWindow", "project"] },
  { pathA: [{ key: "module", narrow: "IdentificationSurveysEnabledInProject" }, "project"], pathB: ["timeWindow", "project"] },
]
```

#### 20. `OnboardSurveyAssignmentCreated`

Trip's network must be the project's network. Time window must be in the project.

```typescript
commutes: [
  { pathA: ["trip", "originTerminal", "networkModel"], pathB: ["project", "network"] },
  { pathA: ["timeWindow", "project"], pathB: ["project"] },
]
```

#### 21. `FrequencySurveyAssignmentCreated`

Same as onboard.

```typescript
commutes: [
  { pathA: ["trip", "originTerminal", "networkModel"], pathB: ["project", "network"] },
  { pathA: ["timeWindow", "project"], pathB: ["project"] },
]
```

#### 22. `QuestionnaireSurveyAssignmentCreated`

Zone must be in a campaign within the project.

```typescript
commutes: [
  { pathA: ["zone", "campaign", "questionnaireModule", "project"], pathB: ["project"] },
]
```

#### 23. `ArrivedAtQuestionnaireCampaignZone`

Zone's project must match the assignment's project.

```typescript
commutes: [
  { pathA: ["zone", "campaign", "questionnaireModule", "project"], pathB: ["inTransit", { key: "assignedVia", narrow: "AssignmentAssigned" }, { key: "assignment", narrow: "QuestionnaireSurveyAssignmentCreated" }, "project"] },
  { pathA: ["zone", "campaign", "questionnaireModule", "project"], pathB: ["inTransit", { key: "assignedVia", narrow: "AssignmentSelfAssigned" }, { key: "assignment", narrow: "QuestionnaireSurveyAssignmentCreated" }, "project"] },
]
```

#### 24. `TrafficCountFieldResearcherAssigned`

FR's project role must be in the assignment's project.

```typescript
commutes: [
  { pathA: ["assignment", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule", "project"], pathB: ["fieldResearcher", "project"] },
  { pathA: ["assignment", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule", "project"], pathB: ["fieldResearcher", "project"] },
]
```

---

### Converge to `TrafficCountsEnabledInProject`

#### 25. `TrafficCountCategoryObservationRequired`

Coverage slot and category in the same TC module. Category is a union.

```typescript
commutes: [
  { pathA: ["coverageSlot", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"], pathB: [{ key: "category", narrow: "TrafficCountCategoryCreated" }, "trafficCountModule"] },
  { pathA: ["coverageSlot", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"], pathB: [{ key: "category", narrow: "TrafficCountCategoryCreated" }, "trafficCountModule"] },
  { pathA: ["coverageSlot", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"], pathB: [{ key: "category", narrow: "TrafficCountCategoryRevised" }, "originalCategory", "trafficCountModule"] },
  { pathA: ["coverageSlot", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"], pathB: [{ key: "category", narrow: "TrafficCountCategoryRevised" }, "originalCategory", "trafficCountModule"] },
]
```

#### 26. `TrafficCountTagAssignedToSegment`

Tag and segment in the same TC module. Segment is a union.

```typescript
commutes: [
  { pathA: ["tag", "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"] },
  { pathA: ["tag", "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"] },
]
```

#### 27. `TrafficCountTagRemovedFromSegment`

Same as above.

```typescript
commutes: [
  { pathA: ["tag", "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"] },
  { pathA: ["tag", "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"] },
]
```

#### 28. `TrafficCountSegmentCoverageScheduleTagOriginRecorded`

Schedule and tag in the same TC module.

```typescript
commutes: [
  { pathA: ["coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"], pathB: ["tag", "trafficCountModule"] },
  { pathA: ["coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"], pathB: ["tag", "trafficCountModule"] },
]
```

#### 29. `TrafficCountArrivedAtSegment`

FR's trip and the segment in the same TC module.

```typescript
commutes: [
  { pathA: ["trip", "frAssignment", "assignment", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentCreated" }, "trafficCountModule"] },
  { pathA: ["trip", "frAssignment", "assignment", "coverageSchedule", { key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"], pathB: [{ key: "segment", narrow: "TrafficCountSegmentFromOSMCreated" }, "trafficCountModule"] },
]
```

---

### Converge to `TrafficCountAssignmentCreated`

#### 30. `TrafficCountStintBegun`

Standby (via arrival → trip → frAssignment → assignment) and slotAttachment (→ assignment) must trace to the same assignment.

```typescript
commutes: [
  { pathA: ["standby", "arrival", "trip", "frAssignment", "assignment"], pathB: ["slotAttachment", "assignment"] },
]
```

#### 31. `TrafficCountCategoryAssignedToFieldResearcher`

FR assignment and category observation must trace to the same assignment.

```typescript
commutes: [
  { pathA: ["frAssignment", "assignment"], pathB: ["categoryObservation", "coverageSlot", "coverageSchedule"] },
]
```

Note: convergence is at the `TrafficCountSegmentCoverageScheduleCreated` level — both the assignment and the category observation's slot must be under the same schedule. The assignment itself backlinks to the schedule via `coverageSchedule`.

#### 32. `TrafficCountCategoryReassignedToFieldResearcher`

Previous and new FR assignments must be for the same TC assignment.

```typescript
commutes: [
  { pathA: ["previousAssignment", "frAssignment", "assignment"], pathB: ["newFrAssignment", "assignment"] },
]
```

#### 33. `TrafficCountObservationRecorded`

Category assignment and stint must trace to the same FR assignment.

```typescript
commutes: [
  { pathA: ["categoryAssignment", "frAssignment"], pathB: ["stint", "standby", "arrival", "trip", "frAssignment"] },
]
```

---

### Converge to `TrafficCountCoverageScheduleCreated`

#### 34. `TrafficCountCoverageSlotAttachedToAssignment`

Assignment and slot must be under the same schedule.

```typescript
commutes: [
  { pathA: ["assignment", "coverageSchedule"], pathB: ["coverageSlot", "coverageSchedule"] },
]
```

---

### Converge to `OrganizationCreated`

#### 35. `ProjectRoleAssignedToOrganizationMember`

Project's org must match member's org.

```typescript
commutes: [
  { pathA: ["project", "organization"], pathB: ["member", "organization"] },
]
```

#### 36. `PlannedMemberFulfilled`

Planned member's org must match fulfilling member's org.

```typescript
commutes: [
  { pathA: ["plannedMember", "project", "organization"], pathB: ["member", "organization"] },
]
```

#### 37. `MobileDeviceAssignedToOrganizationMember`

Device's org must match member's org.

```typescript
commutes: [
  { pathA: ["device", "organization"], pathB: ["member", "organization"] },
]
```

#### 38. `AssignmentAssigned`

Assignment's org must match assignee's org. Assignment is a 5-way union — all variants have a `project` backlink.

```typescript
commutes: [
  { pathA: [{ key: "assignment", narrow: "OnboardSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "FrequencySurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "QuestionnaireSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "SectionCountAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
]
```

#### 39. `AssignmentSelfAssigned`

Same as above.

```typescript
commutes: [
  { pathA: [{ key: "assignment", narrow: "OnboardSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "FrequencySurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "IdentificationSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "QuestionnaireSurveyAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
  { pathA: [{ key: "assignment", narrow: "SectionCountAssignmentCreated" }, "project", "organization"], pathB: ["assignee", "organization"] },
]
```

#### 40–41. `QuestionnaireCampaignSchemaSetFromPreset` / `OrgQuestionnaireSchemaPresetVersionPublishedFromCampaignSchema`

**Borderline** — could become transient if cross-org public presets are supported.

```typescript
// QuestionnaireCampaignSchemaSetFromPreset
commutes: [
  { pathA: ["campaign", "questionnaireModule", "project", "organization"], pathB: ["presetVersion", "preset", "organization"] },
]

// OrgQuestionnaireSchemaPresetVersionPublishedFromCampaignSchema
commutes: [
  { pathA: ["preset", "organization"], pathB: ["sourceSchema", "campaign", "questionnaireModule", "project", "organization"] },
]
```

---

### Converge to `OnboardSurveyStarted`

#### 42. `OnboardSurveyTripEnded`

Vehicle departure must trace to the same survey. `vehicleDeparted` → `vehicleBoardingStarted` → `vehicleEntered` → `survey` (union, narrow to `OnboardSurveyStarted`).

```typescript
commutes: [
  { pathA: ["survey"], pathB: ["vehicleDeparted", "vehicleBoardingStarted", "vehicleEntered", { key: "survey", narrow: "OnboardSurveyStarted" }] },
]
```

#### 43. `VehicleStoppedInOnboardSurvey`

Same pattern.

```typescript
commutes: [
  { pathA: ["survey"], pathB: ["vehicleDeparted", "vehicleBoardingStarted", "vehicleEntered", { key: "survey", narrow: "OnboardSurveyStarted" }] },
]
```

#### 44. `EndOfLineSurveyCompleted`

Trip ended must be for the same survey.

```typescript
commutes: [
  { pathA: ["survey"], pathB: ["tripEnded", "survey"] },
]
```

#### 45. `OnboardSurveyFlaggedForReview`

Same as above.

```typescript
commutes: [
  { pathA: ["survey"], pathB: ["tripEnded", "survey"] },
]
```

---

### Converge to survey event (union: OnboardSurveyStarted | FrequencySurveyStarted)

#### 46. `PassengerBoardedVehicle`

Passenger and vehicle at the same survey queue.

```typescript
commutes: [
  { pathA: ["passengerArrived", "survey"], pathB: ["vehicleBoardingStarted", "vehicleEntered", "survey"] },
]
```

Note: both `passengerArrived.survey` and `vehicleEntered.survey` are unions (`OnboardSurveyStarted | FrequencySurveyStarted`). The rule requires they resolve to the **same event ID** regardless of variant — both must be the same survey session.

#### 47. `PassengerGroupBoardedVehicle`

Same pattern.

```typescript
commutes: [
  { pathA: ["groupArrived", "survey"], pathB: ["vehicleBoardingStarted", "vehicleEntered", "survey"] },
]
```

---

### Converge to `QuestionnaireCampaignCreated`

#### 48. `QuestionnaireResponseStarted`

Arrived-at zone and schema version must be from the same campaign.

```typescript
commutes: [
  { pathA: ["arrivedAt", "zone", "campaign"], pathB: ["schemaVersion", "campaign"] },
]
```

#### 49. `QuestionnaireResponseRejected`

Zone and schema version from the same campaign.

```typescript
commutes: [
  { pathA: ["zone", "campaign"], pathB: ["schemaVersion", "campaign"] },
]
```

---

### Cross-entity convergence

#### 50. `SurveyLinkedToAssignment`

Complex — both `survey` and `assignment` are unions. The convergence ancestor depends on the survey type:
- Onboard/Frequency surveys: both trace through `trip` → `TripAdded`
- Identification surveys: both trace through the assignment chain

```typescript
commutes: [
  // Onboard survey linked to onboard assignment — both must reference the same trip
  {
    pathA: [{ key: "survey", narrow: "OnboardSurveyStarted" }, "trip"],
    pathB: [{ key: "assignment", narrow: "AssignmentAssigned" }, { key: "assignment", narrow: "OnboardSurveyAssignmentCreated" }, "trip"],
  },
  {
    pathA: [{ key: "survey", narrow: "FrequencySurveyStarted" }, "trip"],
    pathB: [{ key: "assignment", narrow: "AssignmentAssigned" }, { key: "assignment", narrow: "FrequencySurveyAssignmentCreated" }, "trip"],
  },
  // Self-assigned variants
  {
    pathA: [{ key: "survey", narrow: "OnboardSurveyStarted" }, "trip"],
    pathB: [{ key: "assignment", narrow: "AssignmentSelfAssigned" }, { key: "assignment", narrow: "OnboardSurveyAssignmentCreated" }, "trip"],
  },
  {
    pathA: [{ key: "survey", narrow: "FrequencySurveyStarted" }, "trip"],
    pathB: [{ key: "assignment", narrow: "AssignmentSelfAssigned" }, { key: "assignment", narrow: "FrequencySurveyAssignmentCreated" }, "trip"],
  },
  // Identification — survey traces through its own assignedVia, must match the assignment
  {
    pathA: [{ key: "survey", narrow: "IdentificationSurveyStarted" }, { key: "assignedVia", narrow: "AssignmentAssigned" }],
    pathB: [{ key: "assignment", narrow: "AssignmentAssigned" }],
  },
  {
    pathA: [{ key: "survey", narrow: "IdentificationSurveyStarted" }, { key: "assignedVia", narrow: "AssignmentSelfAssigned" }],
    pathB: [{ key: "assignment", narrow: "AssignmentSelfAssigned" }],
  },
]
```

---

## Transient Commutativity (Governance — NOT listed above)

**`performedBy`**: Superseded by the single `performedBy` backlink added via `.addBacklinkToAll()`. Since `performedBy` is the only user backlink and there's no second backlink to commute with, no commutativity question arises. Authorization is a command-level precondition.

**`ProjectCreated`'s `network` + `organization`**: Transient. A project studying a shared network model across organizations is conceivable — the project's meaning is "study this network," and organizational ownership is governance, not semantics.

---

## Observations

### Path depth varies significantly

Some commutes rules are shallow (1–2 hops): `["project", "organization"]` vs `["member", "organization"]`.

Others are deep (5–6 hops): `["trip", "frAssignment", "assignment", "coverageSchedule", "segment", "trafficCountModule"]`. Deep paths are slower to verify but are structurally necessary.

### Union backlinks multiply rules

The `AssignmentAssigned` event has a 5-way union for `assignment`, producing 5 rules just for org convergence. The `EvidenceFromSurveyDataAttached` event has a 29-way × 3-way union combination — too many for explicit enumeration.

This is addressed by the `convergesTo` shorthand: `{ convergesTo: "NetworkModelCreated", via: ["edit", "survey"] }` — walks any path to reach a named ancestor type without enumerating variants. See the `EvidenceFromSurveyDataAttached` entry (#14) for usage.

### Enforcement note

Structural commutativity should be enforced:
- **On write** — at append time, the event store walks the backlink paths and verifies convergence
- **On read** — when hydrating events, the store can verify structural integrity
- **On startup** — the store scans existing data to ensure all structural commutativity constraints hold

This is deferred to implementation. The catalogue serves as the specification for which events need which convergence checks.
