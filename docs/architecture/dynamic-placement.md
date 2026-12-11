# Dynamic placement: authority and replicas derived from commands and queries

**Date:** 2026-12-11. **Status:** research for the owner, revised after review round 1. A design to decide from. No
library code was changed. Milestone: later, on evidence, except P03 (footprints, needed by V06 in 0.1) and P19
(reach, spike-1). Contract rule 1′ is decided (`../decisions/2026-12-contract-rules.md` §1′), which answers O4. The
plan ([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)) governs ids, order and
dependencies; numbered laws are `law:placement-N`, experiments `exp-N`, the map's spikes `spike-N`.

**What this answers.** The owner's direction of 2026-12-11: no scope or home rule declared in the registry;
placement derived from what commands and queries need; replication owned by the library; resharding a normal,
continuous operation; and the owner's follow-up of the same day on closure horizons, horizon tags and command
reach (sections 6 and 7). The earlier map
([`deployment-design-space.md`](deployment-design-space.md), called "the map" below) still leaned on declared scope
roots. This document is the alternative without them.

**Marks.** ✓ = a platform fact read from the vendor's page on 2026-12-11 (by this document or by the map; URL in
section 15). ‡ = from the author's memory, **not verified**. Unmarked statements about the library come from code or
documents in this repository, cited by path and line. `PG:` is
`packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts`; other `src/` paths are under
`packages/graph-eventstore/`; `history/` and `concepts/` are under `packages/graph-eventstore/docs/`. Prior art in
section 14 is cited from memory unless marked ✓.

---

## 1. Summary

1. **The unit of consistency is a conflict key, not a scope.** A filter leaf (`tag`, `tracesTo`, predicate) watches
   one key, `(tag, role path, anchor)`, the anchor being an ancestor's id. An event touches one key per ancestor in its closure. If a filter can match an
   event, they share a key. The Postgres store already indexes exactly this pair (`TAG_LINEAGE`, PG:368). Nothing
   is declared: keys fall out of the filters commands already write.
2. **Authority is ownership of keys, and it is tiny.** A conflict check looks only forward ("anything matching
   since position P?"), so the state an authority needs for a key is one frontier position. Moving authority for
   a key moves a few rows and bumps an epoch. It does not move events. This is the property that makes resharding a
   routine operation.
3. **Which keys need an authority at all is derived from the command registry.** The set of *watch shapes*
   `(event tag, ancestor tag)` that some command pins is finite and computable. A tag with no watch shape needs no
   authority: its appends commute with everything and any unit may accept them. The map's "two write classes" are
   a consequence, not a declaration.
4. **Replicas are sets of key feeds, placed by query.** A query's sources are filter leaves, so its data is a
   set of keys. A replica unit subscribes to those keys and keeps the folds. Queries share replicas through three
   mechanisms the DAG gives: an event is stored once per unit whatever the number of feeds it is in; a key at an
   ancestor covers every key below it; replicas can feed replicas.
5. **Read-your-writes is by event id.** A command returns a token naming its events; a replica waits until it has
   folded the ones that touch the query's keys. Ids are the same everywhere, so the wait survives any move.
6. **A move is three steps that are each safe alone:** add a replica at the target; hand over authority (seal,
   inherit the final frontiers, open at the next epoch); evict the old copy. Contexts captured before the handover
   stay valid if nothing was registered after them.
7. **Cross-unit commands are handled by moving keys together, not by a commit protocol.** A command whose pinned
   keys live in two units triggers a handover so they share a unit; the next such command is local. A pin
   protocol is the fallback when two patterns pull a key in opposite directions.
8. **What is genuinely hard:** proving a replica is *complete* for a key whose events are siblings (heads do not
   help); evaluating a payload predicate away from the data; ids that do not say where they live; a single hot key
   (an organisation-wide uniqueness rule), which no placement can split; an owner that cannot be reached during a
   handover; keeping the controller from oscillating; erasing an event from every copy.
9. **What the DAG makes easy:** copies are idempotent and verifiable; writes never conflict with writes;
   `addBacklink` never changes an event's keys (it points into the existing closure, `src/BacklinkMigration.ts:8-17`);
   a unit that holds a child knows its parents, so ancestry is always fetched from the same peer as the child.
10. **A copy does not need its ancestors' events.** The hash covers parents' ids, so an event verifies from its own
    bytes. Lineage filters and conflict checks read closure ids stored on the event's own row. The write path reads
    of a parent only its tag, closure and backlink paths. Contract rule 1 can be restated as "a direct parent is
    present or a stub; every other ancestor is a known id", with a typed `BeyondHorizon` for a read past the edge
    (section 6).
11. **Horizon tags are an acceptable up-front declaration because they are not partitions.** A horizon says how
    far a copy's ancestor *bodies* extend. It does not say where an event lives or who orders it, horizons overlap
    freely, and a wrong one costs a remote fetch and is corrected by replication while the system runs.
12. **A command's reach can be known outside compile time.** Every read a command makes goes through one service
    provided at four places, and the ghost proxy knows its path at each hop. Record reach over generated histories,
    guard it at run time, declare only the walks that cross a horizon, and lock the result. Reach plus horizons
    gives the event set a unit must hold to run a command, which is the map's spike spike-1 as a standing report
    (section 7).
13. **The path starts inside today's Postgres and needs no new substrate for three stages:** keys and reach as
    pure modules with a recorder; key locks and frontier rows in the Postgres store; one replica fed by a key feed
    with id-based read-your-writes. Units on Durable Objects, Rivet or Effect Cluster come after the protocol is
    proven in a simulator over memory stores.

---

## 2. The model

### 2.1 Vocabulary

| Term | Meaning |
|---|---|
| **Leaf** | One filter leaf as contract rule 3 defines it: tag, optional `tracesTo`, optional predicate, window, ids (`docs/decisions/2026-12-contract-rules.md` §3; `src/LineageEventFilter.ts:83-126`) |
| **Conflict key** | `(tag, role path, anchor)` where the anchor is an ancestor id reached by that backlink path, the event's own id, or ⊤ ("any"). Optionally refined by `field = value` (section 3.5). The role path comes from the leaf's `via` (`queries.md` §1, finding B-10); a path-free leaf (`anyRole`) watches `(tag, *, anchor)` |
| **Watch shape** | `(event tag, anchor tag)`, or `(event tag, ⊤)`: the shape of a key some command pins. A property of the command registry |
| **Family** | All keys with the same anchor id. The default granularity of ownership |
| **Unit** | One store instance with its own opaque positions (contract rule 2): a Postgres database or schema, a SQLite file, a Durable Object, an actor, a phone |
| **Role** | What a unit does for a key: *authority* (orders it), *replica* (holds its feed for reads), *ingest* (accepts free appends), *keeper* (holds events durably so others may evict). Roles are rows in the placement map, not types of unit |
| **Feed** | The events touching one key, as one unit holds them, in that unit's order |
| **Epoch** | A counter per family, bumped at every change of owner. A cursor is `(unit, epoch, position)` |
| **Placement map** | The library-owned, versioned record of which unit plays which role for which keys |
| **Present / stub / known id** | The three levels at which a unit may hold an ancestor: the event; its tag, closure and backlink paths; its id and tag (section 6.2) |
| **Horizon** | A tag the registry marks as the point where a copy's ancestor bodies stop. Not a partition (section 6.4) |
| **Requirement** | What a command `.require`s at the moment of decision; "requirement" replaces "invariant" (decided, `../decisions/2026-12-domains-and-vocabulary.md` item 4) |
| **Reach** | The set of reads a command or fold makes into the closure: starts, backlink paths, and body or id (section 7) |

### 2.2 Keys

For an event `e` with tag `T` and ancestor closure `C(e)` (`flat_ids`, PG:131):

    K(e) = { (T, *, ⊤) } ∪ { (T, p, a) : a ∈ C(e) reached by backlink path p } ∪ { (T, *, a) : a ∈ C(e) } ∪ { (T, self, e.id) }

(Role paths are written out here; the rest of this section abbreviates `(T, p, a)` as `(T, a)`.)

For a leaf `f` on tag `T`:

    key(f) = (T, a)        for one chosen id a in f.tracesTo      (any one is sound: a leaf needs all of them)
           = (T, self x)   for an ids filter naming x
           = (T, ⊤)        when it has neither

**law:placement-1 (key soundness).** If `f` matches `e` then `key(f) ∈ K(e)`. Proof sketch: a `tracesTo` leaf matches only
events whose closure contains every listed id (`src/LineageEventFilter.ts:88-93`, PG:1169), so it contains the
chosen one. Predicates and windows only narrow a match, so ignoring them in the key is conservative.

The asymmetry is the point. A leaf watches **one** key. An event touches `|C(e)| + 2` keys (mean closure 2.26, max 20
on RouteLab's dev data, `history/2026-10-15-sharded-projectors-and-projector-api-findings.md` §1.1). The choice of
which `tracesTo` id a leaf watches is free: watch the deepest one (the smallest cone), because fewer events touch it.

Keys are not new information. `TAG_LINEAGE = jsonb_set('{}', ARRAY[tag], flat_ids)` (PG:368) with its GIN index
(PG:863) is an index from `(tag, ancestor)` to events. A DCB event store's tags are the same idea: an append
condition is a query of items, each "one of these types, all of these tags", items combined by OR ✓
(<https://dcb.events/specification/>). An event's closure ids are its DCB tags; what DCB leaves unsaid ✓ is how
such a store is partitioned, which is this document.

### 2.3 Watch shapes and the three kinds of append

A command's filters are functions of its input (`src/DomainPrecondition.ts:56-79`; combined in
`src/CommandBuilder.ts:677-700`), so the concrete keys exist only per command instance. The *shape* of each leaf,
`(eventTag, tag of the chosen tracesTo entry)`, is fixed by the code. `tracesTo` is a record keyed by ancestor tag
(`GetLineageRecord`, `src/LineageEventFilter.ts:38-49`), so the shape is readable from any concrete filter.

    WatchShapes = { shape(f) : f a pinned leaf of some command or precondition }      (advisory leaves excluded,
                                                                                      src/LineageEventFilter.ts:113,144)
    Wwatched(e) = { k ∈ K(e) : shape(k) ∈ WatchShapes }

Two ways to obtain `WatchShapes`, both without the user declaring anything:

- **Derived ahead of time.** Probe each command's filter functions with generated inputs and collect shapes. Wave 7
  already plans `Footprint.of(command)` (V06 in `../plans/2026-12-10-rebuild-todos.md`).
- **Learned at run time.** The first context that pins an unknown shape *activates* it behind a barrier
  (section 3.6). A new command with a new shape needs no migration: it activates its shape and carries on.

Every append then falls into one of three kinds:

| Kind | Read keys R | Watched write keys W | Needs |
|---|---|---|---|
| **Free** | none | none | Nothing. Any unit accepts it, in any order. Location pings are this kind (97% of RouteLab's events, same findings document §1.3) |
| **Registered** | none | some | Each owner of a key in W advances that key's frontier. No atomicity between owners: registration is idempotent by event id. A device's synced chain is this kind |
| **Conditional** | some | any | The owners of R check "frontier unchanged" and the append commits atomically with respect to all of R |

Writes never conflict with writes. Two appends conflict only when one's events touch a key the other read. That is
a read-write conflict relation, checked the way precision locks check a write against stored read predicates
(section 14), and it is the store's existing rule (`checkConflicts`, PG:1230-1290).

### 2.4 Units and roles

```mermaid
flowchart LR
  subgraph Clients
    C[command] --- Q[query]
    D[device]
  end
  R[Router<br/>placement cache + hints]
  subgraph Units
    A1[unit U1<br/>authority: families n1, p1, p2<br/>replica: their feeds]
    A2[unit U2<br/>authority: family n2<br/>replica: its feeds]
    I[ingest units<br/>free appends]
    R1[replica unit R1<br/>feeds for a query group + folds]
    K[keeper<br/>sealed segments]
  end
  PM[(placement map<br/>family → owner, epoch<br/>key → sources<br/>query group → replica)]
  C --> R --> A1
  Q --> R --> R1
  D -->|feed protocol| I
  D -->|feed protocol| A2
  A1 -->|feed| R1
  A2 -->|feed| R1
  I -->|feed| R1
  A1 -->|feed| K
  I -->|feed| K
  R -. lookup on miss .-> PM
  P[Placer<br/>signals → moves] --> PM
```

The usual arrangement is that the unit owning a family is also a replica of that family's feeds. A command then
reads, decides and appends inside one single-writer unit, with no aborts. That is what a "scope object" was in the
earlier proposals. The difference is that membership is a row in the placement map that changes, not a rule in the
registry that cannot.

**Default placement is "one unit holds everything".** A family with no row belongs to the root unit. A query with
no row is answered by the catch-all replica. Today's single Postgres is this placement. Every departure from it is
a row added by a move, so the design degrades to what runs today when nothing is hot.

---

## 3. Question 1: authority without declared scopes

### 3.1 What authority has to hold

For a key `k`, the owner holds `frontier[k]`: its position of the last registration touching `k`. A context
records `F_k` for each key it pinned. The append is accepted if `frontier[k] = F_k` for every pinned key. If a
frontier moved, the owner either refuses (conservative) or evaluates the leaf's predicate against the events
registered after `F_k` (exact). Exactness needs those events' payloads, so an owner keeps the bodies of what it
commits for a bounded window, and treats a context older than the window as conflicting.

That is all. No history, no index, no fold state. The history a command *reads* comes from a replica.

### 3.2 The five candidate mechanisms, and what each needs

| Mechanism | How it derives authority | Minimum coordination | Verdict |
|---|---|---|---|
| **Central validator** | One unit owns every key. Commands read anywhere and validate there | None beyond the unit | Stage 2. It is today's Postgres with the table lock (PG:1736, 2373, 2650) replaced by per-key state. FoundationDB's resolvers are this shape: a commit carries read-conflict ranges and is checked against recent writes held in memory ‡ |
| **Leases on key families** | The placement map gives each family one owner per epoch | One compare-and-set on the map per handover; the old owner seals before the new one opens | The core mechanism (section 3.3). Zeus moves object ownership to where a transaction runs so the commit is local ‡; LEAP does the same ‡ |
| **From command footprints** | Watch shapes say which tags need an owner; co-access of keys in command instances says which keys belong together | A counter per key pair, sampled | Input to placement, not a mechanism of its own. Replaces the map's "is this partitioning legal?" with "what does each command cost under this placement?" |
| **From observed conflict rates** | A key with many conflicts gets finer keys (section 3.5) or pessimistic execution at its owner; a key pair often co-pinned across units gets co-located | Metrics only | The feedback loop (section 8) |
| **Commutativity the DAG reveals** | Free appends need no order at all. Disjoint key sets need no shared order. Only appends sharing a watched key are ordered, and only per key | None | Already in the model: it is why positions are per key. Generic broadcast and EPaxos order only conflicting commands ‡; here the conflict relation is "shares a watched key" |
| **Rotating or deterministic sequencer** | Pre-declare read and write keys, order commands globally, apply per unit (Calvin ‡) | A replicated sequencer | Not needed. It buys cross-unit commits without two-phase commit at the price of a global log. Co-location (3.4) buys the same for the common case with no global component |

### 3.3 Handover

Moving family `a` from unit `U` to unit `V`:

```mermaid
sequenceDiagram
  participant P as Placer
  participant M as Placement map
  participant U as U (owner, epoch n)
  participant V as V
  Note over V,U: 0. V already subscribes to a's feeds from U and is nearly caught up
  P->>M: 1. CAS a: {owner U, epoch n, moving → V}
  P->>U: 2. seal(a)
  U->>U: stop registering keys of a; write seal record {a, n, final frontiers, sealPos}
  U-->>V: 3. feed tail up to the seal record
  V->>V: 4. write open record {a, n+1, inherited: k → (U, n, F_k)}
  V->>M: CAS a: {owner V, epoch n+1}
  U-->>U: 5. on seeing n+1: answer Moved(V, n+1); keep the sealed range for readers
```

Properties:

- **One decision point.** The compare-and-set in step 4 decides. Before it, the Placer can abort by a
  compare-and-set back to `{owner U, epoch n+1}` and `U` unseals. No timeout decides an outcome (the rule Alchemy's
  `Decision` uses, `../evaluation/2026-12-10-alchemy-domain-comparison.md` §4.1).
- **Contexts survive.** A context captured at `U` holds `(U, n, F_k)`. `V` accepts it if `F_k` equals the inherited
  final frontier and `V` has registered nothing for `k` since opening. A handover of a quiet family aborts nothing.
- **Fencing.** Every registration names the epoch. A unit acting on a stale epoch is refused by its own check of the
  sealed flag, and a client holding a stale route gets `Moved`. The library already fences this way for projector
  checkpoints: `owner_epoch` is bumped on take-over and every advance is conditional on it
  (`src/projector/Checkpoint.ts:36-81`).
- **Write pause.** Steps 2 to 4 are one round trip plus the feed tail. Reads are not paused: `U` keeps serving.
- **What moves.** One row per key of the family that has a frontier, and one map row. No events, if `V` is already a
  replica.

The hard case is an owner that cannot be reached to seal. On substrates where a unit's identity and storage are
durable (a Durable Object, a Rivet actor, a Postgres database), the answer is to wait: the platform restarts the
same unit with the same log. A forced take-over without the seal would not know the final frontiers, so it would
have to refuse every outstanding context and could lose registrations the old owner committed. Only a substrate
where the unit is compute over shared storage (Effect Cluster entities over SQL) can take over safely, because the
frontier rows are in the storage and the epoch check is a row condition.

### 3.4 Commands whose keys live in two units

A conditional append needs every key in R checked atomically. If the owners differ:

1. **Co-locate, then commit.** The router asks the Placer to hand the smaller family to the other owner (section
   3.3), then retries. The cost is one handover; every later command with the same pattern is local. This is the
   dynamic replacement for the map's X3 ("the parent writes") and X4 ("prepare and commit").
2. **Pin, when co-location is refused.** If two command patterns keep pulling a family in opposite directions, or
   the merged unit would pass its capacity, the commit unit asks each remote owner to *pin* its keys:
   `pin(k, F_k, txn)` succeeds if `frontier[k] = F_k` and then holds only registrations touching `k`. The commit
   unit commits and releases. A pinned owner that hears nothing asks the commit unit for the outcome; it never
   decides alone. Other commands at the pinned owner are not delayed unless they touch `k`.
3. **Registered appends never need either.** A chain touching watched keys in two units registers at each
   separately; an outbox at the first makes the second eventual.

The Placer bounds ping-pong: a family moved more than `m` times in a window is frozen where it is and its
cross-unit commands use pins.

### 3.5 Finer keys from equality predicates

"The name is unique in the network" pins `(TerminalDocumented, n)`, so every terminal create in network `n`
serialises on one key, although two creates with different names cannot conflict. If the leaf's predicate contains
an equality on a payload field, the key can carry it:

    key(f) = (T, a, name = "Giza")          K(e) gains (T, a, name = e.payload.name) for each watched field

Different names are now different keys, with different frontiers, and a hot family can be split across units by a
hash of the value. The Postgres store already builds per-tag payload field indexes for such predicates
(PG:894-921). The refinement is derived from the predicate (T25, "one predicate language", makes it inspectable);
it is never declared.

**`e.payload.name` is the decoded payload at the latest revision** (finding B-07), the value the requirement's
predicate reads, never the stored encoding: a phone on an old build may write revision 1 with `title`, which an
upcast renames to `name`. A payload revision that touches a field a refined key uses is a **shape-version bump**
and goes through the activation barrier of 3.6 (`evolution.md` §2 rule 6).

What cannot be refined: a leaf with no anchor and no equality, such as "no more than 100 projects exist". Its key
is `(T, ⊤)` and every append of tag `T` registers there. That is the rule's own cost. The library's job is to show
it (section 8.1), not to hide it.

### 3.6 Activating a shape safely

A writer registers an event only under keys whose shape is watched. If a command pins a shape the writers do not
know about, a matching event could be appended unregistered and the check would miss it. So adding a shape is a
barrier: every unit must know the shape before the first context that pins it is accepted.

- In one Postgres: every append takes a shared advisory lock; activating a shape takes it exclusively once,
  inserts the shape, and releases. Until then the command falls back to that exclusive lock.
- Across units: the shape set has a version in the placement map; a unit refuses a context naming a shape newer
  than its version and fetches the map. This is the same discipline as an online schema change (F1 ‡).

Past events need no re-registration, but the new key's frontier must not start at ⊥ (finding B-06). Activating a
shape at a unit sets the frontier of every key of that shape, lazily on first use, to the unit's log position at
activation. A context pinning that shape is accepted only if the replica it was captured against had applied the
source at least up to the activation position. Otherwise a lagging replica that has not yet applied a matching
event committed before activation would let a duplicate through, because the owner would compare ⊥ with ⊥. The
same applies when 3.5's refinement adds an equality key. The history a command reads is found through the lineage
index as today. Both cases are tests of P05 and P06.

### 3.7 One subtle bug the table lock is hiding

`captureContext` takes `maxSeq = getLatestSequenceNumber` as its fence (PG:3275-3297) and the check scans
`sequence_number > atSequence` (PG:1266-1273). Sequence numbers are allocated at insert and visible at commit
(`src/PostgresLiveDelivery.ts:10-27`). Today this is safe because every append holds the table-wide lock until
commit, so commits land in sequence order (PG:2640-2650). Remove that lock and a writer holding number 10 can commit
after a context fenced at 12: the check for `> 12` never sees it. The fence must become the **safe frontier** the
live delivery already computes, or a per-key frontier row read in the same snapshot as the context's streams. Any
finer-grained locking in Postgres (the map's "topo-1b") has to make this change first.

---

## 4. Question 2: query-driven replicas

### 4.1 From a query to its event set

A query is sources plus a fold; its sources are a filter expression over leaves
(`docs/evaluation/2026-12-10-interface-evaluation.md`, row B at line 426). So for parameters `p`:

    keys(q, p) = { key(f) : f a leaf of sources(q)(p) }
    events(q, p) ⊆ ⋃ feed(k) for k in keys(q, p)        (the leaf's predicate and window filter inside the feed)

A `ReplicationStreamDescriptor` is already this: seeds are leaves in wire shape and each has a content-address key
(`src/ReplicationStream.ts:58,84,137`). A device pulling a descriptor and a server replica subscribing to a query's
keys are the same act.

### 4.2 Sharing instead of copying k times

1. **Inside a unit an event is stored once.** Ids are content addresses, so an event that belongs to five feeds a
   replica holds is one row with five index entries. `insertReplicatedEvent` is already idempotent (PG:1730-1817).
2. **Key subsumption.** If `b` is an ancestor of `a`, every event touching `(T, a)` touches `(T, b)`. A replica
   holding the feed of `(T, b)` can serve any query on `(T, a)` by filtering locally through its lineage index, and
   its frontier for `(T, b)` is a valid frontier for `(T, a)`. `(T, ⊤)` covers all. The coverage order follows the
   DAG, so the placer can *coarsen* (many subscribed keys under one ancestor become one subscription at the
   ancestor) and *refine* (a coarse feed that is too heavy for the few fine keys needed is replaced by them).
3. **Grouping by overlap.** A new query instance goes to the replica that already covers most of its keys, within
   capacity. Regions shaped like cones emerge where the workload is cone-shaped, without anyone naming a root.
4. **Replicas feed replicas.** A feed can be opened against any unit that holds the key, relaying its frontier.
   Fan-out from an owner is bounded by building a tree.
5. **Folds are keyed tables.** A query with a million parameter values is one fold table with a million rows in
   the replica that holds the feed, not a million units (the map's section 7 reaches the same conclusion).

Replication factor of an event = the number of replica units whose key sets meet `K(e)`. That number, not the
number of queries, is the cost dial (section 4.6).

### 4.3 Staying live, and going cold

A replica keeps a cursor per (source unit, key). The source sends events in its own order with positions; a
subscription with no new events still advances by watermark, as the conflation design requires
(`history/2026-09-26-subscription-conflation-design.md` §3). High-rate free tags are replicated *conflated* when the
query declares it tolerates that: "latest position per researcher" needs one ping per bucket, not all of them
(same note §1-2), which divides the replication factor of the heaviest tag.

Materialisation policy per query instance is the roadmap's: `ALWAYS_WARM`, `WARM_ON_ACTIVITY`, `LAZY`
(`concepts/architecture-roadmap-2026-10.md`, decision 2026-10-11). Each query already declares a latency
requirement (`src/projector/Freshness.ts:27`); the placer treats lag against that requirement as the signal.

Eviction is the store's existing deletion rule applied to a feed: an event may go only if no stored event has it in
its causal past, and only if another store holds it (`src/EventDeletion.ts:6-15`). **A negating event** (a
revocation, a return: `authorization.md` §4.4) is never evicted while the event it negates is held, even though it
is a leaf (finding B-02). For a replica: drop the fold
state, then the feeds with no subscriber, leaves first, and only events a keeper holds. The device's `PENDING`
refusal ("authored here and not yet synced may not go") is the keeper rule in its first form.

### 4.4 Routing

    route(q, p):  keys = keys(q, p)
                  unit = cache.lookup(keys)  else  placement.replicaFor(keys)   -- a unit covering keys, lag within tier
                  none? → LAZY: answer from the catch-all, and ask the Placer to materialise if the query is hot

Ids are not routable (the map, section 2). Three things pay for that, in order of preference:

- **Hints.** Every id a read returns carries its family's current `(unit, epoch)`. A command or query sends the
  hints it has. A stale hint gets `Moved(unit', epoch')`. No lookup on the hot path.
- **The anchor index.** One small row per event whose tag appears as an anchor in some watch shape or query source:
  `(id, tag, nearest anchored ancestor, placement override)`. A family without an override inherits the placement
  of its nearest anchored ancestor, so only families that have been moved cost a mutable row. Point lookups by id,
  so the index may be sharded by hash of id (hashing is sound here because the lookup has no filter).
- **Birth placement.** A new anchor is born in the unit that committed it, which is the owner of the keys its
  command pinned, usually its parent's family. Children land beside parents by default.

### 4.5 Read-your-writes when the writer and the replica differ

The command's result carries a **commit token**: for each event of the chain, `(id, tag, anchors)` and, for watched
keys, `(key, unit, epoch, position)`.

A replica serving query `q` with token `t`:

1. keeps the token's keys that meet `keys(q, p)` (the rest cannot change the answer);
2. for each, waits until its applied position for that key's source has passed the token's position, the feed
   sending watermarks past events its filter drops, and its fold checkpoint has passed that point;
3. answers.

**The wait is defined by positions, not by holding the ids** (finding B-08; `queries.md` §4). A replica whose feed
applies a predicate that excludes the written event, or a reader not allowed to receive it, would otherwise wait
until the timeout for an id it will never hold. Holding the id is a fast path. Across a handover the token's
`(unit, epoch, position)` is translated through the sealed epoch's last position, so a token survives moves. Zanzibar's zookies carry a timestamp for the same purpose
‡; here the token is exact because identity is global. The roadmap already states the client half: optimistic local
writes become canonical "when the frontier includes their event ids" (decision 2026-10-11).

`ReadFreshness` today steps the waited projectors a read needs, against an integer sequence
(`src/projector/ReadFreshness.ts:84-160`). It keeps its shape; what it waits for becomes the token.

Across feeds a replica applies events in *an* order that respects each source's order and parents-before-children.
It is a different linear extension from the owner's. A fold must therefore be order-independent, which is already
the order-independence rule of the verification plan and a standing rule for RouteLab's projectors.

### 4.6 Cardinality, unit count and cost

Units are sized by load, as tablets and ranges are, not by key count:

    units ≈ max( stored bytes / S_target ,  write rate / R_target ,  distinct hot query groups )

with split and merge thresholds around the targets (CockroachDB splits a range by load at 2,500 queries a second by
default, choosing a split point that balances load and minimises requests crossing it ✓). On Durable Objects the
caps are 10 GB and a soft 1,000 requests a second per object ✓ (the map, section 14), so `S_target` of 2 to 5 GB
and `R_target` of a few hundred a second leave room to move before a cap binds.

Monthly cost on a per-row-billed substrate, with `E` events, mean replication factor `r`, `w` rows written per
stored event (event, closure, index entries; 3 to 8 ‡), `m` fold rows written per event, batch size `b`:

    rows written ≈ E × (1 + r) × w + E × m
    requests     ≈ E × r / b
    storage      ≈ E × (1 + r) × bytes per event

| Workload (from the map, section 4) | E per month | r | Rows written | At $1.00 per million ✓ |
|---|---:|---:|---:|---|
| RouteLab, all events, pings replicated in full to two replicas | 1.86 M | 2 | about 22 M (w = 4) | inside the 50 M included ✓ |
| RouteLab, pings conflated to 30 s buckets for replicas | 1.86 M | about 0.1 | about 9 M | inside |
| H: one tenant at 1,000 events a second | 2.6 B | 1 | about 21 B | about $21,000; conflation or a keeper on object storage is not optional |

So the answers to "how many units, at what cardinality" are: keys and query instances are rows; units follow bytes
and rate; the bill follows the replication factor; and the first thing to tune for a heavy tag is how much of it
each replica needs.

A fold over `(T, ⊤)` for a tag too large for one unit needs the fold to be mergeable: partition the feed by anchor
across units and combine the partial states. The planned intent algebra classifies which folds are (V04's
`orderClass`); a query that is not mergeable and not partitionable has one unit as its ceiling, and the library
should say so at declaration time.

---

## 5. Question 3: moving events, and exactly where it is tricky

Copying a content-addressed event is easy. These are the places where it is not.

### 5.1 Completeness, not transfer

The receiver can verify every event it gets by re-hashing (`src/SyncServer.ts:449` step 3; `src/EventHash.ts:143`).
What it cannot verify from the events alone is that it has **all** of a key's events. The peer-to-peer design
reconciles by exchanging heads and walking backward, on the argument that a head commits to its whole history
(`history/2026-08-03-p2p-replication-streams-design.md` §2). That holds for chains. A key's feed is mostly
**siblings**: every `TerminalDocumented` under one network is causally unrelated to the others, so every one of
them is a head. For the keys that matter most (fan-in to a shared anchor), heads are the whole set.

Three mechanisms, used together:

1. **Positions.** Within one source unit a feed has an order, and "everything up to position P" is a complete
   statement. This is the fast path. `fetchByFilter` already pages by the hub's sequence number
   (`src/SyncServer.ts:679`, cursor at step 1).
2. **Seal records.** A handover or a sealed window ends a feed at a stated position with a record in the feed
   itself. A reader that has seen the seal knows that range is complete and where the feed continues (the shard
   lineage of Kinesis and DynamoDB streams ‡).
3. **Key digests.** Each unit maintains per key `(count, XOR of ids)`, updated on insert. Two units whose digests
   agree hold the same set, whatever their orders and positions. Today's probe compares a remote count with the
   count recorded at last convergence (`history/2026-09-14-replication-streams-over-rpc-design.md` §3.3;
   `src/StreamState.ts:81`); that is sound against one remote and unsound across two, because equal counts are not
   equal sets. On a mismatch, range-based set reconciliation over ids sorted by `(occurredAt, id)` finds the
   difference in a logarithmic number of rounds ‡.

### 5.2 Ancestor closure

Section 6 treats this in full, because the owner asked for it precisely. In short:

- **A copied event needs none of its ancestors' events to be verified or queried by lineage.** It needs its own
  bytes and its closure's ids.
- **The down-set is cheap where it is wanted.** Closure adds the ancestors of what you hold, not their other
  descendants. With a mean closure of 2.26, shared roots are a few rows per unit.
- **It is always available from the same peer.** A source that holds an event knows its ancestry (rule 1), so a
  sink never has to discover where an ancestor lives: it asks the peer that sent the child. `fetchByFilter` already
  returns each page's `ancestorIds` (`src/SyncServer.ts:811-830`).
- **A stub cannot be re-hashed.** The id is the hash of tag, payload, `occurredAt` and backlinks in one preimage
  (`spec/event-id.md`). A stub verifiable without its payload would need a two-level hash, which changes every id:
  not worth it. Stubs are trusted from an authenticated server source and auditable by fetching one path (section
  6.2). Personal fields are already commitments in the preimage (`personal-data.md`), so a stub or known id holds
  nothing that names a person.

### 5.3 Unbounded fan-in to shared roots

Copying the root itself is one event. The problem is only ever a *key* anchored at the root:

- A query on `(T, organisation)` is a large feed. Legitimate; it lands on a large replica and counts against the
  replication budget.
- A command pinning `(T, organisation)` makes the organisation's owner register every `T` event below it. No
  placement removes that; a finer key might (3.5).
- Every event touches `(T, actor's user)`. It costs nothing unless that shape is watched or subscribed.

So fan-in is not a property of moving events. It is the price of specific filters, and the placement layer's job is
to measure it per shape and report it.

### 5.4 Order and gaps

A source with concurrent writers has holes in its sequence until they resolve; the Postgres store's safe frontier
exists for this (`src/PostgresLiveDelivery.ts:10-27`). A feed is served only up to the source's safe frontier. A
single-writer unit has no holes. Children that arrive before parents are parked outside the append, as rule 1
requires and the key-value store does (`src/PendingChains.ts`); a parent arriving on any feed settles them.

### 5.5 Cursor survival

| Event | What happens to a cursor `(unit, epoch, position)` |
|---|---|
| Owner hands a family over | The old range ends with a seal naming the new unit and its start position. Finish the old range, follow. Exact |
| A replica is evicted or merged | The cursor's unit is gone or no longer holds the key. Open the feed elsewhere and reconcile by digest; at worst replay the key. Correct, at-least-once |
| A unit is restored from backup | Its positions rewind. The unit's instance id must change so old cursors are foreign (`src/Cursor.ts:19-25` carries `instance`; a foreign token replays from the beginning, `src/Cursor.ts:5-15`) |
| A fold's checkpoint | Local to the replica; never travels |

"A cursor is an optimisation; the id set is the truth" (the map, section 8) is the rule. The key-value store's
cursor is already a vector of per-writer heads (`src/Cursor.ts:27-33`), so the contract has one multi-source
position in it today.

### 5.6 The rest of the list

- **Predicates away from the data.** An owner that does not hold a key's recent events can only compare frontiers.
  That is safe and over-conflicts. Exactness needs the bodies in a window (3.1).
- **Mixed versions.** Units run different builds during a deploy. Events travel as the encoded payload their id was
  hashed from (`src/SyncServer.ts:631` onward), so upcasts are a read-time matter and safe. Watch shapes are not:
  they need the barrier of 3.6.
- **`addBacklink` is safe.** A migrated backlink points into the event's existing closure
  (`src/BacklinkMigration.ts:8-17`), so `K(e)` does not change and no feed has to be rebuilt.
- **Erasure.** Deleting an event everywhere requires knowing every copy. The placement map's source table is
  therefore a system of record, not a cache, for any tag that can be erased.
- **Authorisation.** The sync hub gates each chain and each read per caller (`src/SyncServer.ts:56`). Unit-to-unit
  feeds inside a deployment skip the gate; a replica that serves clients applies it at read.
- **Cost of a move.** Authority: rows equal to the family's keys with a frontier, one map write, a pause of a round
  trip. Replica: the feed's bytes and row writes at the target, then deletes at the source. A replica move is
  make-before-break, so it costs money, never availability.

### 5.7 One protocol for devices and servers

Yes, and the history already contains it. The revised peer-to-peer design is a connection carrying unidirectional,
sink-initiated streams: `Open{scope, mode}`, then `Heads`/`Want`/`Data`/`Have`, with staging per store
(`history/2026-08-03-p2p-replication-streams-design.md` §11). A server feed is that stream with three additions:

| Addition | Why |
|---|---|
| `Open` may carry a resume position, opaque to the sink | Sibling feeds need positions (5.1) |
| `Seal{key, final position, continues at}` and `Digest{key, count, xor}` | Completeness across moves |
| `Data` on a live stream is sent without a `Want` | Already argued there as "a standing want" |

Differences that stay outside the protocol: a device is untrusted as a source (gate and re-hash always; nothing derived is accepted from it) and trusts
the hub as a sink, so it may hold copies truncated at horizons (section 6); a device
schedules its uploads in tiers (`src/PushScheduler.ts`); a device's upload is the hub pulling, and what arrives is a
*registered* append at the owners of its watched keys. Today that arrival is the hub's `insertReplicatedEvent`,
which bumps the sequence and so conflicts in-flight commands (`src/SyncServer.ts:355`); registration is the same
effect, per key.

Two things become possible that are not today. A device's command can carry the frontiers it read, so the owner can
tell on arrival whether the offline decision was made on a stale view and flag it (the facts are still accepted;
this is detection for the under-merge rule, not prevention). And a device can *hold* a family's lease while offline when nobody
else writes it (its own survey session), which makes its offline commands properly conditional. Both are later
stages.

---

## 6. Closure horizons: what a copy must carry

Added on the owner's input of 2026-12-11. The worry: backlinks are part of an event's content address, so a copied
event drags its whole ancestry along even when a query reads one kind of event. Checked against the code, that is
not what the hash requires. It is what contract rule 1 requires as written, and the rule can be restated.

### 6.1 What actually needs an ancestor, and how much of it

The hash covers the parents' **ids**, not their contents (`src/EventHash.ts:10-13`; preimage at `:163-168`). So a
copied event is verified from its own bytes alone. The direct parents' ids are proven by that hash. Ancestors
further up are committed to only transitively.

| What reads an ancestor | Where | What it needs of the ancestor |
|---|---|---|
| Verifying a copied event's id | `src/SyncServer.ts:449` step 3; `hashEvent` | Nothing |
| Lineage filters (`tracesTo`), conflict checks, the lineage index | PG:368, 1169, 1230 | Nothing: they read the closure ids stored **on the event's own row** (`flat_ids`, PG:131; `flatIds` in the key-value store's metadata, `src/GraphEventStoreClientKV.ts:124,331`) |
| Deriving a new or inserted event's closure | Append: PG:2705-2726. Insert: PG:1749-1813 | Of each **direct parent**: tag, closure ids, backlink paths. The Postgres store already names this `ParentMeta` (PG:332-336) and caches 50,000 of them. No payload is read on the write path |
| The backlink tag check | PG:1749-1760 (`InvalidBacklinkTag`) | The direct parent's tag |
| Structural commutativity rules | `enforceCommutativity`, PG:2843; `src/Commutativity.ts:20-41` | Tag, backlinks, backlink paths and closure of the nodes on two paths. No payload |
| Conflict keys and watch shapes (section 2.2) | new | The **tag** of each closure id, to form a shape |
| The sync gate | `src/SyncServer.ts:45-70` (`ancestorClosure`) | Ids |
| Deleting an event | `src/EventDeletion.ts:6-15` | Nothing above it; it looks at descendants |
| `.backlinks.x.fetch` in a command or a fold | `makeGhost`, `src/GraphNode.ts:276-383`: every hop is `store.getById` (`:308-309`) | The **event** at each hop, because the next id is read from the fetched node (`:383`). A hop needs only its backlink ids; the last step needs the payload |
| A read-time `migrate` for an added backlink | `ClosureNodeSingle`, `src/BacklinkMigration.ts:74-106` | Payloads of whatever the callback follows |

So only two things ever read a parent's payload: code that walks to it (`.fetch`, `migrate`), and a filter that
selects it as an event in its own right. Everything the store does on its own needs ids and a few derived fields of
the direct parents.

### 6.2 Three levels of holding, and rule 1 restated

| Level | Fields | Enough for |
|---|---|---|
| **Present** | The event | Everything |
| **Stub** | `id`, `tag`, closure ids, backlink paths: `ParentMeta` plus the id; optionally the stored payload (commitments, no sidecar), which makes it re-hashable | Appending or inserting a child under it; path agreement; the tag check |
| **Known id** | `id`, `tag` | Lineage filters, keys and shapes, the gate |

**Rule 1′ (decided 2026-12-11; these levels are its round-2 amendment, `../decisions/2026-12-contract-rules.md`
§1′, DR-28).** *Every direct parent of a held event is present or a stub. Every other ancestor
is at least a known id. An append or insert whose backlink names an id that is neither present, nor a stub, nor
earlier in the same chain fails with `MissingCausalParent`, as today. A read that needs the body of a stub or a
known id fails with `BeyondHorizon { id, tag }`, which a host may answer by fetching from a unit that has it. It is
never "not found" and never an empty result: a query whose leaf can select a tag the copy holds only as stubs
fails with `BeyondHorizon` too (warned at `Model.make`). A stub's body that arrives later must re-hash to its id
and match its tag and backlink paths, and gets a position like any insert. A device, which both authors and
copies, treats a stub as stored for rule 1.*

The reason rule 1 gives for itself is "every lineage query, scope and conflict check relies on the ancestor closure
being complete". Rule 1′ keeps that: the closure's ids are complete on every unit. It relaxes only the presence of
bodies nobody reads.

What a truncated copy cannot do is prove its upper ancestry. A stub's closure and a known id's tag are asserted by
the source. Three facts bound that:

- A receiver can audit any claimed ancestor by fetching one path of events to it (depth, not closure size).
- Devices already trust the hub this way: `fetchByFilter` returns `ancestorIds` the device does not re-derive
  (`src/SyncServer.ts:811-830`; `history/2026-09-14-replication-streams-over-rpc-design.md` §3.1 step 5 and §8.2).
  The rule, stated once (and in the target API §6): **event ids are recomputed by the receiver; ancestor closures
  and stubs are accepted only from an authenticated server source, never from a device.**
- The untrusted direction is unchanged. A hub deriving the closure of a device's event uses its own parents and
  refuses a missing one (`src/SyncServer.ts:449` step 4). Keepers together hold every body (law:placement-9).

### 6.3 Horizon tags

The owner's proposal: the registry may mark some tags as **closure horizons** (`OrganizationCreated`,
`ProjectCreated`, `AssignmentCreated` are the examples given). A horizon says how far a copy's ancestry extends. It
says nothing about where events live or who orders them.

Definition. For an event `e`:

    Carry(e) = { e } ∪ { a ∈ C(e) : some backlink path from e to a has no horizon-tagged event strictly between }

A copy of `e` carries the bodies of `Carry(e)`: everything up to and including the nearest horizon event on each
path. The direct parents of those edge events come as stubs; the rest of `C(e)` as known ids. A tag may be declared
an **exclusive** horizon, meaning the horizon event itself is a stub: the right setting for `UserAccountCreated`,
which sits behind nearly every actor backlink and holds personal data.

With no horizons declared, `Carry(e)` is the whole closure and the system behaves as it does today.

Consequences worth having:

- **A promise code can rely on.** On any unit that holds `e`, walking from `e` up to its nearest horizons is local.
  A command or fold that stays inside needs no declaration and can never meet `BeyondHorizon`.
- **Bounded work per copied event** however deep the domain's chains grow.
- **Sensitive or irrelevant roots stay put.**
- **A default for the anchor index** (section 4.4): horizon events are the entities commands and queries filter by,
  so they are the natural rows to route on. That is a convenience, not a rule; any ancestor can anchor a key.

Honest size of the benefit: on RouteLab's dev data the mean closure is 2.26 ids and the maximum 20, so truncation
saves little storage today. The value is the contract, the personal data, and the depth bound.

### 6.4 Why a horizon is not a scope under another name

| | A scope or home rule | A horizon |
|---|---|---|
| Decides who orders an event | Yes | No. Authority is per conflict key (section 3) and keys may be anchored above, at or below any horizon |
| Decides where an event is stored | Yes | No. It decides which *ancestor bodies* accompany a copy, wherever the copy goes |
| An event belongs to exactly one | Yes; overlap must be resolved by a rule | No. Horizons of different tags overlap freely (an event is under an assignment, a project and an organisation at once) and nothing has to choose |
| Getting it wrong | Commands become cross-partition; fixing it is a migration of every unit | Reads cross the horizon and cost a remote fetch, or copies carry more than needed. Latency or bytes, never correctness |
| Changing it later | Re-home events, rewrite positions | Add a horizon: replicas may drop bodies above it. Remove one: replicas backfill bodies by an ordinary feed. No id, key, owner or position changes (law:placement-15) |

The test that separates the two: a wrong horizon can be corrected while the system runs, by replication alone.

Can the library find horizons itself? Partly. The reach recorder (section 7.3) shows where walks stop, and the
watch shapes show which tags anchor filters, so it can print candidates and lint the declaration ("`X` anchors 12
shapes and is not a horizon"; "`Y` is a horizon and 40% of walks cross it"). What it cannot know is intent: which
tags will still be the meaningful anchors when the next command is written. That is why this one piece of
structure is declared.

It is a property of replication, not of an event's meaning, so like the proposed `storage` policy
(`history/2026-10-28-tiered-event-storage.md` §2.2) it should not need an event revision, and it composes across
registries by union.

### 6.5 What changes on the wire and in the stores

- A `Data` frame from a full or trusted source carries the event, its closure as `(id, tag)` pairs, and stubs for
  the edge. Today the wire carries no derived field by design
  (`history/2026-08-03-p2p-replication-streams-design.md` §4.1), and `ancestorIds` come without tags
  (`src/SyncRpc.ts:47`). The device-to-hub direction stays as it is: nothing derived is accepted from a device.
- Each store gains a small table of stubs and known ids beside its events, and `insertReplicatedEvent` accepts a
  closure from a trusted source when a parent is a stub.
- `getById` and the ghost's `fetch` report `BeyondHorizon` distinctly; a host layer may turn it into a remote
  fetch.
- A read-time `migrate` (`src/BacklinkMigration.ts`) that follows a path past a horizon cannot run on a truncated
  unit. Its result is a pure function of the closure, so a full unit computes it and the migrated backlink travels
  with the copy as a derived field (the side table of todo E01). This is the one place where truncation touches
  registry evolution, and it needs its own test.

---

## 7. What each command reaches

Also added on the owner's input. The question: outside compile time, exactly how far does each command read into
the closure, so that the answer can drive placement? This is the measurement the map called spike-1.

### 7.1 A name

The code already avoids "invariant": the builder verb is `.require(...)`, the field is `requirements`
(`src/CommandBuilder.ts:295,363`), the module is `DomainPrecondition.ts`. Suggested vocabulary:

- **Requirement**: what a command requires to hold at the moment of decision, against what it read. Checked where
  the command runs. Not guaranteed to survive a merge of two devices' histories.
- **Rule**: a statement about all reachable histories, checked by the verification harness (wave 7 keeps
  `Rule.always`, `Rule.stable`, `Rule.sometimes`).

"Invariant" is retired (the rule kind is `Rule.always`). A requirement is how a command tries to uphold one, and the under-merge check (V07)
reports whether it succeeds under merge.

### 7.2 Every way a command reads

| Read | Declared as data today? | Code |
|---|---|---|
| Filter leaves of `.query` and of each requirement | Yes, per input: the leaf is a value | `src/CommandBuilder.ts:677-700` |
| `.queryById` | Yes: a tag and an id taken from the input | `src/CommandBuilder.ts:470` |
| `resolvedFilters`' `resolve` step | No: an arbitrary effect over the reader | `src/DomainPrecondition.ts:72-79` |
| Input and user-data codecs that read the store while decoding | No | `src/CommandBuilder.ts:281-283, 646-652` |
| Walking ancestors in a requirement's `validate` or in a handler: `node.backlinks.route.backlinks.networkModel.fetch` | No: a `Proxy` builds the next id source from the current fetch | `src/GraphNode.ts:358-383` |
| `handlerEffect` | No | `src/CommandBuilder.ts:556` |

Two facts make this tractable. Every one of these goes through one service, `EventStoreReader`, which the command
pipeline provides at four sites (`src/CommandBuilder.ts:648, 652, 664, 722`). And the ghost proxy knows the whole
path at each hop: the tag it stands on, the key asked for, and the target tag from the registry
(`resolveBacklinkTarget`, `src/GraphNode.ts:347`).

A command's **reach** is the set of `(start, path, level)` it reads: a start (an input id or a filter leaf), a
sequence of backlink keys, and whether the end is read as a body or only passed through.

### 7.3 Four ways to know the reach

| | How | Gives | Cost and limits |
|---|---|---|---|
| **(a) Declared paths** | Paths become data, as filters are: `.walks("network", (input) => Path.from("DirectionDocumented", input.directionId).via("route").via("networkModel"))`. The pipeline fetches them and hands the nodes to requirements and the handler, as `.queryById` does today | An exact upper bound, readable from the registry without running anything | Conditional walks are fetched always. Free dot-walking in handlers goes, or stays only along declared paths. An API change to every command that walks |
| **(b) Recorded paths** | A recording reader and a recording ghost (the proxy appends `key` to a path it carries). Run every command over generated histories and inputs: wave 7's history generator (V01) and command explorer (V05) already produce both. Take the union per command | A lower bound that needs no change to any command. In production the same recorder is one attribute on a span that already exists (`graph_eventstore.ghost_fetch`, `src/GraphNode.ts:331`) | Conditional access can hide a path. Report saturation (runs since the last new path) and treat the result as evidence, not proof |
| **(c) A guard** | The reader a command is given is bounded by its footprint. A read outside it follows a policy: `fail` (tests and CI), `fetch` (production: read through to a unit that has it, record the miss, raise a signal), `warn` (a full store, where the data is there anyway) | Soundness whatever the analysis missed. In `warn` mode on today's single Postgres it validates a recorded footprint before any truncated copy exists | Needs the bounded reader at the four provide sites and in `makeGhost` |
| **(d) Declare and verify** | Horizons give the default allowance. Paths that cross a horizon are declared (a). The recorder (b) checks both directions: a path observed but not allowed fails the test; a path declared but never observed is reported. The guard (c) enforces at run time. A lock file per command (the pattern of V09) makes any widening visible in review | An upper bound from declarations, a lower bound from observation, and a diff between them | The most machinery; each piece is small |

**Recommendation: (d), built in the order b, c, horizons, a.** The recorder and a `warn` guard need no API change
and produce the spike-1 numbers at once. Horizons then make most commands need no declaration at all: **a command
declares only the walks that cross a horizon.** Declared paths arrive last and only for those.

A type-level nudge is possible on top: `GetGhostTransitive` (`src/GraphNode.ts:65`) could stop at horizon tags so
that walking past one does not type-check without an explicit step. It should wait for the type-cost benchmark
(T04); the registry's type depth is already a known limit.

### 7.4 From reach to the event set a unit must hold, and so to placement

For a command `c` with input `i`, write `Leaves(c, i)` for its filter leaves (pinned and advisory), `ById(c, i)` for
its by-id reads, `Walks(c, i)` for declared walks that cross a horizon, and `Parents(c, i)` for the direct backlink
targets of the events it will append. Then:

    Hold(c, i) =  bodies:  events matching Leaves(c, i)  ∪  ById(c, i)
                           ∪ Carry(x) for each such event x                 -- free: comes with every copy (6.3)
                           ∪ the events along Walks(c, i)                   -- the only extra subscriptions
                  stubs:   Parents(c, i) not already present
                  ids:     the closure of all of the above

    Authority(c, i) = { key(f) : f pinned in Leaves(c, i) }  ∪  Wwatched(the appended events)

A command is **local** to a unit that owns `Authority(c, i)` and holds `Hold(c, i)`. Because the copy rule already
brings `Carry` with every event, a unit that subscribes to the command's key feeds holds almost all of `Hold`
without being told. What remains is `Walks`: a by-id subscription per cross-horizon path.

Per command, with ids abstracted to tags, this is a **footprint record**, the unit of the spike-1 report:

    DocumentTerminal                                  (illustrative; RouteLab's commands were not read)
      pins     (TerminalDocumented, NetworkModelCreated)  [name =]
      reads    NetworkModelCreated by id
      walks    —                                          (stays inside the NetworkModelCreated horizon)
      emits    TerminalDocumented   → registers under (TerminalDocumented, NetworkModelCreated)
      parents  NetworkModelCreated (present), UserAccountCreated (stub)

The placement layer reads these records three ways. The `pins` and `emits` lines are the watch shapes of section
2.3. The `pins` of all commands, joined on shared anchors, are the co-access graph the Placer cuts (section 8.2).
The `reads` and `walks` lines say which feeds a unit needs beside the ones it owns, which is the replica set to
place with it. The map's question "is this partitioning legal for these commands?" becomes a number per command and
placement: how many of its keys and how much of its hold set are elsewhere.

### 7.5 Folds have a reach too

A projector handler can fetch an ancestor (the runtime has a skip reason for a failed one: `READ`,
`src/GraphEventStoreClient.ts:315-319`), and a query's fold will be able to as well. The same recorder and guard
apply, with `Hold(q, p)` defined the same way from the query's sources. A replica that serves `q` must hold it.

---

## 8. Question 4: continuous rebalancing

### 8.1 Signals

| Signal | Granularity | Drives |
|---|---|---|
| Registrations per second | key, family, unit | Split a unit; refine a key |
| Conflicts and their share of attempts | key, shape | Refine a key; run the command at the owner |
| Co-access: pairs of families pinned by one command | family pair | Co-locate; choose a split line |
| Cross-unit commands | command, family pair | Co-locate or pin |
| Feed bytes and rows | key, unit | Split a replica; refine or conflate |
| Subscribers and reads per second, fold cost, hit rate | query instance | Materialise, evict, coarsen |
| Lag against the declared requirement | query, unit | Move a replica closer to its source; split |
| Storage and request rate against caps | unit | Split; shed free tags to ingest units |
| Moves per family in a window | family | Freeze |

The same table is a modelling report for the developer: "command `DocumentTerminal` pins `(TerminalDocumented,
NetworkModelCreated)`; 40% of this network's appends serialise on it". Aggregates hide the cost of an invariant
inside a boundary chosen in advance. Here the cost of each invariant is a number per shape.

### 8.2 The decision procedure

A singleton, the **Placer**, runs on a period and on threshold alarms. Every action is one of five idempotent moves
with a budget; nothing it does is needed for correctness.

    authority:
      cross-unit rate(a, b) > θ  and  load(U_a) + load(b) < cap        → hand b over to U_a
      load(U) > cap                                                    → split U along the lightest cut of its
                                                                          co-access graph (components first)
      conflicts(k) high and the leaf has an equality                   → refine k (3.5)
      load(U) < floor for a long time                                  → hand its families to a neighbour, retire U
    replicas:
      heat(q, p) > θ and not materialised                              → materialise at the unit covering most keys
      many fine keys subscribed under one ancestor                     → coarsen to the ancestor's key
      a coarse feed mostly unread                                      → refine to the keys in use
      cold beyond TTL                                                  → evict (4.3)
      lag > requirement                                                → subscribe nearer the owner, or split
    guards:
      hysteresis on every threshold; at most N moves in flight; a family moved m times in a window is frozen;
      placement constraints (a jurisdiction, a dedicated unit, a cost ceiling) are inputs, checked before a move

"Split by sub-root", which the map lists as a mechanism to choose, appears here as an outcome: families with no
co-access edge between them are separate components, and a project that nothing pins together with its siblings is
one. Schism and Clay partition a co-access graph this way for relational stores ‡; Slicer and Shard Manager supply
the control-loop discipline (weighted moves, constraints, a central assigner with leases) ‡.

A constraint deserves a note. On Durable Objects a jurisdiction or a location hint can be given only when an object
is first created, and an existing object does not change location ✓
(<https://developers.cloudflare.com/durable-objects/reference/data-location/>). So relocating data on that platform
*is* this document's move: a new unit in the right place, a replica, a handover, an eviction.

### 8.3 Laws

Stated so that a test can fail them.

| # | Law | Statement |
|---|---|---|
| law:placement-1 | Key soundness | For every leaf `f` and event `e`: `f` matches `e` ⇒ `key(f) ∈ K(e)` |
| law:placement-2 | One authority | For every key and epoch at most one unit accepts registrations; epoch `n+1` opens only after `n` is sealed |
| law:placement-3 | Conditional safety | If an append with read set `{(k, F_k)}` is accepted, no event matching the pinned leaf of any `k` was registered after `F_k` and before the append, across any number of handovers |
| law:placement-4 | Placement transparency | For every history and every two placements, a query's answer after quiescence equals the reference fold over the history. During a move, an answer is the fold over a parent-closed subset and never goes backward for one reader |
| law:placement-5 | Replica completeness | A unit advertising position `P` for key `k` from source `S` holds every event `S` registered under `k` at or before `P`; equal digests imply equal sets |
| law:placement-6 | Closure (rule 1′) | On every unit, each direct parent of a held event is present or a stub, every other ancestor is a known id, and the closure ids on each event's row are complete; every query answers as on the full store or fails with `BeyondHorizon` (R2B-09) |
| law:placement-7 | Convergence | Any multiset of deliveries in any parents-first order yields the same held set and the same fold answers |
| law:placement-8 | Read-your-writes | A read carrying a commit token, at any replica serving the query, includes every token event whose keys meet the query's |
| law:placement-9 | Durability | Every acknowledged event is held by at least one keeper at all times; eviction removes only what a keeper holds |
| law:placement-10 | Cursor safety | Resuming from any cursor after any sequence of moves skips no event |
| law:placement-11 | Fencing | A registration, pin or feed frame naming a stale epoch is refused |
| law:placement-12 | Free appends | An append with no read keys and no watched write keys, accepted anywhere in any order, changes no command's outcome |
| law:placement-13 | Stable keys | `K(e)` is the same on every unit and under every registry revision that only adds backlinks or revises payloads |
| law:placement-14 | Reach containment | Every read a command or fold makes is inside its footprint (horizon allowance plus declared walks), and the unit chosen to run it holds the body of everything in that footprint. A read outside is `BeyondHorizon` or a recorded remote fetch, never a wrong answer |
| law:placement-15 | Horizon neutrality | Changing the set of horizon tags changes no event id, no key, no owner, no position and no query's answer; it changes only which bodies units hold |

"A move never changes a query's answer" is law:placement-4. "No event has two authorities at one epoch" is law:placement-2.

### 8.4 Checking them with wave 7

| Law | Wave 7 piece that checks it | What has to be added |
|---|---|---|
| law:placement-1, law:placement-13 | V01 generated histories, V03's differential against `filterMatcher` | Generated filter expressions paired with `key`; registry revisions from `registryEvolutionFixtures` |
| law:placement-7 | V02 linear extensions, V03 convergence, V04 order-independence | Nothing new: it is the order-independence and convergence rules |
| law:placement-12 | V06 `Footprint.of(command)` | The watch-shape derivation is the same function; the law is "no command's footprint contains a free tag's shape" |
| law:placement-2, law:placement-3, law:placement-11 | V05 command explorer with stale snapshots | A **placement explorer**: `k` memory stores as units plus an in-memory placement map; handover steps, crash points between steps, and stale routes as explorable actions interleaved with commands. The oracle is refinement: the accepted commands and their outcomes must be a possible run of one memory store |
| law:placement-4, law:placement-5, law:placement-8, law:placement-10 | V07 replicas (`k` memory stores, sync steps moving parent-closed sets) | Replica add, evict, coarsen and refine as actions; feed cursors resumed at every point; token waits |
| law:placement-9 | V07 | Keeper marks and eviction as actions |
| law:placement-6, law:placement-15 | V01 histories, V03 convergence | Copies made under different horizon sets, including none: lineage queries, keys and conflict checks must agree with the full store; a horizon change mid-run must leave answers unchanged |
| law:placement-14 | V05 command explorer, V04 for folds | The recording reader and ghost (section 7.3 b) run under the explorer; the guard in `fail` mode; the footprint lock in the style of V09 |
| all | V08 `Verify.model` report | A "placement" section: moves explored, laws checked, truncation |

The handover protocol is small enough (two units, one family, three commands, crash at each step) to explore
exhaustively. It should be written against the explorer before it is written against any platform.

---

## 9. Question 5: substrates

The design asks a substrate for five things: an addressable unit with durable storage; one writer at a time per
unit; a timer; unit-to-unit messages; and one small strongly consistent map.

| | Postgres + workers | Durable Objects | Rivet actors | Effect Cluster entities | Phone (key-value store) |
|---|---|---|---|---|---|
| **A unit is** | A lock key and frontier rows in one database (logical), later a database | An object with SQLite | An actor with SQLite ✓ | An entity (mailbox); storage is yours | The app's store |
| **Given: single writer** | Row or advisory locks; a transaction spans any keys, so no command is ever cross-unit inside one database | Yes, per object ‡ | Yes ‡ | Per entity while its shard lock is held; locks refresh every 10 s and expire after 35 s (`effect/src/cluster/ShardingConfig.ts:235-236` in the installed 4.1.1), so storage writes still need the epoch check | One process |
| **Given: durable identity** | Yes | Yes; an object does not move ✓ | Yes ‡ | No: an entity is compute, rebalanced over 300 shards per group by default (same file, line 231) | Yes, until uninstalled |
| **Given: addressing** | Connection string | By name ✓ | By key ✓ | By entity id; `getShardGroup(entityId)` can steer heavy units to their own runners (`effect/src/cluster/Entity.ts:93`) | n/a |
| **Given: timers, messages** | A drain woken by a queue (`src/projector/Drain.ts`) | Alarms ‡, object-to-object calls ‡ | ‡ | Persisted messages (`SqlMessageStorage.ts`), singletons, cron: an outbox and the Placer's host for free | Foreground and background tasks |
| **Given: predicate evaluation at the owner** | SQL over the same data: exact checks for free | SQLite in the object | SQLite | Whatever storage you bring | In memory |
| **The library builds** | Key locks, frontier rows, the safe-frontier fence (3.7); feeds are lineage subscriptions it already has | Placement map (one object), feeds with an outbox drained on alarm, handover, digests, the Placer, cost meters | The same as Durable Objects | Unit storage, and everything above; rebalancing of *compute* is given | Contexts on the key-value store (contract rule 2; `captureContext` dies today, `src/GraphEventStoreClientKV.ts:2162`); stream state per key |
| **Caps that shape placement** | One append lock today; size | 10 GB, about 1,000 requests a second, 100 bound parameters, per-row billing ✓ | Not read | Runners must stay up | Storage, battery, connectivity |
| **Best role** | Root unit, catch-all replica, keeper; stages 1 to 3 entirely | Owners, replicas, ingest; scale to zero | As Durable Objects, self-hosted | Compute for logical units over shared SQL; the Placer | Replica of its descriptors; ingest; later a lease holder |

What no platform gives: the keys, the frontiers, the feeds, completeness, the map, the moves. Platforms rebalance
compute. The map said it (its section 8) and nothing read since changes it. What Postgres gives that the others do not
is a transaction across arbitrary keys, which is why the first three stages lose nothing by staying there.

---

## 10. What the library would own

### 10.1 New components

| Component | Responsibility | Interface sketch |
|---|---|---|
| `ConflictKey` | Pure: `keyOfLeaf(leaf)`, `keysOfEvent(tag, closure, payload, shapes)`, `covers(k1, k2, closure)`, canonical encoding | No services |
| `Footprint` | Watch shapes from a command registry by probing; the run-time recorder; the free-tag classification | `Footprint.of(command)`, `Footprint.shapes(registry)` |
| `Reach` | The recording reader and ghost; the bounded reader with `fail`, `fetch` and `warn`; declared `Path`s; the footprint record and its lock | `Reach.record(command)`, `Reach.bound(reader, footprint, policy)`, `Path.from(tag, id).via(key)` |
| `Horizon` | The registry declaration; `Carry(e)`; stubs and known ids in each store; `BeyondHorizon` | `registry.horizon(tag, { exclusive? })`, `Horizon.carry(event, closure)` |
| `Frontier` | Per-key frontier state in a store; the key-vector `Position` | `read(keys)`, `advance(keys)`, `check(readSet)` |
| `Authority` | Register and conditional-append against frontiers; pins; seal and open | `register(chain)`, `append(chain, readSet)`, `seal(family)`, `open(family, inherited)` |
| `Feed` | Source and sink of a key feed: positions, seals, digests, parking | `open(keys, from, mode) → Stream<Frame>`; `Frame = Data \| Have \| Seal \| Digest \| Watermark` |
| `Replica` | A store plus folds subscribed to a key set; reference-counted feeds; eviction | `ensure(keys)`, `await(token, keys)`, `evict(keys)` |
| `PlacementMap` | Families → owner and epoch; keys → sources; query groups → replicas; the anchor index; compare-and-set | A port with Postgres, memory and object bindings |
| `Router` | Hints, cache, `Moved` handling for commands and queries | `routeCommand(input, hints)`, `routeQuery(q, p, token)` |
| `Signals` | The counters of 8.1 as Effect metrics and a sampled co-access log | Metrics only |
| `Placer` | The policy loop; dry-run mode that only reports | `plan(signals, map) → Move[]`, `execute(move)` |
| `UnitHost` | The five things of section 9 as one port | Bindings: Postgres-logical, memory, Durable Object, Rivet, Effect Cluster |
| `PlacementSim` (testing) | Units as memory stores, explorable moves and crashes | For law:placement-2 to law:placement-11 |

### 10.2 Existing modules that change

| Module | Change |
|---|---|
| `src/LineageEventFilter.ts`, `src/FilterMatch.ts` (T22) | A leaf exposes its key; the reference matcher gains the law:placement-1 property test |
| `docs/decisions/2026-12-contract-rules.md` §1 | Restated as rule 1′ (section 6.2), if the owner agrees |
| `src/EventRegistry.ts` | A horizon marker per tag, outside event revisions |
| `src/GraphNode.ts:276-383` (`makeGhost`) | Carries its path; reports each hop to the recorder; `fetch` distinguishes `BeyondHorizon` |
| `src/GraphEventStoreClient.ts` (`EventStoreReader`, `getById`) and the four provide sites in `src/CommandBuilder.ts:648-722` | The reader a command receives is the bounded one |
| The four stores | A stub and known-id table; `insertReplicatedEvent` accepts a source's closure when a parent is a stub (PG:1749-1813 reads the parent row today) |
| `src/BacklinkMigration.ts`, todo E01 | A migrated backlink travels with a copy as a derived field, so a truncated unit need not run `migrate` |
| `src/FineGrainedContext.ts:29` | `atSequence: number` becomes an opaque `Position` holding per-key frontiers (T27 already removes the number) |
| `src/CommandBuilder.ts:677-700`, `src/DomainPrecondition.ts:56-79` | The pipeline computes read keys from resolved filters and write keys from the built chain; the result carries a commit token (T32) |
| `PG:1736, 2373, 2650` | Table-wide advisory lock becomes sorted per-key locks plus a shared barrier lock |
| `PG:1230-1290`, `PG:3275-3297` | The check compares frontiers first, then runs the predicate SQL only for moved keys; the fence is the safe frontier or the frontier rows |
| `PG:2430-2434` | `replicateFromRemote` stops dying: a server store can be a sink (T19 makes replication a shared function) |
| `src/Cursor.ts:19-37` | A third envelope: a vector of `(unit, epoch, position)` per source |
| `src/SyncServer.ts:679-830`, `src/SyncRpc.ts` | `FetchByFilter` grows into the feed source: opaque positions instead of a parsed integer, seals, digests |
| `src/Replicator.ts`, `src/StreamState.ts:81` | The sink half of the feed; watermarks hold digests and source positions, not a bare count |
| `src/ReplicationStream.ts:84` | A seed's key is its conflict key when the seed has at most one anchor and no predicate; otherwise the two are stored side by side |
| `src/projector/Checkpoint.ts`, `Feed.ts`, `ReadFreshness.ts` | A fold's sources are feeds with per-source cursors; `ReadFreshness` waits on a token. `ReadFreshness.Placement` (line 116) needs renaming or absorbing, since it already uses the word for unit-to-target mapping |
| `src/ProjectorLease.ts`, `src/LeaseSession.ts` | Generalised to a family lease on the Postgres binding |
| `src/EventDeletion.ts` | The refusal rules gain "no keeper holds it" |
| `src/PushScheduler.ts`, `src/SyncClient.ts` | Unchanged until the device moves to the feed protocol |
| Wave 6 (C01, C06, C07, C17, C20) | The "scope store", "scope router" and "home rule" todos are superseded: the object hosts a unit; what it owns is the map's business |

### 10.3 What it deliberately does not own

Storage tiers and keepers (the storage-classes document); how registries compose and whether keys are namespaced
per registry (the composable-registries document); the query registry itself; authorisation policy.

---

## 11. A staged path from today's single Postgres

Each stage ships alone and leaves the system working. Stages 1 to 3 need no new platform.

| Stage | What exists after it | Moves data? | Proves |
|---|---|---|---|
| **0. Today** | One Postgres, one table lock, projectors on one feed | | |
| **1. Keys and reach, pure** | `ConflictKey`, `Footprint`, the reach recorder and a `warn` guard; law:placement-1 and law:placement-12 as tests; a footprint record per RouteLab command (watch shapes, free tags, co-access, walks). Signals recorded in production with no behaviour change | No | Whether the workload is shaped as hoped: how many shapes, how many are `(T, ⊤)`, how connected the co-access graph is, where walks stop (the candidate horizons) |
| **2. Keys in Postgres** | Per-key locks behind a flag, the safe-frontier fence, then frontier rows; positions become key vectors (with T27) | No | Concurrent appends to unrelated keys; the conflict rate per shape; the fix of 3.7 |
| **3. One replica, truncated** | The feed protocol on the existing RPC; a second store (a schema, a SQLite file or an object) holding one query group; commit tokens and waits by id; digests; horizons declared, rule 1′ in the stores, copies cut at horizons, the guard in `fetch` mode | Copies only | law:placement-4, law:placement-5, law:placement-6, law:placement-8, law:placement-14, law:placement-15 against real data, with the root still the only owner |
| **4. Free appends leave the root** | Ingest units accept unwatched tags; keepers hold them; replicas get them conflated where allowed | Pings stop entering the root | law:placement-9, law:placement-12; removes 97% of RouteLab's volume from the write path |
| **5. A second owner** | Placement map, router with hints and `Moved`, handover; first in `PlacementSim`, then between two Postgres databases or two objects | Authority only | law:placement-2, law:placement-3, law:placement-10, law:placement-11 |
| **6. The Placer** | Dry-run first (it reports the moves it would make), then live with budgets | Continuously | Stability: moves per day, no oscillation |
| **7. Devices on the feed protocol** | One protocol; late validation of offline contexts; optionally leases to devices | No | The under-merge rule measured in production instead of argued |

Stage 1 is also the cheap decisive measurement the map called spike-1, with one difference: it does not ask "which
partitioning is legal?" but "what would each command cost under any placement?", which has an answer even when no
clean partitioning exists.

---

## 12. Open questions and cheap experiments

### 12.1 Open questions

| # | Question | Options | Leaning |
|---|---|---|---|
| O1 | Exact or conservative checks at an owner | Compare frontiers only; or keep bodies for a window and evaluate predicates | Keep bodies: the owner is the commit point and has them anyway |
| O2 | Where the placement map lives and what happens when it is down | A Postgres table; one object; the cluster's SQL | Routes are cached and hints travel, so an outage stops moves and cold lookups, not traffic. Needs stating as a law |
| O3 | Is co-location always enough, or are pins needed in the first cut | Co-locate only, refuse the rest; or build pins | Co-locate only until exp-2 shows a pattern that ping-pongs |
| O4 | Rule 1′ and horizons | Keep rule 1 as written (full closure everywhere); or restate it and cut copies at declared horizons | **Decided 2026-12-11: restated as rule 1′** (`../decisions/2026-12-contract-rules.md` §1′) |
| O12 | Inclusive or exclusive horizons | The horizon event's body always travels; or per tag | Per tag: exclusive for tags holding personal data |
| O13 | Free reads in `handlerEffect`, `resolve` and codecs | Leave them and rely on the guard; or require declared paths | Guard first; declared paths only for walks that cross a horizon |
| O14 | Read-time `migrate` on a truncated unit | Ship the migrated backlink as a derived field; or forbid a `migrate` from crossing a horizon | Ship it; lint the registry for migrations that cross |
| O15 | Where the horizon declaration lives | On the tag in the registry; or in a replication profile beside it | The owner says the registry; it must compose by union across registries |
| O5 | Watch shapes: derived, learned, or both | | Both: derived at build to pre-activate, learned as the backstop |
| O6 | Granularity of ownership rows | Family; `(family, tag)`; `(family, tag, bucket)` | Family by default, finer only as an override |
| O7 | Folds that are not mergeable over `(T, ⊤)` | Refuse at declaration past a size; or one big replica | Report, do not refuse |
| O8 | Erasure across copies | Source table as system of record; tombstone feed | **Designed:** personal fields as salted commitments, keys destroyed per subject, `SubjectErased` as a negating event every copy purges on (`personal-data.md`) |
| O9 | Device leases | Later, or never | Later; first measure how often offline contexts are stale (stage 7) |
| O10 | Time-bucketed keys for free tags, `(T, anchor, window)` | A window is not ancestor-closed, which rules it out for pull scopes (`history/2026-09-14-…` §3.6) but not for feeds of leaves | Useful for ping feeds; decide with storage classes |
| O11 | How much of this is visible to the application | Nothing but tokens and hints | A placement report in the developer tools; no placement API in commands or queries |

### 12.2 Experiments

| # | Experiment | Measures | Cost |
|---|---|---|---|
| exp-1 | Record `shape(f)` for every pinned leaf at `captureContext` in RouteLab production for a week (span attributes exist: `context.filter_keys`, PG:3289) | The watch-shape set; free tags; share of `(T, ⊤)` shapes | Hours |
| exp-2 | From the same log, the co-access graph of families; components and lightest cuts | Whether regions exist, how big, what crosses them | A day |
| exp-3 | Per event, `|K(e) ∩ subscribed shapes|` under the current projector catalog (SQL over `flat_ids`) | Replication factor distribution | Hours |
| exp-4 | Key locks plus safe-frontier fence on a branch of the Postgres store; the existing benchmark | Throughput; gap-tracker behaviour with concurrent writers (the map's spike-4) | Days |
| exp-5 | Maintain `(count, xor)` per key in a trigger and in application code on dev data | Write overhead; digest size | A day |
| exp-6 | The handover in `PlacementSim`, exhaustive for two units, one family, three commands, crashes at every step | law:placement-2, law:placement-3, law:placement-11; contexts invalidated per handover | Days |
| exp-7 | Rows written per event in a Durable Object with frontier rows and one feed (extends the map's spike-3) | `w` in the cost model | A day; needs agreement to install tooling |
| exp-8 | Conflated replication of pings to one replica | The replication factor after conflation | A day |
| exp-9 | With candidate horizon sets, compute `Carry(e)` sizes and the count of stubs over RouteLab's events (SQL over `flat_ids` joined to tags) | What truncation saves; which tags are natural edges | Hours |
| exp-10 | The recording reader and ghost under RouteLab's command tests and one week of production spans | A footprint record per command; saturation; walks that cross each candidate horizon | A day |

exp-1 to exp-3 and exp-9 need no code in the library and decide whether stages 5 and 6 are worth building for RouteLab at all.

---

## 13. Todos

The bodies below are the detail; ids, milestones, dependencies and sizes are governed by
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which wins where they differ (its
"For every todo" block applies). Prefix P. Sizes: S under a day, M one to three days, L three to five days, XL more
than a week.

### P01. Record the placement decision

- **Goal:** the owner's choice on dynamic placement written down, with the terms of section 2.1, so later todos cite it.
- **Files:** new `docs/decisions/2026-12-dynamic-placement.md`. (Marking C01, C06, C07, C17, C20 superseded was done
  in the consolidated plan, review round 1.)
- **In scope:** keys (with role paths), shapes, units, roles, epochs; "no scope or home rule in the registry";
  horizon tags as the one accepted declaration and why they are not partitions; answers to O1, O3, O5, O12, O15
  (O4 is decided as rule 1′; the vocabulary is decided in `2026-12-domains-and-vocabulary.md`).
- **Out of scope:** any code.
- **Depends on:** the owner. **Blocks:** P02 onward.
- **Done when:** the file states each term in one paragraph with an example and says who decided and when.
- **Size:** S. **Risk:** low.

### P02. `ConflictKey`: keys for leaves and events, and law:placement-1

- **Goal:** one pure module that derives keys, with the soundness law as a property test.
- **Files:** new `src/ConflictKey.ts`, `src/test/ConflictKey.test.ts`; reads `src/LineageEventFilter.ts`,
  `src/FilterMatch.ts`, `src/EventRegistry.ts`.
- **In scope:** `keyOfLeaf`, `keysOfEvent`, `shapeOf`, `covers`, with role paths in keys; canonical string
  encoding; equality refinement from a predicate (section 3.5) behind an option, reading the decoded payload at the
  latest revision (finding B-07); law:placement-1 over generated events and leaves against `filterMatcher`.
- **Out of scope:** any store change; combinators beyond what T22 defines.
- **Depends on:** T22 (leaf and combinator shapes), T25 for the refinement. **Parallel with:** P03.
- **Done when:** law:placement-1 runs at 1,000 cases; removing an ancestor from `keysOfEvent` fails it.
- **Size:** M. **Risk:** low.

### P03. `Footprint`: watch shapes from the command registry

- **Goal:** the watch-shape set and the free-tag list, derived without declarations; with P19's reach, one
  footprint record per command. **The one owner of `Footprint`** (review round 1, A-20): V06 consumes it, storage
  classes read the free-tag list from it. Milestone 0.1, because V06's static lint needs it.
- **Files:** new `src/Footprint.ts`; reads `src/CommandRegistry.ts`, `src/CommandBuilder.ts`, `src/Requirement.ts`;
  replaces V06's planned `laws/Footprint.ts`.
- **In scope:** probing filter functions with generated inputs; a recorder layer that logs shapes at
  `captureContext`; `Footprint.shapes(registry)`, `Footprint.freeTags(registry)`; a printed report; law:placement-12 as a
  static check.
- **Out of scope:** `resolvedFilters` that need a populated store (use the recorder for those).
- **Depends on:** T35 (typed command registry), V01 (generated inputs). **Parallel with:** P02.
- **Done when:** the library fixture's shapes are listed and stable across runs; a command pinning a tag removes it
  from the free list.
- **Size:** M. **Risk:** medium (filters are opaque functions; probing can miss a branch, hence the recorder).

### P04. Signals

- **Goal:** the measurements of section 8.1, recorded with no behaviour change.
- **Files:** new `src/Signals.ts`; `src/CommandBuilder.ts` (context capture and append sites),
  `src/GraphEventStoreClientPostgres.ts` (`checkConflicts`, `append`).
- **In scope:** per-shape and per-key counters as Effect metrics; a sampled co-access log; experiments exp-1 to exp-3
  written up for RouteLab.
- **Out of scope:** acting on any signal.
- **Depends on:** P02. **Done when:** the report of section 8.1 prints from a test run and from a production sample.
- **Size:** M. **Risk:** low.

### P05. Postgres: key locks under a safe-frontier fence

- **Goal:** appends to unrelated keys run concurrently in one database.
- **Files:** `src/GraphEventStoreClientPostgres.ts` (lock at 1736, 2373, 2650; `checkConflicts` at 1230;
  `captureContext` at 3275), `src/PostgresLiveDelivery.ts` (expose the safe frontier to contexts).
- **In scope:** sorted per-key advisory locks for `R ∪ Wwatched`; a shared barrier lock and exclusive shape
  activation (section 3.6), with the activation position recorded and the B-06 interleaving (a lagging replica, a
  matching event committed before activation) as a test; the context fence moved to the safe frontier (section
  3.7); a flag, default off.
- **Out of scope:** frontier rows (P06); other stores.
- **Depends on:** P02, P03, T18 (one append plan), T05–T08.
- **Done when:** a test with a slow writer on key A and a command on key B shows no waiting; the stale-context test
  of section 3.7 fails without the fence change and passes with it; the conformance suite is unchanged.
- **Size:** L. **Risk:** high (commit order and the gap tracker; run exp-4 first).

### P06. Frontier rows and key-vector positions

- **Goal:** a context's position is a set of per-key frontiers that can leave the store.
- **Files:** all four stores; `src/FineGrainedContext.ts`, `src/Cursor.ts`; new `src/Frontier.ts`.
- **In scope:** a `frontier` table or map per store; the key frontier of `queries.md` §4 (`(unit, epoch, position)`
  per key), a refinement of the position T27 implements, not a second design; the check compares frontiers before
  running predicates; frontiers of newly activated keys start at the activation position (3.6).
- **Out of scope:** more than one unit.
- **Depends on:** Q01 (the position family), T27, P05.
- **Done when:** the conformance suite passes on four stores; a context round-trips through serialisation.
- **Size:** L. **Risk:** medium.

### P07. Key digests

- **Goal:** two stores can tell whether they hold the same events for a key.
- **Files:** new `src/KeyDigest.ts`; the four stores' insert paths.
- **In scope:** `(count, xor of ids)` per subscribed key, updated on insert and on delete; `digest(key)`;
  law:placement-5's digest half. The documentation says a count-and-XOR digest detects faults, not attacks (an
  adversary who can create events under a key can forge a match by solving a linear system; finding B-19). Where a
  digest backs a completeness claim that authorization relies on (revoker feeds), the digest is a non-linear
  multiset hash (LtHash over a large modulus), or the claim is checked by listing ids.
- **Out of scope:** range reconciliation (P08 lists ids on mismatch).
- **Depends on:** P02. **Done when:** two stores fed the same events in different orders report equal digests;
  dropping one event is detected.
- **Size:** M. **Risk:** low (exp-5 measures the write overhead).

### P08. Feed protocol, version 1

- **Goal:** a server store can subscribe to keys of another store and know when it is complete.
- **Files:** new `src/Feed.ts`; `src/SyncServer.ts` (`fetchByFilter`), `src/SyncRpc.ts`, `src/Replicator.ts`,
  `src/StreamState.ts`; PG `replicateFromRemote`.
- **In scope:** `Feed.open(keys, from, mode)`; frames `Data`, `Have`, `Seal`, `Digest`, `Watermark`; resume by
  opaque position; fallback to digest then id listing; parking of children; a Postgres store as sink.
- **Out of scope:** devices (P17); multiplexing on one socket.
- **Depends on:** T12, T14, T16, T19, P06, P07.
- **Done when:** a memory store subscribed to another converges under generated histories with interruptions at
  every frame (law:placement-5, law:placement-7, law:placement-10).
- **Size:** L. **Risk:** medium.

### P09. Commit tokens and read-your-writes by id

- **Goal:** a read after a write is correct at any replica.
- **Files:** `src/CommandBuilder.ts` (result), `src/projector/ReadFreshness.ts`; new `src/CommitToken.ts`.
- **In scope:** the token of section 4.5, waiting by position with watermarks past filtered events (finding B-08);
  `Replica.await(token, keys)`; the single-store token of Q03 is its special case.
- **Out of scope:** the client's cache planner.
- **Depends on:** T32, Q03, P06. **Done when:** law:placement-8 holds in a two-store test where the reader is not the
  writer, including a replica whose feed filters the written event out (the read returns, it does not time out).
- **Size:** M. **Risk:** low.

### P10. Replica host

- **Goal:** a store plus folds, subscribed to a key set, with sharing and eviction.
- **Files:** new `src/Replica.ts`; `src/projector/Feed.ts`, `Checkpoint.ts`, `Consumer.ts`; `src/EventDeletion.ts`.
- **In scope:** reference-counted feeds; key subsumption; per-source cursors for a fold; materialisation policies;
  eviction with the keeper check.
- **Out of scope:** automatic placement (P15).
- **Depends on:** P08, T36; the query registry for query-shaped folds (declared projectors work first).
- **Done when:** two queries sharing a key open one feed; evicting one keeps the other correct (law:placement-4, law:placement-9).
- **Size:** L. **Risk:** medium.

### P11. Placement map, anchor index and router

- **Goal:** commands and queries reach the right unit, and learn when it changed.
- **Files:** new `src/PlacementMap.ts`, `src/Router.ts`; Postgres and memory bindings.
- **In scope:** rows and epochs; compare-and-set; hints on returned ids; `Moved`; default inheritance through the
  nearest anchored ancestor.
- **Out of scope:** moving anything (P12).
- **Depends on:** P06. **Done when:** a stale hint is corrected in one extra hop in a two-unit test.
- **Size:** L. **Risk:** medium.

### P12. Authority handover

- **Goal:** a family changes owner without losing or doubling a registration.
- **Files:** new `src/Authority.ts`; uses P08, P11.
- **In scope:** seal, feed tail, open with inherited frontiers, the abort path, `Moved`; context survival.
- **Out of scope:** pins (a follow-up if O3 says so); forced take-over.
- **Depends on:** P08, P11, P13 (written against the simulator).
- **Done when:** P13's exhaustive run passes law:placement-2, law:placement-3, law:placement-10, law:placement-11; a quiet family's handover aborts no context.
- **Size:** L. **Risk:** high.

### P13. `PlacementSim` and the placement laws

- **Goal:** the laws of section 8.3 as executable checks over explorable moves.
- **Files:** testing package: new `laws/Placement.ts`, `PlacementSim.ts`.
- **In scope:** units as memory stores, an in-memory map, actions (handover steps, crashes, replica add and evict,
  coarsen, refine, stale routes), the refinement oracle against one memory store.
- **Out of scope:** real transports and platforms.
- **Depends on:** V02, V05, V07; P02, P06.
- **Done when:** a handover with the seal step removed is caught by law:placement-2 with a shrunk counterexample.
- **Size:** L. **Risk:** medium.

### P14. Free appends outside the root

- **Goal:** unwatched tags are accepted by ingest units and reach keepers and replicas by feed.
- **Files:** new `src/Ingest.ts`; uses P03, P08.
- **In scope:** acceptance without an owner; parent presence by id set with parking; an outbox to keepers;
  conflated feeds to replicas.
- **Out of scope:** segment formats and tiers (storage classes).
- **Depends on:** P03, P08. **Done when:** law:placement-12 holds in the simulator with pings entering at two units.
- **Size:** M. **Risk:** medium.

### P15. The Placer

- **Goal:** signals become moves, within budgets.
- **Files:** new `src/Placer.ts`.
- **In scope:** the procedure of section 8.2 as a pure `plan`; `execute`; dry-run; hysteresis, budgets, freezes,
  constraints.
- **Out of scope:** learned policies.
- **Depends on:** P04, P10, P12.
- **Done when:** on a replayed RouteLab trace the dry run proposes a stable placement (no family moved twice).
- **Size:** L. **Risk:** medium (stability).

### P16. `UnitHost` and its bindings

- **Goal:** one port for a unit's substrate, bound to Postgres, memory, Durable Objects, Rivet and Effect Cluster.
- **Files:** new `src/UnitHost.ts`; host packages. Owns the port only; the bindings are L09 (Cloudflare SQL, which
  absorbed C18) and L10 (Alchemy's `ObjectHost`, which absorbed C17), plus Postgres-logical and memory here. The
  scope-object todos of wave 6 (C01, C06, C07, C17, C18, C20) are withdrawn or reworded in the plan.
- **In scope:** address, storage, single writer, timer, outbox; one binding per pull request.
- **Out of scope:** platform features outside the port.
- **Depends on:** P12, C02–C05, C12.
- **Done when:** the simulator's scenarios pass on each binding under its conformance run.
- **Size:** XL, split in the plan as P16a (the port, memory and Postgres-logical bindings) and the L09/L10 bindings.
  **Risk:** high.

### P17. Devices on the feed protocol

- **Goal:** one replication protocol; offline decisions checked on arrival.
- **Files:** `src/SyncClient.ts`, `src/PushScheduler.ts`, `src/GraphEventStoreClientKV.ts`.
- **In scope:** the device as a feed source and sink; contexts on the key-value store; frontiers carried with
  offline chains; a "decided on a stale view" record at the owner.
- **Out of scope:** device leases (O9).
- **Depends on:** P08, T13, T27, T31.
- **Done when:** a phone and a hub converge through the feed in the existing distributed sync tests; a stale
  offline command is flagged.
- **Size:** L. **Risk:** medium.

### P18. Rule 1′: stubs and known ids in every store

- **Goal:** a store may hold an ancestor as a stub or a known id, and says so when asked for its body (contract rule
  1′, decided 2026-12-11).
- **Files:** the four stores; `src/GraphEventStoreClient.ts`
  (`getById`, new `BeyondHorizon`); `src/GraphNode.ts` (`fetch`); the conformance suite.
- **In scope:** the three levels of section 6.2; `insertReplicatedEvent` accepting a closure only from an
  authenticated server source when a parent is a stub, never from a device; `MissingCausalParent` unchanged for a parent that is none of the three; lineage filters and
  conflict checks proven equal to the full store's (law:placement-6).
- **Out of scope:** choosing what to truncate (P20); the device-to-hub direction.
- **Depends on:** T03 (conformance suite), T18 (one append plan), T19.
- **Done when:** a store built only from truncated copies answers every generated lineage filter as the full store
  does, appends a child under a stub, and fails a body read of a stub with `BeyondHorizon`.
- **Size:** L. **Risk:** medium (four stores; the key-value store keeps closure in metadata already).

### P19. Reach: the recording reader and ghost, and the guard

- **Goal:** know, without reading code, every read each command and fold makes into the closure.
- **Files:** new `src/Reach.ts`; `src/GraphNode.ts:276-383` (`makeGhost` carries a path);
  `src/CommandBuilder.ts:648, 652, 664, 722` (the reader provided to a command); the testing package.
- **In scope:** `Reach.record` over V01 histories and V05's explorer, with saturation reported; a path attribute on
  the existing `graph_eventstore.ghost_fetch` span; `Reach.bound(reader, footprint, policy)` with `warn`, `fail`
  and `fetch`; the footprint record of section 7.4, printed per command; experiment exp-10 on RouteLab.
- **Out of scope:** declared paths (P21); any truncation.
- **Depends on:** V01 for generated histories (the production recorder and the `warn` guard need nothing).
- **Done when:** the library fixture's commands print stable footprint records; a handler changed to walk one hop
  further is caught by the guard in `fail` mode.
- **Size:** M. **Risk:** low.

### P20. Horizon tags and the copy rule

- **Goal:** the registry can mark horizons, and every copy is cut at them.
- **Files:** `src/EventRegistry.ts`; new `src/Horizon.ts`; `src/Feed.ts` (P08) or `src/SyncServer.ts`
  (`fetchByFilter`) for the source side; `src/Replicator.ts` for the sink.
- **In scope:** `horizon` and `exclusive` per tag, outside event revisions; `Carry(e)`; closure sent as
  `(id, tag)` pairs with edge stubs; lints from P19's records ("anchors shapes but is not a horizon"; "a horizon
  most walks cross"); law:placement-15 over generated histories; migrated backlinks as a derived field (O14).
- **Out of scope:** authority and placement: a horizon touches neither.
- **Depends on:** P18, P19; P08 for server feeds (devices can use it through the existing pull first).
- **Done when:** with horizons declared on the fixture, a replica holds no body above them, every query answers as
  before, and removing a horizon backfills the bodies with no id, key or position changing.
- **Size:** L. **Risk:** medium.

### P21. Declared walks and the footprint lock

- **Goal:** the walks that cross a horizon are data on the command, and a widening is visible in review.
- **Files:** `src/CommandBuilder.ts`, `src/DomainPrecondition.ts` (a `.walks` step beside `.queryById`); new
  `Path` in `src/Reach.ts`; the testing package (lock file, in the style of V09).
- **In scope:** `Path.from(tag, id).via(key)` typed against the registry; the pipeline fetches declared walks and
  hands the nodes to requirements and the handler; the guard's allowance becomes "inside the horizon, or
  declared"; the lock fails on an undeclared observed path and reports a declared path never observed.
- **Out of scope:** removing free dot-walking inside a horizon; a type-level stop at horizons (after T04).
- **Depends on:** P19, P20, T35.
- **Done when:** a fixture command that reads an organisation's payload from below a project horizon fails the
  guard until the walk is declared, and its lock entry changes when it is.
- **Size:** M. **Risk:** medium (API surface on every command that crosses).

---

## 14. Prior art, and what each contributes

URLs are from memory unless marked ✓; none of the papers was re-read for this document.

| Work | What it does | What this design takes or avoids |
|---|---|---|
| Dynamic Consistency Boundary specification ✓ <https://dcb.events/specification/> | An append condition is "fail if events match this query after this position"; a query item is types plus tags | The same condition as this library's. An event's closure ids are its tags. DCB does not say how to partition; conflict keys are that step |
| FoundationDB (Zhou et al., SIGMOD 2021) <https://www.foundationdb.org/files/fdb-paper.pdf> | Commits carry read-conflict ranges; resolvers check them against recent writes held in memory; key ranges move between servers continuously | Authority state is small and recent; data distribution is separate from conflict resolution |
| Zeus (Katsarakis et al., EuroSys 2021) <https://dl.acm.org/doi/10.1145/3447786.3456234> | Moves object ownership to the node running a transaction, then commits locally | Co-locate then commit (3.4); ownership moves through a small arbiter with epochs |
| LEAP (Lin et al., SIGMOD 2016) <https://dl.acm.org/doi/10.1145/2882903.2882923> | Migrates data on demand so transactions are never distributed | The same idea; here the thing migrated is a frontier, not data |
| Schism <http://www.vldb.org/pvldb/vldb2010/papers/R04.pdf>, Clay <http://www.vldb.org/pvldb/vol10/p445-serafini.pdf> | Partition a workload's co-access graph to minimise distributed transactions; Clay does it incrementally | The Placer's split line (8.2) |
| Calvin (Thomson et al., SIGMOD 2012) <http://cs.yale.edu/homes/thomson/publications/calvin-sigmod12.pdf> | Orders transactions with declared read and write sets in a global log, then executes deterministically | Considered and not adopted (3.2): a global sequencer is more than per-key order requires |
| Tango (Balakrishnan et al., SOSP 2013) <https://www.microsoft.com/en-us/research/publication/tango-distributed-data-structures-over-a-shared-log/> | One log entry belongs to several streams; commit records are validated optimistically | An event registered under several keys is the same structure without the shared log |
| Spanner <https://research.google/pubs/pub39966/>; CockroachDB load-based splitting ✓ <https://www.cockroachlabs.com/docs/stable/load-based-splitting> | Ranges split by size and load and move between servers; a default threshold of 2,500 queries a second, a split point chosen for balance and few crossing requests | Unit sizing by load (4.6); the split heuristic |
| Slicer (Adya et al., OSDI 2016) <https://www.usenix.org/conference/osdi16/technical-sessions/presentation/adya>; Shard Manager (Lee et al., SOSP 2021) <https://dl.acm.org/doi/10.1145/3477132.3483546>; Akkio (OSDI 2018) <https://www.usenix.org/conference/osdi18/presentation/annamalai> | General assignment services: a central assigner, leases, weighted moves, constraints; Akkio migrates small units of data toward where they are used | The Placer's shape; placement constraints as inputs; hysteresis |
| Kafka incremental cooperative rebalancing (KIP-429) <https://cwiki.apache.org/confluence/display/KAFKA/KIP-429%3A+Kafka+Consumer+Incremental+Rebalance+Protocol> | Moves only the partitions that change owner, without stopping the group | Moves are per family and never stop the unit |
| Noria (Gjengset et al., OSDI 2018) <https://www.usenix.org/conference/osdi18/presentation/gjengset> | Partial materialisation: state is filled on demand per key and evicted when cold | `LAZY` and `WARM_ON_ACTIVITY` per query instance; eviction |
| Differential dataflow and Materialize <https://github.com/TimelyDataflow/differential-dataflow>; DBSP <https://arxiv.org/abs/2203.16684> | Incremental view maintenance with frontiers per input | A replica's per-source frontiers; mergeable folds |
| Zanzibar (Pang et al., ATC 2019) <https://research.google/pubs/pub48190/> | A zookie fixes the freshness a later read must have | The commit token; here exact because it names ids |
| Coordination Avoidance in Database Systems (Bailis et al., VLDB 2014) <https://www.vldb.org/pvldb/vol8/p185-bailis.pdf> | Invariant confluence: which invariants survive merge without coordination | Free and registered appends; rule R4 |
| Generic broadcast (Pedone and Schiper); EPaxos <https://www.cs.cmu.edu/~dga/papers/epaxos-sosp2013.pdf> | Order only commands that conflict | Order per key, nothing global |
| Pure operation-based CRDTs and causal stability (Baquero et al.) <https://arxiv.org/abs/1710.04469> | An operation is stable once every replica has seen it; stable history can be compacted | When a sealed range may leave an owner for a keeper |
| Byzantine eventual consistency (Kleppmann and Howard) <https://arxiv.org/abs/2012.00472>; Automerge sync <https://automerge.org/docs/how-it-works/sync/> | Reconcile hash DAGs by heads plus filters | The heads walk; and its limit on sibling sets (5.1) |
| Range-based set reconciliation (Meyer) <https://arxiv.org/abs/2212.13567>; Negentropy <https://github.com/hoytech/negentropy> | Reconcile unordered sets by fingerprints over ranges | The fallback after a digest mismatch |
| Jazz <https://jazz.tools>; Ditto <https://docs.ditto.live> | Sync by group or subscription query; mesh replication of CRDT documents | Query-shaped replication as a product; both replace the write model, which this does not |
| Kinesis resharding <https://docs.aws.amazon.com/streams/latest/dev/kinesis-using-sdk-java-resharding.html> | A split or merge closes parent shards; consumers finish the parent, then read the children | Seal records and cursor lineage |
| Precision locks (Jordan, Banerjee and Batman, SIGMOD 1981) <https://dl.acm.org/doi/10.1145/582318.582340>; serializable snapshot isolation in PostgreSQL <https://www.vldb.org/pvldb/vol5/p1850_danrkports_vldb2012.pdf> | Test each written tuple against stored read predicates; track read-write dependencies at a coarsened granularity | The store's check is a precision lock; keys are the coarsening |
| Online schema change in F1 <https://research.google/pubs/pub41376/> | Roll a schema change through states so no two servers are more than one apart | Shape activation (3.6) |
| How to do distributed locking (Kleppmann) <https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html> | A lease needs a fencing token checked by the resource | Epochs on every registration |

---

## 15. Sources

**This repository.** `docs/decisions/2026-12-contract-rules.md`; `docs/architecture/module-map/README.md` and
`06-sync.md`; `docs/architecture/cloudflare.md`; `docs/plans/2026-12-10-rebuild-todos.md`;
`deployment-design-space.md`;
`../evaluation/2026-12-10-alchemy-domain-comparison.md` (§3.1–3.2, §4) and that
branch's `docs/plans/2026-12-10-rebuild-todos.md` (wave 7, V01–V10); under `packages/graph-eventstore/docs/`:
`concepts/architecture-roadmap-2026-10.md`, `history/2026-08-03-p2p-replication-streams-design.md` (§2, §4, §11),
`history/2026-09-14-replication-streams-over-rpc-design.md` (§3), `history/2026-09-26-subscription-conflation-design.md`,
`history/2026-10-15-sharded-projectors-and-projector-api-findings.md` (§1, §3),
`history/2026-10-28-tiered-event-storage.md` (§2), `history/2026-11-07-runtime-query-planner.md` (§3–4); the
headings only of `history/2026-10-11-one-replication-api-implementation.md`,
`history/2026-10-28-read-side-without-postgres-and-plan-algebra.md` and `history/2026-10-11-read-model-portability.md`.

**Code read.** `src/GraphNode.ts:250-434` (`makeGhost` and the proxy), `src/EventHash.ts:1-30`,
`src/BacklinkMigration.ts:45-110` (`ClosureNode`), `src/Commutativity.ts:14-56`, PG:332-339 (`ParentMeta`),
PG:1745-1765 and PG:2700-2730 (what the write path reads of a parent), `src/LineageEventFilter.ts`, `src/FineGrainedContext.ts`, `src/Cursor.ts`,
`src/ReplicationStream.ts`, `src/DomainPrecondition.ts`, `src/EventDeletion.ts` (header),
`src/BacklinkMigration.ts` (header), `src/EventHash.ts:120-190`, `src/PostgresLiveDelivery.ts:1-80`,
`src/projector/Checkpoint.ts` (by search), `src/projector/Freshness.ts:1-30`, `src/projector/ReadFreshness.ts:105-125`,
`src/CommandBuilder.ts` (by search and lines 455-560), `PG` at the lines cited. `src/SyncServer.ts`,
`src/Replicator.ts`, `src/StreamState.ts` and `src/PushScheduler.ts` were read through the module map, with line
numbers checked by search. Effect Cluster: `effect/src/cluster/ShardingConfig.ts` and `Entity.ts` in the installed
`effect` 4.1.1 under `node_modules/.pnpm`.

**Vendor pages read on 2026-12-11 (✓).**

- DCB specification: <https://dcb.events/specification/>. The append condition (`failIfEventsMatch`, optional
  `after`); query items combined by OR, types within an item by OR, tags by AND; nothing on partitioning.
- Durable Objects data location: <https://developers.cloudflare.com/durable-objects/reference/data-location/>.
  Jurisdiction through a namespace; a location hint on the first `get()`, best effort; "Durable Objects do not
  currently change locations after they are created".
- CockroachDB load-based splitting: <https://www.cockroachlabs.com/docs/stable/load-based-splitting> (redirects to
  docs.cockroachlabs.com). `kv.range_split.load_qps_threshold` defaults to 2,500; split point by sampling, with
  balance and crossing heuristics. The page says nothing about merging or the default range size.
- Durable Object limits and prices, and Rivet's actor model, are taken from the map's section 14, read the same day.

**Not verified (‡), and what depends on each.** Durable Object input and output gates, alarms and object-to-object
calls (section 9). Rivet's guarantees beyond "an actor has its own SQLite and sleeps" (section 9). FoundationDB's
resolver design, Zeus, LEAP, Calvin, Schism, Clay, Slicer, Shard Manager, EPaxos, F1, Kinesis shard lineage and
range-based reconciliation (section 14 and the places that cite them): the design does not depend on their details,
only on the ideas named. Rows written per event on a Durable Object (`w` in section 4.6; exp-7 measures it). Whether
D1 or another Cloudflare product offers a conditional write suitable for the placement map (O2).

**Not done.** No experiment in section 12 was run. RouteLab's command definitions were not read, so every statement
about its watch shapes is a prediction that exp-1 tests. The two sibling documents (storage classes, composable
registries) did not exist when this was written; sections 6.2, 6.4, 10.3, O10 and O15 name the joins. The
`DocumentTerminal` footprint record in section 7.4 is an illustration, not a reading of RouteLab's code.
