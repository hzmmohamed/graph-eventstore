> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-03-commutativity-enforcement-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Commutativity Enforcement — Implementation Design

**Status:** done — backlink_paths column + CommutativityViolationError exist

> Brainstormed 2026-07-03. Implements the enforcement layer described in
> `2026-07-03-commutativity-enforcement-prompt.md`.

## Goal

Enforce structural commutativity rules at write time by adding a `backlink_paths`
JSONB column to the event store. The column captures the full ancestry chain with
path information, making commutativity checks a pure in-memory comparison — zero
additional queries at enforcement time.

## Data Structure: `backlink_paths`

A nested JSONB object stored alongside `flat_ids`. Each backlink key maps to an
object containing `_id` (the referenced event's ID) and recursively nested
entries from that parent's own `backlink_paths`.

For union/polymorphic backlinks, the resolved variant's tag is encoded in the
key as `[Tag]`.

### Example: monomorphic backlinks

A `Trip` with backlinks `{ origin: "Terminal", destination: "Terminal", agency: "Agency" }`,
where both terminals and the agency belong to the same network:

```json
{
  "origin": {
    "_id": "terminal-1",
    "network": {
      "_id": "network-1",
      "org": { "_id": "org-1" }
    }
  },
  "destination": {
    "_id": "terminal-2",
    "network": {
      "_id": "network-1",
      "org": { "_id": "org-1" }
    }
  },
  "agency": {
    "_id": "agency-1",
    "network": {
      "_id": "network-1",
      "org": { "_id": "org-1" }
    }
  }
}
```

### Example: polymorphic backlink

An event with `ref: ["Terminal", "Agency"]` that resolved to `Terminal`:

```json
{
  "ref": {
    "[Terminal]": {
      "_id": "terminal-1",
      "network": { "_id": "network-1" }
    }
  }
}
```

If `ref` resolved to `Agency`, the key would be `[Agency]` instead. This
encoding lets commutativity rules with `narrow` steps check for key existence
rather than querying the event's tag separately.

## Computing `backlink_paths` at Append Time

Computed during append in the same loop that already computes `flat_ids`. The
existing external parent fetch query is extended to include `backlink_paths` and
`tag`.

For each node being appended:

1. Start with an empty object.
2. For each backlink key `k` pointing to parent ID `p`:
   - Look up `p`'s `backlink_paths` (from the current chain if `p` was just
     appended, or from the DB fetch for external parents).
   - Look up `p`'s tag (needed for polymorphic backlinks).
   - Check if backlink `k` is polymorphic (union) in the registry.
   - If polymorphic: `result[k] = { ["[" + p.tag + "]"]: { _id: p.id, ...p.backlink_paths } }`
   - If monomorphic: `result[k] = { _id: p.id, ...p.backlink_paths }`

The existing external parent fetch changes from:

```sql
SELECT id, flat_ids FROM events WHERE id IN (...)
```

to:

```sql
SELECT id, flat_ids, backlink_paths, tag FROM events WHERE id IN (...)
```

For in-chain parents (events earlier in the same batch), `backlink_paths` is
already computed since the loop processes nodes sequentially.

### Migration

Idempotent column addition, consistent with the existing migration pattern:

```sql
ALTER TABLE events ADD COLUMN IF NOT EXISTS backlink_paths JSONB NOT NULL DEFAULT '{}'
```

Existing rows get `'{}'`. No backfill. Commutativity enforcement only applies to
new events. Old events with empty `backlink_paths` silently pass all checks.

## Commutativity Enforcement Logic

### Converting rules to path lookups

A rule `{ pathA: ["origin", "network"], pathB: ["destination", "network"] }` is
converted to nested object traversals:

- `pathA` → `backlink_paths.origin.network._id`
- `pathB` → `backlink_paths.destination.network._id`

For narrow steps like `{ key: "ref", narrow: "Terminal" }`, the path segment
becomes `ref.[Terminal]`:

- `[{ key: "ref", narrow: "Terminal" }, "network"]` → `backlink_paths.ref.[Terminal].network._id`

If any segment is missing from the object (e.g. `ref.[Terminal]` doesn't exist
because `ref` resolved to `Agency`), the rule is skipped — it doesn't apply to
this variant.

### Enforcement point

After computing `backlink_paths` for all nodes in the chain, before the SQL
insert:

1. For each node, look up its `commutes` rules from the registry.
2. For each rule:
   - If `convergesTo`: skip (deferred).
   - If `pathA`/`pathB`: walk the nested object to extract the `_id` at the
     end of each path.
   - If either path resolves to `undefined` (missing key): skip.
   - If both resolve and the IDs differ: record a violation.
3. Collect all violations across all nodes in the chain.
4. If any violations: fail the entire append with `CommutativityViolationError`.

This is pure in-memory traversal of the just-computed `backlink_paths` objects —
zero additional SQL queries.

### Error type

```typescript
class CommutativityViolationError extends Data.TaggedError("CommutativityViolationError")<{
  readonly violations: ReadonlyArray<{
    readonly eventTag: string
    readonly pathA: string        // dotted key for readability, e.g. "origin.network"
    readonly pathB: string
    readonly resolvedA: string    // event ID at end of pathA
    readonly resolvedB: string    // event ID at end of pathB
  }>
}> {}
```

All violations across all events in the chain are collected into a single error.

## `convergesTo` Shorthand — Deferred

One event (`EvidenceFromSurveyDataAttached`) uses the `{ convergesTo, via }`
form. Enforcement of this rule is silently skipped for now. The registry
definition is kept as-is. Future implementation can scan `backlink_paths`
subtrees under each `via` key to find matching ancestor IDs.

## Scope

### Implemented

- `backlink_paths` column (Postgres store)
- Write-path commutativity enforcement for `{ pathA, pathB }` rules
- `CommutativityViolationError` error type

### Deferred

- `convergesTo` shorthand enforcement
- Read-path enforcement (warning on hydration)
- Startup scan (integrity check on init)
- SQLite store (mobile) — needs its own `backlink_paths` implementation

## Testing

Tests in `packages/graph-eventstore/src/test/commutativity.test.ts` using the
Postgres store with `MainTestLayer`.

### Test registry

A small registry with commutativity rules:

- `Org`, `Network` → `Org`, `Terminal` → `Network`, `Agency` → `Network`
- `Trip` → `{ origin: Terminal, destination: Terminal, agency: Agency }` with
  rules: `origin.network = destination.network`, `origin.network = agency.network`
- `UnionEvent` → `{ ref: [Terminal, Agency] }` with a narrow rule

### Test cases

1. Paths commute → append succeeds
2. Paths don't commute → `CommutativityViolationError`
3. Narrow skip — union resolves to non-matching variant → rule skipped
4. Narrow enforced — union resolves to matching variant → rule enforced
5. Deep path (3+ hops) walks correctly
6. Multiple rules, one fails → error contains one violation
7. Multiple events in chain, violation in second → whole chain rejected
8. Event with no `commutes` rules → passes unchanged
9. `convergesTo` rule silently skipped

---

## Design Decision: Nested Object vs Dot-Delimited Keys

### Context

The `backlink_paths` column stores the full ancestry chain with path
information. Two representations were considered.

### Option A: Dot-delimited string keys

```json
{ "origin.network": "net-1", "origin.network.org": "org-1" }
```

- Commutativity check: `obj["origin.network"] === obj["destination.network"]`
- Simple string concatenation at write time
- Flat structure, one entry per ancestor path
- Dots in key names conflict with Postgres JSONB path operators (`#>>`) and JS
  tooling that treats dots as nesting separators
- Future `convergesTo` prefix scanning requires string matching on keys —
  awkward in SQL

### Option B: Nested object (chosen)

```json
{
  "origin": {
    "_id": "terminal-1",
    "network": { "_id": "net-1", "org": { "_id": "org-1" } }
  }
}
```

- Commutativity check: `backlink_paths #>> '{origin,network,_id}'` in SQL,
  or `obj.origin.network._id` in JS
- Recursive merge of parent's nested object under the backlink key at write time
- Natural fit for Postgres JSONB path operators (`#>>`, `@>`, `?`)
- Future `convergesTo` traversal is natural — walk the subtree
- Slightly larger due to nesting overhead, but keys are shorter
- `_id` sentinel key is a minor wart but internal-only

### Decision

Nested object. It aligns with Postgres JSONB idioms, avoids dot-in-key
ambiguity, and provides a natural structure for future `convergesTo` subtree
scanning.

## Design Decision: Store-Internal vs Standalone Module

### Context

The commutativity verification logic could live as a standalone pure module
with a `getById` callback, or be implemented inside each store.

### Option A: Standalone module (rejected)

- Pure functions taking `getById` as parameter
- Testable without any store
- Walks the ancestry chain backlink-by-backlink — N queries per path step
- Each store must wire a `getById` adapter

### Option B: Store-internal (chosen)

- Each store implementation handles enforcement using its own data structures
- Postgres/SQLite stores use `backlink_paths` — zero additional queries
- The commutativity check is a pure in-memory comparison on already-computed data
- No public API surface for commutativity — it's an internal concern of the store

### Decision

Store-internal. The `backlink_paths` column makes enforcement a free
by-product of the append computation. A standalone module would need to
re-walk the graph at query time, wasting the work already done to build the
ancestry index.
