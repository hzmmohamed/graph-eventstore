> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-structural-backlink-versioning.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Structural Backlink Versioning

**Status:** superseded by [2026-07-12-backlink-evolution-api-design.md](../2026-07-12-backlink-evolution-api-design.md) — doc self-marks superseded

> How to evolve constitutive backlinks without cascading `_v2` bumps. Companion to [layered-registry-design-investigation.md](./2026-06-29-layered-registry-design-investigation.md).

> **⚠️ SUPERSEDED (July 2026):** The `.reviseStructure()` proposal in this document has been replaced by granular backlink evolution operations: `.addBacklink()`, `.deprecateBacklink()`, and `.renameBacklink()`. The rationale: `reviseStructure` replaces the entire backlink set, conflating additions (not backwards-compatible, need migration) with removals (backwards-compatible, need type stripping). See [Backlink Evolution API Design](../2026-07-12-backlink-evolution-api-design.md) for the current design and [Optional Backlinks Plan](../2026-07-08-optional-backlinks.md) for the `addBacklink` implementation.

---

## 1. The Problem

The current `EventRegistry` versions events via the `_v1`/`_v2` tag suffix. A version bump changes both payload and backlinks simultaneously:

```typescript
.add("ProjectCreated_v1", {
  payload: S.Struct({ name: S.NonEmptyString }),
  backlinks: { org: "OrgCreated_v1" }
})
.add("ProjectCreated_v2", {
  payload: S.Struct({ name: S.NonEmptyString, description: S.String }),
  backlinks: { org: "OrgCreated_v1", workspace: "WorkspaceCreated_v1" },
  upcast: (old) => ({ ...old, description: "" })
})
```

**Payload changes are self-contained.** The `upcast` function transforms `v1` payloads to `v2` shape. No other event is affected.

**Backlink changes cascade.** Every event that points *to* `ProjectCreated_v1` (e.g., `TaskCreated_v1` with `backlinks: { project: "ProjectCreated_v1" }`) now has a stale target. If the backlink types are strict (branded by tag), `TaskCreated_v1` needs to accept both `ProjectCreated_v1` and `ProjectCreated_v2`, or it needs its own `_v2` that targets `ProjectCreated_v2`. This cascades through the entire downstream cone of the graph.

In a registry with ~234 events, a single structural backlink change on a foundational event (like `OrgCreated` or `UserAccountCreated`) could force version bumps on dozens of downstream events — each with their own upcast functions, each touching commands, projectors, and the mobile sync protocol.

### The Two Independent Axes

Payload shape and backlink topology are independent axes of change:

| What changes | Current mechanism | Cascades? |
|---|---|---|
| Payload shape | `_v2` + `upcast` | No |
| Attributive backlinks (audit, compliance) | Layer `.replace()` | No |
| Constitutive backlinks (structural) | `_v2` + cascade | **Yes** |

The goal: decouple structural backlink evolution from payload versioning so that constitutive backlink changes don't cascade.

> **Note**: The [type-safe upcast chains spike](./2026-06-29-type-safe-upcast-chains-spike.md) takes this further — abolishing the `_v1`/`_v2` suffix entirely. Tags become plain names. Payload evolution uses `.revisePayload()` instead of tag suffixes. This document's `.reviseStructure()` proposal is compatible with either approach, but the upcast chains spike represents the more current and complete design.

---

## 2. The Proposal: `.reviseStructure()`

Keep inline backlinks in `.add()` as the initial structural definition. Introduce a `.reviseStructure()` operator that changes the backlinks for an existing event tag without bumping its version:

```typescript
const registry = new EventRegistry()
  .add("OrgCreated_v1", {
    payload: S.Struct({ name: S.NonEmptyString }),
    backlinks: {}
  })
  .add("ProjectCreated_v1", {
    payload: S.Struct({ name: S.NonEmptyString }),
    backlinks: { org: "OrgCreated_v1" }
  })
  .add("TaskCreated_v1", {
    payload: S.Struct({ title: S.NonEmptyString }),
    backlinks: { project: "ProjectCreated_v1" }
  })

  // Later — add a new constitutive backlink to ProjectCreated_v1
  // without forcing TaskCreated_v1 to change
  .reviseStructure("ProjectCreated_v1", {
    backlinks: { org: "OrgCreated_v1", workspace: "WorkspaceCreated_v1" },
    migrate: (oldEvent) =>
      Effect.gen(function* () {
        const workspace = yield* findWorkspaceForOrg(oldEvent.backlinks.org)
        return { workspace }
      })
  })
```

### What this achieves

- **`ProjectCreated_v1` keeps its tag.** Events pointing to it (`TaskCreated_v1`) are unaffected — they still target `"ProjectCreated_v1"`.
- **No cascading version bumps.** The downstream cone of the graph is untouched.
- **The `_v1`/`_v2` suffix becomes exclusively a payload versioning mechanism.** Structural evolution happens through `.reviseStructure()`.
- **A migration effect is required.** Old events in the store lack the new backlink. The `migrate` effect resolves it for projectors and read-side consumers.

### The three-level model

This creates a clean separation of versioning concerns:

```
Payload versioning     →  _v1/_v2 suffix + upcast function
Structural versioning  →  .reviseStructure() + migrate effect
Attributive versioning →  Layer .replace() + migrate effect
```

Each level is independent. A payload change doesn't force a structural change. A structural change doesn't force a payload change. An attributive change doesn't force either.

---

## 3. Downsides and Analysis

### 3.1 Two sources of truth for backlinks

With `.add()` defining initial backlinks and `.reviseStructure()` modifying them, a developer can't see the final backlink shape by looking at the `.add()` call alone. They must scan for subsequent `.reviseStructure()` calls on the same tag.

**Severity**: Medium. Manageable if revisions are rare (structural changes *should* be significant events, not frequent tweaks).

**Possible mitigations**:
- Convention: group `.reviseStructure()` calls near the original `.add()`
- A `registry.getEffectiveBacklinks(tag)` query method that returns the resolved shape
- Tooling: the schema graph visualizer shows the current topology regardless of how it was built

### 3.2 Ordering sensitivity

```typescript
registry
  .add("TaskCreated_v1", { backlinks: { project: "ProjectCreated_v1" } })
  .reviseStructure("ProjectCreated_v1", { ... })
  .add("MilestoneCreated_v1", { backlinks: { project: "ProjectCreated_v1" } })
```

Does `MilestoneCreated_v1` see the original or revised structure of `ProjectCreated_v1`? Since it backlinks *to* `ProjectCreated_v1` (not *from* it), the target tag identity is the same regardless. But the cognitive load of reading a chain with interleaved `.add()` and `.reviseStructure()` calls is real.

**Severity**: Low. The backlink target type is the tag string, not the backlink shape. Downstream events are unaffected by upstream structural changes.

### 3.3 Heterogeneous events in the store

After `.reviseStructure()`, old events in the store lack the new backlink. `ProjectCreated_v1` events from before the revision have `{ org }`, those after have `{ org, workspace }`.

The `migrate` effect bridges this for projectors reading historical events. But:
- The event store has events with heterogeneous backlink shapes for the same tag
- Projectors must handle both shapes — the type system can't fully enforce that a projector applies the migration
- This is the **same problem** `_v2` has today, just without cascading. The migration effect replaces the upcast function for backlinks.

**Severity**: Medium. Not worse than the status quo — strictly better because it doesn't cascade.

### 3.4 Schema graph represents current state only

After `.reviseStructure()`, the schema graph has edges that didn't exist in the original `.add()`. The graph represents the *current* rules, not the rules at any historical point. Old events in the store were appended under the old rules.

**Severity**: Low. This is already the case under design decision D6 (event store has no temporal awareness of layers). The schema graph is for validating *new* events, not *old* ones. Projectors use the migration effect for historical events.

### 3.5 Type-level complexity

If `.reviseStructure()` is called multiple times on the same tag, the type must track the latest backlink shape. This requires a `GetLatestBacklinksForTag` type utility that scans the registry's accumulated type for the most recent revision.

**Severity**: Medium. The `GetBaseName`/`GetLatestPayloadForBase` pattern already does this for payloads. The same approach applies — proven technique, but adds type machinery.

### Summary table

| Downside | Severity | Status quo comparison |
|---|---|---|
| Two sources of truth | Medium | `_v2` has one source but cascades |
| Ordering sensitivity | Low | Same tag identity — no real ambiguity |
| Heterogeneous store events | Medium | Same problem as `_v2`, minus cascading |
| Schema graph is current-only | Low | Already true under D6 |
| Type-level complexity | Medium | Same pattern as payload versioning |

None are dealbreakers. The primary trade-off is "two sources of truth for backlinks" in exchange for "no cascading version bumps."

---

## 4. Counter-Arguments and Refined Approach

### 4.1 On cognitive burden (re: downsides 3.1 and 3.2)

Any form of event versioning is a cognitive burden. This is inherent to the problem, not specific to `.reviseStructure()`. Some teams handle versioning through mutating migrations (rewriting the event store on disk, similar to database migrations). Others keep old event definitions in the codebase, respecting that the system evolves over time.

Keeping old definitions is generally the better practice — it makes the system's evolution explicit and auditable. The cognitive cost of reading `.add()` followed by `.reviseStructure()` is the honest representation of how the domain evolved. Hiding that evolution (by silently rewriting old events) trades readability for a false sense of simplicity.

### 4.2 On heterogeneous events in the store (re: downside 3.3)

The core question is: when old events have outdated payloads or missing backlinks, where and when do you resolve the discrepancy? There are two viable strategies.

#### Strategy A: Upcast on disk at startup

The event store, on startup, scans existing data and ensures all event payloads and backlinks match the latest schema. Old events are rewritten in place.

**Implications:**
- The event store always contains events in their latest shape — no runtime upcasting needed
- No versioning metadata needs to be stored — the store is always "current"
- **The file defining the schema graph must be append-only** — old `.add()` and `.reviseStructure()` calls are never deleted, because the startup migration needs the full chain of transformations to upcast events from any historical shape to the current one
- This is a controlled form of the "migration job" approach, but scoped to startup rather than a separate maintenance operation
- Trade-off: startup time grows with the number of un-migrated events; could be mitigated with a migration watermark

#### Strategy B: Upcast in memory at read time (immutable log)

The event store remains a truly immutable log. Events are stored exactly as they were appended. Upcasting happens at read time in memory.

**For payloads:** Old payload schemas are maintained in the codebase alongside current ones. When reading an event, the system attempts to parse it against payload schemas in version order (newest first, falling back to older versions). Once a schema matches, the upcast functions are run in sequence to bring the payload to the latest shape.

Example: reading a `ProjectCreated` event that could be v1, v2, or v3:
1. Try parsing with v3 schema → fails
2. Try parsing with v2 schema → succeeds
3. Run `upcastV2toV3(payload)` → current shape

**For backlinks:** Revised backlinks are declared as **optional** on the event's read type, so that old events (which lack the new backlinks) can still be parsed. The migration effect fills the missing backlinks at read time.

**Implications:**
- The event store is a pure immutable log — no startup migration, no rewriting
- Projectors and all read-side code are typed against the **latest** schema — they always see the current shape
- Old events are transparently upcasted at runtime — the reader doesn't know or care which version was stored
- Old payload schemas and upcast functions must be maintained in the codebase — they form a chain: `v1 → v2 → v3`
- The schema definition file is still append-only — old schemas are never deleted

### 4.3 Type-safe upcast chains — open investigation

Strategy B requires a type-safe mechanism for:

1. **Ordered schema attempts**: Given a tag like `ProjectCreated`, try schemas `[v3, v2, v1]` until one parses successfully
2. **Sequential upcast application**: Once parsed at version N, run `upcastNto(N+1)` → `upcast(N+1)to(N+2)` → ... → current version
3. **Backlink optionality for old events**: Revised backlinks are optional in the parse schema but required in the output type (after migration fills them)

This requires the EventRegistry to maintain:
- An ordered list of payload schemas per base name (already partially supported by `GetLatestPayloadForBase`)
- An ordered list of upcast functions per base name (currently only one `upcast` per `.add()`)
- An ordered list of backlink revisions per tag (new — from `.reviseStructure()`)

The type-level challenge: the upcast chain must be **composable** — `upcast_v1_to_v2` followed by `upcast_v2_to_v3` must produce a function `v1_payload → v3_payload` with correct types at every intermediate step. Similarly for backlink migrations.

**This needs a dedicated deep-dive investigation** to determine:
- Whether Effect's `Schema` combinators can express "try these schemas in order"
- Whether the upcast chain can be inferred from the registry's accumulated type without manual wiring
- How backlink optionality interacts with the `GetFlattenedTransitive` / `GetNestedTransitive` type utilities
- Performance implications of runtime schema matching on every read

### 4.4 Append-only schema definition

Both strategies share a requirement: **the schema definition file is append-only**. Old `.add()` calls, old `.reviseStructure()` calls, and old upcast functions are never deleted from the source code. They form the migration chain that allows any historical event to be understood by the current system.

This is analogous to database migration files — you don't delete old migrations even after they've been applied. The full history is the source of truth for how data evolved.

The practical implication for `packages/events/src/events.ts`: it grows monotonically. Old event definitions stay forever. This is a feature, not a bug — it makes the domain's evolution visible and auditable.

---

## 5. Decision: Strategy A or B?

Still open. The choice depends on:

| Concern | Strategy A (disk) | Strategy B (memory) |
|---|---|---|
| Event store purity | Mutated on startup | Immutable log |
| Startup cost | Proportional to un-migrated events | Zero |
| Read-time cost | Zero (already migrated) | Per-event upcast on read |
| Projector complexity | Simple — always sees latest shape | Simple — always sees latest shape (after upcast) |
| Schema file requirement | Append-only | Append-only |
| Backlink handling | Rewritten on disk | Optional parse + migration effect at read time |

Both require the same append-only discipline in the schema definition file. Both present the latest shape to projectors and read-side code. The difference is *where* the transformation happens — disk vs. memory.

---

## 6. Open Investigation: Type-Safe Upcast Chains

A dedicated spike is needed to prototype:

1. `Schema.union` or ordered `Schema.firstOf` for version-ordered parse attempts
2. Composable upcast chain types: `Upcast<V1, V2> & Upcast<V2, V3>` → `Upcast<V1, V3>`
3. Optional-to-required backlink transformation via migration effects
4. Integration with the existing `GetBaseName` / `GetLatestPayloadForBase` type utilities
5. Performance benchmarking of runtime schema matching
