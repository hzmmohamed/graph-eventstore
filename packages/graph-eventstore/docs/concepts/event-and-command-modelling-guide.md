> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`packages/events/src/AGENTS.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Events Package — Domain Modeling Guide

This document provides guidance for defining events and commands in the RouteLab event registry. It focuses on domain modeling principles specific to our entity-less event sourcing architecture.

## Core Philosophy

### Events Are the Source of Truth

Events are **first-class domain citizens** — they are the permanent, immutable record of what happened. Everything else (entities, views, statistics) is derived.

**Key distinctions:**

| First-Class Domain Events | Derived/Ephemeral Data |
|---------------------------|------------------------|
| Stored in event store forever | Computed by projectors |
| Represent user intent/decisions | Represent current state for UIs |
| Cannot be deleted or modified | Can be recomputed from events |
| Must capture meaningful business facts | Optimized for query patterns |

**Rule:** If something represents a user decision, assertion, or meaningful business fact, it should be an event. If something can be computed from existing data, it should be a projection.

### Entity-less Event Sourcing

We don't define aggregates or entities explicitly. Instead:

1. **Entity IDs = Creation event IDs** — A terminal's ID is the ID of its `TerminalDocumented` event
2. **No aggregate boundaries** — Events relate to each other through backlinks, forming a DAG
3. **Entities are logical** — They exist as a mental model but are derived from events by projectors

## Event Design Principles

### Naming Convention

```
<Subject><PastTenseVerb>[<Qualifier>]
```

Examples:
- `TerminalDocumented` — a terminal was documented
- `DirectionTraceSetManually` — a direction's trace was set by hand
- `StopAreaDisproved` — a stop area was found never to have existed

Tags carry **no version suffix**: a tag changes by revision
(`revisePayload`, `addBacklink`, `deprecate`), never by a `_v2`.

**The verb names the kind** (event design migration §1): *Documented /
Asserted* a claim with evidence; *Observed / Recorded* (or a past-tense
physical verb) an observation, with no actor; *Accepted / Rejected* a verdict;
*Discontinued / Disproved* a conclusion about the world; *Retracted* un-saying
our own statement; *Defined / Created / Set* configuration; *Corrected* our
record was wrong; *Changed / Renamed* the world changed, with `since`.

**The ubiquitous language is binding** (CLAUDE.md, "Network vocabulary"):
route, direction, trip, stop area, operator; `…ForDirection`, never
`…ForRoute`, for anything on one way of a route. Two families keep an older
code name because production holds rows of them, and a tag with rows cannot
be renamed (ids hash the stored bytes): `Agency*` (the operator; commands, UI
and new tags say operator: `DocumentOperator`, `OperatorRenamed`) and
`TripToSurveyLocation*` (the researcher's commute: UI says commute).

**Descriptions are in the past tense**, the event's voice: "An onboard survey
was scheduled on one direction of a route", never the command's "Schedules…".
A description says what was seen or said, never what it proves.

### Backlinks Create the Event DAG

Every event (except root events) has backlinks to parent events:

```typescript
.add("TerminalAbsorbed", {
  domain: "Network",
  payload: S.Struct({ note: S.NonEmptyTrimmedString, evidence: EvidenceSchema }),
  backlinks: {
    terminalAddition: "TerminalDocumented",           // the entity it is about
    absorbingTerminalAddition: "TerminalDocumented",  // a second of the same kind: role prefix
    actorAccountCreation: "UserAccountCreated",       // the actor
  },
})
```

**Backlink rules:**
- Backlinks are **required** unless declared with `opt()`; the DAG enforces lifecycle
- The value is the event type name the backlink references; a union names several (`agencyDesignation: ["AgencyDocumented", "IndependentDriversDesignated"]`)

**One key convention** (event design migration slice 11):
- **A key to the entity the event is about, or belongs to, names the parent
  event**: its subject and act as a noun. `projectCreation`
  (`…ProjectCreated`), `surveyStart`, `vehicleDeparture`, `flowRequirement`
  (`…FlowRequired`), `networkPublication` (`NetworkPublished`). A
  `…Documented` parent is `…Addition` (`terminalAddition`, `routeAddition`):
  the documentation act's old name, kept because prod rows store those keys.
- **A second link to the same kind adds its role** in front:
  `originTerminalAddition`, `absorbingRouteAddition`.
- **A key whose parent plays a role, or is a union over different acts, is
  the role noun**: `verdict`, `conclusion`, `context`, `source`, `successor`,
  `assertion`.
- **The actor is always `actorAccountCreation`** (no `*By` keys).
- Stored keys never change on a tag with rows. Known exceptions, kept:
  `direction` (and `absorbingDirection`, `returnDirection`, `descope`) on the
  direction family, which should read `directionDocumentation`; `survey`,
  `post`, `scheme` in traffic counts and `designatedBy` (prod rows).

### What the DAG Enforces vs What Requirements Enforce

**DAG enforces (via backlinks):**
- ✅ Existence of parents — an event names parents that exist (can't correct an entity before it is created)
- ✅ Scope — lineage traces to creation events, and `commutes` rules keep linked parents in one scope
- ✅ Chain order — a chain's events reference events earlier in it

**Requirements enforce (via CommandRegistry):**
- ✅ Negatives and current state — "still in the network", "this assertion stands", "the project is paused", "its current name". Each is defined **once**, in `packages/commands/src/lineage.ts` (a `{ filters, fold }` pair: `inNetwork`, `directionInNetwork`, `assertionStands` / `standing`, `projectStanding`, `latestAttribute`, `currentTrace`); a requirement or handler uses the fold, never re-derives the fact
- ✅ Uniqueness — Segment names unique within a zone
- ✅ Cardinality — Min/max constraints on collections
- ✅ Payload validation — Business rules on field values

**Observations pass no requirements.** A device's observation is scoped by its backlinks, never checked against the plan, so read models are total over any well-formed DAG: projectors treat double starts and double departures as expected input.

**Rule of thumb:** If it's about which events exist and how they link → the DAG enforces it. If it's about what has happened since (an ending, a retraction, a later correction) or about payload contents → a requirement enforces it, through the shared fold.

### The Why-Field: `reason` or `note`

One word per kind of act (event design migration slice 11):
- **`reason`** on endings and verdicts — discontinued, disproved, retracted,
  revoked, cancelled, aborted; accepted, rejected: why it ended, why the
  verdict.
- **`note`** on claims — documented, asserted, corrected, absorbed, set,
  reassigned: what the claimant adds. (`evidence.note` is the evidence's own
  note, beside it.)

Observations keep their own fields (`notes` on an identification sighting,
`stopReason`). Tags with prod rows keep their older field:
`TerminalNameCorrected.correctionNote`, `TerminalDisproved.invalidationNote`,
`OnboardSurveyAccepted.validationNote`,
`OnboardSurveyTraceMapMatched.processingNotes`.

### The Actor

Every act names who did it with `actorAccountCreation: "UserAccountCreated"`.
Observations recorded by a device have no actor: their backlinks say whose
they are (the survey start, the assignment).

## Event Patterns by Domain Lifecycle

Network entities change through named ACTS, one event per act — never a
generic "edit". Vocabulary (see `docs/plans/2026-10-09-network-domain-design.md` §2, §10):
**documented** (it exists), **corrected** (we recorded it wrong), **discontinued**
(it ran and no longer does — the model catching up with reality), **absorbed**
(it is the same as another), **retracted** (recorded by mistake; says nothing
about the world), **disproved** (field evidence says it never existed). Every act
that makes a claim carries `EvidenceSchema`.

### Creation Events

The event that creates an entity. Its ID becomes the entity ID.

```typescript
.add("TerminalDocumented", {
  domain: "Network",
  payload: S.Struct({
    canonicalName: CanonicalNameWithTypeSchema,
    geom: MultiPolygonSchema,
    formality: TerminalFormalitySchema,
    evidence: EvidenceSchema,
  }),
  backlinks: {
    networkModelCreation: "NetworkModelCreated",
    actorAccountCreation: "UserAccountCreated",
  },
})
```

### Correction Events

One event per thing corrected, saying why:

```typescript
.add("TerminalNameCorrected", {
  domain: "Network",
  description: "A terminal's canonical name was corrected: it was recorded wrong.",
  payload: S.Struct({
    canonicalName: CanonicalNameWithTypeSchema,
    correctionNote: S.NonEmptyTrimmedString,   // a claim's note; this tag keeps its older name (prod rows)
    evidence: EvidenceSchema,
  }),
  backlinks: {
    terminalAddition: "TerminalDocumented",
    actorAccountCreation: "UserAccountCreated",
  },
})
```

### Change Events: the world changed, since when

**Commands happen now.** `occurredAt` is the append time, set by the store: it
is *when we said it*. No command takes it; only the import workflow overrides
it (`DraftEventChain` nodes accept `occurredAt`), to record true past events.
A command that records a fact about the past carries that past time in its
payload: `since` (when it became true) or `observedAt`, or in its evidence.

A `*Corrected` says our record was wrong from the start (a typo, drawn
wrong): it applies at every date. A `*Changed` / `*Renamed` says the world
changed: it carries a required `since: ApproximateDateSchema` and holds from
then; before it, the earlier value stands. One event per attribute. Every
change and correction joins `NetworkConclusionRetracted`'s union, so one said
by mistake is un-said, never edited (event design migration §6,
docs/plans/2026-10-14-event-design-migration.md).

```typescript
.add("TerminalRenamed", {
  domain: "Network",
  description: "A terminal was renamed (by the authority, or by usage) since an approximate date.",
  payload: S.Struct({
    canonicalName: CanonicalNameWithTypeSchema,
    since: ApproximateDateSchema,   // required on a change; "2026-06"
    evidence: EvidenceSchema,
  }),
  backlinks: {
    terminalAddition: "TerminalDocumented",
    actorAccountCreation: "UserAccountCreated",
  },
})
```

"As of D" is a query over these acts, never a stored snapshot: the network
model's `network_as_of(network, D)` (an entity is in at D unless an ending in
force by D, from its `since`, stands; an attribute is the latest change whose
`since` has come, with the corrections of that value on top).

### Ending Events

Discontinued (optionally since when, and a successor), absorbed (into another),
retracted, disproved — each its own tag, so readers know what happened:

```typescript
.add("RouteDiscontinued", {
  domain: "Network",
  description: "A route ran and no longer does. Optionally since when, and the route that replaced it.",
  payload: S.Struct({
    since: S.optional(ApproximateDateSchema),   // "2026", "2026-06", "2026-06-15"
    reason: S.NonEmptyTrimmedString,
    evidence: EvidenceSchema,
  }),
  backlinks: (opt) => ({
    routeAddition: "RouteDocumented",
    actorAccountCreation: "UserAccountCreated",
    successor: opt("RouteDocumented"),   // optional: the route that replaced it
  }),
})
```

### Feature Toggle Events

Enable features at project or module level:

```typescript
.add("AutomaticStopTripMatchingEnabledInProject", {
  domain: "Network",
  description: "Enables automatic spatial matching of stops to trips",
  payload: S.Struct({}),  // Often no payload needed
  backlinks: {
    projectCreation: "NetworkSurveyProjectCreated",
    actorAccountCreation: "UserAccountCreated",
  },
})
```

### Assertion Events

When a user explicitly states something that overrides computed behavior:

```typescript
.add("TripStopAssociationAsserted", {
  domain: "Network",
  description: "User asserts whether a trip does or does not stop at a specific stop location",
  payload: S.Struct({
    assertion: S.Literal("stops_here", "does_not_stop_here"),
    evidence: SimpleEvidenceSchema,
  }),
  backlinks: {
    trip: "TripAdded",
    stopLocation: "StopLocationAdded",
    actorAccountCreation: "UserAccountCreated",
  },
})
```

## Events vs Projections — When to Use Each

### Use Events When:

1. **User makes a decision** — "This trip skips this stop"
2. **Something is flagged for review** — Flags are domain facts, not UI state
3. **An assertion is made** — User confirms or denies something
4. **Feature is enabled/disabled** — Configuration that affects behavior
5. **Data is corrected** — Correction history matters for audit

### Use Projections When:

1. **Computing derived data** — Stop sequences from spatial matching
2. **Aggregating statistics** — Boarding probabilities, survey counts
3. **Materializing views** — Denormalized tables for fast queries
4. **Tracking ephemeral state** — Computation status (`stale`, `computing`, `current`)

### Example: Stop-Trip Associations

**Wrong approach:** Create an event for every stop-trip association computed by spatial matching.

**Right approach:**
- Spatial matching is done by projector → derived data
- User assertions (overrides) are events → domain facts
- Flags for ambiguous cases are events → user-facing workflow
- Flag resolutions are events → audit trail

## Evidence Schema

Network acts carry evidence: any number of pieces plus an optional note. No
pieces means the actor asserts it from their own knowledge. An act stores only
what the data cannot show (sources, files, a note). Evidence the data already
shows is derived at read time, never linked: identification observations match
a route by its identity, and time gives their role (before the act = why it
was done; after = corroboration, or contradiction of an exit). `survey_based`
remains for legacy imports. See
`docs/plans/2026-10-10-network-workspace-routes-slice-design.md` §2.1.

```typescript
export const EvidencePieceSchema = S.Union(
  S.Struct({ type: S.Literal("citation"), url: URLStringSchema }),
  S.Struct({ type: S.Literal("file"), fileRef: S.NonEmptyTrimmedString }),
  S.Struct({ type: S.Literal("survey_based") })
)

export const EvidenceSchema = S.Struct({
  pieces: S.Array(EvidencePieceSchema),
  note: S.optional(S.NonEmptyTrimmedString),
})
```

Events written with the older `SimpleEvidenceSchema` (one piece, or a note) are
revised with `revisePayload` and read through `upcastSimpleEvidence`.

## Domains

A domain is a bounded context; an event lives with the entity it changes
(demand periods with the network, presets with the census surveys, devices with
identity, method configuration with its method). In the registry a domain is an
optional label on each tag (`domain: "Network"` on `.add`): it drives
documentation and the domain map, and nothing reads it at run time.

RouteLab also gives each domain a **history grade**, in a table of its own
(the library has no grades):

- **`CHRONICLE`** — the history is the domain (the world, the field). One
  named act per meaning; an act is never an edit form.
- **`VERSIONED`** — the subject is published as versions others pin; a draft
  may be edited until it is published.
- **`CHANGELOG`** — configuration, latest wins; the history is an audit
  trail, so a coarse `*Updated` is acceptable.

RouteLab's `grades.test.ts` checks that every domain has a grade and that no act
(an event with an actor) in a CHRONICLE domain is a `*Updated` or a payload of
several fields that are all optional. Observations may carry optional
qualifiers.

## Common Mistakes to Avoid

### 1. Creating events for computed data

❌ `StopSequenceComputed` — This is projector output, not a domain event

✅ `TripStopAssociationAsserted` — User assertion that affects computation

### 2. Making backlinks optional

❌ Backlinks cannot be optional in our EventRegistry

✅ Use union types for polymorphic backlinks: `agencyDesignation: ["AgencyDocumented", "IndependentDriversDesignated"]`

### 3. Checking entity existence in requirements

❌ Requirement that checks "terminal exists" — The DAG already enforces this

✅ Use requirements for uniqueness, cardinality, and aggregate state

### 4. Creating separate ID fields

❌ `payload: S.Struct({ terminalId: S.UUID })` — Redundant, the event ID is the entity ID

✅ Use backlinks to reference parent entities; the creation event's ID is the entity ID

### 5. Storing projector state in events

❌ `StopSequenceStatusChanged` with `status: "computing"` — This is projector-internal state

✅ Projector manages its own state in projection tables, not in events

## Adding a New Event — Checklist

1. **Name follows convention?** `<Subject><PastTenseVerb>`, no version suffix, past-tense description
2. **Domain assigned?** The `domain` label of the context it belongs to
3. **Description provided?** Especially for non-obvious events
4. **Payload uses Effect Schema?** `S.Struct`, `S.Literal`, etc.
5. **Backlinks complete?** Parent entity + `actorAccountCreation` on an act; keys follow the key convention above
6. **Why-field?** `reason` on an ending or verdict, `note` on a claim
7. **Evidence required?** Most network model events need it
8. **Is this truly a domain event?** Not computed/derived data?
9. **Grade respected?** No edit form among a CHRONICLE domain's acts (RouteLab's `grades.test.ts`)

---

## Command Definition Guide

Commands are defined in `commands.ts` using the `CommandRegistry`. Each command produces one or more events.

### Command Structure

```typescript
cmdRegistry.registerCommand(
  cmdRegistry
    .defineCommand("CreateTerminal", {
      version: "1.0.0",
      summary: "Creates a new terminal in the network model",
    })
    .withInput(
      S.Struct({
        nameEn: S.NonEmptyTrimmedString,
        networkModelId: eventIdSchema(cmdRegistry.eventRegistry, "NetworkModelCreated"),
        // ... other fields
      })
    )
    .emits(["TerminalDocumented"])
    .require("uniqueness", TerminalNameIsUnique, ({ nameEn, networkModelId }) => ({
      nameEn,
      networkModelId,
    }))
    .uses(AppActor)
    .handlerEffect(({ payload }, chain) =>
      Effect.gen(function* () {
        const actor = yield* AppActor
        return chain.add("terminal", {
          tag: "TerminalDocumented",
          payload: { nameEn: payload.nameEn, ... },
          backlinks: {
            networkModel: payload.networkModelId,
            actorAccountCreation: actor.accountId,
          },
        })
      })
    )
)
```

### Key Command Patterns

#### 1. Input Schema with Event ID References

Use `eventIdSchema(registry, tag)` (from `graph-eventstore`) to reference parent entities; decoding it reads the store, so it needs `EventStoreReader` in context:

```typescript
.withInput(
  S.Struct({
    terminalId: eventIdSchema(cmdRegistry.eventRegistry, "TerminalDocumented"),
    networkModelId: eventIdSchema(cmdRegistry.eventRegistry, "NetworkModelCreated"),
  })
)
```

This ensures type-safe references to existing entities.

#### 2. Declaring Emitted Events

Always declare which events the command can emit:

```typescript
.emits(["TerminalDocumented"])
// Or multiple events:
.emits(["NetworkModelCreated", "NetworkSurveyProjectCreated"])
```

#### 3. The Actor for Actor Backlinks

The acting user comes from the `Actor` service, whose value type the
application declares; the host provides it per request. A command declares it
with `.uses(…)` and the handler reads it with `yield*`; requirements never see
it.

```typescript
import { Actor } from "graph-eventstore"

const AppActor = Actor.Service<{ readonly accountId: EventIdBrand<"UserAccountCreated"> }>()

// …
.uses(AppActor)

// The host, per request:
command.execute(input).pipe(Effect.provideService(AppActor, { accountId }))
```

#### 4. Using DraftEventChain for Multi-Event Commands

When a command emits multiple related events, use the chain builder:

```typescript
.handlerEffect(({ payload }, chain) =>
  Effect.gen(function* () {
    const actor = yield* AppActor
    return chain
      .add("networkModel", {
        tag: "NetworkModelCreated",
        payload: { city: payload.city },
        backlinks: { organizationCreation: payload.organizationId, actorAccountCreation: actor.accountId },
      })
      .add("project", (ctx) => ({
        tag: "NetworkSurveyProjectCreated",
        payload: { name: payload.name },
        backlinks: { networkModelCreation: ctx.refs.networkModel, actorAccountCreation: actor.accountId },
      }))
  })
)
```

### Requirement Definition

Requirements are reusable validators for payload-based business rules.

#### Defining a Requirement

```typescript
export const TerminalNameIsUnique = Requirement.make(cmdRegistry, {
    name: "Terminal Name Uniqueness",
    description: "Terminal name must be unique within a network model.",
    errorTypeName: "TerminalNameTaken",
    defaultMessage: "A terminal with this name already exists in the network model.",
  })
  .input(
    S.Struct({
      nameEn: S.NonEmptyTrimmedString,
      networkModelId: eventIdSchema(cmdRegistry.eventRegistry, "NetworkModelCreated"),
    })
  )
  .filters(({ nameEn, networkModelId }) => ({
    conflicting: makeLineageEventFilter(
      cmdRegistry.eventRegistry,
      "TerminalDocumented",
      {
        payload: { "==": [{ var: "nameEn" }, nameEn] },
        tracesTo: { NetworkModelCreated: [networkModelId] },
      }
    ),
    archivals: makeLineageEventFilter(
      cmdRegistry.eventRegistry,
      "TerminalDisproved",
      { tracesTo: { NetworkModelCreated: [networkModelId] } }
    ),
  }))
  .validate((input, context) =>
    Effect.gen(function* () {
      // Get archived terminal IDs
      const archivals = yield* context.archivals.pipe(
        Stream.runCollect,
        Effect.map(Chunk.toReadonlyArray)
      )
      const archivedIds = new Set(
        archivals.map((a) => a.immediateBacklinkIds.terminal)
      )

      // Count non-archived conflicts
      const conflicts = yield* context.conflicting.pipe(
        Stream.filter((t) => !archivedIds.has(t.id)),
        Stream.runCount
      )

      return conflicts === 0
    })
  )
```

#### Requirement Patterns

**Uniqueness with archival awareness:**
```typescript
// Check for conflicts, but exclude archived entities
const conflicts = yield* context.conflicting.pipe(
  Stream.filter((t) => !archivedIds.has(t.id)),
  Stream.runCount
)
return conflicts === 0
```

**Singleton module constraint:**
```typescript
// Module can only be enabled once per project
const count = yield* context.existing.pipe(Stream.runCount)
return count === 0
```

**Prerequisite check:**
```typescript
// Module must be enabled before creating targets
const count = yield* context.moduleEnabled.pipe(Stream.runCount)
return count > 0
```

**No active dependents:**
```typescript
// Can't archive terminal if active trips reference it
const activeTrips = yield* context.relatedTrips.pipe(
  Stream.filter((trip) => !archivedTripIds.has(trip.id)),
  Stream.runCount
)
return activeTrips === 0
```

### Using Requirements in Commands

```typescript
.require("uniqueness", TerminalNameIsUnique, ({ nameEn, networkModelId }) => ({
  nameEn,
  networkModelId,
}))
.require("notArchived", TerminalIsNotArchived, ({ terminalId }) => ({
  terminalId,
}))
```

The third argument maps command input to requirement input.

### What Requirements Should Check

| Check Type | Use a requirement? | Example |
|------------|----------------|---------|
| Uniqueness | ✅ Yes | Terminal name unique in network |
| Cardinality | ✅ Yes | Min 2 subcategories |
| Current state | ✅ Yes, through the shared fold in `lineage.ts` | Entity not archived; still in the network |
| No active dependents | ✅ Yes | Terminal has no active trips |
| Entity exists | ❌ No | DAG enforces via backlinks |
| Event causality | ❌ No | DAG enforces via backlinks |

### Adding a New Command — Checklist

1. **Command name is imperative?** `CreateTerminal`, `ArchiveZone`, not `TerminalCreated`
2. **Version and summary provided?** For documentation
3. **Input uses event IDs for references?** `eventIdSchema(registry, "...")`
4. **Emitted events declared?** `.emits([...])`
5. **Requirements defined and required?** For uniqueness, cardinality, state
6. **User data provided?** For the `actorAccountCreation` backlink
7. **Handler returns correct event structure?** Tag, payload, backlinks

## Reference

- Event definitions: `events.ts`
- Command definitions: `commands.ts`
- EventRegistry implementation: `packages/graph-eventstore/src/EventRegistry.ts`
- CommandRegistry implementation: `packages/graph-eventstore/src/CommandRegistry.ts`
