> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-05-optional-backlinks-investigation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Optional Backlinks Investigation

**Status:** done — OptionalBacklink type + opt() landed in EventRegistry.ts

> Exploring the semantic, type-level, and graph store implications of allowing backlinks to be optional (`Option<EventIdBrand<T>>`). Motivated by the survey–assignment tension: surveys are conceptually independent observations but currently require a mandatory backlink to an assignment.

---

## 1. The Motivation

Backlinks in the current system are always mandatory. Every backlink declared on an `.add()` must be provided when the event is appended. This creates a problem when a relationship is *contextual* rather than *definitional*:

| Relationship | Definitional? | Current model |
|---|---|---|
| Trip → originTerminal | Yes — a trip cannot exist without an origin | Mandatory backlink (correct) |
| Commute → assignment | Yes — a commute doesn't exist without an assignment | Mandatory backlink (correct) |
| Survey → trip | Yes — a survey observes a specific trip | Mandatory backlink (correct) |
| Survey → assignment | No — a survey is an observation that *may* be prompted by an assignment | Mandatory backlink (forced) |

The survey–assignment backlink is forced because we need it for FR traceability and project scope (§4 of the survey-assignment doc). But it makes surveys structurally dependent on assignments, requiring synthetic `AssignmentAssigned` events for legacy imports and ad-hoc surveys.

An optional backlink would express the relationship honestly: "this survey was prompted by this assignment, if one exists."

---

## 2. Semantic Implications

### Backlinks as context, not entities

Backlinks express the *context* in which an event occurred — they answer "in relation to what?" not "what is this?" The event's tag and payload define what it is; the backlinks define where it sits in the domain.

Some contexts are essential (a terminal correction *must* reference a terminal — without it, the correction has no subject). Some contexts are incidental (a survey *may* have been prompted by an assignment — without it, the survey is still a valid observation).

Optional backlinks would formalize this distinction:

- **Mandatory backlink**: the event is meaningless without this context. The event cannot be appended without it.
- **Optional backlink**: the event gains additional context when this relationship exists, but stands alone without it.

### Impact on commutativity

Commutativity rules (`commutes`) declare that two backlink paths must converge to the same ancestor. If one of those paths starts from an optional backlink, the rule should only be evaluated when the backlink is present. This is analogous to `{ key, narrow }` on union backlinks — the rule is conditional on which variant is resolved. For optional backlinks, the rule is conditional on whether the backlink exists at all.

Semantically: "if the assignment backlink is present, then the assignment's project must match the trip's project" — this is a *conditional* structural constraint, not an unconditional one.

### Impact on the schema graph

The schema graph currently has edges that are always present. Optional backlinks would introduce edges that may or may not be instantiated. In typed graph theory terms, this is a *partial graph morphism* — the instance graph maps to the schema graph, but some edges in the schema are not required to have corresponding edges in every instance.

In sketch theory (ref: formal-foundations doc), this is related to *partial limits* — a diagram that may or may not commute depending on whether certain arrows exist.

---

## 3. Type-Level Implications

### Current type structure

A `LiveEventNode`'s backlinks are typed as:

```typescript
backlinks: {
  tripAddition: { fetch: Effect<LiveEventNode<..., "TripAdded">, ...>, id: EventIdBrand<"TripAdded"> }
  assignmentAssignment: { fetch: Effect<LiveEventNode<..., "AssignmentAssigned">, ...>, id: EventIdBrand<"AssignmentAssigned"> }
}
```

Every backlink is guaranteed to be present. Consumers can access `.backlinks.assignmentAssignment.fetch` without checking for existence.

### With optional backlinks

An optional backlink would be typed as:

```typescript
backlinks: {
  tripAddition: { fetch: Effect<...>, id: EventIdBrand<"TripAdded"> }
  assignmentAssignment?: { fetch: Effect<...>, id: EventIdBrand<"AssignmentAssigned"> } | undefined
}
```

Or, using Effect's `Option`:

```typescript
backlinks: {
  tripAddition: BacklinkRef<"TripAdded">
  assignmentAssignment: Option<BacklinkRef<"AssignmentAssigned">>
}
```

### Analogy to union narrowing

This is structurally similar to how union backlinks already work. A union backlink like `agencyDesignation: ["AgencyAdded", "IndependentDriversDesignated"]` requires narrowing before access — you use `.narrow("AgencyAdded")` and handle the mismatch case.

An optional backlink is a union of `BacklinkRef<T>` and `None`:

```typescript
// Union backlink (existing)
type UnionBacklink = BacklinkRef<"AgencyAdded"> | BacklinkRef<"IndependentDriversDesignated">

// Optional backlink (proposed)
type OptionalBacklink = BacklinkRef<"AssignmentAssigned"> | None
```

The access pattern would be identical to `Option` in Effect:

```typescript
// Union: narrow then use
const agency = yield* event.backlinks.agencyDesignation.narrow("AgencyAdded")

// Optional: check then use
const assignment = Option.getOrUndefined(event.backlinks.assignmentAssignment)
if (assignment) {
  const fr = yield* assignment.backlinks.assigneeMembership.fetch
}
```

### Impact on `DraftEventChain`

When building an event chain, optional backlinks would be provided as `Option`:

```typescript
chain.addWithRef("survey", (ctx) => ({
  tag: "OnboardSurveyStarted",
  payload: { gps },
  backlinks: {
    tripAddition: tripId,                              // mandatory
    assignmentAssignment: Option.some(assignmentId),   // present
    // or
    assignmentAssignment: Option.none(),               // absent (ad-hoc survey)
  },
}))
```

The `Required` type parameter tracking on `DraftEventChain` already handles input slots — optional backlinks would simply not create input slots (they don't need to be satisfied from outside).

### Impact on `GetFlattenedTransitive`

The transitive closure type (`GetFlattenedTransitive`) walks all backlink chains to collect ancestor IDs. Optional backlinks would need to be excluded from the flattened tuple (or wrapped in `Option`), since they may not be present in every instance.

This is a non-trivial type-level change but follows the same pattern as union backlinks, which already produce union types in the flattened transitive.

---

## 4. Graph Store Implications

### Storage

Currently, backlinks are stored as `Record<string, UUID>` in both Postgres and SQLite. Optional backlinks would store `null` for absent backlinks, or simply omit the key from the record. The storage schema doesn't need structural changes — a missing key in a JSONB record is already the Postgres way of expressing "not present."

### Append validation

The append path currently validates that every declared backlink has a corresponding event in the store. For optional backlinks, the validation would be:
- If present: validate as usual (target exists, has correct tag)
- If absent: skip validation

### Lineage queries (`flat_ids`)

The `flat_ids` array (precomputed ancestor set) would not include ancestors reachable only through absent optional backlinks. This is correct — if the assignment backlink is absent, the survey should not appear in queries scoped to that assignment's project.

This has a consequence for authorization: a survey without an assignment backlink would not be reachable from the project through the assignment chain. It would only be reachable through its trip. This may or may not be sufficient for read-side authorization, depending on whether the trip path reaches the project.

---

## 5. Resolution: Keep Mandatory Backlinks

After investigation, the decision is to **keep the mandatory `assignmentAssignment` backlink** on survey start events. Optional backlinks are not needed for this case.

### Why the mandatory backlink is correct

The key insight: the assignment is always genuinely there. Even for ad-hoc surveys, the FR creates a self-assignment (`AssignmentAssigned` with `assignee === actor`). The temporal gap between assignment and survey start may be near-zero, but the assignment event is real — someone decided to do the survey. This is not a synthetic event; it's an accurate representation of the domain fact that a decision preceded an observation.

For legacy imports, the import tool creates an `AssignmentAssigned` event attributed to the FR who conducted the survey, with a `scheduledDate` matching the survey date. This is historically accurate — the FR did decide to conduct that survey, even if the original system didn't model that decision as an explicit event.

### Planned vs ad-hoc: a projection concern

The distinction between planned surveys (manager assigned days in advance) and ad-hoc surveys (FR self-assigned and started immediately) is derived in projections via temporal correlation:

- **Planned**: significant time gap between `AssignmentAssigned.occurredAt` and survey start `occurredAt` (hours or days)
- **Ad-hoc**: near-zero gap (seconds or minutes)

Projectors can mark surveys as ad-hoc, filter them from planning views, or display them differently. This is a presentation concern, not a structural one.

### When optional backlinks would be appropriate

Optional backlinks remain a valid concept for future cases where a relationship is genuinely optional and no synthetic event can honestly fill the gap. The investigation above (§2–4) documents the implications for when such a case arises. The survey-assignment case turned out not to need it because the assignment is always real.

### Assignment naming suggestions

The current event names (`OnboardSurveyAssignmentCreated`, etc.) are neutral but don't communicate that assignments are planning artifacts — decisions about work to be done. More expressive alternatives to consider in a future rename:

| Current | "Planned" variant | "Scheduled" variant |
|---|---|---|
| `OnboardSurveyAssignmentCreated` | `OnboardSurveyPlanned` | `OnboardSurveyScheduled` |
| `FrequencySurveyAssignmentCreated` | `FrequencySurveyPlanned` | `FrequencySurveyScheduled` |
| `IdentificationSurveyAssignmentCreated` | `IdentificationSurveyPlanned` | `IdentificationSurveyScheduled` |
| `QuestionnaireSurveyAssignmentCreated` | `QuestionnaireSurveyPlanned` | `QuestionnaireSurveyScheduled` |
| `SectionCountAssignmentCreated` | `SectionCountPlanned` | `SectionCountScheduled` |
| `AssignmentAssigned` | `PlannedSurveyAssignedToMember` | `ScheduledSurveyAssignedToMember` |

"Planned" and "scheduled" both work. "Planned" emphasizes the decision; "scheduled" emphasizes the temporal targeting. Both are accurate even for immediate execution — planning with a horizon of zero is still planning.

### Refined naming table

| Current | Proposed | Backlink key (verb-noun) |
|---|---|---|
| `OnboardSurveyAssignmentCreated` | `OnboardSurveyScheduled` | `onboardSurveyScheduling` |
| `FrequencySurveyAssignmentCreated` | `FrequencySurveyScheduled` | `frequencySurveyScheduling` |
| `IdentificationSurveyAssignmentCreated` | `IdentificationSurveyScheduled` | `identificationSurveyScheduling` |
| `QuestionnaireSurveyAssignmentCreated` | `QuestionnaireSurveyScheduled` | `questionnaireSurveyScheduling` |
| `SectionCountAssignmentCreated` | `TrafficCountSurveyScheduled` | `trafficCountSurveyScheduling` |
| `AssignmentAssigned` | `ScheduledSurveyAssignedToMember` | `scheduledSurveyAssignment` |
| `AssignmentAssigneeRemoved` | `ScheduledSurveyAssigneeRemoved` | `scheduledSurveyAssigneeRemoval` |
| `AssignmentBackupAssigned` | `ScheduledSurveyBackupAssigned` | — |
| `AssignmentMarkedUpForGrabs` | `ScheduledSurveyMarkedUpForGrabs` | — |
| `AssignmentDiscarded` | `ScheduledSurveyDiscarded` | — |
| `AssignmentCanceled` | `ScheduledSurveyCanceled` | — |
| `AssignmentCancellationAcknowledged` | `ScheduledSurveyCancellationAcknowledged` | — |
| `AssignmentOriginRecordedAsExternal` | **Removed** — absorbed into `origin` payload field | — |

### `TrafficCountSurveyScheduled` refinement

The traffic count scheduling event should backlink to start/end coverage slots rather than carrying `startTime`/`endTime` in the payload. The slots already exist as `TrafficCountCoverageSlotDefined` events — referencing them follows the principle of pointing at the source of truth rather than copying data.

### Consolidating `AssignmentOriginRecordedAsExternal`

The `origin` field moves into the scheduling event payload as a discriminator:

```typescript
payload: S.Struct({
  scheduledDate: CalendarDateSchema,
  origin: S.Literal("PLATFORM", "EXTERNAL"),
  externalOriginNote: S.optional(S.NonEmptyTrimmedString),
})
```

This is not about self-assignment. It captures *how the scheduling decision was communicated*:

- `PLATFORM`: the scheduling was done through the RouteLab system (dashboard or mobile app)
- `EXTERNAL`: the FR was told to do this survey via an external channel (WhatsApp, phone call, etc.) and recorded it in the app themselves

### Assignment origination paths

Four paths exist for how a scheduled survey reaches an FR. All use the same event types — the differences are captured by actor identity and the `origin` field:

| Path | Who decides | `actor` on scheduling event | `assignee` | `origin` |
|---|---|---|---|---|
| **Platform-assigned** (future) | Manager via dashboard | Manager | FR | `PLATFORM` |
| **External-communicated** | Manager via WhatsApp/call, FR records | FR | FR (self) | `EXTERNAL` |
| **Self-initiated** | FR decides independently | FR | FR (self) | `PLATFORM` |
| **Up for grabs** | Manager creates unassigned, FR claims | Manager (creates) → FR (claims) | FR | `PLATFORM` |

No separate event types are needed. The projector derives:
- **Self-assigned**: `actor === assignee` on `ScheduledSurveyAssignedToMember`
- **Ad-hoc**: near-zero temporal gap between scheduling and survey start
- **Externally communicated**: `origin === "EXTERNAL"` on the scheduling event

This rename is deferred (large mechanical change) but recorded for future consideration.

### Structural isomorphism vs semantic identity

There is a deeper tension beneath the unified event model. On-platform scheduling and ad-hoc/external scheduling produce the same event shape but represent fundamentally different domain activities:

**On-platform scheduling** is a genuine two-phase planning process. A manager examines workload, creates a scheduling event for a future date, and later assigns an FR. The scheduling event and assignment event are temporally separated by hours or days. This is a *coordination artifact* — it exists to distribute planned work across a team. It would exist even without RouteLab (managers plan surveys on paper).

**Ad-hoc / external scheduling** is a recording of intent immediately before action. The FR decides (or is told) to do a survey right now. The app creates a scheduling event and assignment event in rapid succession — possibly atomically in a single command. These events don't serve a coordination purpose. Nobody is looking at a dashboard planning this work. The "scheduling" is the system forcing a planning artifact onto what is actually a spontaneous field decision.

In category theory, two morphisms with the same domain and codomain are not necessarily "the same" — they represent different relationships. Our DAG's type system captures structure (event tags + backlinks) but loses semantic intent. The structural shape is identical, but the domain meanings are:

| | On-platform | Ad-hoc / External |
|---|---|---|
| Purpose of scheduling | Plan future work | Record intent about immediate work |
| Purpose of assignment | Coordinate team deployment | Satisfy system requirements |
| Temporal gap | Hours to days | Seconds |
| Who benefits from the event | Manager (planning views) | Nobody (system bookkeeping) |
| Would it exist without software? | Yes — planning is a real activity | No — the decision and action are one moment |

Initially this appeared to be a **quotient** — collapsing two distinct domain concepts into one structural equivalence class. But further analysis (§ "Two orthogonal axes" below) revealed it is not a quotient. The divergence between on-platform and ad-hoc/external origination exists **only at the moment of creation** — who creates the scheduling event and through what channel. Once created, the lifecycle is identical: the same cancellation, reassignment, commute, and survey events follow regardless of how the scheduling event was born.

This means the unified model is not a compromise that loses information — it's an accurate reflection of the domain. The origination paths diverge at one point (creation) and converge immediately after. Capturing the divergence in a payload field (`origin`) and actor identity is not "recovering lost information from a quotient" — it's expressing the divergence where it actually lives (the creation event) without propagating it into a structural split that would affect every downstream event.

**The general pattern remains instructive**: the DAG's structural lens (category theory) sees isomorphic shapes; the domain lens sees different meanings. But in this case, the isomorphism is genuine — the downstream structure truly is the same. The semantic difference is confined to the creation event's context, which payload fields handle precisely.

**For future developers**: `OnboardSurveyScheduled` sometimes represents genuine advance planning and sometimes represents a spontaneous decision. The `origin` field and temporal gap disambiguate. But the lifecycle that follows is identical in both cases — this is not a structural compromise, it's the domain reality.

### Two orthogonal axes, both projected

The discussion above conflates two independent dimensions. They are separate axes:

**Axis 1 — Temporal intent (ad-hoc vs pre-planned)**:
Did the FR plan this survey in advance, or decide on the spot? This is inferred from the temporal gap between the scheduling event and the survey start. A gap of days = pre-planned. A gap of seconds = ad-hoc. This axis has no structural signal — it's purely temporal.

**Axis 2 — Origination path (who decided and how)**:
Three paths exist for how a scheduling decision enters the system:

| Path | Who decides | How communicated | Actor on scheduling event | `origin` field |
|---|---|---|---|---|
| Platform-assigned (future) | Manager | RouteLab dashboard | Manager | `PLATFORM` |
| Externally communicated | Manager | WhatsApp, phone, etc. | FR (records it) | `EXTERNAL` |
| Self-initiated | FR | Own decision | FR | `PLATFORM` |

This axis is captured by the `origin` payload field and actor identity. Self-initiated vs externally communicated is distinguished by `origin`: both have `actor === assignee`, but `EXTERNAL` means someone else decided while `PLATFORM` means the FR decided.

**These axes are independent**: A platform-assigned survey can be ad-hoc (manager assigns, FR starts immediately) or pre-planned (assigned days in advance). A self-initiated survey can be ad-hoc (decide and do it now) or pre-planned (FR schedules their own work for next week).

**All three origination paths converge after creation**: The lifecycle events downstream (`ScheduledSurveyAssignedToMember`, `ScheduledSurveyCanceled`, commute, survey start, etc.) are identical regardless of origination. A manager can cancel any assignment — whether they created it, the FR recorded it from an external instruction, or the FR self-initiated it — unless a survey has already commenced. Authorization rules are the same. Projector behavior is the same.

This confirms the unified model is correct: both axes are projection-level concerns that don't warrant structural separation. The `origin` field + actor identity + temporal correlation capture everything.

### What the non-unified model would look like

For completeness, here is what a structurally separated model would look like — distinct event types per origination path. This was explored and rejected, but documenting it clarifies what was gained by unification and what would be lost by splitting.

**Scheduling events (×3 per survey type, so ×15 total):**

| Origination | Onboard variant | Backlinks |
|---|---|---|
| Platform-assigned | `OnboardSurveyScheduledByManager` | trip, timeWindow, project, actor(manager) |
| Externally communicated | `OnboardSurveyScheduledFromExternalInstruction` | trip, timeWindow, project, actor(FR) |
| Self-initiated | `OnboardSurveyScheduledBySelf` | trip, timeWindow, project, actor(FR) |

Multiply by 5 survey types = **15 scheduling events** instead of 5.

**Assignment events (×3):**

| Origination | Event | Backlinks |
|---|---|---|
| Platform-assigned | `ManagerAssignedScheduledSurveyToMember` | schedulingEvent (union of 5), assignee, actor(manager) |
| Externally communicated | `FieldResearcherRecordedExternalAssignment` | schedulingEvent (union of 5), assignee(self), actor(FR) |
| Self-initiated | `FieldResearcherSelfAssignedScheduledSurvey` | schedulingEvent (union of 5), assignee(self), actor(FR) |

**3 assignment events** instead of 1.

**Lifecycle events — the problem explodes:**

Every lifecycle event (`Canceled`, `AssigneeRemoved`, `BackupAssigned`, `MarkedUpForGrabs`, `Discarded`, `CancellationAcknowledged`) would need to reference a union of all 3 assignment event types. That's manageable with union backlinks, but every projector handling these events would need to narrow across 3 variants that behave identically.

**Downstream events — the real cost:**

`TripToSurveyLocationStarted`, `ArrivedAtTerminal`, `OnboardSurveyStarted`, `FrequencySurveyStarted`, `IdentificationSurveyStarted` — all have `assignmentAssignment` backlinks. Each would need a 3-element union instead of a single type. Every commutativity rule that walks through the assignment would triple (one per origination variant). The commutativity catalogue would grow from ~50 events to ~80+.

**Total event count impact:**

| | Unified model | Split model | Delta |
|---|---|---|---|
| Scheduling events | 5 | 15 | +10 |
| Assignment events | 1 | 3 | +2 |
| Lifecycle events | 6 | 6 (with 3-element unions) | 0 (but more complex) |
| Commutativity rules | ~50 | ~80+ | +30 |
| Downstream union width | 1 | 3 | ×3 everywhere |

The split model adds 12 events, triples union widths across the entire assignment lifecycle, and roughly doubles the commutativity rule count — all to capture a distinction that `origin` + actor identity already express.

This is why the unified model is correct: **the origination paths are semantically different but structurally isomorphic, and the semantic difference is capturable in payload + actor identity without structural duplication**.

---

## 6. References

- [2026-07-05-survey-assignment-relationship-modeling.md](./2026-07-05-survey-assignment-relationship-modeling.md) — the motivating tension
- [2026-07-02-formal-foundations-graph-sketch.md](./2026-07-02-formal-foundations-graph-sketch.md) — schema graph as sketch, partial morphisms
- [2026-06-30-backlink-naming-and-structural-commutativity.md](./2026-06-30-backlink-naming-and-structural-commutativity.md) — `{ key, narrow }` conditional commutativity
- `packages/graph-eventstore/src/EventRegistry.ts` — current backlink types and `GetFlattenedTransitive`
- `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` — JSONB backlink storage
