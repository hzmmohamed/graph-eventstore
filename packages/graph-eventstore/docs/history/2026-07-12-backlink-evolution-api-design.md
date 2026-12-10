> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-12-backlink-evolution-api-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Backlink Evolution API Design

**Status:** proposed — addBacklink/deprecate landed; deprecateBacklink/renameBacklink not implemented

> Design for `deprecateBacklink`, `renameBacklink`, and the extension of `addBacklink` with commutes support. Companion to [optional-backlinks plan](./2026-07-08-optional-backlinks.md) and [structural-backlink-versioning](./2026-07-05-schema-graph-design-revision/2026-06-29-structural-backlink-versioning.md).

---

## 1. Problem Statement

The `EventRegistry` supports adding backlinks after event definition (`addBacklink`) but lacks operations for:

- **Deprecating** a backlink that is no longer structurally relevant
- **Renaming** a backlink key (same target, different field name)

Since persistence is strictly immutable, deprecated/renamed backlinks still exist in stored events. The read pipeline normalizes them (strips deprecated fields, maps old key → new key) before delivering to projectors. Downstream code always sees the latest schema shape.

### Background: Why Not `reviseStructure`?

The original [structural-backlink-versioning](./2026-07-05-schema-graph-design-revision/2026-06-29-structural-backlink-versioning.md) design proposed `.reviseStructure()` to replace an event's entire backlink set. This was rejected because:

1. It doesn't target a specific backlink — removing one is backwards-compatible, adding one is not, and these are different problems requiring different migration strategies.
2. The granular operations (`addBacklink`, `deprecateBacklink`, `renameBacklink`) communicate developer intent more precisely.
3. Each operation has distinct type-level and runtime semantics.

---

## 2. Full API Surface

| Method | Purpose | Commutes handling |
|---|---|---|
| `addBacklink` (existing, extended) | Add new backlink with migration | Appends new commutes rules |
| `deprecateBacklink` (new) | Remove backlink from types, strip at read time | Replaces all commutes rules (required if deprecated key is in existing paths) |
| `renameBacklink` (new) | Key rename, same target | Auto-rewrites commutes (mechanical substitution) |

No standalone `reviseCommutes` method — commutes are always declared at the point of topological change.

---

## 3. `deprecateBacklink` Semantics

```typescript
// Case 1: Leaf backlink, no commutes involvement
.deprecateBacklink("ScheduleSurvey", { key: "createdBy" })

// Case 2: Intermediate backlink — developer hoists transitive deps first
.addBacklink("ScheduleSurvey", {
  key: "org",
  target: "OrgCreated",
  required: true,
  migrate: (event) => /* traverse old event.backlinks.project → org */
})
.deprecateBacklink("ScheduleSurvey", { key: "project" })

// Case 3: Deprecated key appears in commutes — must provide revised rules
.deprecateBacklink("ScheduleSurvey", {
  key: "project",
  commutes: (path, rule) => [
    rule(path.org, path.assignment.project.org)
  ]
})
```

### Type-level effects

- Removes the key from `RegisteredEvents[Tag]["backlinks"]`
- `GetFlattenedTransitive` no longer traverses through it
- Downstream events that backlink to this event lose transitive access (surfaced as type errors — developer discipline to fix)
- `PathBuilder` for this event no longer offers the deprecated key

### Commutes requirement

When the deprecated key is a root key in existing commutes paths, `commutes` becomes required (enforced at type level via `commutesRootKeys` — see Section 7). When not in commutes paths, `commutes` is optional (if provided, replaces the full set).

### Safety by backlink type

| Operation | On required backlink | On optional backlink |
|---|---|---|
| `deprecateBacklink` | May break transitive closure downstream | Always safe (optional excluded from `GetFlattenedTransitive`) |
| `renameBacklink` | Safe (same target) | Safe (same target) |

---

## 4. `renameBacklink` Semantics

```typescript
.renameBacklink("ScheduleSurvey", {
  from: "trip",
  to: "route",
})
```

### Type-level effects

- Removes `from` key from `RegisteredEvents[Tag]["backlinks"]`
- Adds `to` key with the same target type and required/optional status
- `PathBuilder` offers new key instead of old

### Runtime effects

- Read pipeline maps old key → new key when delivering stored events
- Commutes rules auto-rewrite: any `PathStep` matching the old key (plain string or `{ key, narrow }`) becomes the new key
- Schema graph edge label updates

No migration needed — the target event is the same, only the field name changes.

---

## 5. `addBacklink` Extension

The existing `addBacklink` gains an optional `commutes` parameter:

```typescript
.addBacklink("ScheduleSurvey", {
  key: "permission",
  target: "PermissionGranted",
  required: true,
  migrate: (event) => /* find or create */,
  commutes: (path, rule) => [
    rule(path.permission.grantedTo, path.assignment.assignedTo)
  ]
})
```

When `commutes` is provided, it **appends** new rules to the event's existing commutes set. Rationale: adding a backlink doesn't invalidate existing convergence constraints — it introduces a new one.

---

## 6. Read Pipeline Implications

All three operations affect how stored events are delivered to projectors:

| Operation | Read pipeline behavior |
|---|---|
| `deprecateBacklink` | Strips deprecated key before delivering |
| `renameBacklink` | Maps old key → new key before delivering |
| `addBacklink` | Runs `migrate` to fill (or delivers `Option.none()` for optional) |

These are read-time transformations. Stored data is never mutated. The read pipeline is the normalization layer between immutable storage and the "latest schema" contract.

**Implementation note:** The read pipeline doesn't exist yet (deferred to when first production revision is needed). When built, it handles all three transformations in a single pass per event: strip deprecated keys, rename keys, fill added keys via migrate.

---

## 7. Commutes Validation — Type-Level + Runtime Safety Net

Both mechanisms are implemented for redundant safety.

### Primary: Type-level `commutesRootKeys`

Add a `commutesRootKeys` field to the `RegisteredEvents` type parameter:

```typescript
{
  tag: string
  payload: Schema.Schema.AnyNoContext
  backlinks: Record<string, string | readonly string[] | OptionalBacklink<string>>
  commutesRootKeys: readonly string[]  // first step of each pathA/pathB
  description: string
}
```

When `.add()` or `addBacklink` declares commutes, extract the root keys (first property accessed on the `PathBuilder`) and store them in the type. Then `deprecateBacklink` conditionally requires `commutes`:

```typescript
deprecateBacklink<
  Tag extends ...,
  Key extends ...,
>(
  tag: Tag,
  options: Key extends RegisteredEvents[Tag]["commutesRootKeys"][number]
    ? { key: Key; commutes: CommutesOption<...> }
    : { key: Key; commutes?: CommutesOption<...> }
)
```

### Backup: Runtime validation at `seal()`

`seal()` iterates all events' commutes arrays, walks each `PathStep`, verifies the first step exists in the event's current `backlinks` keys. Throws a descriptive error if a stale key is found:

```typescript
seal(): SealedEventRegistry<...> {
  for (const [tag, event] of Object.entries(this.events)) {
    for (const rule of event.commutes ?? []) {
      if ("pathA" in rule) {
        const rootA = typeof rule.pathA[0] === "string"
          ? rule.pathA[0]
          : rule.pathA[0].key
        if (!(rootA in event.backlinks)) {
          throw new Error(
            `Stale commutes in ${tag}: key "${rootA}" not in backlinks`
          )
        }
        // same for pathB, rootB
      }
    }
  }
  return this
}
```

---

## 8. Schema Graph Updates

Each operation modifies the internal `schemaGraph`:

| Operation | Graph mutation |
|---|---|
| `deprecateBacklink` | Removes edge (event → target, labeled with deprecated key) |
| `renameBacklink` | Removes old-labeled edge, adds new edge (same source/target, new label) |
| `addBacklink` | Adds new edge (existing behavior) |

---

## 9. Registration Order in the Chain File

The events file is append-only. Evolution operations accumulate below the original `.add()` calls:

```typescript
registry
  .add("OrgCreated", { ... })
  .add("ProjectCreated", { backlinks: { org: "OrgCreated" } })
  .add("ScheduleSurvey", {
    backlinks: { project: "ProjectCreated", createdBy: "UserAccountCreated" },
    commutes: (path, rule) => [...]
  })
  // ... domain evolution ...
  .addBacklink("ScheduleSurvey", {
    key: "org",
    target: "OrgCreated",
    required: true,
    migrate: (event) => /* traverse old project → org */,
  })
  .deprecateBacklink("ScheduleSurvey", {
    key: "project",
    commutes: (path, rule) => [
      rule(path.org, path.assignment.project.org)
    ]
  })
  .renameBacklink("ScheduleSurvey", { from: "createdBy", to: "initiatedBy" })
```

Old `.add()` calls stay forever. The ordering documents the domain's evolution.

---

## 10. Intermediate Event Pattern

A common use case for `addBacklink` is inserting an authorization/permission event into an existing chain:

**Before:** `ScheduleSurvey → createdBy → UserAccountCreated`

**After:**
```typescript
.addBacklink("ScheduleSurvey", {
  key: "permission",
  target: "SurveyPermissionGranted",
  required: true,
  migrate: (event) => /* find or idempotently create permission for old events */,
  commutes: (path, rule) => [
    rule(path.permission.grantedTo, path.initiatedBy)
  ]
})
```

The permission event backtracks to the user via its own `grantedTo` backlink. The commutes rule ensures the permission's user and the survey's user converge. The old `createdBy` (now `initiatedBy`) may then be deprecated if it's fully redundant — derivable through the permission chain.

This is expressible with the existing `addBacklink` + optional `deprecateBacklink` — no special "insert intermediate" API needed.

---

## 11. Open Questions

### Domain-level optional backlinks via `opt()` in `.add()` — when are they justified?

**Status:** Revisit later — no compelling domain-level use case found yet.

The `opt()` callback in `.add()` allows declaring a backlink as optional at event definition time (not as schema evolution). The infrastructure is implemented and working. However, every concrete RouteLab example considered so far was better expressed as either:

1. **Separate event tags** — when the presence/absence changes the event's meaning, payload, or commutes (e.g., `IdentificationSurveyStartedInTerminal` vs `OutsideTerminal`)
2. **A richer assignment/context chain** — when the "optional" relationship is actually always meaningful but with varying temporal structure (e.g., scheduled vs ad-hoc surveys both go through an assignment chain)

The clearly justified use case for `addBacklink(required: false)` is **schema evolution** — adding a backlink after the fact where old events predate the relationship.

**Action item:** Explore other event-sourced domains (logistics, healthcare, finance) for cases where domain-level optionality at definition time is genuinely the right fit — i.e., where the event is the same thing happening, but a relationship is sometimes absent and cannot be modeled as a degenerate/trivial target.
