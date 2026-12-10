> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-04-07-backlink-semantics-and-layers-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Backlink Semantics and Layers Design

**Date:** 2026-04-07
**Status:** proposed — Layer API not found in EventRegistry.ts
**Package:** `packages/graph-eventstore` (specifically `EventRegistry.ts`, `GraphNode.ts`, `GraphEventStoreClientPostgres.ts`)

---

## Table of Contents

1. [Problem Statement](#problem-statement)
2. [Quantitative Analysis](#quantitative-analysis)
3. [Design Goals](#design-goals)
4. [Core Concept: Layers](#core-concept-layers)
5. [API Design](#api-design)
   - [Layer Declaration](#1-layer-declaration-via-definelayer)
   - [Default Layer Backlinks](#2-default-layer-backlinks-in-add)
   - [Per-Event Layer Backlinks](#3-per-event-layer-backlinks-via-addbacklink)
   - [Bulk Layer Backlinks](#4-bulk-layer-backlinks-via-addbacklinkbulk)
   - [Finalization](#5-finalize-seals-the-registry)
   - [Per-Backlink Descriptions](#6-per-backlink-description)
6. [Type System Changes](#type-system-changes)
   - [New Type Parameters on EventRegistry](#new-type-parameters-on-eventregistry)
   - [Layer Metadata Types](#layer-metadata-types)
   - [RegisteredEvent Shape Change](#registeredevent-shape-change)
   - [FinalizedEventRegistry Type](#finalizedeventregistry-type)
   - [GetFlattenedTransitive Changes](#getflattenedtransitive-changes)
   - [Ghost Node and LiveEventNode Changes](#ghost-node-and-liveeventnode-changes)
   - [DraftEventChain Interaction](#drafteventchain-interaction)
   - [LineageEventFilter Interaction](#lineageeventfilter-interaction)
7. [Schema Graph Changes](#schema-graph-changes)
8. [Storage Design](#storage-design)
   - [Postgres Schema](#postgres-schema)
   - [flat_ids Computation](#flat_ids-computation)
   - [Insert Path Changes](#insert-path-changes)
   - [Read Path Changes](#read-path-changes)
9. [Migration Path](#migration-path)
10. [Worked Example: RouteLab Events Migration](#worked-example-routelab-events-migration)
11. [Relationship to Other Design Topics](#relationship-to-other-design-topics)
12. [Open Questions](#open-questions)
13. [Appendix: Affected Files](#appendix-affected-files)

---

## Problem Statement

The `EventRegistry` currently defines events with backlinks that are all treated identically. There is no semantic distinction between different kinds of backlinks. In the RouteLab event model (`packages/events/src/events.ts`), 168 out of 221 registered events (~76%) reference `UserAccountCreated_v1` as a provenance backlink (using keys like `createdBy`, `addedBy`, `archivedBy`, `correctedBy`, etc.). These "who performed the action" edges are mixed with structural domain edges (e.g., `organization`, `networkModel`, `segment`).

This conflation causes five concrete problems:

### P1. Schema graph visualization is dominated by a star pattern

Every visualization of the event DAG schema centers on `UserAccountCreated_v1` with 168 edges radiating outward. The structural domain topology (organization -> network model -> terminals -> trips -> observations) is lost in the noise.

### P2. Ghost node traversal includes provenance at every level

The `GetGhostTransitive` type and `GetFlattenedTransitive` type recursively follow ALL backlinks. Starting from an observation event and walking up the ghost chain, every level exposes a `.backlinks.addedBy` / `.backlinks.createdBy` ghost node. This adds type noise and unnecessary runtime fetch potential for IDs that domain logic almost never needs.

### P3. The `flat_ids` Postgres index includes provenance ancestors

The `flat_ids` JSONB array (GIN-indexed via `idx_lineage`) is the transitive closure of all backlinks. Because provenance is included, every event's `flat_ids` contains the `UserAccountCreated_v1` ID of whoever performed it, plus the `UserAccountCreated_v1` ID of whoever performed each ancestor action, etc. This pollutes lineage queries and inflates the GIN index. A `tracesTo` query filtering by organization ID will match events from all users in that organization, but the `flat_ids` array is larger than necessary.

### P4. Domain logic cannot be tested without user context

Because provenance backlinks are structurally required in the event definition, every command handler and test must provide a valid `UserAccountCreated_v1` ID even for pure domain logic tests.

### P5. Semantic meaning is implicit

The semantic meaning of each backlink (structural identity, containment, provenance, approval gate, temporal ordering) exists only in naming conventions (`createdBy` = provenance, `organization` = containment). There is no machine-readable metadata to distinguish them.

---

## Quantitative Analysis

Current backlink distribution in `packages/events/src/events.ts`:

| Backlink key pattern | Count | Semantic category |
|---|---|---|
| `*By` (createdBy, addedBy, correctedBy, invalidatedBy, retractedBy, changedBy, designatedBy, enabledBy, startedBy, endedBy, recordedBy, attachedBy, setBy, updatedBy, closedBy, reopenedBy, submittedBy, markedBy, publishedBy, performedBy) | 168 | Provenance |
| `organization` | ~10 | Containment |
| `networkModel` | ~20 | Containment |
| `terminal`, `agency`, `vehicleType`, `trip`, `stopArea` | ~30 each | Structural identity |
| `segment`, `zone`, `session`, `timetable`, `category` | ~15 each | Structural identity |
| `project`, `trafficCountModule` | ~15 | Containment |
| Polymorphic (e.g., `agency: ["AgencyAdded_v1", "IndependentDriversDesignated_v1"]`) | ~5 | Structural identity |

Only `UserAccountCreated_v1` itself (the root event with `backlinks: {}`) naturally lacks provenance. All other 220 events carry a provenance backlink.

---

## Design Goals

1. **Zero breaking changes to existing code** -- existing `.add()` calls with `backlinks` continue to work unmodified.
2. **Provenance is separated from domain structure** -- lineage queries, ghost traversal, and the schema graph become clean domain-only views by default.
3. **Layers are opt-in and incremental** -- you can define layers one at a time, colocated with the events they serve.
4. **Type safety is preserved end-to-end** -- declared layer names, backlink targets, and layer accessor types are all statically checked.
5. **Storage overhead is minimal** -- layer backlinks are stored but excluded from `flat_ids`, keeping the GIN index focused.

---

## Core Concept: Layers

A **layer** is a named plane of relationships. All edges in a layer share a semantic meaning.

There is NO hard structural / non-structural distinction. All backlinks sit on layers. The backlinks in the `.add()` method's `backlinks` field are the "default layer." They have no special status beyond being the default -- they are the zero-friction path for the most common case (domain/structural backlinks).

A layer is declared with a name and metadata:

```typescript
{
  name: "provenance",
  description: "Who performed the action"
}
```

The key behavioral distinction between the default layer and other layers:

| Behavior | Default layer | Named layers |
|---|---|---|
| Ghost node traversal (recursive) | Yes | No |
| `GetFlattenedTransitive` type | Included | Excluded |
| `flat_ids` Postgres column | Included | Excluded |
| `tracesTo` lineage queries | Included | Excluded |
| Stored in `backlinks` JSONB | Yes | No (separate column) |
| Accessible on `LiveEventNode` | `.backlinks.*` (ghost) | `.layers.<name>.*` (flat ID) |

---

## API Design

### 1. Layer Declaration via `defineLayer()`

Layers are declared incrementally on the EventRegistry builder chain, similar to how `defineGroups()` works. `defineLayer()` can be called multiple times, allowing layer definitions to be colocated with the event definitions that use them.

```typescript
const registry = new EventRegistry()
  .defineGroups({
    Identity: { label: "Identity", description: "..." },
    Network:  { label: "Network Model", description: "..." },
    // ...
  })
  .defineLayer("provenance", {
    description: "Who performed the action",
  })
  .defineLayer("approval", {
    description: "Org-level approval gates",
  })
```

The type system tracks declared layers. Only declared layer names are valid in subsequent `addBacklink()` and `addBacklinkBulk()` calls.

**Implementation**: `defineLayer()` returns a new `EventRegistry` instance with the layer name added to the `DeclaredLayers` type parameter. Duplicate layer names are a compile-time error.

```typescript
defineLayer<
  Name extends string,
>(
  name: Name extends keyof DeclaredLayers ? never : Name,  // prevents duplicates
  metadata: LayerMetadata
): EventRegistry<Groups, RegisteredEvents, DeclaredLayers & Record<Name, LayerMetadata>, ...>
```

### 2. Default Layer Backlinks in `.add()`

The `.add()` method's `backlinks` field defines backlinks on the default layer. No annotation needed. This is unchanged from the current API.

```typescript
.add("NetworkModelCreated_v1", {
  group: "Network",
  payload: S.Struct({ city: S.NonEmptyTrimmedString }),
  backlinks: {
    organization: "OrganizationCreated_v1",   // default layer
  },
})
```

After layers are introduced, events that previously had both structural and provenance backlinks in `backlinks` can be migrated gradually. The structural backlinks stay in `backlinks` (default layer), and the provenance backlinks move to a `provenance` layer via `addBacklinkBulk()`.

### 3. Per-Event Layer Backlinks via `addBacklink()`

Individual backlinks on non-default layers are added via `addBacklink()`. This is for cases where a specific event needs a non-default-layer backlink that is unique to that event (not a bulk pattern).

```typescript
.addBacklink("ProjectCreated_v1", {
  layer: "approval",
  backlinks: {
    approvedOrg: "OrganizationApproved_v1",
  },
})
```

**Type constraints**:
- The first argument must be a tag already registered via `.add()`.
- The `layer` must be a declared layer name (from `DeclaredLayers`).
- The backlink targets must be registered event tags.
- Backlink key names within the same layer for the same event must be unique.

**Signature**:

```typescript
addBacklink<
  Tag extends keyof RegisteredEvents & string,
  LName extends keyof DeclaredLayers & string,
  Links extends Record<string, keyof RegisteredEvents & string | readonly (keyof RegisteredEvents & string)[]>,
>(
  tag: Tag,
  options: {
    layer: LName
    backlinks: Links
  }
): EventRegistry<Groups, RegisteredEvents, DeclaredLayers, LayerBacklinks & { [T in Tag]: { [L in LName]: Links } }>
```

### 4. Bulk Layer Backlinks via `addBacklinkBulk()`

For adding the same backlink pattern to multiple events at once. This is the primary mechanism for provenance, where 168 events all get `{ performedBy: "UserAccountCreated_v1" }`.

```typescript
.addBacklinkBulk({
  layer: "provenance",
  to: "all_registered",
  exclude: ["UserAccountCreated_v1"],
  backlinks: { performedBy: "UserAccountCreated_v1" },
})
```

#### Selectors

The `to` field determines which events receive the bulk backlink:

| Selector | Behavior | Available in |
|---|---|---|
| `"all_registered"` | Events registered at the point of the call (deterministic, order-dependent) | Builder chain |
| `"all"` | All events in the registry | `finalize()` only |
| `["EventA_v1", "EventB_v1"]` | Explicit list of event tags | Both |

#### Filters

The `where` field narrows the selector:

| Filter | Behavior |
|---|---|
| `{ inGroup: "Network" }` | Events whose `group` matches |
| `{ hasBacklinkTo: "OrganizationCreated_v1" }` | Events that have a default-layer backlink targeting the specified tag |

#### Exclusions

The `exclude` field removes specific events from the selection. This is critical for preventing cycles (e.g., `UserAccountCreated_v1` should not get a provenance backlink to itself).

#### Composability of Selectors

Selectors and filters can be combined. When both `to` and `where` are provided, `where` narrows the `to` set. When `exclude` is also provided, it removes from the narrowed set.

```typescript
.addBacklinkBulk({
  layer: "provenance",
  to: "all_registered",
  where: { inGroup: "Network" },
  exclude: ["UserAccountCreated_v1"],
  backlinks: { performedBy: "UserAccountCreated_v1" },
})
```

**Type-level tracking**: `addBacklinkBulk()` does NOT attempt to track at the type level which specific events received the bulk backlink. The layer backlinks added by bulk are tracked as "this layer has been applied" metadata, and the runtime implementation ensures the correct events receive the backlinks. The type-level accessor for layer backlinks uses a fallback shape based on the bulk definition.

### 5. `finalize()` Seals the Registry

The `finalize()` method is a distinct step that seals the registry. It returns a **different type** (`FinalizedEventRegistry`) that has NO builder methods (`.add()`, `.addBacklink()`, `.addBacklinkBulk()`, `.defineLayer()`, `.defineGroups()`). Only query/introspection surface remains.

The `to: "all"` selector is **only available within `finalize()`**. This eliminates ambiguity about whether "all" means "all registered so far" or "all including future events." After finalization, there are no future events.

```typescript
const sealedRegistry = openRegistry.finalize({
  layerBacklinks: [
    {
      layer: "provenance",
      to: "all",
      exclude: ["UserAccountCreated_v1"],
      backlinks: { performedBy: "UserAccountCreated_v1" },
    },
  ],
})
```

**What finalize returns**:

```typescript
interface FinalizedEventRegistry<Groups, RegisteredEvents, DeclaredLayers, LayerBacklinks> {
  readonly groups: Groups
  readonly events: RegisteredEvents
  readonly layers: DeclaredLayers
  readonly schemaGraph: Graph.Graph<string, string>

  // Query/introspection surface
  eventId<Tag extends keyof RegisteredEvents & string>(tag: Tag): Schema.Schema<...>
  liveEventNode<Tag extends keyof RegisteredEvents & string>(tag: Tag): Schema.Schema<...>

  // New introspection methods
  getLayerBacklinksFor<Tag extends keyof RegisteredEvents & string>(tag: Tag): Record<string, Record<string, string>>
  getDefaultBacklinksFor<Tag extends keyof RegisteredEvents & string>(tag: Tag): Record<string, string>
}
```

After `finalize()`, the return type exposes:
- The schema graph (with all layers as edge metadata)
- Event definitions with their layer assignments
- Layer metadata
- Query/introspection methods
- The existing `eventId()` and `liveEventNode()` schema constructors

### 6. Per-Backlink Description

Every backlink (on any layer) can carry a `description` string for documentation and visualization. The description is metadata -- it does not affect runtime behavior.

For default-layer backlinks in `.add()`, an extended syntax is supported alongside the current shorthand:

```typescript
// Current shorthand (unchanged)
backlinks: {
  segment: "TrafficCountSegmentCreated_v1",
}

// Extended syntax with description
backlinks: {
  segment: {
    target: "TrafficCountSegmentCreated_v1",
    description: "The segment this observation was recorded on",
  },
}
```

For layer backlinks in `addBacklink()` and `addBacklinkBulk()`, the same extended syntax is available:

```typescript
.addBacklinkBulk({
  layer: "provenance",
  to: "all_registered",
  exclude: ["UserAccountCreated_v1"],
  backlinks: {
    performedBy: {
      target: "UserAccountCreated_v1",
      description: "The user who performed this action",
    },
  },
})
```

**Type design**: The backlink value type becomes a union:

```typescript
type BacklinkTarget =
  | string                                            // shorthand: just the tag
  | readonly string[]                                 // polymorphic shorthand
  | { target: string; description: string }           // described single
  | { target: readonly string[]; description: string }  // described polymorphic
```

A type-level utility normalizes this to extract the target tag(s):

```typescript
type NormalizeBacklinkTarget<T> =
  T extends { target: infer U } ? U :
  T extends string ? T :
  T extends readonly string[] ? T :
  never
```

---

## Type System Changes

### New Type Parameters on EventRegistry

The current `EventRegistry` class has two type parameters:

```typescript
class EventRegistry<
  Groups extends Record<string, GroupMetadata>,
  RegisteredEvents extends Record<string, { tag; payload; backlinks; description }>,
>
```

After this change, it gains two additional type parameters:

```typescript
class EventRegistry<
  Groups extends Record<string, GroupMetadata>,
  RegisteredEvents extends Record<string, { tag; payload; backlinks; description }>,
  DeclaredLayers extends Record<string, LayerMetadata> = {},
  LayerBacklinksMap extends Record<string, Record<string, Record<string, string | readonly string[]>>> = {},
  // shape: { [EventTag]: { [LayerName]: { [BacklinkKey]: TargetTag } } }
>
```

### Layer Metadata Types

```typescript
interface LayerMetadata {
  readonly description: string
}

// The canonical name for the default layer (not user-facing, used internally)
type DefaultLayerName = "__default__"
```

### RegisteredEvent Shape Change

The per-event registered shape remains unchanged:

```typescript
{
  tag: string
  payload: Schema.Schema.AnyNoContext
  backlinks: Record<string, string | readonly string[]>  // default layer only
  description: string
}
```

Layer backlinks are tracked in the separate `LayerBacklinksMap` type parameter, not inside each event's shape. This avoids changing the existing `RegisteredEvents` type, which is referenced throughout the codebase.

### FinalizedEventRegistry Type

A new class or branded type that wraps the sealed registry:

```typescript
class FinalizedEventRegistry<
  Groups extends Record<string, GroupMetadata>,
  RegisteredEvents extends Record<string, { tag; payload; backlinks; description }>,
  DeclaredLayers extends Record<string, LayerMetadata>,
  LayerBacklinksMap extends Record<string, Record<string, Record<string, string | readonly string[]>>>,
> {
  // Immutable data access
  readonly groups: Groups
  readonly events: RegisteredEvents
  readonly layers: DeclaredLayers
  readonly schemaGraph: Graph.Graph<string, string>

  // Schema constructors (moved from EventRegistry)
  eventId<Tag extends keyof RegisteredEvents & string>(tag: Tag): ...
  liveEventNode<Tag extends keyof RegisteredEvents & string>(tag: Tag): ...

  // Introspection
  getLayerBacklinks<Tag extends keyof RegisteredEvents & string>(tag: Tag): ...
  allEventTags(): ReadonlyArray<keyof RegisteredEvents & string>
  allLayerNames(): ReadonlyArray<keyof DeclaredLayers & string>
}
```

Downstream consumers that currently accept `EventRegistry` will need a type alias or interface that both `EventRegistry` and `FinalizedEventRegistry` satisfy. The `GraphEventStoreClientPostgres.make()` function should accept `FinalizedEventRegistry` (or a compatible shape) to access layer backlink information.

### GetFlattenedTransitive Changes

The existing `GetFlattenedTransitive` type traverses ALL backlinks recursively. After this change, it continues to traverse only the `backlinks` field of each event (which is the default layer). No type change is needed because layer backlinks are stored in the separate `LayerBacklinksMap`, not in `RegisteredEvents[Tag]["backlinks"]`.

This means `GetFlattenedTransitive` is automatically default-layer-only, which is the desired behavior.

### Ghost Node and LiveEventNode Changes

#### GhostNode (unchanged for default layer)

The existing `GhostNode` and `GetGhostTransitive` types operate on `RegisteredEvents[Tag]["backlinks"]`, which is default-layer only. No changes needed.

#### LiveEventNodeSingle gains `.layers`

The `LiveEventNodeSingle` interface gains a `layers` property for accessing layer backlinks:

```typescript
interface LiveEventNodeSingle<
  Reg extends EventRegistry,  // or FinalizedEventRegistry
  Tag extends keyof Reg["events"] & string,
> {
  readonly id: EventIdBrand<Tag>
  readonly tag: Tag
  readonly payload: Schema.Schema.Type<Reg["events"][Tag]["payload"]>
  readonly sequenceNumber: number
  readonly occurredAt: DateTime.Utc
  readonly syncedAt: DateTime.Utc

  // Existing: default-layer immediate IDs
  readonly immediateBacklinkIds: { ... }

  // Existing: default-layer ghost graph
  readonly backlinks: GetGhostTransitive<Reg, Tag>

  // Existing: default-layer transitive closure
  readonly allAncestorsIds: GetFlattenedTransitiveAsTuple<Reg["events"], Tag>

  // NEW: layer backlinks (flat, not recursive)
  readonly layers: GetLayerBacklinks<Reg, Tag>
}
```

The `GetLayerBacklinks` type extracts layer backlinks for a given event tag:

```typescript
type GetLayerBacklinks<
  Reg extends EventRegistry,  // must have LayerBacklinksMap
  Tag extends keyof Reg["events"] & string,
> = {
  readonly [LayerName in keyof Reg["layers"] & string]: Tag extends keyof Reg["layerBacklinks"]
    ? LayerName extends keyof Reg["layerBacklinks"][Tag]
      ? {
          readonly [Key in keyof Reg["layerBacklinks"][Tag][LayerName] & string]:
            Reg["layerBacklinks"][Tag][LayerName][Key] extends readonly string[]
              ? EventIdBrand<Reg["layerBacklinks"][Tag][LayerName][Key][number] & string>
              : EventIdBrand<Reg["layerBacklinks"][Tag][LayerName][Key] & string>
        }
      : {}
    : {}
}
```

Usage:

```typescript
const obs = yield* store.getById(obsId)

// Default-layer traversal (ghost nodes, recursive)
obs.backlinks.segment                                // GhostNode
obs.backlinks.segment.backlinks.zone                 // GhostNode (recursive)

// Layer backlinks (flat EventIdBrand, not recursive)
obs.layers.provenance.performedBy                    // EventIdBrand<"UserAccountCreated_v1">
```

### DraftEventChain Interaction

The `DraftEventChain` currently builds events with `ChainBacklinks<EReg, Tag>` which references `EReg["events"][Tag]["backlinks"]`. Since default-layer backlinks remain in that field, `DraftEventChain` requires NO changes for default-layer backlinks.

For layer backlinks in chains, there are two options:

**Option A (recommended): Layer backlinks are implicit from the registry.** The chain builder does not need to specify layer backlinks because they are defined at the registry level via `addBacklinkBulk()`. When the chain is executed and events are appended to the store, the store's append logic looks up the layer backlinks from the registry and stores them alongside the event.

**Option B: Explicit layer backlinks in chain nodes.** A new `layerBacklinks` field is added to the chain node definition. This is more flexible but adds complexity.

Option A is recommended because the primary use case (provenance) is handled by `addBacklinkBulk()` with `to: "all"` in `finalize()`, meaning every event automatically gets its provenance backlinks. The chain does not need to know about them.

For the `addBacklink()` per-event case (e.g., approval layer), the append logic also resolves these from the registry. The chain builder's `provide()` method can be extended to accept layer backlink IDs if needed.

### LineageEventFilter Interaction

The `LineageEventFilter` and its `tracesTo` field currently reference the full transitive closure, which is stored in `flat_ids`. Since `flat_ids` will only include default-layer ancestors, the `tracesTo` filter automatically becomes default-layer-only. No type changes needed.

A future extension could add a `layerTracesTo` field for filtering by layer backlinks, but this is out of scope for the initial implementation.

---

## Schema Graph Changes

The `EventRegistry.schemaGraph` (`Graph.Graph<string, string>`) currently stores edges with the backlink key name as the edge value. After this change, the edge value needs to carry layer information.

### Option A: Structured edge value

Change the graph's edge value type from `string` to a structured type:

```typescript
interface SchemaGraphEdge {
  readonly key: string           // backlink key name (e.g., "performedBy")
  readonly layer: string         // layer name (e.g., "provenance", "__default__")
  readonly description?: string  // optional documentation
}
```

The graph type becomes `Graph.Graph<string, SchemaGraphEdge>`.

### Option B: Encoded string edge value

Encode layer information into the edge string (e.g., `"provenance:performedBy"`). This is simpler but less structured.

**Recommendation**: Option A. The structured type enables typed filtering and is consistent with the rest of the design.

### Visualization Support

With structured edge values, visualization tools (Graphviz export, Mermaid export) can:
- Filter edges by layer (e.g., hide provenance to show domain-only topology)
- Color-code edges by layer
- Group edges by layer in legends

The existing `pnpm run export:graphviz` and `pnpm run export:mermaid` scripts in `packages/events/` should be updated to support a `--layers` flag or similar.

---

## Storage Design

### Postgres Schema

The existing `events` table schema:

```sql
CREATE TABLE events (
  id UUID PRIMARY KEY,
  sequence_number BIGINT GENERATED ALWAYS AS IDENTITY,
  tag TEXT NOT NULL,
  payload JSONB NOT NULL,
  backlinks JSONB NOT NULL,        -- Record<string, UUID>
  flat_ids JSONB NOT NULL,         -- UUID[]
  occurred_at TIMESTAMPTZ NOT NULL,
  synced_at TIMESTAMPTZ NOT NULL,
  is_replicated BOOLEAN NOT NULL DEFAULT FALSE,
  is_synced BOOLEAN NOT NULL DEFAULT FALSE
);
```

After this change, a new column is added:

```sql
ALTER TABLE events ADD COLUMN IF NOT EXISTS layer_backlinks JSONB NOT NULL DEFAULT '{}';
```

The `layer_backlinks` column structure:

```json
{
  "provenance": {
    "performedBy": "550e8400-e29b-41d4-a716-446655440000"
  },
  "approval": {
    "approvedOrg": "660e8400-e29b-41d4-a716-446655440001"
  }
}
```

Shape: `Record<LayerName, Record<BacklinkKey, UUID>>`.

The existing `backlinks` column continues to store only default-layer backlinks. Its shape is unchanged: `Record<BacklinkKey, UUID>`.

### flat_ids Computation

The `flat_ids` computation in `GraphEventStoreClientPostgres.ts` (lines ~1066-1113 in the current code) iterates over `Object.values(node.resolvedBacklinks)` to collect parent IDs and transitively merge their `flat_ids`. This continues to use only the `backlinks` field (default layer).

**No change is needed to the flat_ids computation logic.** Layer backlinks are stored in `layer_backlinks` and are not included in the transitive closure.

### Insert Path Changes

The chain append logic (around line 1116-1138) currently builds `encodedRows` with:

```typescript
{
  id: ids[i],
  tag: node.tag,
  payload: encodedPayload,
  occurred_at: occurredAt,
  synced_at: syncedAt,
  backlinks: JSON.stringify(node.resolvedBacklinks),
  flat_ids: JSON.stringify(flatIdsPerNode[i]),
}
```

After this change, it adds the `layer_backlinks` field:

```typescript
{
  id: ids[i],
  tag: node.tag,
  payload: encodedPayload,
  occurred_at: occurredAt,
  synced_at: syncedAt,
  backlinks: JSON.stringify(node.resolvedBacklinks),
  flat_ids: JSON.stringify(flatIdsPerNode[i]),
  layer_backlinks: JSON.stringify(resolveLayerBacklinks(eventRegistry, node.tag, /* resolved IDs */)),
}
```

The `resolveLayerBacklinks()` function:
1. Looks up the layer backlink definitions for the event tag from the (finalized) registry.
2. For bulk-applied layers (e.g., provenance), the backlink target is a tag. The resolved ID must come from the chain's input slots or from the user context provided at execution time.
3. Returns a `Record<LayerName, Record<BacklinkKey, UUID>>`.

**Key design decision**: For provenance specifically, the user ID is typically available from the command's `userData`. The append function needs to accept layer backlink IDs as a parameter:

```typescript
type LayerBacklinkIds = Record<string, Record<string, string>>
// e.g., { provenance: { performedBy: "user-uuid-here" } }
```

This is passed alongside the event chain when appending.

### Read Path Changes

The `toLiveEventNode()` function (line ~1565) currently builds `immediateBacklinkIds` and `ghostBacklinks` from `row.backlinks`. After this change, it also reads `row.layer_backlinks` and populates the `layers` property:

```typescript
return {
  id: row.id as any,
  tag,
  payload: Schema.decodeUnknownSync(...)(row.payload),
  sequenceNumber: row.sequence_number,
  occurredAt: row.occurred_at,
  syncedAt: row.synced_at,
  immediateBacklinkIds: immediateBacklinks as any,
  backlinks: ghostBacklinks,
  allAncestorsIds: row.flat_ids as ...,
  // NEW
  layers: row.layer_backlinks as any,
}
```

The `EntrySql` schema adds:

```typescript
layer_backlinks: Schema.optionalWith(
  Schema.Record({ key: Schema.String, value: Schema.Record({ key: Schema.String, value: Schema.UUID }) }),
  { default: () => ({}) }
),
```

The `SELECT` statements throughout the file need to include `layer_backlinks`:

```sql
SELECT id, tag, payload, backlinks, flat_ids, layer_backlinks, sequence_number, occurred_at, synced_at
FROM events
WHERE ...
```

---

## Migration Path

The migration is designed to be fully backwards-compatible and incremental.

### Phase 1: Add infrastructure (no behavior change)

1. Add `defineLayer()`, `addBacklink()`, `addBacklinkBulk()` to `EventRegistry`.
2. Add `finalize()` that returns `FinalizedEventRegistry`.
3. Add `layer_backlinks` column to the Postgres table (with `DEFAULT '{}'`).
4. Add `layers` property to `LiveEventNodeSingle` (defaults to `{}`).
5. Update `EntrySql` to read the new column.
6. Update `SELECT` statements to include `layer_backlinks`.

**Result**: Everything works exactly as before. No events have layer backlinks yet. The `finalize()` method is available but not required.

### Phase 2: Declare layers and apply provenance bulk

In `packages/events/src/events.ts`:

1. Add `.defineLayer("provenance", { description: "Who performed the action" })` to the registry chain.
2. At the end of the chain, call `.finalize()` with the provenance bulk rule:

```typescript
export const routeLabEventsRegistry = new EventRegistry()
  .defineGroups({ ... })
  .defineLayer("provenance", { description: "Who performed the action" })
  // ... all .add() calls with ONLY structural backlinks ...
  .finalize({
    layerBacklinks: [
      {
        layer: "provenance",
        to: "all",
        exclude: ["UserAccountCreated_v1"],
        backlinks: { performedBy: "UserAccountCreated_v1" },
      },
    ],
  })
```

**Result**: The registry now knows that every event (except `UserAccountCreated_v1`) has a `provenance.performedBy` backlink to `UserAccountCreated_v1`.

### Phase 3: Remove provenance from `.add()` backlinks

For each event, remove the `*By` backlink from the `backlinks` field. For example:

Before:
```typescript
.add("TerminalAdded_v1", {
  group: "Network",
  payload: S.Struct({ ... }),
  backlinks: {
    networkModel: "NetworkModelCreated_v1",
    addedBy: "UserAccountCreated_v1",       // <-- remove
  },
})
```

After:
```typescript
.add("TerminalAdded_v1", {
  group: "Network",
  payload: S.Struct({ ... }),
  backlinks: {
    networkModel: "NetworkModelCreated_v1",  // default layer only
  },
})
```

This can be done incrementally, one event group at a time. Each removal:
- Removes the backlink key from `GetFlattenedTransitive` for that event
- Removes the ghost node from the `backlinks` accessor
- Removes the user ID from `flat_ids` for that event's lineage
- The user ID is now accessible via `.layers.provenance.performedBy` instead

### Phase 4: Update consumers

- Update projectors that read `immediateBacklinkIds.*By` to read `layers.provenance.performedBy`.
- Update command handlers that set user backlinks to provide the user ID via the layer backlink mechanism.
- Update visualization scripts to use layer filtering.

### Phase 5: Backfill existing data (optional)

For events already in the database:
- A migration script reads each event's `backlinks`, identifies `*By` keys, moves them to `layer_backlinks.provenance`, and recomputes `flat_ids` without the provenance ancestors.
- This is optional -- old events with provenance in `backlinks` continue to work. The `flat_ids` for old events will still include provenance ancestors, but new events will not.

---

## Worked Example: RouteLab Events Migration

This section shows the complete `events.ts` structure after migration.

### Before (current state)

```typescript
export const routeLabEventsRegistry = new EventRegistry()
  .defineGroups({ ... })
  .add("UserAccountCreated_v1", {
    group: "Identity",
    payload: S.Struct({ email: EmailSchema, name: S.NonEmptyTrimmedString, authSystemId: S.NonEmptyTrimmedString }),
    backlinks: {},
  })
  .add("OrganizationCreated_v1", {
    group: "Identity",
    payload: S.Struct({ name: S.NonEmptyTrimmedString, authSystemId: S.NonEmptyTrimmedString }),
    backlinks: { creator: "UserAccountCreated_v1" },
  })
  .add("NetworkModelCreated_v1", {
    group: "Network",
    payload: S.Struct({ city: S.NonEmptyTrimmedString, country: S.NonEmptyTrimmedString }),
    backlinks: {
      organization: "OrganizationCreated_v1",
      createdBy: "UserAccountCreated_v1",         // provenance mixed in
    },
  })
  .add("TerminalAdded_v1", {
    group: "Network",
    payload: S.Struct({ nameEn: S.NonEmptyTrimmedString, ... }),
    backlinks: {
      networkModel: "NetworkModelCreated_v1",
      addedBy: "UserAccountCreated_v1",           // provenance mixed in
    },
  })
  // ... 217 more events, most with *By backlinks ...
```

### After (migrated state)

```typescript
export const routeLabEventsRegistry = new EventRegistry()
  .defineGroups({
    Identity: { label: "Identity", description: "Multi-tenant organizational structure and user accounts." },
    Network: { label: "Network Model", description: "Physical infrastructure of the transit network." },
    Planning: { label: "Planning", description: "Service definitions, schedules, and service-level targets." },
    ProjectManagement: { label: "Project Management", description: "Team coordination, role assignments, and project resources." },
    DataCollection: { label: "Data Collection", description: "Field survey modules and data collection workflows." },
    TrafficCounts: { label: "Traffic Counts", description: "Traffic counting infrastructure and observations." },
  })
  .defineLayer("provenance", {
    description: "Who performed the action. Every event (except root events) links to the UserAccountCreated_v1 of the user who caused it.",
  })

  // 1. Identity
  .add("UserAccountCreated_v1", {
    group: "Identity",
    payload: S.Struct({ email: EmailSchema, name: S.NonEmptyTrimmedString, authSystemId: S.NonEmptyTrimmedString }),
    backlinks: {},
  })
  .add("OrganizationCreated_v1", {
    group: "Identity",
    payload: S.Struct({ name: S.NonEmptyTrimmedString, authSystemId: S.NonEmptyTrimmedString }),
    backlinks: {},                                    // creator moved to provenance layer
  })

  // 2. Network Model
  .add("NetworkModelCreated_v1", {
    group: "Network",
    payload: S.Struct({ city: S.NonEmptyTrimmedString, country: S.NonEmptyTrimmedString }),
    backlinks: {
      organization: "OrganizationCreated_v1",         // structural only
    },
  })
  .add("TerminalAdded_v1", {
    group: "Network",
    payload: S.Struct({ nameEn: S.NonEmptyTrimmedString, ... }),
    backlinks: {
      networkModel: "NetworkModelCreated_v1",         // structural only
    },
  })
  // ... remaining events with structural-only backlinks ...

  // Seal the registry
  .finalize({
    layerBacklinks: [
      {
        layer: "provenance",
        to: "all",
        exclude: ["UserAccountCreated_v1"],
        backlinks: { performedBy: "UserAccountCreated_v1" },
      },
    ],
  })
```

### Consumer code changes

Before:
```typescript
const obs = yield* store.getById(obsId)
const userId = yield* obs.backlinks.recordedBy.id     // ghost traversal for provenance
```

After:
```typescript
const obs = yield* store.getById(obsId)
const userId = obs.layers.provenance.performedBy       // direct ID access, no ghost fetch
```

### Type-level changes

Before:
```typescript
type TerminalFlatIds = GetFlattenedTransitive<Events, "TerminalAdded_v1">
// {
//   networkModel: EventIdBrand<"NetworkModelCreated_v1">,
//   organization: EventIdBrand<"OrganizationCreated_v1">,
//   addedBy: EventIdBrand<"UserAccountCreated_v1">,
//   createdBy: EventIdBrand<"UserAccountCreated_v1">,
//   creator: EventIdBrand<"UserAccountCreated_v1">,
// }
```

After:
```typescript
type TerminalFlatIds = GetFlattenedTransitive<Events, "TerminalAdded_v1">
// {
//   networkModel: EventIdBrand<"NetworkModelCreated_v1">,
//   organization: EventIdBrand<"OrganizationCreated_v1">,
// }
// Clean! Only structural domain relationships.
```

---

## Relationship to Other Design Topics

### Protocols (Topic B)

Protocols are a higher-level pattern where events form a state machine (e.g., `Draft -> Published -> Archived`). When protocols are implemented:

- A protocol implicitly creates a layer with the protocol's name (e.g., `"assignment_lifecycle"`).
- Protocol transitions become backlinks on that layer with key `previousState`.
- The layer separates temporal ordering (protocol transitions) from structural relationships.

Layers provide the infrastructure that protocols will build on.

### Visualization (Topic C)

The event explorer / schema graph visualization uses layer metadata to:

- **Toggle layers on/off**: The default view shows only the default layer (structural topology). The user can toggle provenance, approval, and protocol layers.
- **Color-code edges**: Each layer gets a distinct color in the graph visualization.
- **Filter the schema graph**: The `schemaGraph` with `SchemaGraphEdge` values enables server-side filtering before sending the graph to the frontend.
- **Group clustering**: Domain groups (from `defineGroups()`) cluster nodes. Layer edges within and across clusters are rendered differently.

---

## Open Questions

### Q1. Exact syntax for backlink descriptions

Three options for the extended backlink syntax:

**A. Object syntax** (recommended):
```typescript
backlinks: {
  segment: { target: "TrafficCountSegmentCreated_v1", description: "..." },
}
```

**B. Tuple syntax**:
```typescript
backlinks: {
  segment: ["TrafficCountSegmentCreated_v1", "...description..."],
}
```

**C. Helper function**:
```typescript
backlinks: {
  segment: described("TrafficCountSegmentCreated_v1", "...description..."),
}
```

Object syntax (A) is the most explicit and IDE-friendly. Tuple syntax (B) is ambiguous with polymorphic backlinks (which are already arrays). Helper function (C) is clean but adds a dependency.

### Q2. Storage format for layer backlinks

**A. Separate column** (recommended): `layer_backlinks JSONB NOT NULL DEFAULT '{}'`
- Pro: Clean separation, no migration of existing data
- Pro: Can be indexed independently if needed
- Con: One more column to SELECT

**B. Same column with envelope**: `backlinks: { __default__: { ... }, provenance: { ... } }`
- Pro: Single column
- Con: Breaks existing code that reads `backlinks` as `Record<string, UUID>`
- Con: Requires migrating all existing data

**C. Metadata alongside each backlink**: `backlinks: { segment: { id: "...", layer: "__default__" }, performedBy: { id: "...", layer: "provenance" } }`
- Pro: Self-describing
- Con: Breaks existing code, requires migration

Separate column (A) is recommended for backwards compatibility.

### Q3. Composability of `addBacklinkBulk` selectors

Should `where` filters be composable (e.g., `inGroup: "Network" AND hasBacklinkTo: "OrganizationCreated_v1"`)?

For the initial implementation, a single `where` filter is sufficient. Multiple `addBacklinkBulk()` calls can achieve the same result. Composability can be added later if needed.

### Q4. Additional layer metadata

Should layers carry metadata beyond `description`?

Potential additions:
- `enforced: boolean` -- whether the layer backlinks are mandatory (runtime validation).
- `propagateToFlatIds: boolean` -- whether this layer's ancestors should be included in `flat_ids` (default: `false`). This could be useful for non-provenance layers that ARE structural but separated for organizational reasons.
- `color: string` -- visualization hint.

For the initial implementation, only `description` is needed. Additional metadata can be added to `LayerMetadata` later without breaking changes.

### Q5. Handling of `OrganizationCreated_v1.creator`

The event `OrganizationCreated_v1` has `backlinks: { creator: "UserAccountCreated_v1" }`. This is technically provenance (who created the organization). After migration, should this become a default-layer backlink (structural: the organization's founding user) or move to the provenance layer?

Recommendation: Move it to the provenance layer. An organization's identity is its own creation event, not its creator. The creator is provenance.

### Q6. Event sync implications

The mobile event sync protocol (`packages/event-sync-rpc`, `apps/event-sync-server`) sends events with backlinks. After this change, synced events need to carry `layer_backlinks` as well. The sync schema needs updating.

---

## Appendix: Affected Files

### Must change

| File | Change |
|---|---|
| `packages/graph-eventstore/src/EventRegistry.ts` | Add `defineLayer()`, `addBacklink()`, `addBacklinkBulk()`, `finalize()`. Add `DeclaredLayers` and `LayerBacklinksMap` type parameters. Add `FinalizedEventRegistry` class. |
| `packages/graph-eventstore/src/GraphNode.ts` | Add `layers` property to `LiveEventNodeSingle`. Add `GetLayerBacklinks` type. |
| `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` | Add `layer_backlinks` column. Update `EntrySql` schema. Update `toLiveEventNode()`. Update all `SELECT` statements. Update chain append to include layer backlinks. |
| `packages/events/src/events.ts` | Add `defineLayer("provenance", ...)`. Remove `*By` backlinks from `.add()` calls. Add `.finalize()` at the end. |

### Should change (consumers)

| File | Change |
|---|---|
| `packages/graph-eventstore/src/DraftEventChain.ts` | Optionally support layer backlink input slots. |
| `packages/graph-eventstore/src/LineageEventFilter.ts` | No immediate change; `tracesTo` already operates on `flat_ids` (default layer). |
| `packages/events/src/commands.ts` | Update commands that reference `*By` backlinks in `.withUserData()` to provide provenance layer IDs. |
| `apps/observer-write-api/` | Update command execution to pass provenance layer backlink IDs. |
| `apps/event-sync-server/` | Update sync protocol to include `layer_backlinks`. |
| `packages/event-sync-rpc/` | Update RPC schema for layer backlinks. |
| All projector apps | Update projectors that read `immediateBacklinkIds.*By` to use `layers.provenance.performedBy`. |
| `packages/events/` export scripts | Update Graphviz/Mermaid export to support layer filtering. |
