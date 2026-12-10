> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-remaining-topics.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Remaining Topics from the Schema Graph Chat

**Status:** proposed — backlog of unexplored topics, no decision

> Topics from the [Gemini chat](./schema-graph-gemini-chat-index.md) not yet investigated in depth. Categorized by nature and priority.

---

## Architecturally Significant (Future Design Work)

### J. Policy Engine (Chat sections 67–69)

Soft constraints as reactive event generators — the third invariant class from the chat's "Trinity of Invariants."

**What it is**: An async stream processor that watches the event stream, detects violations of eventual-consistency rules, and emits typed violation/correction events back into the store. Each policy defines its own specific outcome event with backlinks to the triggering events.

**Distinction from projectors**: A projector reads events and writes to a read model (a view). A policy reads events and writes *new events* back to the store. Policies are write-side reactive logic, not read-side projections.

**Example**: A `RestPeriodPolicy` watches for `ShiftStarted` events and checks whether the driver had sufficient rest since their last `ShiftEnded`. If not, it emits a `RestPeriodBreach` event that a manager must resolve. The breach event has typed backlinks to both the offending `ShiftStarted` and the previous `ShiftEnded`.

**Why deferred**: Policies depend on having the layer system and sealed-graph invariants in place. They're the "eventually consistent" complement to the synchronous invariants. The existing projector infrastructure (`RelationalProjector`, `InMemoryProjector`) provides the streaming foundation, but the write-back pattern (policy emitting events) is new.

**When to revisit**: After the sealed-graph invariant system is implemented and battle-tested. Policies are the natural next step when synchronous invariants prove insufficient for cross-aggregate or time-delayed rules.

### Authorization API Integration

Separate from defining authorization rules (`.authorize()` on commands), the write API (`apps/observer-write-api`) needs to handle authorization failures in the GraphQL response layer.

**What it involves:**
- Auto-generated GraphQL mutations must distinguish authorization failures from domain precondition failures
- Authorization errors should return a distinct error type (not `InvariantViolationError`) so the UI can differentiate "entity is archived" (domain) from "you don't have access" (authorization)
- The error response should include the authorization rule's metadata (which rule failed, what relationship was missing) for actionable UI feedback

**Depends on:** `.authorize()` API on `CommandBuilder` being implemented first. The API layer consumes the structured errors that `.authorize()` produces.

**When to implement:** After `.authorize()` is defined on commands and authorization rules are wired for at least one command (the `StartSurvey` gap is a good first candidate).

### K. Pre-flight & UX (Chat sections 47–48)

UI-side causal discovery before command submission.

**What it is**: The frontend queries the sealed registry for "what does this command require?" and checks whether all layers can resolve and all invariants would pass — before the user hits submit. Returns a `CausalGapReport` that enables/disables buttons and shows "Action Required" prompts.

**Example**: Before showing the "Start Trip" button, the UI asks: "Can `TripStarted` be appended right now?" The pre-flight check finds that the `SafetyClearance` invariant would fail because the driver's clearance expired. The UI disables the button and shows: "Driver clearance expired — renew before starting trip."

**Depends on**: The smart constructor pipeline (F, done) — pre-flight is essentially a dry run of the append pipeline that stops before step 5 (handler execution) and returns the invariant validation results as structured data.

**When to revisit**: After the smart constructor pipeline is implemented. The pre-flight API is a natural extension — expose the validation phases as a query rather than a mutation.

---

## Implementation Work (No Design Needed)

### D. Visualization (Chat sections 2–7)

Graphviz DOT export and React Flow interactive explorer for the schema graph. The chat includes complete implementations — `exportRegistryToDot` with cone focus, group clustering, `omitTags`, upstream/downstream traversal.

**Current state**: `apps/domain-docs` auto-generates from the EventRegistry. Graphviz export scripts were prototyped in the chat. React Flow prototype exists as chat code.

**Next step**: Wire the Graphviz exporter into `packages/events` as a package script (`pnpm run export:graphviz` already exists). Optionally integrate the React Flow explorer into `domain-docs`.

---

## Infrastructure (Future Work)

### GDPR / Crypto-shredding (Chat sections 15–16)

PII vault pattern for handling the Right to be Forgotten in an immutable event store.

**Core idea**: PII is stored in a separate vault keyed by `pii_secret_id`. Events store only the reference. Erasure destroys the vault key, making payloads unreadable while keeping the DAG intact.

**Also covers**: Limited retention backups (on purge, create fresh backup, delete previous), tombstone log of purged IDs for re-application after restore.

**When relevant**: Before RouteLab handles real user PII in production with GDPR obligations.

### Subdomain Composition (Chat sections 17, 20–21)

Cross-registry backlinks and `combine` Monoid for modular registry definitions.

**Core idea**: Define subdomain registries independently (`NetworkRegistry`, `PlanningRegistry`) with cross-boundary backlinks validated at compile time. Combine into a unified registry via a monoidal merge.

**When relevant**: When `packages/events/src/events.ts` grows large enough that a single file becomes unmanageable. Currently ~234 events in one file — approaching the threshold but not yet painful.

---

## Documentation / Enrichment (Not Architectural)

### Backlink Morphism Taxonomy (Chat sections 78–79)

Five semantic types for backlinks: Causal-Reactive, Intentional-Decisive, Superseding, Temporal-Sequential, Structural-Compositional.

**Value**: Labeling edges in lifecycle diagrams, enriching domain-docs with semantic context. Could be metadata on protocol definitions or schema graph annotations.

**Decision**: Not architectural. Useful as documentation enrichment when protocols and domain-docs are mature.

### XOR Edges / Exclusive Futures (Chat sections 73, 76–77)

Mutually exclusive outcomes modeled as special `CONFLICTS_WITH` edges in the graph.

**Decision**: Dismissed. Exclusivity is already handled by:
- **Backlinks** (structural exclusivity — downstream events require one specific path)
- **Invariants** (rule-based exclusivity — can be added/removed as domain evolves)

Hardcoding exclusivity into graph topology is wrong because what looks like a "turning point" today may become a reversible transition tomorrow. The graph should allow both events to exist; the projector decides what the current state means.

### Category Theory Formalization (Chat sections 53–55)

Registry as Presheaf, Smart Constructor as Adjunction, Topos interpretation.

**Value**: Theoretical framing useful for explaining the architecture to mathematically-inclined audiences. Could inform documentation or conference talks.

**Decision**: Not actionable for implementation. The categorical language is useful for reasoning about the design but doesn't produce code.

---

## Summary

| Topic | Nature | Priority | Blocked by |
|---|---|---|---|
| J. Policy Engine | Architecture | Medium | Sealed-graph invariants in production |
| K. Pre-flight & UX | Architecture | Medium | Smart constructor implementation |
| D. Visualization | Implementation | Low | Nothing — can start anytime |
| GDPR | Infrastructure | Low | Production PII handling |
| Subdomain Composition | Scalability | Low | Registry size becoming painful |
| Morphism Taxonomy | Enrichment | Low | Protocols + domain-docs maturity |
| XOR Edges | Dismissed | — | — |
| Category Theory | Documentation | Low | Nothing — nice to have |
