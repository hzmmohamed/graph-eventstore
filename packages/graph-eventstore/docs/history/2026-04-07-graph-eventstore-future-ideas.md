> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-04-07-graph-eventstore-future-ideas.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Graph Event Store: Future Ideas and Architectural Directions

**Date**: 2026-04-07
**Source**: Brainstorming conversation exploring the theoretical foundations and practical extensions of the graph-based event store architecture.
**Status:** proposed — brainstorm ideas list, explicitly not implementation-ready

**Relationship to current work**: These ideas build on the graph-eventstore package (`packages/graph-eventstore`) and the event/command definitions (`packages/events`). Three related topics have dedicated design documents:
- [Backlink Semantics and Layers Design](./2026-04-07-backlink-semantics-and-layers-design.md)
- [Protocols: Lifecycle Stories](./2026-04-07-protocols-lifecycle-stories-design.md)
- [Event Explorer Visualization](./2026-04-07-event-explorer-visualization-design.md)

---

## Table of Contents

1. [Authentication Domain via Event Sourcing](#1-authentication-domain-via-event-sourcing)
2. [GDPR Compliance and Crypto-Shredding](#2-gdpr-compliance-and-crypto-shredding)
3. [Category Theory Foundations](#3-category-theory-foundations)
4. [Derived/Auto-Resolved Backlinks ("Smart Constructor")](#4-derivedauto-resolved-backlinks-smart-constructor)
5. [Backlink Morphism Taxonomy](#5-backlink-morphism-taxonomy)
6. [Cardinality and Repetition Annotations](#6-cardinality-and-repetition-annotations)
7. [Invariant Taxonomy (Causal, Hard Set, Soft)](#7-invariant-taxonomy-causal-hard-set-soft)
8. [Named Invariants as First-Class Objects](#8-named-invariants-as-first-class-objects)
9. [Layer Composition and Versioning](#9-layer-composition-and-versioning)
10. [Optics/Lenses for Layer Selectors](#10-opticslenses-for-layer-selectors)
11. [Event Versioning Strategy](#11-event-versioning-strategy)
12. [Cypher-Like Query Language for Path Requirements](#12-cypher-like-query-language-for-path-requirements)
13. [DDL Generation from Registry](#13-ddl-generation-from-registry)
14. [Organization-Wide Shared Graph ("Poly-Centric Domain Model")](#14-organization-wide-shared-graph-poly-centric-domain-model)
15. [Projector Resilience to Layer Evolution](#15-projector-resilience-to-layer-evolution)
16. [Seeding/Simulation via Schema Graph](#16-seedingsimulation-via-schema-graph)

---

## 1. Authentication Domain via Event Sourcing

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L2021-2327 (email/password auth, causal revocation), L2175-2327 (OAuth, MFA, disjunctive backlinks), L2328-2384 (auth provider business model discussion), L2386-2581 (domain vs audit layer separation — the *By* backlink problem)

**Idea**: Model authentication (accounts, credentials, sessions, verification, MFA, OAuth) as first-class events in the graph event store rather than delegating entirely to third-party auth providers.

**Key concepts**:

- Separate `AccountRegistered` from `PasswordSet` -- credentials rotate independently of identity.
- `SessionStarted` has a backlink to the specific `PasswordSet` or `OAuthIdentityLinked` event that authorized it, enabling causal revocation: changing a password automatically invalidates all sessions that were authorized by the old password, because the causal chain is explicit in the graph.
- `EmailVerificationChallenged` followed by `EmailVerified` forms a challenge-response chain that prevents replay attacks.
- `AuthenticationFailed` events enable rate-limiting projections without relying on ephemeral server state.
- OAuth as an alternative path: `OAuthIdentityLinked` provides another way to satisfy the "primary proof" backlink on `SessionStarted`.
- MFA as a required join: `SessionStarted_v2` requires both a primary proof AND an `MFAChallengePassed` event as backlinks.
- The auth system becomes auditable by default -- the event graph IS the audit log.

**Value**: Vendor independence (treat the auth provider as a side effect, not the source of truth), causal revocation patterns that are impossible with token-based revocation lists, and a natural audit trail with no additional infrastructure.

**Relationship to layers**: Authentication events would exist in the "Identity" group. The provenance layer (the `performedBy` backlink from the layers design) would reference `UserAccountCreated` events from this domain. The domain/audit layer separation discussed in the layers design document is directly motivated by this use case -- separating "who did it" from the domain logic that constrains what they did.

**Complexity**: High. The event model handles the logic elegantly, but real-world auth requires email deliverability infrastructure, OAuth API maintenance and token refresh, adaptive password hashing, bot detection, session token cryptography, and more. The hard part is not the domain model but the infrastructure around it.

---

## 2. GDPR Compliance and Crypto-Shredding

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L2665-2758 (GDPR requirements, crypto-shredding pattern, PII vault), L2759-2877 (two layers of erasure, identity node vs domain payloads), L2878-2957 (key sovereignty, backup paradox, disjointed backup strategy), L2958-3080 (rolling erasure, tombstone log, limited retention backups)

**Idea**: Handle the Right to Erasure (GDPR Article 17) without breaking the immutable DAG by separating identity from the event graph via a PII vault and per-user encryption keys.

**Key concepts**:

- **PII Vault**: A separate, mutable database maps real identities (email, name, phone) to internal UUIDs. The event graph only stores UUIDs. Deletion of PII is a vault operation that does not touch the event store.
- **Per-user encryption keys**: PII fields in event payloads are encrypted with a user-specific key stored in the vault. Erasure means destroying the key. The event remains in the graph, its structure and backlinks intact, but its payload fields are unreadable.
- **Tombstoning**: When a user is erased, the `UserAccountCreated` event stays in the graph (backlinks from other events remain valid) but its payload is replaced with `{ email: "REDACTED_GDPR_<date>" }`. The graph structure is preserved entirely.
- **Two layers of erasure**:
  - Layer A (Identity Node): Redact/mask the `UserAccountCreated` event payload directly.
  - Layer B (Domain Payloads): Destroy the encryption key for PII fields scattered across other events that mention the user (free-text notes, observer comments, etc.).
- **Disjointed backups**: The event store (containing encrypted payloads) is backed up with long-term retention. The PII vault keys are backed up with 24-48 hour retention only. After key destruction, any restored backup contains only noise for that user's PII fields.
- **Tombstone log**: A persistent list of erased user IDs. On vault restore from backup, the system immediately re-purges any IDs present in the tombstone log, preventing accidental resurrection of PII.

**Value**: GDPR Article 17 compliance without breaking the DAG's deterministic backlinks. Legal precedent (and regulatory guidance) accepts anonymization via key destruction as equivalent to deletion when the key is provably unrecoverable.

**Relationship to layers**: The provenance layer carries `performedBy` backlinks to user events -- these are the links that become "ghost edges" after erasure. The structural reference remains, but the human identity behind it is gone. The PII vault is an infrastructure concern entirely separate from the registry and event store.

---

## 3. Category Theory Foundations

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L3183-3378 (registry as category, add as functor, merge as pushout, cycle detection), L3378-3426 (@effect/typeclass integration, Covariant/Monoid), L3432-3634 (functional composition with pipe, cross-domain type constraints, open category pattern), L5452-5524 (type-safe functorial composition, layer-adding functors, cumulative type safety), L7007-7131 (formal mapping to category theory — objects, morphisms, functors, presheaves, Kan extensions, Topos)

**Idea**: Formalize the EventRegistry as a Category and operations on it (adding events, layers, protocols) as Functors, enabling type-level guarantees and algebraic composition.

**Key concepts**:

- **The Category**: Objects are event types, morphisms are backlinks. The `.add()` method is a functor `F: C -> C'` that adds an object and its morphisms to the category while preserving existing structure.
- **Composition via pipe**: Instead of a builder chain with mutable state, the registry could be composed from pure functions: `pipe(empty, withIdentity, withNetwork, withOperations)`. Each function is a functor that extends the category.
- **Merge as pushout**: Combining two sub-registries (e.g., developed by different teams) is a categorical pushout -- gluing two graphs at shared nodes. This gives a principled answer to "what happens when two teams define events that reference the same parent type."
- **Commutative diagrams**: Path requirements from layers are commutativity constraints. If two paths lead to the same node, they must converge at the same instance. This is a formal way of saying "these two backlinks must ultimately reference the same entity."
- **Pullbacks for consistency**: The "smart constructor" finding a witness that satisfies multiple layers simultaneously is performing a pullback -- finding the unique node where multiple constraint paths converge.
- **TypeScript as theorem prover**: If the code compiles, the DAG is guaranteed valid. Type-level `AddEvent` mapped types enforce that backlinks only reference existing events at compile time.
- **@effect/typeclass integration**: Effect's `Covariant` (functor) and `SemiGroup`/`Monoid` (combining) abstractions could formalize registry operations, making composition of sub-registries a monoidal append.

**Value**: Compile-time graph validation, principled composition of sub-registries from independent teams, and a mathematical foundation for the "smart constructor" concept that makes its correctness provable rather than tested.

**Practical assessment**: TypeScript's type system can handle this for moderate-sized registries (~100 events) but may cause `tsserver` slowdowns for very large ones due to deep conditional type evaluation. The current builder pattern is pragmatically effective. The categorical formalization is most valuable as a mental model and design validation tool, even if not fully encoded in the type system.

---

## 4. Derived/Auto-Resolved Backlinks ("Smart Constructor")

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L5776-5862 (derived backlinks, causal resolver, input-driven vs constraint-driven), L5864-5927 (layer pipeline, dependent resolver, topological sort, input minimization), L5930-6016 (structural typing for layer interfaces, knowledge ledger, slot-filling), L6017-6105 (smart constructor, event as self-synthesizing unit, zero-boilerplate commands), L6106-6162 (optional backlinks, disjunctive proofs, coproduct), L6644-6730 (multi-scenario layers, OR-logic, priority strategies), L7267-7334 (minimal input, type-level narrowing, multi-object pullbacks)

**Idea**: Layer path requirements are not just validation checks -- they are discovery specifications. The system automatically finds witness nodes rather than requiring the command caller to provide their IDs.

**Key concepts**:

- **Input minimization**: The command handler only needs to provide the "free variables" -- inputs that no layer can derive from the graph. Everything else is auto-resolved by traversing the existing graph.
- **Causal resolver**: Each layer defines a `resolve` function that, given the user's inputs, searches the graph (via path queries) for the required witness node. If the witness is found, the backlink is filled automatically.
- **Layer pipeline**: Layers resolve in topological order. Layer B can use the output of Layer A as input for its own resolution. This creates a cascade where a small number of user-provided inputs fans out into a fully populated set of backlinks.
- **Type-level narrowing**: The constructor's TypeScript type is automatically narrowed to `AllRequiredInputs - DerivedInputs`. If a new layer adds a requirement but the system can derive it from existing graph data, the API signature does not change -- the new requirement is invisible to callers.
- **Ambiguity handling**: If multiple valid witnesses exist (e.g., an individual clearance AND a group clearance both satisfy a safety layer), the layer defines a priority strategy: first-match, all-match, or force user disambiguation.
- **Disjunctive proofs**: A layer's `resolve` can return a `oneOf([...])` -- the witness can come from any of several paths (OR-logic). This handles cases like "approved via manager sign-off OR via automated policy check."

**Example**: A user calls `createProject({ orgId })`. The approval layer automatically finds the `OrgApproved` event for that org by traversing its backlink graph. The provenance layer injects the current user from the auth context. The constructor synthesizes all backlinks without the caller knowing about layers at all.

**Value**: Dramatically simpler command handlers that express only business intent. Zero-boilerplate invariant enforcement. "Proof-carrying data" -- if the event exists in the graph, all invariants were satisfied at creation time.

**Complexity**: Requires efficient graph traversal at append time. Each layer adds N graph lookups. Performance depends on caching, indexed materialized views, or pre-computed lineage indexes. The current Postgres-backed store would need careful query optimization.

**Relationship to CmdRegistry**: This would replace or simplify much of the current invariant checking logic in commands. The CmdRegistry's `require()` invariants would become declarative path specifications rather than imperative validation functions. The handler body would shrink to just payload mapping.

---

## 5. Backlink Morphism Taxonomy

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L3958-4041 (multi-type backlinks: identity vs state vs audit), L4042-4132 (pluggable morphism constraints), L9295-9384 (five morphism types: causal-reactive, intentional-decisive, superseding, temporal-sequential, structural-compositional, with cardinality rules and story roles)

**Idea**: Classify backlinks by their semantic role -- not just which layer they belong to, but what kind of relationship they represent in the domain.

**Five identified morphism types**:

| Type | Meaning | Cardinality | Example |
|------|---------|-------------|---------|
| **Causal-Reactive** | Automated consequence of a prior event | 1:1 | `PaymentReceived` -> `ReceiptGenerated` |
| **Intentional-Decisive** | An actor made a choice based on evidence | 1:N | `ProposalSubmitted` -> `ProposalAccepted` |
| **Superseding** | Replaces the semantic truth of a prior event | 1:1 (recursive chain) | `ContractSigned_v1` <- `ContractSigned_v2` |
| **Temporal-Sequential** | Establishes temporal context or scope | N:1 | `ProjectStarted` <- `TaskCreated` |
| **Structural-Compositional** | Part-whole hierarchy | N:1 | `OrganizationCreated` <- `TeamCreated` |

**Value**: Enables differentiated handling across many system concerns:

- **Visualization**: Different edge styles in the event explorer (solid for causal, dashed for decisive, bold for superseding).
- **Simulation/seeding**: Causal edges are deterministic (always fire), decisive edges are probabilistic (weighted by a probability functor).
- **Projectors**: Superseding chains resolve to "current truth" by following the chain to its tip.
- **Smart constructor**: Structural-compositional cardinality can be enforced automatically (e.g., "a team must belong to exactly one organization").

**Relationship to layers**: Morphism types are orthogonal to layers. A provenance layer might contain both causal-reactive edges (auto-generated audit records) and intentional-decisive edges (user-initiated actions). The morphism type is a per-backlink annotation, while the layer is a grouping of related backlinks across events.

---

## 6. Cardinality and Repetition Annotations

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L5146-5224 (scope as causal boundary, cardinality annotations: unique/repeatable/ordered/terminal, bank account example), L5227-5296 (typed backlinks with relationship semantics, temporal grammar table)

**Idea**: Annotate transitions and backlinks with cardinality constraints that the event store enforces automatically at append time.

**Proposed annotations**:

- **Unique (1:1)**: Only one such transition can exist per parent scope. Example: `Created` -> `Activated` can happen only once per entity.
- **Repeatable (1:N)**: Multiple child events can share the same parent backlink. Example: `Account` <- `Transaction` (unbounded).
- **Sequential/Ordered**: Each new event must point to the previous one in the chain, forming a linked list within the DAG. Enables "append-only log within the log" patterns.
- **Terminal**: Once this event exists in a scope, no further transitions of certain types are allowed. Example: `Archived` is terminal -- no further mutations to the entity.

**Value**: The event store becomes a "structural counter" -- validation is a topological check on the graph rather than custom invariant code that queries projected state. This also enables infinite/repeating systems (bank accounts, ledgers, subscription billing) to use the same protocol framework as finite state machines.

**Relationship to protocols**: Protocols (from the dedicated design doc) define which transitions are valid. Cardinality annotations constrain how many times each transition can occur within that protocol. Together they form a "grammar for graph growth" -- protocols define the language, cardinality annotations define the repetition rules.

---

## 7. Invariant Taxonomy (Causal, Hard Set, Soft)

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L3880-3957 (invariants as graph topology vs explicit checks, phased IDs), L4646-4714 (DDD invariant definition, structural/value/operational types), L8157-8240 (set constraints: uniqueness, cardinality, exclusion, totality, race conditions), L8241-8326 (trinity of invariants: causal, hard set, soft — with DDD mapping)

**Idea**: Formalize three distinct species of invariants with different enforcement semantics and error handling.

### I. Causal Invariants -- "Structural rules"

- **Nature**: Local, topographic. "Event E must have a path to witness W in the graph."
- **Enforcement**: Synchronous, in the smart constructor (or command handler). The event cannot be appended without proof.
- **Error UX**: Blocking. Returns the missing path segment so the caller knows exactly what prerequisite is unmet.
- **Language**: "This trip cannot exist without its driver's clearance."

### II. Hard Set Constraints -- "Global rules"

- **Nature**: Global, exclusive. "The set of active nodes must satisfy predicate P across the entire graph."
- **Enforcement**: Synchronous, via locking or unique indexes. Requires querying projected state.
- **Error UX**: Blocking. Returns the conflicting node that already occupies the constrained slot.
- **Language**: "Bus 101 is already assigned to another trip in this timeslot."
- **Examples**: Uniqueness constraints, cardinality limits, mutual exclusion.

### III. Soft Constraints -- "Aspirational rules"

- **Nature**: Eventual, corrective. "If predicate P is violated, emit an `InconsistencyDetected` event."
- **Enforcement**: Asynchronous, via a projector that detects violations after the fact.
- **Error UX**: Non-blocking. The original event is appended successfully but tagged for resolution. A follow-up process handles the violation.
- **Language**: "Drivers should have 8 hours rest between shifts, but if they don't, a manager sign-off is needed."

**Value**: Clear API error language (`CausalMissing`, `ConflictDetected`, `SoftViolation`) with appropriate enforcement for each type. Human-readable error messages can be derived from named invariant objects rather than generic "validation failed" strings.

**Relationship to current CmdRegistry**: The current `require()` invariants in the CmdRegistry are all hard set constraints. Causal invariants are currently encoded implicitly in backlink requirements (the DAG enforces them) but are not named or described as invariants. Soft constraints do not exist in the current architecture at all.

---

## 8. Named Invariants as First-Class Objects

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L7993-8077 (invariants as first-class objects with name/code/description, UI/API/audit usage), L8078-8156 (structured error objects with causal traces, repair hints, "notary" projectors)

**Idea**: Every invariant -- whether a path requirement, a set constraint, or a soft rule -- is a named, described, versioned object in the registry rather than anonymous code inside a handler.

**Illustrative structure**:

```typescript
const SafetyClearanceInvariant = {
  name: "Active Driver Clearance",
  code: "INV-SAFETY-001",
  description: "A trip cannot start without a valid security clearance for the assigned driver.",
  species: "causal",
  requirement: path`(trip)-[:assignedTo]->(driver)<-[:clears]-(clearance:Active)`,
}
```

**Value**:

- **UI**: Show users exactly why they cannot submit a form -- "Requirement 'Active Driver Clearance' not met. The assigned driver does not have an active clearance."
- **API**: Return structured error codes with remedy suggestions rather than opaque validation failures.
- **Audit**: Record exactly which invariants were active and satisfied when a specific event was created.
- **Documentation**: Auto-generate constraint catalogs from the registry -- a living document of all business rules.
- **Debugging**: "Causal trace" errors that walk the graph to show exactly where a required path is broken.

**Relationship to current CmdRegistry**: The current `require()` calls already have a name string, but the invariant objects themselves are opaque validation functions. This idea promotes them to rich, self-describing objects that carry their own documentation and error messaging.

---

## 9. Layer Composition and Versioning

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L6731-6789 (layer overlap, extension vs shadowing vs additive), L6790-6870 (additive/extension/replacement operations, operator API, temporal fork), L6871-6932 (organization-wide shared graph, poly-centric domain), L7335-7410 (event vs layer versioning, temporal layer dispatch), L7411-7476 (layer activation timestamps, retroactive layers rejected), L7477-7548 (enrichment belongs in projectors, not registry), L7549-7613 (registry as stream, activation as event, governance stream), L7614-7679 (self-referential governance, causal field vs causal link, activation mechanism)

**Idea**: Layers have a lifecycle of their own -- they can be added, extended, replaced, and deprecated over time as organizational rules evolve.

**Three composition operations**:

- **Additive** (orthogonal): A completely new layer that does not overlap with existing ones. It adds new backlink requirements to events without modifying any existing layer. Categorically, this is a product -- the event must satisfy the old layer AND the new layer independently.
- **Extension** (superset): Widens what satisfies an existing layer's requirement. For example, adding "emergency waiver" as another valid clearance path alongside "standard clearance." Categorically, this is a coproduct or natural transformation on the resolver.
- **Replacement** (deprecation): The old layer is tombstoned (existing events still reference it and remain valid under it), and a new layer governs all future events. Projectors need to handle both eras. The old layer's requirements are frozen at the moment of replacement.

**Temporal activation**: Layers are activated at the moment they are committed to the registry -- no manual timestamps needed. The registry's own commit history serves as the clock. An event is valid under the rules that existed when it was created.

**Self-referential governance**: Layer activation could itself be modeled as an event in the graph (a "governance stream"). The smart constructor would only apply layers whose activation event exists in the causal past. This creates a self-contained system where even the rules are events.

**Value**: Organizations evolve their rules over time without breaking historical data. "Events are valid under the constitution that existed when they were created." Compliance changes, organizational restructuring, and policy updates are all handled gracefully.

---

## 10. Optics/Lenses for Layer Selectors

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L6338-6424 (lenses as selection strategy, prisms for unions, traversals for collections, optic composition, bidirectional set/get)

**Idea**: Use Lenses, Prisms, and Traversals (from the functional optics family) as the selection mechanism for determining which events a layer applies to.

**Key concepts**:

- A **Lens** focuses on a required field in an event's payload. If the lens can successfully "view" the data (the field exists and has the right shape), the layer applies to that event.
- A **Prism** handles union/discriminated types. The layer can behave differently for different payload variants -- e.g., a financial layer applies to `CashPayment` and `CardPayment` but extracts different fields from each.
- A **Traversal** handles collections. A layer can apply to every item in an array payload -- e.g., validating each line item in an order.
- Optics compose naturally. A deep path like `payload.financial.currency` is just composition of lenses, and the composed optic is itself reusable.
- The same optic used to *select* events for a layer is used to *populate* resolved backlinks when the smart constructor fills them. The optic is bidirectional.

**Value**: Type-safe, composable, reusable selectors that are independent of specific event types. A `FinancialLens` defined once can be shared across Tax, Audit, and Compliance layers. Adding a new event type that has the right payload shape automatically makes it compatible with existing layers.

---

## 11. Event Versioning Strategy

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L6426-6491 (event versioning as causal continuity, lens-based version-blind access, protocol versioning), L7335-7410 (event version vs layer version, temporal dispatch, polymorphic constructor types)

**Idea**: Event versions should only change when the intrinsic payload changes, NOT when layer requirements change.

**Key insight**: If you bump `TripStarted_v1` to `_v2` every time a new safety layer is added, you create schema churn that breaks all downstream projectors, UI components, and sync clients. But the "essence" of the event has not changed -- a trip still started with the same domain fields. The new safety backlink is a layer concern, not a payload concern.

**Proposed strategy**:

- **Event versioning**: Reserved exclusively for payload changes -- new fields, removed fields, renamed fields, type changes. The `_v1` / `_v2` suffix reflects the event's intrinsic schema evolution.
- **Layer versioning**: Handled via temporal activation (see Topic 9). Layers apply from the moment they are committed. No event version bump needed when a new layer adds requirements.
- **Projector resilience**: The registry generates discriminated union types for evolved events, plus type guards for safely accessing era-specific backlinks. A projector can handle `TripStarted_v1` and `TripStarted_v2` in the same stream without branching on arbitrary fields.
- **Protocol versioning**: When the entire lifecycle changes dramatically (not just a new layer but a fundamentally different state machine), keep both protocol versions active. Old "in-flight" stories use v1, new stories use v2. Cross-version backlinks are valid because the graph is flat -- there are no aggregate boundaries to prevent references across protocol versions.

---

## 12. Cypher-Like Query Language for Path Requirements

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L5693-5774 (Cypher as path specification DSL, backward-only subset, variable-length paths, structural homomorphism)

**Idea**: Define layer path requirements using a subset of OpenCypher -- the industry-standard graph query language -- rather than custom TypeScript predicates.

**Constraints (DAG-safe subset)**:

- Backward-only traversal: the append-only event log means path queries never look forward in time.
- No write operations (`CREATE`, `MERGE`, `DELETE` are excluded).
- No cycle-producing patterns (the DAG invariant is preserved by construction).
- Supports variable-length paths (`-[:backlink*1..5]->`), node/edge filtering, and `WHERE` predicates on payload fields.

**Example**:

```cypher
MATCH (org:OrganizationCreated {id: $orgId})
MATCH (org)<-[:references]-(approval:OrgApproved {id: $approvalId})
RETURN approval
```

**Value**: Familiar syntax for anyone who has worked with graph databases. Expressive enough for complex multi-hop path requirements. Can be compiled to SQL (using Postgres JSONB operators and recursive CTEs) for the current store implementation without requiring a separate graph database.

---

## 13. DDL Generation from Registry

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L3792-3879 (DDL mapping strategy, event ledger + edge table, topological sort, PII vault table)

**Idea**: Automatically generate Postgres DDL (table schemas, constraints, indexes) from the EventRegistry's type information.

**Proposed mapping**:

- Event tag -> table name or type discriminator column value
- Backlinks -> `FOREIGN KEY` constraints (or materialized join tables)
- Payload `Schema` fields -> `JSONB` `CHECK` constraints or typed columns
- Audit/provenance layer -> global `actor_id` column on every projection table
- Topological sort of registry's backlink graph -> table creation order in migrations

**Value**: Single source of truth -- change the registry, regenerate the schema. Eliminates the manual process of writing SQL migrations that must stay in sync with TypeScript event definitions. Especially useful for projection databases where each projection needs its own optimized schema derived from the same event definitions.

---

## 14. Organization-Wide Shared Graph ("Poly-Centric Domain Model")

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L6871-6932 (organization as shared graph, sub-graph sovereignty, cross-layer resonance), L6933-7006 (causal constitutional crisis, conflict resolution via priority/branching/escalation), L7680-7745 (adjudication logic, double activation, causal footprint of governance decisions)

**Idea**: An entire organization operates on a single event graph. Different departments (HR, Logistics, Legal, Finance) view the same events through their own layers and projections.

**Key insight**: A `BusArrivedAtStop` event is simultaneously a logistics metric (fleet management), proof of shift completion (HR/labor), a congestion charge trigger (finance), and a vehicle wear increment (maintenance) -- depending on which layer you view it through. The event is one; the interpretations are many.

**Cross-layer invariants**: "An event is only valid if it satisfies Safety AND Labor Union rules." Different departments enforce different constraints on the same events, and the system must compose those constraints rather than choosing one.

**Conflict resolution**: When two departments define contradictory requirements (safety says "stop the bus" but logistics says "keep the schedule"), the system needs escalation strategies:
- Layer priority (safety > logistics by default).
- Contextual branching (Prism-based dispatch -- different rules apply in different regions).
- Escalation to human decision (an ambiguity error that requires a manual override event from an authorized actor).

**Value**: Single source of truth across the organization with no data reconciliation between departmental silos. Serendipitous cross-domain insights become possible because all data lives in one graph. Departmental autonomy is preserved through layer-scoped projections -- each team sees only their relevant view.

---

## 15. Projector Resilience to Layer Evolution

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L7746-7831 (heterogeneous history, lens-based extraction, view functor, causal interface definition), L7832-7910 (causal interface as contract, projector-registry handshake, back-filling projector), L7911-7992 (type guards vs interfaces, registry as type factory, discriminated unions by era, auto-generated helpers)

**Idea**: As layers are added and changed over time, events of the same type may have different backlink shapes depending on when they were created. Projectors need to handle this heterogeneous history gracefully.

**Proposed approach**: The registry generates:

- **Discriminated union types** for each event across eras. `TripStarted` in era 1 has backlinks `{ route, driver }` while in era 2 it has `{ route, driver, safetyClearance }`. The generated type is a union of both shapes.
- **Type guards** (`Registry.hasLayer(event, "SecurityV2")`) that narrow the union to a specific era, enabling projectors to branch safely.
- **Helper functions** (`Registry.helpers.getSecurityId(event)`) that handle era-specific extraction internally, returning `Option<SecurityId>` so projectors do not need to know which era an event belongs to.

**Key principle**: Projectors never access `event.backlinks.securityId` directly. They use registry-provided helpers that know how to find information across different eras of the schema. This insulates projectors from layer evolution -- adding a new layer does not require updating existing projectors unless they want to use the new information.

---

## 16. Seeding/Simulation via Schema Graph

**Source lines**: [graph-es-conversation-gemini.md](../research/conversations/graph-es-conversation-gemini.md) L8884-8955 (seeding logic as random walker through schema category, probability functor, exclusivity relationships), L9384-9474 (registry manifest with morphism labels, simulator realization strategy, storytelling layer output)

**Idea**: Use the schema graph's morphism taxonomy (from Topic 5) to generate realistic test data. The seeder acts as a "domain-aware actor" rather than a random data generator.

**Strategy by morphism type**:

- **Causal edges** (causal-reactive): Always generated deterministically. If `PaymentReceived` exists, `ReceiptGenerated` is automatically created because it is an inevitable consequence.
- **Decisive edges** (intentional-decisive): Generated with weighted probability. A `ProposalSubmitted` event has a 40% chance of leading to `ProposalRejected` and 60% to `ProposalAccepted`, producing realistic lifecycle distributions.
- **Superseding edges**: Generated with a configurable frequency that represents "friction" or "change rate" in the domain. High superseding frequency means a volatile domain (contracts renegotiated often); low frequency means stability.
- **Compositional edges**: Determines breadth of the tree. A configurable "fan-out" parameter controls how many sub-entities are created per parent (e.g., 3-7 teams per organization, 10-50 tasks per project).

**Value**: Test data that looks like real business activity, with realistic lifecycle distributions and edge cases that emerge naturally from the probability model. Replaces hand-crafted seed scripts that inevitably drift from the real domain. The seeder is parameterizable -- "generate a project with high churn" vs. "generate a stable long-running project" -- and the morphism taxonomy ensures structural validity.

---

## Additional Discussion Ranges Not Covered as Separate Topics

The following conversation ranges contain material that informed multiple topics above but are not captured as standalone sections:

- **L1-258**: Initial EventRegistry code review, Effect Graph module integration for schema graph
- **L259-378**: Schema graph as internal Effect.Graph, `findNodeIndexByTag`, transitive closure
- **L379-866**: Graphviz DOT export (cone focus, group clustering, omit tags, downstream traversal) -- precursor to Topic C (Event Explorer), covered in its own design doc
- **L1446-2021**: React Flow + ELKjs web app implementation -- covered in Event Explorer design doc
- **L2386-2581**: Domain vs audit layer separation, ambient context, toggleable audit enforcement -- foundation for backlink layers design doc
- **L3081-3182**: Subdomain bounded contexts, namespaced registries, entry point events -- rejected as too rigid, informed the "layers as aspects" approach
- **L4042-4132**: Pluggable morphism constraints as alternative to fixed relationship types
- **L4132-4200**: Protocol as "story" unit, transitions as composite morphisms -- covered in Protocols design doc
- **L4275-4645**: Composite commands, protocol API detail, generative protocol -- covered in Protocols design doc
- **L4715-5145**: FSM vs non-FSM systems, join/parallel convergence, protocol as graph-generating functor
- **L5299-5449**: Multi-layered topology / multigraph (multiple edge planes sharing same nodes)
- **L5372-5449**: Modular/pluggable layer definition, late-binding constraints
- **L5525-5692**: Commutative diagram path constraints, path as composite morphism
- **L6163-6337**: Selector-based layer API, traits, causal propagation ("sticky metadata"), registry middleware pattern
- **L6492-6571**: Transit operations DX assessment (expressiveness, modularity, performance)
- **L6572-6643**: Command-event gap, causal failure as UI guidance, pre-flight checks
- **L7071-7198**: Commutativity of edges, orthogonal morphisms, commutative squares as invariants
- **L7199-7266**: Pullback example in transit maintenance domain
- **L8327-8495**: DDD mapping: aggregate boundaries, causal invariants as skeleton, hard constraints as immune system, soft constraints as culture
- **L8495-8884**: Exclusivity relationships, superseding behavior, recursive backlinks for state chains

---

## Summary of Cross-Cutting Themes

Several themes recur across these ideas:

1. **The graph is the source of truth**: Authentication, audit, compliance, and governance are all modeled as events, not as external concerns bolted on.
2. **Layers as the composition primitive**: Layers separate concerns (domain, provenance, compliance, governance) while sharing the same underlying graph structure.
3. **The smart constructor as the enforcement point**: Rather than scattering validation across handlers, the constructor resolves and validates all requirements in one principled step.
4. **Optics and functors as API building blocks**: Functional programming concepts (lenses, functors, monoids) provide composable, type-safe abstractions for working with the registry and graph.
5. **Temporal evolution without breakage**: Events, layers, protocols, and invariants all evolve over time. The architecture must handle heterogeneous history gracefully, never requiring "big bang" migrations.
