> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-invariant-taxonomy-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Invariant Taxonomy — Design Investigation (WIP)

**Status:** superseded by [2026-06-30-layer-alternatives-and-objectives.md](2026-06-30-layer-alternatives-and-objectives.md) — layer abstraction rejected

> How invariants migrate from command-level ceremony to declarative event-level governance. Part of the [Layered Registry](./2026-06-29-layered-registry-dependency-map.md) design (Capability C).

---

## 1. The Problem with Command-Level Invariants

The current system defines invariants in `packages/events/src/commands.ts` using `InvariantBuilder` and `UserScopedInvariantBuilder`. Each invariant is a computation that:
1. Receives input (mapped from command payload)
2. Filters events from the event store
3. Runs an effect that returns true or false

Commands bind invariants via `.require(key, invariant, mapFn)`, where `mapFn` transforms command inputs to invariant inputs.

### What's wrong with this

**Invariants are coupled to commands, not events.** If three commands can emit `ZoneCreated`, each must independently wire the zone name uniqueness check. The invariant is a property of `ZoneCreated` (no two zones with the same name under the same module), not of `CreateZone` (the user action).

**Ceremony outweighs substance.** The `InvariantBuilder` API requires defining an input schema, a filter factory, and a validation effect — then binding it to each command with a mapper function. Most of the 28 invariants follow one of a few templates (uniqueness, reachability, cardinality balance), but each is implemented as a bespoke computation.

**Invariants enforce multi-hop constraints, not direct backlinks.** Direct backlinks (one-hop references) are already structurally enforced by the schema graph — if `Processed` has a backlink to `Validated`, the DAG makes it impossible to create `Processed` without `Validated`. Invariants address what backlinks *can't* enforce: multi-hop reachability queries, commutativity across paths, uniqueness within a scope, cardinality limits. These are constraints that require looking beyond the immediate event and its direct backlinks.

### The shift

Move invariants from commands to event definitions wherever the invariant is about the event itself (a domain truth) rather than about the command's specific intent. Commands become thinner — they express the user's action mapped to event emission. The event definition carries its own governance.

This parallels how backlinks evolved. Backlinks were once a thing commands manually wired. Then they became part of the event definition (`EventRegistry.add()` + `DraftEventChain`). Invariants follow the same trajectory — from command-level ceremony to declarative governance on the event definition.

---

## 2. Invariants Are Not Structural Guarantees

A critical distinction: invariants are **append-path governance**, not structural guarantees that readers can depend on.

If a uniqueness rule for terminal names exists today, it could be suspended tomorrow. Old events that violated the rule (before it was added) or future events (after it's removed) are perfectly valid entries in the event store. Any reader of events must not assume invariants hold across the full history.

This means:
- Invariants do not change event definitions (payload or backlinks)
- The schema graph (events + backlinks) is built first, independently of invariants
- Invariants are governance rules declared *on top of* the sealed schema graph
- They affect the write path only — the read path sees events as-is

**Terminology**: we avoid calling invariants "structural." They are **governance rules** — append-time checks that can be added, removed, or suspended without affecting the schema graph or stored events.

---

## 3. Two Classes of Invariants (by What They Query)

### 3.1 Graph Invariants (Topological)

Queries over **backlinks only**. They ask about the topology of the DAG — the shape of relationships between events. No payload data is involved.

**Examples from the codebase:**

- **Commutativity**: "The path from `SurveyLinkedToAssignment` through `assignedVia → assignment → trip` must resolve to the same event ID as the `survey → trip` path." Two paths must commute to the same node.
- **Reachability / active state**: "Has a `TerminalInvalidated` event been appended that traces to this `TerminalAdded`?" This is a path existence query — does a terminating event exist in the downstream cone of the creation event?
- **Cardinality**: "At most one `OnboardSurveysEnabledInProject` event exists under this `ProjectCreated` ancestor." This is a count query on the set of events reachable via a specific backlink path.

**Analogy**: These are the event store equivalent of **referential integrity and foreign key constraints** in SQL. They're about the consistency of relationships.

**Current invariants that are graph invariants:**

| Current Invariant | Graph Query |
|---|---|
| `ProjectNotArchived` | No `ProjectArchived` reachable from this `ProjectCreated` |
| `TrafficCountCategoryIsNotRetired` | No `TrafficCountCategoryRetired` reachable from this category |
| `TrafficCountSegmentIsNotArchived` | No `TrafficCountSegmentArchived` reachable from this segment |
| `*IsNotCancelled` (5 variants) | No `*Cancelled` reachable from this entity |
| `*NotAlreadyInvalidated` (5 variants) | No `*Invalidated` reachable from this entity |
| `QuestionnaireCampaignIsNotArchived` | Balance: `Archived` count == `Unarchived` count (net-zero) |
| `QuestionnaireCampaignZoneIsNotArchived` | Same balance pattern |
| `QuestionnaireCampaignQuotaCategoryIsNotArchived` | Same balance pattern |
| `OrgQuestionnaireSchemaPresetIsNotArchived` | Same balance pattern |
| `SingletonModuleNotAlreadyEnabled` | At most one module-enabled event under this project |
| `ModuleIsEnabledInProject` | At least one module-enabled event under this project |
| `TrafficCountAssignmentIsPublished` / `IsNotPublished` | Balance between Published/Unpublished events |
| `TrafficCountSegmentCoverageScheduleHasNoActiveSlots` | Slot count == cancelled slot count |
| `SurveyNotYetValidated` | No `Accepted` or `Rejected` reachable from this survey |
| `SurveyIsAccepted` | At least one `Accepted` reachable from this survey |
| `SurveyNotAlreadyMapMatched` | No `MapMatched` reachable from this survey |
| `SurveyIsMapMatched` | At least one `MapMatched` reachable from this survey |

**Count: 22 of 28 invariants** are graph invariants.

These all follow a small number of templates:
1. **"Not terminated"**: No lifecycle-ending event exists in the downstream cone → `requireActive(terminatorTag)`
2. **"Balance is zero/positive"**: Count of event A == count of event B → `requireBalance(tagA, tagB, "equal" | "aGreater")`
3. **"Singleton"**: At most one event of this type under an ancestor → `cardinality: "1"`
4. **"Prerequisite exists"**: At least one event of a specific type under an ancestor → `requireExists(tag)`
5. **"Paths commute"**: Two backlink paths resolve to the same event → `commute(pathA, pathB)`

### 3.2 Data Invariants (Payload-Dependent)

Queries that involve **payload values**. They combine a graph traversal (to find relevant events) with a comparison on payload fields. The data comes from the command input, which maps to the event payload.

**Examples from the codebase:**

| Current Invariant | What It Checks |
|---|---|
| `ProjectNameIsUnique` | No other `ProjectCreated` under the same org has `name == input.name` |
| `CampaignNameUniqueInProject` | No other active `CampaignCreated` under the same project has `name == input.name` |
| `ZoneNameUniqueInCampaign` | No other active `ZoneCreated` under the same campaign has `name == input.name` |
| `QuotaCategoryNameUniqueInCampaign` | Same pattern for quota categories |
| `TerminalNameIsUnique` | No other active `TerminalAdded` under the same network model has `nameEn == input.nameEn` |
| `AgencyNameIsUnique` | Same pattern for agencies |
| `TimeWindowDoesNotOverlap` | No other `TimeWindowDefined` under the same project has overlapping day/time ranges |
| `TrafficCountCoverageSlotsBelongToSchedule` | All provided slot IDs exist under the given schedule |

**Count: 6 of 28 invariants** are data invariants (uniqueness by payload field). Plus 2 special cases (`TimeWindowDoesNotOverlap` — temporal range comparison, `TrafficCountCoverageSlotsBelongToSchedule` — set membership).

**Note**: The uniqueness invariants follow a single template: "no other active event of type T under ancestor A has payload field F equal to the new event's F value." When expressed at the event level rather than the command level, the invariant is stated in terms of the event's own payload — not the command's input.

### 3.3 Cross-Aggregate Invariants

One invariant doesn't fit either category cleanly:

**`UserHasNoActiveSurvey`** — aggregates across 3 survey types (identification, onboard, frequency), checking that total starts minus total ends equals zero for a given user. This is:
- User-scoped (the user identity comes from auth, not domain payload)
- Cross-aggregate (spans multiple survey types)
- A balance check, but across heterogeneous event types

This is the kind of invariant that likely stays at the command level — it's genuinely about the command's context (who is the acting user) and spans multiple event families.

---

## 4. Invariant Templates on Commands

### Discarded: Sealed-graph `.invariant()` API

An earlier iteration proposed declaring invariants on the sealed schema graph (`.seal().invariant()`), with post-handler validation — the handler would produce events, then invariants would validate them before append (the "handler as proposer" model).

**This was discarded** for the following reasons:

1. **Readability**: `.require(invariant, mapFn)` on the command is explicit about what gets validated and when. Post-handler validation is unfamiliar and makes the handler's return type dishonest — it returns events that might still be rejected.

2. **Simplicity**: The traditional CQRS pattern (validate → decide → persist) is clean. Splitting validation into pre-handler and post-handler phases adds cognitive load without proportional benefit.

3. **Mapping is unavoidable**: An invariant defined on an event needs input (e.g., the `name` to check for uniqueness). Before the handler runs, there's no event — only command input. Running the invariant pre-handler requires a mapping function from command input to invariant input, which is exactly the `.require()` ceremony. Post-handler avoids the mapping (the invariant reads directly from the event) but at the cost of the problems above.

4. **Handler as proposer breaks CQRS semantics**: In traditional CQRS, the command handler is the authority — if it returns events, they're valid. Making the handler a "proposer" whose output can be rejected by a separate phase is a non-standard pattern that would surprise developers.

5. **Entity language leaks into event definitions**: A uniqueness constraint on `TerminalAdded.nameEn` implicitly treats the event as an entity — "this event *is* the terminal, and terminals have unique names." But `TerminalAdded` is a point in time, not an entity. The "terminal" is a projection-level concept constructed by the `NetworkModelProjector`. Placing the invariant next to the event definition on the sealed graph creates a conceptual leak where the schema graph's temporal language (events as facts that happened) is contaminated with entity language (events as things with properties).

   Commands don't have this problem. "Before creating a terminal, check that the name is unique" is naturally imperative — it's an action gated by a rule enforced *right now*. The invariant matches the temporal, motion-aligned nature of commands.

6. **Immutability makes schema-graph invariants inconsistent with old data**: The event store is strictly immutable and append-only. If a uniqueness invariant is declared on the schema graph, it becomes part of the event's "definition." But old events may violate it — they were appended before the invariant existed. Unlike an RDBMS where `ALTER TABLE ADD CONSTRAINT` validates all existing rows (and fails if they violate), immutable events can't be migrated or "fixed." They are facts that happened.

   This creates an irreconcilable tension: either the invariant is retroactively false (old events violate it, making the schema graph description mathematically inaccurate), or you need event migration (which contradicts the append-only guarantee).

   Commands avoid this entirely. A command says "from now on, I enforce this rule." Old events are irrelevant — they were produced by old commands under old rules. The write path is inherently temporal: rules apply at the moment of action. The data at rest is the historical record, unencumbered by rules that didn't exist when the events were created.

7. **Projectors must handle the full history regardless**: Because the event store is immutable and invariants are write-path-only, projectors must handle events from any era — including events that predate any invariant. A uniqueness invariant added in 2026 doesn't mean terminals were unique in 2025. The projector's read model must account for the possibility of duplicate names in historical data. This is the natural consequence of the write/read path decomposition: the schema graph describes what events *can* look like structurally (payload + backlinks), but not what *constraints were active* when each event was appended. Cardinality, uniqueness, and other governance rules are ephemeral properties of the write path, not permanent properties of the data.

### What we keep: invariant templates

The invariant *templates* (`requireActive`, `unique`, `commute`, etc.) remain valuable — they replace bespoke `InvariantBuilder` chains with concise declarative definitions. But they live as **standalone reusable objects** wired into commands via `.require()`, not as declarations on the sealed graph.

```typescript
// Template-based invariant definition — concise, reusable
const ZoneNameUniqueInCampaign = defineInvariant({
  name: "Zone Name Unique in Campaign",
  code: "INV-QS-003",
  rule: "unique",
  event: "QuestionnaireCampaignZoneCreated",
  field: "name",
  scope: "QuestionnaireCampaignCreated",
  unless: "QuestionnaireCampaignZoneArchived",
})

// Command wires it explicitly — same as today, less ceremony
cmdRegistry.defineCommand("CreateQuestionnaireCampaignZone", { ... })
  .withInput(S.Struct({ name: S.NonEmptyString, campaignId: S.UUID }))
  .emits(["QuestionnaireCampaignZoneCreated"])
  .require("zoneNameUnique", ZoneNameUniqueInCampaign, (input) => ({
    name: input.name,
    campaignId: input.campaignId,
  }))
  .handler(...)
```

The template handles filter construction, stream processing, and boolean logic internally. The command provides the mapping. All validation runs before the handler. The handler's return type is honest.

### Graph invariant templates

```typescript
// "Entity must not be terminated"
const TerminalIsActive = defineInvariant({
  name: "Terminal Is Active",
  code: "INV-NETWORK-001",
  rule: "requireActive",
  event: "TerminalAdded",
  terminator: "TerminalInvalidated",
})

// "At most one per scope"
const OnboardModuleSingleton = defineInvariant({
  name: "Onboard Module Singleton",
  code: "INV-PM-001",
  rule: "singleton",
  event: "OnboardSurveysEnabledInProject",
  scope: "ProjectCreated",
})

// "Two paths must commute"
const SurveyAssignmentTripsCommute = defineInvariant({
  name: "Survey Assignment Trips Match",
  code: "INV-DC-001",
  rule: "commute",
  event: "SurveyLinkedToAssignment",
  paths: [
    ["assignedVia", "assignment", "trip"],
    ["survey", "trip"]
  ],
})
```

### Data invariant templates

```typescript
// "Unique payload field within scope"
const TerminalNameUnique = defineInvariant({
  name: "Terminal Name Unique",
  code: "INV-NETWORK-002",
  rule: "unique",
  event: "TerminalAdded",
  field: "nameEn",
  scope: "NetworkModelCreated",
  unless: "TerminalInvalidated",
})
```

### Custom escape hatch

```typescript
// For irreducible cases
const TimeWindowNoOverlap = defineInvariant({
  name: "Time Window No Overlap",
  code: "INV-PM-002",
  rule: "custom",
  event: "TimeWindowDefined",
  scope: "ProjectCreated",
  validate: (newEvent, siblings) =>
    Effect.succeed(siblings.every(s => !overlaps(newEvent.payload, s.payload)))
})
```

---

## 5. What Changes

### Replaces bespoke `InvariantBuilder` with templates

All 28 current invariants can be expressed as template-based `defineInvariant()` calls. They remain wired into commands via `.require()`, but the invariant definitions themselves become more concise:

| Pattern | Count | Template |
|---|---|---|
| "Entity is active" (not archived/cancelled/invalidated) | 16 | `requireActive(terminator)` |
| "Balance" (published == unpublished, etc.) | 4 | `requireBalance(tagA, tagB)` |
| "Singleton per scope" | 1 | `singleton(scope)` |
| "Prerequisite exists" | 1 | `requireExists(tag, scope)` |
| "Name uniqueness within scope" | 6 | `unique(field, scope, unless?)` |
| **Total** | **28** | — |

### Stays as bespoke invariants (command-level)

| Invariant | Reason |
|---|---|
| `TimeWindowDoesNotOverlap` | Complex payload comparison (temporal ranges) — use `custom` template or keep as `InvariantBuilder` |
| `TrafficCountCoverageSlotsBelongToSchedule` | Set membership verification — command-specific |
| `UserHasNoActiveSurvey` | Cross-aggregate, user-scoped, spans 3 survey types |

### New invariant class: commutativity

Not currently implemented, but the codebase has implicit commutativity requirements:
- Survey-to-assignment trip matching
- Any case where two backlink paths should resolve to the same ancestor

The `commute` template enables expressing these as first-class invariants — a capability that doesn't exist in the current `InvariantBuilder` at all.

---

## 6. Named Invariants as First-Class Objects

Regardless of where they're defined (event-level or command-level), all invariants share a common metadata structure:

```typescript
interface InvariantMetadata {
  readonly name: string        // Human-readable: "Terminal Name Uniqueness"
  readonly code: string        // Machine-readable: "INV-NETWORK-001"
  readonly description: string // Domain language: "No two active terminals in the
                               // same network model may share the same English name"
}
```

This metadata is the **single source of truth** consumed by:
- **The append pipeline** — to enforce the rule and produce structured errors
- **The UI** — to show "why can't I do this?" with the invariant's description
- **The API** — to return structured error codes, not "Internal Server Error"
- **Domain documentation** — auto-generated from the registry, including governance rules

### Structured error objects

When an invariant fails, the system returns a diagnostic, not a string:

```typescript
interface InvariantViolation {
  readonly status: "INVARIANT_VIOLATED"
  readonly invariant: InvariantMetadata
  readonly evidence: InvariantEvidence
}

// For graph invariants:
interface GraphInvariantEvidence {
  readonly _tag: "GraphEvidence"
  readonly satisfiedPath: string        // "(TerminalAdded) -> (NetworkModelCreated)"
  readonly failedAt: string             // "Found existing TerminalAdded with same nameEn"
  readonly conflictingEventId?: string  // ID of the conflicting event
}

// For data invariants:
interface DataInvariantEvidence {
  readonly _tag: "DataEvidence"
  readonly field: string                // "nameEn"
  readonly value: unknown               // "Downtown Terminal"
  readonly conflictingEventId: string   // ID of the event that already has this value
}
```

---

## 7. Relationship to Layers and Commands

### Invariants live on commands, not on layers or the sealed graph

After iterating through three positions (D7 original: "invariants belong to layers" → revised: "invariants belong to the sealed graph" → final: "invariants belong to commands"), the conclusion is:

**Invariants are wired into commands via `.require()`.** This preserves the traditional CQRS pattern: validate → decide → persist. The handler runs after validation, and its return type is honest — events it returns will be persisted.

The sealed-graph `.invariant()` API was discarded because it required post-handler validation (the "handler as proposer" pattern), which breaks CQRS semantics and makes the pipeline harder to reason about. See Section 4 for the full rationale.

### What layers do vs. what invariants do

| Concern | Mechanism | When it runs |
|---|---|---|
| Add attributive backlinks to events | Layers (`.use()`) | After handler, before append |
| Validate business rules | Invariants (`.require()`) | Before handler |
| Provide data for handler decisions | Queries (`.query()`) | Before handler |

Layers and invariants are completely independent. A layer adds a `performedBy` backlink. An invariant checks that a terminal name is unique. Neither depends on the other.

### Invariant templates reference the schema graph

Although invariants live on commands, the *templates* (`defineInvariant()`) reference event tags, backlink paths, and payload fields from the schema graph. The schema graph provides the vocabulary — which events exist, what backlinks they have, what payload fields they carry. The templates use this vocabulary to define concise, reusable invariant definitions.

This means invariant templates can be validated at definition time (do the referenced tags and paths exist in the registry?), even though they're enforced at command execution time.

---

## 8. Soft Constraints and Policies (Out of Scope)

The chat's "Trinity of Invariants" includes a third class: **soft constraints** — eventually consistent rules enforced asynchronously by stream processors that emit violation events.

These are closer to the **Policy Engine** (Capability J in the dependency map) than to the invariant taxonomy. They don't belong on the sealed schema graph — they're reactive event generators, not append-path governance.

Soft constraints are deferred to a separate investigation.

---

## 9. Decisions Made

### D1. `.seal()` is explicit and enforced by the type system

`.seal()` returns a different type that prevents further `.add()`, `.revise*()`, or `.use()` calls. This enforces the boundary between structure definition and usage.

```
EventRegistry → .add() / .revise*() / .use() → .seal() → SealedRegistry
```

No mixing. Structure definition is a closed phase.

### D2. Template coverage is sufficient for now

The 5 graph templates + 1 data template + `custom` escape hatch cover all 28 current invariants. In the future, these templates could be generalized as queries in a restricted subset of the Cypher language. The current named rules (`requireActive`, `commute`, `unique`, etc.) are more readable than a Cypher DSL and sufficient for the existing domain.

### D3. Invariant removal is source-code removal

Invariants are not versioned or persisted. To remove an invariant, delete the `defineInvariant()` call and the `.require()` references from commands. Old events appended under the old governance are unaffected — they're already in the store. The invariant set is whatever the current source code declares.

This follows from the principle that invariants are governance, not structural. The event store does not record which invariants were active when an event was appended.

### D4. Invariants live on commands, not on the sealed graph (revised)

The sealed-graph `.invariant()` API was discarded. Invariants are wired into commands via `.require()`, running before the handler. See Section 4 for the full rationale (readability, simplicity, CQRS semantics, unavoidable mapping).

Invariant *templates* (`defineInvariant()`) are standalone reusable objects that reference the schema graph's vocabulary (event tags, backlink paths, payload fields). They replace bespoke `InvariantBuilder` chains with concise declarative definitions.

---

## 10. Resolved Questions

### Q1. Performance of graph invariants at append time — resolved

Because the invariant templates are declarative structures (not arbitrary bespoke computations like the existing `InvariantBuilder`), the event store service can optimize their execution. Two complementary strategies:

**In-memory data structures**: The event store can maintain indexed data structures (hash maps, bloom filters, bitmap indexes) that are kept in sync with the event stream. For example:
- `requireActive(terminator)` → maintain a `Set<EventId>` of terminated entities, check membership in O(1)
- `unique(field, scope)` → maintain a `Map<scope, Set<fieldValue>>`, check membership in O(1)
- `singleton(scope)` → maintain a `Map<scope, boolean>`, check in O(1)

**Postgres-level indexes**: For persistent optimization, the event store can create specialized indexes:
- GIN indexes on the JSONB payload column for `unique` invariants (enabling fast payload field lookups within a scope)
- Partial indexes for `requireActive` (index only non-terminated entities)
- Unique partial indexes for `singleton` constraints

The key enabler is that the invariant templates are a **closed set of known patterns** — the event store knows exactly what kind of query each template produces and can choose the optimal execution strategy. This is fundamentally different from the current `InvariantBuilder` where each invariant is an opaque `Effect<boolean>` that the store can't introspect or optimize.

The sealed schema graph gives the event store all the information it needs at startup: which invariants exist, what templates they use, which tags and backlink paths they reference. The store can build its indexes and in-memory structures accordingly.

### Q2. How do invariants interact with `.reviseStructure()` — resolved

When the schema graph changes via `.add()` or `.reviseStructure()`, the sealed schema graph object is naturally recreated (it's derived from the registry). Invariants declared on the sealed graph are **type-checked against the latest schema types** — if a backlink path referenced by an invariant no longer exists after a structural revision, the type system catches it at compile time.

For example, if `ProjectCreated` gains a `workspace` backlink and the developer wants to re-scope `ProjectNameIsUnique` from `OrganizationCreated` to `WorkspaceCreated`, they update the `.invariant()` call. The type system verifies the new `scope` path exists in the sealed graph.

No runtime migration of invariants is needed. Invariants are source-code declarations checked at compile time against the current schema.

### Q3. Invariant metadata in the API surface — resolved, needs deep dive

Yes — the sealed registry should expose all declared invariants and their metadata. This enables:

**Domain documentation** (`apps/domain-docs`): Auto-generated pages listing all governance rules alongside the event schema graph. Each invariant's `name`, `code`, and `description` become part of the domain's living documentation. This transforms the docs from "here are the events" to "here are the events and the rules that govern them."

**Write API error types** (`apps/observer-write-api`): The GraphQL mutation error type can be auto-generated from invariant metadata. Instead of a generic `InvariantViolationError`, the API returns a discriminated union of specific violation types — each with the invariant's `code`, human-readable `description`, and structured evidence.

**UI pre-flight** (`apps/react-tanstarter`): The frontend can query "what invariants apply to this event?" and check them before the user submits. Invariant descriptions become the basis for form-level guidance: "This name is already taken in this project" (from `ProjectNameIsUnique`).

**GraphQL schema generation**: Each invariant template maps to a predictable error shape:
- `requireActive` → `{ code, entityId, terminatedBy: EventId }`
- `unique` → `{ code, field, value, conflictingEventId }`
- `commute` → `{ code, pathA, pathB, resolvedToA: EventId, resolvedToB: EventId }`

The write API can auto-generate these as GraphQL error union members from the sealed registry's invariant declarations.

---

A dedicated investigation is needed for the downstream utilization:
1. How `observer-write-api` auto-generates typed error responses from invariant metadata
2. How `domain-docs` renders governance rules alongside the event graph
3. How the UI consumes invariant metadata for pre-flight validation and contextual error messages
4. The exact `InvariantViolation` discriminated union type and its per-template evidence shapes
