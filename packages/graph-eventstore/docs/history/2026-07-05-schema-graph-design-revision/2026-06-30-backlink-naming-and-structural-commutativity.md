> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-backlink-naming-and-structural-commutativity.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Backlink Naming and Structural Commutativity (WIP)

**Status:** done — verb-noun backlinks + commutes field landed

> Backlinks point to events, not entities. The naming should reflect this. Some commutativity constraints are structural (part of the event's meaning), not transient governance.

---

## 1. Backlinks as Scopes, Not Entities

### The dual semantics problem

Backlink keys currently use noun forms that encourage entity thinking:

```typescript
backlinks: {
  terminal: "TerminalAdded",       // reads as "the terminal" — an entity
  module: "FrequencySurveysEnabledInProject",  // reads as "the module" — an entity
  assignment: "OnboardSurveyAssignmentCreated", // reads as "the assignment" — an entity
}
```

But in event sourcing, nothing "exists" — things *happened*. The backlink points to a fact in time: "the moment a terminal was added," "the moment the frequency survey module was enabled." The noun form hides this temporal nature and encourages developers to think in terms of persistent entities rather than event history.

### The verb-noun convention

Rename backlink keys to verb-nouns derived from the event tag:

| Event tag | Current backlink key | Verb-noun key |
|---|---|---|
| `TerminalAdded` | `terminal` | `terminalAddition` |
| `FrequencySurveysEnabledInProject` | `module` | `frequencySurveyEnablement` |
| `OnboardSurveyAssignmentCreated` | `assignment` | `assignmentCreation` |
| `NetworkModelCreated` | `networkModel` | `networkModelCreation` |
| `OnboardSurveyAccepted` | `surveyStarted` | `surveyAcceptance` |
| `TrafficCountStintBegun` | `stint` | `stintBeginning` |
| `VehicleEnteredQueue` | `vehicleEntered` | `vehicleQueueEntry` |
| `ProjectCreated` | `project` | `projectCreation` |
| `OrganizationCreated` | `org` | `organizationCreation` |

### Why verb-nouns over other alternatives

**Rejected: prepositional forms** (`withinModule`, `afterValidation`) — these introduce a judgment call about the backlink's role (scope vs. precedence vs. identity). `withinModule` implies scope; `afterValidation` implies sequence. But the backlink is just a pointer to an event. The developer shouldn't have to decide which preposition to use.

**Rejected: keeping nouns** (`terminal`, `module`) — even if understood as shorthand, noun forms create a gravitational pull toward entity thinking. Every new developer reads `terminal: "TerminalAdded"` and thinks "the terminal entity" rather than "the terminal addition event."

**Verb-nouns** (`terminalAddition`, `frequencySurveyEnablement`) are:
- **Derivable**: the naming convention is mechanical — take the event tag, convert to a verb-noun form
- **Consistent**: no judgment calls about scope vs. identity vs. precedence
- **Honest**: every backlink reads as "this event follows from *that event happening*"
- **Natural**: `terminalAddition` and `surveyAcceptance` read fluently in English

### The redundancy objection

`terminalAddition: "TerminalAdded"` says "addition" in both the key and the tag. This is intentional redundancy — the key names the *role* this event plays in the current event's context (its addition is the reason I exist), while the tag names *which* event type it is. They're the same word because the role *is* the event.

When backlinks have varied key names pointing to the same tag (e.g., `terminalAdditionA` and `terminalAdditionB` both pointing to `TerminalAdded`), the verb-noun still works — it names two distinct instances of the same event type in their respective roles.

---

## 2. Structural vs. Transient Commutativity

### Two kinds of commutativity

When multiple backlink paths should converge to the same ancestor, there are two distinct reasons:

**Structural commutativity** — inherent to the event's meaning. The event *cannot make sense* if the paths don't commute.

Example: `TerminalsMerged` (hypothetical) has two backlinks to `TerminalAdded`. Both terminals must trace to the same `NetworkModelCreated`. Merging terminals across different network models is semantically nonsensical — it's not a rule that could change, it's what the event *means*.

This is analogous to a foreign key constraint in SQL — it's not governance, it's structural integrity. An event whose backlink paths don't commute to the expected ancestor is *structurally broken*, like having a backlink to a nonexistent event.

**Transient commutativity** — a command-level rule that could evolve.

Example: "When assigning an FR to a traffic count, the FR's project role and the assignment's project must be the same project." This rule might change — perhaps in the future, FRs can be assigned across projects. It's governance, not structure.

### Where each belongs

| Kind | What it protects | Can it change? | Where it lives |
|---|---|---|---|
| Structural | Event meaning / identity | No — changing it would change what the event means | Event definition (`.add()`) |
| Transient | Business rule / governance | Yes — domain evolves | Command precondition (`.require()`) |

### Structural commutativity on `.add()`

Structural commutativity is part of the event definition because it constrains the event's structural integrity, the same way backlinks do:

```typescript
.add("TerminalsMerged", {
  payload: S.Struct({ ... }),
  backlinks: {
    terminalAdditionA: "TerminalAdded",
    terminalAdditionB: "TerminalAdded",
  },
  commutes: [
    {
      pathA: ["terminalAdditionA", "networkModelCreation"],
      pathB: ["terminalAdditionB", "networkModelCreation"],
    }
  ]
})
```

The `commutes` field declares: "the path from `terminalAdditionA` through its `networkModelCreation` backlink must resolve to the same event as the path from `terminalAdditionB` through its `networkModelCreation` backlink."

The event store enforces this at append time — the same way it verifies that backlink targets exist and have the correct tag. It's structural verification, not governance.

### Transient commutativity on `.require()`

Transient commutativity is a precondition on the command:

```typescript
.require("sameProject", (input) => ({
  rule: "commute",
  pathA: [input.frAssignmentId, "projectRole", "projectMembership", "projectCreation"],
  pathB: [input.assignmentId, "coverageSchedule", "segment", "trafficCountEnablement", "projectCreation"],
}))
```

This is governance — the rule could change without changing what the events mean.

### Commutativity is payload-independent

A distinguishing property of commutativity checks: they involve **only existing events in the store**. The new event's payload is irrelevant — the check walks the graph from the backlink target IDs and verifies that two paths converge.

This is shared with several other check types:

| Check type | Involves new event's payload? | Only existing store state? |
|---|---|---|
| Commutativity | No | Yes — walks two paths, checks convergence |
| requireActive | No | Yes — checks for terminator existence |
| Balance | No | Yes — counts two event types |
| Singleton | No | Yes — checks for prior existence |
| requireExists | No | Yes — checks for prerequisite existence |
| **Uniqueness** | **Yes** — compares payload field | No |
| **TimeWindowOverlap** | **Yes** — compares temporal ranges | No |
| **SlotsBelongToSchedule** | **Yes** — verifies input IDs | No |

23 of the 32 current invariants are **store-only checks** — they don't need the new event's payload at all. They only need the backlink target IDs (which come from command input but are pointers into the store, not domain data).

However, payload-independence alone doesn't make a check structural. `requireActive` and `balance` are also payload-independent, but they're governance — the domain might evolve to allow re-archiving or multiple simultaneous modules.

What makes commutativity **structural** is the combination of two properties:
1. **Payload-independent** — the check is purely about graph topology
2. **Meaning-dependent** — removing the constraint makes the event semantically nonsensical, not just rule-violating

Balance checks share property (1) but not property (2) — allowing a cancelled entity to be modified is a governance change, not a semantic breakdown. Commutativity is the only check type that is both payload-independent AND intrinsic to the event's meaning.

### How to tell the difference

The test: **if the commutativity constraint were removed, would the event still make sense?**

- `TerminalsMerged` with terminals from different network models — **no**, the event is nonsensical. → Structural.
- An FR assigned to an assignment in a different project — **debatable**, maybe cross-project assignments are allowed in the future. → Transient.

If removing the constraint produces an event that is *broken* (not just rule-violating), it's structural.

---

## 3. Implications

### For the schema graph

Structural commutativity constraints are part of the schema graph — they're verified at append time alongside backlink existence. The schema graph visualizer can render them as "these paths must converge."

### For projectors

Projectors can rely on structural commutativity. If `TerminalsMerged` guarantees both terminals are in the same network model, the projector doesn't need to check — it's structurally guaranteed, like backlink existence.

This is different from invariants/preconditions (governance), which projectors cannot rely on — those can be added or removed.

### For the naming convention

With verb-noun backlink names, the `commutes` declaration reads naturally:

```typescript
commutes: [
  ["terminalAdditionA", "networkModelCreation"],
  ["terminalAdditionB", "networkModelCreation"],
]
```

"The network model creation reached via terminal addition A must equal the network model creation reached via terminal addition B."

---

## 4. Relationship to Authorization "V" Path

The `02-authorization.md` document describes a "V" path pattern for authorization: "A User and a Document may not link to each other directly; instead, they both link 'up' to a **common ancestor** (e.g., a `ProjectCreated` event)."

This is the same graph traversal as structural commutativity — two paths converging at a shared ancestor. But the purpose is fundamentally different:

| | Authorization "V" path | Structural commutativity |
|---|---|---|
| What it checks | Same topology — two paths to a common ancestor | Same topology |
| Why it exists | Permission — is the actor allowed? | Meaning — does the event make sense? |
| Can it change? | Yes — permissions evolve | No — event semantics are fixed |
| Where it lives | Write path governance (command-level / auth middleware) | Event definition (`.add()`) |
| What happens if removed? | Unauthorized access (rule violation) | Nonsensical event (structural breakdown) |

Authorization is a **transient concern enforced on the write path** — like all other governance rules, it could be added, modified, or removed without changing what events mean. An admin override or system process could bypass it.

Structural commutativity is **intrinsic to the event** — removing it doesn't just violate a rule, it produces an event that has no coherent interpretation. No override can make `TerminalsMerged` with terminals from different network models meaningful.

The graph traversal mechanism is identical. The semantic weight is completely different.

---

## 5. Conditional Commutativity on Union Backlinks

### The pattern

When a transient commutativity rule might be relaxed in the future, the relaxation is expressed as an **alternative proof event** in a union backlink. The commutativity constraint becomes variant-dependent: different branches of the union require convergence through different paths (or none at all).

### Example: cross-organization network model access

Today, `ProjectCreated` has `{ network: "NetworkModelCreated", organization: "OrganizationCreated" }` with an implicit assumption that `network` traces to the same `organization`. This is transient governance — a project studying a shared network model across organizations is conceivable.

If cross-org access is introduced, the `network` backlink becomes a union that carries the **proof of access**:

```typescript
.add("NetworkModelAccessPermitted", {
  payload: S.Struct({ ... }),
  backlinks: {
    networkModel: "NetworkModelCreated",
    grantedToOrg: "OrganizationCreated",  // the org receiving access
    grantedByOrg: "OrganizationCreated",  // the org that owns the network
  },
  commutes: [
    {
      pathA: ["networkModel", "organizationCreation"],
      pathB: ["grantedByOrg"],  // network belongs to the granting org
    }
  ]
})

.add("NetworkModelMadePublic", {
  payload: S.Struct({ ... }),
  backlinks: {
    networkModel: "NetworkModelCreated",
  }
})

.add("ProjectCreated", {
  payload: S.Struct({ name: S.NonEmptyString }),
  backlinks: {
    networkAccess: [
      "NetworkModelCreated",           // same-org: the network itself is the proof
      "NetworkModelAccessPermitted",   // cross-org specific: explicit grant to this org
      "NetworkModelMadePublic",        // cross-org public: open access
    ],
    organization: "OrganizationCreated",
  },
  commutes: [
    // When networkAccess resolves to NetworkModelCreated:
    // the network's org must equal the project's org
    {
      pathA: [{ key: "networkAccess", narrow: "NetworkModelCreated" }, "organizationCreation"],
      pathB: ["organization"],
    },
    // When networkAccess resolves to NetworkModelAccessPermitted:
    // the access grant's target org must equal the project's org
    {
      pathA: [{ key: "networkAccess", narrow: "NetworkModelAccessPermitted" }, "grantedToOrg"],
      pathB: ["organization"],
    },
    // When networkAccess resolves to NetworkModelMadePublic:
    // no rule declared — no commutativity needed (open access)
  ]
})
```

### Path step types

Each step in a commutativity path is either a plain backlink key or a narrowing step for union backlinks:

```typescript
type PathStep =
  | string                              // plain backlink key (single type target)
  | { key: string, narrow: string }     // union backlink key + which variant to follow

// A commutativity rule is a pair of paths that must resolve to the same event
interface CommutativityRule {
  pathA: ReadonlyArray<PathStep>
  pathB: ReadonlyArray<PathStep>
}
```

A `{ key, narrow }` step means: "follow this union backlink, but only apply this rule when the resolved event has this tag." If the resolved event has a different tag, this rule is skipped — other rules may apply for that variant, or no rule applies (no commutativity required for that variant).

This generalizes naturally to events with multiple union backlinks:

```typescript
commutes: [
  {
    pathA: [{ key: "backlinkX", narrow: "VariantA" }, "someKey"],
    pathB: [{ key: "backlinkY", narrow: "VariantC" }, "otherKey"],
  },
]
```

Each rule is independent. No combinatorial explosion. Rules with `narrow` steps that don't match the resolved variant are simply not evaluated.

### `convergesTo` shorthand for large unions

When both paths are large unions (e.g., `EvidenceFromSurveyDataAttached` with a 29-element `edit` union and a 3-element `survey` union), enumerating all variant combinations is impractical. A `convergesTo` shorthand expresses: "both paths must reach the same ancestor of type X, regardless of which variant is resolved."

```typescript
type CommutativityRule =
  | { pathA: ReadonlyArray<PathStep>, pathB: ReadonlyArray<PathStep> }  // explicit paths
  | { convergesTo: string, via: [string, string] }                      // shorthand

// Explicit — works for small unions
commutes: [
  { pathA: ["originTerminal", "networkModel"], pathB: ["vehicleType", "networkModel"] },
]

// Shorthand — for large unions where all variants trace to the same ancestor type
commutes: [
  { convergesTo: "NetworkModelCreated", via: ["edit", "survey"] },
]
```

The `convergesTo` form says: "starting from the `edit` backlink and the `survey` backlink, walk any path (through any union variant) until you reach a `NetworkModelCreated` event. Both must reach the **same** `NetworkModelCreated` event."

The event store resolves this by walking the graph from each starting point, collecting all reachable ancestors of the specified type, and checking that the intersection is non-empty (they share at least one common ancestor of that type).

This is more expensive than explicit paths (it requires ancestor search rather than deterministic path walking) but is the only practical option when union cardinality makes explicit enumeration infeasible.
```

### What this reveals

Each union variant carries its own commutativity rule:

| Variant | `organization` must commute via | Meaning |
|---|---|---|
| `NetworkModelCreated` | `networkAccess` → `organizationCreation` | Same org owns both — direct ownership proof |
| `NetworkModelAccessPermitted` | `networkAccess` → `grantedToOrg` | Access was explicitly granted to this org |
| `NetworkModelMadePublic` | (no commutativity) | Public network — any org can study it |

The commutativity is never simply "present or absent" — it **shifts to a different path** depending on the variant. Only the public case has no convergence requirement at all.

### The general pattern

Whenever a structural commutativity rule might need to be relaxed, the relaxation takes the form of an **alternative proof** that establishes a different path to validity. The backlink union expresses: "this event is valid because of ONE of these proofs, and each proof has its own convergence requirement."

This is the formal mechanism by which transient governance evolves into structural richness. Instead of removing a commutativity constraint, you add a new variant that provides an alternative proof with its own (possibly different, possibly absent) convergence path.

---

## 6. Open Questions

### Q1. How common is structural commutativity?

Is `TerminalsMerged` a rare case, or are there many events in the current registry that have implicit structural commutativity? A scan of the existing events would determine whether `commutes` on `.add()` is worth implementing or is a theoretical nicety.

### Q2. Verb-noun migration scope

Renaming all backlink keys across ~235 events is a large refactor. Since there's no production data, this is a code-only change, but it touches every event definition, every command handler, every projector, and the mobile app. Should it be done as part of the `_v1` suffix removal (which already touches every event) or as a separate effort?

### Q3. Verb-noun derivation rules

Some event tags don't convert to verb-nouns cleanly:
- `UserAccountCreated` → `userAccountCreation` (clean)
- `VehicleDepartedFromQueueWithObserverOnboard` → `vehicleDepartureFromQueueWithObserverOnboard` (unwieldy)
- `TrafficCountsEnabledInProject` → `trafficCountEnablement` (drops "InProject" — acceptable?)

Should there be a mechanical derivation rule, or is each backlink key hand-chosen? Hand-chosen is more natural but less consistent. Mechanical is consistent but can produce awkward names.
