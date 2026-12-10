> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/architecture/event-sourcing/DAG-ARCHITECTURE.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# DAG-Based Event Store Architecture

> **Current status (2026-10-11):** Historical. This describes the 2024 prototype package `@routelab/eventstore-effect`, which no longer exists (only the stale `description` strings in `packages/events/package.json` and `packages/xlsform-compiler/package.json` still name it). None of the APIs below — `makeEventDefinition`, `makeRegistry`, `Link.*`, `expand`, `makeEventResolver`, `makeProjector`, the storage/domain registry pair, `EventLayers.ts`, `DAG.ts`, `Expander.ts`, `Upcaster.ts`, `graph/builder.ts` — exist today. The ideas carried over into `packages/graph-eventstore/src`; the table below maps each one to its current form. Event definitions live in `packages/events/src/events.ts`, commands in `packages/commands/src/commands.ts`. Upcoming: multi-valued backlinks (`many("Tag")`, W1 Phase B in [`../../plans/2026-10-11-one-replication-api-implementation.md`](../../plans/2026-10-11-one-replication-api-implementation.md)), Effect 4 (W0) and store conformance across the four stores (W3) — see [`../roadmap.md`](../roadmap.md).
>
> | Prototype concept (this doc) | Today (`graph-eventstore`) |
> | --- | --- |
> | `makeEventDefinition(name, version, payload, backlinks, meta)` + `makeRegistry({...})` | `new EventRegistry().defineGroups({...}).add("Tag", { group, description, payload: S.Struct(...), backlinks, commutes? }) … .seal()` (`EventRegistry.ts`). Tags carry no version suffix (`RouteDocumented`, not `RouteDocumented_v1`). |
> | `Link.to("X")` (required single) | Plain tag string: `networkModelCreation: "NetworkModelCreated"`. Keys name the parent's creating act (`…Creation`, `…Addition`, `actorAccountCreation`). |
> | `Link.optionalTo("X")` | Backlinks callback with `opt`: `backlinks: (opt) => ({ formVersion: opt("VehicleFormVersionPublished") })`. |
> | (none) | Union backlink — an array of tags: `agencyDesignation: ["AgencyDocumented", "IndependentDriversDesignated"]`; read with `.narrow("Tag")` or an exhaustive `.match({...})` on the ghost node (`GraphNode.ts`). |
> | `Link.manyTo` / `Link.optionalManyTo` | **Not implemented.** Planned as `many("Tag")` / `many.optional("Tag")` in W1 Phase B. |
> | `PersistedEventId` (UUID) + `sequenceNumber` | Content-addressed id: multibase base32 of the SHA-256 multihash of canonical `(tag, payload, occurredAt, backlinks)` (`EventHash.ts`); identical content on two devices yields the same id (convergence, `ON CONFLICT (id) DO NOTHING`). `sequence_number` is still a per-store identity column. |
> | `ExpandedEvent` / `expand(event, reg, depth)` with batched resolver | `LiveEventNode` / ghost nodes: `backlinks.<key>` is lazy (`.id`, `.fetch`, `.narrow`, `.match`), plus `immediateBacklinkIds`; `store.getById`. No depth parameter. |
> | Storage vs domain registry + `Upcaster` | In-place revisions on one registry: `.revisePayload(tag, { payload, upcast })`, `.addBacklink(tag, { key, target, required?, migrate })` (closure-only `migrate`, `BacklinkMigration.ts`), `.deprecate(tag, { reason, supersededBy })` (readable, not emittable). Old `.add()` calls are never deleted. |
> | CCC pipeline (§ Core Concepts) | `CommandRegistry` (`CmdRegistry.ts` + `CommandBuilder.ts`): `defineCommand(name, meta).withInput(S).emits([...]).require(key, precondition, map).withUserData(S).handler(…)`/`.handlerEffect(…)`, emitting a `DraftEventChain`; preconditions via `definePrecondition(meta).input(S).filters(fn).validate(fn)`. Re-check at append: `captureContext(filters)` then `append(chain, { validatedAgainst })`, failing with `OptimisticLockError`. |
> | Scope queries | `makeLineageEventFilter(registry, "Tag", { payload: <JsonLogic>, tracesTo: { AncestorTag: [id] }, occurredAt? })`. Each stored event carries its ancestor closure (`flat_ids`); Postgres answers `tracesTo` with a GIN `flat_ids @> …` containment. |
> | `graph/builder.ts` event graph | `registry.schemaGraph` (an Effect `Graph` of tags and backlink edges); `tagsReaching` walks the registry's backlinks. |
> | Single Postgres store | Four stores behind one `EventStore` interface: `GraphEventStoreClientPostgres.ts`, `…Sqlite.ts`, `…KV.ts`, `…Memory.ts`. |

This document provides a comprehensive overview of the DAG-based event store implementation in `@routelab/eventstore-effect` (retired; see the status note above).

## Table of Contents

1. [Overview](#overview)
2. [Core Concepts](#core-concepts)
3. [Layered Event Types](#layered-event-types)
4. [Backlink DSL](#backlink-dsl)
5. [Type-Level Depth Tracking](#type-level-depth-tracking)
6. [Event Expansion](#event-expansion)
7. [Upcasting & Version Migration](#upcasting--version-migration)
8. [Usage Examples](#usage-examples)
9. [Module Reference](#module-reference)

---

## Overview

The DAG-based event store implements **Aggregateless Event Sourcing** with **Command Context Consistency (CCC)**. Events are connected through a Directed Acyclic Graph (DAG) using backlinks, eliminating traditional aggregate boundaries while maintaining strong type safety and consistency guarantees.

### Key Features

- **Type-Safe Event Definitions**: Events are defined with Effect Schema for compile-time and runtime validation
- **DAG Relationships**: Events reference other events through typed backlinks using a constrained DSL
- **Depth-Limited Expansion**: Recursive event graphs are expanded with compile-time depth tracking to prevent infinite recursion
- **Automatic Batching**: Event loading uses Effect Requests for automatic deduplication and batching
- **Version Migration**: Built-in upcasting support for evolving event schemas over time
- **Layered Types**: Clear progression from definition → draft → persisted → expanded

---

## Core Concepts

### Aggregateless Event Sourcing

Events are **not partitioned** into aggregate streams. Instead:
- All events flow through a single global stream
- Events relate to other events (not to artificial entities)
- Relationships are explicit through `backlinkIds`
- Scopes emerge dynamically based on backlink patterns

### Command Context Consistency (CCC)

Each command defines its own consistency boundary:
1. **Build Query**: Define filters for events relevant to the command
2. **Replay**: Load matching events
3. **Build Model**: Construct in-memory state
4. **Check**: Validate domain invariants
5. **Generate**: Produce new events
6. **Record**: Atomic two-phase write with optimistic locking

### Event Scoping via Backlinks

Instead of:
```
Order_123 stream: OrderPlaced → OrderPaid → OrderShipped
```

We have:
```
Event_789 (OrderPlaced)
  ↓ backlinkIds: { order: "event_789" }
Event_790 (OrderPaid)
  ↓ backlinkIds: { order: "event_789" }
Event_791 (OrderShipped)
```

The DAG structure emerges from backlink references, not from pre-defined aggregate boundaries.

---

## Layered Event Types

The system defines four distinct layers of event representation:

### Layer 0: EventDefinition (Static Blueprint)

```typescript
interface EventDefinition<Name, Payload, Backlinks> {
  name: string
  version: number
  schema: S.Struct<{
    eventType: S.Literal<[Name]>
    payload: S.Struct<Payload>
    occurredAt: typeof S.DateTimeUtc
  }>
  backlinks: Record<string, EdgeDefinition>
  metadata: { title: string; description: string }
}
```

**Purpose**: Compile-time and runtime definition of an event type.

**Created with**: `makeEventDefinition()` or `makeSimpleEventDefinition()`

### Layer 1: DraftEvent (In-Memory, Pre-Persistence)

```typescript
interface DraftEvent<T extends string> {
  eventType: T
  payload: unknown  // Will be validated against EventDefinition
  occurredAt: Date
  backlinkIds: Record<string, string | string[]>
}
```

**Purpose**: An event ready to be persisted but not yet written to storage.

**Lifecycle**: Created in app logic → Validated → Persisted

### Layer 2: PersistedEvent (Stored in Event Store)

```typescript
interface PersistedEvent<T extends string> extends DraftEvent<T> {
  id: PersistedEventId  // UUID branded type
  persistedAt: Date
  sequenceNumber: number
}
```

**Purpose**: Proof that an event exists in durable storage.

**Guarantees**:
- Event has been written to event store
- Has a unique ID that can be referenced
- Has a global sequence number for ordering

### Layer 3: ExpandedEvent (Graph Structure)

```typescript
type ExpandedEvent<Registry, EventType, Depth> = {
  id: string
  eventType: EventType
  occurredAt: Date
  payload: /* decoded from schema */
  backlinks: Depth extends 0
    ? Record<string, string | string[]>  // Terminal: just IDs
    : /* recursively expanded objects */
}
```

**Purpose**: A PersistedEvent with backlinks resolved into nested objects.

**Created with**: `expand()` or `expandWithUpcast()`

---

## Backlink DSL

The Link DSL provides a **constrained** way to define relationships, preventing unbounded metadata depth.

### Edge Types

Every edge has three properties:
1. **target**: Name of the target event definition
2. **requirement**: `"required"` | `"optional"`
3. **quantity**: `"single"` | `"many"`

### API

```typescript
import { Link } from "@routelab/eventstore-effect"

const OrderPlaced = makeEventDefinition(
  "OrderPlaced",
  1,
  { orderId: S.UUID, amount: S.Number },
  {
    customer: Link.to("CustomerCreated"),              // required single
    promotion: Link.optionalTo("PromotionApplied"),    // optional single
    lineItems: Link.manyTo("LineItemAdded"),           // required many
    tags: Link.optionalManyTo("TagCreated")            // optional many
  },
  { title: "Order Placed", description: "..." }
)
```

### Type Safety

The DSL is **depth-1** - you can only define direct relationships. This prevents:
- Unbounded recursion in metadata
- Complex nested schema definitions
- Runtime graph construction errors

---

## Type-Level Depth Tracking

To prevent infinite type recursion, the system uses a **Prev** mapping:

```typescript
type Depth10 = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10

type Prev = {
  0: never  // Terminal - can't go lower
  1: 0
  2: 1
  3: 2
  // ... etc
  10: 9
}
```

When expanding recursively:

```typescript
type ExpandedBacklinks<Registry, Backlinks, Depth> = {
  [K in keyof Backlinks]: ExpandedEvent<
    Registry,
    Backlinks[K]["target"],
    Prev[Depth & keyof Prev]  // Decrement depth
  >
}
```

This ensures TypeScript knows that recursion will eventually terminate at `Depth = 0`.

---

## Event Expansion

### Basic Expansion

```typescript
import { expand, makeEventResolver } from "@routelab/eventstore-effect"

// 1. Create an event resolver with your loader
const resolver = makeEventResolver(async (ids) => {
  // Fetch events from database by IDs
  return new Map(/* id -> PersistedEvent */)
})

// 2. Expand an event to depth 2
const expanded = await Effect.runPromise(
  expand(persistedEvent, MyRegistry, 2).pipe(
    Effect.provide(resolver)
  )
)

// 3. Access nested data with full type safety
const customer = expanded.backlinks.customer
const lineItems = expanded.backlinks.lineItems
const product = lineItems[0].backlinks.product  // Depth 2
```

### How It Works

1. **Decodes** the event payload using its schema
2. **Fetches** backlink events using `Effect.request` (batched)
3. **Recursively expands** each backlink up to the specified depth
4. **Returns** a fully-typed nested structure

### Batching & Deduplication

The expansion uses `Effect.RequestResolver` which ensures:
- Multiple requests for the same event ID are deduplicated
- Requests are batched for efficiency
- Each event is fetched exactly once per expansion

---

## Upcasting & Version Migration

### Storage vs Domain Registries

- **Storage Registry**: Contains ALL historical versions (`Order_V1`, `Order_V2`, etc.)
- **Domain Registry**: Contains only CURRENT versions (`Order_V2`, `Customer_V2`, etc.)

### Upcaster Type

```typescript
type Upcaster<StorageReg, DomainReg> = {
  [K in keyof StorageReg]: (
    event: PersistedEvent<K>
  ) => PersistedEvent<keyof DomainReg & string>
}
```

**Type Safety**: Every event in storage MUST have an upcaster to a domain version.

### Expansion with Upcasting

```typescript
import { expandWithUpcast } from "@routelab/eventstore-effect"

const storageReg = { Order_V1, Order_V2, Customer_V1 }
const domainReg = { Order_V2, Customer_V2 }

const upcaster = {
  Order_V1: (e) => ({ ...e, eventType: "Order_V2", payload: modernize(e.payload) }),
  Order_V2: (e) => e,  // Identity - already current
  Customer_V1: (e) => ({ ...e, eventType: "Customer_V2", /* ... */ })
}

const modern = await Effect.runPromise(
  expandWithUpcast(oldEvent, storageReg, domainReg, upcaster, 2)
)

// `modern` is typed as ExpandedEvent<DomainReg, any, 2>
// Even if storage contains V1 events, you get V2 structure
```

### Projector Factory

For clean projector code:

```typescript
const project = makeProjector(storageReg, domainReg, upcaster)

const onInvoiceCreated = project("Invoice_V1", 2)((invoice) => {
  // invoice is automatically Invoice_V2 (upcasted) and expanded to depth 2
  console.log(invoice.payload.newV2Field)
  return Effect.void
})
```

---

## Usage Examples

### 1. Define Events

```typescript
import { makeEventDefinition, Link } from "@routelab/eventstore-effect"
import { Schema as S } from "effect"

const CustomerCreated = makeEventDefinition(
  "CustomerCreated",
  1,
  {
    customerId: S.UUID,
    name: S.String,
    email: S.String
  },
  {}, // No backlinks - root event
  {
    title: "Customer Created",
    description: "A new customer account was created"
  }
)

const OrderPlaced = makeEventDefinition(
  "OrderPlaced",
  1,
  {
    orderId: S.UUID,
    totalAmount: S.Number,
    currency: S.Literal("USD", "EUR")
  },
  {
    customer: Link.to("CustomerCreated")
  },
  {
    title: "Order Placed",
    description: "Customer placed an order"
  }
)

const LineItemAdded = makeEventDefinition(
  "LineItemAdded",
  1,
  {
    productId: S.UUID,
    quantity: S.Number,
    unitPrice: S.Number
  },
  {
    order: Link.to("OrderPlaced")
  },
  {
    title: "Line Item Added",
    description: "Product added to order"
  }
)
```

### 2. Create a Registry

```typescript
import { makeRegistry } from "@routelab/eventstore-effect"

const MyRegistry = makeRegistry({
  CustomerCreated,
  OrderPlaced,
  LineItemAdded
})

type MyReg = typeof MyRegistry
```

### 3. Expand Events in a Projection

```typescript
import { expand, makeEventResolver } from "@routelab/eventstore-effect"
import { Effect } from "effect"

// Create resolver with your database loader
const resolver = makeEventResolver((ids) =>
  Effect.gen(function* () {
    const rows = yield* db.query("SELECT * FROM events WHERE id IN (?)", ids)
    return new Map(rows.map(r => [r.id, r]))
  })
)

// Projection handler
const projectOrder = (event: PersistedEvent<"OrderPlaced">) =>
  Effect.gen(function* () {
    // Expand order with customer (depth 1)
    const order = yield* expand(event, MyRegistry, 1)

    // Fully typed access
    const customerName = order.backlinks.customer.payload.name
    const amount = order.payload.totalAmount

    // Write to read model
    yield* db.insert("orders", {
      id: order.payload.orderId,
      customer_name: customerName,
      amount
    })
  }).pipe(Effect.provide(resolver))
```

### 4. Version Migration

```typescript
// Old version
const Order_V1 = makeEventDefinition(
  "Order_V1",
  1,
  { orderId: S.UUID, amount: S.Number },
  { customer: Link.to("CustomerCreated") },
  { title: "Order V1", description: "..." }
)

// New version with shipping address
const Order_V2 = makeEventDefinition(
  "Order_V2",
  2,
  {
    orderId: S.UUID,
    amount: S.Number,
    shippingAddress: S.optional(S.String)  // New field
  },
  { customer: Link.to("CustomerCreated") },
  { title: "Order V2", description: "..." }
)

// Storage contains both versions
const storageReg = { Order_V1, Order_V2, CustomerCreated }

// Domain only works with V2
const domainReg = { Order_V2, CustomerCreated }

// Upcaster
const upcaster = {
  Order_V1: (e) => ({
    ...e,
    eventType: "Order_V2",
    payload: {
      ...e.payload,
      shippingAddress: undefined  // Default for missing field
    }
  }),
  Order_V2: identity,  // Already current
  CustomerCreated: identity
}

// Projector automatically gets V2
const project = makeProjector(storageReg, domainReg, upcaster)
const handler = project("Order_V1", 1)((order) => {
  // `order` is typed as ExpandedEvent<{ Order_V2, ... }, "Order_V2", 1>
  console.log(order.payload.shippingAddress)  // TypeScript knows this exists
  return Effect.void
})
```

---

## Module Reference

### `EventLayers.ts`
- **EventDefinition**: Static event blueprints
- **DraftEvent**: Pre-persistence events
- **PersistedEvent**: Events in storage
- **makeEventDefinition()**: Factory for event definitions
- **makeRegistry()**: Create type-safe registries

### `Backlink.ts`
- **Link**: DSL for defining relationships
- **EdgeDefinition**: Type of a single backlink
- Constrained to prevent unbounded metadata depth

### `DAG.ts`
- **Registry**: Map of event names to definitions
- **HydratedEvent**: Lazy backlinks as Effects
- **ExpandedEvent**: Recursive graph structure
- **Depth10**, **Prev**: Type-level depth tracking
- **makeEventResolver()**: Create batched event loader

### `Expander.ts`
- **expand()**: Expand events to a graph
- **expandWithUpcast()**: Expand with version migration
- **makeProjector()**: Factory for clean projector code
- Error types: `EventDefinitionNotFoundError`, `MissingRequiredBacklinkError`

### `Upcaster.ts`
- **Upcaster**: Type-safe version migration mapping
- **identity**: No-op upcaster for current versions
- **composeUpcasters()**: Chain multiple migrations
- **validateUpcaster()**: Runtime completeness check

### `graph/builder.ts` (Event Registry Module)
- **EventDefinitionsInput**: Builder now accepts either `EventDefinition[]` or a registry produced by `makeRegistry`
- **normalizeEventDefinitions()**: Flattens registry objects so the graph pipeline always operates on arrays
- **buildMetadataFromDefinition()**: Converts each definition's backlinks into `EventMetadata` with `scopeRelationships` derived from `Link`
- **buildEventGraph()**: Builds the directed graph, adds placeholder nodes for missing targets, and surfaces `MissingEventWarning`s
- **getEventNode() / getIncomingReferences() / getOutgoingReferences()**: Diagnostic helpers used by exports and CLI tooling
- **Registry Safety**: Coupling graph building to registries encourages every backlink target to resolve (the same guarantees described in EventLayers)

---

## Design Principles

1. **Type Safety First**: Leverage TypeScript's type system for compile-time guarantees
2. **Explicit Over Implicit**: Relationships are declared, not inferred
3. **Bounded Complexity**: Depth limits prevent runaway recursion
4. **Effect-Native**: Built on Effect-TS for composability and observability
5. **Layered Abstractions**: Clear progression from definition to persistence to expansion
6. **Version-Aware**: First-class support for schema evolution

---

## Performance Considerations

- **Batching**: Automatic request batching reduces database round-trips
- **Deduplication**: Same event ID requested multiple times = single fetch
- **Depth Control**: Limit expansion depth to balance completeness vs performance
- **Lazy Loading**: Only expand what you need when you need it

---

## Error Handling

All errors are `Data.TaggedError` for Effect-TS integration:

```typescript
import { Effect } from "effect"

expand(event, registry, 2).pipe(
  Effect.catchTag("EventDefinitionNotFoundError", (err) => {
    console.error(`Unknown event type: ${err.eventType}`)
    return Effect.void
  }),
  Effect.catchTag("MissingRequiredBacklinkError", (err) => {
    console.error(`Missing backlink '${err.backlinkKey}' in event ${err.eventId}`)
    return Effect.void
  })
)
```

---

## Future Enhancements

- **Graph Queries**: SQL-like queries over the event DAG
- **Projector Sharding**: Distributed event processing with `@effect/cluster`
- **Snapshot Support**: Optimize replay by caching expanded graphs
- **Schema Registry**: Centralized schema versioning and validation
- **Visual Tools**: DAG visualization and event lineage tracing

---

**Last Updated**: 2024-12-22 (status note added 2026-10-11)
**Package**: `@routelab/eventstore-effect` (retired; successor `packages/graph-eventstore`)
**Architecture**: DAG-Based Aggregateless Event Sourcing
