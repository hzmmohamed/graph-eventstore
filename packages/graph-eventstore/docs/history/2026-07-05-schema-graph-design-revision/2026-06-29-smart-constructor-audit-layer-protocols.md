> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-smart-constructor-audit-layer-protocols.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Smart Constructor, Audit Layer, and Protocols — Design (WIP)

**Status:** in progress — audit backlink landed (actorAccountCreation); rest unconfirmed

> Capabilities F, H, and I from the [dependency map](./2026-06-29-layered-registry-dependency-map.md). These build on the confirmed layer system (D1–D7), invariant taxonomy, and sealed schema graph design.

---

## 1. H — Audit Layer (First Real Layer)

### The problem

Currently ~234 events in `packages/events/src/events.ts` declare `*By` backlinks inline (`createdBy`, `addedBy`, `archivedBy`, `startedBy`, `rejectedBy`, etc.). These all point to `UserAccountCreated_v1` and represent "who performed this action." They couple every event definition to the authentication system — even in dev/test environments where auth is unnecessary noise.

### The distinction: actor vs. object

Not all backlinks to `UserAccountCreated` are the same:

| Backlink | Type | Example | Stays in `.add()`? |
|---|---|---|---|
| `assignedTo` | **Object** — the user is the target of the action | "This task was assigned *to* Alice" | Yes |
| `driver` | **Object** — the user fills a domain role | "This trip's driver is Bob" | Yes |
| `addedBy` | **Actor** — the user performed the action | "This terminal was added *by* Carol" | No → moves to audit layer |
| `rejectedBy` | **Actor** — the user performed the action | "This survey was rejected *by* Dave" | No → moves to audit layer |

The test: if the backlink describes **who the event is about** (the object), it's domain. If it describes **who caused the event** (the actor/performer), it's audit.

### The audit layer

```typescript
const AuditLayer = defineLayer("Audit", {
  selector: "*",  // applies to all events
  backlinks: {
    performedBy: "UserAccountCreated"
  },
  resolve: Effect.gen(function* () {
    const user = yield* CurrentUser
    return { performedBy: user.id }
  })
})
```

### Consolidating to `performedBy`

All actor backlinks (`createdBy`, `addedBy`, `archivedBy`, `startedBy`, `rejectedBy`, `setBy`, `increasedBy`, `decreasedBy`, etc.) consolidate into a single `performedBy` key.

**Why not keep varied names?** The varied names (`rejectedBy` on `SurveyRejected`) are always redundant with the event tag. There is no event where the actor key name carries information not already in the tag — you'd never have `approvedBy` on `SurveyRejected`. The semantic label ("rejected by") is derivable from the event tag at the projection/UI layer, where it belongs.

**Benefits of a single key:**
- The audit layer is truly generic — same resolver for every event
- Projectors that need "who did this?" always look in the same place
- The layer, projectors, and API surface are all simpler
- Dev/test environments omit the layer entirely — no auth coupling

### Environment toggle — service level, not registry level

The registry is always the same — with the audit layer applied. The toggle is at the **`CurrentUser` service implementation**:

- **Production**: `CurrentUser` resolves from the auth session/token
- **Dev/test/migration**: `CurrentUser` resolves to a fixed system user (`SYSTEM_USER_ID`)

```typescript
// Production
const ProdCurrentUser = Layer.effect(CurrentUser,
  Effect.gen(function* () {
    const session = yield* AuthSession
    return { id: session.userId }
  })
)

// Dev/test/migration
const DevCurrentUser = Layer.succeed(CurrentUser, { id: SYSTEM_USER_ID })
```

Every `command.execute()` call site provides `CurrentUser` in its Effect context. The write API provides it from auth middleware. Tests and migration scripts provide the dev version. The registry never changes between environments.

This means:
- The schema graph always includes `performedBy` — structurally consistent everywhere
- No "bare registry" variant — one registry, one truth
- Events always have `performedBy` — in production it's a real user, in dev it's the system user
- No risk of appending events that the store would reject for missing backlinks

### Migration scope

No production data exists — the schema changes directly:
1. Replace all actor `*By` backlinks with `performedBy` via `.use(AuditLayer)` in the registry
2. Update projectors to read `performedBy` instead of varied key names
3. Update commands: handlers still provide `performedBy` manually (automatic resolution is deferred)

---

## 2. F — Smart Constructor Pipeline

### Current pipeline

`CommandBuilder.execute()` currently does:
1. Parse input + userData via Effect schemas
2. Resolve invariants — capture OCC context, run `LineageEventFilter` queries, validate
3. Call handler — receives `{ payload, userData, filterResults }`, produces DraftEventChain
4. Append to store with optimistic concurrency control

### New pipeline with layers and invariant templates

1. **Parse** input + userData
2. **Invariant validation** — run all `.require()` invariants, both bespoke and template-based (`defineInvariant()`). All validation is pre-handler.
3. **Query execution** — run `.query()` data fetching for handler decision-making.
4. **Handler execution** — receives domain backlinks from input + query/invariant filter results. Produces DraftEventChain. **Handler is blind to layers** — it does not see `performedBy` or any other layer-resolved backlink.
5. **Layer resolution** — run all applicable layer resolvers in parallel (layers are independent per D2). Each fills its declared backlinks from ambient services (e.g., audit layer reads `CurrentUser`). No domain logic, no store queries.
6. **Merge + append** — the store merges handler-produced backlinks with layer-resolved backlinks, then appends with OCC.

See [append-pipeline-execution-order.md](./2026-06-30-append-pipeline-execution-order.md) for the full analysis of why this ordering matters.

### Handler blindness to layers

The handler receives only what the command author provided:

```typescript
.handler(({ payload, filterResults }, chain) =>
  // payload.projectId — from command input (domain backlink)
  // performedBy — NOT here, resolved by audit layer, invisible to handler
  chain.add({
    tag: "ProjectCreated",
    payload: { name: payload.name },
    backlinks: { org: payload.orgId }
    // performedBy is merged in at step 6, not here
  })
)
```

This means:
- Command handlers don't couple to infrastructure concerns
- The same handler works whether the audit layer is present or not
- Layer changes don't require handler changes

### Layer resolution affects `DraftEventChain`, not command input

Command input is the user's intent — it is not a 1:1 match with event payload + backlinks. The handler transforms command input into events, which can be a simple or complex translation. Layer resolution does not narrow the command's `.withInput()` schema.

What layer resolution affects is the **DraftEventChain**. Currently every handler manually includes actor backlinks:

```typescript
chain.add({
  tag: "TerminalInvalidated",
  payload: { reason: payload.reason },
  backlinks: {
    terminal: payload.terminalId,
    invalidatedBy: userData.id,  // ← this is what the layer would resolve
  }
})
```

With the audit layer, `performedBy` would be automatically merged at append time (step 6). The handler wouldn't include it in the chain. But this means `DraftEventChain`'s type system needs to understand that `performedBy` is **not a required slot** — because a layer provides it.

Currently `DraftEventChain` tracks `Required` (unfilled input slots) at the type level. If the sealed schema graph says `TerminalInvalidated` needs a `performedBy` backlink (via the audit layer), the chain would flag it as `Required` — causing a type error in the handler for not providing it.

The investigation: **how does `DraftEventChain` know which backlinks are layer-resolved?** The chain needs access to layer information from the sealed registry to subtract layer-resolved backlinks from its `Required` type. This is a non-trivial type-level change — `DraftEventChain` currently only knows about event definitions, not about layers.

This is worth investigating for **correctness and expressivity** — making it a type error to manually provide a layer-resolved backlink, and making it visible which backlinks the handler is responsible for vs. which are infrastructure. The practical code savings (removing `invalidatedBy: userData.id` lines) are modest given the file size, but the type-level clarity is meaningful.

### `.query()` survives

`.query()` is not governance — it's **data fetching for decision-making**. The handler needs query results to decide which events to emit (e.g., `SetSamplingTarget` reads existing increases/decreases to decide whether to emit `Set`, `Increased`, or `Decreased`). This is fundamentally different from invariants (which block the append) and layers (which fill backlinks).

`.query()` stays on the `CommandBuilder` as-is.

### Command-level invariants stay (for now)

The `InvariantBuilder` API is bulky but functional. Command-level invariants (`.require()`) handle the irreducible cases that can't be expressed as sealed-graph invariant templates. Redesigning the `InvariantBuilder` API is a separate effort — it doesn't block the layer system or sealed-graph invariants.

---

## 3. I — Protocol / Story Pattern

### What the chat proposed

The chat (Sections 26–27, 30–32) proposed protocols as composite abstractions that:
1. Define the event types they manage
2. Define transitions with cardinality (Unique, Repeatable, Terminal)
3. Generate commands (Transition Factory)
4. Provide lifecycle queries (Semantic Lens, Discovery API)

### What we actually need

Lifecycle enforcement through protocols is unnecessary because:

**Ordering is already enforced by backlinks.** `StintBegun` can't exist without `StandbyReady` because the backlink is required. The DAG makes it structurally impossible.

**Terminal states are handled by projectors, not the event store.** If `StintAborted` is appended and then `StintPaused` is appended after it (both with valid backlinks to the stint), the projector that builds the stint's current state sees `Aborted` and ignores the `Paused`. The event exists in the graph but has zero effect on any read model.

**The cost of prevention exceeds the cost of ignoring.** Building cardinality enforcement and terminal state tracking in the append path adds complexity to prevent events that are already harmless — the UI doesn't offer invalid actions, and projectors discard noise.

The meaningful value of protocols is **documentation and narrative context**.

### Protocol as documentation (merged with Storytelling Layer)

A protocol is a **descriptive metadata object** — it groups related events into a lifecycle narrative for `domain-docs`. It references events in the sealed schema graph but adds no enforcement, no generated commands, no invariants.

```typescript
const TrafficCountFieldExecution = defineProtocol("Traffic Count Field Execution", {
  // Narrative: explains the process in domain language
  narrative:
    "How a field researcher executes a traffic count at a road segment. " +
    "The FR travels to the segment, arrives, enters standby, then begins " +
    "a stint of timed vehicle observations. Stints can be paused/resumed " +
    "for breaks.",

  // Events: the lifecycle stages with roles and cardinality
  events: [
    { tag: "TripToSegmentStarted", role: "initial" },
    { tag: "ArrivedAtSegment", role: "transition" },
    { tag: "StandbyReady", role: "transition" },
    { tag: "StintBegun", role: "transition", cardinality: "1" },
    { tag: "StintPaused", role: "transition", cardinality: "N" },
    { tag: "StintResumed", role: "transition", cardinality: "N" },
    { tag: "StintAborted", role: "terminal" },
    { tag: "ObservationRecorded", role: "transition", cardinality: "N" },
  ],

  // Actors: who participates in this process
  actors: ["Field Researcher"],

  // Evolution: how this process changed over time
  evolution: [
    {
      date: "2025-03",
      description: "Initial implementation with manual segment selection",
    },
    {
      date: "2026-01",
      description: "Added OSM-sourced segments alongside freehand segments",
    },
    {
      date: "2026-06",
      description:
        "Shared terminal departure sequence with onboard/frequency surveys",
    },
  ],
})
```

### What `domain-docs` does with protocols

The `apps/domain-docs` app currently auto-generates from the EventRegistry. With protocols, it can additionally render:

- **Lifecycle diagrams**: visual flow from initial → transitions → terminals, with cardinality annotations
- **Narrative descriptions**: the `narrative` field rendered as introductory prose for each process
- **Actor context**: who participates and in what capacity
- **Evolution timeline**: how the process changed, linking to git history or design documents
- **Cross-protocol references**: when events participate in multiple protocols (e.g., `ArrivedAtSurveyStartLocation` appears in both onboard and frequency survey protocols)

### Relationship to event-sequence backlinks

[Event sequence backlinks](./2026-06-25-event-sequence-backlinks.md) and protocols serve different purposes:

| Concern | Mechanism | Purpose |
|---|---|---|
| Chain shape verification | Sequence backlinks (`ctx.seq()`) | Ensures the event's ancestry follows a specific multi-hop path at append time |
| Lifecycle documentation | Protocols (`defineProtocol()`) | Describes the intended lifecycle for domain-docs rendering |
| Ordering enforcement | Constitutive backlinks (`.add()`) | Makes it structurally impossible to create events out of order |
| State semantics | Projectors | Determines what the "current state" of an entity is by interpreting the event history |

These are complementary. A protocol describes the lifecycle. Sequence backlinks verify the chain. Backlinks enforce ordering. Projectors interpret meaning. No single mechanism tries to do everything.

### Candidate protocols for RouteLab

Based on the 6 migration chains in the event-sequence-backlinks doc:

1. **Traffic Count Field Execution**: TripStarted → Arrived → Standby → Stint → Observations
2. **Onboard Survey**: AssignmentCreated → Assigned → ArrivedAtStart → VehicleEntered → Boarding → Departed → TripEnded
3. **Frequency Survey**: AssignmentCreated → Assigned → ArrivedAtStart → VehicleEntered → Boarding → Departed
4. **Traffic Count Planning**: Segment → CoverageSchedule → CoverageSlot → CategoryObservation
5. **Questionnaire Response**: CampaignCreated → ZoneCreated → ArrivedAtZone → ResponseStarted → ResponseSubmitted
6. **Identification Survey**: AssignmentCreated → Assigned → SurveyStarted → Observations

Plus cross-cutting protocols:
7. **Assignment Lifecycle**: Created → Assigned → Published → (Cancelled | Completed)
8. **Entity Lifecycle**: Created → (Corrected)* → (Archived | Invalidated)

### Protocols as seeder input (Capability L)

Protocols have a second consumer beyond `domain-docs`: the `seed-eventstore` package. A protocol defines the lifecycle shape — a declarative seeder extends it with statistical parameters to generate realistic synthetic event histories.

Instead of writing imperative seeding functions per event chain, a seed definition is a declarative overlay on a protocol:

```typescript
const TrafficCountFieldExecutionSeed = defineSeed(TrafficCountFieldExecution, {
  // How many instances of this protocol to generate
  count: 500,

  // Duration distributions between events
  durations: {
    "TripToSegmentStarted → ArrivedAtSegment": {
      distribution: "normal",
      mean: "20m",
      stddev: "8m",
    },
    "ArrivedAtSegment → StandbyReady": {
      distribution: "uniform",
      min: "1m",
      max: "5m",
    },
    "StandbyReady → StintBegun": {
      distribution: "normal",
      mean: "3m",
      stddev: "1m",
    },
    "StintBegun → ObservationRecorded": {
      distribution: "exponential",
      rate: "30s",
    },
    "StintBegun → StintPaused": {
      distribution: "exponential",
      rate: "15m",
    },
    "StintPaused → StintResumed": {
      distribution: "normal",
      mean: "5m",
      stddev: "2m",
    },
  },

  // Cardinality distributions (for N-cardinality events)
  counts: {
    ObservationRecorded: { distribution: "poisson", mean: 45 },
    StintPaused: { distribution: "poisson", mean: 1.5 },
  },

  // Terminal probability (what fraction of stints abort vs complete normally)
  terminals: {
    StintAborted: 0.05, // 5% of stints abort
  },

  // Payload generators (per event)
  payloads: {
    ObservationRecorded: () => ({
      vehicleType: faker.helpers.arrayElement(["minibus", "bus", "microbus"]),
      passengerCount: faker.number.int({ min: 0, max: 60 }),
    }),
  },
})
```

The seeder walks the protocol's event list, respects cardinality, samples from the duration distributions, and produces a `DraftEventChain` for each instance. No imperative loop — just declarative parameters on top of the protocol structure.

This connects protocols to two downstream consumers:
- **`domain-docs`**: renders lifecycle diagrams, narratives, and evolution timelines
- **`seed-eventstore`**: generates statistically realistic synthetic event histories from protocol + seed definition

---

## 4. Summary: What Lives Where

```
EventRegistry
  .add()          ← events, payloads, constitutive backlinks
  .revisePayload() / .reviseStructure()  ← evolution
  .use(Layer)     ← attributive backlinks (audit, geofencing, etc.)
  .seal()         ← locks schema graph

defineProtocol()  ← lifecycle documentation + seeder input (on sealed registry)
defineInvariant() ← reusable template-based invariants

CommandBuilder
  .withInput()    ← command input schema (user intent, not 1:1 with event shape)
  .emits()        ← which events this command can produce
  .require()      ← invariants: bespoke + template-based (all pre-handler)
  .query()        ← data fetching for handler decision-making
  .handler()      ← intent → events (handler provides all backlinks manually for now)

Append Pipeline
  Phase A (pre-handler):
    1. Parse input
    2. Run .require() invariants
    3. Run .query() data fetching
    4. Handler execution → DraftEventChain
  Phase C (post-handler):
    5. Layer resolution (parallel, ambient only)
    6. Merge layer backlinks + handler backlinks
    7. Append with OCC
```

---

## 5. Resolved Questions

### Q1. Protocol registration — resolved

Protocols are declared on the sealed registry via `.protocol()`. This ensures type-checking: referenced event tags are validated against the schema graph at compile time. Documentation drift (a protocol claiming `StintBegun → StandbyReady` when the backlink actually points elsewhere) is caught as a type error.

### Q2. Audit layer migration strategy — resolved

No migration strategy needed — there is no production data. The schema changes directly: replace all actor `*By` backlinks with `performedBy` via `.use(AuditLayer)`, update projectors and commands.

### Q3. Layer resolution error handling — deferred

Automatic layer resolution is deferred. Currently the handler provides all backlinks manually, including `performedBy` from `userData`. When automatic resolution is implemented, the resolver failure behavior will be: the Effect context must provide the required service (`CurrentUser`). If absent, the Effect fails at the type level — the call site can't compile without providing it. No runtime opt-out mechanism; the toggle is at the service implementation level (real user vs. system user).

### Q4. Commands opting out of layers — resolved

Commands cannot opt out of layers. The registry is always the same everywhere (with all layers applied). The toggle is at the **service implementation level**: `CurrentUser` resolves to a real user in production, a system user in dev/test/migration. Events always have `performedBy` — the value changes, the structure doesn't.
