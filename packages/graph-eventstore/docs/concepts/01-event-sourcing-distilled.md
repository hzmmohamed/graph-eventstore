> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/architecture/event-sourcing/01-event-sourcing-distilled.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Sourcing for True Agility

> **Current status (2026-10-11):** A distillation of Ralf Westphal's articles (see the footnotes). The principles — no aggregates, per-command consistency, events referencing events, slices over one stream — are what RouteLab is built on. **All examples (courses, bowling, notes, orders) are illustrative pseudocode, not RouteLab events or APIs.** Where RouteLab's implementation (`packages/graph-eventstore/src`, events in `packages/events/src/events.ts`, commands in `packages/commands/src/commands.ts`) differs from the essay's suggestions, short "In RouteLab" notes below say so. The main differences: event ids are **content-addressed** (SHA-256 of tag, payload, occurredAt and backlinks — never a UUID, never in the payload), so two devices recording the same fact converge on one id; backlinks are a typed, top-level field declared per event in the registry (single tag, union of tags, or `opt(...)`; multi-valued `many(...)` is planned), and authors declare only direct parents — the store derives the transitive closure; CCC is the `CommandRegistry` requirement API; there is no Apache AGE. Next steps: [`../roadmap.md`](../roadmap.md) (W1 replication and `many()` backlinks: [`../../plans/2026-10-11-one-replication-api-implementation.md`](../../plans/2026-10-11-one-replication-api-implementation.md); authorization: [`../authorization.md`](../authorization.md)). The event-store mechanics as they were first prototyped are in [`DAG-ARCHITECTURE.md`](./DAG-ARCHITECTURE.md) (historical).

## Core Problem

Traditional software architectures conflict with incremental development in three fundamental ways:

1. **Single Model Constraint**: Applications organize around one unified data model that must serve all features, requiring upfront design of a structure that will accommodate unknown future requirements.

2. **Cross-Cutting Features**: Requirements (user stories, features) dissolve into code scattered across technical layers. Once implemented, a feature cannot be located, modified in isolation, or replaced without touching multiple modules.

3. **Sequential Development Bottleneck**: Shared data structures force developers to coordinate changes, preventing parallel development of independent features.

These architectural constraints limit the productivity gains that incremental, iterative development promises.

## Solution Overview

**Replace the single data model with a single data stream.**

Instead of maintaining current state in structured schemas, record every state change as an immutable event in an append-only stream. Each feature extracts and projects only the events it needs into temporary, feature-specific models.

This document presents four interconnected ideas that enable this approach:

1. **Aggregateless Event Sourcing** - Event sourcing without entities or aggregates
2. **Command Context Consistency (CCC)** - Fine-grained consistency without aggregate boundaries
3. **Event Scoping** - Representing relationships through event references instead of entity IDs
4. **Vertical Slicing** - Self-contained features that communicate only through the event stream

---

## 1. Aggregateless Event Sourcing

### The Problem with Aggregates

Traditional event sourcing partitions events into streams, one per aggregate (entity). This design emerges from:

- **Optimistic Concurrency Control**: Checking a stream's version before appending provides consistency
- **Technical Constraints**: Stream-based event stores naturally support per-stream versioning
- **DDD Influence**: The aggregate concept from Domain-Driven Design

However, aggregates introduce significant design overhead:

1. **Aggregate Boundary Design**: Every project begins with sessions to identify "entities" and "aggregates" by[^1]:
   - Scavenging requirements for nouns
   - Enumerating commands and invariants
   - Speculating about future invariants
   - Designing "perfect" boundaries that will persist throughout the project

2. **Immutable Design Decisions**: Once aggregate boundaries are encoded as streams in the event store, changing them requires either:
   - Migrating events to new streams
   - Maintaining multiple versions of boundaries in the same log

3. **Premature Optimization**: Aggregates are a coarse-grained filter on events, born from technical constraints rather than domain reality.

### The Contribution and Limitation of DDD

DDD moved software engineering closer to the domain through emphasis on naming and bounded contexts[^2]:

- **Positive contribution**: Recognition that the same "thing" in reality can have different representations in different bounded contexts, and vice versa
- **Remaining problem**: Within a bounded context, DDD still prescribes a single domain model with distinct object categories (value objects, entities, aggregates)

The one-model-fitting-many-increments approach persists even with DDD's bounded contexts.

### The Case Against Entities

An **entity** is defined as having identity independent of its properties (e.g., a JIRA ticket retains its identity regardless of title or description changes).

However, entities are contextual models, not fundamental reality[^3]:

- **Context-Dependent Identity**: In a personal todo app, renaming "Buy milk" to "Buy groceries" may represent a different intention, not the same entity with changed properties. The todo's identity IS its title in this context.

- **Perspective-Dependent**: Consider "Mary" in different contexts:
  - As a student enrolled in courses
  - As a member of a soccer team
  - As a daughter in a family
  - As a driving license holder

  Forcing Mary into a single `Student` object or `Person` object introduces artificial constraints. With events, there is no notion of uniqueness—only facts: "Mary got enrolled into course 'Event Sourcing 101'."

- **Domain Expert Thinking**: Domain experts rarely think in terms of entity identification. They describe events and relationships: "When a student enrolls in a course..." not "The Student entity references the Course entity."

### Aggregateless Approach

**Core insight**: Software requirements and domain invariant enforcement do not necessitate aggregates[^4].

Instead of partitioned streams:
```
Stream: Course-CS101
  - CourseCreated
  - StudentEnrolled {student: "Mary"}
  - StudentEnrolled {student: "John"}

Stream: Student-Mary
  - StudentRegistered
  - EnrolledInCourse {course: "CS101"}
```

Use a single event stream:
```
Global Event Stream:
  - CoursePublished {title: "Event Sourcing 101", ...}
  - StudentRegistered {name: "Mary", ...}
  - StudentEnrolled {studentName: "Mary", courseTitle: "Event Sourcing 101", ...}
```

Consistency is achieved through query-based context retrieval (Command Context Consistency), not aggregate boundaries.

---

## 2. Command Context Consistency (CCC)

### Motivation

Without aggregates, how do we ensure consistency? Traditional approaches have limitations[^5]:

- **Stream-level versioning**: Check stream version before append (too coarse-grained)
- **Eventual consistency**: "Will take care of all consistency needs" (impractical for everyday use)

The fundamental problem: Business rules often span multiple entities. Consider enrolling a student in a course[^6]:
- Student may only enroll in 3 courses
- Course may only have 10 students

Traditional event sourcing solutions:
1. Force artificial aggregate boundaries (which aggregate owns the invariant?)
2. Use sagas/process managers (adds complexity)
3. Accept inconsistency (unacceptable)

### The CCC Solution

**Core principle**: Each command defines its own consistency boundary through a query filter.

Command execution becomes a pipeline[^7]:
```
build query → replay → build model → check → generate → record
```

#### Command Execution Pipeline

**Pre-processing (Context Preparation)**:
1. **Build query**: Define filter criteria for relevant events
2. **Replay**: Retrieve context events matching the query
3. **Build model**: Project context into command-specific data structure

**Processing (Business Logic)**:
4. **Check**: Validate business rules against context model
5. **Generate**: Create new events based on validation results

**Post-processing (Atomic Recording)**:
6. **Record**: Two-step atomic operation:
   - Re-execute query to detect any new matching events
   - Only if context unchanged, append new events

### Two-Phase Consistency

**Phase 1 - During Command Processing**:
Check if all business rules can be applied. Only if validation passes, create success events.

**Phase 2 - During Event Recording**:
Ensure prerequisites still hold:
1. Re-execute the query
2. If no new events appear in context, nothing relevant changed
3. Only then append the generated events
4. Both steps must be atomic

This is **generalized optimistic locking** for event stores[^8]. Instead of checking a single stream version, verify that the filtered event set hasn't changed.

> **In RouteLab:** a command's filters come from its requirements, each built with `Requirement.make(cmdRegistry, name, { otherwise: refuse(error, message) }).input(S).filters((input) => ({ key: makeLineageEventFilter(...) })).validate(...)` and attached with `.require(key, requirement, (payload) => input)`. The store's `captureContext(filters)` pins the context to a sequence number, and `append(chain, { validatedAgainst: context })` fails with `OptimisticLockError` if a matching event arrived since. Existence and lifecycle are not checked here: they are enforced by the backlinks themselves (a parent must exist to be linked).

### Example: Enroll Student in Course

```typescript
command: EnrollStudent(studentName: string, courseTitle: string)

// Define what events matter for this command
query filter:
  eventType IN ['StudentEnrolled', 'StudentUnenrolled']
  AND (payload.studentName = studentName
       OR payload.courseTitle = courseTitle)

// Project retrieved events into simple model
context model: {
  studentCourseCount: number,      // How many courses this student is in
  courseTotalStudents: number      // How many students in this course
}

// Business rules
constraints:
  studentCourseCount < 3 AND courseTotalStudents < 10

// If valid, generate event
success event:
  StudentEnrolled {
    studentName: "Mary",
    courseTitle: "Event Sourcing 101",
    enrolledAt: timestamp
  }

// Record atomically:
//   1. Re-run query filter
//   2. If no new matching events since step 2, append
//   3. Otherwise abort (optimistic lock failure)
```

### Additional Examples

#### Grant Threshold Discount

Every 100th order of the day gets a 10% discount[^9]:

```typescript
command: CreateOrder(items, customerId)

query filter:
  eventType = 'OrderPlaced'
  AND timestamp >= startOfToday()

context model: {
  numberOfOrdersToday: number
}

constraints:
  if (numberOfOrdersToday + 1) % 100 === 0 then apply discount

success event:
  OrderPlaced {
    orderId: uuid(),
    items: items,
    discount: (numberOfOrdersToday + 1) % 100 === 0 ? 0.10 : 0,
    ...
  }
```

No entity IDs required—the query filters by timestamp alone.

#### Check Inventory for Order

When creating an order, verify all products are in stock[^10]:

```typescript
command: CreateOrder(customerId, orderItems: {productId, quantity}[])

query filter:
  eventType IN ['InventoryStockedUp', 'InventoryReserved',
                'InventoryReleased', 'StocktakingAdjustment']
  AND payload.productId IN (extract productIds from orderItems)

context model:
  Product[] where Product = {
    productId: string,
    availableInventory: number
  }

constraints:
  for each orderItem:
    corresponding Product.availableInventory >= orderItem.quantity

success events:
  OrderPlaced {...}
  for each orderItem:
    InventoryReserved {productId, quantity}
```

Arbitrary number of product IDs—no aggregate design needed.

### Key Insights

1. **Fine-grained consistency**: No need to reason about aggregate boundaries. Each command specifies exactly which events matter for its requirements through its query filter.

2. **Dynamic boundaries**: The consistency boundary (context) is determined at runtime by the query, not designed upfront as fixed aggregate streams.

3. **Generalized optimistic locking**: Works for any arbitrary set of events. The query defines the consistency scope, not pre-designed stream partitions.

4. **No cross-aggregate complexity**: Commands that naturally span "multiple aggregates" are simply commands with broader query filters.

5. **Eliminates aggregate boundary debates**: No more design sessions trying to guess future invariants to determine aggregate boundaries. Consistency boundaries emerge naturally from command requirements.

---

## 3. Event Scoping

### Motivation

Without entities, how do events relate to each other? Two approaches:

**Approach 1: Entity IDs (Traditional)**
```typescript
CoursePublished {
  courseId: "c-101",  // Generated ID for imaginary entity
  title: "Event Sourcing 101"
}

StudentEnrolled {
  studentName: "Mary",
  courseId: "c-101"    // Reference by entity ID
}
```

**Approach 2: Event References (Scoping)**
```typescript
CoursePublished {
  coursePublishedId: "ee803...baa8",  // Event's own ID
  title: "Event Sourcing 101"
}

StudentEnrolled {
  studentEnrolledId: "fa921...cc3d",
  studentName: "Mary",
  scopes: {
    coursePublishedId: "ee803...baa8"  // Backlink to event
  }
}
```

The traditional approach invents a "virtual thing" (course with ID c-101) that doesn't correspond to anything physical[^11]. The scoping approach recognizes that events relate to events, capturing the causal and temporal structure of what actually happened.

### Core Principle

**Events relate to events, not to entities.**

Instead of creating virtual "things" (entities) and referencing them, events reference earlier events directly. This represents the essential domain knowledge: causal and temporal relationships between real-world occurrences.

### Event Identity

Every event should have its own ID as part of its payload[^12]:

```typescript
{
  eventType: "CoursePublished",
  payload: {
    coursePublishedId: "7b1dba45...",  // Event-specific ID
    title: "Event Sourcing 101",
    instructor: "Dr. Smith"
  },
  sequenceNumber: 382932,      // Technical: position in stream
  timestamp: "2025-09-12T11:08:34"
}
```

**Separation of Concerns**:
- `sequenceNumber` and `timestamp`: Technical implementation of the event store ADT
- Event ID in payload: Domain-level reference mechanism

**ID Generation Options**:
- **UUID**: Simple, guaranteed unique within application
- **Hash (SHA256 of payload)**: Provides tamper detection (blockchain-like)
  - Advantage: Changing event data invalidates all downstream references
  - Disadvantage: Usually overkill for most applications

**Naming Convention**: Use `<eventName>Id` pattern[^13]:
- Event `CoursePublished` has ID `coursePublishedId`
- Event `StudentEnrolled` has ID `studentEnrolledId`
- Event `ThrowMade` has ID `throwMadeId`

This ensures consistent naming across all events and references.

> **In RouteLab:** the hash option won, and it is not in the payload. An event's id is the multibase-base32 SHA-256 multihash of its canonical `(tag, payload, occurredAt, backlinks)` (`packages/graph-eventstore/src/EventHash.ts`). Because backlink values are themselves ids, an id commits to the event's whole causal past (a Merkle DAG). Two devices that record a bit-identical fact get the same id: a collision is **convergence**, and the store keeps one copy (`ON CONFLICT (id) DO NOTHING`). No nonce is added. Backlink keys are named after the parent's creating act (`networkModelCreation`, `originTerminalAddition`, `actorAccountCreation`), not `<eventName>Id`.

### Scopes as Relationships

A **scope** is a container for related events[^14]. Every event can:
- Be the root of a scope (opening a new context)
- Be a member of any number of scopes (through backlinks)

Think of scopes as containers, not relationships. This makes the concept more tangible and easier to visualize than abstract "relationships."

Scopes represent:
- **Correlation**: Events naturally belong together (e.g., all throws in a bowling game)
- **Causality**: One event causes or enables another (e.g., the last throw causes game to finish)

#### Simple Scope Example

A bowling game demonstrates basic scoping[^15]:

```typescript
// Scope root
GameStarted {
  gameStartedId: "7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f",
  playerName: "Mary"
}

// Members of the game scope
ThrowMade {
  throwMadeId: "a1b2c3d4-e5f6-4789-a1b2-c3d4e5f6a789",
  pinsKnockedDown: 7,
  scopes: {
    gameStartedId: "7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f"  // Backlink to scope root
  }
}

ThrowMade {
  throwMadeId: "b2c3d4e5-f6a7-4890-b2c3-d4e5f6a7b890",
  pinsKnockedDown: 2,
  scopes: {
    gameStartedId: "7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f"  // Same scope
  }
}

GameFinished {
  gameFinishedId: "c3d4e5f6-a7b8-4901-c3d4-e5f6a7b8c901",
  finalScore: 85,
  scopes: {
    gameStartedId: "7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f"  // Closes the scope
  }
}
```

Query for all events in this game's scope:
```sql
WHERE (eventType = 'GameStarted' AND payload.gameStartedId = '7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f')
   OR payload.scopes.gameStartedId = '7f8e3d4a-5b2c-4a1e-9d8f-3c2b1a0e9d8f'
```

### Nested Scopes

Scopes can contain other scopes, forming hierarchies[^16]:

```typescript
// Outer scope: course
CoursePublished {
  coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012",
  title: "Event Sourcing 101",
  instructor: "Dr. Smith"
}

// Inner scope: student's enrollment in the course
StudentEnrolled {
  studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
  studentName: "Mary",
  scopes: {
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}

// Event within the enrollment scope
GradeAssigned {
  gradeAssignedId: "f6a7b8c9-d0e1-4234-f6a7-b8c9d0e1f234",
  grade: "A",
  scopes: {
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",    // Direct parent scope
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"      // Transitive parent scope
  }
}
```

This represents a natural hierarchy:
- Course contains multiple enrollments
- Each enrollment contains its own events (grades, attendance, etc.)

### Explicit Scope Recording

**Recommendation**: Record all parent scopes explicitly in the `scopes` field, both direct and transitive[^17].

**Why?**
- **Query efficiency**: Finding all events in a scope becomes a simple equality check, not recursive graph traversal
- **RDBMS compatibility**: SQL is not good at traversing chains of backlinks

**Trade-off**:
- Risk: Slightly error-prone (must remember to include all parent scopes)
- Benefit: Significant performance improvement for queries

Without explicit recording, finding all events in course scope would require:
1. Find `CoursePublished` with ID
2. Find all events with `coursePublishedId` in scopes
3. For each of those, check if any other events reference them
4. Repeat recursively

With explicit recording:
```sql
WHERE payload.coursePublishedId = 'd4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012'
   OR payload.scopes.coursePublishedId = 'd4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012'
```

> **In RouteLab:** the store does this recording, not the author. An event declares only its direct parents (e.g. `RouteDocumented` → `originTerminalAddition`, `destinationTerminalAddition`, `vehicleTypeAddition`, `actorAccountCreation`); on append every store computes the ancestor closure and keeps it with the event (`flat_ids`, GIN-indexed in Postgres). A lineage filter — `Filter.tag(registry, "RouteDocumented").tracesTo(id, { anyRole: "TerminalDocumented" })` — becomes `flat_ids @> [id]`. Where two paths must reach the same ancestor (both terminals in the same network model), the event declares a `commutes` rule that is checked at append.

### Retroactive Scope Creation

Scopes don't need to be planned upfront. Any event can become a scope root when a later event references it[^18]:

```typescript
// Initially, just a grade within enrollment scope
GradeAssigned {
  gradeAssignedId: "a7b8c9d0-e1f2-4345-a7b8-c9d0e1f2a345",
  grade: "B+",
  scopes: {
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}

// Later, student wants to discuss the grade
// GradeAssigned retroactively becomes a scope root
GradeDisputeStarted {
  gradeDisputeStartedId: "b8c9d0e1-f2a3-4456-b8c9-d0e1f2a3b456",
  reason: "Assignment was graded incorrectly",
  scopes: {
    gradeAssignedId: "a7b8c9d0-e1f2-4345-a7b8-c9d0e1f2a345",        // New scope root!
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}

DisputeMessageSent {
  messageId: "c9d0e1f2-a3b4-4567-c9d0-e1f2a3b4c567",
  from: "Mary",
  content: "I believe question 3 was correct",
  scopes: {
    gradeDisputeStartedId: "b8c9d0e1-f2a3-4456-b8c9-d0e1f2a3b456",
    gradeAssignedId: "a7b8c9d0-e1f2-4345-a7b8-c9d0e1f2a345",
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}

DisputeMessageSent {
  messageId: "d0e1f2a3-b4c5-4678-d0e1-f2a3b4c5d678",
  from: "Dr. Smith",
  content: "Let me review your answer",
  scopes: {
    gradeDisputeStartedId: "b8c9d0e1-f2a3-4456-b8c9-d0e1f2a3b456",
    gradeAssignedId: "a7b8c9d0-e1f2-4345-a7b8-c9d0e1f2a345",
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}

GradeDisputeResolved {
  gradeDisputeResolvedId: "e1f2a3b4-c5d6-4789-e1f2-a3b4c5d6e789",
  outcome: "Grade changed to A-",
  scopes: {
    gradeDisputeStartedId: "b8c9d0e1-f2a3-4456-b8c9-d0e1f2a3b456",
    gradeAssignedId: "a7b8c9d0-e1f2-4345-a7b8-c9d0e1f2a345",
    studentEnrolledId: "e5f6a7b8-c9d0-4123-e5f6-a7b8c9d0e123",
    coursePublishedId: "d4e5f6a7-b8c9-4012-d4e5-f6a7b8c9d012"
  }
}
```

**Key insight**: When writing `GradeAssigned`, we didn't need to anticipate that it might later become a scope root for a dispute conversation. The capability exists automatically because every event has an ID.

### Events as DAGs

Event streams with scoping form Directed Acyclic Graphs:
- **Nodes**: Events
- **Edges**: Backlinks (scopes)
- **Direction**: Always backward in time (later events reference earlier ones)
- **Acyclic**: Events cannot reference future events

This structure naturally represents:
- Temporal ordering (events happen in sequence)
- Causal relationships (one event enables or causes another)
- Domain hierarchy (courses contain enrollments, enrollments contain grades)

### Overlapping Scopes

Events can belong to multiple independent scopes simultaneously[^19]:

```typescript
StudentRegistered {
  studentRegisteredId: "f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890",
  name: "Mary"
}

CoursePublished {
  coursePublishedId: "a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901",
  title: "Event Sourcing 101"
}

// Belongs to both student and course scopes
StudentEnrolled {
  studentEnrolledId: "b4c5d6e7-f8a9-4012-b4c5-d6e7f8a9b012",
  scopes: {
    studentRegisteredId: "f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890",
    coursePublishedId: "a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901"
  }
}

// Belongs to both student and course scopes
GradeAssigned {
  gradeAssignedId: "c5d6e7f8-a9b0-4123-c5d6-e7f8a9b0c123",
  grade: "A",
  scopes: {
    studentEnrolledId: "b4c5d6e7-f8a9-4012-b4c5-d6e7f8a9b012",
    studentRegisteredId: "f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890",  // Mary's perspective
    coursePublishedId: "a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901"       // Course perspective
  }
}
```

Query patterns:
```sql
-- All events related to Mary's academic record
WHERE payload.studentRegisteredId = 'f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890'
   OR payload.scopes.studentRegisteredId = 'f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890'

-- All events related to the course
WHERE payload.coursePublishedId = 'a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901'
   OR payload.scopes.coursePublishedId = 'a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901'
```

The same events appear in both queries, naturally representing that grades belong to both student records and course records.

### Key Insights

1. **No entity invention**: Don't create artificial IDs for imaginary "things." Events reference events that actually occurred.

2. **Natural relationships**: Scopes express correlation and causality directly between occurrences, not through intermediate abstractions.

3. **Flexible granularity**: Any event can become a scope root. No upfront design required. Scopes emerge as needed.

4. **Multiple contexts**: Events naturally belong to multiple scopes (student scope, course scope, term scope, etc.) without forcing a choice.

5. **Domain knowledge captured**: The DAG structure encodes essential temporal and causal relationships from the domain.

6. **Organic growth**: Event streams with scopes aggregate facts naturally. Relationships form on-demand, retroactively, without architectural planning.

---

## 4. Vertical Slicing

### Motivation

Traditional layered architectures (Layered, Onion, Hexagonal, Clean) organize code by technical concerns, not by features[^20].

**The problem**: When implementing a feature, code scatters across layers:
- UI layer: presentation logic
- Application layer: orchestration
- Domain layer: business rules
- Infrastructure layer: persistence

**Consequences**:
1. Features cannot be located in code once implemented
2. Modifying a feature requires touching multiple layers
3. Replacing a feature requires careful extraction from all layers
4. Parallel feature development causes coordination overhead (shared domain model)

**The critical insight**: Increments (user stories, features) dissolve into code during implementation. Once a feature is built, it becomes invisible—scattered across technical boundaries. This contradicts Agility's promise of iterative, incremental development[^21].

### Vertical Slice Architecture

**Core principle**: Organize code by features (slices), not technical concerns[^22].

A **slice** is a self-contained module implementing one feature end-to-end:
- User interaction handling (UI components, API endpoints)
- Business logic (command handlers, validation)
- State access (event stream queries and projections)
- Result presentation (query projections, view models)

Jimmy Bogard (2018): "Instead of coupling across a layer, we couple vertically along a slice. Minimize coupling between slices, and maximize coupling in a slice."

**Key architectural shift**: Software design rotated 90°. Slices are vertical (spanning all concerns), layers are horizontal (technical organization). Slices become the primary organizational unit, visible in the codebase.

### Slices and the Event Stream

Traditional VSA still faces the single model problem: how can slices be independent if they share a database schema?

**Solution**: The event stream as the only shared substrate[^23].

```
┌────────────────────────────────────────────────┐
│  Feature Slices (Independent Modules)          │
│                                                 │
│  ┌──────────┐ ┌──────────┐ ┌──────────┐       │
│  │ Enroll   │ │  Assign  │ │  Dispute │  ...  │
│  │ Student  │ │  Grade   │ │  Grade   │       │
│  └────┬─────┘ └────┬─────┘ └────┬─────┘       │
│       │            │            │              │
└───────┼────────────┼────────────┼──────────────┘
        │            │            │
        └────────────┼────────────┘
                     ▼
      ┌─────────────────────────────────┐
      │   Global Event Stream           │
      │   (Append-only, no schema)      │
      └─────────────────────────────────┘
```

**Characteristics**:
- Slices don't know about each other
- Slices don't call each other directly
- Slices only interact with the event stream
- Each slice projects its own context model from events
- Slices "communicate" implicitly: one slice's events become input to another slice's queries

### Anatomy of a Slice

Slices are typically organized by feature type:

#### Command Slice Structure

A **command slice** implements a state-changing operation following the CCC pattern[^24].

**Components**:
1. **Command definition**: Input parameters and return type
2. **Authorization query builder**: Constructs the authorization context query (new)
3. **Authorization context model**: Slice-specific projection of events for auth (new)
4. **Authorization checker**: Logic to validate permissions (new)
5. **Context query builder**: Constructs the consistency context query for CCC
6. **Context model**: Slice-specific projection of retrieved events for CCC
7. **Command handler**: Business logic, validation, event generation
8. **Integration points**: API routes, UI hooks, GraphQL mutations

> **In RouteLab:** a command is one declarative definition rather than a hand-written class — `cmdRegistry.defineCommand("CreateNetworkSurveyProject", { version, summary }).withInput(S.Struct(...)).emits(["NetworkSurveyProjectCreated", "NetworkModelCreated"]).require("uniqueness", ProjectNameIsUnique, (p) => ({...})).withUserData(S.Struct({ id: eventId("UserAccountCreated") })).handlerEffect(({ payload, userData }, chain) => ...)` in `packages/commands/src/commands.ts`. The handler returns a `DraftEventChain` (`addWithRef` / `add` / `compose` / `provide`) that the store appends atomically; `apps/gql-api` turns every registered command into a GraphQL mutation. The pseudocode below shows the pattern, not this API.

**Example: EnrollStudent command slice**

```typescript
// 1. Command definition
interface EnrollStudentCommand {
  studentName: string
  courseTitle: string
}

interface EnrollStudentResult {
  success: boolean
  studentEnrolledId?: string
  reason?: string
}

// 2. Query builder for CCC context (renumbered from 2 to 5 in Components list)
function buildEnrollStudentQuery(cmd: EnrollStudentCommand) {
  return {
    eventTypes: ['StudentEnrolled', 'StudentUnenrolled'],
    filter: (e: Event) =>
      e.payload.studentName === cmd.studentName ||
      e.payload.courseTitle === cmd.courseTitle
  }
}

// 3. Context model for CCC (renumbered from 3 to 6 in Components list)
interface EnrollmentContext {
  studentCourseCount: number
  courseTotalStudents: number
  studentRegisteredId?: string
  coursePublishedId?: string
}

function projectEnrollmentContext(
  events: Event[],
  cmd: EnrollStudentCommand
): EnrollmentContext {
  const studentEnrollments = events.filter(e =>
    e.eventType === 'StudentEnrolled' &&
    e.payload.studentName === cmd.studentName
  )

  const courseEnrollments = events.filter(e =>
    e.eventType === 'StudentEnrolled' &&
    e.payload.courseTitle === cmd.courseTitle
  )

  return {
    studentCourseCount: studentEnrollments.length,
    courseTotalStudents: courseEnrollments.length,
    studentRegisteredId: events.find(e =>
      e.eventType === 'StudentRegistered' &&
      e.payload.name === cmd.studentName
    )?.payload.studentRegisteredId,
    coursePublishedId: events.find(e =>
      e.eventType === 'CoursePublished' &&
      e.payload.title === cmd.courseTitle
    )?.payload.coursePublishedId
  }
}

// 7. Command handler
class EnrollStudentSlice {
  constructor(private eventStore: EventStore) {}

  async execute(cmd: EnrollStudentCommand, actingUserId: string): Promise<EnrollStudentResult> {
    // --- Authorization Check (new step) ---
    // In a real scenario, `buildEnrollStudentAuthQuery`, `projectEnrollmentAuthContext`,
    // and `checkEnrollStudentAuthorization` would be defined similar to the ArchiveNote example.
    const isAuthorized = await this.performAuthorizationCheck(cmd, actingUserId);
    if (!isAuthorized) {
      return { success: false, reason: "Unauthorized to enroll students" };
    }
    // --- End Authorization Check ---

    // Build query
    const query = buildEnrollStudentQuery(cmd)

    // Retrieve context
    const events = await this.eventStore.query(query)

    // Project context model
    const context = projectEnrollmentContext(events, cmd)

    // Validate: student must be registered
    if (!context.studentRegisteredId) {
      return { success: false, reason: "Student not registered" }
    }

    // Validate: course must exist
    if (!context.coursePublishedId) {
      return { success: false, reason: "Course not found" }
    }

    // Validate: business rules
    if (context.studentCourseCount >= 3) {
      return { success: false, reason: "Student already in 3 courses" }
    }

    if (context.courseTotalStudents >= 10) {
      return { success: false, reason: "Course is full" }
    }

    // Generate event
    const event: Event = {
      eventType: 'StudentEnrolled',
      payload: {
        studentEnrolledId: uuid(),
        studentName: cmd.studentName,
        courseTitle: cmd.courseTitle,
        enrolledAt: new Date().toISOString(),
        scopes: {
          studentRegisteredId: context.studentRegisteredId,
          coursePublishedId: context.coursePublishedId
        }
      }
    }

    // Record with consistency check
    await this.eventStore.appendWithConsistencyCheck(query, [event])

    return {
      success: true,
      studentEnrolledId: event.payload.studentEnrolledId
    }
  }

  private async performAuthorizationCheck(cmd: EnrollStudentCommand, userId: string): Promise<boolean> {
    // This is a simplified placeholder. In a real application, this would involve:
    // 1. buildAuthQuery for EnrollStudent based on command and userId
    // 2. Querying the event store for relevant events (e.g., UserCreated with roles)
    // 3. Projecting an AuthContext (e.g., { userRole: 'Admin' })
    // 4. Checking authorization (e.g., return authContext.userRole === 'Admin')
    console.log(`Performing authorization check for user ${userId} to enroll student ${cmd.studentName} in ${cmd.courseTitle}`);
    // For demonstration, let's assume 'adminUser' is authorized
    return userId === 'adminUser';
  }
}

// 8a. Integration: API endpoint (updated to pass userId)
app.post('/api/enroll-student', async (req, res) => {
  const slice = new EnrollStudentSlice(eventStore)
  // Assume userId is extracted from request context (e.g., auth token)
  const actingUserId = req.context.userId || 'anonymous';
  const result = await slice.execute(req.body, actingUserId)
  res.json(result)
})

// 8b. Integration: React hook (updated to pass userId)
function useEnrollStudent() {
  const eventStore = useEventStore()
  // Assume userId is available from an auth context
  const actingUserId = useAuth().userId;

  return useMutation(async (cmd: EnrollStudentCommand) => {
    const slice = new EnrollStudentSlice(eventStore)
    return slice.execute(cmd, actingUserId)
  })
}

// 8c. Integration: GraphQL mutation (Pothos) (updated to pass userId)
builder.mutationField('enrollStudent', (t) =>
  t.field({
    type: EnrollStudentResultType,
    args: {
      studentName: t.arg.string({ required: true }),
      courseTitle: t.arg.string({ required: true })
    },
    resolve: async (_, args, ctx) => {
      const slice = new EnrollStudentSlice(ctx.eventStore)
      // Assume userId is available from GraphQL context
      const actingUserId = ctx.userId;
      return slice.execute(args, actingUserId)
    }
  })
)
```

**File organization**:
```
src/slices/enroll-student/
  ├── command.ts           # Command & result types
  ├── auth-query.ts        # Authorization query builder (new)
  ├── auth-context.ts      # Authorization context model & projection (new)
  ├── auth-checker.ts      # Authorization logic (new)
  ├── query.ts             # CCC Query builder
  ├── context.ts           # CCC Context model & projection
  ├── handler.ts           # Command handler
  ├── api.ts               # REST endpoint
  ├── graphql.ts           # GraphQL mutation
  ├── hooks.ts             # React hooks
  └── __tests__/
      └── handler.test.ts  # Slice tests
```

#### Authorization in Command Slices

> **In RouteLab:** see [`../authorization.md`](../authorization.md) for how commands and reads are authorized today and for the planned graph-authorization work (roadmap W5).

Authorization, much like consistency, is a concern that needs to be addressed for every command. By leveraging the same principles of event querying and context building, authorization can be woven directly into the command slice, ensuring that only permitted operations proceed.

**Core Principle**: Before executing the business logic of a command, an authorization query is performed to build a minimal context necessary to verify the user's permissions for that specific command.

The authorization check acts as an early-exit mechanism within the command slice, preventing unauthorized operations from consuming further resources or attempting to violate business rules.

**Authorization Pipeline within a Command Slice**:

1.  **Authorization Query**: A specific query is formulated based on the command, the requesting user's identifier, and any relevant command parameters (e.g., the ID of the resource being acted upon). This query retrieves the events necessary to establish the relationship between the user, the command, and the affected resources.
2.  **Replay & Build Auth Model**: The events returned by the authorization query are replayed to construct a concise "authorization model." This model contains the facts needed for the permission check.
3.  **Check Authorization**: A function evaluates the authorization model against predefined rules. If the user is not authorized, the command execution is halted, and an appropriate error is returned.

#### Example: Authorizing `ArchiveNote` in a Multi-Tenant App

Let's revisit the `ArchiveNote` command in a multi-tenant application. A user can only archive a note if it belongs to the same organization as the user.

`command: ArchiveNote(noteId: string, userId: string)`

**1. Authorization Query (`buildArchiveNoteAuthQuery`)**:

The authorization query needs to identify the `OrganizationCreated` event that scopes both the `NoteCreated` event and the `UserCreated` event.

```typescript
function buildArchiveNoteAuthQuery(cmd: ArchiveNoteCommand, userId: string) {
  return {
    eventTypes: ['NoteCreated', 'UserCreated', 'OrganizationCreated'],
    filter: (e: Event) => {
      // Look for the specific NoteCreated event
      if (e.eventType === 'NoteCreated' && e.payload.noteId === cmd.noteId) {
        return true
      }
      // Look for the UserCreated event for the acting user
      if (e.eventType === 'UserCreated' && e.payload.userId === userId) {
        return true
      }
      // Look for any OrganizationCreated events that might be referenced
      if (e.eventType === 'OrganizationCreated') {
        return true
      }
      return false
    }
  }
}
```

**2. Replay & Build Auth Model (`projectArchiveNoteAuthContext`)**:

This function projects the events into a model that links the note and user to their respective organizations (or the common organization). Thanks to explicit scope recording, we can directly access `organizationCreatedId` from `scopes`.

```typescript
interface ArchiveNoteAuthContext {
  noteOrganizationId?: string;
  userOrganizationId?: string;
}

function projectArchiveNoteAuthContext(
  events: Event[],
  cmd: ArchiveNoteCommand,
  userId: string
): ArchiveNoteAuthContext {
  const noteCreated = events.find(e => e.eventType === 'NoteCreated' && e.payload.noteId === cmd.noteId);
  const userCreated = events.find(e => e.eventType === 'UserCreated' && e.payload.userId === userId);

  return {
    noteOrganizationId: noteCreated?.payload.scopes?.organizationCreatedId, // Assuming organizationCreatedId is explicitly recorded
    userOrganizationId: userCreated?.payload.scopes?.organizationCreatedId, // Assuming organizationCreatedId is explicitly recorded
  };
}
```

**3. Check Authorization (`checkArchiveNoteAuthorization`)**:

```typescript
function checkArchiveNoteAuthorization(context: ArchiveNoteAuthContext): boolean {
  // Both note and user must belong to an organization, and they must be the same organization
  return context.noteOrganizationId !== undefined &&
         context.userOrganizationId !== undefined &&
         context.noteOrganizationId === context.userOrganizationId;
}
```

This authorization check is executed at the very beginning of the `ArchiveNote` command handler. If `checkArchiveNoteAuthorization` returns `false`, the command is rejected immediately, providing a secure and efficient authorization mechanism. This approach leverages the event graph and explicit scope recording to derive permissions from the system's history of facts.

#### Query Slice Structure

A **query slice** reads events and projects them for display.

**Components**:
1. **Query definition**: Input parameters and return type
2. **Event query**: Filter criteria for relevant events
3. **View model**: Slice-specific projection for presentation
4. **Query handler**: Projection logic
5. **Integration points**: API routes, UI hooks, GraphQL queries

**Example: GetStudentTranscript query slice**

```typescript
// 1. Query definition
interface GetTranscriptQuery {
  studentName: string
}

interface CourseGrade {
  courseTitle: string
  enrolledAt: string
  grade: string | 'In Progress'
}

interface StudentTranscript {
  studentName: string
  courses: CourseGrade[]
  gpa: number
}

// 2. Event query builder
function buildTranscriptQuery(query: GetTranscriptQuery) {
  return {
    eventTypes: ['StudentRegistered', 'StudentEnrolled', 'GradeAssigned'],
    filter: (e: Event) =>
      e.payload.studentName === query.studentName ||
      e.payload.scopes?.studentRegisteredId === getStudentId(query.studentName)
  }
}

// 3 & 4. View model projection & query handler
class GetStudentTranscriptSlice {
  constructor(private eventStore: EventStore) {}

  async execute(query: GetTranscriptQuery): Promise<StudentTranscript | null> {
    const eventQuery = buildTranscriptQuery(query)
    const events = await this.eventStore.query(eventQuery)

    // Find student registration
    const registration = events.find(e =>
      e.eventType === 'StudentRegistered' &&
      e.payload.name === query.studentName
    )

    if (!registration) return null

    // Build transcript
    const enrollments = events.filter(e =>
      e.eventType === 'StudentEnrolled' &&
      e.payload.studentName === query.studentName
    )

    const courses: CourseGrade[] = enrollments.map(enrollment => {
      const grade = events.find(e =>
        e.eventType === 'GradeAssigned' &&
        e.payload.scopes.studentEnrolledId === enrollment.payload.studentEnrolledId
      )

      return {
        courseTitle: enrollment.payload.courseTitle,
        enrolledAt: enrollment.payload.enrolledAt,
        grade: grade?.payload.grade || 'In Progress'
      }
    })

    return {
      studentName: query.studentName,
      courses,
      gpa: this.calculateGPA(courses)
    }
  }

  private calculateGPA(courses: CourseGrade[]): number {
    const completedCourses = courses.filter(c => c.grade !== 'In Progress')
    if (completedCourses.length === 0) return 0

    const gradePoints = { 'A': 4.0, 'B': 3.0, 'C': 2.0, 'D': 1.0, 'F': 0.0 }
    const sum = completedCourses.reduce((acc, c) =>
      acc + (gradePoints[c.grade[0]] || 0), 0
    )

    return sum / completedCourses.length
  }
}

// 5a. Integration: GraphQL query (Pothos)
builder.queryField('studentTranscript', (t) =>
  t.field({
    type: StudentTranscriptType,
    nullable: true,
    args: {
      studentName: t.arg.string({ required: true })
    },
    resolve: async (_, args, ctx) => {
      const slice = new GetStudentTranscriptSlice(ctx.eventStore)
      return slice.execute(args)
    }
  })
)

// 5b. Integration: React hook
function useStudentTranscript(studentName: string) {
  const eventStore = useEventStore()

  return useQuery(['transcript', studentName], async () => {
    const slice = new GetStudentTranscriptSlice(eventStore)
    return slice.execute({ studentName })
  })
}
```

**File organization**:
```
src/slices/get-student-transcript/
  ├── query.ts             # Query definition & event query
  ├── projection.ts        # View model & projection logic
  ├── handler.ts           # Query handler
  ├── graphql.ts           # GraphQL query
  ├── hooks.ts             # React hooks
  └── __tests__/
      └── projection.test.ts
```

### Communication Between Slices

Slices never call each other directly. They communicate implicitly through the event stream:

```typescript
// EnrollStudent slice appends event:
StudentEnrolled {
  studentEnrolledId: "d6e7f8a9-b0c1-4234-d6e7-f8a9b0c1d234",
  studentName: "Mary",
  courseTitle: "Event Sourcing 101",
  scopes: {
    studentRegisteredId: "f2a3b4c5-d6e7-4890-f2a3-b4c5d6e7f890",
    coursePublishedId: "a3b4c5d6-e7f8-4901-a3b4-c5d6e7f8a901"
  }
}

// Later, AssignGrade slice reads this event:
class AssignGradeSlice {
  async execute(cmd: AssignGradeCommand) {
    const query = {
      eventTypes: ['StudentEnrolled', 'GradeAssigned'],
      filter: (e: Event) =>
        e.payload.studentName === cmd.studentName &&
        e.payload.courseTitle === cmd.courseTitle
    }

    const events = await this.eventStore.query(query)

    // Check: student must be enrolled
    const enrollment = events.find(e => e.eventType === 'StudentEnrolled')
    if (!enrollment) {
      return { success: false, reason: "Student not enrolled in course" }
    }

    // Check: grade not already assigned
    const existingGrade = events.find(e => e.eventType === 'GradeAssigned')
    if (existingGrade) {
      return { success: false, reason: "Grade already assigned" }
    }

    // Generate event referencing enrollment
    const event = {
      eventType: 'GradeAssigned',
      payload: {
        gradeAssignedId: uuid(),
        grade: cmd.grade,
        scopes: {
          studentEnrolledId: enrollment.payload.studentEnrolledId,
          studentRegisteredId: enrollment.payload.scopes.studentRegisteredId,
          coursePublishedId: enrollment.payload.scopes.coursePublishedId
        }
      }
    }

    await this.eventStore.appendWithConsistencyCheck(query, [event])
    return { success: true }
  }
}
```

The `AssignGrade` slice discovers the enrollment through event queries, not through direct coupling to `EnrollStudent` slice.

### Stack Integration

The ideal: slices span the entire stack from UI to event store[^25].

**Full-stack slice example**:
```
EnrollStudent Slice:
  ┌─────────────────────────────┐
  │ UI (React component/hook)   │
  ├─────────────────────────────┤
  │ API (GraphQL mutation)      │
  ├─────────────────────────────┤
  │ Business Logic (handler)    │
  ├─────────────────────────────┤
  │ Event Store (queries/writes)│
  └─────────────────────────────┘
```

**Composability requirements**:
- React: Hooks enable slice-level UI composition
- GraphQL (Pothos): Schema builders enable modular API assembly
- Event store: Single shared instance, queried independently by each slice

**Assembling the GraphQL API**:
```typescript
// Each slice contributes its own schema pieces
import { enrollStudentMutation } from './slices/enroll-student/graphql'
import { assignGradeMutation } from './slices/assign-grade/graphql'
import { studentTranscriptQuery } from './slices/get-student-transcript/graphql'

// Schema assembly happens at application level
const schema = builder.toSchema()
```

**Practical note**: Full stack integration depends on technology choices. Some parts may need to be assembled at application boundaries (e.g., GraphQL schema, React app), but slice code remains independent and self-contained.

### Shared Code and Optimization

Slices are independent by default, but sharing is possible:

**Acceptable sharing**:
1. **Domain functions**: Pure functions (e.g., GPA calculation, grade validation)
2. **Event type definitions**: Shared type definitions for events
3. **Utility functions**: Generic helpers (UUID generation, date formatting)

**Runtime optimization sharing**:
1. **Cached projections**: Multiple slices can share a read model cache
2. **Denormalized views**: Materialized projections updated by triggers

**Example of shared domain logic**:
```typescript
// shared/domain/grading.ts
export function calculateGPA(grades: string[]): number {
  const gradePoints = { 'A': 4.0, 'B': 3.0, 'C': 2.0, 'D': 1.0, 'F': 0.0 }
  const sum = grades.reduce((acc, g) => acc + (gradePoints[g[0]] || 0), 0)
  return sum / grades.length
}

// Used by multiple slices:
// - GetStudentTranscript (query)
// - GenerateDegreeAudit (query)
// - CalculateHonorsEligibility (query)
```

### Testing Slices

Slices are testable through dependency injection with in-memory event stores:

```typescript
describe('EnrollStudentSlice', () => {
  let eventStore: InMemoryEventStore
  let slice: EnrollStudentSlice

  beforeEach(() => {
    eventStore = new InMemoryEventStore()
    slice = new EnrollStudentSlice(eventStore)
  })

  it('should enroll student when under capacity', async () => {
    // Arrange: populate event store
    await eventStore.append([
      {
        eventType: 'CoursePublished',
        payload: {
          coursePublishedId: 'e7f8a9b0-c1d2-4345-e7f8-a9b0c1d2e345',
          title: 'Event Sourcing 101',
          capacity: 10
        }
      },
      {
        eventType: 'StudentRegistered',
        payload: {
          studentRegisteredId: 'f8a9b0c1-d2e3-4456-f8a9-b0c1d2e3f456',
          name: 'Mary'
        }
      }
    ])

    // Act
    const result = await slice.execute({
      studentName: 'Mary',
      courseTitle: 'Event Sourcing 101'
    })

    // Assert
    expect(result.success).toBe(true)
    expect(result.studentEnrolledId).toBeDefined()

    const events = await eventStore.getAllEvents()
    expect(events).toContainEqual(
      expect.objectContaining({
        eventType: 'StudentEnrolled',
        payload: expect.objectContaining({
          studentName: 'Mary',
          courseTitle: 'Event Sourcing 101'
        })
      })
    )
  })

  it('should reject when course is full', async () => {
    // Arrange: course with 10 students already enrolled
    await eventStore.append([
      {
        eventType: 'CoursePublished',
        payload: { coursePublishedId: 'a9b0c1d2-e3f4-4567-a9b0-c1d2e3f4a567', title: 'Event Sourcing 101' }
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        eventType: 'StudentEnrolled',
        payload: {
          studentEnrolledId: `${i}0b1c2d3-e4f5-4678-${i}0b1-c2d3e4f5${i}678`,
          studentName: `Student${i}`,
          courseTitle: 'Event Sourcing 101',
          scopes: { coursePublishedId: 'a9b0c1d2-e3f4-4567-a9b0-c1d2e3f4a567' }
        }
      }))
    ])

    // Act
    const result = await slice.execute({
      studentName: 'Mary',
      courseTitle: 'Event Sourcing 101'
    })

    // Assert
    expect(result.success).toBe(false)
    expect(result.reason).toBe('Course is full')
  })
})
```

**Testing benefits**:
- No database setup required
- Fast: runs in memory
- Isolated: each test starts with clean state
- Focused: tests one slice at a time

### Slice Documentation

Documentation is critical for understanding the system at a high level.

**What to document per slice**:
1. **Purpose**: What feature does this slice implement?
2. **Commands/Queries**: Input and output contracts
3. **Events generated**: What events does this slice produce?
4. **Events consumed**: What events does this slice query?
5. **Context query**: How does this slice define its consistency boundary?
6. **Business rules**: What invariants does this slice enforce?
7. **Event DAG participation**: What scopes does this slice create/use?

**Documentation tools**:

[Event Catalog](https://www.eventcatalog.dev/) provides a TypeScript SDK for generating documentation from code:

```typescript
// slices/enroll-student/catalog.ts
import { defineCommand, defineEvent } from '@eventcatalog/sdk'

export const enrollStudentCommand = defineCommand({
  name: 'EnrollStudent',
  version: '1.0.0',
  summary: 'Enroll a student in a course',
  producers: ['student-enrollment-ui'],
  consumers: ['enroll-student-handler'],
  schema: {
    studentName: 'string',
    courseTitle: 'string'
  }
})

export const studentEnrolledEvent = defineEvent({
  name: 'StudentEnrolled',
  version: '1.0.0',
  summary: 'A student successfully enrolled in a course',
  producers: ['enroll-student-handler'],
  consumers: ['assign-grade-handler', 'get-transcript-query'],
  schema: {
    studentEnrolledId: 'string',
    studentName: 'string',
    courseTitle: 'string',
    enrolledAt: 'ISO8601',
    scopes: {
      studentRegisteredId: 'string',
      coursePublishedId: 'string'
    }
  }
})

export const enrollStudentSliceDoc = {
  command: enrollStudentCommand,
  eventsProduced: [studentEnrolledEvent],
  eventsConsumed: ['StudentRegistered', 'CoursePublished', 'StudentEnrolled'],
  contextQuery: {
    description: 'Retrieves all enrollment events for the student and course',
    eventTypes: ['StudentEnrolled', 'StudentUnenrolled'],
    filter: 'studentName OR courseTitle matches command parameters'
  },
  businessRules: [
    'Student must be registered',
    'Course must exist',
    'Student may only enroll in 3 courses maximum',
    'Course capacity must not exceed 10 students'
  ],
  scopeParticipation: {
    creates: ['studentEnrolledId scope'],
    uses: ['studentRegisteredId scope', 'coursePublishedId scope']
  }
}
```

**Generated documentation benefits**:
- **Slice catalog**: Browse all slices and their responsibilities
- **Event flow diagrams**: Visualize which slices produce/consume which events
- **DAG visualization**: See event scope relationships
- **API contracts**: Auto-generated from TypeScript types
- **Change tracking**: Documentation evolves with code

**Custom documentation for this architecture**:

While Event Catalog's current focus is on traditional aggregates and services, it can be extended to document:
- **Slice registry**: List of all command and query slices
- **Context queries**: Visual representation of CCC query filters
- **Event DAGs**: Graph showing scope relationships
- **Slice dependencies**: Which slices read events produced by others (implicit coupling)

### Key Insights

1. **Features visible in code**: Each slice is a localized, identifiable module representing one feature

2. **Parallel development**: No shared mutable structures (except append-only event stream) enables true parallel work

3. **Easy evolution**: Add slices, modify slices, remove slices without coordinating with other slices

4. **Consistent structure**: All slices follow CCC pattern (command slices) or query projection pattern (query slices)

5. **Natural testing**: Slice tests are fast, isolated, require no infrastructure setup

6. **Stack composability**: Slices can span from UI to event store when technology stack supports composition

7. **Agility realized**: Architecture finally supports incremental, iterative development without code sprawl or feature dissolution

8. **Documentation as code**: Slice documentation generated from implementation keeps high-level understanding synchronized with reality

---

## 5. Event Store Implementation

### Core Requirements

An event store for this architecture must support:

1. **Append-only semantics**: Events are immutable once written
2. **Temporal ordering**: Events retrievable in order of occurrence
3. **Efficient querying**: Filter by event type, payload properties, and scopes
4. **Atomic consistency checks**: CCC's two-phase append with query re-execution
5. **Event identity**: Each event has a unique ID for scope references
6. **Scope traversal**: Query events by direct or transitive scope membership

### RDBMS Implementation

The simplest implementation uses a single table in a relational database[^26]:

> **In RouteLab:** the Postgres store (`GraphEventStoreClientPostgres.ts`) uses one table of `id TEXT PRIMARY KEY` (the content address), `sequence_number` (identity column), `tag`, `payload JSONB`, `backlinks JSONB` (direct parents only), `flat_ids JSONB` (ancestor closure, GIN-indexed), `occurred_at`, `persisted_at`, `synced_at`. The two limitations listed below are answered by `flat_ids` (closure computed by the store, so nothing to forget) and by named backlink keys plus `commutes` rules declared in the registry. The same `EventStore` interface is also implemented over SQLite (mobile), a key-value store and memory.

```sql
CREATE TABLE events (
  sequence_number BIGSERIAL PRIMARY KEY,
  event_id UUID NOT NULL UNIQUE,
  event_type VARCHAR(255) NOT NULL,
  payload JSONB NOT NULL,
  scopes JSONB,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Indexes for efficient querying
  INDEX idx_event_type ON events(event_type),
  INDEX idx_timestamp ON events(timestamp),
  INDEX idx_payload_gin ON events USING GIN(payload),
  INDEX idx_scopes_gin ON events USING GIN(scopes)
);
```

**Event structure**:
```typescript
interface StoredEvent {
  sequenceNumber: number      // Auto-incrementing position
  eventId: string             // UUID for scope references
  eventType: string           // Event type name
  payload: object             // Event-specific data including own ID
  scopes: object | null       // Parent scope IDs (optional)
  timestamp: Date             // When event was recorded
}
```

**Example event row**:
```json
{
  "sequence_number": 42,
  "event_id": "b1c2d3e4-f5a6-4789-b1c2-d3e4f5a6b789",
  "event_type": "StudentEnrolled",
  "payload": {
    "studentEnrolledId": "b1c2d3e4-f5a6-4789-b1c2-d3e4f5a6b789",
    "studentName": "Mary",
    "courseTitle": "Event Sourcing 101",
    "enrolledAt": "2025-09-12T14:30:00Z"
  },
  "scopes": {
    "studentRegisteredId": "c2d3e4f5-a6b7-4890-c2d3-e4f5a6b7c890",
    "coursePublishedId": "d3e4f5a6-b7c8-4901-d3e4-f5a6b7c8d901"
  },
  "timestamp": "2025-09-12T14:30:00.123Z"
}
```

**Query patterns**:

```sql
-- All events in a course scope
SELECT * FROM events
WHERE event_type = 'CoursePublished' AND payload->>'coursePublishedId' = 'd3e4f5a6-b7c8-4901-d3e4-f5a6b7c8d901'
   OR scopes->>'coursePublishedId' = 'd3e4f5a6-b7c8-4901-d3e4-f5a6b7c8d901'
ORDER BY sequence_number;

-- CCC context query for enrollment
SELECT * FROM events
WHERE event_type IN ('StudentEnrolled', 'StudentUnenrolled')
  AND (payload->>'studentName' = 'Mary'
       OR payload->>'courseTitle' = 'Event Sourcing 101')
ORDER BY sequence_number;

-- Atomic append with consistency check
BEGIN;
  -- Re-execute context query
  SELECT COUNT(*) FROM events
  WHERE event_type IN ('StudentEnrolled', 'StudentUnenrolled')
    AND (payload->>'studentName' = 'Mary'
         OR payload->>'courseTitle' = 'Event Sourcing 101')
    AND sequence_number > :last_seen_sequence;

  -- If count = 0, no new events; safe to append
  INSERT INTO events (event_id, event_type, payload, scopes)
  VALUES (:event_id, :event_type, :payload::jsonb, :scopes::jsonb);
COMMIT;
```

**Advantages**:
- Simple: single table, standard SQL operations
- Mature tooling: PostgreSQL is battle-tested
- JSONB indexes: efficient filtering on payload and scopes
- Transactions: native support for CCC atomic operations

**Limitations**:
1. **Scope traversal**: Must store all transitive parent scopes in `scopes` field
   - Error-prone: easy to forget a parent scope
   - Redundant: same scope IDs repeated in many events

2. **Scope semantics lost**: All scope relationships are generic pointers
   - No distinction between causation vs. correlation
   - Relationship meaning exists only in documentation/code

### Graph Database Implementation

Graph databases naturally model event DAGs with explicit relationship semantics.

**Schema design** (using Neo4j/Cypher as example):

```cypher
// Event node
CREATE (e:Event {
  eventId: 'e4f5a6b7-c8d9-4012-e4f5-a6b7c8d9e012',
  sequenceNumber: 42,
  eventType: 'StudentEnrolled',
  payload: {
    studentName: 'Mary',
    courseTitle: 'Event Sourcing 101',
    enrolledAt: '2025-09-12T14:30:00Z'
  },
  timestamp: datetime('2025-09-12T14:30:00.123Z')
})

// Scope relationships with semantic meaning
CREATE (enrollment:Event {eventType: 'StudentEnrolled', ...})
CREATE (student:Event {eventType: 'StudentRegistered', ...})
CREATE (course:Event {eventType: 'CoursePublished', ...})

// Explicit relationship semantics
CREATE (enrollment)-[:SUBJECT {meaning: 'student performing action'}]->(student)
CREATE (enrollment)-[:OBJECT {meaning: 'course being acted upon'}]->(course)
CREATE (enrollment)-[:WITHIN_SCOPE]->(student)
CREATE (enrollment)-[:WITHIN_SCOPE]->(course)
```

**Relationship types**:
- `WITHIN_SCOPE`: Generic scope membership (backward compatible)
- `CAUSED_BY`: Causal relationship (e.g., last throw causes game finish)
- `SUBJECT`: Subject of an action (e.g., student enrolling)
- `OBJECT`: Object being acted upon (e.g., course being enrolled in)
- `RELATES_TO`: General correlation without specific semantics

**Query patterns**:

```cypher
// All events in course scope (transitive, automatic traversal)
MATCH (root:Event {eventId: 'f5a6b7c8-d9e0-4123-f5a6-b7c8d9e0f123'})
MATCH (event:Event)-[:WITHIN_SCOPE*]->(root)
RETURN event
ORDER BY event.sequenceNumber

// CCC context query
MATCH (e:Event)
WHERE e.eventType IN ['StudentEnrolled', 'StudentUnenrolled']
  AND (e.payload.studentName = 'Mary'
       OR e.payload.courseTitle = 'Event Sourcing 101')
RETURN e
ORDER BY e.sequenceNumber

// Find all events caused by a specific event
MATCH (cause:Event {eventId: 'a6b7c8d9-e0f1-4234-a6b7-c8d9e0f1a234'})
MATCH (effect:Event)-[:CAUSED_BY]->(cause)
RETURN effect

// Trace causal chain
MATCH path = (effect:Event)-[:CAUSED_BY*]->(root:Event)
WHERE effect.eventId: 'b7c8d9e0-f1a2-4345-b7c8-d9e0f1a2b345'
RETURN path
```

**Advantages over RDBMS**:

1. **No transitive scope redundancy**: Store only direct parent scopes
   - Relationships model immediate connections
   - Transitive queries handled by graph traversal
   - Less error-prone: can't forget to include transitive parents

2. **Explicit relationship semantics**: Edge types encode meaning
   - `CAUSED_BY` vs `SUBJECT` vs `WITHIN_SCOPE` distinguished in data
   - Queryable: find all causal relationships, all subject-action pairs
   - Self-documenting: relationship meaning in schema, not just docs

3. **Natural DAG queries**: Graph traversal built-in
   - Find all ancestors/descendants of an event
   - Trace causal chains
   - Detect cycles (should never exist in event DAG)

4. **Visualization**: Graph databases excel at visualizing relationships
   - Event DAG rendering for documentation
   - Scope hierarchy visualization
   - Causal chain exploration

**Challenges**:

1. **Temporal ordering**: Graph DBs don't inherently order nodes
   - Solution: Store `sequenceNumber` property, order by it in queries
   - Less natural than RDBMS sequence semantics

2. **Consistency model**: Graph DB transactions differ from RDBMS
   - CCC atomic operations may require different implementation
   - Neo4j supports ACID transactions, but check specific DB capabilities

3. **Tooling maturity**: Less mature than PostgreSQL
   - Fewer ORMs, monitoring tools, operational experience
   - Smaller community, fewer Stack Overflow answers

### Hybrid Approach: PostgreSQL with Apache AGE

> **In RouteLab:** not adopted. Closure containment on `flat_ids` covers the transitive queries; projections are built by imperative projectors and pg_trickle stream tables.

[Apache AGE](https://age.apache.org/) (A Graph Extension) adds graph capabilities to PostgreSQL:

```sql
-- Create graph
SELECT * FROM ag_catalog.create_graph('event_graph');

-- Still store events in regular table for efficient temporal queries
CREATE TABLE events (...); -- Same as RDBMS implementation

-- Create graph nodes from events
SELECT * FROM ag_catalog.cypher('event_graph', $$
  MATCH (e:Event)
  WHERE e.event_id = 'd9e0f1a2-b3c4-4567-d9e0-f1a2b3c4d567'
  CREATE (e)-[:SUBJECT {meaning: 'student'}]->(:Event {event_id: 'e0f1a2b3-c4d5-4678-e0f1-a2b3c4d5e678'})
  CREATE (e)-[:OBJECT {meaning: 'course'}]->(:Event {event_id: 'f1a2b3c4-d5e6-4789-f1a2-b3c4d5e6f789'})
$$) as (result agtype);

-- Query events temporally (standard SQL)
SELECT * FROM events
WHERE event_type = 'StudentEnrolled'
ORDER BY sequence_number;

-- Query event relationships (Cypher)
SELECT * FROM ag_catalog.cypher('event_graph', $$
  MATCH (e:Event {event_id: 'c8d9e0f1-a2b3-4456-c8d9-e0f1a2b3c456'})
  MATCH (e)-[:SUBJECT]->(subject)
  RETURN subject
$$) as (subject agtype);
```

**Best of both worlds**:
- RDBMS strengths: temporal ordering, mature tooling, efficient querying
- Graph strengths: relationship semantics, transitive traversal, visualization
- Single database: no data synchronization between systems
- PostgreSQL ecosystem: proven reliability, extensive tooling

**Trade-offs**:
- More complex: dual query mechanisms (SQL + Cypher)
- AGE maturity: newer extension, less battle-tested than pure PostgreSQL
- Learning curve: team must understand both relational and graph models

### Relationship Semantics in Documentation

Regardless of implementation, scope relationships should be documented:

**In RDBMS approach**, document in Event Catalog:

```typescript
export const studentEnrolledEvent = defineEvent({
  name: 'StudentEnrolled',
  version: '1.0.0',
  scopes: [
    {
      eventType: 'StudentRegistered',
      relationship: 'SUBJECT',
      meaning: 'The student performing the enrollment action'
    },
    {
      eventType: 'CoursePublished',
      relationship: 'OBJECT',
      meaning: 'The course being enrolled in'
    }
  ]
})
```

**In graph approach**, relationship types ARE the documentation:

```cypher
// Schema constraints enforce relationship semantics
CREATE CONSTRAINT relationship_meaning
  FOR ()-[r:SUBJECT]->()
  REQUIRE r.meaning IS NOT NULL

// Queryable relationship catalog
MATCH ()-[r]->()
RETURN DISTINCT type(r) as relationship, r.meaning
```

### Implementation Recommendation

**Start simple**: PostgreSQL with JSONB scopes
- Fastest to implement
- Lowest operational complexity
- Sufficient for most applications

**Evolve to hybrid** if/when:
- Event DAGs become complex with deep nesting
- Need to query relationship semantics frequently
- Want visual exploration of event relationships
- Team comfortable with graph concepts

**Pure graph database** only if:
- Application is heavily relationship-oriented
- Graph traversal is primary query pattern
- Team has graph database expertise
- Willing to build tooling for temporal ordering

### Key Insights

1. **RDBMS is sufficient**: Single table with JSONB handles most requirements elegantly

2. **Transitive scope storage is pragmatic**: Trading slight redundancy for query simplicity is often worth it

3. **Relationship semantics matter**: Whether stored in edges (graph) or documentation (RDBMS), clarify scope meanings

4. **Hybrid provides gradual path**: Start with PostgreSQL, add AGE when graph features needed

5. **Implementation choice is orthogonal**: The architecture's concepts (CCC, scoping, slicing) work with any storage

---

## Conclusion

These five interconnected ideas form a coherent approach to event sourcing that removes traditional barriers to agility:

1. **Aggregateless Event Sourcing** eliminates upfront aggregate boundary design
2. **Command Context Consistency (CCC)** provides fine-grained consistency without aggregates
3. **Event Scoping** represents domain relationships directly between events, not through artificial entities
4. **Vertical Slicing** keeps features localized and visible in code
5. **Flexible Event Store Implementation** supports the architecture with simple or sophisticated storage strategies

Together, they enable:
- Incremental development without architectural overhead
- Parallel feature work without coordination
- Flexible evolution without migration complexity
- Natural testing without infrastructure dependencies
- True agility: rapidly delivering value in small, focused increments

The event stream becomes the universal substrate—a simple, append-only log of facts from which each feature independently projects exactly what it needs, when it needs it.

---

## Sources

Ralf Westphal's articles, which the footnotes below cite by title:

- [True Agility Requires Event Sourcing](https://ralfwestphal.substack.com/p/true-agility-requires-event-sourcing): why aggregates and a single model block incremental development, and why events don't.
- [Command Context Consistency](https://ralfwestphal.substack.com/p/command-context-consistency): each command defines the slice of history it must be consistent with, instead of an aggregate boundary. This is the model behind the command registry and its requirements.
- [Slice me nice](https://ralfwestphal.substack.com/p/slice-me-nice): features as command and query slices that share only the event stream.
- [Scoping Events](https://ralfwestphal.substack.com/p/scoping-events): hierarchical chains of events instead of domain models. Events reference the events that scope them, which became this library's backlinks and its event DAG.

[^1]: See "Command Context Consistency" article, introduction
[^2]: See "True Agility Requires Event Sourcing" article, section on DDD's mixed contribution
[^3]: See "Scoping Events" article, discussion of Mary as student/team member/daughter
[^4]: See "Command Context Consistency" article, examples of enrolling students in courses
[^5]: See "Command Context Consistency" article, "What's consistency anyway?" section
[^6]: See "Command Context Consistency" article, "Enroll student in course" example
[^7]: See "Command Context Consistency" article, command execution pipeline pseudocode
[^8]: See "Command Context Consistency" article, "Persisting consistency" section
[^9]: See "Command Context Consistency" article, "Grant a threshold discount" example
[^10]: See "Command Context Consistency" article, "Checking inventory upon order creation" example
[^11]: See "Scoping Events" article, bowling game example
[^12]: See "Scoping Events" article, event structure with sequenceNumber vs event ID
[^13]: See "Scoping Events" article, naming convention for event IDs
[^14]: See "Scoping Events" article, introduction to scopes concept
[^15]: See "Scoping Events" article, bowling game scope example
[^16]: See "Scoping Events" article, nested scopes with student enrollment
[^17]: See "Scoping Events" article, explicit scope recording recommendation
[^18]: See "Scoping Events" article, retroactive scope creation
[^19]: See "Scoping Events" article, overlapping scopes discussion
[^20]: See "True Agility Requires Event Sourcing" article, critique of layered architectures
[^21]: See "True Agility Requires Event Sourcing" article, increments dissolving into code
[^22]: See "Slice me nice" article, Jimmy Bogard quote on vertical slicing
[^23]: See "Slice me nice" article, AQ software cell architecture
[^24]: See "Slice me nice" article, slice structure and command execution
[^25]: See "Slice me nice" article, slices spanning from UI to event store
