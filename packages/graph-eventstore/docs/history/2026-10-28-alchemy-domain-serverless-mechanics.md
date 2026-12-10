> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-alchemy-domain-serverless-mechanics.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Alchemy's domain package on Cloudflare: the serverless mechanics, and what they teach us

**Status:** exploration, 2026-10-28, part five. Follows parts one to four. The 2026-10-27 review of
`@alchemy.run/domain` covered its domain model (aggregates, views, policies) and why that model doesn't fit ours. This
document sets the modelling aside and reads the *platform*: how the package backs a model with Cloudflare Durable
Objects, what each mechanism buys, and what each one means for the scope-shaped, Postgres-free design of parts two
to four.

**Sources read:** `packages/domain/src/Platform.ts` (the port), `Kernel.ts` and `Model.ts` (routing, `atLeast`,
`caughtUp`), `Watch.ts` (push), `packages/cloudflare/src/Domain/index.ts` (the Durable Object platform, 1,077
lines), `packages/alchemy/src/Callback.ts` (durable callbacks), the docs `cloudflare.mdx`, `model.mdx`,
`projection.mdx`, `view-security.mdx`, `local-first.mdx`, `api.mdx`, and the bank example
(`examples/cloudflare-domain`).

---

## 0. Summary

1. **The platform is one port with five factories, and the kernel is pure.** `Platform` gives one store per concept
   (aggregate, view, projection, stream, policy). The kernel hands each factory a "kit" of pure functions (`handle`,
   `apply`, `push`, `deliver`) and JSON codecs. A platform only moves and stores JSON. That is the cleanest statement
   of "ports first, profiles second" I've seen in Effect, and it's the shape our store interface should converge on.
2. **Every unit of state is one Durable Object, named by its key, and that one decision gives every guarantee.** One
   object per aggregate instance, per view key, per projection key, per policy key, per stream key. Single-writer
   per key, transactional storage per key, a WebSocket per live read, an alarm per scheduled job: all of it follows
   from "the key owns an object". Nothing is declared by hand; the Worker declares a class per concept at start.
3. **Commit and fan-out are one transaction plus a durable outbox.** A command's events, the new state, the receipt
   (keyed by command id, for idempotence) and the *deliveries to consumers* are written in one storage transaction.
   The deliveries sit in an outbox inside the object; a drain runs right after, and a durable callback ten seconds
   later is the backstop if the object dies. At-least-once, in order per source, with no queue service.
4. **Read-your-writes is a per-key checkpoint, and it's polled.** A view snapshot carries `checkpoints: {source →
   seq}`. `atLeast: { stream, version }` re-reads the snapshot every 25 ms until that checkpoint is reached, or fails
   with `ConsistencyTimeout` after 10 s. It's our `x-required-event-seq` made per source, which is the per-scope
   frontier of W2 — and it costs a storage read per poll on the object, not a wait on a global feed.
5. **Live reads hibernate.** A `watch` is a WebSocket accepted on the key's object with the hibernation API; the
   subscription (request id, mode, filter, context, cursor) is serialised onto the socket's attachment. The object
   sleeps between commits, wakes on a commit, judges each change with the read's `validate` (authorisation re-checked
   on every push), and sends an Effect RPC `Chunk`. A reconnecting client resumes from the cursor in the last frame.
   Streamed HTTP reads, by contrast, *poll* the object every 300 ms.
6. **Durable callbacks replace cron, queues and leases.** One primitive (`makeCallback`: schedule by id, at or after,
   cancel, replace, status, joins the storage transaction) is used for the outbox backstop, projection batching
   waits, projection retry after failure, and scheduled commands with cancellation tokens. That's the "wake-up port"
   of the serverless direction §5 with a stronger contract.
7. **What doesn't carry over:** there is no cross-key query at all (every read is `get`/`watch`/`list` of one key),
   so lists, search and analytics are "a projection into a store you own" (D1 in the example); polling for
   non-WebSocket reads; a 10-second RYW timeout as the consistency story; and the pure-JSON boundary, which means
   every object call re-decodes.
8. **For us:** the per-scope actor of part two §1 is exactly a Durable Object with this commit-plus-outbox shape,
   with our event DAG as the state, our folds as the kits, and part four's path queries as `validate`. The pieces to
   take are the port shape, the transactional outbox, keyed durable callbacks, hibernating pushes with the
   subscription on the socket, and per-source checkpoints. The piece to add is what Alchemy avoids: cross-key reads,
   which for us are the lazy folds over a scope's cone plus the eager class in an analytics store.

---

## 1. The port

`Platform.ts` is 525 lines, and most of it is types. The shape:

```
Platform
  aggregate(def, AggregateKit) → AggregateStore   send · schedule · unschedule · state · changes · tail · connect?
  view(def, ViewKit)           → ViewStore        receive · read · changes · list · tail · connect?
  projection(def, ProjectionKit) → ProjectionStore  receive · checkpoints
  stream(def, StreamKit)       → StreamStore      append · advance · read · list · tail · connect?
  policy(def, PolicyKit)       → PolicyStore      receive
```

A **kit** is what the kernel gives the platform: pure functions over JSON. `AggregateKit.handle({ id, state,
version, command, commandId, context, now }) → Accepted { state, version, events, reply, deliveries } | Rejected`.
`ViewKit.apply(key, snapshot, deliveries) → { snapshot, changed, entries, downstream }`. `push(key, subscription,
current, events) → { messages, subscription, done }`. The kit also carries `deliver(delivery)`, which the kernel
builds as "look up the target's store and call `receive`" (`Model.ts` line 286).

Three things to note:

- **The platform never sees a domain type.** Events, state, commands, rejections are `Json`; the kernel owns every
  schema and decodes at the edges. That's what lets one implementation serve every model, and what makes the
  in-memory platform a drop-in for tests ("swap `DomainCloudflare.DurableObjects` for `Domain.InMemory` and nothing
  else changes").
- **Deliveries are routed at commit time, by the kernel.** `Kernel.ts` computes, for each committed event, which
  consumers want it and which key of each (`keyOf` routes), and the aggregate stores those `Delivery` rows with the
  commit. The platform doesn't subscribe anything to anything; it forwards rows.
- **Ordering is a contract on the port, not a property of a bus.** "Platforms must deliver in order per `(source,
  target)`; targets drop duplicates by `(source, seq)`." Each consumer key keeps `checkpoints[source]`.

## 2. One object per key

The Durable Object platform (`cloudflare/src/Domain/index.ts`) declares five Durable Object classes on the host
Worker while the model's Layer builds, one per concept (`${name}Aggregate`, `${name}View`, …), and addresses
instances with `namespace.getByName(key)`. Every store method is an RPC to the object that owns the key.

| Concept | Object named by | Storage keys inside the object |
|---|---|---|
| Aggregate instance | its id | `meta` (state, version), `event:<seq>`, `receipt:<commandId>`, `outbox:<n>`, `scheduled:<commandId>` |
| View key | the key | `snapshot`, `entry:<seq>` (emitted events), `in:<n>` (the input log), `outbox:<n>` |
| Projection key | the key | `meta` (accepted, processed, intake, checkpoints), `in:<n>` |
| Stream key | the key | `meta`, `entry:<seq>` |
| Policy key | the key | `seen:<source>:<seq>`, `inbox:<n>` |

What this buys, with nothing else:

- **Single writer per key.** Durable Objects run one instance per name, and `state.blockConcurrencyWhile` (wrapped
  as `exclusively`) serialises the object's own events. The comment is worth quoting: "Durable Objects run each
  event in its own I/O context, so cross-event in-memory coordination (semaphores, refs, deferreds) is unsafe; the
  platform's gate is not."
- **Transactions per key.** `state.storage.transaction` makes the commit atomic within the object.
- **Scale to zero per key.** An object that nobody calls isn't running. A hot key is running; a cold one costs
  storage only.
- **Isolation by construction.** Keys run in parallel and share nothing; one busy account can't slow another. This
  is part one §9's isolation table, achieved by placement rather than by scoping queries.

The cost is the flip side: **nothing spans keys.** There is no query across view keys, no join, no list over a
predicate. The docs say so plainly: a view is "a fold per key; `get`, `watch`, `events`", and anything else is a
projection "into a store you own" (the example's ledger in D1, served by a plain route the Worker authorises
itself). Cross-key order is explicitly disclaimed: "an account can be a day ahead of the customer that owns it."

## 3. The commit path: transaction plus outbox

`aggregateObject.commit`, in order:

1. `receipt:<commandId>` exists → return it (idempotent resend; the client's `commandId` is the dedupe key).
2. Read `meta`; call the pure `kit.handle` with `now = Date.now()` (the server sets time; see part one §7.2).
3. Rejected → return, nothing written.
4. Accepted → one `storage.transaction`: put `event:<seq>` rows, `meta`, `receipt:<commandId>`, and
   `outbox.stage(deliveries)`.
5. Still inside the exclusive section: `broadcast` to every hibernating WebSocket on this object (§5).
6. After the section: `outbox.kick`, which drains in the background under `state.waitUntil`.

The **outbox** (`queue()`) is the mechanism to copy:

- rows are written in the same transaction as their cause (`stage` is called inside the commit transaction);
- a drain takes a storage lease (`<name>-lease`, 60 s), processes rows in key order, deletes each only after its
  delivery succeeded, releases the lease, and re-runs if more rows were staged meanwhile;
- `stage` also schedules a durable callback `drain` for 10 seconds later: **the backstop**, delivered even if the
  object dies before `kick` runs.

So fan-out is at-least-once and in order with no queue service, no LISTEN/NOTIFY and no daemon. Delivery is an RPC
to the consumer's object, retried for about a minute on transit failures (`TRANSIT_RETRY`), which also covers a
deploy's rollout window ("some Durable Objects still run the previous version for a moment").

Compare ours: an append is one Postgres transaction; fan-out is a daemon reading a global feed. The serverless
direction §5 replaces the daemon with "wake-up port + run until caught up". Alchemy's shape is tighter: **the
wake-up is a row the commit wrote, and the consumer is addressed, not subscribed.**

## 4. Consumers: input logs, checkpoints, batching, retry

A view key's `receive` applies deliveries through the pure `kit.apply`, and in one transaction writes the key's
**immutable input log** (`in:<n>`, every accepted delivery in order), the new `snapshot` (with `checkpoints[source]`
advanced), any emitted `entry:<seq>`, and downstream deliveries to its own outbox (views can feed views).

A projection key is the same with the handler run *after* intake: `receive` accepts the delivery into `in:<n>` (one
transaction, drops duplicates by `intake[source]`), schedules the backstop callback, and kicks a drain. The drain
takes a lease, reads up to `batch.size` rows, waits `batch.wait` if the batch is short (by scheduling a callback for
`first.at + wait`, then returning), runs the handler, and advances `processed` and `checkpoints` in another exclusive
write. A failed run logs and schedules a retry in 10 s. `caughtUp(receipt)` polls `checkpoints` until every event
in the receipt that the projection consumes has been handled.

Two things here are worth stealing outright:

- **The input log per key.** Every consumer key keeps what it was fed, in order, forever. Replay of one key is a
  local operation; debugging is reading the log. Our projectors keep a checkpoint and re-read the global feed.
- **Batch-wait as a scheduled callback, not a sleeping fiber.** The object returns and hibernates; the callback
  wakes it when the batch has waited long enough. That's how a scale-to-zero projector batches.

## 5. Live reads: hibernating pushes

`Domain.protocolWebSocket` makes each `watch`/`events` read a WebSocket to the key's object. The Worker forwards
the upgrade to `namespace.getByName(key).fetch` with the subscription in a header it sets itself (so the object can
trust it). The object:

1. accepts with the hibernation API, inside the exclusive section (so no commit's push interleaves with the first);
2. computes the initial push (`kit.push` with the current snapshot and, for `events`, the entries after the
   client's cursor), sends it, and **serialises the subscription onto the socket's attachment**;
3. hibernates.

On every commit, `broadcast` iterates `state.getWebSockets()`, deserialises each attachment, asks `kit.push` what
to send given the committed events (reading the gap from storage if the subscriber's cursor is behind), sends a
`Chunk` with the new cursor, and re-serialises the advanced subscription. `kit.push` runs the read's `validate`
against each new state before sending it, so **authorisation is re-judged on every change while someone watches**
(`view-security.mdx`: "re-check every change"; a client's `where` filter "narrows a read it's already allowed to
make, and never grants one"). If `validate` now rejects, the push carries an `Exit` and the socket closes.

The client reconnects from the cursor in the last frame it saw, so a deploy or a hibernation eviction loses nothing.

Non-WebSocket reads are the weak side: `changes` and `tail` are `Stream.fromEffectSchedule(read, 300 ms)` and
`Stream.paginate` with a 300 ms delay, i.e. polling the object, with `Stream.changesWith` to drop unchanged
snapshots. Fine for a long-running HTTP response, but it keeps the object awake.

## 6. Durable callbacks: the one scheduling primitive

`alchemy/Callback`: `makeCallback(name, handler)` registers a handler on the object; `schedule(id, { at | after,
payload })` persists a job and a recovery wake (under the hood, Durable Object alarms and storage); `cancel(id)`,
`getStatus(id)`; a schedule inside `storage.transaction` joins it. Delivery is at least once, with a fresh Scope per
invocation.

It serves four roles in the platform, each a few lines:

| Role | Call |
|---|---|
| Outbox backstop | `callback.schedule("drain", { after: "10 seconds" })` inside the commit transaction |
| Projection batch wait | `callback.schedule("drain", { at: first.at + wait })` |
| Projection retry | `callback.schedule("drain", { at: now + 10 s })` after a failure |
| Scheduled commands | `timers.schedule(commandId, { at, payload: { id, command, meta, token } })`, with a `scheduled:<commandId>` token so a cancelled or replaced job that the alarm already claimed does nothing, and `receipt:<commandId>` so a job never runs twice |

This is the serverless direction's "wake-up port" (`LISTEN/NOTIFY` in Kubernetes, a queue message in Lambda), but
richer: keyed, cancellable, replaceable, transactional with the state change. On AWS the nearest equivalents are
EventBridge Scheduler (one-off schedules by name, cancellable) or a DynamoDB TTL/stream, neither of which joins a
transaction; the honest AWS port is "write the job row in the transaction, and a scheduler polls due rows".

## 7. Consistency, precisely

| Question | Alchemy's answer | Ours today | Ours, parts two to four |
|---|---|---|---|
| Serialisation of writes | one object per aggregate id; `blockConcurrencyWhile` | one advisory lock per append; `captureContext` for preconditions | one writer per scope (project or network cone); preconditions within the scope |
| Idempotent resend | `receipt:<commandId>` | content-addressed event ids | content-addressed ids (stronger: the retry *is* the same events) |
| Read-your-writes | `atLeast: { stream, version }` on a view read; poll the snapshot's `checkpoints[stream]` every 25 ms, 10 s timeout, `ConsistencyTimeout` | `x-required-event-seq`, a global wait | the appended ids as the token; the fold advances through the scope's cone before answering |
| Order | per `(source, target)`; none across keys | global sequence | per scope; none across scopes, merge for analytics |
| Staleness label | the snapshot's `checkpoints` and `version`; `CaughtUp` frame on `events` reads | frontier per schema (atom-graphql watermarks) | frontier per scope on every answer |
| Authorisation on reads | `validate(request, state)` per read and per push; keys may carry whose data it is | database grants and RLS | path queries (part four) as `validate`, evaluated over the scope's cone |

The one place I'd call Alchemy's answer thin: RYW by polling a storage read 400 times is fine on a Durable Object
(the read is local), and would be wasteful anywhere the read crosses a network. Our per-key fold answers "advance
to at least these ids" by doing the advancing, not by waiting for someone else to.

## 8. What transfers to the scope-shaped design

Part two §1 says that without Postgres the architecture becomes scope-shaped: one writer, one log, folds and caches,
one frontier per scope. Alchemy's platform is that design, built, for a different notion of "key". The mapping:

| Alchemy | Ours |
|---|---|
| Aggregate instance object: state + `event:<seq>` + outbox | **Scope object** (a project cone or network-model cone): the scope's event segment, its lineage index, its hot fold states, its outbox |
| `kit.handle` (decide + evolve, pure) | the command handler and preconditions over the scope's events (`DraftEventChain`, lineage folds), pure given the cone |
| `receipt:<commandId>` | content-addressed ids: a resend hashes to the same events and is a no-op |
| Deliveries routed at commit by `keyOf` | deliveries to the *other scopes and the eager class* an event touches (its backlinks say which: the organisation's overview, the analytics store), written in the append transaction |
| View key object: fold per key, `checkpoints[source]` | a lazy query's state per key, with its frontier; for keys inside the scope, computed in the scope object on demand; for cross-scope keys, a consumer object fed by deliveries |
| Projection key: input log + handler + batch wait | the eager class: the ping store, PMTiles builds, DuckDB/Parquet exports; input log per key kept |
| `validate` on each read and push | part four's path queries, evaluated in the scope object over its cone |
| WebSocket per live read, hibernating, subscription on the attachment | the same, per scope: the dashboard's workspace watches its network's scope object |
| `atLeast` | "advance this key through these ids, then answer" |
| Durable callback | the wake-up port, keyed and transactional |

And what the mapping exposes as *ours to build*, because Alchemy declines it:

- **Reads over a scope's cone that aren't "one key".** A scope object holds thousands of events; the network
  workspace asks for every terminal, route and stop area, filtered and sorted. In Alchemy that's a projection into
  D1. For us it's the lazy fold family of part two: the scope object computes and caches fold states for its own
  keys, and serves lists from them in memory. The object is the natural place for part two §5.7's rewrites (share
  the scan, share the snapshot, push the frontier), since the scan is local.
- **Cross-scope reads and analytics**, which Alchemy also sends to "a store you own": the eager class, fed by
  deliveries from the scope objects' outboxes, exactly as a view consumes an aggregate.
- **The lineage index inside the scope**, so `tracesTo` and the path queries of part four are index probes over the
  object's storage (a closure table in DO-SQLite), not scans.
- **Prediction on the client** (part one §7). Alchemy's `predict` runs `decide` + `evolve` locally against known
  state and still "confirms from the stream"; its docs are explicit that a *local copy of the server's aggregates*
  with offline facts "takes a sync engine" the package doesn't include. Our content-addressed ids and the Observer's
  local store are that sync engine's write half; the frontier-labelled fold is its read half.

## 9. What not to take

- **Server-set `now`.** `kit.handle` gets `Date.now()` from the object. That's right for their model (one decider).
  For predicted ids we need the client's `occurredAt` accepted within a skew window (part one §7.2).
- **Polling for non-socket reads.** Use pushes, or a frontier check plus a local fold, never a 300 ms poll across a
  network.
- **The JSON-only boundary everywhere.** Right at the platform port; costly if every object-to-object call re-decodes
  with Effect Schema. Keep the port JSON, keep the hot paths (folds over a scope's own events) decoded once per
  object lifetime.
- **Keys as the only read unit.** Covered above: our scope object must answer compound questions about its cone.

## 10. Where this leaves the profiles

- **Cloudflare profile (W7):** the scope object is a Durable Object with DO-SQLite: an events table with
  `flat_ids` as a closure table, a fold-state table keyed `(query, key) → (state, frontier)`, an outbox, and the
  lineage index. One class, named by scope id. Live reads hibernate on it. Deliveries go to an organisation object
  (cross-scope folds) and to an analytics projection (D1 for small sets, R2 Parquet + DuckDB for pings). Alchemy's
  `cloudflare/src/Domain/index.ts` is a 1,000-line reference for every mechanism that object needs, and most of it
  (outbox, callbacks, accept/broadcast, lease) is reusable as code, not just as ideas, since it's plain Effect over
  the `DurableObjectState` service.
- **AWS profile:** the same object as a Lambda + DynamoDB item set per scope (events, closure items, fold states,
  outbox items), serialised by a conditional write on the scope's frontier item; callbacks via EventBridge Scheduler;
  live reads via API Gateway WebSockets with the subscription in a table. Everything Alchemy gets from the Durable
  Object runtime has to be assembled from three services here, which is the practical argument for Cloudflare as the
  self-deploy profile and Lambda + RDS as production, exactly as the serverless direction concluded.
- **Postgres profile (today):** the scope object is a *logical* unit: scope = `tracesTo` root, serialisation = the
  append lock, outbox = the feed, callbacks = the runner. Nothing to change to keep running; the ports to introduce
  are the same five.

## 11. Open questions

1. **Scope granularity in the object model.** A network-model cone can be large (every survey, every ping). One
   object per network with pings routed to a separate location store (W8) keeps the object small; one object per
   project puts network acts and surveys in different objects and makes "the network's current state" a cross-scope
   read. Part two §7.1's question again, now with storage limits attached (DO-SQLite: 10 GB per object).
2. **Cross-scope commands.** Alchemy's answer is sagas (a Durable Object per run, on their workflow engine). Ours
   should be the parent scope as writer where possible; a saga only for the genuinely two-sided cases.
3. **Reuse or re-implement.** `@alchemy.run/cloudflare/Domain` is written against `@alchemy.run/domain/Platform`'s
   kits. Our scope object needs different kits (fold-based, DAG-based). The mechanisms (outbox, callbacks,
   accept/broadcast) are ~400 of the 1,077 lines and depend only on `DurableObjectState`, `makeCallback` and the
   WebSocket helpers; those are reusable as is. The rest is specific to their kits and would be rewritten.
