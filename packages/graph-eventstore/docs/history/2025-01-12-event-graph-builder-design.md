> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2025-01-12-event-graph-builder-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Graph Builder Design

**Status:** done — apps/domain-docs built event graph viz (EventNode/transformer)

## Overview

Build a static schema-level graph from event definitions to visualize and document event scope relationships in the RouteLab event sourcing system. The graph represents the Event DAG structure described in the event-sourcing-distilled.md document, where events relate to other events through scope backlinks.

## Purpose

- **Documentation**: Generate visual diagrams (Mermaid, GraphViz) showing event relationships
- **Validation**: Detect missing event references and incomplete event collections
- **Analysis**: Query and traverse event dependency structures
- **Development**: Help developers understand the event scope hierarchy

## Core Requirements

1. **Input**: Array of event definitions (from `makeEventDefinition`)
2. **Processing**: Introspect schemas using Effect Schema AST to extract scope relationships
3. **Output**: Effect Graph with rich node/edge metadata plus warnings and truncation status
4. **Flexibility**: Handle partial event sets with placeholder nodes for missing references

## Design Decisions

### 1. Core Types and Output Structure

The function returns a comprehensive result object:

```typescript
interface EventGraphResult {
  // The Effect Graph instance
  graph: Graph.DirectedGraph<EventNodeData, EventEdgeData>

  // Metadata about the graph
  isTruncated: boolean

  // Warnings about missing events
  warnings: Array<{
    type: 'MISSING_EVENT'
    missingEventType: string
    referencedBy: string  // Which event tried to reference it
    scopeFieldName: string
  }>

  // Mapping from event type name to node index (for lookup)
  nodeIndex: Map<string, Graph.NodeIndex>
}

interface EventNodeData {
  eventType: string
  isPlaceholder: boolean  // true if we created this for a missing event
  metadata?: {
    title?: string
    description?: string
    identifier?: string
    // Any other annotations from the schema
  }
}

interface EventEdgeData {
  scopeFieldName: string  // e.g., "zone", "segment"
  relationship: string    // e.g., "WITHIN_SCOPE", "CAUSED_BY"
  description?: string    // From the relationship annotation
}
```

**Rationale:**
- Wrapping the graph with metadata provides context beyond just the structure
- Placeholder nodes enable partial graph visualization (useful for subdomain views)
- Node index allows O(1) lookups by event type name
- Rich edge data captures both the scope field name and semantic relationship

### 2. Input Structure and Function Signature

```typescript
interface EventDefinition {
  id: Schema.brand<typeof PersistedEventId, string>
  schema: Schema.Schema<any, any, never>
}

interface BuildEventGraphOptions {
  // Optional: customize how annotations are read
  extractNodeMetadata?: (schema: Schema.Schema.Any) => Record<string, unknown>
  extractEdgeMetadata?: (scopeFieldSchema: Schema.Schema.Any) => {
    relationship?: string
    description?: string
  }
}

function buildEventGraph(
  eventDefinitions: ReadonlyArray<EventDefinition>,
  options?: BuildEventGraphOptions
): Effect.Effect<EventGraphResult, SchemaIntrospectionError>
```

**Algorithm:**
1. Extract event type from each definition's `.id` brand
2. Build AST for each definition's `.schema`
3. Extract node metadata from schema annotations
4. Find the `scopes` field in the schema struct
5. Introspect each scope field to find target event type and relationship
6. Build graph with nodes and edges
7. Detect missing references, create placeholders, collect warnings

**Rationale:**
- Stateless functional approach aligns with Effect philosophy
- Options allow customization without breaking core functionality
- Returns Effect to handle introspection failures gracefully
- Explicit array input makes dependencies clear (no global registry)

### 3. Schema AST Introspection Strategy

The introspection pipeline consists of four key operations:

```typescript
// Step 1: Extract event type from the brand
// TrafficCountZoneCreatedId -> "TrafficCountZoneCreated"
function extractEventTypeFromBrand(
  idSchema: Schema.Schema.Any
): Effect.Effect<string, SchemaIntrospectionError>

// Step 2: Navigate the schema AST to find the scopes field
// The schema is: Struct({ eventType, payload, occurredAt, scopes })
function findScopesField(
  eventSchema: Schema.Schema.Any
): Effect.Effect<Schema.Schema.Any, SchemaIntrospectionError>

// Step 3: Extract scope field definitions from the struct
// scopes: Struct({ zone: BrandedId, segment: BrandedId })
function extractScopeFields(
  scopesSchema: Schema.Schema.Any
): Effect.Effect<Array<{ fieldName: string, fieldSchema: Schema.Schema.Any }>, SchemaIntrospectionError>

// Step 4: For each scope field, extract the target event type and relationship
// zone: TrafficCountZoneCreated.id.pipe(BacklinkMeaningWithinScope)
// -> { targetEventType: "TrafficCountZoneCreated", relationship: "WITHIN_SCOPE", ... }
function extractScopeRelationship(
  scopeFieldSchema: Schema.Schema.Any
): Effect.Effect<{
  targetEventType: string
  relationship: string
  description?: string
}, SchemaIntrospectionError>
```

**AST Navigation Patterns:**

- **Brand extraction**: Access `schema.ast`, find brand refinement, extract literal value, remove "Id" suffix
- **Scopes field lookup**: Navigate to Struct type, iterate property signatures, find "scopes"
- **Scope fields**: The scopes field is a Struct, iterate its property signatures
- **Relationship metadata**: Read annotations for `relationship` and `description`

**Rationale:**
- Using Effect Schema AST is robust and future-proof
- Breaking into distinct functions enables testing each step independently
- Effect-based pipeline handles errors at each stage
- No reliance on naming conventions or string parsing (except brand suffix)

### 4. Module Organization

```
packages/events/src/graph/
├── types.ts              // EventGraphResult, EventNodeData, EventEdgeData, etc.
├── introspection.ts      // Schema AST navigation functions
├── builder.ts            // Main buildEventGraph function
├── index.ts              // Public exports
└── __tests__/
    ├── introspection.test.ts
    ├── builder.test.ts
    └── fixtures.ts       // Test event definitions
```

**Main orchestration flow:**

```typescript
export const buildEventGraph = (
  eventDefinitions: ReadonlyArray<EventDefinition>,
  options?: BuildEventGraphOptions
): Effect.Effect<EventGraphResult, SchemaIntrospectionError> =>
  Effect.gen(function* (_) {
    // Phase 1: Extract event metadata for all provided events
    const eventMetadata = yield* _(
      Effect.forEach(eventDefinitions, (def) =>
        extractEventMetadata(def, options),
        { concurrency: "unbounded" }
      )
    )

    // Phase 2: Build initial graph with all provided events as nodes
    const graph = Graph.directed<EventNodeData, EventEdgeData>((mutable) => {
      // Add nodes for all provided events
      // Create nodeIndex mapping
    })

    // Phase 3: Add edges and detect missing references
    const { graph: finalGraph, warnings } = yield* _(
      addEdgesAndDetectMissing(graph, eventMetadata)
    )

    // Phase 4: Determine truncation status
    const isTruncated = warnings.length > 0

    return { graph: finalGraph, isTruncated, warnings, nodeIndex }
  })
```

**Error Handling:**
- Individual introspection failures generate warnings instead of failing the entire operation
- Only critical failures (malformed AST) cause the Effect to fail
- Collect all warnings for comprehensive error reporting

### 5. Utility Functions and Export Formats

**Helper functions:**

```typescript
// Export to Mermaid diagram
function toMermaid(
  result: EventGraphResult,
  options?: {
    direction?: Graph.MermaidDirection  // Default: "TD"
    includeRelationshipLabels?: boolean // Default: true
    highlightPlaceholders?: boolean     // Default: true (different shape)
  }
): string

// Export to GraphViz DOT
function toGraphViz(
  result: EventGraphResult,
  options?: {
    graphName?: string
    includeRelationshipLabels?: boolean
    highlightPlaceholders?: boolean     // Different style for placeholders
  }
): string

// Query helpers
function getEventNode(
  result: EventGraphResult,
  eventType: string
): Option.Option<{ nodeIndex: Graph.NodeIndex, data: EventNodeData }>

function getIncomingReferences(
  result: EventGraphResult,
  eventType: string
): Array<{ source: string, edgeData: EventEdgeData }>

function getOutgoingReferences(
  result: EventGraphResult,
  eventType: string
): Array<{ target: string, edgeData: EventEdgeData }>

// Validation helper
function validateCompleteness(
  result: EventGraphResult
): Effect.Effect<void, GraphValidationError>
// Fails if isTruncated === true, for use in tests/CI
```

**Mermaid output example:**

```mermaid
flowchart TD
  TrafficCountZoneCreated[TrafficCountZoneCreated]
  ObservationSegmentAddedToZone[ObservationSegmentAddedToZone]
  TrafficCountZoneArchived[TrafficCountZoneArchived]
  SomeOtherEvent[SomeOtherEvent]:::placeholder

  ObservationSegmentAddedToZone -->|"zone (WITHIN_SCOPE)"| TrafficCountZoneCreated
  TrafficCountZoneArchived -->|"zone (WITHIN_SCOPE)"| TrafficCountZoneCreated
  SomeEvent -->|"other (CAUSED_BY)"| SomeOtherEvent

  classDef placeholder stroke-dasharray: 5 5
```

**Rationale:**
- Mermaid and GraphViz cover most documentation/visualization needs
- Query helpers provide programmatic access to graph structure
- Placeholder highlighting in exports makes incomplete graphs obvious
- Validation helper enables CI checks for completeness

### 6. Testing Strategy

**Test fixtures:**

```typescript
// Simple test events that mirror the traffic-count-zone pattern
export const TestEventA = makeEventDefinition(
  "TestEventA.v1",
  S.Struct({ name: S.String }),
  S.Struct({}), // No scopes - root event
  { title: "Test Event A", description: "A root event for testing" }
)

export const TestEventB = makeEventDefinition(
  "TestEventB.v1",
  S.Struct({ value: S.Number }),
  S.Struct({
    eventA: TestEventA.id.pipe(BacklinkMeaningWithinScope)
  }),
  { title: "Test Event B", description: "References Event A" }
)

export const TestEventC = makeEventDefinition(
  "TestEventC.v1",
  S.Struct({ flag: S.Boolean }),
  S.Struct({
    eventA: TestEventA.id.pipe(BacklinkMeaningCausal),
    eventB: TestEventB.id.pipe(BacklinkMeaningSubject)
  }),
  { title: "Test Event C", description: "References both A and B" }
)
```

**Test categories:**

1. **introspection.test.ts**: Schema AST parsing
   - Extract event type from brand
   - Find scopes field in event schema
   - Extract scope fields from struct
   - Extract relationship metadata from annotations

2. **builder.test.ts**: Graph construction
   - Build complete graph with no warnings
   - Create placeholders for missing events
   - Handle multiple references to same event
   - Preserve relationship semantics in edges
   - Build correct node index mapping

3. **integration.test.ts**: Full workflow with traffic-count-zone events
   - Build complete graph from all events
   - Generate valid Mermaid diagram
   - Generate valid GraphViz DOT
   - Snapshot testing for export formats

**Rationale:**
- Unit tests for each introspection step ensure robustness
- Integration tests with real events validate end-to-end workflow
- Snapshot tests catch unintended changes in export formats
- Test fixtures are simple but representative

## Usage Example

```typescript
import { buildEventGraph, toMermaid } from '@routelab/events/graph'
import * as TrafficCountZone from '@routelab/events/traffic-count-zone'

// Collect all traffic count zone events
const allEvents = [
  TrafficCountZone.TrafficCountZoneCreated,
  TrafficCountZone.TrafficCountZoneArchived,
  TrafficCountZone.ObservationSegmentAddedToZone,
  TrafficCountZone.ObservationSegmentArchivedInZone,
  TrafficCountZone.ObservationSegmentBufferEditedInZone,
  TrafficCountZone.ObservationCategoryAddedToZone,
  TrafficCountZone.ObservationCategoryRemovedFromZone,
]

// Build the graph
const result = await Effect.runPromise(
  buildEventGraph(allEvents)
)

// Check for completeness
if (result.isTruncated) {
  console.warn('Graph is incomplete:', result.warnings)
}

// Generate Mermaid diagram
const mermaid = toMermaid(result, {
  direction: 'TD',
  includeRelationshipLabels: true,
  highlightPlaceholders: true
})

console.log(mermaid)

// Query the graph
const zoneNode = getEventNode(result, 'TrafficCountZoneCreated')
const references = getIncomingReferences(result, 'TrafficCountZoneCreated')
console.log(`${references.length} events reference TrafficCountZoneCreated`)
```

## Future Enhancements

1. **Transitive closure**: Add utility to compute transitive scope relationships
2. **Cycle detection**: Warn if circular references detected (shouldn't happen in valid DAGs)
3. **Subgraph extraction**: Filter graph to specific event types or relationship types
4. **Event Catalog integration**: Generate Event Catalog documentation from graph
5. **Interactive visualization**: Export to formats supporting interactive exploration (e.g., D3.js JSON)
6. **Scope hierarchy levels**: Compute and visualize depth/levels in the DAG

## Trade-offs and Alternatives Considered

### Why not a global registry?
- Registry would involve global mutable state (harder to test)
- Explicit array input makes dependencies clear
- Can build multiple graphs for different subdomains
- Aligns with Effect's functional style

### Why Effect Schema AST instead of runtime inspection?
- AST introspection is robust and type-safe
- Doesn't rely on naming conventions or string parsing
- Future-proof as schemas evolve
- Can extract rich annotation metadata

### Why directed graph instead of custom structure?
- Effect's Graph module provides battle-tested implementation
- Built-in traversal, mutation, and export utilities
- Standard graph algorithms available
- Can leverage future Effect Graph enhancements

## Success Criteria

- ✅ Builds complete graph from traffic-count-zone events with no warnings
- ✅ Generates valid Mermaid and GraphViz output
- ✅ Creates placeholders for missing events with appropriate warnings
- ✅ Extracts all scope field names and relationship semantics
- ✅ All tests pass with >90% coverage
- ✅ Documentation includes usage examples and integration with existing codebase

## Dependencies

- `effect` - Schema AST, Graph module, Effect runtime
- `@routelab/eventstore-effect` - PersistedEventId brand
- Existing event definitions in `@routelab/events`

## Timeline Estimate

- Schema introspection: 2-3 hours
- Graph building logic: 2-3 hours
- Export utilities: 1-2 hours
- Testing: 2-3 hours
- Documentation and integration: 1-2 hours

**Total: 8-13 hours**

---

**Document Status**: Validated through brainstorming session
**Date**: 2025-01-12
**Author**: Transport for Cairo Development Team
