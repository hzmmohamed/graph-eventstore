> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-design-index.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# EventRegistry Redesign — Document Index

**Status:** done — index

> Navigation guide for the design documents produced during the investigation of the RouteLab EventRegistry evolution. Started June 29, 2026; ongoing. Began as an exploration of composable business logic layers, concluded with a simpler architecture: a flat shared event graph with specific mechanisms for each concern. Extended July 2026 with formal foundations, event modeling principles, and survey-assignment relationship analysis.

---

## Reading Order

### 1. Context

**[Schema Graph Gemini Chat Index](./schema-graph-gemini-chat-index.md)** — Reference only. A 79-section index to the ~9,000-line Gemini conversation that sparked this investigation. Consult when a design document references a specific chat section. Do not read cover-to-cover.

### 2. Architecture overview (read first)

**[Capability Dependency Map](./2026-06-29-layered-registry-dependency-map.md)** — Start here. Maps 12 capability clusters (A–L) from the Gemini chat, their dependencies, and a phased implementation order. Note: this document was written early in the investigation and describes a layer-centric architecture. The final resolution (no layer abstraction) simplifies the implementation significantly — see the updated implementation priority at the bottom of this index.

**[Design Investigation](./2026-06-29-layered-registry-design-investigation.md)** — Read second. Contains the `@effect/typeclass` verdict (not suitable — use builder pattern) and seven design decisions (D1–D7) that explored the layer system in depth. D7 was revised twice. Many of these decisions informed the final conclusion even though the layer abstraction itself was ultimately discarded.

### 3. Versioning (read third)

**[Structural Backlink Versioning](./2026-06-29-structural-backlink-versioning.md)** — Proposes `.reviseStructure()` to evolve constitutive backlinks without cascading `_v2` bumps. The [Type-Safe Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) supersedes this with the bolder position: abolish `_v1`/`_v2` suffixes entirely, tags become plain names, `.revisePayload()` alongside `.reviseStructure()`, `Schema.Union` read pipeline.

### 4. Invariants (read fourth)

**[Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md)** — Classifies all 28 existing invariants into graph invariants (22) and data invariants (6). Contains 7 reasons why invariants can't live on the schema graph (entity language leakage, immutability incompatibility, CQRS semantics). Invariants live on commands via `.require()`.

**[Invariant Naming and Semantics](./2026-06-30-invariant-naming-and-semantics.md)** — Analyzes the naming gap (current names describe checks, not business rules). Full classification of all 32 invariants by usage count (11 shared, 15 single-use, 6 unused). Key finding: `LineageEventFilter` with JSON Logic payload matching is already the invariant engine — invariants reduce to three primitives: filter + count (23 invariants), filter + balance (7), and custom (2). No `defineInvariant()` needed — shared preconditions are plain filter-factory functions.

### 5. Pipeline and integration (read fifth)

**[Smart Constructor, Audit, and Protocols](./2026-06-29-smart-constructor-audit-layer-protocols.md)** — The append pipeline, audit `actorAccountCreation` consolidation, protocols as documentation + seeder input, and the `defineSeed()` API. Note: the pipeline description references layers; the post-handler layer resolution phase is retained as a future mechanism for ambient backlink filling (currently deferred — handlers provide all backlinks manually).

**[Append Pipeline — Execution Order](./2026-06-30-append-pipeline-execution-order.md)** — Phase A (pre-handler: invariants + queries), Phase B (handler), Phase C (post-handler: ambient resolution + append). Documents why all invariant validation is pre-handler.

### 6. Layer investigation and resolution (read sixth)

**[Layer Alternatives and Objectives](./2026-06-30-layer-alternatives-and-objectives.md)** — The culmination of the layer investigation. Four alternatives explored, critical analysis, and the final resolution: **no layer abstraction needed**. The shared event graph with specific mechanisms for each concern is the right model. Read this to understand why the investigation concluded that layers are a solution looking for a problem in RouteLab's domain.

### 7. Backlink naming and structural commutativity (read seventh)

**[Backlink Naming and Structural Commutativity](./2026-06-30-backlink-naming-and-structural-commutativity.md)** — Two findings: (1) verb-noun backlink keys (`terminalAddition` not `terminal`) to honor the temporal nature of event sourcing; (2) structural commutativity as a property of event definitions — backlink paths that must converge to a common ancestor. Introduces `commutes` on `.add()` with `{ pathA, pathB }` rules, `{ key, narrow }` for union backlinks, and `convergesTo` shorthand for large unions. Distinguishes structural (meaning-dependent) from transient (governance) commutativity and from authorization "V" paths.

**[Structural Commutativity Catalogue](./2026-06-30-structural-commutativity-catalogue.md)** — All 50 events (21% of 235) with concrete `commutes` definitions using the `{ pathA, pathB }` format. 8 convergence ancestors ranked by frequency. Identifies that `EvidenceFromSurveyDataAttached` (29×3 union) requires the `convergesTo` shorthand.

### 8. Authorization (read eighth)

**[Authorization as Graph Traversal](./2026-07-01-authorization-as-graph-traversal.md)** — ReBAC requires the actor to be a graph node. All ~100 commands analyzed: 3 authorization patterns (org-level ~10, project-level ~90+, identity-level 1), all expressible as graph reachability. Write-side: `.authorize(input, userData)` separate from `.require(input)`. Read-side: PostGraphile ReBAC plugin injects WHERE clauses from a dedicated auth projector — projectors stay pure, evolution centralized in one plugin.

### 9. Event store design principles (read ninth)

**[Event Store Design Principles](./2026-06-30-eventstore-design-principles.md)** — Guiding principles for what belongs in the store infrastructure vs. the domain layer. Key distinctions: timestamps are infrastructure, identity is domain; metadata is scalars, backlinks are graph references; structural properties (the store enforces) vs. governance (commands enforce). Includes the deployment-scoped metadata schema proposal and the actor identity case study.

### 10. Remaining work

**[Remaining Topics](./2026-06-30-remaining-topics.md)** — Policy Engine (J), Pre-flight UX (K), Visualization (D), GDPR, subdomain composition. Dismissed: XOR edges, morphism taxonomy, category theory formalization.

### 11. Formal foundations (July 2026)

**[Formal Foundations — Graph Sketch Theory](./2026-07-02-formal-foundations-graph-sketch.md)** — Connects the EventRegistry to established mathematics. Schema graph = sketch (Barr & Wells). Commutativity = pullbacks. `.deprecate()` = DPO graph rewriting. Union backlinks = coproducts. 19 academic references including Rocha's typed graph theory (reduced normal form = schema graph), Ehrig's typed attributed graph transformation (closest formal match), and Fiore's DAG algebra.

### 12. Preconditions vs invariants (July 2026)

**[Preconditions vs Invariants — The Imperative/Declarative Duality](./2026-07-03-preconditions-vs-invariants-duality.md)** — Theoretical exploration of domain rules as imperative preconditions (paired with commands) vs declarative invariants (standalone constraints). Documents the fully general declarative view (invariants as universal quantifiers over the store), why preconditions ARE narrowed invariants (quantifier elimination via command input), and why the declarative-on-registry approach was explored and rejected. References: Design by Contract (Meyer), Hoare Logic, Liskov's ADT invariants, Wadler's Expression Problem.

### 13. Commutativity enforcement (July 2026)

**[Commutativity Enforcement Design](./2026-07-03-commutativity-enforcement-design.md)** — Design for write-path, read-path, and startup enforcement of `commutes` rules.

**[Commutativity Enforcement Plan](./2026-07-03-commutativity-enforcement-plan.md)** — Implementation plan for the enforcement.

**[Commutativity Enforcement Prompt](./2026-07-03-commutativity-enforcement-prompt.md)** — Self-contained prompt for an agent to implement enforcement.

### 14. Survey–assignment relationship (July 2026)

**[Survey–Assignment Relationship Modeling](./2026-07-05-survey-assignment-relationship-modeling.md)** — The three-process model (assignment → commute → survey), why self-assignment uses `AssignmentAssigned` (authorization distinction, not structural), commute–assignment structural coupling, raw physical events vs domain facts, no redundant backlinks. Documents the removal of `SurveyLinkedToAssignment` (not a domain event) and `AssignmentSelfAssigned` (structurally identical to `AssignmentAssigned`).

**[Optional Backlinks Investigation](./2026-07-05-optional-backlinks-investigation.md)** — Explores optional backlinks for the survey-assignment case. Resolution: keep mandatory — the assignment is always real (even for ad-hoc surveys). Documents structural isomorphism vs semantic identity, two orthogonal axes (temporal intent + origination path), the non-unified model cost analysis (+12 events, ×3 unions, +30 commutativity rules), and assignment naming suggestions (`*Scheduled` variants).

### 15. Backlink evolution API (July 2026)

**[Backlink Evolution API Design](../2026-07-12-backlink-evolution-api-design.md)** — Supersedes `.reviseStructure()`. Three granular operations: `.addBacklink()` (add with migration, append commutes), `.deprecateBacklink()` (remove from types, strip at read time, replace commutes if key is in paths), `.renameBacklink()` (key rename, auto-rewrite commutes). Type-level enforcement via `commutesRootKeys` + runtime safety net at `seal()`. Read pipeline normalizes: strip deprecated, map renamed, fill added.

### 16. Implementation artifacts

**[Batch 1 Mechanical Rename Plan](./2026-07-02-batch1-mechanical-rename.md)** — Implementation plan for the Batch 1 rename.

**[Batch 1 Backlink Audit Criteria](./2026-07-01-batch1-backlink-audit-criteria.md)** — 5 audit criteria per event, 9-step audit process, known gaps in survey start events.

**[Batch Prompts](./2026-07-01-batch-prompts.md)** — 9 self-contained implementation prompts with brainstorming instructions for future agents.

---

## Quick Reference: Design Decisions

| Decision | Document |
|---|---|
| **No layer abstraction** — shared flat event graph, each concern has its own minimal mechanism | [Layer Alternatives](./2026-06-30-layer-alternatives-and-objectives.md) |
| `@effect/typeclass` not suitable — use builder pattern | [Design Investigation](./2026-06-29-layered-registry-design-investigation.md) |
| Abolish `_v1`/`_v2` suffixes — tags are plain names | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) |
| `.revisePayload()` for payload evolution | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) |
| `.reviseStructure()` SUPERSEDED by `.addBacklink()` + `.deprecateBacklink()` + `.renameBacklink()` | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) |
| Upcasting at read time via `Schema.Union` pipeline | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) |
| Schema definition file is append-only | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) |
| Invariants are governance, not structural guarantees | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) |
| Invariants live on commands via `.require()` — not on schema graph | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) |
| Sealed-graph `.invariant()` API discarded (7 reasons) | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) |
| Invariant removal is source-code removal | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) |
| `LineageEventFilter` is the invariant engine — 3 primitives: count, balance, custom | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) |
| No `defineInvariant()` — shared preconditions are filter-factory functions | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) |
| Invariant names should describe business rules, not checks | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) |
| `.seal()` is explicit, enforced by type system | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) |
| **REVISED**: `actorAccountCreation` applied selectively to ACTOR events only (174 of ~235). OBSERVATION events (domain facts like vehicle departures, passenger boarding) have no actor — the recorder is incidental. `.addBacklinkToAll()` rejected for this use case. | Batch 1 implementation (2026-07-02) |
| All invariant validation is pre-handler | [Pipeline Execution Order](./2026-06-30-append-pipeline-execution-order.md) |
| Protocols are documentation only — no enforcement | [Smart Constructor / Audit / Protocols](./2026-06-29-smart-constructor-audit-layer-protocols.md) |
| XOR edges dismissed — solved by backlinks + invariants | [Remaining Topics](./2026-06-30-remaining-topics.md) |
| Service-level toggle for audit (real user vs system user) — not registry-level | [Layer Alternatives](./2026-06-30-layer-alternatives-and-objectives.md) |
| `.deprecateBacklink()` removes key from types; read pipeline strips at delivery | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §3 |
| `.renameBacklink()` auto-rewrites commutes rules (mechanical key substitution) | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §4 |
| `.addBacklink()` commutes parameter appends rules; `.deprecateBacklink()` commutes replaces rules | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §5, §3 |
| `commutesRootKeys` in type parameter + `seal()` runtime validation — redundant safety | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §7 |
| Deprecating intermediate backlink: developer hoists transitive deps via `addBacklink` first (discipline, not type-enforced) | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §3 |
| No standalone `reviseCommutes` — commutes declared at point of topological change | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) §2 |
| `reviseName` is an anti-pattern — event identity IS its tag; deprecate + add new event instead | This index |
| `.deprecate()` + `.resolve()` — type-level enforcement that all dependent backlinks are updated | This index |
| Verb-noun backlink keys (`terminalAddition` not `terminal`) | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) |
| Structural commutativity on `.add()` via `commutes` — enforced on read, write, and startup | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) |
| `{ pathA, pathB }` with `{ key, narrow }` for union backlinks | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) |
| `convergesTo` shorthand for large union commutativity | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) |
| Structural vs transient commutativity — meaning-dependent vs governance | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) |
| 50 events (21%) have structural commutativity requirements | [Commutativity Catalogue](./2026-06-30-structural-commutativity-catalogue.md) |
| Event store is general-purpose — no domain-specific columns or validation | [Design Principles](./2026-06-30-eventstore-design-principles.md) |
| Actor identity is a backlink (not metadata) — needs referential integrity + graph traversal | [Design Principles](./2026-06-30-eventstore-design-principles.md) |
| Deployment-scoped metadata via constructor schema + resolver service | [Design Principles](./2026-06-30-eventstore-design-principles.md) |
| Metadata is scalars, backlinks are graph references — distinct concerns | [Design Principles](./2026-06-30-eventstore-design-principles.md) |
| Store enforces structural properties; commands enforce governance | [Design Principles](./2026-06-30-eventstore-design-principles.md) |
| `.authorize(input, userData)` — separate method from `.require(input)` for authorization | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) |
| Authorization is graph reachability — same primitive as invariants and commutativity | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) |
| ReBAC requires actor backlink in the graph — authentication enables authorization | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) |
| Read-side auth via PostGraphile ReBAC plugin — projectors stay pure, no auth awareness | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) |
| Dedicated auth projector for membership/role/access data — single schema for auth state | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) |
| Renamed Invariant → Precondition throughout (the check is a precondition, not an invariant) | [Preconditions vs Invariants](./2026-07-03-preconditions-vs-invariants-duality.md) |
| Preconditions ARE narrowed invariants — `.require()` is quantifier elimination via command input | [Preconditions vs Invariants](./2026-07-03-preconditions-vs-invariants-duality.md) §5 |
| `SurveyLinkedToAssignment` removed — system bookkeeping, not a domain event | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §5 |
| `AssignmentSelfAssigned` merged into `AssignmentAssigned` — authorization distinction, not structural | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §2 |
| Events must have a real-world actor — if "who did this?" answers "the system," it's not a domain event | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §5 |
| Don't create separate event tags for authorization-only distinctions | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §2 |
| Event sourcing models domains, not physics — prefer domain facts over raw physical events | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §6 |
| No redundant backlinks — if reachable by walking the graph, don't add a direct backlink | [Survey–Assignment](./2026-07-05-survey-assignment-relationship-modeling.md) §6 |
| Optional backlinks: valid concept, not needed for survey-assignment (assignment is always real) | [Optional Backlinks](./2026-07-05-optional-backlinks-investigation.md) §5 |
| Mandatory `assignmentAssignment` on survey starts — ad-hoc vs planned is a projection concern | [Optional Backlinks](./2026-07-05-optional-backlinks-investigation.md) §5 |
| Assignment→Scheduled survey rename proposed (`OnboardSurveyScheduled`, etc.) — deferred | [Optional Backlinks](./2026-07-05-optional-backlinks-investigation.md) §5 |

---

## Quick Reference: Final Architecture

```
EventRegistry
  .add(tag, { payload, backlinks, commutes? })  ← event definition with constitutive backlinks + structural commutativity
  .revisePayload(tag, { payload, upcast })      ← payload evolution (append-only)
  .addBacklink(tag, { key, target, required?, migrate, commutes? })  ← add backlink (appends commutes)
  .deprecateBacklink(tag, { key, commutes? })   ← remove backlink from types (replaces commutes if key in paths)
  .renameBacklink(tag, { from, to })            ← key rename (auto-rewrites commutes)
  .seal()                                       ← lock schema graph + validate commutes paths
  .deprecate(tag, { replacedBy, message })      ← mark event deprecated, force .resolve() on dependents

  actorAccountCreation: "UserAccountCreated"    ← per-event on ACTOR events only (174 of ~235)
                                                  OBSERVATION events have no actor backlink

defineProtocol(name, { narrative, events, actors, evolution })  ← documentation + seeder input
defineSeed(protocol, { count, durations, counts, ... })         ← declarative synthetic generation

Shared preconditions (filter-factory functions):
  campaignIsActive(campaignId)    → { rule: "balance", filterA, filterB, expected: "equal" }
  moduleIsEnabled(projectId, type) → { rule: "count", filter, expected: { gt: 0 } }
  ...

CommandBuilder
  .withInput()    ← command input schema (user intent, not 1:1 with event shape)
  .emits()        ← which events this command can produce
  .require()      ← preconditions: inline filter+count or shared filter-factory (all pre-handler)
  .query()        ← data fetching for handler decision-making
  .handler()      ← intent → events (provides actorAccountCreation: userData.id for ACTOR events)

Append Pipeline
  Phase A (pre-handler):
    1. Parse input + userData
    2. Run .require() invariants (bespoke + template-based)
    3. Run .query() data fetching
    4. Handler execution → DraftEventChain
  Phase B (post-handler):
    5. Append with OCC
```

---

## Open Questions

| Question | Document | Status |
|---|---|---|
| `DraftEventChain` ambient backlink awareness | [Design Investigation](./2026-06-29-layered-registry-design-investigation.md) Q3b | Deferred — handlers provide all backlinks manually |
| Downstream invariant utilization | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) Q3 | Needs deep dive: auto-generated API errors, domain-docs, UI pre-flight |
| Invariant terminology (precondition / guard / check / invariant) | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) Q1 | Which term to use for the reusable check objects |
| Invariant metadata location (binding site vs definition site) | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) Q2 | Where code/name/description lives for shared preconditions |
| `toLiveEventNode` effectful change | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) 6.2 | Deferred — no production data to migrate |

---

## Actionable Decisions

Concrete code changes derived from this investigation, with pointers to source documents.

### EventRegistry API changes

| # | Change | Source |
|---|---|---|
| 1 | Abolish `_v1`/`_v2` suffixes — tags become plain names | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §1 |
| 2 | `.revisePayload(tag, { payload, upcast })` — payload evolution | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §2 |
| 3 | `.addBacklink()` + `.deprecateBacklink()` + `.renameBacklink()` — granular backlink evolution (supersedes `.reviseStructure()`) | [Backlink Evolution API](../2026-07-12-backlink-evolution-api-design.md) |
| 4 | ~~`.addBacklinkToAll()`~~ — **SKIPPED**. Not all events have a meaningful actor. `actorAccountCreation` applied selectively per-event instead. | Batch 1 implementation (2026-07-02) |
| 5 | `.seal()` — type-state transition, prevents further `.add()` / `.revise*()` | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) §9 D1 |
| 5b | `.deprecate(tag, { replacedBy, message })` + `.resolve(dependent, key, newTargets)` — deprecate an event and force resolution of all dependent backlinks at the type level | This index |
| 6 | `commutes` field on `.add()` — structural commutativity (`{ pathA, pathB }`, `{ key, narrow }`, `convergesTo`) | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §2, §5 |
| 7 | Schema definition file is append-only — old definitions never deleted | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §1 |
| 8 | Verb-noun backlink keys (`terminal` → `terminalAddition`) | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §1 |

### Event definitions (`events.ts`)

| # | Change | Source |
|---|---|---|
| 9 | Strip `_v1` from all ~235 event tags | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §6.5 |
| 10 | Remove ~165 `*By` actor backlinks. Re-add `actorAccountCreation` selectively to 174 ACTOR events. ~75 OBSERVATION events (domain facts) have no actor backlink. | Batch 1 implementation (2026-07-02) |
| 11 | Rename all backlink keys to verb-nouns (~235 events) | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §1 |
| 12 | Add `commutes` rules to 50 events per the catalogue | [Commutativity Catalogue](./2026-06-30-structural-commutativity-catalogue.md) |

### Read pipeline

| # | Change | Source |
|---|---|---|
| 13 | `Schema.Union` upcast pipeline — revision chains, newest-first, transparent to consumers | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §4 |
| 14 | Structural commutativity enforcement on read — verify convergence when hydrating events | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §3 |
| 15 | Startup scan — verify all stored events satisfy commutativity constraints | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §3 |

### CommandBuilder / invariants

| # | Change | Source |
|---|---|---|
| 16 | Invariants live on commands via `.require()` — not on schema graph | [Invariant Taxonomy](./2026-06-29-invariant-taxonomy-design.md) §4, §7 |
| 17 | `.require()` accepts inline filter+count preconditions: `(input) => ({ rule, filter, expected })` | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) §5 |
| 18 | Three primitives: count (23 invariants), balance (7), custom (2) | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) §5 |
| 19 | Shared preconditions as plain filter-factory functions (11 reused across commands) | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) §5 |
| 20 | Remove 6 unused invariants | [Invariant Naming](./2026-06-30-invariant-naming-and-semantics.md) §2 |
| 21 | All invariant validation is pre-handler | [Pipeline Execution Order](./2026-06-30-append-pipeline-execution-order.md) §2 |

### Append pipeline

| # | Change | Source |
|---|---|---|
| 22 | Pipeline order: parse → `.require()` invariants → `.query()` → handler → append with OCC. No ambient resolution phase — `actorAccountCreation` is passed from environment to handler to event backlinks manually for now. | [Pipeline Execution Order](./2026-06-30-append-pipeline-execution-order.md) §3 |
| 23 | Structural commutativity enforcement on write — verify convergence at append time | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §3 |

### Documentation / tooling

| # | Change | Source |
|---|---|---|
| 24 | `defineProtocol()` — documentation metadata (narrative, events, actors, evolution) | [Smart Constructor / Audit / Protocols](./2026-06-29-smart-constructor-audit-layer-protocols.md) §3 |
| 25 | `defineSeed()` — declarative synthetic generation on protocols | [Smart Constructor / Audit / Protocols](./2026-06-29-smart-constructor-audit-layer-protocols.md) §3 |

### CommandBuilder / authorization

| # | Change | Source |
|---|---|---|
| 26 | `.authorize(input, userData)` — separate method from `.require(input)` for authorization preconditions | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) §8 |
| 27 | Shared authorization factories: `actorHasProjectRole(projectId, userData)`, `actorIsOrgMember(orgId, userData)` | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) §8 |
| 28 | Wire `.authorize()` into ~100 commands (org-level ~10, project-level ~90+, identity-level 1) | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) §2 |

### Read-side authorization

| # | Change | Source |
|---|---|---|
| 29 | Dedicated auth projector for membership/role/access events | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) §9 |
| 30 | PostGraphile ReBAC plugin — injects WHERE clauses from auth projector data | [Authorization](./2026-07-01-authorization-as-graph-traversal.md) §9 |

### Write API

| # | Change | Source |
|---|---|---|
| 31 | Authorization error responses distinct from domain precondition errors in GraphQL | [Remaining Topics](./2026-06-30-remaining-topics.md) |

### Event store infrastructure

| # | Change | Source |
|---|---|---|
| 32 | Content-addressable event IDs — replace UUIDv7 with hash of `payload + backlinks + occurredAt + tag`. Natural deduplication, deterministic across stores, idempotent sync. `sequence_number` already handles ordering. | [Content-Addressable Event IDs](../2026-07-15-content-addressable-event-ids.md) |
| 33 | In-memory graph event store — full drop-in replacement using Effect `Graph` module + STM (`TRef`, `TPubSub`, `HashMap`). No external dependencies. | [In-Memory Store Design](../2026-07-15-in-memory-graph-eventstore-design.md), [Plan](../2026-07-15-in-memory-graph-eventstore-plan.md) |

### Deferred (not actionable now)

| Item | Why deferred | Source |
|---|---|---|
| Automatic ambient backlink resolution (`actorAccountCreation` filled by resolver) | Handlers provide all backlinks manually for now | [Design Investigation](./2026-06-29-layered-registry-design-investigation.md) Q3b |
| `DraftEventChain` awareness of ambient backlinks | Depends on automatic resolution | [Design Investigation](./2026-06-29-layered-registry-design-investigation.md) Q7a |
| `toLiveEventNode` becoming effectful | No production data to migrate | [Upcast Chains Spike](./2026-06-29-type-safe-upcast-chains-spike.md) §6.2 |
| Policy Engine (soft constraints / reactive event generators) | Needs invariant system in production first | [Remaining Topics](./2026-06-30-remaining-topics.md) |
| Pre-flight UX (dry-run of append pipeline for UI) | Needs pipeline implementation first | [Remaining Topics](./2026-06-30-remaining-topics.md) |
| Generative simulation implementation | Needs protocols defined first | [Remaining Topics](./2026-06-30-remaining-topics.md) |
| `convergesTo` performance optimization | Ancestor search is expensive; optimize when needed | [Backlink Naming](./2026-06-30-backlink-naming-and-structural-commutativity.md) §5 |

---

## Implementation Order

Dependencies between the 31 changes constrain the order. Batches 1–3 are sequential (each depends on the previous). Batches 4–5 can run in parallel with Batches 2–3. Batches 6–8 are independent of each other but depend on earlier batches.

```
Batch 1 — Mechanical rename + backlink audit ✅ COMPLETE (2026-07-02)
  #9   Strip _v1 from ~235 event tags ✅
  #11  Rename backlink keys to verb-nouns (~235 events) ✅
  #8   Update/remove EventTagSchema ✅
  #10  Actor backlinks selectively re-added as actorAccountCreation ✅
       (174 ACTOR events get it; ~75 OBSERVATION events do not)
  #20  Remove 6 unused invariants ✅
  +    Backlink audit: added assignmentAssignment to OnboardSurveyStarted
       and FrequencySurveyStarted for FR traceability ✅

  Design decision during implementation:
  - .addBacklinkToAll() REJECTED for actor identity — not all events have
    a meaningful actor. Events are classified as ACTOR (human action) or
    OBSERVATION (domain fact). Only ACTOR events get actorAccountCreation.
  - actorAccountCreation applied selectively per-event, not via bulk mechanism.

Batch 2 — EventRegistry API ✅ COMPLETE (2026-07-02)
  #1   Abolish _v1/_v2 suffix mechanism ✅ (done in Batch 1)
  #2   .revisePayload() ✅ (type-level + runtime stub; read pipeline deferred to Batch 9)
  #3   .addBacklink() ✅ (type-level + runtime; migration deferred to Batch 9 read pipeline)
       .deprecateBacklink() — PENDING (design complete, see 2026-07-12 design doc)
       .renameBacklink() — PENDING (design complete, see 2026-07-12 design doc)
  #7   Append-only convention ✅ (documented at top of events.ts)
  #4   .addBacklinkToAll() — SKIPPED (see Batch 1 decision above)
  #5   .seal() ✅ (type-level enforcement via SealedEventRegistry = Pick<EventRegistry, queryMethods>)
  #5b  .deprecate() + .resolve() — DEFERRED (complex type machinery, no deprecations needed yet)

Batch 3 — Structural commutativity (schema definition ✅, enforcement pending)
  #6   commutes field on .add() ✅ (CommutativityRule type, PathStep with { key, narrow })
  #12  Add commutes rules to 50 events ✅ (translated to verb-noun backlink names)
  #23  Write-path enforcement — PENDING (append-time graph walk verification)
  #14  Read-path enforcement — PENDING (hydration-time verification, log violations)
  #15  Startup scan — PENDING (stream all events, verify commutativity, log-only)

Batch 4 — Precondition rename ✅ COMPLETE (2026-07-03)
  Renamed Invariant → Precondition throughout the codebase.
  An invariant is action + precondition; what we had was the precondition (the check).
  InvariantBuilder → PreconditionBuilder, DomainInvariant.ts → DomainPrecondition.ts,
  InvariantViolationError → PreconditionViolationError, defineInvariant → definePrecondition,
  filterResults.invariants → filterResults.preconditions.
  Existing execution pipeline unchanged — just naming.

  Original Batch 4 items — DEFERRED (inline filter+count API redesign):
  #17  .require() accepts inline filter+count preconditions
  #18  Three primitives: count, balance, custom
  #19  Shared preconditions as filter-factory functions
  #16  Wire into commands (migrate from PreconditionBuilder — works today, optimize later)
  #21  Confirm all validation is pre-handler ✅ (already true)

Batch 5 — Write-side authorization (can parallel with Batches 2–3)
  #26  .authorize(input, userData) method on CommandBuilder
  #27  Shared authorization factories (actorHasProjectRole, actorIsOrgMember)
  #28  Wire .authorize() into ~100 commands

Batch 6 — Pipeline + Write API
  #22  Confirm/adjust pipeline order (parse → .authorize() → .require() → .query() → handler → append)
  #31  Authorization error responses in GraphQL (distinct from domain precondition errors)

Batch 7 — Read-side authorization
  #29  Dedicated auth projector (membership, roles, access grants)
  #30  PostGraphile ReBAC plugin (WHERE clause injection)

Batch 8 — Documentation & tooling
  #24  defineProtocol()
  #25  defineSeed()

Batch 9 — Deferred (build when needed)
  #13  Schema.Union upcast pipeline (when first .revisePayload() is used)
  Ambient backlink resolution (automatic actorAccountCreation filling)
  Policy Engine, Pre-flight UX, Generative Simulation
```
