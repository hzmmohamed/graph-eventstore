---
title: Event sourcing from first principles
description: Where the library's idea comes from, the articles it started from, and one business rule written three ways.
---

# Event sourcing from first principles

This page explains the idea behind graph-eventstore from the ground up, summarises the articles it started from,
and then writes one business rule three ways: with aggregates, with dynamic consistency boundaries, and with this
library. The running example is the shipping company in
[`examples/company`](https://github.com/hzmmohamed/graph-eventstore/tree/main/examples/company), the same model the
[demo](/demo) runs.

[[toc]]

## The problem a command has to solve

A system records what happened. A command is a request to record something new, and before it records anything it
has to answer one question: *given what has already happened, is this allowed?* "Assign package 41 to Amira" is
allowed only if package 41 has not been assigned already.

To answer it, the command reads some of the past, decides, and writes. Between the read and the write another
command may record something that changes the answer. So every design has to say two things:

1. **What does a command read?** Which part of the past does its decision depend on?
2. **What makes its write safe?** How does it know that part did not change before it wrote?

Event sourcing stores the past as a list of events, facts that are never changed or deleted. The three approaches
below differ in how they answer the two questions.

## The articles it started from

### Ralf Westphal

The library credits four articles by Ralf Westphal. In the order they were published:

- **[Command Context Consistency](https://ralfwestphal.substack.com/p/command-context-consistency)** (June 2025).
  Checking a version number per stream is too coarse for some commands and too fine for others: a money transfer
  touches two accounts. Westphal calls the events relevant to one command's check its *context*, selected by a
  query (event types, conditions on payload fields, a start position). The command builds a short-lived model
  from that context, checks its rule, and records its events only if the same query, run again at write time,
  finds nothing new. His two steps: "Check consistency against a context" and "Ensure context stability upon event
  recording." He also writes: "Data identity is orthogonal to Event Sourcing."
- **[True Agility Requires Event Sourcing](https://ralfwestphal.substack.com/p/true-agility-requires-event-sourcing)**
  (July 2025). Agile work is delivered in increments, but layered architectures spread each increment across
  every layer, because all of them share one data model. Vertical slices keep an increment together in code, but
  slices cannot share one model. His answer: "In Event Sourcing the single data structure is replaced with a
  single data stream", and each slice projects the events it needs into its own shape.
- **[Slice me nice](https://ralfwestphal.substack.com/p/slice-me-nice)** (September 2025). A worked example (a
  bowling app) of building software slice by slice, where slices talk only through the event stream, which he
  calls an "AQ software cell" because the only operations are append and query. There is no game entity: starting
  a game records `GameStarted`, and later commands refer to that event's id. "The entity is dead!"
- **[Scoping Events](https://ralfwestphal.substack.com/p/scoping-events)** (September 2025). Instead of entities,
  each event gets its own id and later events link back to earlier ones. "Every event can be the starting point or
  root for a scope", a scope being the events that link back to it. Scopes nest, an event can sit in several, and
  a scope can be opened after the fact. He proposes keeping the links in a separate `scopes` property so a query
  can select a scope with an equality check instead of walking a graph.

### Dynamic Consistency Boundaries

[Dynamic Consistency Boundaries](https://dcb.events) (DCB) start from the same complaint about aggregates. The idea
was introduced by Sara Pellegrini in
[I am here to kill the aggregate](https://sara.event-thinking.io/2023/04/kill-aggregate-chapter-1-I-am-here-to-kill-the-aggregate.html)
(April 2023); [dcb.events](https://dcb.events) now hosts a
[specification](https://dcb.events/specification/), worked examples and
[a list of articles](https://dcb.events/resources/articles/) by others who have written about it.

The [aggregates page](https://dcb.events/topics/aggregates/) puts the problem this way: an aggregate's boundary is
fixed in its event stream, so a rule that spans two aggregates cannot be checked in one transaction, and the
workarounds (a bigger aggregate, a saga, a reservation) each cost something. DCB's answer, from the
[specification](https://dcb.events/specification/):

- Every event has a **type** and a list of **tags**, such as `course:c1` or `student:s7`, chosen when it is
  appended. "DCB solves this issue by allowing Events to be tagged when they are published"
  ([dcb.events](https://dcb.events)).
- A **query** is a list of items; an event matches an item when its type is one of the item's types and it carries
  all of the item's tags. Items are combined with OR.
- A command reads the events its query matches, builds a *decision model* from them, decides, and appends with an
  **append condition**: `failIfEventsMatch` (a query, usually the same one) and `after` (the position of the last
  event it read). The store refuses the append if any matching event was stored after that position.

The [course subscription example](https://dcb.events/examples/course-subscriptions/) shows why this helps: one
`StudentSubscribedToCourse` event tagged with both the course and the student lets a single command check the
course's capacity and the student's limit together, which two aggregates could not.

### What this library takes from them

| Idea | From | Here |
|---|---|---|
| No entities: a thing exists because an event created it | Westphal, *Slice me nice* | A `PackageRegistered` event is the package; its id is the package's id |
| Events link back to earlier events; scopes come from the links | Westphal, *Scoping Events* | Declared **backlinks**, part of the event's content address |
| A command's consistency is a query, checked again at write time | Westphal, *Command Context Consistency*; DCB's append condition | **Requirements** over queries; `append` fails if a pinned query gained an event |
| A slice reads its own projection of the stream | Westphal, *True Agility* | A **query** is sources and a fold, defined per use |

What it changes: the scope of a query is not written onto events as tags or a `scopes` property. It is computed
from the backlinks, which every event already carries.

## One rule, three ways

The rule: **a package is assigned to at most one courier.** In the company model, `AssignPackage` records a
`PackageAssigned` event that links the package and the courier.

### 1. Aggregates

Classic domain-driven event sourcing groups events into **streams**, one per aggregate instance. The boundary is
chosen up front: here a `Package` aggregate, whose stream holds everything that happens to one package.

```ts
// Pseudo-code, not a particular library.
function assignPackage(cmd: { packageId: string; courierId: string }) {
	const { events, version } = store.readStream(`package-${cmd.packageId}`)
	const state = events.reduce(evolve, initialPackage)
	if (state.assignedTo !== undefined) throw new PackageAlreadyAssigned()
	// The courier lives in another stream: checking it exists is outside this boundary.
	store.appendToStream(`package-${cmd.packageId}`, [{ type: "PackageAssigned", courierId: cmd.courierId }], {
		expectedVersion: version,
	})
}
```

- **Reads:** one stream. **Safe write:** the stream's version has not moved.
- The boundary is the stream layout. A rule that needs two streams (the package *and* the courier) needs a bigger
  aggregate, a process across two transactions, or a read model that may be stale.

[The same domain in both](/side-by-side) shows a full model written with Alchemy's domain package, which works this
way: a `decide` runs against the state of the aggregate instance a command is sent to.

### 2. Dynamic consistency boundaries

No streams. The event carries tags for everything a rule might be checked by, and each command declares the query
whose events must not change between its read and its append.

```ts
// Pseudo-code in the shape of the DCB specification.
function assignPackage(cmd: { packageId: string; courierId: string }) {
	const query = Query.fromItems([
		{ types: ["PackageRegistered", "PackageAssigned"], tags: [`package:${cmd.packageId}`] },
		{ types: ["CourierOnboarded"], tags: [`courier:${cmd.courierId}`] },
	])
	const events = store.read(query)
	const model = buildDecisionModel(events) // { packageExists, assigned, courierExists }
	if (!model.packageExists || !model.courierExists) throw new UnknownPackageOrCourier()
	if (model.assigned) throw new PackageAlreadyAssigned()
	store.append(
		{ type: "PackageAssigned", data: {}, tags: [`package:${cmd.packageId}`, `courier:${cmd.courierId}`] },
		{ failIfEventsMatch: query, after: events.lastPosition },
	)
}
```

- **Reads:** whatever the query selects, which can span several things. **Safe write:** nothing matching the query
  was appended after the last position read.
- The boundary is per command, but the *vocabulary* of boundaries is the tags. A command can only select by tags
  that were written onto the events when they were appended.

### 3. This library: no boundary at all

There are no streams and no tags. Each event declares its **backlinks**, the earlier events it depends on, and
its id is the hash of its tag, payload, time and its parents' ids ([event ids](/reference/spec-event-id)). So:

- **Identity comes from creation events.** A package is the `PackageRegistered` event that created it; a courier
  is a `CourierOnboarded`. Nothing else holds an id.
- **Scope comes from backlinks.** Every store keeps each event's ancestor closure, the ids of everything it links
  to directly or indirectly. "The assignments of package 41" is the set of `PackageAssigned` events whose
  `package` backlink reaches package 41's creation event.
- **Consistency is decided per command, at append.** A command's requirements read queries. The store captures
  them at a position, the requirements decide, and the append fails with `OptimisticLockError` if an event any of
  those queries would select was stored after that position. Nothing about the boundary is stored or declared on
  the events; it is the queries the command happened to read this time.

<figure class="diagram">
<svg viewBox="0 0 960 240" role="img" aria-labelledby="fp-dag-title">
<title id="fp-dag-title">The company's events as a DAG, with the events CurrentAssignment selects</title>
<defs>
<marker id="fp-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head" d="M0,0 L10,5 L0,10 z"/></marker>
<marker id="fp-arrow-on" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head on" d="M0,0 L10,5 L0,10 z"/></marker>
</defs>
<path class="edge" d="M200,50 L172,50" marker-end="url(#fp-arrow)"/>
<path class="edge" d="M390,50 L362,50" marker-end="url(#fp-arrow)"/>
<path class="edge" d="M390,190 L362,58" marker-end="url(#fp-arrow)"/>
<path class="edge on" d="M390,190 L172,190" marker-end="url(#fp-arrow-on)"/>
<path class="edge" d="M580,120 L552,56" marker-end="url(#fp-arrow)"/>
<path class="edge" d="M580,120 L552,184" marker-end="url(#fp-arrow)"/>
<path class="edge" d="M770,120 L742,120" marker-end="url(#fp-arrow)"/>
<text class="small" x="300" y="182">package</text>
<text class="small" x="345" y="130">courier</text>
<text class="small" x="566" y="76">shift</text>
<text class="small" x="566" y="172">assignment</text>
<text class="small" x="740" y="96">about</text>
<rect class="node" x="10" y="32" width="160" height="36" rx="6"/>
<text x="90" y="55" text-anchor="middle">DepotOpened</text>
<rect class="node anchor" x="10" y="172" width="160" height="36" rx="6"/>
<text x="90" y="195" text-anchor="middle">PackageRegistered</text>
<rect class="node" x="200" y="32" width="160" height="36" rx="6"/>
<text x="280" y="55" text-anchor="middle">CourierOnboarded</text>
<rect class="node" x="390" y="32" width="160" height="36" rx="6"/>
<text x="470" y="55" text-anchor="middle">ShiftStarted</text>
<rect class="node on" x="390" y="172" width="160" height="36" rx="6"/>
<text x="470" y="195" text-anchor="middle">PackageAssigned</text>
<rect class="node" x="580" y="102" width="160" height="36" rx="6"/>
<text x="660" y="125" text-anchor="middle">PackageScanned</text>
<rect class="node" x="770" y="102" width="160" height="36" rx="6"/>
<text x="850" y="125" text-anchor="middle">CaseOpened</text>
</svg>
<figcaption>Arrows are backlinks, from an event to its parents. <code>CurrentAssignment(pkg)</code> selects the
<code>PackageAssigned</code> events (solid outline) whose <code>package</code> backlink reaches <code>pkg</code>
(dashed outline). <code>CaseResolved</code>, which links a <code>CaseOpened</code>, is left out.</figcaption>
</figure>

The rule, as the company model writes it (trimmed to the three events it needs; the full model is
[`examples/company/src/Company.ts`](https://github.com/hzmmohamed/graph-eventstore/blob/main/examples/company/src/Company.ts)):

```ts example
import { Schema as S } from "effect"
import { CommandRegistry, eventIdSchema, EventRegistry, Model } from "graph-eventstore"

export const shipping = new EventRegistry()
	.add("CourierOnboarded", {
		domain: "Org",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("PackageRegistered", {
		domain: "Shipping",
		payload: S.Struct({ ref: S.String }),
		backlinks: {},
	})
	.add("PackageAssigned", {
		domain: "Shipping",
		payload: S.Struct({}),
		// The package and the courier are the events that created them.
		backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
	})
	.seal()

const { Command, Requirement, Query, Filter, Id } = Model.kit(shipping)

// The scope: every assignment whose `package` backlink reaches this package. No tag was written for it.
export const CurrentAssignment = Query.make("CurrentAssignment", {
	params: S.Struct({ pkg: Id("PackageRegistered") }),
	sources: ({ pkg }) => Filter.tag("PackageAssigned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "package" } } }),
	fold: (f) => f.list((assignment) => ({ id: assignment.id, courier: assignment.parents.courier })),
	bound: { events: 100 },
})

export const PackageIsUnassigned = Requirement.make(
	{
		name: "Package is unassigned",
		description: "The package has no assignment yet.",
		errorTypeName: "PackageAlreadyAssigned",
		defaultMessage: "This package is already assigned to a courier.",
	},
	{ over: CurrentAssignment, holds: (assignments) => assignments.length === 0 }
)

// `eventIdSchema` decodes an id only if the store holds an event of that tag: "the courier exists" needs no query.
export const AssignPackage = Command.make("AssignPackage", { offline: false })
	.withInput(
		S.Struct({
			package: eventIdSchema(shipping, "PackageRegistered"),
			courier: eventIdSchema(shipping, "CourierOnboarded"),
		})
	)
	.emits(["PackageAssigned"])
	.require("unassigned", PackageIsUnassigned, (input) => ({ pkg: input.package }))
	.handler(({ payload }, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: payload.package, courier: payload.courier },
		})
	)
	.build()

export const commands = new CommandRegistry(shipping).add(AssignPackage)
```

What runs when `AssignPackage` is called, in order:

1. The input decodes; each id must name a stored event of its tag.
2. The store captures a context: its current position and the events `CurrentAssignment`'s sources select.
3. The requirement folds them and checks `assignments.length === 0`; if not, the command returns
   `RequirementFailed` (`PackageAlreadyAssigned`) and nothing is written.
4. The handler builds the chain, and the store appends it with the context. The append fails with
   `OptimisticLockError` if a `PackageAssigned` that traces to this package was stored after the captured
   position. A command built with `.retryOnConflict(n)` re-runs from step 1 instead; the generated API reports a
   conflict that outlived the retries as `ConflictRetryExhausted`, HTTP 409 ([error catalogue](/reference/errors)).
5. The append also refuses a backlink to an event the store does not hold (`MissingCausalParent`, contract rule 1).

At the store, step 4 is the same mechanism as DCB's append condition, and Westphal's "ensure context stability":
a query, a position, and "nothing new matches". The difference is where the query's reach comes from. DCB selects
by tags the writer chose; this library selects by lineage (`tracesTo` a creation event, along a named backlink
path), which every event has by construction. One more difference: in this library "tag" means the event's type
name (`PackageAssigned`), not a DCB-style label.

`offline: false` says something the other two approaches have no word for: this command must run where it can see
every concurrent assignment, because two dispatchers deciding offline could each assign the package. The rule that
states it, `OneAssignmentPerPackage`, is declared `merge: "coordinated"`, and `Verify` checks the two declarations
agree (see [Synchronisation and coordination](/sync)).

## When the model changes

The difference shows when a later requirement needs a boundary nobody planned for. Three changes to the company:

| Change | Aggregates | Dynamic consistency boundaries | This library |
|---|---|---|---|
| **A rule across two things:** a courier holds at most 30 open assignments | The `Package` stream does not see the courier's other assignments. Move assignments into a `Courier` aggregate as well (two writes, a process between them), or merge the two aggregates | One query on `PackageAssigned` tagged `courier:<id>`. Works if that tag was written from the start; events appended without it are not selected | One new query, `Filter.tag("PackageAssigned", { tracesTo: { CourierOnboarded: { ids: [courier], via: "courier" } } })`, and a requirement over it. Every stored assignment already links its courier |
| **A view along a longer chain:** the cases about scans on a depot's couriers' shifts | A projection that subscribes to the depot, courier, shift, scan and case streams and joins them | Selectable by tag only if `CaseOpened` was tagged with the depot when it was appended; otherwise a projection, as with aggregates | A query whose leaf names the path, `via: "about.shift.courier.depot"`. This is `CasesByDepot` in the company model, over events stored before it was written |
| **A command moves offline:** cases opened on a phone, without a network | The stream needs one writer; offline appends need a merge rule per aggregate | The specification describes one store whose positions have one order; it says nothing about replicas or offline writers | Mark the command `offline: true`. `Verify` (0.1) then checks every rule under merge and fails if one declared to survive merges can break. Running it on a phone is 0.2 |

None of the three can recover a link that was never recorded: if `PackageAssigned` had no `courier` backlink, the
first row would need new events in every approach. Here, `EventRegistry.addBacklink` can add a backlink to an
event type after the fact, derived at read time, but only one that points into each old event's existing ancestry
(stored bytes are never rewritten: the id is their hash).

## Where to read more

- [Synchronisation and coordination](/sync): what merging histories means, and when a rule needs coordination.
- [The same domain in both](/side-by-side): a full model with Alchemy's aggregates and with this library.
- [The demo](/demo): the company model running in your browser, ending with `Verify` breaking a rule.
- [Reference](/reference/): the public API of every package, and the [event id specification](/reference/spec-event-id).
