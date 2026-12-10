> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-09-14-replication-streams-over-rpc-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# ReplicationStreams over the RPC substrate — Design

**Date:** 2026-09-14
**Status:** done — ReplicationStream.ts in graph-eventstore, used by observer
**Relationship to the sync corpus:** This is a **partial, substrate-constrained realization** of
[2026-08-03-p2p-replication-streams-design.md](./2026-08-03-p2p-replication-streams-design.md) §11.
It adopts §11's *declarative unidirectional stream* concept and lands it on the **existing RPC
transport** rather than the mailbox/mux connection protocol. It does not implement the six-message
wire protocol, the connection layer, or peer symmetry. See [§9](#9-what-this-is-not) for the honest
boundary.
**Supersedes in practice:** `SyncClient.ts`'s `TrackedChain` machinery (dead code, §7.3);
`replicatePrerequisites` in the observer; `UserContextLive`'s network bootstrap;
`ProjectContextLive` (already dead).

---

## 1. Motivation — the sequencing is invisible and incomplete

Replication in the observer today is **imperative multi-step sequencing**, hand-written per
feature, executed eagerly at points chosen for convenience rather than need.

Two representative sites:

**Store construction does network work.** `UserContextLive`
([user-context.ts:41-129](../../apps/observer/core/session/user-context.ts)) is a Layer inside
`sessionEventStoreRuntime`. Building it fetches `UserAccountCreated` from the server and
replicates it. Nothing in the app can touch the event store without this happening first. The
ordering is not merely implicit — it is *structural*, welded into service construction, and
therefore cannot be reasoned about, deferred, or skipped.

**Survey entry hand-orders a prologue.** `replicatePrerequisites`
([startSurvey.ts:37-91](../../apps/observer/core/survey-actions/startSurvey.ts)) walks backlinks,
issues three `fetchByFilter` calls, replicates ~300 ids, then each per-survey-type function
replicates a few more, and only then is the survey-start event appended. The correctness of the
resulting local graph depends entirely on a human having enumerated the right things in the right
order.

And it is demonstrably incomplete. **`replicateFromRemote` does not walk ancestors**
([GraphEventStoreClientSqlite.ts:1001-1091](../../packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts)):
it fetches exactly one event and inserts it, storing the sender's `flat_ids` verbatim with no
parent check ([:758-805](../../packages/graph-eventstore/src/GraphEventStoreClientSqlite.ts)). The
prologue replicates terminals but never the `NetworkModelCreated` they backlink. Lineage *queries*
still work (they run on `flat_ids`), so the gap is silent — until something traverses a backlink.

There is also **no declarative or live inbound path at all**. Every server→local pull in the app is
imperatively triggered; the manual refresh button exists because nothing watches. A terminal
created on the server while an FR sits inside a survey is invisible.

**Goal.** Replace hand-ordered imperative replication with **declarative, parameterized scopes**
whose necessity is enforced at the point of use, whose ancestor closure is guaranteed by
construction rather than by discipline, and which can run once or stay live.

---

## 2. The primitive — descriptor vs. interpreter

### 2.1 A descriptor is pure data

```ts
export const surveyReferenceData = ReplicationStream.define(
  'surveyReferenceData',
  (p: { networkModel: EventIdBrand<'NetworkModelCreated'> }) => [
    seed('TerminalDocumented',    { tracesTo: { NetworkModelCreated: [p.networkModel] } }),
    seed('AgencyDocumented',      { tracesTo: { NetworkModelCreated: [p.networkModel] } }),
    seed('VehicleTypeDocumented', { tracesTo: { NetworkModelCreated: [p.networkModel] } }),
  ],
)

const d = surveyReferenceData({ networkModel })   // a value; inert; no effects
```

A descriptor is `{ name, params, seeds: LineageEventFilter[], key }`. It knows nothing about
stores, transports, or effects. This is the "declarative thing executed against another store"
the concept is named for.

### 2.2 The key is derived, not structural

`Data.struct` / `Data.Class` give structural `Equal`, but **field-wise via `Equal.equals`**. A
plain `readonly string[]` field compares by reference, so two descriptors built from equal-but-
distinct id arrays are *not* equal. Descriptor params are full of id arrays
(`tracesTo: { NetworkModelCreated: [id] }`), which is precisely the `Atom.family` refetch-loop
footgun.

Rather than police `Data.array` at every call site:

```ts
key = sha256(canonicalStringify({ name, seeds }))
```

reusing the `canonicalStringify` + sha256 already in
[EventHash.ts](../../packages/graph-eventstore/src/EventHash.ts). One derivation, three uses:

1. the `Atom.family` key — a plain string, always structurally equal;
2. the persistence key ([§6](#6-stream-state));
3. it **is** `filterKey` as the p2p design §10 defines it.

The descriptor still extends `Data.Class` for ergonomics, but nothing indexes on that.

### 2.3 The interpreter

```ts
interface Replicator {
  readonly probe:   (d: Descriptor) => Effect<boolean,   StreamError>   // anything new?
  readonly resolve: (d: Descriptor) => Effect<Plan,      StreamError>   // what would transfer
  readonly run:     (d: Descriptor) => Effect<RunStats,  StreamError>   // converge once
}
```

`Replicator` depends on a **`RemoteSource` port** — `fetchByFilter` + `fetchEvent` — which absorbs
today's `Fetcher` tag. `Replicator`, the descriptor, and `RemoteSource` live in
`packages/graph-eventstore`; the observer's [transport.ts](../../apps/observer/core/session/transport.ts)
becomes the RPC implementation of the port. Nothing transport-specific enters the package, so the
§11 connection implementation later is a **second `RemoteSource`-shaped thing, not a rewrite**.

`resolve` separate from `run` gives a dry run: diagnostics can report "this stream would pull 34
events, 12 of them ancestors" without transferring anything.

---

## 3. Pull

### 3.1 `run` — five steps, all on today's RPCs

```
1. resolve   FetchByFilter(seed) per filter, following nextCursor to exhaustion
2. closure   union of every returned event's flatIds, plus the seed ids themselves
3. diff      minus local membership — ONE `WHERE id IN (…)` batch, not N queries
4. fetch     FetchEvent × missing ancestors, concurrency 5
5. insert    ancestors before descendants
```

**Step 1 fixes a live bug.** `FetchByFilter`'s limit is `Schema.clamp(1, 100)`
([SyncRpc.ts:66](../../packages/graph-eventstore/src/SyncRpc.ts)), so
[startSurvey.ts:202-206](../../apps/observer/core/survey-actions/startSurvey.ts) asking for 200
routes has silently been getting 100. Cursor-following makes the cap invisible instead of lossy.

**Step 2 is why closure is affordable.** `FetchByFilter` already returns each event's full
`flatIds` — the transitive ancestor set is *already on the wire*. Closure costs one extra batched
round trip on first run and near-nothing afterwards, since membership is a local hash lookup.

**Step 5 needs no topological sort.** `flatIds` is the transitive ancestor set, so if `p` is an
ancestor of `c` then `flatIds(p) ⊊ flatIds(c)`, hence `|flatIds(p)| < |flatIds(c)|`.
**Sorting ascending by `flatIds.length` is a valid topological order** — one comparator, no graph
walk. (This trusts the sender's `flatIds`, which we already do; see [§8.2](#82-locally-derived-flatids).)

### 3.2 What "converged" guarantees

> Every backlink of every locally-present event in the scope resolves locally.

This is the property today's hand-ordered prologue cannot claim, and it is the reason this is worth
building rather than tidying.

### 3.3 `probe` — compare remote to remote, never to local

The obvious probe — compare the remote `totalCount` against the local count for the same filter —
is **unsound**. The device authors local events matching the same filters, so the two counts drift
in both directions and equality means nothing.

The sound version compares remote to **remote**: the watermark records `totalCount` per filter at
last convergence; the probe asks whether it has grown.

```
tick
 └─ FetchByFilter({ filters, limit: 1 })          ← ~300 bytes
      remote.totalCount  vs  watermark.remoteCounts[filterKey]
        equal    → no-op, stay converged
        grew     → full resolve + closure pass
        no watermark (cold start) → treat as stale → full resolve
```

Append-only monotonicity makes `unchanged ⟹ nothing new` hold exactly. No local counting, no store
change. **This is what makes the watermark load-bearing rather than a mere TTL cache.**

### 3.4 `live` — `Effect.schedule`, forked into the atom scope

```ts
const tick = semaphore.withPermits(1)(
  probe(d).pipe(Effect.flatMap((stale) => (stale ? run(d) : Effect.void))),
)
yield* Effect.forkScoped(Effect.schedule(tick, Schedule.spaced(cadence)))
yield* Effect.forkScoped(triggers.pipe(Mailbox.drain, Effect.flatMap(() => tick)))
```

Triggers: app foreground, screen focus, and **after a successful outbound push** (the one place the
two directions touch — the hub's state for your scopes has just advanced, at minimum by your own
events). The semaphore is load-bearing: foreground + focus + timer routinely fire within a second.

**The atom's value is only `Result<StreamStatus>` — never the data.** Replicated events land in
SQLite and the existing `reactivityKeys: ['eventStore']` wakes every data atom on its own. The
stream atom stays `Result.success` with `waiting` set during probes, so screens do not flash back
to loading. *The store is the channel; the atom is only status.*

### 3.5 The consumer surface

```ts
const terminalsAtom = runtime.atom(Effect.fn(function* (get) {
  yield* get.result(replicated(surveyReferenceData({ networkModel }), { direction: 'pull', mode: 'live' }))
  return yield* store.queryStream([terminalFilter])
}))
```

The dependency is visible in the atom graph, `Result.builder` renders converging/failed/ready at
the screen, and live mode is free because it is already an atom with state.

### 3.6 Rejected: time-ranged pull scopes

A pull scope must be a **down-set** — closed under ancestors. That is the closure-soundness law the
[SyncGate grammar](./2026-08-07-syncgate-grammar.md) is built around. `occurredAt > T` is *not*
ancestor-closed: an event at T+1 routinely backlinks one at T−5h. A time-ranged pull would violate
closure-completeness by construction. **Pull scopes are lineage-only.** Time belongs to push
([§4.3](#43-time-is-a-push-selector-not-a-scope)).

---

## 4. Push

### 4.1 Closure applies in both directions, inverted

> Selecting pending events by scope can split a causal chain. A survey observation is in the survey
> scope; its `userLogin` ancestor is not. Push the child first and the server answers
> `MissingParentError`.

So push selection is: pending events matching the selector, **plus the transitive closure of their
still-unsynced ancestors, regardless of selector.** A local walk over backlinks where
`is_synced = 0`. Pull closes over ancestors *you* lack; push closes over ancestors *the hub* lacks.
Same principle, opposite sign.

This is the correctness condition, not an optimization.

### 4.2 One scope, two executions

The descriptor stays direction-free; direction is an execution parameter — literally §11's
"bidirectional = two unidirectional replications" (its CouchDB precedent).

```ts
const surveyScope = ReplicationStream.define('surveyScope', (p) => [ ...seeds ])

replicated(surveyScope(p), { direction: 'pull', mode: 'live' })
replicated(surveyScope(p), { direction: 'push', priority: 2 })
settled(surveyScope(p))     // pull converged ∧ push drained
```

`settled` earns its own name: *"is this survey fully reconciled with the hub?"* is the question an
FR actually has before walking away from a terminal, and today there is no way to ask it.

### 4.3 Time is a push selector, not a scope

Because the unsynced-ancestor closure repairs whatever the selector cuts, a push selector may be
**any** predicate over local pending events — lineage, time, tag. Time appears at **both ends** of
the axis, for different jobs:

- **`since` — the live/backlog demotion boundary.** High-volume continuous scopes (live location)
  need "the last 15 minutes"; older fixes are backlog, not live, and fall to the residual tier
  automatically.
- **`olderThan` — the deadline floor.** Under intentional sync (§4.4) the residual's job is not to
  prioritize recent work but to guarantee old work eventually leaves.

`occurredAt` is in the hash preimage, so it is a stable, trustworthy axis — unlike `persistedAt` /
`synced_at`. It is NTP-derived on device, so a broken clock can land events outside every window;
the residual catches them, which is one reason the residual must be structural rather than
configured (§4.5).

### 4.4 Push is intentional, not flush-ASAP

`SyncWorkerLive` today **is** the flush-ASAP assumption: 5s idle poll, batches of ten, always on,
no notion of what the events are about. The redesign replaces that premise with something closer to
ODK: the FR has agency over when bandwidth is spent, and a legible answer to "is my work safe?"

**Why the trade fits this product, and what it constrains.** ODK's model works because a *form* is
a chunky, user-visible unit. Our unit is an *event* — one survey is hundreds of them, mostly GPS
fixes. "47 pending events" is noise. The UI must group by **scope** — "Terminal X identification:
not yet uploaded" — which is exactly what the descriptor machinery provides. The intentional model
is only usable *because* push is scope-shaped; the two decisions hold each other up.

### 4.5 Three fixed tiers

| | Tier | Kind | Under user control |
|---|---|---|---|
| 2 | active survey scope; live location (`since` windowed) | standing | yes — per-tier setting |
| 1 | user-initiated "sync this survey" | one-shot, preempts | it *is* the user |
| 0 | `allPending`, `olderThan` deadline | standing | no — the floor |

The residual is **just another stream**: `ReplicationStream.define('allPending', () => [])`. Empty
seeds = no filter; the closure step is a no-op because everything is already selected. No
special-casing in the scheduler — it is a descriptor like any other, distinguished only by sitting
at the bottom with a deadline attached.

**Invariant: the residual is constructed into the scheduler, not configured into it.** Without it,
any event outside every declared scope never uploads. This is the single most data-loss-shaped
thing in the push design and must be structurally impossible to omit.

**Settings are per tier, not one toggle** — "stay online but conserve data" needs exactly this:

| Setting | Default |
|---|---|
| Sync active survey | on |
| Sync live location | on |
| Sync backlog in background | on |
| Deadline floor | not a setting |

**The deadline fires on any connection.** The promise is statable without caveats: *"work older
than N hours uploads whenever there is a connection, even with background sync off."*

### 4.6 Preemption, and why it is cheap

**Retry today is idempotent re-discovery** (§7.3): a rejected chain is still `is_synced = 0`, so
the next loop iteration finds it again. There is no in-flight state to cancel or unwind.

Consequence: preemption is trivial. The worker asks the scheduler for the next batch each
iteration, so a live event produced during a backlog drain waits **at most one submit**.

> **Batch size is a latency knob, not a throughput knob.** Small batches with frequent
> re-arbitration — the opposite of the usual instinct. Today's batch-of-ten is roughly right and it
> would be wrong to "optimize" it upward.

**Ordering within a tier stays oldest-first.** Relevance is handled at the tier level; within a
tier, oldest-first keeps causal chains coherent and drains the backlog monotonically. It also means
sequentially-recorded surveys complete **in order**, so the UI shows "Survey 1 ✓, Survey 2 ✓,
Survey 3 syncing…" rather than one 12k-event progress bar where nothing completes for twenty
minutes — without partitioning the residual.

### 4.7 Parking, and why it propagates causally

There is no backoff today. An event the server permanently rejects — broken lineage yielding
`MissingParentError`, an authz rejection — is retried every idle interval forever and logged at
warn level, invisible to the FR. Under the deadline promise that becomes a hole: a poison event
never satisfies "work older than N hours uploads," and if it is in every batch it head-of-line
blocks the backlog behind it.

Local columns only — never hashed, same rule as `is_synced`:

```
events:
  is_synced        0 | 1
  sync_attempts    int        ← new
  sync_last_error  text|null  ← new
  sync_parked_at   ts|null    ← new

discovery:  WHERE is_synced = 0
              AND sync_parked_at IS NULL
              AND <selector>
              AND no parked event in the unsynced-ancestor closure
```

**Parking propagates but does not spread.** If `P` is parked and `C` is an unsynced descendant,
submitting `C` gets `MissingParentError` forever — so discovery must skip `C`. But `C` is **not
parked**: it is not at fault and unblocks the moment `P` resolves. The check is free — the closure
is already computed for that batch, so it is one membership test.

Scope status becomes accurate rather than optimistic:

```
settled  — nothing pending
syncing  — pending, none parked
blocked  — one or more parked   ← visible to the FR, with the reason
```

And the deadline promise reads honestly: *"work older than N hours uploads, unless the server
rejects it, in which case you'll see why."*

### 4.8 The sync screen's data model — and a grammar trap

To render "Survey 1 ✓ / Survey 2 syncing / Other: 14," you need an "Other" bucket = pending events
matching *no* enumerated scope. That is set exclusion, and the
[SyncGate grammar](./2026-08-07-syncgate-grammar.md) makes "everything except X" **inexpressible by
construction** — Heyting, not Boolean.

This is fine, but only because of *where* the subtraction happens:

1. enumerate surveys from local survey-start events;
2. build a descriptor per survey; ask `settled` for each;
3. `other = allPendingIds − ⋃ scopePendingIds` — **local set subtraction on results, never a
   filter.**

Written down explicitly so nobody later adds a `NOT` to the filter language to make this screen
work.

Data model: a list of `{ scope, pendingCount, status: settled | syncing | blocked }` plus an
`Other` row. Visual design is deliberately not settled here.

---

## 5. Observer wiring

### 5.1 What collapses

`ScheduledSurveyAssignedToFR` backlinks the FR designation and the survey scheduling, and through
those the terminal, the route, the project, the network model, and the user account. Those are all
**ancestors**. With closure on:

> `replicatePrerequisites` plus all five per-survey-type `replicateFromRemote` calls collapse into
> **one seed filter**.

What survives as its own stream is only what is a *sibling* rather than an ancestor — terminals the
FR was not assigned to, routes touching their terminal. That was the real content of the prologue,
buried under ordering bookkeeping.

| Stream | Seeds | Mode | Replaces |
|---|---|---|---|
| `selfIdentity({ authSystemId })` | `UserAccountCreated` by payload predicate | once | [user-context.ts:60-87](../../apps/observer/core/session/user-context.ts) |
| `myWork({ userAccount })` | `ScheduledSurveyAssignedToFR`, `FieldResearcherDesignatedOnProject` tracing to user | live | [project/atoms.ts:57-93](../../apps/observer/core/project/atoms.ts), [self-assign.ts:127-156](../../apps/observer/features/find-assignments/self-assign.ts), [startSurvey.ts:37-91](../../apps/observer/core/survey-actions/startSurvey.ts) |
| `networkReference({ networkModel })` | Terminal / Agency / VehicleType `Documented` | live | [startSurvey.ts:52-71](../../apps/observer/core/survey-actions/startSurvey.ts) |
| `terminalRoutes({ terminal })` | `RouteDocumented` tracesTo terminal | live | [startSurvey.ts:202-213](../../apps/observer/core/survey-actions/startSurvey.ts) |
| `liveLocation({ userLogin })` | `UserLocationCaptured` tracesTo login | push, `since: 15m` | — (new; see §5.2) |
| `allPending` | `[]` | push, `olderThan` | the residual floor |

### 5.2 Location is not in the survey's lineage scope

`UserLocationCaptured` backlinks `userLogin`, not the survey
([events.ts:2744](../../packages/events/src/events.ts)). A survey-scoped push stream therefore
**does not carry the GPS trace**. Live tracking needs its own descriptor, windowed by `since` so a
long session's accumulated fixes demote to the residual rather than bloating the live tier.

### 5.3 `UserAccountCreated` needs no stream of its own

It is an ancestor of the FR designation, which is an ancestor of the assignment. Closure pulls it
everywhere. The **one** place it must be seeded by payload predicate is `selfIdentity`, because
`tracesTo` takes event *ids* — "assignments for the user whose `authSystemId` is X" is not
expressible as a single filter. Everything downstream is parameterized by the resolved id and
composes through the atom graph.

*Rejected: staged descriptors* (stage N's filters as a function of stage N−1's results). One case
does not justify the machinery; atom-graph composition expresses the same sequential dependency
honestly. Revisit if a third staged case appears.

### 5.4 `UserContextLive` goes local-only

Reads `UserAccountCreated` from SQLite by `authSystemId`; fails `AccountNotLocal` if absent; **no
network, no append**. Every existing `yield* UserContext` consumer is untouched — this keeps the
blast radius small while removing the network from service construction.

[`ProjectContextLive`](../../apps/observer/core/session/project-context.ts) is already dead code
(never provided to any layer) and goes with it, along with the stale comment at
[core/project/atoms.ts:43](../../apps/observer/core/project/atoms.ts) that still points at it.

### 5.5 Failure surfaces: one deliberate owner, one new category

Today's funnel — `sessionEventStoreRuntime` fails `SyncServerUnreachable` → `syncServerUnreachableAtom`
→ `app/_layout.tsx` → `setup-connection`, retry = `useAtomRefresh(sessionEventStoreRuntime)` — is
tidy *entirely* as a side effect of cramming all network work into layer construction. Remove that
and the funnel is gone by default.

But those failures are **not equally severe**, and the funnel was conflating them:

- `selfIdentity` failing **with nothing local** — genuinely blocking. No account event ⟹ no
  backlinks ⟹ the FR cannot author anything.
- `networkReference` / `terminalRoutes` failing — **degraded, not blocked**. The FR has
  last-converged data and can work. Today there is no way to express this.

So the owner is **put back deliberately, for exactly one stream**: a root gate on `selfIdentity` in
`app/_layout.tsx` owns `setup-connection`; every other stream surfaces inline on the screen that
needed it, with local data still usable.

```ts
const gate = useAtomValue(replicated(selfIdentity({ authSystemId }), { direction: 'pull', mode: 'once' }))
Result.builder(gate)
  .onErrorTag('SyncServerUnreachable', () => <SetupConnection />)
  .onWaiting(() => <Splash />)
  .onSuccess(() => <Stack />)
```

Same single owner — but now one visible line at the root rather than an emergent property of
service construction, and the degraded case becomes expressible for the first time.

### 5.6 The runtime must split before the root gate can exist

Found during implementation, 2026-09-14. **Phase 5 is blocked on this and it was not in the
original design.**

`Replicator`, `StreamStateStore` and `UserContext` are all provided by the same
`sessionEventStoreRuntime`. Making `UserContextLive` local-only means it fails `AccountNotLocal`
on a cold device — which fails the *entire runtime's* `Result`, including the `Replicator`. The
root gate would then be unable to converge `selfIdentity`, because the service it needs to do so
died with the thing it was meant to repair. The gate is unreachable exactly when it is required.

#### Two corrections, in order

**First correction (wrong):** I claimed the runtime split fails because two `EventStore`s over the
same MMKV data would each hold an index that the other's writes leave stale.

**Second correction (the first one was wrong):** they would not. `ensureIndex` attaches a
`kv.listen` *before* scanning and upserts on every `ges:m:` write
([GraphEventStoreClientKV.ts:298-317](../../packages/graph-eventstore/src/GraphEventStoreClientKV.ts)),
and MMKV's `addOnValueChangedListener` fires for writes from **any JS runtime sharing the file**.
That is not incidental — it is the mechanism by which the app already sees the Expo headless
location task's appends. The store is *designed* for multiple instances over shared storage;
append idempotence across runtimes is explicitly handled too
([:1012-1019](../../packages/graph-eventstore/src/GraphEventStoreClientKV.ts)).

**So the split is viable.** Its real cost is duplication, not correctness: two in-memory indexes
of compact metadata, two warm scans at startup, two change listeners. Bounded by metadata rather
than payloads, but not free on a field device.

The observation underneath both is what the shipped fix uses:

> **Replication is not a function of identity.** `Replicator` does not depend on `UserContext`;
> they are *siblings* in one layer graph. A store can replicate its own identity events before it
> has an identity — that is what bootstrapping *is*.

So `UserContextLive` simply **requires `Replicator`**, with no cycle and no second store. Its cold
start converges the `selfIdentity` scope and re-reads locally, replacing the inline
fetch-and-replicate.

**What that buys:** the scope is declared against the typed registry instead of assembled inline,
and convergence is watermark-aware — a device that resolved its identity before now survives going
offline here rather than failing.

**What it does not buy, and this is the honest limit:** *deferral*. The network call still happens
during layer construction on a cold device, which was half of §1's objection.

#### 5.6.1 Two viable routes to deferral (5d)

Both are open; neither is taken yet. The blocker is that `UserContext` resolves identity *at
construction* and can therefore fail, taking the whole runtime — `Replicator` included — with it.

**A — split the runtime.** Base runtime (EventStore · RemoteSource · StreamStateStore ·
Replicator) and a session runtime adding `UserContext` on top. The root gate reads the base
runtime, so replication is reachable while identity is unresolved. Viable (see the correction
above). Costs a second index, warm scan and listener per store.

**B — `UserContext` holds effects rather than values** *(considered, rejected)*. The service becomes a
capability instead of a resolved result:

```ts
interface UserContextShape {
  readonly userAccountId: Effect<EventIdBrand<'UserAccountCreated'>, AccountNotLocal>
  readonly userLoginId:   Effect<EventIdBrand<'UserLoggedInOnDevice'>, AccountNotLocal>
}
```

Layer construction then cannot fail, one store is kept, and identity resolves at the point of use
— which is what §1 asked for. The cost is 13 `yield* UserContext` call sites across 11 files
(one of them, `project-context.ts`, already dead), each a mechanical unwrap. That is smaller than
"a wider refactor" suggested, and it states something true that the current shape does not:
identity is *resolvable*, not *resolved*, when the store is built.

#### The session anchor — RESOLVED

`SessionSchema` now carries `createdAt` (optional, so sessions cached before the field existed
still decode rather than signing the FR out on upgrade), captured at sign-in and normalized to an
ISO string because better-auth returns a `Date` over some transports and a string over others.
`UserContextLive` pins `UserLoggedInOnDevice.occurredAt` to it; absent, it falls back to wall-clock
time rather than inventing an anchor.

Proven rather than assumed — two tests in `ReplicationStream.test.ts`: the same pinned instant
yields the same content address (so repeated appends are a no-op), and an unpinned one does not
(the bug being fixed).

---

## 6. Stream state

Two records per stream key. **Not a history table.**

**(a) Watermark** — `{ key, lastConvergedAt, lastProbeAt, remoteCounts: Record<filterKey, number> }`.
Load-bearing for probe soundness (§3.3), and it buys a freshness TTL (converged < 60s ago → skip
the probe, so cold start does not fire five probes before anything renders) and an honest offline
"reference data as of 14:32". This is [p2p §7](./2026-08-03-p2p-replication-streams-design.md)
Level 1 `sync_peer_frontier`, scaled down. Correctness never depends on it — empty or stale, fall
back to a full resolve.

**(b) Capped run ring** — last ~20 runs that actually transferred:
`{ at, seedsFetched, ancestorsFetched, durationMs, outcome }`. Pure observability, and it matters
because there are no remote logs on a phone in the field.

**Probe history is not persisted.** "Nothing new" is the overwhelmingly common result; `lastProbeAt`
covers it, and any probe that found something is already an entry in (b).

### 5.7 Denied is not offline

Found 2026-09-21, from the question "doesn't replication also send a JWT?" — it does, and that
exposed a hole in §6.1's degraded rule.

Replication depends on the **auth identity** (the JWT on every RPC), not on the **event identity**
(the `UserAccountCreated` event id). Two different things, and the ordering between them is what
makes bootstrap possible at all:

```
auth (JWT)  →  replication  →  event identity  →  authoring
```

But the server's `AuthMiddleware` used to `Effect.die` on a missing or invalid token, and
`SyncAuthMiddleware` declared no `failure` type — so an auth rejection reached the client as an
opaque RPC error, which `RemoteSource` could only classify as unreachable. Consequence, with the
degraded rule in place: **an expired token was indistinguishable from being offline.** A scope with
a watermark reported `stale`, the FR kept working against a dead session, and the "Retry now"
button failed silently on every press.

Fixed: `SyncAuthDenied` is a typed middleware failure, the server fails rather than dies, and the
client classifies it as `ReplicationDenied` — deliberately NOT a flavour of
`ReplicationUnavailable`, because the two demand opposite responses. Unreachable is a state you
wait out; denied is a state you act on. `ReplicationDenied` therefore never takes the degraded
path.

The rejection reason is logged server-side and withheld from the response: a caller without a valid
token gains nothing from learning whether it was absent, malformed, or expired.

*Wire-contract change — client and server deploy together.*

### 6.1 The watermark is what makes a scope survive going offline

Added 2026-09-14 after implementation. §5.5 drew the degraded-vs-blocked distinction for
*failure surfaces*, and §6 said the watermark buys an honest offline "as of" line — but neither
stated the rule that connects them, and the first implementation therefore failed hard whenever
the remote was unreachable, even for a scope whose closure was entirely local.

**Convergence is a claim about the local store, not about the network.** A scope that converged
once has its full ancestor closure locally; that fact does not expire when the signal does. So:

```
probe / run fails unreachable
  ├─ lastConvergedAt exists → DEGRADED — succeed, report freshness: "stale"
  └─ no watermark           → BLOCKED  — fail; nothing local to fall back on
```

Only *unreachability* degrades. A content-address mismatch or an unsupported scope is a real
fault and must never be masked as "offline".

This is what lets an FR who converged in the morning start a survey at a terminal with no signal
— the previously-failing case that motivated the rule.

**A confirmed no-op is convergence.** A probe that finds the remote unchanged must advance
`lastConvergedAt`, not merely `lastProbeAt`. Convergence is agreement with the remote, not bytes
transferred; recording it only on transfer means a scope nobody ever changes never looks
converged, so its freshness TTL never refreshes and it re-probes forever while reporting an "as
of" time from its last transfer. Hence `recordConfirmed` alongside `recordRun` and `recordProbe`
— and `recordProbe` alone must never make a never-converged scope look servable, since "we
looked" is not "we agree".

**Status therefore carries freshness, not a boolean.** `converged: boolean` was always `true`
and told a consumer nothing. `freshness: 'confirmed' | 'stale'` is what a screen needs to decide
between rendering normally and showing an offline "as of" line.

**Implementation.** One `StreamStateStore` interface, two implementations. In-memory
(`Ref<HashMap<StreamKey, StreamState>>`) is **not throwaway** — it is what tests and training mode
use permanently. `KeyValueStore.layerSchema(StreamStateSchema, 'ReplicationStreamState')` over the
existing [`MmkvKeyValueStoreLive`](../../apps/observer/lib/storage.ts) is a drop-in later; the app
already wires that at [kvs-runtime.ts:13](../../apps/observer/core/session/kvs-runtime.ts).

> **Trap to design out now.** The watermark **must** be namespaced by the same identity as the event
> DB (`events-${userId}.db`). `sessionKvsRuntime` scopes by training mode but **not** by user, so a
> persisted "converged" claim can survive an account switch or `purgeEventStoreFn` and assert
> convergence over an empty database. Put `userId` in the MMKV id and have the purge clear it.

---

## 7. What dissolves

### 7.1 In the observer

- `replicatePrerequisites` and the five per-survey-type `replicateFromRemote` calls
  ([startSurvey.ts:37-213](../../apps/observer/core/survey-actions/startSurvey.ts))
- `UserContextLive`'s fetch + replicate ([user-context.ts:60-87](../../apps/observer/core/session/user-context.ts))
- `ProjectContextLive` — already dead
- the three-step fetch chain in [core/project/atoms.ts:57-93](../../apps/observer/core/project/atoms.ts)
- the fetch + replicate chain in [self-assign.ts:127-156](../../apps/observer/features/find-assignments/self-assign.ts)
- the manual refresh button becomes a trigger into the live stream

### 7.2 `UserLoggedInOnDevice` — pin `occurredAt`, do not rename

It has two consumers with different grains: **device inventory**
([UserDevices.ts:28-70](../../packages/pg-trickle-projector/src/projections/UserDevices.ts) — platform
from first login, specs from latest, seen-bounds) and **GPS session anchor**
(`UserLocationCaptured.userLogin`, plus the frequency/onboard/location-history projections).

Consumer 2 is why today's behavior is worse than noisy. It is appended on every **runtime
construction** ([user-context.ts:97-118](../../apps/observer/core/session/user-context.ts)) — auth
change, training toggle, purge, setup-connection retry — so a rebuild mid-shift mints a new login
event and subsequent fixes anchor to a different one: **a continuous tracking session fragments in
two.** That is wrong data, not extra rows.

The correct grain is one per authenticated session, which is what the name already says. The fix is
one line and requires no rename, no domain change, no projector change, and no moving the append
out of the layer (which is impossible anyway — that is the only place holding both the auth
identity and the store):

```ts
occurredAt: session.createdAt      // not DateTime.now
```

Payload is device metadata (stable within a session), backlink is `accountCreation` (stable). The
preimage becomes deterministic per session ⟹ every rebuild recomputes the **same content-addressed
id** ⟹ `INSERT OR IGNORE` drops it. Repeated appends become a genuine no-op and GPS fixes keep one
anchor across rebuilds.

This is the "engineered convergence" mode the corpus names as the one that actually fires —
deterministic preimage, duplication idempotent. An app upgrade mid-session changes `appVersion` and
mints a new id; that is correct, and rare.

### 7.3 `SyncClient`'s `TrackedChain` machinery — delete it

**`SyncClient.enqueue` is never called in observer.** The only consumer is `getAll()` at
[atoms.ts:329](../../apps/observer/core/session/atoms.ts), feeding the dev SyncTest screen — which
therefore renders a permanently empty list. `TrackedChain`, the exponential-jittered retry
schedule, `ackStream`, `SyncStats`, `pruneAcknowledged`, `retry(chainId)`: all unreachable.

The real path is [SyncWorkerLive:575-650](../../packages/graph-eventstore/src/SyncClient.ts):

```
loop:  getPendingChains(deviceId) → submitBatch(first 10) → markEventsSynced(acked)
       empty? sleep(idleInterval)   failures: log a warning, drop them
```

So **`is_synced` is the queue and re-discovery is the retry**. That is a better substrate than the
dead machinery: durable, survives app kill, no in-memory state to lose — and scope-prioritized push
is a pure change to *which* pending events get discovered next (§4.6).

Delete the machinery and the permanently-empty diagnostics panel. The p2p design already lists it
under "dissolves." Per-scope status (§4.8) is the honest replacement: it reads from `is_synced`, so
it is true.

---

## 8. Deferred

### 8.1 Priority-sync depth

Fixed three tiers (§4.5). Configurable ladders only when a real need appears.

### 8.2 Locally-derived `flatIds`

Once closure guarantees parents are present before insert, the receiver can derive `flatIds` locally
as `∪ parents' flatIds + parent ids` — the same derivation `append` runs — instead of trusting the
sender's copy. Closes the integrity hole p2p §4.1 names. Deferred because it changes
`insertReplicatedEvent` for the server too, and because it would break the `|flatIds|` sort trick's
current input (it would need computing before the sort rather than reading it off the wire).

### 8.3 Connection-aware deadlines

The deadline fires on any connection. Metered-vs-unmetered differentiation is a later refinement.

### 8.4 The §11 protocol

See below.

---

## 9. What this is *not*

This design does **not** implement the p2p replication protocol. Explicitly absent:

- the six-message wire protocol (`Hello`/`Heads`/`Want`/`Data`/`Have`/`Close`)
- the `ReplicationConnection` layer and stream multiplexing
- peer symmetry — the hub remains privileged in the protocol, not merely in authorization
- **hub→device pull.** §11's "everything is a pull; upload = the hub's standing policy to pull from
  you" works because the hub holds a duplex socket. Over `/rpc` there is no inbound path to a phone
  behind NAT, so **outbound must stay push**. That asymmetry is transport-imposed and is the main
  thing making this a stepping stone rather than the destination.
- store identity, witnesses, the scope grammar's full algebra, PII seams

What it *does* take from §11, and what makes it a step toward rather than around it:

- **declarative, parameterized, unidirectional scopes** as the unit of replication
- `filterKey` as the canonical scope hash, with the same derivation
- the watermark as a scaled-down Level-1 frontier
- **closure as the correctness condition**, in both directions
- `RemoteSource` as the seam a connection-based implementation slots into without touching a single
  descriptor

---

## 10. Testing

**The deterministic harness already exists.**
[`GraphEventStoreClientMemory.ts`](../../packages/graph-eventstore/src/GraphEventStoreClientMemory.ts)
gives two in-memory stores; wire one as the remote behind `RemoteSource` and `Replicator` runs with
no sockets and no server.

**Definition of done, as a property rather than a checklist:**

> Seed a remote store with a full assignment graph. Run `myWork`. Assert **every backlink of every
> locally-present event resolves locally.**

Pure-logic tests in `node:test` (the repo's current runner for logic):

- key derivation stability — same params ⟹ same key, across array orderings
- the closure diff
- **the `|flatIds|` ordering, as a property**: over randomly generated DAGs, sorted output must
  satisfy "every backlink target appears earlier"
- push selection: the unsynced-ancestor closure never emits a child before an unsynced parent
- parking propagation: a parked ancestor excludes its unsynced descendants from selection, and they
  are not themselves parked

---

## 11. Phases

Each independently shippable.

| | Change | Risk |
|---|---|---|
| 1 | Descriptor + derived key + `Replicator` + `RemoteSource` in graph-eventstore; memory-store tests | none — new code |
| 2 | In-memory `StreamStateStore`; `replicated()` atom family in observer | none — unused |
| 3 | `networkReference` + `terminalRoutes`; delete `replicatePrerequisites` | low — pure refactor; fixes the 200→100 clamp |
| 4 | `myWork`; project picker + self-assign + assignment prerequisites | medium — three call sites collapse into one |
| 4b | Project picker off the fetch-for-display pipeline onto local reads | medium — core flow, and lifecycle events are descendants so they need a second stage |
| 5a | ~~Split the runtime~~ — not needed for what shipped; still viable for 5d (§5.6.1 A) | — |
| 5b | `selfIdentity` scope; `UserContextLive` requires `Replicator` | done |
| 5c | Session `createdAt`; pin `occurredAt` | done |
| 5d | Defer identity out of layer construction — route C (§5.6.2) | done |
| 6 | Push: scope-filtered `getPendingChains`, unsynced-ancestor closure, per-scope pending counts | medium — store change |
| 7 | Push: tiers, scheduler, settings, deadline floor; delete `SyncClient` machinery | medium — replaces the drain premise |
| 8 | Push: parking columns + causal propagation + `blocked` status | low — additive |
| 9 | Sync screen against the `settled` data model | UX, not yet specified |
| 10 | KVS persistence for stream state; locally-derived `flatIds` | deferred |

**Phase 3 alone deletes [startSurvey.ts:37-91](../../apps/observer/core/survey-actions/startSurvey.ts)
and is worth landing on its own.**

Store-side, the only change below the app layer is
`getPendingChains(deviceId, filters?)` with the unsynced-ancestor closure (phase 6) and the three
local parking columns (phase 8).

---

## 12. Decisions log

| Decision | Chosen | Rejected |
|---|---|---|
| Enforcement surface | atom gate | `ensure` call; Layer/context requirement |
| Convergence | seeds + ancestor closure | seeds only; + locally-derived `flatIds` (deferred) |
| Live mechanism | count probe + triggers | full re-resolve per tick; triggers only |
| Probe comparison | remote vs. **remote** watermark | remote vs. local count (unsound) |
| Descriptor key | derived sha256 of canonical form | `Data` structural equality (array footgun) |
| `UserAccountCreated` | arrives via ancestry; seeded only in `selfIdentity` | its own bootstrap layer |
| Staged descriptors | no — atom-graph composition | stage N filters from stage N−1 results |
| Failure surface | root gate on `selfIdentity` only | per-screen only; root gate on `myWork` too |
| Login event | pin `occurredAt` to session issue time | rename; move out of the layer |
| Direction | both, built | pull-only with reserved field |
| Push premise | intentional (ODK-like) | flush-ASAP |
| Time in push | `since` on live tiers, `olderThan` on residual — **amended 2026-09-21**, see below | part of the descriptor; shared selector language |
| Ladder | fixed three tiers | configurable list |
| Deadline | fires on any connection | metered-aware; unmetered-only |
| Poison events | park after N, propagate causally, surface per scope | backoff-only; status quo |
| Stream state | watermark + capped run ring | full probe history; watermark only |
| Unreachable + prior convergence | degraded (stale), not failure | fail uniformly (blocks offline work) |
| Confirmed no-op probe | advances `lastConvergedAt` | advance only on transfer (never refreshes the TTL) |
| `SyncClient` | delete | keep as observability surface |
| "Other" bucket | local set subtraction on results | a `NOT` filter (grammar forbids) |

---

## 13. Route C — identity resolves at the point of use (2026-09-21)

5d, shipped. A and B were both rejected once their consequences were chased down.

**Why not A (split the runtime).** Its only real deliverable is a *root gate* — `UserContext`
would still resolve eagerly in the session runtime, so every session atom still suspends until
identity resolves. It does not reach "identity at the point of use". It also costs a duplicated
index, a duplicated warm scan and a second change listener per store, and its cross-store
consistency rests on `addOnValueChangedListener` delivery timing that was never measured. C gives
the root gate too, so A's advantage is empty.

**Why not B (`UserContext` holds effects).** Ceremony without insight: 13 unwraps and an
`AccountNotLocal` in everyone's error channel, to work around a service that resolved too eagerly.

**What C does.** It splits the two things `UserContext` conflated:

| | | can fail? |
|---|---|---|
| **auth identity** — `authSystemId`, session start, server URL | from the auth server | no — pure data, `Layer.succeed` |
| **event identity** — `UserAccountCreated` id, `UserLoggedInOnDevice` id | derived from the DAG | yes — may not be local yet |

`AuthIdentity` carries the first; `resolveIdentity` derives the second wherever it is needed.
Building the runtime therefore touches no network at all, which was §1's objection.

**Three constraints that turned up while building it:**

1. **Local-first is load-bearing, not an optimization.** `training-seed.ts` mints a training-local
   `UserAccountCreated` carrying the real `authSystemId` *specifically* so identity resolves with
   no network call, because training's remote deliberately dies. A "converge, then read" ordering
   would crash training on entry.

2. **C depends on the pinned `occurredAt` (§7.2).** Resolving lazily means several callers can
   race to be first and each append `UserLoggedInOnDevice`. Pinned, they converge on one event.
   Unpinned, C would have made GPS-session fragmentation *worse*. The pin landing first was luck.

3. **The headless task never consumed `UserContext`** — it reads a snapshot the app runtime writes
   via `writeSessionContext`. The cross-runtime seam was already serialized, so C never touched it.

**Consequences, both intended:**

- The training runtime's error channel is now `never`. The `SyncServerUnreachable` branch there is
  gone because nothing at construction can reach a network any more.
- The production runtime no longer fails `SyncServerUnreachable` either, so
  `syncServerUnreachableAtom` derives from `identityAtom` instead. The failure did not vanish; it
  moved to where the work happens, and `identityAtom` is the one place that still blocks on it.

`ProjectContextLive` was deleted with it — dead since it was written, never provided to any layer.

**Known follow-up:** on a cold device whose token expired between sign-in and first sync,
`selfIdentity` fails `ReplicationDenied`, which dies to the critical-error screen rather than
prompting re-authentication. The §5.7 fix made this visible rather than causing it; the root should
route `ReplicationDenied` to sign-out.

---

## 14. Amendment — a window belongs to the selector (2026-09-21)

Designing the sync screen ([2026-09-21](./2026-09-21-sync-screen-design.md)) forced a revision to
§4.3 and to the "time in push" row above.

**What forced it.** There is no survey-specific GPS event: every fix is `UserLocationCaptured`
backlinking the *login*, so a survey's lineage contains none of its own trail. A per-survey view
therefore cannot be a lineage scope alone — it needs the fixes recorded during the survey's span,
which is a fixed time range.

**What does NOT change.** Time stays out of the descriptor, for exactly the reason §3.6 gives: a
descriptor must be a down-set, closed under ancestors, so that the same descriptor is safe to
*pull*. `occurredAt > T` is not ancestor-closed, and that has not become less true.

**What changes.** A **selector** — a `{descriptor, window}` pair — becomes the unit that scheduler
tiers and the sync screen both work with. Tiers already were selectors in all but name
(`StandingScope` is a descriptor plus an optional window); this names the pairing and lets a
screen-side consumer build one too.

`PushWindow` gains a third variant:

```
all              no time restriction
since(age)       relative to now; re-evaluated every arbitration
olderThan(age)   relative to now; the deadline floor
between(from,to) absolute and fixed                              ← new
```

`since`/`olderThan` must stay relative — they are re-read on every pass. `between` is fixed at
construction. Different in kind, hence a variant rather than a reinterpretation.

**Consequence for `settled`.** §4.2's `settled(scope)` becomes `settled(unit)` over a group of
selectors. "Is this survey fully reconciled with the hub?" was always the question worth naming;
it turns out the answer spans more than one descriptor.
