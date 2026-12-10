> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-06-30-eventstore-design-principles.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Store Design Principles

**Status:** accepted — guiding principles still followed

> Guiding principles for the graph event store architecture. These inform decisions about what belongs in the event store infrastructure vs. what belongs in the domain layer built on top of it.

---

## 1. The event store is general-purpose

The event store knows about **events, backlinks, payloads, and the graph**. It does not know about users, organizations, surveys, terminals, or any domain concept. Domain semantics are expressed through events and their relationships, not through store-level features.

This means:
- No domain-specific columns (no `actor_id`, `project_id`, `tenant_id`)
- No domain-specific validation logic in the store
- The store's API is the same regardless of what domain it serves

### Why this matters

A domain-aware store is easier to build for one domain but impossible to reuse. A general-purpose store can serve transit operations, financial systems, content management, or any domain that benefits from event sourcing with causal graphs.

Every time we consider adding a domain concept to the store, we ask: **is this a property of events in general, or a property of our domain?**

- Timestamps → events in general (the store stamps `occurredAt`)
- Sequence numbers → events in general (the store assigns monotonic order)
- Event IDs → events in general (the store generates UUIDs)
- Actor identity → **our domain** (the store doesn't know who you are)
- Referential integrity of backlinks → events in general (the graph validates targets exist)
- Structural commutativity → events in general (path convergence is a graph property)

---

## 2. Infrastructure vs. domain

The boundary between infrastructure and domain:

| Concern | Infrastructure (store provides) | Domain (expressed via events/backlinks) |
|---|---|---|
| When did it happen? | `occurredAt` — the store knows what time it is | — |
| What order? | `sequenceNumber` — the store assigns monotonic sequence | — |
| What is it? | `tag` — the store stores the event type | Event definitions in `EventRegistry` |
| What data? | `payload` — the store stores arbitrary JSON | Payload schemas in `EventRegistry` |
| How does it relate? | `backlinks` — the store validates referential integrity | Backlink definitions in `EventRegistry` |
| Who did it? | — | `actorAccountCreation` backlink to `UserAccountCreated` |
| Is it structurally valid? | `commutes` verification — path convergence is a graph property | Commutativity rules in `EventRegistry.add()` |
| Does it satisfy business rules? | — | Invariants on commands via `.require()` |

### The actor identity case study

It was tempting to make actor identity store-level metadata (like `occurredAt`). The store would read `CurrentUser` from the Effect context and stamp every event with an `actor_id` column.

**This was rejected** because:
- The event store doesn't know about users or authentication — it's general-purpose
- A metadata UUID wouldn't be referentially integrity-checked against `UserAccountCreated` events in the graph
- `actor_id` is meaningless in a domain that doesn't have user accounts
- Identity is a domain concern — the domain defines `UserAccountCreated` events and chooses to link other events to them via backlinks

Instead, actor identity is expressed as a regular backlink (`actorAccountCreation: "UserAccountCreated"`) added to all events via `.addBacklinkToAll()`. The handler wires it manually (`actorAccountCreation: userData.id`). This preserves referential integrity, keeps the store domain-agnostic, and makes the actor traversable in the graph.

The ceremony (one line per handler) is the honest cost of keeping the store general-purpose.

### The timestamp contrast

Timestamps (`occurredAt`) ARE infrastructure because:
- Every event in every domain has a timestamp
- The store knows what time it is (system clock / NTP)
- No referential integrity is involved — it's a scalar value, not a graph reference
- No domain variation — "when did this happen" is universal

Identity is different: not every domain has users, the store doesn't know who you are, and the actor ID is a graph reference (to a `UserAccountCreated` event) that benefits from referential integrity checking.

---

## 3. Deployment-scoped metadata via constructor schema

### The spectrum of metadata approaches

| Approach | Examples | Pros | Cons |
|---|---|---|---|
| Fixed metadata | Our current store: `id`, `occurredAt`, `sequenceNumber` | Typed, predictable | Rigid — adding a field changes the store |
| Freeform metadata | EventStoreDB, Marten, Axon: arbitrary JSON bag | Flexible | Untyped — consumers never know what's in it |
| **Constructor schema** | Proposed middle ground | Typed AND deployment-specific | Slightly more complex store constructor |

### The proposal

The event store constructor accepts a **metadata schema** and a **resolver service**. The schema defines what metadata fields exist for this deployment. The resolver fills them automatically for every append.

```typescript
const store = makeGraphEventStore({
  registry,
  metadata: {
    schema: S.Struct({
      correlationId: S.UUID,
      deploymentRegion: S.String,
      clientVersion: S.optional(S.String),
    }),
    resolve: Effect.gen(function* () {
      const correlation = yield* CorrelationId
      const region = yield* DeploymentConfig
      const client = yield* Effect.serviceOption(ClientVersion)
      return {
        correlationId: correlation.id,
        deploymentRegion: region.name,
        clientVersion: Option.getOrUndefined(client),
      }
    })
  }
})
```

### Properties

- **Typed** — the schema is an Effect Schema, validated at write and read time
- **Deployment-specific** — different deployments can have different metadata schemas (production might track region and client version; dev might track nothing)
- **Store-level** — the store stamps metadata automatically, handlers don't touch it
- **Resolved from environment** — the resolver reads from Effect services, similar to how the store reads the system clock for `occurredAt`
- **Not domain** — metadata is about the infrastructure context (where, how, through what client), not about the domain (who, what, why)

### Metadata vs. backlinks

The critical distinction: metadata is **scalar values** (strings, UUIDs, numbers), not **graph references**. No referential integrity. No traversal. No commutativity. It's contextual decoration, not causal structure.

| | Metadata | Backlinks |
|---|---|---|
| Values | Scalars (string, UUID, number) | Event IDs (graph references) |
| Referential integrity | No — the store doesn't validate the value | Yes — the store verifies the target exists and has the expected tag |
| Graph traversal | Not possible — metadata is a dead end | Core feature — backlinks form the DAG |
| Commutativity | Not applicable | Can be declared via `commutes` |
| Who provides it | Store resolver (automatic) | Handler (manual) or `.addBacklinkToAll()` |
| Examples | `correlationId`, `deploymentRegion`, `clientVersion`, `traceId` | `actorAccountCreation`, `terminalAddition`, `networkModelCreation` |

This is why actor identity is a backlink and not metadata — it's a graph reference to `UserAccountCreated` that benefits from referential integrity and graph traversal (audit queries: "show me everything this user did" = walk the graph from the user event).

If actor identity were metadata, you'd lose:
- Referential integrity (the UUID might not correspond to a real `UserAccountCreated` event)
- Graph traversal (you'd need a separate index to answer "what did user X do?" instead of walking backlinks)
- Consistency with the domain model (the actor *is* a domain entity represented by an event)

---

## 4. The graph is the core abstraction

The event store is a **directed acyclic graph** where:
- **Nodes** are events (tag + payload + metadata)
- **Edges** are backlinks (typed references to parent events)
- **Paths** through the graph represent causal history

Everything else is built on this:
- Entity identity = the creation event's ID
- Entity state = a projection over the event's downstream cone
- Invariants = queries over the graph (reachability, count, convergence)
- Authorization = path-finding in the graph ("V" path to common ancestor)

The store provides graph operations:
- **Append** — add a node with edges, verify targets exist, verify commutativity
- **Query** — find events by tag, trace lineage via backlinks, filter by payload
- **Subscribe** — stream events for projectors and policies

The store does NOT provide:
- Entity resolution (that's projector logic)
- State machines (that's command/protocol logic)
- Business rule enforcement (that's invariant logic on commands)

---

## 5. Structural properties vs. governance

The store enforces **structural properties** of the graph — things that are true by definition, not by policy:

| Property | Enforcement | Why structural |
|---|---|---|
| Backlink targets exist | Append rejects if target ID not found | An edge to nowhere is a broken graph |
| Backlink targets have expected tag | Append rejects if tag mismatch | A `terminal` backlink pointing to a `ProjectCreated` event is nonsensical |
| Commutativity (where declared) | Append rejects if paths don't converge | Two backlinks that should scope to the same ancestor but don't produce a meaningless event |
| DAG property (no cycles) | Append rejects if cycle detected | Events cannot cause themselves |

The store does NOT enforce **governance** — rules that could change:

| Rule | Where enforced | Why not structural |
|---|---|---|
| Uniqueness ("no duplicate terminal names") | Command `.require()` | The domain might allow duplicates later |
| Active state ("entity not archived") | Command `.require()` | Archival semantics could evolve |
| Authorization ("user has access") | Command precondition / auth middleware | Permissions change |
| Cardinality ("at most one module per project") | Command `.require()` | Business rules evolve |

The test: **if the rule were removed, would the graph be broken (structurally invalid) or just policy-violating?** Structural → store enforces. Policy → commands enforce.

---

## 6. Immutability

The event store is an **append-only log**. Events are never modified or deleted.

Implications:
- No `UPDATE` or `DELETE` operations on events
- Schema evolution (`.revisePayload()`, `.reviseStructure()`) affects how events are *read*, not how they're *stored*
- Governance rules (invariants) are temporal — they apply at the moment of append, not retroactively
- Old events may violate invariants that were added after they were appended — this is correct behavior, not a bug
- GDPR erasure is handled via PII vault / crypto-shredding (deferred), not by deleting events

---

## 7. The store is stateless with respect to its own evolution

The store does not track:
- Which version of the event registry was active when an event was appended
- Which invariants were in effect at append time
- Which layers or governance rules existed historically

The current source code defines the current schema graph and governance rules. The store enforces whatever the current code says. Historical governance is not preserved.

This is a deliberate simplification. Self-referential governance (the store tracking its own rule changes as events) was explored and deferred — it adds complexity without clear near-term value.
