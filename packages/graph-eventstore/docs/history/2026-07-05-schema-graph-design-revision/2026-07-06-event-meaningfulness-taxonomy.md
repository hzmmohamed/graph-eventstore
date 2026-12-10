> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-06-event-meaningfulness-taxonomy.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Meaningfulness Taxonomy

**Status:** done — framework adopted; reflected in audit/events.ts

> A precise framework for deciding whether something belongs as an event in the store, derived from the decisions made during the schema graph design revision. Each category is illustrated with real examples from RouteLab.

---

## The Core Test

**An event belongs in the store if and only if it represents a domain-relevant fact that:**

1. **Cannot be fully derived** from other existing events, AND
2. **Would be lost** if the projector were rebuilt with different logic, AND
3. **Represents something that happened** — not something that might happen, should happen, or is merely observed by the system as a side-effect of something else

If all three hold, it's an event. If any fails, it belongs elsewhere (projection, payload, command precondition, or nowhere).

---

## Taxonomy of What Belongs

### Category 1: Actor Actions

A human performed a deliberate action in the domain.

**Test**: Can you point to a real-world person who decided to do this?

**Examples**:
- `TerminalAdded` — a team member added a terminal to the network model
- `OnboardSurveyScheduled` — someone decided a survey should happen on this trip on this date
- `ScheduledSurveyAssignedToMember` — someone assigned a scheduled survey to an FR
- `OnboardSurveyAccepted` — a team member reviewed and accepted a survey

**Why they pass**: Each represents a human decision that the system records. The action would happen (conceptually) even without the software — the software just formalizes it.

### Category 2: Observed Phenomena

Something happened in the real world that the system recorded as a witness.

**Test**: Did something observable happen, independent of the system's decision-making?

**Examples**:
- `VehicleDepartedFromQueue` — a vehicle physically departed
- `VehicleStoppedInOnboardSurvey` — a vehicle physically stopped at a location
- `PassengersBoardedAtStop` — passengers physically boarded
- `UserLocationCaptured` — the FR's device recorded a GPS position

**Why they pass**: The system is a witness, not an actor. The phenomenon happened regardless of whether the system was running. The event records a fact about the physical world.

**Note**: These events typically have no `actorAccountCreation` backlink — they're OBSERVATION events, not ACTOR events. The FR recording the observation is incidental to what happened.

### Category 3: System Determinations That Mutate Visible State

The system computed something that becomes permanent domain state visible to users, and the computation logic could change in future versions.

**Test**: (a) Does the user see this state? (b) Would rebuilding the projector with different logic lose this determination?

**Examples**:
- `QuestionnaireResponseValidatedBySystem` — the system determined a response passes all validation rules. Users see "validated" status. If validation rules change, historical determinations must persist.
- `FlaggedTripStopAssociationResolvedAutomatically` — the system determined a flag is resolved due to network changes. Users see "resolved" status. Historical resolutions must persist.
- `TripStopAssociationFlagged` — the system detected a spatial ambiguity. Users see a flag and must act on it.
- `TrafficCountStintPaused` — the system (or user) paused the stint. The user sees "paused" and must resume.

**Why they pass**: The determination is a permanent state change that users see and act upon. If it lived in a projector, changing the logic would retroactively change historical state — which is unacceptable for determinations that users have already seen and potentially acted upon.

---

## Taxonomy of What Does NOT Belong

### Anti-pattern 1: System Bookkeeping

The system correlates or links entities as an internal housekeeping operation.

**Test**: "Who did this?" → "The system, to maintain referential integrity or correlation."

**Examples removed**:
- `SurveyLinkedToAssignment` — the system linked a survey to its assignment. No human "linked" anything. The relationship is structural → express as a backlink, not a separate event.

**Where it belongs**: As a backlink on the relevant event. Structural relationships are edges in the graph, not nodes.

### Anti-pattern 2: Authorization Distinctions Without Structural Difference

Two events with identical backlinks and payloads that differ only in who performed the action or what permission was checked.

**Test**: If you removed one event type and changed all references to the other, would any downstream logic break (beyond needing to derive the distinction from payload/actor)?

**Examples removed**:
- `AssignmentSelfAssigned` — identical structure to `AssignmentAssigned`. The "self" distinction is derivable from `actor === assignee` in projections.
- `AssignmentOriginRecordedAsExternal` — absorbed into `origin: "PLATFORM" | "EXTERNAL"` payload field on the scheduling event.

**Where it belongs**: Payload discriminator field, or derived in projections from actor identity.

### Anti-pattern 3: Future Intent Without Commitment

Recording that someone intends to do something in the future, without any concrete content or commitment.

**Test**: Does this event have meaningful payload content, or is it just an empty "yes, we plan to" signal?

**Examples removed**:
- `OnboardSurveysEnabledInProject` — empty payload. Records "we intend to do onboard surveys" without committing to any targets, schedules, or configuration.
- `FrequencySurveysEnabledInProject` — same (the `durationSeconds` payload was moved to `FrequencySurveyDefaultDurationUpdated`).
- `QuestionnairesEnabledInProject` — same.
- `TrafficCountsEnabledInProject` — same.
- `IdentificationSurveysEnabledInProject` — same.

**Why they fail**: Intent without content is not a domain fact. "We'll do onboard surveys" is a statement of direction, not something that happened. The first meaningful configuration (setting a sampling target, scheduling a survey) IS the thing that happened — it implicitly enables the module.

**Where it belongs**: Nowhere. The module's existence is derived by projectors from the presence of module-specific events.

**The entity-thinking diagnosis**: These events were holdovers from entity thinking — "create the module entity, then configure it." In entity-less event sourcing, the first meaningful event IS the entity coming into existence.

### Anti-pattern 4: Fully Derivable Facts

The fact can be computed from other existing events without any additional information.

**Test**: Given all other events in the store, can you reconstruct this fact with certainty?

**Examples removed**:
- `QuestionnaireResponseGeofenceViolationDetected` — derivable from `UserLocationCaptured` events during the response window + zone geometry.
- `QuestionnaireResponseSectionEntered` — UI navigation telemetry. Section timing can be computed from timestamps or captured as a stats field on the submission event.

**Where it belongs**: Projector computation. The projector derives the fact at read time.

### Anti-pattern 5: Computed Hints (Non-Committal Suggestions)

The system computed a suggestion or quality assessment that users may or may not act upon, and the computation logic is expected to evolve.

**Test**: (a) Can the user act without this hint? (b) Does the user's action reference this hint structurally?

**Examples removed** (moved to projectors):
- `OnboardSurveyFlaggedForReview` — system quality flags (GPS accuracy, duration, stop patterns). Users accept/reject surveys without referencing the flag. `OnboardSurveyAccepted` backlinks to `surveyStart`, not to the flag.
- `QuestionnaireResponseFlaggedBySystemForManualReview` — same pattern.

**Where it belongs**: Projector-computed hints. The projector evaluates current heuristics and surfaces suggestions. Human validation events (accept/reject) always take precedence — the projector respects them as the final say regardless of what the flagging logic would compute.

**The commitment test**: A flag that creates an unresolvable work item (like `TripStopAssociationFlagged`) IS an event — it's a commitment, not a hint. The user MUST act. A quality flag that the user may ignore is a hint — it's a projector concern.

### Anti-pattern 6: Deprecated/Redundant Events

Events that duplicate functionality provided by another event or have been superseded.

**Examples removed**:
- `QuestionnaireDefinedInProject` — redundant with `QuestionnaireCampaignCreated`. The campaign creation IS the questionnaire definition.

---

## Decision Flowchart

```
Is this a human decision or action?
├── Yes → ACTOR EVENT (Category 1)
└── No
    ├── Did something physically happen that the system witnessed?
    │   ├── Yes → OBSERVATION EVENT (Category 2)
    │   └── No
    │       ├── Did the system determine something that becomes permanent visible state?
    │       │   ├── Yes, and the logic could change → SYSTEM DETERMINATION EVENT (Category 3)
    │       │   └── No
    │       │       ├── Is it derivable from other events?
    │       │       │   ├── Yes → PROJECTOR COMPUTATION (Anti-pattern 4)
    │       │       │   └── No
    │       │       │       ├── Is it a suggestion the user can ignore?
    │       │       │       │   ├── Yes → PROJECTOR HINT (Anti-pattern 5)
    │       │       │       │   └── No
    │       │       │       │       ├── Is it recording intent without content?
    │       │       │       │       │   ├── Yes → REMOVE (Anti-pattern 3)
    │       │       │       │       │   └── No
    │       │       │       │       │       └── Is it system bookkeeping?
    │       │       │       │       │           ├── Yes → BACKLINK (Anti-pattern 1)
    │       │       │       │       │           └── No → Probably an event. Verify with the three tests.
```

---

## The Three Layers

| Layer | What it holds | Temporal nature | Mutable? |
|---|---|---|---|
| **Event Store** | Facts that happened (Categories 1-3) | Permanent, append-only | Never |
| **Commands** | Authorization checks, validation | Evaluated at write time | Logic changes freely |
| **Projectors** | Derived state, computed hints, UI labels | Rebuilt from events | Ephemeral — rebuilt when logic changes |

The boundary: **if changing the logic would retroactively change historical facts that users have seen and acted upon, it must be an event. If the logic can safely be changed and all state re-derived, it's a projector concern.**
