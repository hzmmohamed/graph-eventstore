> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-layered-registry-design-investigation.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Layered Registry — Design Investigation

**Status:** superseded by [2026-06-30-layer-alternatives-and-objectives.md](2026-06-30-layer-alternatives-and-objectives.md) — layer-centric architecture dropped

> Companion to [layered-registry-dependency-map.md](./2026-06-29-layered-registry-dependency-map.md). Documents what we've learned from the [Gemini chat](../../research/conversations/schema-graph-gemini-chat.md) analysis and the `@effect/typeclass` spike, and lays out the open questions that guide further design.

---

## 1. What We've Learned

### 1.1 The Central Idea: Composable Business Logic Layers

The Gemini chat proposes a shift from a flat EventRegistry (where all backlinks and constraints are declared inline per event) to a **layered** architecture where:

- **Events** define intrinsic structure: tag, payload, and core domain backlinks
- **Layers** define extrinsic concerns that attach to events: additional backlink requirements, path constraints, resolution logic, validation rules
- **The Registry** is the composition of a base event set plus N layers, each adding or modifying the requirements for event creation

This separation means different teams/concerns can independently define rules that apply to the same events without modifying the event definitions. The audit layer, compliance layer, and geofencing layer each live in their own module.

### 1.2 `@effect/typeclass` Does Not Fit the Registry

**Finding**: The `@effect/typeclass` package provides HKT-encoded typeclasses (`Covariant`, `Monoid`, `SemiProduct`, `FlatMap`) designed for **uniform containers** — types like `Option<A>`, `Array<A>`, `Effect<A, E, R>` where all elements share the same type parameter `A`.

The EventRegistry is a **heterogeneous accumulator**. Each `.add()` call expands the type:

```
Registry<{ A_v1: DefA }>
  → Registry<{ A_v1: DefA, B_v1: DefB }>
    → Registry<{ A_v1: DefA, B_v1: DefB, C_v1: DefC }>
```

This violates the fixed-shape assumption that `Covariant.map` requires. The `TypeLambda` encoding has exactly 4 slots (`In`, `Out1`, `Out2`, `Target`), all fixed-arity. A growing record type cannot be expressed in any of these slots.

**Evidence**: No heterogeneous accumulating type in the Effect ecosystem uses `@effect/typeclass`:
- `Schema.Struct` — plain generics + intersection spreading
- `Effect.Layer` — plain generics + `MergeAll` utility types
- `HttpApiGroup` / `HttpApi` — plain generics + conditional types
- `Config` — plain generics

All of these are builders that expand their type parameter on each method call, using TypeScript's own conditional and intersection types — not HKT typeclasses.

**What typeclasses *could* model** (but isn't worth the encoding cost):
- `Monoid<Registry<SameEvents>>` for merging two registries of identical shape — but this is just a merge function, no HKT needed
- `Covariant` over a uniform sub-collection within a registry — but event definitions are heterogeneous by design

### 1.3 Layers Should Be First-Class Objects, Composed via Domain-Specific Operators

The conclusion is not "no composable layers" — it's "compose them with builder operators, not algebraic typeclasses."

| Typeclass composition | Builder composition |
|---|---|
| `Layer` implements `Monoid`, `Covariant` | `Layer` has `.extend()`, `.replace()` methods |
| Composition uses generic `combine`, `map` | Composition uses domain-specific operators |
| Type safety via HKT constraints | Type safety via conditional types + intersection |
| No precedent in Effect for accumulating types | Exact pattern used by `Schema`, `Layer`, `HttpApi` |

Both approaches produce first-class composable Layer objects. Both are type-safe. The builder approach is idiomatic to Effect and avoids the complexity of encoding heterogeneous state in HKT slots.

### 1.4 The Existing EventRegistry Is Already on the Right Track

The current `EventRegistry` (in `packages/graph-eventstore/src/EventRegistry.ts`) already:
- Uses the builder pattern with immutable returns and type accumulation
- Maintains a `schemaGraph` (`Effect.Graph<string, string>`) built up with each `.add()`
- Enforces the `_v1`/`_v2` naming convention via `EventTagSchema`
- Supports version-aware `upcast` via `GetBaseName` / `GetLatestPayloadForBase`
- Has type-level transitive closure utilities (`GetFlattenedTransitive`, `GetNestedTransitive`)

The Layer System should be built **alongside** this, not as a replacement. Events continue to be defined via `.add()`. Layers are a new construct that enriches what the registry knows about those events.

### 1.5 The CommandRegistry Already Implements a Proto-Layer Pattern

The current `CommandBuilder` chain (`.withInput()` → `.emits()` → `.require()` → `.query()` → `.handler()` → `.build()`) is essentially a single-command layer pipeline:

1. `.require(key, invariant, map)` — attaches a named invariant with a payload mapper (a constraint layer)
2. `.query(queryFn)` — attaches supplementary data fetching (a resolution layer)
3. `.handler()` — receives the resolved context and produces events

The gap is that these are defined **per command**, not as reusable cross-cutting layers. A `ComplianceLayer` that applies to all events in the `DataCollection` group would need to be manually `.require()`d on every command that touches those events.

---

## 2. Open Questions

These questions guide the next phase of design. They are ordered by dependency — later questions depend on earlier answers.

### Q1. What is the shape of a Layer?

A Layer needs at minimum:
- **Selector**: Which events does it apply to? Options range from simple (tag list) to expressive (predicate on event metadata, optic/lens on payload structure)
- **Requirements**: What additional backlinks or path constraints does it declare?
- **Resolver**: How are those requirements filled — manually (added to command input) or automatically (discovered from the graph)?
- **Identity**: Name, code, description — for debugging, UI errors, governance

But the design space is wide:

**(a)** Are requirements always backlinks, or can a Layer declare payload-level constraints too (e.g., "events in group X must have a `regionId` field")?

**(b)** Can a Layer's resolver depend on another Layer's output? If so, layers form a dependency DAG and must be topologically sorted before execution. This adds significant complexity.

**(c)** Should a Layer carry its own invariant definitions (causal path requirements), or should invariants remain a separate concept that layers *reference*?

### Q2. How do Layers compose with the existing EventRegistry?

The chat proposes four operators on the Registry:

```typescript
Registry.empty()
  .use(BaseStructuralLayer)       // apply a layer's full rule set
  .extend("clearance", WaiverLayer) // widen what satisfies a named slot
  .replace("audit", ModernAuditV2)  // deprecate old layer for future events
  .add(GeofencingLayer)            // orthogonal new concern
```

Key sub-questions:

**(a)** Does `.use()` modify the EventRegistry type (adding new required backlinks to event definitions), or does it produce a *separate* `LayeredRegistry<Events, Layers>` type that wraps the base registry?

**(b)** How does `.extend("slot", layer)` know what "slot" means at the type level? Is a slot a named backlink key? A named invariant? A layer identity? The chat uses it as a named requirement slot (e.g., "clearance") that multiple layers can contribute to.

**(c)** `.replace()` creates a temporal fork. Does this mean the registry carries temporal state (a "governance timeline")? Or is replacement purely a code-level swap (the old layer definition is simply no longer in the source)?

### Q3. How do Layers affect the CommandBuilder pipeline?

Currently, `CommandBuilder.execute()` does:
1. Parse input + userData
2. Resolve invariants (capture context, validate)
3. Call handler (produce DraftEventChain)
4. Append to store (with OCC)

With Layers, the pipeline needs a new phase between 1 and 2:

1. Parse input + userData
2. **Layer resolution** — for each applicable layer, run the resolver to discover/fill derived backlinks
3. Validate invariants (including layer-declared path requirements)
4. Call handler (with enriched context including layer-resolved backlinks)
5. Append to store

**(a)** Does the handler receive the layer-resolved backlinks as part of its context? Or are layer backlinks injected transparently into the DraftEventChain?

**(b)** How does the command's type signature reflect which inputs are "free" (must be provided by the caller) vs. "derived" (filled by layers)? This is the `CommandInput = Variables − Knowns` inference from the chat.

**(c)** Can a command opt out of specific layers? (e.g., a migration command that doesn't require compliance)

### Q4. What is the relationship between Layers and the Schema Graph?

The `schemaGraph` currently tracks event types and backlink relationships. With Layers:

**(a)** Does each Layer add edges to the schema graph? (e.g., the audit layer adds `performedBy` edges from every event to `UserAccountCreated_v1`)

**(b)** Are layer-added edges distinguishable from core backlink edges in the graph? (The chat proposes "domain edges" vs. "audit edges" as separate edge sets sharing the same nodes — a multigraph.)

**(c)** Should the schema graph introspection API (capability A in the dependency map) be layer-aware? e.g., `getAncestors(tag, { layer: "domain" })` vs. `getAncestors(tag, { layer: "all" })`

### Q5. What does "versioning the graph" mean concretely?

The chat's core proposal (Section 50) is that the Layer stack is versioned, not individual events. But "versioning" means different things at different levels:

**(a)** **Code-level versioning**: You change the source code — swap `AuditLayerV1` for `AuditLayerV2` in the registry definition. Old events in the store were created under V1 rules; new events under V2. The store itself doesn't know about layer versions — it's just "events before commit X have these backlinks, events after have those."

**(b)** **Runtime governance**: Layer activations are themselves events in the graph (`LayerActivated`, `LayerDeactivated`). The Smart Constructor queries the governance stream to determine which layers are active. This is self-referential and significantly more complex.

**(c)** **Temporal dispatch in projectors**: Projectors must handle events from different eras (different layer configurations). The chat proposes Prism-based selectors that extract a consistent value regardless of which era the event came from.

Which level is the minimum viable version? (a) is achievable with just code changes. (b) requires the Layer System to be event-sourced itself. (c) requires projector-level tooling.

### Q6. Is the Audit Layer the right first use case?

The chat proposes separating `performedBy` / `*By` backlinks from domain backlinks as the motivating use case for Layers. This would mean:

- The `EventRegistry.add()` calls in `packages/events/src/events.ts` would no longer declare `createdBy`, `addedBy`, `archivedBy`, etc.
- An `AuditLayer` would declare: "for every event, require a `performedBy` backlink to `UserAccountCreated_v1`"
- In dev/test, the audit layer is absent — no auth system coupling
- In prod, the audit layer is present and enforced

This is compelling because:
- It's a real pain point (every event currently requires auth context even in tests)
- It's orthogonal to domain logic (clean separation)
- It's simple enough to validate the Layer pattern without complex resolution logic

But it raises a practical question: **how much of `packages/events/src/events.ts` would need to change?** Currently ~234 events declare `*By` backlinks. Removing them all is a massive refactor that touches every command, every projector, and the mobile sync protocol.

**(a)** Can Layers be introduced additively — keeping existing `*By` backlinks but also supporting layer-declared ones — to avoid a big-bang migration?

**(b)** Is there a smaller first use case that validates the Layer pattern without touching existing event definitions? (e.g., a new "geofencing" layer that adds location backlinks to a subset of events)

### Q7. How do Layers interact with DraftEventChain?

`DraftEventChain` is the typed builder for constructing sequences of related events. It tracks `Defined` (named output refs), `Required` (unfilled input slots), and `AppendedTags` at the type level.

**(a)** When a Layer resolves a backlink, does it fill a `Required` slot on the chain? Or does it add new events/backlinks outside the chain?

**(b)** If a Layer's resolver needs to query the event store (e.g., "find the latest SafetyClearance for this bus"), does that happen inside the chain execution or before it?

**(c)** Can a Layer's resolution produce additional events? (e.g., an audit layer that emits an `AuditLogEntry` event alongside every domain event)

---

## 3. Design Decisions (Confirmed)

Answers gathered through discussion, narrowing the design space.

### D1. Layer scope is strictly backlinks

Layers declare **backlink requirements only** — not payload constraints. A layer says "events matching selector X must have backlink Y to event type Z." Payload schemas remain the exclusive domain of `EventRegistry.add()`.

This keeps the layer system focused on the graph's topology (edges between event types) and avoids entangling it with data shape concerns.

### D2. Layers are independent — no inter-layer dependencies

A layer's resolver never reads another layer's output. All layers resolve independently, which means:

- **No dependency DAG** between layers. No topological sort needed at resolution time.
- **Layers can resolve in parallel** (`Effect.all({ concurrency: "unbounded" })`).
- **Layer subtraction happens at the `DraftEventChain` level, not the command input level.** Command input is the user's intent — not a 1:1 match with event backlinks. The chain's `Required` type must exclude layer-resolved backlinks so the handler doesn't need to provide them. No complex inference chain between layers.

This is a critical simplification over the chat's more ambitious "Higher-Order Layers" proposal (Section 40). We trade expressiveness for static analyzability.

### D3. Layers have runtime resolvers

A layer is not purely a type-level declaration. It carries an optional `resolve` effect that fills its declared backlinks from the runtime environment. Two modes:

1. **Ambient resolution**: The resolver reads from the Effect context (e.g., `yield* CurrentUser` to get the authenticated user's event ID for the audit layer)
2. **Graph resolution**: The resolver queries the event store (e.g., find the latest `SafetyClearance` for a given bus ID)

If a layer has no resolver, the handler must provide its backlinks in the `DraftEventChain`. If a layer has a resolver, its backlinks are excluded from the chain's `Required` type — the handler doesn't provide them, and they're merged at append time.

The command's `.withInput()` schema is unaffected by layers — it defines the user's intent, which may map to event backlinks through arbitrary handler logic. Layer subtraction operates on the `DraftEventChain`, not on the command input.

### D4. Backlinks are the only thing layers add to the graph

A layer does not:
- Define new event types (that's `EventRegistry.add()`)
- Emit additional events during resolution (that's the Policy Engine — capability J)
- Modify payloads

A layer exclusively adds **edges** (backlink requirements) to the schema graph. This means layer composition is purely about merging edge sets, which is simple and idempotent.

### D5. `.extend()` and `.replace()` operate on layer identity (name)

The "slot" in `.extend("clearance", WaiverLayer)` refers to the **layer's name/identity**, not a backlink key. Extending a layer means widening what satisfies that named concern (e.g., adding emergency waiver as an alternative path alongside individual clearance). Replacing means deprecating the old layer definition under that name.

### D6. The event store has no temporal awareness of layers

The event store is stateless with respect to layer versions. It does not know which layers were active when an event was created. It does not store governance events (`LayerActivated`, etc.).

This means:
- **Layer versioning is code-level** — you change the source, redeploy. Old events in the store have whatever backlinks they were appended with.
- **`.replace()` requires a migration effect** — the developer must provide an effect that resolves the "missing" backlinks for old events that were created under the replaced layer's rules. This is needed for projectors that must handle events from both eras.
- **No self-referential governance** (the chat's Sections 59–61 are out of scope for now). The registry does not event-source its own rule changes.

This is a deliberate simplification. Self-referential governance can be added later if needed, but it requires the Layer System to be stable first.

### D7. Invariants live on commands (**revised twice**)

~~Originally: "Invariants belong to Layers."~~ → ~~Revised: "Invariants belong to the sealed schema graph."~~ → Final: **Invariants live on commands via `.require()`.**

The sealed-graph `.invariant()` API was discarded because it required post-handler validation (the "handler as proposer" pattern), breaking CQRS semantics. The handler's return type should be honest — if it returns events, they will be persisted.

Invariant *templates* (`defineInvariant()` with `requireActive`, `unique`, `commute`, etc.) are standalone reusable objects wired into commands via `.require()`. They replace bespoke `InvariantBuilder` chains with concise declarative definitions, but enforcement stays pre-handler.

See [invariant-taxonomy-design.md](./2026-06-29-invariant-taxonomy-design.md) Section 4 for the full rationale and [append-pipeline-execution-order.md](./2026-06-30-append-pipeline-execution-order.md) for the pipeline analysis.

---

## 4. Open Questions (Remaining)

### Q2a. Separate `LayeredRegistry` type or enriched `EventRegistry`? — resolved

**Enriched `EventRegistry` (Option A).** `.use(layer)` is a method on `EventRegistry` itself.

The deciding factor: the registry must be the same everywhere. A "bare" registry without the audit layer would produce events missing `performedBy`, which the event store would reject (the schema graph includes `performedBy` as a required backlink). There's no valid use case for a stripped-down registry variant — the environment toggle is at the service implementation level (`CurrentUser` resolves to a real user in prod, a system user in dev), not at the registry level.

Since there's only one registry configuration, a separate `LayeredRegistry` wrapper adds nothing. `.use()` lives directly on `EventRegistry`.

### Q3. How do Layers affect the CommandBuilder pipeline?

Given D3 (layers have runtime resolvers) and D2 (layers resolve independently):

The pipeline becomes:
1. Parse input + userData
2. **Layer resolution** — run all applicable layer resolvers in parallel, each filling their declared backlinks from the environment
3. Validate invariants (including layer-declared path requirements)
4. Call handler (with domain backlinks from input + layer-resolved backlinks merged)
5. Append to store

These questions have been resolved in [smart-constructor-audit-layer-protocols.md](./2026-06-29-smart-constructor-audit-layer-protocols.md):

**(a)** Resolved: Handler is blind to layers. Layer backlinks are merged at the append step, not visible to the handler.

**(b)** Deferred: Automatic resolution of layer backlinks (where `DraftEventChain`'s `Required` type excludes layer-resolved backlinks) is deferred. Currently the handler must provide all backlinks explicitly, including layer-declared ones like `performedBy`. The handler receives `userData` (which contains the user's event ID) and wires it into backlinks manually — same as today. Automatic resolution is a future improvement.

**(c)** Resolved: Commands cannot opt out of layers. The registry is always the same (with all layers applied). The toggle is at the **service implementation level** — in production, `CurrentUser` resolves from auth; in dev/test/migration, it resolves to a system user. See Q7 below.

### Q6. First use case? — resolved

The audit layer is the first use case. No migration strategy needed — there is no production data. The schema changes directly.

### Q7. DraftEventChain interaction? — resolved

**(a)** Deferred: Currently the handler provides all backlinks manually (including layer-declared ones). Layer backlinks will be merged automatically at the append step in a future improvement.

**(b)** Resolved: Layer resolution happens after the handler, before append. See [append-pipeline-execution-order.md](./2026-06-30-append-pipeline-execution-order.md).

**(c)** Resolved: Layers cannot produce additional events (D4 confirmed). The audit use case does not require an `AuditLogEntry` event — the `performedBy` backlink on every event *is* the audit trail.

---

## 5. Recommended Next Step

**Design the Layer type in isolation** — before wiring it into the Registry or CommandBuilder.

Write a concrete TypeScript sketch of:
1. The `Layer<Name, Selector, Requirements, Resolver>` type
2. A simple `AuditLayer` instance (ambient resolution from auth context)
3. A simple `GeofencingLayer` instance (graph resolution from event store)
4. How two layers combine — what does the merged type look like?
5. How the "free variables" computation works at the type level

This doesn't need to compile or integrate with the existing codebase. It's a type-level sketch to test whether the design can express the confirmed decisions (D1–D7) without drowning in complexity.

Once the Layer type feels right, work backwards to wire it into `EventRegistry` and `CommandBuilder`.
