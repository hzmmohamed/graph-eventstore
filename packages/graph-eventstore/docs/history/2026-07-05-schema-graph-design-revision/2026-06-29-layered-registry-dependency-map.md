> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-layered-registry-dependency-map.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Layered Registry — Capability Dependency Map

**Status:** superseded by [2026-06-30-layer-alternatives-and-objectives.md](2026-06-30-layer-alternatives-and-objectives.md) — layer-centric architecture dropped

> Derived from [schema-graph-gemini-chat-index.md](./schema-graph-gemini-chat-index.md). Each capability cluster groups related ideas from the chat and identifies what it depends on.

---

## Dependency Graph (read arrows as "requires")

```
                    ┌──────────────────────────┐
                    │  A. Schema Graph          │
                    │     Introspection         │
                    └─────────┬────────────────┘
                              │
                 ┌────────────┼────────────────────┐
                 │            │                     │
                 ▼            ▼                     ▼
  ┌──────────────────┐ ┌───────────────┐  ┌────────────────────┐
  │ B. Backlink      │ │ C. Invariant  │  │ D. Visualization   │
  │    Semantics &   │ │    Taxonomy   │  │    & Documentation │
  │    Cardinality   │ │               │  │                    │
  └────────┬─────────┘ └───────┬───────┘  └────────────────────┘
           │                   │
           └─────────┬─────────┘
                     │
                     ▼
          ┌──────────────────────┐
          │  E. Layer System     │
          │     (Core)           │
          └──────────┬───────────┘
                     │
           ┌─────────┼──────────────┐
           │         │              │
           ▼         ▼              ▼
  ┌──────────────┐ ┌────────────┐ ┌───────────────────┐
  │ F. Smart     │ │ G. Layer   │ │ H. Audit/         │
  │ Constructor  │ │ Versioning │ │ Provenance Layer   │
  │ Pipeline     │ │ & Govern.  │ │                    │
  └──────┬───────┘ └─────┬──────┘ └───────────────────┘
         │               │
         └───────┬───────┘
                 │
                 ▼
      ┌──────────────────────┐
      │  I. Protocol /       │
      │     Story Pattern    │
      └──────────┬───────────┘
                 │
        ┌────────┼────────┐
        │        │        │
        ▼        ▼        ▼
 ┌──────────┐ ┌────────┐ ┌──────────────────┐
 │ J. Policy│ │K. Pre- │ │ L. Generative    │
 │ Engine   │ │flight  │ │    Simulation    │
 │          │ │ & UX   │ │                  │
 └──────────┘ └────────┘ └──────────────────┘
```

---

## A. Schema Graph Introspection

**What**: Expose the `EventRegistry.schemaGraph` as a queryable API — ancestors, descendants, topological sort, cone extraction, cycle detection.

**Why first**: Every downstream capability needs to walk the schema graph. Layers need to know what backlinks exist. The Smart Constructor needs transitive closure. Visualization needs traversal. Currently the graph is stored but has zero public query surface.

**Chat sections**: 1, 2–5, 18

**Exists today**: `schemaGraph` field exists on `EventRegistry`, `findNodeIndexByTag` is private. No public traversal API.

**Gap**: No `getAncestors(tag)`, `getDescendants(tag)`, `topologicalSort()`, `getCone(tag, direction)`, `isAcyclic()`. These are all expressible via `Effect.Graph` but not yet surfaced.

---

## B. Backlink Semantics & Cardinality

**What**: Enrich backlink definitions with semantic type and cardinality metadata. The chat identifies five morphism types (Causal-Reactive, Intentional-Decisive, Superseding, Temporal-Sequential, Structural-Compositional) and cardinality annotations (1:1 Monic, 1:N Free, 0..1 Optional).

**Why early**: Layers need to know *what kind* of relationship a backlink represents to apply the right constraint strategy. The Smart Constructor needs cardinality to know whether a backlink can be auto-resolved (1:1) or requires user disambiguation (1:N). The Simulator needs cardinality for generation budgets.

**Chat sections**: 24, 32–33, 42–43, 75, 76–79

**Exists today**: Backlinks are just `Record<string, Tag | Tag[]>`. No semantic type, no cardinality. The `Tag[]` (union backlinks) is the only form of disjunction.

**Gap**: Need a richer backlink definition — at minimum `{ target: Tag | Tag[], cardinality?: "1" | "N" | "0..1", semantic?: string }`. The five-type taxonomy and the `.narrow()` runtime support are separate follow-ups.

**Depends on**: **A** (need graph queries to validate cardinality constraints structurally)

---

## C. Invariant Taxonomy

**What**: Formalize the three invariant classes as distinct first-class constructs:
1. **Causal Invariants** — path requirements enforced by backlink existence (synchronous, local)
2. **Hard Set Constraints** — uniqueness/cardinality/exclusion checked against projected state (synchronous, global)
3. **Soft Constraints** — eventual consistency checks that emit violation events (async)

Also: Named Invariants as objects with `code`, `description`, `requirement` — single source of truth for Registry, UI, API, and Auditor. Structured error objects with causal traces.

**Chat sections**: 23, 25, 28–29, 63–66

**Exists today**: `DomainInvariant.ts` has `InvariantBuilder` and `UserScopedInvariantBuilder`. These map roughly to Hard Set Constraints. Causal invariants are implicit (backlinks enforce them). Soft constraints don't exist. Named invariant metadata exists (`InvariantMetadata`) but structured error traces do not.

**Gap**: Causal invariants need to be surfaced as explicit path requirements (not just implicit in backlinks). Soft constraints need an async stream processor pattern. The `CausalIncomplete` structured error type doesn't exist.

**Depends on**: **A** (path requirements are graph queries)

---

## D. Visualization & Documentation

**What**: Graphviz DOT export, React Flow interactive explorer, domain-docs generation from registry metadata. Cone focus, group clustering, omitTags, upstream/downstream traversal.

**Chat sections**: 2–7

**Exists today**: `apps/domain-docs` auto-generates from EventRegistry. Graphviz export scripts exist (from the chat itself). React Flow prototype was built in the chat.

**Gap**: The existing Graphviz export may not be wired into the monorepo as a package command. React Flow app is a prototype. Neither uses the schema graph introspection API (they walk the graph manually).

**Depends on**: **A** (traversal queries power all visualization)

---

## E. Layer System (Core)

**What**: The central new abstraction. A Layer is a standalone module that:
- Selects which events it applies to (via tag, predicate, or optic/lens)
- Declares additional backlink requirements (path requirements, derived backlinks)
- Has a `resolve` function that discovers and fills backlinks automatically
- Can depend on other layers' outputs (topological sort of resolvers)

The Registry becomes a composition of Layers via `.use()`, `.add()`, `.extend()`, `.replace()` operators.

**Chat sections**: 34–36, 39–40, 44–45, 49–50

**Exists today**: Nothing. The EventRegistry is a flat builder. CommandRegistry handles invariants but has no concept of composable, selector-based, auto-resolving layers.

**Gap**: This is the biggest new construct. Needs:
- `Layer` type definition (selector + resolver + output backlinks)
- `Registry.use(layer)` / `.add()` / `.extend()` / `.replace()` operators
- Topological sort of dependent resolvers
- Type-level tracking of which backlink slots are filled vs. free

**Depends on**: **A** (layers query the schema graph), **B** (layers need to know backlink semantics to choose resolution strategy), **C** (layers declare invariants — causal path requirements are the primary mechanism)

**`@effect/typeclass` relevance**: This is where `Covariant`, `SemiProduct`, `Monoid` matter. A `Registry<Events, Links>` can be modeled as a `Covariant` functor (map over event definitions), with layer composition as a `Monoid` (empty registry + combine). The `compose` / `product` operations from `@effect/typeclass` could formalize how layers merge their backlink requirements.

---

## F. Smart Constructor Pipeline

**What**: The event creation function that:
1. Takes minimal user input (only free variables not discoverable by layers)
2. Runs the layer pipeline to fill derived backlinks
3. Validates all invariants (causal + set + commutative diagrams)
4. Fails with structured `CausalViolationError` if any layer can't resolve
5. Returns a fully-populated event ready for append

The command's type signature is auto-narrowed to only expose free variables.

**Chat sections**: 37–38, 41, 56–57

**Exists today**: `CommandBuilder.execute()` does steps 2–4 partially (invariant validation + append), but backlinks are always manually provided. There is no auto-resolution, no derived backlinks, no input minimization.

**Gap**: The `execute` pipeline needs to be extended with a "layer resolution" phase before invariant validation. `DraftEventChain` needs to become layer-aware — its `Required` type must exclude layer-resolved backlinks so handlers don't provide them. This is a significant type engineering effort on the chain, not on the command input.

**Depends on**: **E** (the layer pipeline is the core of the smart constructor), **C** (invariant validation is a phase in the pipeline)

---

## G. Layer Versioning & Governance

**What**: Versioning the *rule system* (the Layer stack) rather than individual events:
- `.replace("slot", NewLayer)` creates a Temporal Fork — old events follow old rules, new events follow new rules
- Layer activation as graph events — `LayerDefined`, `LayerActivated` events in the governance stream
- Self-referential governance: the Smart Constructor queries for activation events
- Adjudication logic for conflicting activations (dispatch lenses, specificity)

**Chat sections**: 46, 50, 58–61

**Exists today**: Nothing. Event-level versioning exists (`GetBaseName` + `upcast`). No concept of layer versioning, governance stream, or temporal dispatch.

**Gap**: This is the most architecturally ambitious piece. Requires the Layer System to be stable first, then adds temporal awareness and self-referential governance events.

**Depends on**: **E** (layers must exist before they can be versioned), **F** (the Smart Constructor must support temporal dispatch — "which layers were active when this event was created?")

---

## H. Audit / Provenance Layer

**What**: Separate the "who did this" (`performedBy`) from domain backlinks. Two concrete proposals:
1. Move actor to an `EventEnvelope` enforced at the store level (not in `EventRegistry.add()`)
2. Domain edges vs. audit edges as separate edge sets sharing the same node set
3. Dev/prod schema divergence — audit columns/tables absent in dev
4. GDPR crypto-shredding via PII vault

**Chat sections**: 12–16

**Exists today**: `performedBy` / `*By` backlinks are domain-level in `events.ts`. No envelope pattern. No PII vault.

**Gap**: This is a refactor of how `*By` backlinks work across the entire event registry. The Layer System makes this natural — audit becomes just another layer that can be toggled.

**Depends on**: **E** (audit is the first "real" layer use case — orthogonal, toggleable, with its own edge set)

---

## I. Protocol / Story Pattern

> **Updated**: After investigation, protocols are **documentation objects only** — not enforcement mechanisms. See [smart-constructor-audit-layer-protocols.md](./2026-06-29-smart-constructor-audit-layer-protocols.md) Section 3.

**What**: A descriptive metadata object grouping related events into a lifecycle narrative. A Protocol declares events with roles (initial, transition, terminal) and cardinality, plus narrative context, actors, and evolution history. Consumed by `domain-docs` (lifecycle diagrams) and `seed-eventstore` (declarative synthetic event generation).

**What it is NOT**: Protocols do not define event types, generate commands, or enforce lifecycle rules. Ordering is enforced by backlinks. Terminal states are handled by projectors. Cardinality is documentation, not a constraint.

**Chat sections**: 26–27, 30–32, 71

**Exists today**: Nothing directly. `CommandRegistry` defines commands independently of event lifecycles. No protocol/story grouping.

**Gap**: A `defineProtocol()` function producing a metadata object with `narrative`, `events`, `actors`, `evolution`. A `defineSeed()` function producing a declarative overlay with duration distributions and cardinality distributions.

**Depends on**: Sealed schema graph (for tag validation). No dependency on E, F, or G — protocols are metadata, not architecture.

---

## J. Policy Engine

**What**: Reactive event generators that observe the event stream and produce new events:
- Soft constraints that emit violation events
- Pattern-action policies (e.g., loyalty rewards)
- Each policy defines its own typed outcome event with backlinks
- Policies are *not* projectors — they write, not read

**Chat sections**: 67–69

**Exists today**: Projectors exist (`RelationalProjector`, `InMemoryProjector`). They are read-only. No write-back pattern.

**Gap**: A `Policy` type that subscribes to events, evaluates predicates, and emits new events via the append pipeline. Needs careful design to avoid infinite loops (policy output triggering the same policy).

**Depends on**: **I** (policies often operate within a protocol's lifecycle), **C** (soft constraints are the invariant class that policies enforce)

---

## K. Pre-flight & UX Integration

**What**: UI-side causal discovery before command submission:
- Query the registry for "what does this command require?"
- Check the graph for "can all layers resolve?"
- Return `CausalGapReport` — enable/disable buttons, show "Action Required" prompts

**Chat sections**: 47–48

**Exists today**: Nothing. The web dashboard (`react-tanstarter`) has no awareness of layer requirements.

**Gap**: Requires exposing the Smart Constructor's resolution logic as a "dry run" query — no append, just discovery.

**Depends on**: **F** (the Smart Constructor pipeline is what gets dry-run), **C** (structured error objects are what the UI renders)

---

## L. Generative Simulation

**What**: Monte Carlo engine that treats the schema graph + cardinality + exclusivity as a stochastic map. Walks the schema category, samples at each fork, realizes synthetic event histories. Use cases: stress-testing policies, capacity planning, discovering missing invariants.

**Chat sections**: 73–75, 79

**Exists today**: `packages/seed-eventstore` exists but is a manual seeding tool.

**Gap**: Transform `seed-eventstore` into a schema-driven generator that uses backlink cardinality and exclusivity metadata to produce statistically valid synthetic histories.

**Depends on**: **B** (cardinality annotations drive generation budgets), **E** (exclusive futures / XOR edges are a layer-level concept), **I** (protocols define the lifecycle shapes that the simulator walks)

---

## Implementation Order (Suggested)

```
Phase 1 — Foundation
  A. Schema Graph Introspection
  B. Backlink Semantics & Cardinality (at least the data model)
  C. Invariant Taxonomy (at least named invariants + structured errors)
  D. Visualization (benefits from A immediately)

Phase 2 — Core Architecture
  E. Layer System

Phase 3 — Integration
  F. Smart Constructor Pipeline
  G. Layer Versioning & Governance (initial — .replace/.extend operators)
  H. Audit / Provenance Layer (first real layer)

Phase 4 — Higher-Order
  I. Protocol / Story Pattern
  J. Policy Engine
  K. Pre-flight & UX

Phase 5 — Generative
  L. Generative Simulation
```

---

## Open Question: `@effect/typeclass` Feasibility for E

The Layer System is the pivot. The chat proposes modeling it with `@effect/typeclass` Covariant/Monoid. The package provides:

- **`Covariant<F>.map`** — could model "transform all events in a registry" (e.g., apply a layer's backlink enrichment across matching events)
- **`Monoid<A>.combine` + `empty`** — could model registry merging (`.add()` is monoidal append)
- **`SemiProduct<F>.product`** — could model combining two registries where backlinks cross-reference
- **`FlatMap<F>.composeK`** — could model layer chaining (output of layer A feeds input of layer B)

The constraint is that `Kind<F, R, O, E, A>` requires the value type in the `Target` slot. A `Registry<Events>` where `Events` is a growing record type doesn't naturally fit the single-`A` slot — you'd need to model the registry as `Registry<A>` where `A` is a single event definition being mapped/combined, not the full event map.

**This needs a focused spike** to determine if the typeclass approach produces better type inference than the current fluent builder, or if it adds HKT complexity without practical benefit.
