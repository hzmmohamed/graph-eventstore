> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-03-preconditions-vs-invariants-duality.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Preconditions vs. Invariants — The Imperative/Declarative Duality

**Status:** done — Precondition terminology adopted in code

> A theoretical exploration of how domain rules can be expressed as imperative preconditions (paired with commands) or declarative invariants (standalone constraints). Different domains favor one mode over the other. Both are facets of the same underlying concept.

---

## 1. The Duality

Domain rules constrain what mutations are valid. The same rule can be expressed in two modes:

| Mode | Expression | Pairs with | Reads as |
|---|---|---|---|
| **Imperative** (precondition) | "A user cannot enroll in a course if they are already in 10" | A specific command | A gate before an action |
| **Declarative** (invariant) | "A user shall be enrolled in at most 10 courses" | The domain itself | A property that must always hold |

These are not different rules — they are the same constraint viewed from different angles. The precondition says *when* the constraint is checked (before the action). The invariant says *what* must be true (always). The enforcement mechanism differs, but the domain intent is identical.

### The linguistic test

Which phrasing feels more natural reveals which mode the domain favors:

| Domain | Rule | More natural phrasing | Mode |
|---|---|---|---|
| Geometry | Triangle has 3 sides | "A triangle has exactly three sides" | Declarative |
| Course enrollment | Max 10 courses | "A student may be enrolled in at most 10 courses" | Declarative |
| Survey lifecycle | Can't observe discarded trip | "A user cannot observe a trip that has been discarded" | Imperative |
| Data collection | Survey must be accepted before map matching | "Map matching requires an accepted survey" | Imperative |
| Network model | Terminals in same network | "All terminals in a trip belong to the same network model" | Declarative |
| Assignment | FR must belong to project | "An FR can only be assigned to a project they belong to" | Imperative |

Neither mode is wrong — both express valid constraints. But some domains *lean* toward one mode. Structural relationships (geometry, topology, cardinality) tend to be naturally declarative. Workflow rules (lifecycle gates, authorization, sequencing) tend to be naturally imperative.

---

## 2. How Each Mode Maps to Architecture

### Imperative: preconditions on commands

The current RouteLab approach. Each command declares its own preconditions via `.require()`:

```typescript
cmdRegistry.registerCommand(
  cmdRegistry.defineCommand("EnrollInCourse", { ... })
    .require("maxCourses", (input) => ({
      rule: "count",
      expected: { lt: 10 },
      filter: makeLineageEventFilter(registry, "CourseEnrolled", {
        tracesTo: { Student: [input.studentId] }
      })
    }))
    .handler(...)
)
```

**Properties:**
- The rule is *visible at the command definition site* — you see what's guarded and why
- The rule is *paired with the action* — the command is the unit of readability
- Adding/removing a rule is a source-code change to a specific command
- The command author decides which preconditions apply
- Multiple commands can share precondition definitions (factory functions)

### Declarative: invariants on the domain

The explored-and-rejected alternative. Invariants are defined independently of commands, on the registry or a global constraint store:

```typescript
registry.invariant("maxCourses", {
  description: "A student may be enrolled in at most 10 courses",
  queries: {
    enrollments: makeLineageEventFilter(registry, "CourseEnrolled", {
      tracesTo: { Student: [{ param: "studentId" }] }
    }),
    withdrawals: makeLineageEventFilter(registry, "CourseWithdrawn", {
      tracesTo: { Student: [{ param: "studentId" }] }
    }),
  },
  check: (ctx) => ctx.enrollments.count - ctx.withdrawals.count < 10,
  triggeredBy: ["CourseEnrolled"],  // which events trigger re-evaluation
})
```

**Properties:**
- The rule is *visible at the domain level* — you see all constraints in one place
- The rule is *decoupled from commands* — it doesn't know which command triggers it
- The enforcement mechanism must figure out *when* to run the check (via `triggeredBy` or by running all invariants after every append)
- Commands become simpler — no `.require()` calls
- But commands become *less readable* — you can't see what guards an action by reading the command

---

## 3. Why We Chose Preconditions (Imperative)

The investigation in [invariant-taxonomy-design.md](./2026-06-29-invariant-taxonomy-design.md) §4 documented 7 reasons against putting invariants on the schema graph. The declarative-on-command-registry variant shares several of these problems, plus introduces new ones:

### 3.1 Command readability suffers

When preconditions are on the command, the command is self-documenting:

```typescript
// You can read this and know exactly what must be true
.require("campaignActive", CampaignIsActive, ...)
.require("nameUnique", CampaignNameUnique, ...)
.handler(...)
```

When invariants are global, the command is opaque:

```typescript
// What guards this command? You have to search the invariant registry.
.handler(...)
```

For a system with ~100 commands and ~26 preconditions, the imperative style keeps each command's contract visible at its definition site.

### 3.2 `triggeredBy` is fragile

A declarative invariant needs to know which events trigger its re-evaluation. This creates a coupling between the invariant and the event schema that's hard to maintain:

- If a new event type is added that affects enrollment count, someone must remember to add it to `triggeredBy`
- If `triggeredBy` is omitted (run all invariants after every append), the performance cost is prohibitive
- If `triggeredBy` is inferred from the queries, it's implicit — a change to a query silently changes which commands are guarded

### 3.3 Transaction semantics are expensive

The declarative model requires: begin transaction → append events → run all triggered invariants → commit or abort. This means:

- Every append becomes transactional (currently, preconditions run *before* the append — no transaction needed for rollback)
- The invariant check sees the *post-append* state, requiring the events to be written (even speculatively) before validation
- Abort semantics add complexity to the event store, which is designed as an append-only log

### 3.4 Invariant retirement is awkward

Preconditions can be removed by deleting a `.require()` call — a simple source-code change. Declarative invariants need a retirement mechanism (`.retireInvariant()`) because they're defined independently. This adds API surface for a rare operation.

### 3.5 The mapping problem persists

Even with declarative invariants, someone must map the invariant's parameters to concrete event IDs. The `maxCourses` invariant needs a `studentId` — where does it come from? Either:

- The invariant declares parameters and the triggering event provides them (back to coupling with commands)
- The invariant infers parameters from the appended event's backlinks (implicit, fragile)

This mapping is what `.require(name, precondition, mapFn)` makes explicit.

---

## 4. Where Declarative Invariants DO Work

The declarative mode is the right choice when:

1. **The constraint is structural** — it's part of what the data *means*, not a governance rule. Structural commutativity (`commutes` on `.add()`) is exactly this: "these paths must converge" is a property of the event's meaning, not a command-level gate.

2. **The constraint applies to ALL mutations** — if every possible way to change the data must satisfy the constraint, binding it to individual commands is redundant. Database-level constraints (foreign keys, CHECK constraints) are declarative for this reason.

3. **The constraint is domain-agnostic** — referential integrity (backlink targets exist), type correctness (payload matches schema), and structural commutativity apply regardless of which command emits the event. The event store enforces these declaratively.

RouteLab already uses declarative constraints where appropriate:

| Constraint | Where defined | Mode |
|---|---|---|
| Backlink targets must exist | Event store (append-time) | Declarative |
| Payload must match schema | Event store (append-time) | Declarative |
| Structural commutativity | EventRegistry `.add({ commutes })` | Declarative |
| Business rules (active entity, uniqueness, lifecycle) | Command `.require()` | Imperative |

The boundary is clear: **structural properties are declarative (store-enforced), governance rules are imperative (command-enforced)**.

---

## 5. The Fully General Declarative View

### Invariants as universal quantifiers

The observation that declarative invariants "require parameters like `studentId`" is an artifact of optimization, not a theoretical limitation. In the fully general form, a declarative invariant is a **universally quantified statement over the entire store**:

```
∀ student ∈ Students:
  |{ e ∈ Events | e.tag = "CourseEnrolled" ∧ e.tracesTo(student) }|
  - |{ e ∈ Events | e.tag = "CourseWithdrawn" ∧ e.tracesTo(student) }|
  ≤ 10
```

This doesn't mention any specific student. It quantifies over *all* students in the store. There's no `studentId` parameter — the invariant is a property of the **entire graph**, not of a specific subgraph.

Similarly, "campaign names must be unique within a project" becomes:

```
∀ project ∈ Projects:
  ∀ c1, c2 ∈ { e ∈ Events | e.tag = "CampaignCreated" ∧ e.tracesTo(project) ∧ ¬∃ archived(e) }:
    c1.payload.name = c2.payload.name → c1 = c2
```

And "a trip's terminals must be in the same network model" (structural commutativity) becomes:

```
∀ trip ∈ { e ∈ Events | e.tag = "TripAdded" }:
  trip.backlinks.originTerminalAddition.backlinks.networkModelCreation
  = trip.backlinks.destinationTerminalAddition.backlinks.networkModelCreation
```

In this view, **every constraint — structural or governance — is a first-order logic sentence over the event graph.** The distinction between "structural" and "governance" is about human intent (can this rule change?), not about the mathematical form.

### The schema graph as a theory

This connects to the formal foundations document ([2026-07-02-formal-foundations-graph-sketch.md](./2026-07-02-formal-foundations-graph-sketch.md)). In sketch theory, a **model** of a sketch is a structure that satisfies all the sketch's constraints. The event store is a model. If we add universally quantified sentences as constraints, we're moving from a sketch (graph + commutative diagrams + limits + colimits) to a **theory** in the model-theoretic sense:

- The **schema graph** (event types, backlink types) defines the *signature* — the vocabulary of the theory
- The **commutativity rules** are the *axioms* — equations that must hold
- The **invariants** (fully general) are additional *axioms* — first-order sentences that must hold
- The **event store** is a *model* — a structure that satisfies all axioms

A model (event store) is **valid** if and only if every axiom (commutativity rule, invariant) evaluates to true when interpreted over the store's events. Appending an event is valid only if the resulting store is still a valid model.

This is precisely the framework of **finite model theory** — the study of first-order logic over finite structures. The event store is a finite relational structure. The invariants are first-order sentences. Model checking (verifying all invariants) is decidable over finite structures.

### Why this is theoretically clean but practically expensive

In the fully general form, after every append, we would verify:

```
for each invariant I:
  for each binding of I's universally quantified variables to events in the store:
    check that I holds
```

For an invariant quantified over all students (N students), this is O(N) per append. For uniqueness constraints quantified over all pairs, it's O(N²). The total cost scales with the *size of the store*, not the size of the append.

The imperative (precondition) approach optimizes this by:

1. **Narrowing the quantifier**: instead of checking all students, check only the student affected by this command. The command's input provides the binding.
2. **Scoping the query**: `tracesTo: { Student: [studentId] }` limits the event scan to the relevant subgraph.
3. **Running only relevant checks**: the command declares which preconditions apply, avoiding evaluation of unrelated invariants.

These are **sound optimizations** — they produce the same result as the general check, because:
- An append can only violate an invariant for the entities it touches (events trace to specific ancestors via backlinks)
- If the invariant held before the append and the append only affects entity X, then only entity X's invariant needs rechecking

This is the same principle behind **incremental view maintenance** in databases: instead of recomputing a materialized view from scratch, only update the rows affected by the transaction.

### Optimization strategies for the general case

If someone wanted to implement the fully general declarative approach, several optimization strategies exist:

**Incremental checking**: Maintain a "validity index" — for each invariant, track which entities currently satisfy it. On append, identify affected entities (via backlink analysis) and re-check only those. This is equivalent to what preconditions do, but derived automatically from the invariant's quantifier structure rather than manually specified in `.require()`.

**Stratified evaluation**: Order invariants by dependency. Structural constraints (commutativity, referential integrity) can be checked first — they depend only on the event being appended. Business rules (cardinality, uniqueness) can be checked second — they depend on the subgraph reachable from the event. This mirrors the current pipeline: store-level checks first, command-level checks second.

**Monotonic invariants**: Some invariants are monotonic — once true, they remain true as more events are appended. Referential integrity is monotonic (events are never deleted). Commutativity is monotonic. Uniqueness is *not* monotonic (a new event can create a collision). Monotonic invariants need only be checked once at append time, never re-checked.

**Counter-based tracking**: For balance/cardinality invariants, maintain running counters per entity. "Max 10 courses" becomes a counter incremented on enroll, decremented on withdraw, checked against the threshold. This is what projections already do — the invariant becomes a constraint on a projected value.

### The insight: preconditions ARE narrowed invariants

The theoretical exercise reveals that our preconditions are not a *different thing* from declarative invariants — they are **the same invariants, pre-narrowed to the relevant entity by the command's input**. The `.require()` call is a manual optimization of the general case:

| General invariant | What `.require()` does | Optimization |
|---|---|---|
| ∀ student: enrollments(student) ≤ 10 | Check only `input.studentId` | Quantifier elimination via command input |
| ∀ project: ∀ c1,c2: unique(c1.name, c2.name) | Check only `input.projectId` × `input.name` | Double quantifier → single lookup |
| ∀ campaign: ¬archived(campaign) → allow update | Check only `input.campaignId` | Quantifier elimination |

The command input provides the *witness* — the specific binding of the quantified variable that makes the check local.

This means the architecture could, in principle, go in either direction:
- **Current**: developer writes the narrowed check manually (`.require()`)
- **General**: developer writes the universal invariant, system derives the narrowed check automatically

We chose the former because it's explicit, readable, and the derivation step (inferring which entities are affected by an append) would require significant machinery for limited benefit. But both are mathematically equivalent.

---

## 6. The Spectrum

The duality isn't binary. Real systems exist on a spectrum:

```
Declarative                                                     Imperative
(always true)                                                   (checked before action)
    │                                                               │
    ├── Schema validation (payload types)                           │
    ├── Referential integrity (backlink existence)                  │
    ├── Structural commutativity (path convergence)                 │
    │                                                               │
    │   ── boundary ──                                              │
    │                                                               │
    │                               ├── Lifecycle guards (entity active)
    │                               ├── Cardinality constraints (max 10)
    │                               ├── Uniqueness constraints (name unique)
    │                               ├── Prerequisite checks (survey accepted)
    │                               ├── Authorization (actor has role)
    │                               ├── Temporal constraints (no overlap)
    └───────────────────────────────┴───────────────────────────────┘
```

Below the boundary, constraints are governance — they could change as the domain evolves. A lifecycle guard might be relaxed ("allow re-archiving"). A cardinality limit might increase. An authorization rule might be loosened. These are naturally expressed as preconditions on specific commands.

Above the boundary, constraints are structural — changing them changes what the data means. Schema validation, referential integrity, and commutativity are naturally expressed as invariants on the data model itself.

---

## 7. Related Theory

### 7.1 Design by Contract (Meyer, 1986)

Bertrand Meyer's Design by Contract formalized the distinction between preconditions, postconditions, and invariants in object-oriented programming:

- **Precondition**: what must be true *before* a method executes (caller's responsibility)
- **Postcondition**: what must be true *after* a method executes (callee's guarantee)
- **Class invariant**: what must be true between *all* method calls (structural property)

Our duality maps directly: command preconditions (`.require()`) are Meyer's preconditions. Structural commutativity and schema validation are class invariants. Postconditions are implicit — the event store guarantees that appended events satisfy the schema.

**Reference:** Meyer, B. (1992). *Applying "Design by Contract."* IEEE Computer 25(10), 40-51.

### 7.2 Hoare Logic (Hoare, 1969)

Hoare triples `{P} C {Q}` formalize program correctness:
- `P` = precondition
- `C` = command (program)
- `Q` = postcondition

Our `.require()` is `P`, the handler is `C`, and the resulting events in the store are `Q`. Hoare's insight: you can verify correctness either by checking `P` before execution (imperative/dynamic) or by proving `{P} C {Q}` statically (declarative/static). Our system does the former.

**Reference:** Hoare, C.A.R. (1969). "An Axiomatic Basis for Computer Programming." *Communications of the ACM* 12(10), 576-580.

### 7.3 Constraint Programming vs. Imperative Programming

The declarative/imperative duality in domain modeling mirrors the broader distinction in programming paradigms:

- **Constraint programming** (Prolog, SQL CHECK constraints, Alloy): declare what must be true, let the system figure out when and how to enforce it
- **Imperative programming** (guards, assertions, precondition checks): specify when and where to check

Event sourcing with CQRS naturally favors the imperative mode for business rules: commands are the write path, and the write path is where rules are checked. The read path (projections) is eventually consistent and doesn't enforce rules.

**Reference:** Apt, K.R. (2003). *Principles of Constraint Programming.* Cambridge University Press.

### 7.4 Invariants in Abstract Data Types (Liskov & Guttag, 1986)

Liskov's work on abstract data types distinguishes between:

- **Representation invariant (rep invariant)**: a property of the internal representation that must always hold. This is structural — violating it means the data structure is broken.
- **Abstraction function**: maps the representation to the abstract value. This is how clients see the data.

Our structural constraints (backlink integrity, commutativity) are rep invariants — they maintain the event graph's structural coherence. Our business rules (lifecycle guards, uniqueness) are closer to abstraction-level constraints — they maintain the domain model's semantic coherence as viewed by users.

**Reference:** Liskov, B. & Guttag, J. (1986). *Abstraction and Specification in Program Development.* MIT Press.

### 7.5 The Expression Problem (Wadler, 1998)

The expression problem asks: can you add new data types AND new operations without modifying existing code? Our duality is a variant:

- **Declarative invariants** make it easy to add new constraints (add an invariant definition) but hard to add new commands (must check which invariants apply)
- **Imperative preconditions** make it easy to add new commands (each declares its own preconditions) but require touching multiple commands to add a new constraint

RouteLab adds commands more frequently than it adds new cross-cutting constraints, so the imperative mode (preconditions on commands) optimizes for the common case.

**Reference:** Wadler, P. (1998). "The Expression Problem." Posted to the Java Generics mailing list.

### 7.6 Trigger-based Integrity in Databases

Database triggers embody the declarative invariant approach: define a constraint, and the database enforces it whenever relevant data changes. The problems we identified (trigger ordering, performance, opacity of what guards what) are well-documented in database literature:

- Triggers create implicit coupling between data modifications and constraint checks
- Trigger ordering is non-deterministic in some databases
- Debugging trigger cascades is notoriously difficult
- Modern database design prefers application-level validation over triggers for business rules

Our `triggeredBy` problem is exactly the trigger-ordering problem: which invariants fire when which events are appended?

**Reference:** Ceri, S. & Widom, J. (1990). "Deriving Production Rules for Constraint Maintenance." *VLDB*, 566-577.

---

## 8. Resolution

RouteLab uses both modes, each where it's natural:

| Mode | What it enforces | Where it lives | When it runs |
|---|---|---|---|
| Declarative | Schema, referential integrity, commutativity | Event store + EventRegistry | Append time (store-level) |
| Imperative | Business rules, lifecycle, authorization | Command `.require()` + `.authorize()` | Pre-handler (command-level) |

The boundary is the **mutability test**: if the rule could change as the domain evolves (governance), it's a precondition on a command. If removing the rule makes the data structurally incoherent (meaning), it's a declarative constraint on the data model.

This document records the theoretical exploration and the decision to keep the current architecture. The rename from "invariant" to "precondition" (completed in Batch 4) reflects this understanding: what we have on commands are preconditions, not invariants in the formal sense.
