> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-04-07-event-explorer-visualization-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Explorer Visualization Design

**Date**: 2026-04-07
**Status:** proposed — apps/event-explorer never created
**App**: `apps/event-explorer`

---

## Table of Contents

1. [Overview](#1-overview)
2. [Problem Statement](#2-problem-statement)
3. [Relationship to Existing `apps/domain-docs`](#3-relationship-to-existing-appsdomain-docs)
4. [Design Decisions](#4-design-decisions)
5. [Data Extraction Layer](#5-data-extraction-layer)
6. [V1 Features](#6-v1-features)
7. [Custom React Flow Node Component](#7-custom-react-flow-node-component)
8. [Edge Styling](#8-edge-styling)
9. [Layout Strategy](#9-layout-strategy)
10. [State Management](#10-state-management)
11. [URL State](#11-url-state)
12. [Project Structure](#12-project-structure)
13. [Dependencies](#13-dependencies)
14. [Implementation Phases](#14-implementation-phases)
15. [Runtime Phase (Future)](#15-runtime-phase-future)
16. [Relationship to Planned Backlink Layers and Protocols](#16-relationship-to-planned-backlink-layers-and-protocols)
17. [Open Questions](#17-open-questions)

---

## 1. Overview

The Event Explorer is a standalone interactive visualization tool for the RouteLab `EventRegistry` schema graph. It renders the DAG of event types and their backlink relationships as an interactive, filterable graph, enabling developers and domain experts to navigate and understand the RouteLab event model.

The registry currently defines 221 event types across 6 groups (Identity, Network, Planning, ProjectManagement, DataCollection, TrafficCounts), connected by backlink relationships that form a directed acyclic graph. With planned backlink layers (Topic A) and protocols (Topic B), the graph will gain multiple edge types (structural, provenance, protocol transitions, approval gates) and additional event groupings that need visual representation. The explorer is designed to accommodate these additions from the start.

### Goals

- Replace the static Graphviz/Mermaid export scripts (`pnpm run export:graphviz`, `pnpm run export:mermaid` in `packages/events`) with an interactive tool.
- Provide focus-cone navigation so developers can answer "what does this event depend on?" and "what depends on this event?" without scanning the full 221-node graph.
- Support layer-based edge filtering so that provenance edges (e.g., `performedBy`, `addedBy`, `createdBy`) can be hidden to reduce visual clutter and eliminate the "star pattern" around `UserAccountCreated_v1`.
- Present rich event metadata (group, description, payload schema, backlinks, downstream dependents) in a detail sidebar.
- Be forward-compatible with live event store inspection in a future phase.

---

## 2. Problem Statement

### Current State

The existing export scripts in `packages/events` produce static output:

- `pnpm run export:graphviz` -- generates DOT-format text, viewed in external Graphviz tools.
- `pnpm run export:mermaid` -- generates Mermaid flowchart markup, viewed in Markdown renderers or Mermaid Live.

Both reference an older `buildEventGraph()` helper and the `TrafficCountZoneRegistry`, not the current `routeLabEventsRegistry` with all 221 events. Neither supports interactive exploration.

Additionally, there is a prototype at `apps/domain-docs` (package `domain-docs`) that uses React Flow v11 (`reactflow` package), ELKjs, and imports from `@routelab/events`. It implements a minimal transformer and a basic `EventNode` component, but has no filtering, no focus cones, no layer awareness, no detail sidebar, and no URL persistence. It uses the older `reactflow` package (v11) rather than the current `@xyflow/react` (v12+).

### Problems with the Current State

1. **No interactivity** -- Static exports cannot be panned, zoomed, filtered, or clicked for detail.
2. **No filtering** -- At 221 nodes, the full graph is unreadable. There is no way to focus on a subgraph.
3. **Star pattern clutter** -- `UserAccountCreated_v1` has over 100 incoming backlink edges (`addedBy`, `createdBy`, `changedBy`, etc.), creating a visual supernova that obscures all other structure.
4. **No metadata access** -- Static exports show only node names and edge labels. Payload schemas, descriptions, and group context are lost.
5. **Stale references** -- The Mermaid export script references `TrafficCountZoneRegistry` and `buildEventGraph()`, which are not the current canonical registry.
6. **No forward compatibility** -- No accommodation for planned backlink layers, protocols, or runtime event inspection.

---

## 3. Relationship to Existing `apps/domain-docs`

The `apps/domain-docs` app is a prototype that demonstrates the feasibility of the approach (React Flow + ELKjs + direct registry import). The Event Explorer supersedes it entirely:

| Aspect | `apps/domain-docs` (Existing) | `apps/event-explorer` (Proposed) |
|--------|-------------------------------|----------------------------------|
| React Flow version | `reactflow` v11 | `@xyflow/react` v12+ |
| Registry import | `@routelab/events` (full) | `@routelab/events` (full) |
| Transformer | Minimal, untyped (`any`) | Typed `ExplorerNode` / `ExplorerEdge` with layer + protocol metadata |
| Layout | Basic ELKjs layered | ELKjs layered with hierarchical group support, configurable options |
| Node component | Basic card (tag, group, description) | Rich card with group badge, protocol badge, backlink/dependent counts, visual states |
| Edge styling | Uniform animated gray | Layer-aware styling (solid, dotted, dashed, colored per layer) |
| Focus cone | None | Upstream/downstream/both with depth control |
| Layer toggle | None | Show/hide edges by layer (structural, provenance, protocol, etc.) |
| Omit tags | None | Hide hub nodes (auto-suggested by degree) |
| Search | None | Fuzzy search with viewport centering and optional focus-cone activation |
| Detail sidebar | None | Full event metadata: tag, group, description, payload schema tree, backlinks by layer, downstream dependents |
| URL state | None | Filter state persisted in query string for bookmarking/sharing |
| Tailwind | None (inline styles) | Tailwind CSS v4 |

**Migration plan**: Once `apps/event-explorer` reaches feature parity with the existing prototype (basic graph rendering), `apps/domain-docs` can be removed. The export scripts in `packages/events/scripts/` may also be retired since the explorer subsumes their functionality.

---

## 4. Design Decisions

### 4.1 Standalone App

The explorer lives at `apps/event-explorer` in the monorepo. It is a standalone Vite + React application with its own build setup, following the same pattern as other monorepo apps (`apps/domain-docs`, `apps/landing-page`, etc.).

**Rationale**: A standalone app keeps the visualization concern separate from the core event/command packages. It has its own dev server, can be deployed independently (as a static site or internal tool), and does not bloat the build of other apps.

### 4.2 Direct Registry Import

The app imports the `routeLabEventsRegistry` directly from `@routelab/events` rather than consuming a pre-built JSON artifact. This means:

- The graph data is always up-to-date with the registry source code.
- No separate build step or CI artifact to extract and maintain.
- The app's Vite build pulls in `@routelab/events` and its transitive dependency `graph-eventstore` (both workspace packages).
- The app has access to the full Effect `Schema` AST for rendering payload types in the detail sidebar.
- The app has access to `registry.schemaGraph` (an Effect `Graph.Graph<string, string>`) for computing adjacency and focus cones.

**Trade-off**: The app's development build depends on the full `packages/events` dependency chain, including `effect` and `effect-schema-geojson`. This is acceptable for a developer tool; it is not shipped to end-users as a production bundle.

### 4.3 Tech Stack

| Layer | Choice | Rationale |
|-------|--------|-----------|
| Bundler | Vite 7.x | Standard across the monorepo; fast HMR for interactive development |
| UI framework | React 19.x | Standard across the monorepo |
| Graph canvas | `@xyflow/react` v12.x | Interactive graph canvas with custom node types, pan/zoom, handles/edges, sub-flows. Upgrade from `reactflow` v11 used in `domain-docs` |
| Layout engine | `elkjs` 0.11.x | Layered DAG layout algorithm, runs client-side via Web Worker, optimized for hierarchical directed graphs. Already a dependency of `domain-docs` |
| Styling | Tailwind CSS v4.x | Utility-first styling consistent with `apps/react-tanstarter` and the design system |
| TypeScript | 5.9.x | Standard across the monorepo |

### 4.4 Architecture: Design-Time First, Runtime-Ready

The app is designed with two phases in mind:

**Phase 1 (Design-time -- v1)**: Visualizes the schema graph from the `EventRegistry`. Shows event types, their backlink relationships, groups, layers, and protocols. No running server needed -- it is a static visualization of the domain model definition.

**Phase 2 (Runtime -- future)**: Connects to a live event store to visualize actual event instances. Click a specific project, see all events in its causal cone, trace provenance chains. Requires a running event store connection (likely via the mesh gateway GraphQL API).

The architecture abstracts the data source behind a `DataProvider` interface so that switching from registry schema data to live event store queries is a matter of swapping the provider implementation, not rewriting the UI:

```typescript
// Data provider abstraction
interface GraphDataProvider {
  // Returns all nodes and edges for the current view
  getGraphData(): Promise<{ nodes: ExplorerNode[]; edges: ExplorerEdge[] }>
  // Returns the upstream/downstream cone of a node
  getCone(
    nodeId: string,
    direction: "upstream" | "downstream" | "both",
    depth: number
  ): Promise<{ nodes: ExplorerNode[]; edges: ExplorerEdge[] }>
  // Returns detail metadata for a single node
  getNodeDetail(nodeId: string): Promise<NodeDetail>
}

// Phase 1 implementation
class SchemaDataProvider implements GraphDataProvider {
  constructor(private registry: EventRegistry) {}
  // Reads from registry.schemaGraph and registry.events
}

// Phase 2 implementation (future)
class LiveDataProvider implements GraphDataProvider {
  constructor(private graphqlEndpoint: string) {}
  // Queries the event store via GraphQL
}
```

### 4.5 React Flow v12 Migration

The existing `domain-docs` prototype uses the legacy `reactflow` v11 package. The Event Explorer uses `@xyflow/react` v12, which has the following relevant changes:

- Package name changed from `reactflow` to `@xyflow/react`.
- `useNodesState` / `useEdgesState` replaced by `useReactFlow()` hook and controlled state patterns.
- Node and edge types are generic-typed: `Node<ExplorerNodeData>`, `Edge<ExplorerEdgeData>`.
- Sub-flows (group nodes) use the `parentId` field on child nodes rather than a separate API.
- Edge labels can be rendered as custom React components via the `edgeTypes` API.
- The `Panel` component moved to `@xyflow/react` (same API).

---

## 5. Data Extraction Layer

A `transformer.ts` module converts the `EventRegistry` into React Flow-compatible data structures. This replaces and extends the minimal transformer in `apps/domain-docs/src/transformer.ts`.

### 5.1 Data Types

```typescript
// Node data passed to the custom EventNode component
interface ExplorerNodeData {
  tag: string                // e.g., "TerminalAdded_v1"
  group: string              // e.g., "Network"
  groupLabel: string         // e.g., "Network Model" (from registry group metadata)
  description: string        // Event-level description
  payloadSchemaAst: unknown  // Effect Schema AST for the payload (rendered in detail sidebar)
  backlinkCount: number      // Number of outgoing backlink edges
  dependentCount: number     // Number of events that backlink to this one
  isRootEvent: boolean       // True if backlinks is empty (e.g., UserAccountCreated_v1)
  // Layer and protocol metadata (for future use with Topic A/B)
  layerBacklinks: Record<string, Record<string, string>>  // layer -> key -> target tag
  protocolName?: string      // Protocol name if this event is part of a protocol
  isEntryEvent?: boolean     // True if this is a protocol entry event
  isTransitionEvent?: boolean // True if this is a protocol transition event
}

// React Flow node with typed data
type ExplorerNode = Node<ExplorerNodeData, "eventNode" | "groupNode">

// Edge data passed to edge rendering
interface ExplorerEdgeData {
  backlinkKey: string        // e.g., "addedBy", "terminal", "zone"
  layer: string              // Which layer this edge belongs to ("default", "provenance", etc.)
  description?: string       // Optional edge description
  isPolymorphic: boolean     // True if backlink targets a union type
}

// React Flow edge with typed data
type ExplorerEdge = Edge<ExplorerEdgeData>
```

### 5.2 Transformer Implementation

The transformer walks `registry.schemaGraph` (an `Effect.Graph.Graph<string, string>`) to extract all nodes and edges:

```typescript
import { Graph } from "effect"
import { EventRegistry } from "graph-eventstore"
import type { ExplorerNode, ExplorerEdge, ExplorerNodeData, ExplorerEdgeData } from "./types"

export function registryToExplorerGraph(
  registry: EventRegistry<any, any>
): { nodes: ExplorerNode[]; edges: ExplorerEdge[] } {
  const graph = registry.schemaGraph
  const nodes: ExplorerNode[] = []
  const edges: ExplorerEdge[] = []

  // Build reverse lookup: tag -> NodeIndex
  const tagToIndex = new Map<string, number>()
  graph.nodes.forEach((tag, index) => tagToIndex.set(tag, index))

  // Build dependent count map: tag -> count of events that reference it
  const dependentCounts = new Map<string, number>()
  graph.edges.forEach((edge) => {
    const targetTag = graph.nodes.get(edge.target)
    if (targetTag) {
      dependentCounts.set(targetTag, (dependentCounts.get(targetTag) ?? 0) + 1)
    }
  })

  // 1. Create nodes
  graph.nodes.forEach((tag, nodeIndex) => {
    const eventDef = registry.events[tag]
    const outgoingEdgeIndices = graph.adjacency.get(nodeIndex) ?? []

    nodes.push({
      id: tag,  // Use tag as ID (unique, stable, human-readable)
      type: "eventNode",
      data: {
        tag,
        group: eventDef?.group ?? "Unknown",
        groupLabel: registry.groups[eventDef?.group]?.label ?? eventDef?.group ?? "Unknown",
        description: eventDef?.description ?? "",
        payloadSchemaAst: eventDef?.payload?.ast,
        backlinkCount: outgoingEdgeIndices.length,
        dependentCount: dependentCounts.get(tag) ?? 0,
        isRootEvent: outgoingEdgeIndices.length === 0,
        layerBacklinks: { default: eventDef?.backlinks ?? {} },
        // Protocol fields populated when protocol metadata is available
      },
      position: { x: 0, y: 0 },  // ELKjs will compute actual positions
    })
  })

  // 2. Create edges
  graph.edges.forEach((edge, edgeIndex) => {
    const sourceTag = graph.nodes.get(edge.source)
    const targetTag = graph.nodes.get(edge.target)
    if (!sourceTag || !targetTag) return

    const backlinkKey = edge.data
    const layer = classifyEdgeLayer(backlinkKey)

    edges.push({
      id: `e-${edgeIndex}`,
      source: sourceTag,
      target: targetTag,
      type: "explorerEdge",  // Custom edge component
      data: {
        backlinkKey,
        layer,
        isPolymorphic: false,  // Set true when backlink target is a union type
      },
    })
  })

  return { nodes, edges }
}
```

### 5.3 Edge Layer Classification

Until backlink layers (Topic A) are implemented in the registry, the transformer infers layers from backlink key naming conventions:

```typescript
// Provenance backlink keys (actor references)
const PROVENANCE_KEYS = new Set([
  "addedBy", "createdBy", "changedBy", "correctedBy", "invalidatedBy",
  "retractedBy", "designatedBy", "enabledBy", "updatedBy", "archivedBy",
  "unarchivedBy", "retiredBy", "removedBy", "cancelledBy", "publishedBy",
  "unpublishedBy", "assignedBy", "revokedBy", "completedBy", "pausedBy",
  "resumedBy", "startedBy", "approvedBy", "rejectedBy", "resolvedBy",
  "flaggedBy", "reviewedBy", "importedBy", "linkedBy", "attachedBy",
  "detachedBy", "discardedBy", "markedBy",
  // Common backlink keys referencing UserAccountCreated_v1 or OrganizationMemberJoined_v1
  "creator", "performer",
])

function classifyEdgeLayer(backlinkKey: string): string {
  if (PROVENANCE_KEYS.has(backlinkKey)) return "provenance"
  if (backlinkKey === "previousState") return "protocol"
  return "structural"
}
```

When backlink layers are added to the registry (Topic A), this heuristic is replaced by direct layer metadata lookup.

### 5.4 Cone Computation

Focus cones are computed by traversing the Effect Graph's `adjacency` and `reverseAdjacency` maps:

```typescript
import { Graph } from "effect"

type ConeDirection = "upstream" | "downstream" | "both"

/**
 * Computes the set of tags reachable from a focus tag within a given depth.
 *
 * - "upstream" follows outgoing edges (backlinks) from the focus node
 *   toward its ancestors (the events it depends on).
 * - "downstream" follows incoming edges (reverse adjacency) from the focus
 *   node toward its dependents (events that depend on it).
 * - "both" computes the union of upstream and downstream.
 */
function computeCone(
  graph: Graph.Graph<string, string>,
  focusTag: string,
  direction: ConeDirection,
  maxDepth: number
): Set<string> {
  const tagToIndex = new Map<string, number>()
  graph.nodes.forEach((tag, index) => tagToIndex.set(tag, index))

  const focusIndex = tagToIndex.get(focusTag)
  if (focusIndex === undefined) return new Set()

  const visited = new Set<number>()
  const queue: Array<{ index: number; depth: number }> = [
    { index: focusIndex, depth: 0 },
  ]

  while (queue.length > 0) {
    const { index, depth } = queue.shift()!
    if (visited.has(index)) continue
    visited.add(index)
    if (depth >= maxDepth) continue

    const neighbors: number[] = []

    if (direction === "upstream" || direction === "both") {
      // Outgoing edges (backlinks: this event -> its parents)
      const outEdgeIndices = graph.adjacency.get(index) ?? []
      for (const edgeIdx of outEdgeIndices) {
        const edge = graph.edges.get(edgeIdx)
        if (edge) neighbors.push(edge.target)
      }
    }

    if (direction === "downstream" || direction === "both") {
      // Incoming edges (reverse adjacency: events that point to this one)
      const inEdgeIndices = graph.reverseAdjacency.get(index) ?? []
      for (const edgeIdx of inEdgeIndices) {
        const edge = graph.edges.get(edgeIdx)
        if (edge) neighbors.push(edge.source)
      }
    }

    for (const neighborIndex of neighbors) {
      if (!visited.has(neighborIndex)) {
        queue.push({ index: neighborIndex, depth: depth + 1 })
      }
    }
  }

  const result = new Set<string>()
  for (const index of visited) {
    const tag = graph.nodes.get(index)
    if (tag) result.add(tag)
  }
  return result
}
```

### 5.5 Schema AST Rendering

The detail sidebar renders Effect Schema payload types as a structured tree. This uses the Schema AST rather than attempting to stringify the Schema itself:

```typescript
import * as AST from "effect/SchemaAST"  // or equivalent

/**
 * Recursively walks the Effect Schema AST and produces a renderable tree
 * of field names, types, optionality, and constraints.
 *
 * Example output for TerminalAdded_v1 payload:
 *
 *   nameEn: NonEmptyTrimmedString (required)
 *   nameLocal: NonEmptyTrimmedString (optional)
 *   geom: MultiPolygon (required)
 *   confirmationStatus: "unconfirmed" | "tentative" | "confirmed" (required)
 *   evidence: Union<manual | note | citation | file | survey_based> (required)
 */
function schemaAstToTree(ast: AST.AST): SchemaTreeNode { /* ... */ }
```

The rendering supports:
- `Struct` fields with their names, types, and optionality
- `Literal` types as quoted string unions
- `Union` types as discriminated variants
- `Array` and `NonEmptyArray` as list types
- `Number` with constraints (int, positive, between, nonNegative)
- `String` with patterns (email, URL, hex color)
- Nested structs (recursive rendering)
- `optional()` annotations

---

## 6. V1 Features

### 6.1 Focus Cone

Click an event type node to see only its upstream (what it depends on) or downstream (what depends on it) causal cone.

**Behavior**:

- **Upstream**: Follow backlink edges forward from the focus node toward its ancestors. Answers: "What does this event require to exist?"
- **Downstream**: Follow reverse adjacency from the focus node toward its dependents. Answers: "What events depend on this one?"
- **Both**: Union of upstream and downstream. Shows the full local causal context.

**Implementation**: Uses the `computeCone()` function described in Section 5.4. The visible node and edge sets are filtered to the cone. ELKjs re-computes positions for the visible subset only.

**Controls**:

- A `FocusConeControls` component appears when a node is selected.
- Direction selector: "Upstream" / "Downstream" / "Both" toggle group.
- Depth slider: Integer from 1 to 10 (default 3).
- "Clear focus" button to return to the full graph.
- The focus tag and parameters are encoded in the URL (Section 11).

**Visual feedback**:

- Nodes inside the cone render at full opacity.
- Nodes outside the cone (if any are still visible in a "dim" mode) render at reduced opacity (20%) with desaturated colors.
- The focus node itself has a highlighted border (e.g., ring-2 ring-blue-500).

### 6.2 Group Clustering

Events are visually grouped by their `EventRegistry` group. The registry defines 6 groups:

| Group Key | Label | Color (Suggested) |
|-----------|-------|-------------------|
| `Identity` | Identity | blue-500 |
| `Network` | Network Model | green-600 |
| `Planning` | Planning | amber-500 |
| `ProjectManagement` | Project Management | purple-500 |
| `DataCollection` | Data Collection | teal-500 |
| `TrafficCounts` | Traffic Counts | rose-500 |

**Implementation using React Flow Sub-flows**:

- Each group is represented by a parent node of type `"groupNode"` with a label and background color.
- Event nodes within the group set `parentId` to the group node ID.
- ELKjs is configured with hierarchical layout, treating group nodes as compound nodes containing their children.
- Groups can be collapsed to show just the group name and aggregate edge counts (e.g., "Network Model -- 42 events, 12 external edges").

**ELKjs hierarchical layout configuration**:

```typescript
const elkGraph = {
  id: "root",
  layoutOptions: {
    "elk.algorithm": "layered",
    "elk.direction": "DOWN",
    "elk.hierarchyHandling": "INCLUDE_CHILDREN",
  },
  children: groups.map((group) => ({
    id: `group-${group.key}`,
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.padding": "[top=40,left=20,bottom=20,right=20]",
    },
    children: group.eventNodes.map((node) => ({
      id: node.id,
      width: 240,
      height: 110,
    })),
  })),
  edges: allEdges.map((e) => ({
    id: e.id,
    sources: [e.source],
    targets: [e.target],
  })),
}
```

**Group legend**: A `GroupLegend` component in the toolbar shows color swatches and labels for each group. Clicking a group in the legend toggles its collapse state.

### 6.3 Layer Toggle

Show/hide edges by their layer. Until backlink layers (Topic A) are implemented in the registry, layers are inferred from backlink key naming conventions (Section 5.3).

**Initial layers**:

| Layer | Description | Default Visibility | Edge Count (Approx.) |
|-------|-------------|-------------------|---------------------|
| `structural` | Domain relationships (zone, terminal, trip, project, etc.) | Visible | ~120 |
| `provenance` | Actor references (addedBy, createdBy, changedBy, etc.) | Hidden | ~200+ |
| `protocol` | Protocol transitions (previousState) | Visible | 0 (until protocols are added) |

**Behavior**:

- A `FilterToolbar` component contains a checkbox for each layer.
- The `structural` layer is always shown (checkbox disabled, permanently checked).
- When a layer is hidden, all edges belonging to that layer are removed from the React Flow edge set AND from the ELKjs input. This means the layout re-computes without those edges, producing a cleaner arrangement.
- Layer visibility state is encoded in the URL.

**Why this is critical**: With 221 events and ~200+ provenance edges all converging on `UserAccountCreated_v1`, the full graph is a visual starburst. Hiding the provenance layer immediately transforms the graph from unreadable to navigable. This single feature provides the largest improvement in usability.

### 6.4 Protocol Highlighting

When protocols (Topic B) are added to the registry, protocol events receive special visual treatment:

**Visual indicators**:

- Protocol events share a colored left-border or badge matching the protocol.
- Entry events (defined via `.event()`) have a "play" icon or a filled circle indicator.
- Transition events (defined via `.transition()`) have a directional arrow indicator.
- Transition edges (the `previousState` backlinks on the protocol layer) are rendered as dashed lines with a color matching the protocol.

**Interaction**:

- Clicking a protocol badge in a node highlights the full lifecycle path: entry event, all transitions, and terminal states.
- A protocol filter in the toolbar lists all protocols by name. Selecting a protocol activates a focus-cone-like view showing only that protocol's events and their structural dependencies.

**Implementation**: Protocol metadata is extracted from the registry during transformation. Since protocols are not yet implemented, the transformer stubs this out:

```typescript
// Future: Extract from registry.protocols (Topic B)
protocolName: undefined,
isEntryEvent: false,
isTransitionEvent: false,
```

The UI components (badges, highlights, filter) are built but render nothing until protocol metadata is populated.

### 6.5 Omit Tags

Hide specific "hub" nodes that clutter the graph.

**The UserAccountCreated_v1 problem**: This single root event has over 100 downstream dependents (every event with an actor backlink references it). Even with provenance edges hidden, it appears as a hub in the structural graph because events like `OrganizationCreated_v1` and `NetworkModelCreated_v1` also reference it via structural backlinks (`creator`).

**Behavior**:

- An "Omit tags" input in the `FilterToolbar` allows selecting tags to hide.
- When a tag is omitted, its node AND all edges to/from it are removed from the graph.
- ELKjs re-computes the layout without the omitted nodes.
- Omitted tags are encoded in the URL.

**Auto-suggestion**: The UI computes node degree (total edge count) and suggests the top N highest-degree nodes as default omit candidates. For the current registry, this would be:

1. `UserAccountCreated_v1` -- degree ~220+ (referenced by nearly every event)
2. `OrganizationCreated_v1` -- degree ~20+
3. `ProjectCreated_v1` -- degree ~30+

**Implementation**: A multi-select dropdown or tag input. Typing filters event tags with fuzzy matching. A "Suggested" section lists high-degree nodes. The default omit set is `["UserAccountCreated_v1"]`.

### 6.6 Search

Find an event type by name with fuzzy matching.

**Behavior**:

- A search input in the top bar (or activated by Cmd+K / Ctrl+K keyboard shortcut).
- As the user types, a dropdown shows matching event tags, sorted by relevance.
- Matching is case-insensitive and supports partial matches (e.g., "terminal" matches `TerminalAdded_v1`, `TerminalCorrected_v1`, etc.).
- Selecting a search result:
  1. Centers the viewport on the matched node (using React Flow's `fitView` or `setCenter`).
  2. Highlights the node with a focus ring.
  3. Opens the detail sidebar for that node.
  4. Optionally activates a focus cone around it (configurable in preferences).

**Implementation**: No external fuzzy search library is needed for 221 items. A simple `includes()` filter on `tag.toLowerCase()` is sufficient. If needed, a weighted scoring function can prefer prefix matches over substring matches.

### 6.7 Detail Sidebar

Click a node to see detailed information in a slide-out sidebar panel on the right side of the viewport.

**Sidebar sections**:

1. **Header**
   - Event tag in monospace font (e.g., `TerminalAdded_v1`)
   - Version badge (e.g., `v1`)
   - Group badge with color (e.g., "Network Model" in green)
   - Protocol badge (if applicable)

2. **Description**
   - Full description text from the registry
   - Falls back to "No description provided." if empty

3. **Payload Schema**
   - Rendered as a structured tree from the Effect Schema AST
   - Each field shows: name, type, optionality, constraints
   - Nested structs expand/collapse
   - Union types show all variants
   - Example rendering for `TerminalAdded_v1`:
     ```
     nameEn: NonEmptyTrimmedString
     nameLocal: NonEmptyTrimmedString (optional)
     geom: MultiPolygon
     confirmationStatus: "unconfirmed" | "tentative" | "confirmed"
     evidence: Union
       - { type: "manual" }
       - { type: "note", value: NonEmptyTrimmedString }
       - { type: "citation", url: URL }
       - { type: "file", fileRef: NonEmptyTrimmedString }
       - { type: "survey_based" }
     ```

4. **Backlinks (Outgoing)**
   - Organized by layer (structural, provenance, protocol)
   - Each backlink shows:
     - Key name (e.g., `networkModel`)
     - Target event tag (e.g., `NetworkModelCreated_v1`) as a clickable link
     - Layer indicator
   - Clicking a target tag navigates to that node (centers viewport, opens sidebar)

5. **Downstream Dependents (Incoming)**
   - List of events that have a backlink pointing to this event type
   - Each entry shows: dependent event tag, backlink key name, layer
   - Sorted by group, then alphabetically
   - Clickable to navigate

6. **Statistics** (counts only in v1; enriched in runtime phase)
   - Number of outgoing backlinks
   - Number of downstream dependents
   - Number of unique groups that depend on this event
   - Node degree (total edges)

**Implementation**: A `DetailSidebar` component rendered conditionally when `selectedNode` is non-null. Uses Tailwind for layout. Closes on Escape key or clicking outside. Width: 400px. Scrollable content area.

---

## 7. Custom React Flow Node Component

A custom `EventNode` component renders each event type as a card. This replaces the minimal component in `apps/domain-docs/src/EventNode.tsx`.

### 7.1 Visual Design

```
+-------------------------------------------+
|  [Network Model]          [ProtocolName]   |
|                                            |
|  TerminalAdded_v1                          |
|                                            |
|  A terminal was added to the network       |
|  model...                                  |
|                                            |
|  Backlinks: 2       Dependents: 5          |
+-------------------------------------------+
```

### 7.2 Component Structure

```typescript
import { memo } from "react"
import { Handle, Position, type NodeProps } from "@xyflow/react"
import type { ExplorerNodeData } from "../types"

export const EventNode = memo(({ data, selected }: NodeProps<ExplorerNodeData>) => {
  const groupColor = GROUP_COLORS[data.group] ?? "bg-slate-100 text-slate-600"

  return (
    <div
      className={cn(
        "px-4 py-3 rounded-lg border-2 min-w-[220px] max-w-[280px] shadow-sm",
        "bg-white",
        selected ? "border-blue-500 ring-2 ring-blue-200" : "border-slate-200",
        data.isRootEvent && "border-l-4 border-l-amber-400",
      )}
    >
      <Handle type="target" position={Position.Top} className="w-2 h-2 bg-slate-400" />

      {/* Header: group badge + optional protocol badge */}
      <div className="flex items-center justify-between mb-1.5">
        <span className={cn("text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded", groupColor)}>
          {data.groupLabel}
        </span>
        {data.protocolName && (
          <ProtocolBadge name={data.protocolName} isEntry={data.isEntryEvent} />
        )}
      </div>

      {/* Event tag */}
      <div className="text-sm font-mono font-bold text-slate-800 break-all leading-tight">
        {data.tag}
      </div>

      {/* Description (truncated) */}
      {data.description && (
        <div className="mt-1.5 text-[11px] text-slate-500 leading-relaxed line-clamp-2">
          {data.description}
        </div>
      )}

      {/* Footer: counts */}
      <div className="mt-2 flex items-center gap-3 text-[10px] text-slate-400">
        <span>Backlinks: {data.backlinkCount}</span>
        <span>Dependents: {data.dependentCount}</span>
      </div>

      <Handle type="source" position={Position.Bottom} className="w-2 h-2 bg-blue-500" />
    </div>
  )
})
```

### 7.3 Visual States

| State | Appearance |
|-------|-----------|
| Default | White background, slate-200 border |
| Selected (sidebar open) | Blue-500 border, blue-200 ring |
| Highlighted (search match) | Pulsing blue ring animation |
| Dimmed (outside focus cone) | Opacity 20%, grayscale filter |
| Root event | Left border accent (amber-400) |
| Protocol entry | Protocol badge with filled circle |
| Protocol transition | Protocol badge with arrow icon |

### 7.4 Group Colors

```typescript
const GROUP_COLORS: Record<string, string> = {
  Identity:          "bg-blue-100 text-blue-700",
  Network:           "bg-green-100 text-green-700",
  Planning:          "bg-amber-100 text-amber-700",
  ProjectManagement: "bg-purple-100 text-purple-700",
  DataCollection:    "bg-teal-100 text-teal-700",
  TrafficCounts:     "bg-rose-100 text-rose-700",
}
```

---

## 8. Edge Styling

Edges are styled based on their layer classification. A custom `ExplorerEdge` component handles layer-specific rendering.

### 8.1 Layer Styles

| Layer | Stroke Style | Stroke Color | Width | Animated |
|-------|-------------|--------------|-------|----------|
| `structural` | Solid | `slate-400` (#94a3b8) | 2px | No |
| `provenance` | Dotted (strokeDasharray: "4 4") | `slate-300` (#cbd5e1) | 1.5px | No |
| `protocol` | Dashed (strokeDasharray: "8 4") | Protocol color | 2px | Yes (optional) |

### 8.2 Edge Labels

- Each edge can display a label with the backlink key name (e.g., "terminal", "addedBy").
- Labels use a small font size (10px), slate color, and a semi-transparent white background for readability over edges.
- Labels can be toggled on/off globally via a checkbox in the `FilterToolbar` to reduce visual noise.
- When labels are off, hovering an edge shows a tooltip with the backlink key.

### 8.3 Edge Interaction

- Hovering an edge highlights it (increased width and opacity) and shows the backlink key in a tooltip.
- Clicking an edge selects both the source and target nodes in the detail sidebar (shows the relationship context).
- Animated edges (optional) show a small dot moving along the edge path to indicate causal flow direction (from source to target, i.e., from child event to parent event via backlink).

---

## 9. Layout Strategy

### 9.1 ELKjs Configuration

The primary layout algorithm is ELKjs's `layered` algorithm, which is designed for directed acyclic graphs:

```typescript
const DEFAULT_LAYOUT_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.direction": "DOWN",                     // Root events at top, leaf events at bottom
  "elk.spacing.nodeNode": "80",                // Horizontal spacing between sibling nodes
  "elk.layered.spacing.nodeNodeBetweenLayers": "100",  // Vertical spacing between layers
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",  // Minimize edge crossings
  "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",     // Optimize node placement
  "elk.hierarchyHandling": "INCLUDE_CHILDREN",  // Enable compound nodes (groups)
  "elk.layered.mergeEdges": "true",             // Merge parallel edges for cleaner layout
}
```

**Node dimensions**: Each event node is 240px wide and 110px tall. Group container nodes have padding of `[top=40,left=20,bottom=20,right=20]` to accommodate the group label.

### 9.2 Layout Computation

Layout is computed asynchronously (ELKjs is CPU-bound) in a dedicated module:

```typescript
import ELK from "elkjs/lib/elk.bundled.js"

const elk = new ELK()

export async function computeLayout(
  nodes: ExplorerNode[],
  edges: ExplorerEdge[],
  options?: {
    groups?: boolean       // Enable group clustering (default: true)
    direction?: "DOWN" | "RIGHT"  // Layout direction (default: DOWN)
  }
): Promise<{ nodes: ExplorerNode[]; edges: ExplorerEdge[] }> {
  // Build ELKjs graph structure
  // If groups enabled, create hierarchical graph with group containers
  // Run elk.layout()
  // Map ELKjs positions back to React Flow node positions
}
```

### 9.3 Re-layout Triggers

The layout is re-computed when any of these change:

| Trigger | What Changes | Debounce |
|---------|-------------|----------|
| Initial load | Full graph | None |
| Focus cone change | Visible node/edge sets | 200ms |
| Layer toggle | Visible edge set (removes/adds edges) | 200ms |
| Omit tags change | Visible node/edge sets | 200ms |
| Group collapse/expand | Node hierarchy | 200ms |
| Direction change (DOWN/RIGHT) | Layout direction option | 200ms |

Debouncing prevents layout jitter during rapid filter interactions (e.g., typing in the omit-tags input). The debounce is applied to the `computeLayout` call; filter state updates are immediate for UI responsiveness.

### 9.4 Layout Performance

For 221 nodes and ~320 edges, ELKjs computes the layered layout in under 200ms on a modern machine. This is fast enough for synchronous-feeling interactions. If future growth pushes the graph to 500+ nodes, consider:

- Running ELKjs in a Web Worker to avoid blocking the main thread.
- Caching layout results keyed by the hash of visible nodes/edges/options.
- Using incremental layout (ELKjs supports partial re-layout via `LayoutOptions.partialLayout`).

---

## 10. State Management

The app uses React state (`useState` / `useReducer`) for simplicity. No external state library is needed for this scope.

### 10.1 State Shape

```typescript
interface ExplorerState {
  // Data
  allNodes: ExplorerNode[]      // All nodes from the registry (never changes after init)
  allEdges: ExplorerEdge[]      // All edges from the registry (never changes after init)

  // Filters (user-controlled)
  focusTag: string | null        // Currently focused event tag
  focusDirection: ConeDirection  // "upstream" | "downstream" | "both"
  focusDepth: number             // 1-10, default 3
  visibleLayers: Set<string>     // Layers to show (default: {"structural"})
  omittedTags: Set<string>       // Tags to hide (default: {"UserAccountCreated_v1"})
  searchQuery: string            // Current search input text

  // UI
  selectedNode: string | null    // Tag of node with open detail sidebar
  showEdgeLabels: boolean        // Toggle edge label visibility
  groupsCollapsed: Set<string>   // Set of collapsed group keys

  // Layout
  layoutDirection: "DOWN" | "RIGHT"
  groupClustering: boolean       // Enable/disable group sub-flows
}
```

### 10.2 Derived State

Several values are computed from the primary state:

```typescript
// Computed: Visible nodes after applying focus cone, omitted tags
const visibleNodes = useMemo(() => {
  let nodes = state.allNodes

  // 1. Apply omit filter
  nodes = nodes.filter((n) => !state.omittedTags.has(n.id))

  // 2. Apply focus cone filter
  if (state.focusTag) {
    const cone = computeCone(
      registry.schemaGraph,
      state.focusTag,
      state.focusDirection,
      state.focusDepth
    )
    nodes = nodes.filter((n) => cone.has(n.id))
  }

  return nodes
}, [state.allNodes, state.omittedTags, state.focusTag, state.focusDirection, state.focusDepth])

// Computed: Visible edges after applying layer and node visibility
const visibleEdges = useMemo(() => {
  const visibleNodeIds = new Set(visibleNodes.map((n) => n.id))
  return state.allEdges
    .filter((e) => state.visibleLayers.has(e.data.layer))
    .filter((e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target))
}, [state.allEdges, state.visibleLayers, visibleNodes])
```

### 10.3 Custom Hooks

| Hook | Purpose |
|------|---------|
| `useGraphData(registry)` | Runs the transformer once on mount, returns `allNodes` and `allEdges` |
| `useFilteredGraph(allNodes, allEdges, filters)` | Applies focus cone, layer, and omit filters, returns `visibleNodes` and `visibleEdges` |
| `useLayout(visibleNodes, visibleEdges, options)` | Runs ELKjs layout with debounce, returns positioned nodes |
| `useUrlState()` | Syncs filter state bi-directionally with URL query parameters |

---

## 11. URL State

Filter state is persisted in the URL query string so that specific views can be bookmarked and shared.

### 11.1 URL Schema

```
/explorer?focus=TerminalAdded_v1&dir=upstream&depth=3&layers=structural,provenance&omit=UserAccountCreated_v1&q=terminal&labels=true&groups=true&layout=DOWN
```

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `focus` | string | (none) | Focused event tag |
| `dir` | `upstream` / `downstream` / `both` | `both` | Focus cone direction |
| `depth` | integer 1-10 | `3` | Focus cone depth |
| `layers` | comma-separated strings | `structural` | Visible layers |
| `omit` | comma-separated strings | `UserAccountCreated_v1` | Omitted tags |
| `q` | string | (none) | Search query |
| `labels` | `true` / `false` | `false` | Show edge labels |
| `groups` | `true` / `false` | `true` | Enable group clustering |
| `layout` | `DOWN` / `RIGHT` | `DOWN` | Layout direction |
| `selected` | string | (none) | Selected node (sidebar open) |

### 11.2 Implementation

The `useUrlState` hook uses the browser `URLSearchParams` API and `window.history.replaceState` (not `pushState`, to avoid filling the history stack with every filter change).

```typescript
function useUrlState() {
  // On mount: parse URL params into initial state
  // On state change: serialize state to URL params via replaceState
  // Debounce URL updates to avoid excessive history entries
}
```

---

## 12. Project Structure

```
apps/event-explorer/
  index.html                         # Vite entry HTML
  package.json                       # Dependencies and scripts
  tsconfig.json                      # TypeScript config (extends monorepo base)
  vite.config.ts                     # Vite config with React plugin and Tailwind
  tailwind.config.ts                 # Tailwind v4 config
  src/
    main.tsx                         # React entry point
    App.tsx                          # Main app shell: React Flow canvas + sidebar + toolbar
    types.ts                         # ExplorerNode, ExplorerEdge, ExplorerNodeData, etc.
    transformer.ts                   # Registry -> React Flow data conversion
    layout.ts                        # ELKjs layout computation
    cone.ts                          # Focus cone computation (BFS on Effect Graph)
    layer-classifier.ts              # Backlink key -> layer classification (heuristic)
    schema-renderer.ts               # Effect Schema AST -> renderable tree
    group-colors.ts                  # Group -> Tailwind color class mapping
    components/
      EventNode.tsx                  # Custom React Flow node component
      GroupNode.tsx                  # Group container node (for sub-flows)
      ExplorerEdge.tsx               # Custom React Flow edge component with layer styling
      DetailSidebar.tsx              # Node detail panel (right side)
      FilterToolbar.tsx              # Layer toggles, omit tags, search, edge labels toggle
      FocusConeControls.tsx          # Focus direction/depth controls
      GroupLegend.tsx                # Group color legend
      ProtocolBadge.tsx              # Protocol indicator on nodes
      SearchPalette.tsx              # Cmd+K search palette overlay
      SchemaTree.tsx                 # Recursive Schema AST tree renderer
      BacklinkList.tsx               # Backlink list for detail sidebar
      DependentList.tsx              # Downstream dependent list for detail sidebar
    hooks/
      useGraphData.ts                # Extracts data from registry (runs transformer)
      useFilteredGraph.ts            # Applies filters to graph data
      useLayout.ts                   # ELKjs layout computation with debounce
      useUrlState.ts                 # URL query string sync
      useCone.ts                     # Focus cone computation
      useSearch.ts                   # Search filtering and ranking
    styles/
      index.css                      # Tailwind imports (@tailwind base/components/utilities)
```

---

## 13. Dependencies

```json
{
  "name": "event-explorer",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "tsc -b && vite build",
    "preview": "vite preview",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "react": "^19.x",
    "react-dom": "^19.x",
    "@xyflow/react": "^12.x",
    "elkjs": "^0.11.x",
    "@routelab/events": "workspace:*",
    "graph-eventstore": "workspace:*",
    "effect": "3.21.0"
  },
  "devDependencies": {
    "vite": "^7.x",
    "@vitejs/plugin-react": "^5.x",
    "typescript": "^5.9.x",
    "@tailwindcss/vite": "^4.x",
    "tailwindcss": "^4.x",
    "@types/react": "^19.x",
    "@types/react-dom": "^19.x"
  }
}
```

**Notes**:

- `effect` is pinned to `3.21.0` to match the monorepo-wide version.
- `graph-eventstore` is a workspace dependency providing the `EventRegistry` type and `Graph` module access.
- `@xyflow/react` v12 replaces the `reactflow` v11 package used in `domain-docs`.
- `elkjs` 0.11 is the latest version (already used in `domain-docs`).
- Tailwind v4 uses the `@tailwindcss/vite` plugin rather than PostCSS configuration.
- No external fuzzy search library -- 221 items do not warrant one.

---

## 14. Implementation Phases

### Phase 1: Scaffold and Basic Rendering (Replace `domain-docs`)

**Goal**: A working app that renders the full registry graph with ELKjs layout, matching the existing `domain-docs` prototype but with the v12 React Flow API and proper typing.

**Tasks**:

1. Create `apps/event-explorer` with Vite + React + TypeScript scaffold.
2. Configure Tailwind v4 with the `@tailwindcss/vite` plugin.
3. Implement `types.ts` with `ExplorerNode`, `ExplorerEdge`, and data interfaces.
4. Implement `transformer.ts` to convert `routeLabEventsRegistry` to typed React Flow data.
5. Implement `layout.ts` with ELKjs layered layout.
6. Implement basic `EventNode.tsx` with group badge, tag, description, and handles.
7. Implement `App.tsx` with React Flow canvas, background, controls, and panel.
8. Verify the full 221-node graph renders and is navigable.

**Completion criteria**: `pnpm dev` in `apps/event-explorer` shows the full event DAG with pan/zoom and ELKjs layout. Visually equivalent to (or better than) the existing `domain-docs` prototype.

### Phase 2: Layer Toggle and Omit Tags

**Goal**: The two most impactful filtering features that make the 221-node graph navigable.

**Tasks**:

1. Implement `layer-classifier.ts` with the provenance/structural/protocol heuristic.
2. Add `layer` field to edge data in the transformer.
3. Implement `FilterToolbar.tsx` with layer checkboxes and omit-tags multi-select.
4. Implement edge filtering in `useFilteredGraph.ts`.
5. Implement `ExplorerEdge.tsx` with layer-aware styling (solid, dotted, dashed).
6. Implement layout re-computation on filter changes with debouncing.
7. Default state: structural layer visible, provenance hidden, `UserAccountCreated_v1` omitted.

**Completion criteria**: Toggling the provenance layer hides/shows all actor edges and re-layouts the graph. Omitting `UserAccountCreated_v1` removes it and all its edges. The graph is clean and navigable with default settings.

### Phase 3: Focus Cone

**Goal**: Click any event type to see its upstream, downstream, or full causal cone.

**Tasks**:

1. Implement `cone.ts` with BFS cone computation.
2. Implement `FocusConeControls.tsx` with direction toggle and depth slider.
3. Implement cone-based node filtering in `useFilteredGraph.ts`.
4. Implement visual dimming for nodes outside the cone.
5. Implement "clear focus" behavior.

**Completion criteria**: Clicking `TerminalAdded_v1` and selecting "downstream, depth 2" shows only Terminal-related events and their immediate dependents.

### Phase 4: Detail Sidebar

**Goal**: Rich metadata display when a node is selected.

**Tasks**:

1. Implement `schema-renderer.ts` to walk the Effect Schema AST.
2. Implement `SchemaTree.tsx` for recursive tree rendering.
3. Implement `BacklinkList.tsx` and `DependentList.tsx`.
4. Implement `DetailSidebar.tsx` assembling all sections.
5. Wire sidebar open/close to node selection.
6. Implement navigation (clicking a backlink target navigates to that node).

**Completion criteria**: Clicking `TerminalAdded_v1` opens a sidebar showing its full payload schema (nameEn, nameLocal, geom, confirmationStatus, evidence), its backlinks (networkModel, addedBy), and its downstream dependents (TerminalConfirmationStatusChanged_v1, TerminalCorrected_v1, etc.).

### Phase 5: Search and URL State

**Goal**: Find events by name and persist/share views via URL.

**Tasks**:

1. Implement `SearchPalette.tsx` with fuzzy matching dropdown.
2. Implement Cmd+K keyboard shortcut.
3. Implement `useUrlState.ts` with bi-directional URL sync.
4. Implement `useSearch.ts` with search filtering and ranking.
5. Wire search selection to viewport centering and optional focus cone.

**Completion criteria**: Cmd+K opens search, typing "terminal" shows all Terminal events, selecting one centers the viewport and opens the sidebar. URL reflects the current view state and can be bookmarked.

### Phase 6: Group Clustering

**Goal**: Visual grouping of events by their registry group with collapsible group containers.

**Tasks**:

1. Implement `GroupNode.tsx` as a React Flow group container node.
2. Update transformer to assign `parentId` to event nodes.
3. Update ELKjs layout config for hierarchical compound nodes.
4. Implement `GroupLegend.tsx` with color swatches.
5. Implement group collapse/expand behavior.

**Completion criteria**: Events are visually grouped in colored containers. Clicking a group in the legend collapses it to a summary node. Layout adjusts for collapsed/expanded states.

### Phase 7: Protocol Highlighting (Deferred)

**Goal**: Visual treatment for protocol events once protocols (Topic B) are implemented.

**Tasks**: Deferred until protocol metadata is available in the registry.

---

## 15. Runtime Phase (Future)

When extending to runtime inspection:

### 15.1 Data Provider Abstraction

The `GraphDataProvider` interface (Section 4.4) enables swapping the schema-based data source for a live event store connection:

```typescript
class LiveDataProvider implements GraphDataProvider {
  constructor(private graphqlEndpoint: string) {}

  async getGraphData(): Promise<{ nodes: ExplorerNode[]; edges: ExplorerEdge[] }> {
    // Query the event store for events matching a filter (project, time range, etc.)
    // Each node represents an actual event instance (with id, timestamp, payload, actor)
    // Each edge represents an actual backlink (concrete event ID reference)
  }

  async getCone(
    nodeId: string,
    direction: ConeDirection,
    depth: number
  ): Promise<{ nodes: ExplorerNode[]; edges: ExplorerEdge[] }> {
    // Use the event store's lineage query capabilities
    // (PostgresGraphEventStore supports lineage-based filtering)
  }

  async getNodeDetail(nodeId: string): Promise<NodeDetail> {
    // Fetch the full event payload, metadata, and backlink chain
  }
}
```

### 15.2 Runtime Differences from Schema View

| Aspect | Schema View (Phase 1) | Runtime View (Future) |
|--------|----------------------|----------------------|
| Nodes represent | Event type definitions | Actual event instances |
| Node ID | Event tag (e.g., `TerminalAdded_v1`) | Event UUID |
| Node data | Schema-level metadata | Instance payload, timestamp, actor |
| Edges represent | Backlink type relationships | Concrete backlink references |
| Edge data | Backlink key name and layer | Specific event ID pairs |
| Cardinality | 221 nodes (one per event type) | Potentially thousands (scoped by query) |
| Connection required | None (static data from registry import) | Live event store connection |

### 15.3 Mode Switcher

A toggle in the toolbar switches between "Schema" and "Live" modes:

- **Schema mode**: Uses `SchemaDataProvider`. No connection needed. Shows the domain model structure.
- **Live mode**: Uses `LiveDataProvider`. Requires a running event store (via mesh gateway or direct). Shows actual data.

In Live mode, additional controls appear:
- Project selector (scope events to a specific project)
- Time range filter (scope events to a date range)
- Event type filter (show only specific event types)
- Instance count badge on nodes (how many instances of each type)

### 15.4 Connection Strategy

The live data provider connects to the event store via one of:

1. **Mesh Gateway GraphQL API** -- Preferred. Uses the existing unified GraphQL endpoint. Requires the mesh gateway to expose event store query capabilities (lineage queries, event detail by ID).
2. **Direct Postgraphile** -- If the event store has its own Postgraphile instance, query directly.
3. **Direct Postgres** -- Last resort. Would require a server-side proxy to avoid exposing DB credentials to the browser.

Decision deferred to the runtime phase.

---

## 16. Relationship to Planned Backlink Layers and Protocols

### 16.1 Backlink Layers (Topic A)

The layer toggle feature (Section 6.3) is designed to consume layer metadata from the registry once Topic A is implemented. The current implementation uses a heuristic-based classifier (Section 5.3) that inspects backlink key names. When the registry gains explicit layer declarations, the transformer changes from:

```typescript
// Current: heuristic classification
const layer = classifyEdgeLayer(backlinkKey)
```

to:

```typescript
// Future: direct metadata from registry
const layer = registry.getBacklinkLayer(tag, backlinkKey) ?? "default"
```

The UI (layer checkboxes, edge styling, filter logic) remains unchanged.

### 16.2 Protocols (Topic B)

Protocol highlighting (Section 6.4) consumes protocol metadata from the registry. The transformer will extract:

- Protocol name and description
- Which events belong to each protocol
- Which events are entry points vs transitions
- The transition graph (which event transitions to which)

The `ExplorerNodeData.protocolName`, `isEntryEvent`, and `isTransitionEvent` fields are already defined in the type system. The UI components (`ProtocolBadge`, protocol filter) are built but render nothing until the metadata is populated.

---

## 17. Open Questions

1. **Image export**: Should the app support exporting the current view as an image (PNG/SVG)? React Flow v12 has `toImage()` utilities. This would be useful for documentation and presentations but adds complexity to the first implementation.

2. **Diff mode**: Should there be a "diff" mode showing what changed between two registry versions? This would require snapshotting the transformer output at different git commits or registry states. Useful for reviewing PRs that add/modify events, but complex to implement.

3. **Schema rendering style**: Should the detail sidebar render Effect Schema types as TypeScript-like pseudocode (closer to the source) or as a structured tree (more accessible to non-developers)? The current design proposes a structured tree. TypeScript pseudocode could be an alternative or secondary view.

4. **Deployment**: Should the app be deployable as a static site (e.g., GitHub Pages, Netlify) or only run locally via `pnpm dev`? Static deployment requires the registry data to be bundled at build time (which the direct import approach already does). This would make the explorer accessible without a local dev environment.

5. **Runtime connection**: For the runtime phase, should the live data connection use the mesh gateway GraphQL API (unified, already federated) or a direct event store connection (lower latency, more control)? The mesh gateway is preferred for consistency with the rest of the architecture.

6. **Group colors**: Should group colors be configurable (user preference, stored in localStorage) or fixed (hard-coded mapping)? Fixed colors provide consistency across team members viewing the same graph. Configurable colors accommodate accessibility needs (color blindness).

7. **`domain-docs` deprecation**: When should `apps/domain-docs` be removed? Proposed: after Phase 2 of Event Explorer (layer toggle + omit tags), when it clearly supersedes the prototype.

8. **Effect Schema AST access**: The Effect Schema AST API is internal and may change across Effect versions. The `schema-renderer.ts` module should be treated as fragile and may need updates when Effect is upgraded. Consider adding integration tests that verify the renderer produces expected output for known schemas (e.g., `TerminalAdded_v1` payload).
