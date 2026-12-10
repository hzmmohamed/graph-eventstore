> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-append-pipeline-execution-order.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Append Pipeline — Execution Order and Separation of Concerns

**Status:** done — describes implemented require/query command pipeline

> The append pipeline has three distinct phases with different purposes, timing, and data flow. This document clarifies what runs when and why.

---

## 1. The Three Phases

### Phase A: Command Execution (before handler)

**Purpose**: Provide the handler with data it needs to make decisions about which events to emit.

**What runs**:
- `.require()` — command-level invariants that validate preconditions and produce filter results
- `.query()` — declarative event queries that fetch store data for the handler

**Data flow**: Results from `.require()` and `.query()` are passed into the handler as `filterResults`. The handler uses this data to decide its logic — e.g., "does a sampling target already exist? If yes, emit Increased/Decreased. If no, emit Set."

**Failure behavior**: If a `.require()` invariant fails, the handler never runs. The command fails with an `InvariantViolationError`.

**Key property**: These run **before** the handler because the handler depends on their results.

### Phase B: Handler Execution

**Purpose**: Translate user intent into events. The handler receives command input + query results and produces a `DraftEventChain`.

**What the handler knows**:
- Command payload (user's input)
- User data (from auth context, via `.withUserData()`)
- Filter results from Phase A (invariant queries + explicit queries)

**What the handler does NOT know**:
- Which layers exist or what they resolve
- Which sealed-graph invariants will run after it
- Whether the events it produces will ultimately be accepted or rejected

**Key property**: The handler is **blind to layers and sealed-graph invariants**. It builds events with domain backlinks only. Layer backlinks (like `performedBy`) are not its concern.

### Phase C: Post-Handler Validation and Append

**Purpose**: Ensure the complete event (domain backlinks + layer backlinks) satisfies all governance rules, then persist.

**What runs** (in order):
1. **Layer resolution** — run all applicable layer resolvers in parallel. Each fills its declared backlinks from the Effect context (ambient services only — `CurrentUser`, `CurrentLocation`, etc.). No domain logic, no store queries.
2. **Backlink merge** — combine handler-produced backlinks with layer-resolved backlinks into the complete event shape.
3. **Append with OCC** — persist to the event store with optimistic concurrency control.

**Failure behavior**: If a layer resolver fails (missing service), the append fails with a `LayerResolutionError`. OCC conflicts trigger retry logic.

> **Note**: An earlier design included "sealed-graph invariant validation" as a post-handler step in Phase C. This was discarded — all invariant validation now runs in Phase A (pre-handler), keeping the traditional CQRS pattern where the handler's output is honest. See [invariant-taxonomy-design.md](./2026-06-29-invariant-taxonomy-design.md) Section 4 for rationale.

**Key property**: These run **after** the handler because they validate the handler's output. The handler's `DraftEventChain` is an input to this phase, not a product of it.

---

## 2. Why This Order Matters

### All validation before the handler

All invariants — both bespoke command-level (`.require()`) and template-based (`defineInvariant()`) — run before the handler. The handler's return type is honest: if it returns events, they will be persisted (barring OCC conflicts).

This preserves the traditional CQRS pattern: **validate → decide → persist**. The handler is the authority on what events to emit. It doesn't propose events that might be rejected.

### Layer resolvers are ambient, not domain

Layer resolvers run after the handler (Phase C) but they don't validate — they fill backlinks from ambient services. They must be **trivially ambient reads**:

- A resolver always succeeds if its service is available
- A resolver never fails with a domain error ("clearance expired")
- Domain-level "find and validate" logic belongs in invariants (Phase A), not resolvers

If a backlink requires a store query + domain predicate to fill (like "find clearance for this bus, max 30 minutes old"), that's an **invariant**, not a layer. The invariant validates the constraint; the command handler provides the backlink via `.query()` results.

### Discarded alternative: post-handler invariant validation

An earlier design split invariants into two systems: command-level (pre-handler) and sealed-graph (post-handler). The sealed-graph invariants would validate the complete event after the handler produced it, avoiding the mapping ceremony of `.require()`.

This was discarded because:

1. **Readability**: `.require(invariant, mapFn)` is explicit about what gets validated and when. Post-handler validation is unfamiliar and makes the handler's return type dishonest.
2. **CQRS semantics**: The handler should be the authority, not a "proposer" whose output can be rejected by a separate phase.
3. **Mapping is unavoidable**: Even post-handler, invariants that run before event creation would need command-input-to-invariant-input mapping. The ceremony is inherent to the pre-handler timing.
4. **Simplicity**: One validation phase is easier to reason about than two.

The invariant *templates* (`defineInvariant()` with `requireActive`, `unique`, `commute`, etc.) remain valuable as reusable definitions — they just live on commands via `.require()`, not on the sealed graph.

---

## 3. Full Pipeline

```
┌─────────────────────────────────────────────────────────┐
│ Phase A: Command Execution                              │
│                                                         │
│  1. Parse input + userData                              │
│  2. Run .require() invariants (bespoke + template-based)│
│     → fail? → InvariantViolationError (stop)            │
│  3. Run .query() data fetching                          │
│  4. Call handler with { payload, userData, filterResults }│
│     → produces DraftEventChain (domain backlinks only)  │
│                                                         │
├─────────────────────────────────────────────────────────┤
│ Phase C: Post-Handler Layer Resolution and Append       │
│                                                         │
│  5. Layer resolution (parallel, ambient only)           │
│     → fail? → LayerResolutionError (stop)               │
│  6. Merge: handler backlinks + layer backlinks          │
│  7. Append with OCC                                     │
│     → fail? → OptimisticConcurrencyError (retry)        │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

---

## 4. Examples

### Audit layer (`performedBy`)

- Phase A: Invariants validate, handler runs, produces `{ tag: "TerminalInvalidated", backlinks: { terminal: id } }`
- Phase C step 5: Audit layer resolver reads `CurrentUser`, returns `{ performedBy: userId }`
- Phase C step 6: Merge → `{ terminal: id, performedBy: userId }`
- Phase C step 7: Append

The handler never mentions `performedBy`. It appears in the stored event but was invisible to the handler.

### Sampling target (command-level query + handler decision)

- Phase A step 2: `ModuleIsEnabledInProject` invariant validates module exists, returns filter results
- Phase A step 3: `.query()` fetches existing targets, increases, decreases
- Phase A step 4: Handler inspects query results, decides: emit `Set`, `Increased`, or `Decreased`
- Phase C: Layer resolution, append

The handler needed store data to decide which event to emit. This data came from Phase A.

### Zone name uniqueness (template-based invariant on command)

- Phase A step 2: `ZoneNameUniqueInCampaign` invariant (template: `unique("name", "campaign")`) runs pre-handler. Command wired it with `.require("zoneNameUnique", ZoneNameUniqueInCampaign, (input) => ({ name: input.name, campaignId: input.campaignId }))`
- If uniqueness violated → `InvariantViolation { code: "INV-QS-003", name: "Zone Name Unique", conflictingEventId: "..." }` (stop)
- If passes → handler runs and produces the `ZoneCreated` event
- Phase C: Layer resolution, append

The uniqueness check ran before the handler. The handler knows it passed.

---

## 5. Design Implications

### Layer resolvers must be trivial

Because resolvers run after the handler (Phase C), they can't influence which events the handler emits. They can only fill backlinks on events that already exist in the chain. This means resolvers must be **ambient reads** — they can't contain conditional logic or domain decisions.

If a "resolution" requires domain logic (find X where condition Y), it's an invariant that belongs in Phase A as a `.require()` on the command, not in Phase C as a layer resolver.

### The `DraftEventChain` type must reflect Phase C's backlink merge

The chain's `Required` type should exclude layer-resolved backlinks. When the handler builds the chain, it should only need to provide domain backlinks. Layer backlinks should not appear as `Required` slots — they're filled in Phase C step 6.

This is an open type-engineering question: how does `DraftEventChain` know which backlinks are layer-resolved? It needs access to the sealed registry's layer information. See [design-index.md](./2026-06-29-design-index.md) open questions.
