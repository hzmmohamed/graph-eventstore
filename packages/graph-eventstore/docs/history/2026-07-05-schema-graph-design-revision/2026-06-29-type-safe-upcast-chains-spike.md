> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-29-type-safe-upcast-chains-spike.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Type-Safe Upcast Chains — Design Spike

**Status:** done — revisePayload+upcast landed, no _v1 tag suffix

> How the EventRegistry maintains versioned payload schemas and backlink shapes, and transparently upcasts old events to the latest types at read time. Part of the [Layered Registry](./2026-06-29-layered-registry-dependency-map.md) design.

---

## 1. Core Principles

### No version suffix on tags

Event tags are plain names: `"ProjectCreated"`, `"SurveyStarted"`, `"TaskAssigned"`. No `_v1`/`_v2` suffix. The tag is a stable identity that never changes. The `EventTagSchema` template literal (`string + "_v" + number`) is abolished.

### The registry is append-only

When a payload or backlink shape evolves, the old definition stays in the registry. A new revision is appended with an upcast/migration function. The registry accumulates the full evolution history for each tag.

### Readers see only the latest types

All consumer code — projectors, APIs, commands, the mobile sync protocol — is typed against the **latest** payload and backlink shape. They never see old schemas. Upcasting is transparent infrastructure that happens inside `toLiveEventNode`, before any consumer touches the event.

### Upcasting happens at read time in memory

The event store is an immutable log. Events are stored exactly as appended. When read, old events are parsed against their original schema (tried in order, newest first), then the upcast chain runs to produce the latest shape. This is invisible to consumers.

---

## 2. EventRegistry API — Revised

### Defining an event (initial)

```typescript
const registry = new EventRegistry()
  .add("ProjectCreated", {
    group: "Planning",
    payload: S.Struct({ name: S.NonEmptyString }),
    backlinks: { org: "OrgCreated" }
  })
```

No version suffix. This is revision 0 of the event.

### Evolving a payload

```typescript
  .revisePayload("ProjectCreated", {
    payload: S.Struct({ name: S.NonEmptyString, description: S.String }),
    upcast: (old) => ({ ...old, description: "" })
  })
```

The old payload schema is retained internally. The `upcast` function transforms old → new. This can be called multiple times — each call appends a new revision to the chain.

### Evolving structural backlinks

```typescript
  .reviseStructure("ProjectCreated", {
    backlinks: { org: "OrgCreated", workspace: "WorkspaceCreated" },
    migrate: (oldBacklinks) =>
      Effect.gen(function* () {
        const workspace = yield* findWorkspaceForOrg(oldBacklinks.org)
        return { workspace }
      })
  })
```

The old backlink shape is retained internally. The `migrate` effect fills the missing backlinks. The migrate function receives the old backlinks and returns **only the new keys** — they are merged with the old ones.

### Combined evolution

Payload and backlinks evolve independently. You can revise one without the other. Multiple revisions accumulate:

```typescript
registry
  .add("ProjectCreated", {
    payload: S.Struct({ name: S.NonEmptyString }),
    backlinks: { org: "OrgCreated" }
  })
  // Revision 1: payload changes
  .revisePayload("ProjectCreated", {
    payload: S.Struct({ name: S.NonEmptyString, description: S.String }),
    upcast: (old) => ({ ...old, description: "" })
  })
  // Revision 2: backlinks change
  .reviseStructure("ProjectCreated", {
    backlinks: { org: "OrgCreated", workspace: "WorkspaceCreated" },
    migrate: (oldBacklinks) => Effect.succeed({ workspace: someDefault })
  })
  // Revision 3: payload changes again
  .revisePayload("ProjectCreated", {
    payload: S.Struct({ name: S.NonEmptyString, description: S.String, archived: S.Boolean }),
    upcast: (old) => ({ ...old, archived: false })
  })
```

---

## 3. Internal Representation

For each tag, the registry maintains a **revision chain**:

```typescript
// Conceptual internal structure — not the literal implementation
interface EventRevisionChain<Tag> {
  readonly tag: Tag
  readonly group: string
  readonly revisions: [
    {
      payload: Schema<PayloadV0>,
      backlinks: { org: "OrgCreated" }
    },
    {
      payload: Schema<PayloadV1>,
      payloadUpcast: (v0: PayloadV0) => PayloadV1,
      backlinks: { org: "OrgCreated" }  // unchanged
    },
    {
      payload: Schema<PayloadV1>,       // unchanged
      backlinks: { org: "OrgCreated", workspace: "WorkspaceCreated" },
      backlinkMigrate: (old: { org }) => Effect<{ workspace }>
    },
    {
      payload: Schema<PayloadV2>,
      payloadUpcast: (v1: PayloadV1) => PayloadV2,
      backlinks: { org: "OrgCreated", workspace: "WorkspaceCreated" }  // unchanged
    }
  ]
  // The "latest" is always the last element
}
```

Each revision records what changed (payload, backlinks, or both) and the transformation from the previous revision. The chain is ordered — revision N depends on revision N-1.

---

## 4. Read-Time Upcast Pipeline

When `toLiveEventNode` reads an event with tag `"ProjectCreated"` from the store:

### Step 1: Parse payload (newest-first)

The registry builds a `Schema.Union` from the revision chain's payload schemas, ordered newest-first. Each older schema is wrapped in a `Schema.transform` that chains the upcast functions:

```typescript
// Built automatically from the revision chain
const ProjectCreatedPayloadReader = Schema.Union(
  // Try latest payload schema first (direct match, no upcast)
  revisions[3].payload,

  // Try revision 1 payload, upcast: v1 → v2
  Schema.transform(
    revisions[1].payload,
    revisions[3].payload,
    { decode: revisions[3].payloadUpcast }
  ),

  // Try revision 0 payload, upcast: v0 → v1 → v2
  Schema.transform(
    revisions[0].payload,
    revisions[3].payload,
    { decode: (v0) => revisions[3].payloadUpcast(revisions[1].payloadUpcast(v0)) }
  )
)
```

`Schema.Union` tries each member in order. The latest schema matches current events immediately (no upcast overhead). Older events fall through to the matching older schema and get upcasted.

### Step 2: Parse backlinks (permissive, then migrate)

Backlinks are simpler — they're `Record<string, UUID>` in the store. The parse schema is the **union of all keys across all revisions**, with keys that weren't present in older revisions marked optional:

```typescript
// Built automatically from the revision chain
const ProjectCreatedBacklinksReader = S.Struct({
  org: S.UUID,                    // present since revision 0
  workspace: S.optional(S.UUID),  // added in revision 2
})
```

After parsing, run the migration effects to fill missing keys:

```typescript
// If workspace is missing, run the revision 2 migrate effect
if (parsed.workspace === undefined) {
  const migrated = yield* revisions[2].backlinkMigrate({ org: parsed.org })
  parsed.workspace = migrated.workspace
}
```

The output type is **always the latest shape with all keys required** — the optionality is internal to the parse step.

### Step 3: Construct LiveEventNode

The consumer receives a fully-typed `LiveEventNode` with:
- `payload` typed to the latest payload schema's Type
- `backlinks` typed to the latest backlink shape (all keys present)

No versioning information is exposed. The consumer's type is:

```typescript
{
  tag: "ProjectCreated"
  payload: { name: NonEmptyString, description: string, archived: boolean }
  backlinks: { org: EventIdBrand<"OrgCreated">, workspace: EventIdBrand<"WorkspaceCreated"> }
}
```

---

## 5. Type-Level Design

### The challenge

The registry must track, at the type level:
1. The **latest** payload type and backlink shape per tag (for consumer types)
2. The **full chain** of historical schemas and upcast functions (for building the reader)

Consumers only see (1). The read pipeline uses (2) internally.

### Approach: two type parameters

```typescript
class EventRegistry<
  // What consumers see — the latest shape per tag
  Events extends Record<string, {
    tag: string
    payload: Schema.Schema.AnyNoContext
    backlinks: Record<string, string | readonly string[]>
  }>,
  // The revision chains — internal, used by the read pipeline
  Chains extends Record<string, ReadonlyArray<EventRevision>>
>
```

`.add()` creates a new entry in both `Events` (the public type) and `Chains` (with a single-element chain).

`.revisePayload()` updates the `Events` entry with the new payload type and appends to the `Chains` entry.

`.reviseStructure()` updates the `Events` entry with the new backlink shape and appends to the `Chains` entry.

Consumer-facing types (`LiveEventNode`, command inputs, projector handlers) are derived from `Events` only. The read pipeline's `Schema.Union` construction is derived from `Chains`.

### Type-level upcast chain composition

Each revision in the chain has typed upcast/migrate functions:

```typescript
interface PayloadRevision<From, To> {
  readonly fromSchema: Schema<From>
  readonly toSchema: Schema<To>
  readonly upcast: (from: From) => To
}

interface BacklinkRevision<OldLinks, NewLinks> {
  readonly oldShape: OldLinks
  readonly newShape: NewLinks
  readonly migrate: (old: OldLinks) => Effect<Omit<NewLinks, keyof OldLinks>>
}
```

The composed upcast function `v0 → vN` is built by folding the chain:

```typescript
// Type-level: the composed upcast from any revision to the latest
type ComposeUpcasts<Chain extends ReadonlyArray<PayloadRevision<any, any>>> =
  Chain extends [infer First extends PayloadRevision<infer A, any>, ...infer Rest]
    ? (a: A) => LatestType<Chain>
    : never
```

At runtime, this is a simple reduce:

```typescript
const composedUpcast = chain.reduceRight(
  (next, rev) => (input) => next(rev.upcast(input)),
  identity
)
```

---

## 6. Open Questions for Implementation

### 6.1 Schema.Union performance

Each `toLiveEventNode` call tries schemas in order. For events with many revisions, this could be slow. Mitigations:
- Most events in the store will match the latest schema (they were written recently) — the first try succeeds
- The union is built once at registry construction time, not per-read
- If performance becomes an issue, a payload-shape discriminant (e.g., a `_rev` field added by the store at write time) could enable direct dispatch

### 6.2 Backlink migration effects require EventStore access

The `migrate` function for backlinks may need to query the event store (e.g., "find the workspace for this org"). This means the upcast pipeline is effectful — it can't be `Schema.decodeUnknownSync` as it is today. It must become `Schema.decodeUnknown` (async, within an Effect).

This is a change to `toLiveEventNode` — it must become an Effect, not a synchronous function. The current code has a TODO noting this should happen anyway (the sync decode was a known shortcut).

### 6.3 Backlink removal — allowed

`.reviseStructure()` **can** remove backlinks. This is safe because:

1. **Lenient parsing** (Effect Schema's default for Structs) ignores extra keys in old events. Old events with the removed backlink parse without error — the extra key is silently dropped.
2. **Type system** prevents handlers and projectors from referencing removed backlinks — the key no longer exists in the event's backlink type, so accessing it is a compile error.
3. **Revision chain** preserves the old schema for the read pipeline's `Schema.Union` matching. The old schema includes the removed key; the new schema doesn't.
4. **Commutativity rules** referencing removed backlinks must also be removed in the revision. The type system catches stale references.

The initial recommendation to prohibit removal was conservative. With the full revision chain and lenient parsing, removal is safe and follows the same mechanics as payload field removal via `.revisePayload()`.

### 6.4 Interaction with DraftEventChain

`DraftEventChain` currently tracks backlinks at the type level via `Required` slots. With versionless tags and `.reviseStructure()`, the chain needs to know the **latest** backlink shape for each tag. This should flow naturally from the `Events` type parameter — the chain reads the latest shape, not the history.

### 6.5 Migration from current `_v1` tags

Since there's no production data, this is a code-only migration:
1. Strip `_v1` suffix from all tags in `packages/events/src/events.ts`
2. Remove `EventTagSchema` template literal validation
3. Remove `GetBaseName` / `GetLatestPayloadForBase` utilities (replaced by revision chain)
4. Update all references across commands, projectors, mobile app, sync protocol

This is a large but mechanical refactor.

---

## 7. Minimal Prototype Scope

To validate this design, build the smallest thing that proves the type-level mechanics work:

1. An `EventRegistry` with `.add()` and `.revisePayload()` — no `.reviseStructure()` yet
2. Two events, one with a payload revision chain of length 2
3. A `buildPayloadReader(tag)` method that returns the `Schema.Union` with transforms
4. A test that writes a "v0" payload, reads it through the reader, and gets the latest type
5. Verify that consumer types (`LiveEventNode`) only expose the latest payload shape

If this works, extend to `.reviseStructure()` and backlink migration.
