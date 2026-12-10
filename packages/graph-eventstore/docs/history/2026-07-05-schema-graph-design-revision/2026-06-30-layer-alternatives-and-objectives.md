> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-layer-alternatives-and-objectives.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Layer Alternatives and Objectives — Open Investigation

**Status:** done — resolution adopted: no layer abstraction

> After analyzing all 235 events and finding that the audit layer is the only clear cross-cutting use case, we revisit what "layers" should mean — or whether they're needed at all. This document captures four alternative approaches and the underlying questions about decomposition objectives.

---

## Context

The original Gemini chat proposed layers as a multigraph construct: shared event nodes with multiple edge sets (structural, provenance, logical). Each layer adds its own backlinks to events. Our design investigation (D1–D7) narrowed this to: layers add attributive backlinks only; constitutive backlinks stay in `.add()`.

After analyzing the actual event definitions (~235 events), we found:
- The audit layer (`performedBy`) is the only cross-cutting backlink — ~165 events have `*By` actor backlinks
- Process chains (onboard survey, traffic counts, etc.) are structural — each event has its own specific backlinks
- No other pattern emerged as a natural "layer" in the attributive sense

This raises the question: is the attributive-only layer system the right abstraction? Or should we reconsider the scope of what a "layer" means?

---

## Alternative 1: No Layer Construct

The entire graph is defined in a single flat builder. No separate `defineLayer()` or `.use()` API. Instead, the builder gets two new capabilities:

**a. Separate versioning axes** — `.revisePayload()` and `.reviseStructure()` as already designed, allowing payload and backlink evolution independently.

**b. Bulk backlink addition** — A method on the builder that adds a backlink to multiple or all events at once:

```typescript
registry
  .add("ProjectCreated", { payload: ..., backlinks: { org: "OrgCreated" } })
  .add("TerminalAdded", { payload: ..., backlinks: { network: "NetworkModelCreated" } })
  // ...234 more events...

  // Add performedBy to all events (or a subset)
  .addBacklinkToAll("performedBy", "UserAccountCreated")
  // or scoped:
  .addBacklinkTo(["ProjectCreated", "TerminalAdded", ...], "performedBy", "UserAccountCreated")
```

**Pros:**
- Simplest possible API — no new abstraction beyond the builder
- Everything is visible in one place
- No conceptual overhead of "what is a layer?"
- The dev/test toggle (omit `performedBy`) could be done by conditionally calling `.addBacklinkToAll()` based on environment

**Cons:**
- `.addBacklinkToAll()` is a blunt instrument — no selector, no resolver, just bulk addition
- No named grouping — the "audit concern" is just a method call, not a reusable object
- If multiple concerns need bulk backlinks (audit + geofencing + compliance), the builder accumulates conditional logic
- No resolver mechanism — the command handler must still manually wire `performedBy: userData.id` for every event

**Assessment:** This is the "YAGNI" option. It solves the immediate problem (removing `*By` ceremony) without introducing a new abstraction. It bets that cross-cutting backlinks beyond audit are unlikely. If they do emerge, the builder can be extended.

---

## Alternative 2: Layers as Attributive Backlink Units

This is the design we investigated in depth (D1–D7). Events are defined with constitutive backlinks in `.add()`. Layers add attributive backlinks only.

```typescript
const AuditLayer = defineLayer("Audit", {
  selector: "*",
  backlinks: { performedBy: "UserAccountCreated" },
  resolve: Effect.gen(function* () {
    const user = yield* CurrentUser
    return { performedBy: user.id }
  })
})

registry
  .add("ProjectCreated", { payload: ..., backlinks: { org: "OrgCreated" } })
  .use(AuditLayer)
  .seal()
```

**Pros:**
- Clean separation: events define structure, layers add context
- Named, reusable, toggleable (prod vs. dev)
- Resolver mechanism for ambient backlink filling
- Type-safe composition

**Cons:**
- After analyzing the domain, audit is the only concrete use case — the abstraction may be over-engineered for one use case
- The constitutive/attributive distinction requires judgment calls ("is this backlink structural or contextual?")
- Process chains (the majority of the domain) don't benefit from layers — they're structural by nature

**Assessment:** Architecturally sound but potentially over-built. The audit layer is real. Future layers (geofencing, compliance) are speculative. The design is general enough to accommodate them but may not earn its complexity cost with a single use case.

---

## Alternative 3: Layers as Business Process Definitions

Layers define both events and backlinks in isolation. Each layer is a vertical slice of the domain — a self-contained business process.

```typescript
const OnboardSurveyLayer = defineProcessLayer("Onboard Survey", {
  events: [
    { tag: "OnboardSurveyStarted", payload: ..., backlinks: { trip: "TripAdded" } },
    { tag: "VehicleEnteredQueue", payload: ..., backlinks: { survey: "OnboardSurveyStarted" } },
    { tag: "VehicleBoardingStarted", payload: ..., backlinks: { vehicleEntered: "VehicleEnteredQueue" } },
    // ... entire onboard chain
  ]
})

const FrequencySurveyLayer = defineProcessLayer("Frequency Survey", {
  events: [
    { tag: "FrequencySurveyStarted", payload: ..., backlinks: { trip: "TripAdded" } },
    { tag: "VehicleEnteredQueue", payload: ..., backlinks: { survey: "FrequencySurveyStarted" } },
    // ... but wait — VehicleEnteredQueue is duplicated
  ]
})
```

**Pros:**
- Strong vertical slicing — each process is self-contained and readable as a unit
- Natural documentation — the layer IS the process description
- Aligns with the chat's original vision of layers as complete graph slices

**Cons:**
- **Event duplication is forced when processes share events.** The shared terminal departure sequence (10 events between onboard and frequency) would need to be duplicated in both layers. This is a poor match for reality — a `VehicleEnteredQueue` event is the same real-world occurrence regardless of whether it's an onboard or frequency survey.
- **Projectors become more complex.** If `VehicleEnteredQueue` is duplicated as two distinct event types, the projector must listen to both and handle them identically. This is code duplication driven by API design, not domain necessity.
- **Bends the domain expression to fit the API.** The domain says "a vehicle entered the queue." The API says "a vehicle entered the queue *in the context of* an onboard survey" vs. "a vehicle entered the queue *in the context of* a frequency survey." The context is already captured by the backlinks — the `survey` backlink points to either `OnboardSurveyStarted` or `FrequencySurveyStarted`. Duplicating the event type adds nothing.

**Assessment:** Tempting as an organizational tool but fundamentally flawed when processes share events. The duplication problem is not a minor inconvenience — it's a signal that the abstraction boundary is wrong. Events are domain facts; processes are interpretations of those facts. Forcing events into process-scoped silos conflates fact with interpretation.

---

## Alternative 4: Layers with Shared Event Convergence

An evolution of Alternative 3 that addresses the duplication problem. Layers define events, but when two layers define the same tag with the same payload schema, the events are **unified** in the final registry. The backlinks are merged.

```typescript
const OnboardSurveyLayer = defineProcessLayer("Onboard Survey", {
  events: [
    { tag: "OnboardSurveyStarted", payload: ..., backlinks: { trip: "TripAdded" } },
    { tag: "VehicleEnteredQueue", payload: VehicleEnteredPayload,
      backlinks: { survey: "OnboardSurveyStarted" } },
    // ...
  ]
})

const FrequencySurveyLayer = defineProcessLayer("Frequency Survey", {
  events: [
    { tag: "FrequencySurveyStarted", payload: ..., backlinks: { trip: "TripAdded" } },
    { tag: "VehicleEnteredQueue", payload: VehicleEnteredPayload,
      backlinks: { survey: "FrequencySurveyStarted" } },
    // ...
  ]
})

// When composed:
const registry = composeRegistry(OnboardSurveyLayer, FrequencySurveyLayer)
// VehicleEnteredQueue exists ONCE with:
//   payload: VehicleEnteredPayload
//   backlinks: { survey: ["OnboardSurveyStarted", "FrequencySurveyStarted"] }
//   (union type — automatically merged because both layers declared the same tag)
```

If the same tag is declared in multiple layers with **different** payload schemas, this is either a compile-time type error or a runtime error at registry construction — caught as early as possible.

**Pros:**
- Vertical slicing without duplication — each layer is a self-contained process, but shared events converge
- The merged registry reflects reality — `VehicleEnteredQueue` exists once with a union backlink
- Payload schema conflicts are caught early
- Each layer is independently readable as a process description
- Composition is explicit — the developer sees which layers are combined and can reason about overlaps

**Cons:**
- The merge semantics are complex — what happens when layers declare the same tag with the same payload but different backlink *keys* (not just different targets)? Is that a conflict or a union?
- The merged union backlinks (`survey: [Onboard, Frequency]`) are exactly what we have today — this approach produces the same schema graph, just from a different authoring perspective
- The "layer" becomes a code organization tool, not a runtime concept — the final registry is flat
- Events that belong to many processes (like `UserLocationCaptured`) would need to be declared in every layer that uses them, or there'd need to be a "shared events" base layer

**Assessment:** This is the most nuanced option. It gives the benefits of vertical slicing (process-oriented authoring) while converging to the correct flat schema graph. The merge semantics need careful design, but the core idea — same tag + same payload = same event, merge backlinks — is sound. The risk is that the authoring convenience doesn't justify the merge complexity if most events belong to exactly one process anyway.

---

## The Underlying Questions

Before choosing an alternative, we need to answer:

### What is the objective of decomposition?

Is it:

**(A)** **Code organization** — breaking a 5000-line `events.ts` file into readable, maintainable modules? If so, Alternative 4 (or even simple file splitting with cross-file imports) suffices. The "layer" is just an authoring boundary.

**(B)** **Runtime toggleability** — enabling/disabling concerns (audit in dev, compliance per environment)? If so, Alternative 2 is the right tool. Layers must be runtime constructs that affect the schema graph.

**(C)** **Independent evolvability** — allowing different teams or concerns to add backlinks without touching each other's code? If so, the Gemini chat's original multigraph vision (layers as independent edge sets) is the model. But this requires that concerns actually overlap on the same events — which in our domain, they mostly don't (audit excepted).

**(D)** **Documentation and communication** — expressing the domain as named business processes for domain-docs, onboarding, and stakeholder communication? If so, protocols (as documentation metadata) already solve this without any structural layer construct.

### What is a "layer" essentially?

The word "layer" has been used to mean different things throughout this investigation:

- **A cross-cutting backlink** (audit) — one backlink added to many events
- **A business process** (onboard survey) — a chain of events with their relationships
- **An edge set** (the multigraph) — an independent view of the graph
- **A named concern** (compliance, security) — a grouping for documentation
- **A toggleable feature** (dev vs. prod) — a runtime switch

These are fundamentally different concepts. Using one word for all of them creates confusion. Perhaps the answer is: don't call anything a "layer." Use the specific term for each concept:

| Concept | Term | Mechanism |
|---|---|---|
| Cross-cutting backlink | Bulk backlink (`.addBacklinkToAll()`) | Builder method |
| Business process chain | Protocol (`defineProtocol()`) | Documentation metadata |
| Toggleable backlink | Environment-scoped backlink | Conditional builder call |
| Named concern grouping | Protocol or doc annotation | Documentation |
| Independent edge set | Not needed in our domain | — |

### Is the audit layer special enough to warrant a general abstraction?

The audit layer is:
- The only cross-cutting backlink in the domain
- A real pain point (coupling to auth in tests)
- Solvable with `.addBacklinkToAll()` + conditional environment check

If we build a full layer system for one use case, we're betting on future use cases that may never come. If we use `.addBacklinkToAll()`, we solve the problem without the abstraction. The abstraction can be introduced later if more use cases emerge.

---

## Critical Response (Claude Opus)

### Alternative 1 is the strongest option

It solves the actual problem (audit ceremony) with the minimum abstraction. It's honest about what the domain needs. The risk is low — if a richer abstraction is needed later, it can be introduced on top of a flat registry without breaking anything. No corners are painted.

The one weakness — no resolver mechanism, so the handler still writes `performedBy: userData.id` manually — is already deferred by design decision. The weakness is deferred with it.

### Alternative 4 is intellectually interesting but practically weak

The merge semantics are where it breaks down:

- If layer A declares `VehicleEnteredQueue` with `{ survey: "OnboardSurveyStarted" }` and layer B declares it with `{ survey: "FrequencySurveyStarted" }`, the merge produces `{ survey: ["OnboardSurveyStarted", "FrequencySurveyStarted"] }` — which is exactly what you'd write by hand in `.add()`. The merge reconstructs what already exists.

- If backlink *keys* differ between layers on the same tag, it's ambiguous whether that's a merge (union of keys) or a conflict. The event ends up with backlinks from multiple "processes" and neither layer sees the full picture.

- The end product is always the same flat schema graph. The layers dissolve at composition time. If the final product is identical, the authoring convenience must justify the merge machinery.

**Additional note from discussion**: Alternative 4 is fundamentally an authoring experience for decentralized teams — different teams working on different aspects of the domain define their layers independently and trust the merge. However, this decentralization is illusory: coordinating event tag names already requires communication between teams. If team A names their event `VehicleDeparted` and team B names theirs `VehicleLeftQueue`, the merge silently produces two distinct events instead of converging. The merge only works when teams have already agreed on naming — which means they're already coordinating, which undermines the "independent layers" premise.

Furthermore, the merge approach loses the ability to express backlink alternatives as explicit string unions in the `.add()` call. Today, `survey: ["OnboardSurveyStarted", "FrequencySurveyStarted"]` is a clear declaration visible at the definition site. With merge, this union is an emergent property of layer composition — you can't see it by reading any single layer.

### Alternative 3 was correctly identified as fatally flawed

Duplicating events when processes share them bends the domain to fit the API. The shared terminal departure sequence (10 events between onboard and frequency) is the proof. The domain says "a vehicle entered the queue" — one fact. The API shouldn't force saying it twice because two processes care about it.

### The underlying tension

The four alternatives oscillate between two valid but competing desires:

**Desire A: Vertical slicing** — "I want to define the onboard survey as a self-contained unit, reading top to bottom, seeing the full chain." This is a code organization and readability goal.

**Desire B: Domain fidelity** — "Events are domain facts. A `VehicleEnteredQueue` is one fact shared across processes. I shouldn't duplicate it or force it into a silo." This is a modeling correctness goal.

These compete because vertical slicing wants to own events within a slice, but domain fidelity says events belong to the domain, not to a slice:

- Alt 1 sides fully with domain fidelity (one flat registry, events belong to nobody)
- Alt 2 sidesteps the tension (layers don't define events, only add backlinks)
- Alt 3 sides fully with vertical slicing (and pays the duplication cost)
- Alt 4 tries to have both (and pays the merge complexity cost)

### Recommendation: Alternative 1 + Protocols

The flat registry with `.addBacklinkToAll()` handles structure. Protocols (documentation metadata) handle vertical readability. Both desires are served without tension:

- The schema graph is flat and domain-faithful (events defined once, backlinks explicit)
- Protocols group events into readable processes for documentation and seeding
- `.addBacklinkToAll()` handles the one cross-cutting concern (audit)
- No merge semantics, no layer abstraction, no new concepts

The only thing lost compared to richer alternatives is the *possibility* of future extensibility through layers. But that possibility is speculative — the domain analysis showed one cross-cutting concern in 235 events. Building for speculation is what has been pruned throughout this design phase.

### A pattern worth noting

The investigation kept circling back to layers despite finding limited use cases. This is likely because the Gemini chat presented layers as the central architectural innovation, and it's hard to let go of a compelling vision even when the domain doesn't demand it. The transit operations examples in the chat (security clearance + maintenance compliance overlapping on the same trip event) are genuinely impressive — but they describe a *different domain* with different overlap patterns than RouteLab's survey data collection domain.

RouteLab's domain is dominated by linear process chains with minimal overlap (the shared terminal departure sequence is the main exception). The audit concern is real but solvable without a general abstraction. The layer system as envisioned in the chat is a solution looking for a problem in this specific domain.

However — if `graph-eventstore` is being built as a reusable package (not just for RouteLab), the layer abstraction might earn its place for other domains. That's a different bet than "does RouteLab need this?"

---

## Further Exploration: Alternative 4 Refinements

Two additional ideas were considered for Alternative 4's merge machinery:

**Namespaced backlinks**: The merged backlinks object could use the layer name as a top-level field, with each layer's backlinks nested under it. This eliminates key conflicts — `onboard.survey` and `frequency.survey` coexist without ambiguity. However, this changes the backlink data model fundamentally and complicates every downstream consumer (projectors, commands, the store).

**Disambiguation at merge time**: The `composeRegistry()` call could require explicit disambiguation for shared event types — forcing the developer to specify how conflicting backlinks should be resolved. This is more principled than silent merge-to-union, but adds ceremony at the composition site.

Both refinements are solutions to problems that only arise when the domain is owned by multiple teams working independently. For a single-team domain, they add complexity without proportional value.

## The Integration Events Parallel

Traditional event-driven DDD systems handle domain decomposition differently: separate bounded contexts with separate event stores, integrating via **integration events** at the boundaries. Each context owns its events and deploys independently. The boundary is physical (separate services, separate databases), not just logical.

This approach maximizes isolation but introduces heavy ceremony:
- Integration events must be defined and maintained at every boundary
- Eventual consistency between contexts creates operational complexity
- The same domain fact (a vehicle departed) may be represented differently in each context
- Schema evolution across boundaries requires coordination anyway

The shared graph approach avoids all of this. One event store, one schema graph, one deployment. The trade-off is that the schema graph is large and needs organizational help — but that's a documentation problem, not an architectural one.

**The conclusion**: breaking down the domain is appealing for **documentation and storytelling**, not for structural isolation. The shared graph is the correct model for a domain owned by one team. Protocols (documentation metadata grouping events into named business processes with narratives and actors) address the storytelling need without imposing structural boundaries.

---

## Resolution

The shared event graph is the right model. Domain decomposition into layers, processes, or bounded contexts is unnecessary for RouteLab's single-team domain.

The remaining needs map to specific, simple mechanisms:

| Need | Solution |
|---|---|
| Audit backlink ceremony | `.addBacklinkToAll("performedBy", "UserAccountCreated")` |
| Payload/backlink evolution | `.revisePayload()` / `.reviseStructure()` |
| Domain storytelling | `defineProtocol()` — documentation metadata |
| Synthetic data generation | `defineSeed()` — declarative overlay on protocols |
| Write-path governance | `defineInvariant()` templates wired via `.require()` |
| Code organization | File splitting with cross-file imports (when `events.ts` grows too large) |

No "layer" abstraction is needed. Each concern has its own specific, minimal mechanism.
