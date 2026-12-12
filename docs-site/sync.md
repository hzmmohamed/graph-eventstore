---
title: Synchronisation and coordination
description: What syncing event graphs between phones, a hub and replicas means, when a merge needs coordination, and what ships in 0.1.
---

# Synchronisation and coordination

What it means to sync histories of events between a courier's phone, a hub and read replicas, from first
principles: why two histories can always be merged, what a merge can still break, and when a command has to be
coordinated instead. The running example is the shipping company of the [demo](/demo) and
[Event sourcing from first principles](/first-principles).

::: warning What ships when
**0.1** (now) is "the case, on one machine": the store contract on memory, SQLite and Postgres, queries, and
`Verify`, which checks rules under merge with replicas simulated in memory. **Sync between devices and the hub,
phones, admission and quarantine are 0.2**; copies cut at horizons are later. Each section below says which
applies, and the [table at the end](#what-ships-when) lists them. Design sources are in the repository's
[`docs/decisions/`](https://github.com/hzmmohamed/graph-eventstore/tree/main/docs/decisions) and
[`docs/architecture/`](https://github.com/hzmmohamed/graph-eventstore/tree/main/docs/architecture).
:::

[[toc]]

## Events are facts, named by their content

An event states that something happened: a package was scanned at the Heliopolis hub at 09:14. It is never
updated or deleted, so two copies of it can never disagree about what it says.

Its id is a hash of its tag, its payload, its time and the ids of its parents (its backlinks)
([event id specification](/reference/spec-event-id)). That gives three properties every later section relies on:

- **Any copy can be checked.** A receiver recomputes the id from the bytes it got; a mismatch is refused.
- **The same event is the same id everywhere.** Receiving an event twice stores it once.
- **An id commits to its parents.** A parent's id is inside the child's hash, so the parents cannot be swapped.

An id says nothing about *where* an event lives or who wrote it first, so no store has to hand ids out.

## Merging two histories is a union

A store holds a set of events that is closed under parents: if it holds an event, it holds that event's parents
(contract rule 1: an append whose backlink names an event the store does not hold fails with
`MissingCausalParent`). Two such sets, merged, are their **union**, which is also closed under parents.

A union does not care about order: merging A into B, B into A, or both in pieces in any order, gives the same set.
So replicas that keep exchanging what the other lacks end up holding the same events, without anyone choosing a
winner. An event that arrives before its parent is parked outside the store and applied when the parent arrives;
the store's rule is never relaxed for it.

**In 0.1** every store implements a replicated insert for an event appended elsewhere: it checks the canonical
form, re-hashes the event, refuses a missing parent and derives the ancestor closure itself, never taking it from
the sender. It sits behind the package's `internal` entry point, and `Verify` uses it to check convergence: it runs commands on simulated replicas, moves events between them
in random orders (parents first, children first, shuffled) under a partition, heals, and fails if the replicas do
not end with the same events (`graph-eventstore-testing`, `laws/Replicas.ts`). The network protocol that does this
between real devices is 0.2.

## What a merge can still break

The union of two valid histories is a valid set of events, but it need not satisfy the model's **rules**. Take
`OneOpenCasePerScan`: a scan has at most one open case. Two support desks, each offline, each see a scan with no
open case and each open one. Each desk's history keeps the rule. Their union has two open cases about one scan.

<figure class="diagram">
<svg viewBox="0 0 960 250" role="img" aria-labelledby="sync-merge-title">
<title id="sync-merge-title">Two desks open a case about the same scan offline; the merged history has two</title>
<defs>
<marker id="sync-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head" d="M0,0 L10,5 L0,10 z"/></marker>
<marker id="sync-flow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head flow" d="M0,0 L10,5 L0,10 z"/></marker>
</defs>
<text class="title" x="20" y="24">Desk A, offline</text>
<rect class="zone" x="10" y="34" width="300" height="80" rx="8"/>
<rect class="node" x="30" y="56" width="120" height="36" rx="6"/>
<text x="90" y="79" text-anchor="middle">scan</text>
<rect class="node" x="175" y="56" width="120" height="36" rx="6"/>
<text x="235" y="79" text-anchor="middle">case 1</text>
<path class="edge" d="M175,74 L152,74" marker-end="url(#sync-arrow)"/>
<text class="title" x="20" y="150">Desk B, offline</text>
<rect class="zone" x="10" y="160" width="300" height="80" rx="8"/>
<rect class="node" x="30" y="182" width="120" height="36" rx="6"/>
<text x="90" y="205" text-anchor="middle">scan</text>
<rect class="node" x="175" y="182" width="120" height="36" rx="6"/>
<text x="235" y="205" text-anchor="middle">case 2</text>
<path class="edge" d="M175,200 L152,200" marker-end="url(#sync-arrow)"/>
<path class="edge flow" d="M315,74 L470,118" marker-end="url(#sync-flow)"/>
<path class="edge flow" d="M315,200 L470,150" marker-end="url(#sync-flow)"/>
<text class="small" x="350" y="128">union</text>
<text class="title" x="490" y="60">Merged</text>
<rect class="zone" x="480" y="70" width="475" height="140" rx="8"/>
<rect class="node" x="510" y="116" width="120" height="36" rx="6"/>
<text x="570" y="139" text-anchor="middle">scan</text>
<rect class="node bad" x="700" y="86" width="120" height="36" rx="6"/>
<text x="760" y="109" text-anchor="middle">case 1</text>
<rect class="node bad" x="700" y="146" width="120" height="36" rx="6"/>
<text x="760" y="169" text-anchor="middle">case 2</text>
<path class="edge" d="M700,104 L632,128" marker-end="url(#sync-arrow)"/>
<path class="edge" d="M700,164 L632,140" marker-end="url(#sync-arrow)"/>
<text class="small" x="830" y="124">two open cases:</text>
<text class="small" x="830" y="140">OneOpenCasePerScan</text>
<text class="small" x="830" y="156">is broken</text>
</svg>
<figcaption>Each desk's history keeps the rule; their union does not. The scan is the same event on both desks
(the same id), so the union holds it once.</figcaption>
</figure>

Neither desk did anything wrong by its own lights, and no store refused anything: the conflict exists only in the
merged history. So the question for each rule is whether a merge can break it.

**Rules that survive any merge.** A union only adds events. A rule whose truth can only be kept by adding events
survives: "a resolved case stays resolved" (`AResolvedCaseStaysResolved`, a `Rule.stable`) holds because no event
removes a `CaseResolved`. So does a requirement of the form "this parent exists", which backlinks and rule 1 already
guarantee on every store.

**Rules that a merge can break.** A rule that depends on something *not* having happened ("the package is not
assigned yet", "the scan has no open case") can be broken by an event the other replica added. Two replicas each
checking the absence locally both pass.

**Queries must not care about arrival order.** A replica or a phone applies events as they arrive, in a different
order on each. A query's fold has to give the same answer for the same set in any order. `exists`, `count` and
`list` folds are order-independent by construction; `Verify` runs any other fold over many arrival orders and
reports the first pair of events whose swap changes its answer.

## Coordinated or not: declared, then checked

A rule that a merge can break needs **coordination**: every command that can break it runs where one store sees
all concurrent decisions, so the append's conflict check catches the race: the command that loses gets a
conflict, and when it is run again its requirement refuses it. In the company, `AssignPackage` and `OpenCase` run online, on the
hub; `ScanPackage` runs offline, on the phone.

The model states this in two places, and `Verify` checks that they agree with each other and with what merges do:

| Declaration | Where | Meaning |
|---|---|---|
| `offline: true` or `false` | on a command | whether it may be decided on a replica that cannot reach the others |
| `merge: "required"` | on a rule | the rule must hold after any merge, whatever runs offline |
| `merge: "coordinated"` | on a rule | the rule can break under merge; the commands that break it run online |

`Verify.model` (0.1) classifies each `always` and `stable` rule as **holds** or **needs coordination**. It starts
two replicas from the same setup, runs a branch of commands on each, merges them into a third, and re-checks every
rule there; then it samples longer schedules on more replicas under a partition. The first failure is the rule's
counterexample, printed with the same commands run one after the other on a single store, which is what
coordination would have done instead. The run fails on a **contradiction**:

- a rule declared `merge: "required"` that a merge breaks, or
- a rule declared `merge: "coordinated"` that the commands marked `offline: true` break on their own.

The company declares `OneOpenCasePerScan` as `"coordinated"` and `OpenCase` as `offline: false`, so it passes. The
demo's last step builds `OfflineCases`, the same model with `OpenCase` offline and the rule declared `"required"`,
and `Verify` fails with the two-desk counterexample above
([`examples/company/src/Checks.ts`](https://github.com/hzmmohamed/graph-eventstore/blob/main/examples/company/src/Checks.ts)).

**Conflicts are rule violations, not locks.** Nothing in the library locks an entity while a phone is offline.
Where a model lets a command run offline, a conflict is a state of the merged history that the rule's query can
see (two open cases), and it is settled by a further event (resolving one case as a duplicate), not by refusing one
of the two facts. Whether a model may allow that is decided by the declarations above, and checked in tests by
`Verify`. Reporting such violations at run time, as they arrive at the hub, is not built; the placement study
sketches it for a later stage (`dynamic-placement.md` §5.7).

## Phones, a hub and replicas (0.2)

<figure class="diagram">
<svg viewBox="0 0 960 230" role="img" aria-labelledby="sync-roles-title">
<title id="sync-roles-title">A phone pushes chains to the hub; the hub admits them and feeds replicas</title>
<defs>
<marker id="sync-roles-flow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="head flow" d="M0,0 L10,5 L0,10 z"/></marker>
</defs>
<rect class="node" x="10" y="40" width="270" height="150" rx="8"/>
<text class="title" x="30" y="68">Phone</text>
<text class="small" x="30" y="94">its own store: authors and copies</text>
<text class="small" x="30" y="114">runs offline commands (ScanPackage)</text>
<text class="small" x="30" y="134">holds the cones it selected,</text>
<text class="small" x="30" y="154">cut at horizons (stubs)</text>
<text class="small" x="30" y="174">chains wait to be pushed</text>
<rect class="node on" x="350" y="40" width="280" height="150" rx="8"/>
<text class="title" x="370" y="68">Hub</text>
<text class="small" x="370" y="94">an authoring store</text>
<text class="small" x="370" y="114">runs online commands (AssignPackage)</text>
<text class="small" x="370" y="134">admits pushed chains, event by event</text>
<text class="small" x="370" y="154">quarantines what fails standing</text>
<text class="small" x="370" y="174">decides what each device receives</text>
<rect class="node" x="700" y="40" width="250" height="150" rx="8"/>
<text class="title" x="720" y="68">Replica</text>
<text class="small" x="720" y="94">a copy for reads</text>
<text class="small" x="720" y="114">holds what its queries select</text>
<text class="small" x="720" y="134">closures and stubs from the hub</text>
<path class="edge flow" d="M282,100 L346,100" marker-end="url(#sync-roles-flow)"/>
<text class="small" x="292" y="92">push</text>
<path class="edge flow" d="M348,140 L284,140" marker-end="url(#sync-roles-flow)"/>
<text class="small" x="292" y="158">receive</text>
<path class="edge flow" d="M632,115 L696,115" marker-end="url(#sync-roles-flow)"/>
<text class="small" x="646" y="107">feed</text>
</svg>
<figcaption>The roles in the 0.2 design. Ids are the same on every unit, so an event is checked by re-hashing
wherever it arrives.</figcaption>
</figure>

- **Phone.** Its own store, which both authors (offline commands decide against it) and copies (it receives the
  part of the hub's history it needs). An appended chain waits on the phone until the hub has taken it.
- **Hub.** An authoring store. Online commands run here; pushed chains are admitted here; it decides what each
  device may receive.
- **Replica.** A copy that serves reads. It never authors.

Today's repository holds an older sync client, server and replicator; they are compiled and tested but outside
every published entry point, and 0.2 replaces them (decision DR-15). Nothing on this page describes their wire
format.

## Copies cut at horizons: stubs and rule 1′ (decided, built later)

A phone holding one courier's packages should not have to hold the whole company's past. Rule 1 asks for every
parent of every held event, but most of what the store does with an ancestor needs only its id: lineage filters
and conflict checks read the ancestor ids stored on the event's own row, and verifying a copied event's id needs
only its parents' ids, which are in its own bytes.

**Contract rule 1′** (decided, `2026-12-contract-rules.md` §1′) restates rule 1 for **copies**. An ancestor may be
held at three levels:

| Level | Holds | Enough for |
|---|---|---|
| body | the event | everything |
| stub | id, tag, ancestor ids, backlink paths | appending a child under it; lineage; path checks |
| known id | id and tag | lineage answers only |

A direct parent of a held event is a body or a stub; any other ancestor is at least a known id. Reading the body
of a stub fails with a typed `BeyondHorizon`, never "not found", and a query that could select a tag the copy holds
only as stubs fails with `BeyondHorizon` rather than answering short. Closures and stubs are accepted only from an
authenticated server, never from a device. A phone, which both authors and copies, may append a child under a
stub.

**Horizons** are tags marked in the registry as the point where a copy's ancestor bodies stop. A horizon is not a
partition: it does not decide where an event lives or who orders it, and a wrong one costs a remote fetch, not a
wrong answer (`dynamic-placement.md` §6).

**In 0.1** only the check at model time exists: `Model.make` takes `horizonOnly`, the tags a copy holds only as
stubs, and warns about a query that can select one. Stores that hold stubs (todo P18) and horizon tags (P20) are
scheduled after 0.4, on evidence.

## Admission at the hub (0.2)

A synced event is a fact that already happened; the hub does not re-run the command that made it or re-authorize
it (decision: authorization happens at command time, `2026-12-identity-and-access.md` item 1). It does check, per
event, that the device was allowed to author it. That check is **admission**, and it is structural and cheap
(`threat-model.md` §3):

- **Authoring class.** Every tag declares who may author it on a device. `hub` (the default) covers grants,
  revocations and anything that changes authority: a `hub` tag in a device's chain is refused. `device` covers
  observations, request events and acts within the author's own standing (a courier scanning a package assigned
  to them).
- **Refused outright:** an event that does not re-hash to its id, a non-canonical payload, a missing parent, a
  `hub` tag, an act whose actor is not the authenticated one, a broken path agreement (a scan whose assignment and
  shift name different couriers). Refused events stay on the device, marked, and are not offered again.
- **Write authority and standing.** A `device` tag names the one relation that lets a device author it, checked at
  one backlink (`authoring: { device: { relation, at } }`), and every backlink must point inside what the author
  could read. Both are judged **as of the hub position the device last acknowledged**, which the device cannot
  forge: a revocation the device had not yet heard of does not refuse work it recorded before.
- **Quarantine, never drop.** An event that fails write authority or standing is stored on the hub in
  quarantine: visible to a quarantine query, excluded from every other fold and feed. An authorized hub command
  accepts it (it joins the folds) or rejects it (a rejection event links it). Its descendants in the same push
  follow it; the admitted prefix commits. The time policy, recommended but not yet confirmed by the owner
  (DR-23), quarantines an event claiming a time more than five minutes ahead of the hub's clock until the hub's
  clock passes it.

An act a device cannot be allowed to decide offline is recorded as a **request** instead (`ScanRequested`), which
needs no authority beyond reading its target; a later hub command accepts or rejects it.

In 0.2 the write relations and standing are functions the application gives the hub (todo SEC04); 0.4 derives them
from the access policy (A06). The `Actor` value and authentication that admission needs move to 0.2 with it
(decision DR-27; `authentication.md`, `authorization.md`).

## What ships when

| Piece | Status |
|---|---|
| Content-addressed ids, rule 1 on every store | **0.1** |
| Replicated insert that re-hashes and derives closures | **0.1**, internal entry point |
| `offline` on commands, `merge` on rules | **0.1** |
| `Verify`: convergence of simulated replicas, order-independence of folds, rules under merge with counterexamples | **0.1** |
| `Model.make`'s `horizonOnly` warning | **0.1** |
| The sync protocol, the phone's store, pushing and receiving | 0.2 (SP01, T12–T14, T31) |
| Admission: authoring classes, author, write relation, standing; quarantine | 0.2 (SEC02, SEC04) |
| Clock-ahead quarantine | 0.2 (TM02), once DR-23 is confirmed |
| Convergence and rules under merge checked through the real sync path | 0.2 (V11) |
| Write relations and standing derived from the access policy | 0.4 (A06) |
| Rule 1′ in every store (stubs, known ids, `BeyondHorizon`), horizon tags | later, on evidence (P18, P20) |
| Placement: which unit is authority for which conflict keys, derived from commands | later, on evidence (`dynamic-placement.md`) |

Todo ids refer to the repository's
[rebuild plan](https://github.com/hzmmohamed/graph-eventstore/blob/main/docs/plans/2026-12-11-rebuild-plan.md).

## Where to read more

- [Event sourcing from first principles](/first-principles): requirements, the append check, and the comparison
  with aggregates and dynamic consistency boundaries.
- [The demo](/demo): its last step is the two-desk counterexample, found by `Verify` in your browser.
- Reference: [`graph-eventstore`](/reference/graph-eventstore),
  [`graph-eventstore-testing`](/reference/graph-eventstore-testing) (`Verify`), the
  [event id specification](/reference/spec-event-id) and the [error catalogue](/reference/errors).
- Design, in the repository:
  [decisions](https://github.com/hzmmohamed/graph-eventstore/tree/main/docs/decisions) (identity and access, review
  rounds 1 and 2, contract rules) and
  [architecture](https://github.com/hzmmohamed/graph-eventstore/tree/main/docs/architecture) (dynamic placement,
  the deployment design space, authorization, authentication, the threat model).
