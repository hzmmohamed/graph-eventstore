> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-03-p2p-replication-streams-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# P2P Replication Streams — Design

**Date:** 2026-08-03
**Status:** proposed — sync arc deferred 2026-08-12; SyncRpc stack still in service
**Supersedes the sync surface of:** `SyncRpc.ts`, `SyncClient.ts` (submit/ack machinery), `SyncProtocol.ts` (RPC-shaped types), `EventChain.ts` (wire envelope — deleted, §4.1)
**Builds on:** [2026-08-02-content-addressed-merkle-dag-design.md](./2026-08-02-content-addressed-merkle-dag-design.md)

---

## 1. Motivation

The current sync surface is **asymmetric** and **star-shaped**:

- **Outbound** is push-based: `Sender.submit`/`submitBatch` → `SubmitBatch` RPC. The
  client discovers `getPendingChains`, pushes them, waits for a `ChainAck`.
- **Inbound** is pull-by-id: `Fetcher.fetchEvent` → `FetchEvent` RPC, driven one event
  at a time by `replicateFromRemote`, plus `FetchByFilter` for lineage-scoped pulls.

So "sync to server" and "fetch from server" are two different shapes, with two transport
tags (`Sender`, `Fetcher`), four RPCs, and a store that only ever *initiates* — it is
never a *receiver*. The server is privileged in the protocol, not just in authorization.

Hypercore collapses this. `core.replicate(stream)` yields one **symmetric, persistent
object** (`Peer`) where each side both offers what it holds and requests what it wants,
over any duplex transport, with an open→active→close lifecycle. If our DAG store becomes
a replication endpoint of the same shape, then "sync to server" and "fetch from server"
are *the same object pointed in different directions*, and the RPC surface dissolves.

**Goal (all four, with p2p as the north star):**

1. **Symmetry** — kill the `Sender`/`Fetcher`/`SyncRpc` split; one session both offers and requests.
2. **Transport independence** — the same logic runs over WebSocket, HTTP-upgrade, TCP, in-process, later BLE.
3. **Resumable sessions** — reconnects resume incrementally instead of re-discovering pending work.
4. **P2P** — any store replicates with any other store over any transport; the server is
   just an always-on peer, not a coordinator.

Symmetry, transport-independence, and resumability are not separate features — they are
the properties required *in order* to be genuinely p2p rather than star-topology-with-extra-steps.

---

## 2. The structural difference: linear log vs. content-addressed DAG

This is the single biggest divergence from hypercore and it shapes everything.

Hypercore reconciles a **linear log**: identity *is* an integer position in a total order.
"I have blocks 0–400, you have 0–520, send me 400–520." Its `sync`/`range`/`bitfield`
messages are all about integer positions; diffing is trivial because **position is identity**.

Our store has **no positions**. Identity is the content hash; the structure is a DAG. The
hypercore machinery translates as follows:

| Hypercore (linear log) | Our DAG (content-addressed) |
|---|---|
| `want {start, length}` — integer range | declarative interest = `Hello.scope`, a `LineageEventFilter` set (the per-hash `Want` message in §4 is the closure-walk request, not this) |
| `have` bitfield / `range` — which positions I hold | **heads / frontier** — the DAG tips I hold under that scope |
| block `data` at index N | `FetchEventResponse` for hash X |
| "do I have block N?" → bitfield lookup | "do I have hash X?" → O(1) content-address lookup (**convergence gives this free**) |
| verify: merkle proof against signed root | verify: **recompute hash == claimed id** (already built: `ContentAddressMismatch`) |

The pay-off: **we need no bitfields and no merkle proofs.** Content-addressing already
makes "do I have it?" a hash-set membership test, and already makes every transferred
event self-verifying. The local DAG *is* the have-set. The only genuinely hard p2p problem
left is: *given we both scope to survey S, what is the minimal set of hashes to transfer?*
— which is set reconciliation over the DAG heads.

**The reconciliation primitive:** exchange **heads under scope**, then walk the DAG
**backward** from each head, `Want`ing any parent hash we lack, until every referenced
ancestor is satisfied locally. Committing to a head commits (Merkle-style) to its whole
history, so exchanging O(heads) tips reconciles O(all-in-scope) events; we transfer only
what is genuinely missing because membership is a hash lookup.

---

## 3. The `ReplicationSession` object & lifecycle

The store gains one capability:

```
store.replicate(socket, { scope, mode, policy }) → ReplicationSession   (a scoped resource)
```

This is the hypercore `Peer` analogue: a persistent, stateful object bound to **one remote
peer over one duplex `Socket`**, symmetric by construction.

```
ReplicationSession
  state:  Opening → Active → Draining → Closed     (Ref<SessionState>)
  scope:  ReadonlyArray<LineageEventFilter>          (the "want" — domain scope this session cares about)
  mode:   "once" | "live"                            (terminate at convergence, or stay subscribed)
  peer:   remote identity (device / server id)
  socket: @effect/platform Socket                    (the plugged-in duplex transport)
```

**Lifecycle (mirrors hypercore `onopen`/`onclose`, expressed as an Effect resource):**

- **Opening** — `store.replicate(socket, …)` lifts the socket into the typed message
  channel (`Ndjson.duplexSchema` over `Socket.toChannel` — §10; the session fibers never
  touch raw `socket.run`/`socket.writer`), then exchanges `Hello` (peer id, protocol
  version, agreed scope, mode). The whole thing is `Effect.acquireRelease`, so the session
  is a **scoped resource**, closed automatically on scope exit. "Lifecycle object" becomes
  idiomatic Effect, not an imperative `.close()`.
- **Active** — two fibers run:
  - **outbound** — offers events I hold in scope that the peer wants (and, in `live` mode,
    parks on `store.subscribe` to push new matching events as they are appended).
  - **inbound** — receives events the peer offers that I lack, verifies, stages until
    parents are present (§4.1), inserts, walks the closure backward.
  Direction is **emergent**, not chosen — this is the symmetry.
- **Draining → Closed** — in `mode: "once"`, each side sends `Bye(DRAINED)` when *locally*
  satisfied and keeps serving the peer's residual `Want`s; the session closes when both
  `Bye`s have crossed (a two-phase half-close — §4.2, finding 3). In `mode: "live"` it stays
  open and streams new matching events indefinitely.

**Symmetry replaces `Sender`/`Fetcher`:** there is no "submit" and no "fetch." One session
both offers and requests. "Sync to server" = open a session scoped to my pending work.
"Fetch from server" = open a session scoped to what I want to read. Same object, same wire
protocol, `Socket` pointed at the server either way.

---

## 4. The wire protocol — six symmetric messages

Both peers speak the identical protocol; neither is "client" or "server" at this layer.
Hypercore has ten messages; content-addressing lets us drop the merkle-proof and bitfield
machinery, leaving six. Each is an Effect `Schema.Struct`; payload schemas
(`FetchEventResponseSchema`, `EventIdSchema`) are **reused verbatim** from today's code.

```
Hello   { peerId, protocolVersion, scope: LineageEventFilterWire[], mode,
          limits: { maxIdsPerMessage, maxOutstandingWants } }
          Handshake. Both sides send it immediately on open (no initiator). Each side,
          on receiving the peer's Hello, computes granted = ownScope ∩ peerScope ∩
          authGrant(peerId) — auth cannot prune your OWN Hello because you send it
          before learning who the peer is. Mode: live only if BOTH ask for live, else
          once. Limits are advertised caps the peer must respect (bounds Heads size,
          Want batches, and staging memory). Version mismatch ⇒ Bye. (Level 1 later
          adds an optional lastKnownFrontier field — protocolVersion covers that.)

Heads   { entries: [{ filterKey, heads: EventId[] }] }
          ONE atomic snapshot covering every granted filter — a filter you asked for
          that is absent from entries IS the denial signal, and message completeness
          is structural (no "am I still waiting for more Heads?" hang). Empty heads
          for a granted filter is valid ("I hold nothing here yet"). May be re-sent
          later as a fresh snapshot (idempotent; supersedes the previous one).
          Analogue of hypercore's sync + range.

Want    { ids: EventId[] }
          "Send me these specific hashes." Derived by diffing the peer's
          Heads/Have/Data-backlinks against local membership. Must be a subset of the
          peer's offered-set (§4.2); anything else is a protocol violation ⇒ Bye.
          Bounded by the peer's limits.

Data    { event: WireEvent }
          One self-verifying event — exactly the hash preimage plus its hash:
          { id, tag, payload, occurredAt, backlinks }. Receiver re-hashes BEFORE
          staging; mismatch ⇒ ContentAddressMismatch, drop. Derived and local fields
          (flatIds, persistedAt) never cross the wire — §4.1. Analogue of hypercore's
          data.

Have    { filterKey, ids: EventId[] }
          "New DAG tips under this filter." Incremental Heads — same key, delta
          semantics. Drives live mode, transitive gossip, and Level-1 frontier
          bookkeeping (which is per filterKey — an unkeyed Have would force a
          lineage query just to file the announcement).

Bye     { reason: "DRAINED" | "AUTH_DENIED" | "VERSION_MISMATCH"
                | "PROTOCOL_VIOLATION" | "SHUTDOWN" }
          HALF-close, not unilateral termination: after sending Bye(DRAINED) you send
          no new Wants/Haves but MUST keep serving the peer's outstanding Wants. The
          session closes when both Byes have crossed (§4.2). Error reasons
          (AUTH_DENIED, VERSION_MISMATCH, PROTOCOL_VIOLATION) close immediately.
```

**Reconciliation loop (symmetric, runs on both ends):**

1. On the peer's `Hello`, each side computes granted = ownScope ∩ peerScope ∩
   authGrant(peerId), then its **heads under the granted scope** — the in-scope events
   that no other in-scope local event backlinks to. Sends one atomic `Heads` snapshot.
2. On receiving the peer's `Heads`: for each head hash I do not hold, `Want` it (respecting
   the peer's limits — walk the closure one bounded window at a time).
3. On `Data`: re-hash, verify (reusing `replicateFromRemote`'s verification path). Its
   `backlinks` reveal parent hashes — for any parent I lack, emit another `Want`. If all
   backlinks are locally present, insert; otherwise **stage** the event until its missing
   parents arrive (§4.1). **This is the closure walk:** the DAG unfolds backward from
   heads, one `Want`/`Data` round per layer, until every referenced ancestor is satisfied
   locally. Each "do I have this parent?" is an O(1) membership test.
4. In `once` mode, a side sends `Bye(DRAINED)` when it is **locally satisfied** (no
   outstanding `Want`s and nothing left to announce), then keeps serving the peer's
   residual `Want`s; the session closes when both `Bye`s have crossed (§4.2 — "both
   queues drained" is not locally observable, so termination must be a two-phase
   half-close). `live` keeps the outbound fiber parked on `store.subscribe`, emitting
   `Have` as new in-scope events land.

**Why no bitfield:** hypercore needs bitfields because position is dense and identity. Our
heads-plus-backward-closure *is* the diff — the Merkle DAG means committing to a head commits
to its whole history, so O(heads) tips reconcile O(all) events, and we transfer only the
genuinely missing.

### 4.1 Receiver-side staging & the minimal wire event (kills `EventChain`)

The closure walk delivers events **children-first** — heads arrive before their parents.
Today's sync solved ordering on the *sender* side: `getPendingChains` topo-sorted each
pending component so the server could insert parents-before-children. That guarantee cannot
survive a receiver-driven protocol: sender-side ordering presumes the sender knows the
receiver's have-set, which is exactly the assumption p2p removes. The replacement:

- **Staging buffer (per session):** a verified `Data` event whose backlinks are all locally
  present is inserted immediately; otherwise it is **staged**, keyed by its missing parent
  ids. When a parent inserts, re-check its stragglers; insertion cascades forward as the
  walk bottoms out. Per-event dependency tracking — a chain could not express this even if
  kept. (This is `replicateFromRemote`'s recursive parent-fetch, inverted into data-driven
  form: the recursion becomes the `Want` driver, the stack becomes the staging buffer.)

- **The wire event is the hash preimage plus its hash — nothing else.**
  `WireEvent = { id, tag, payload, occurredAt, backlinks }`. Two fields that cross the wire
  today must stop:
  - `flatIds` is *derived* data outside the hash, and today's `insertReplicatedEvent` stores
    the sender's copy **verbatim, unverified**. Harmless when the only sender is your own
    server; in p2p it is an integrity hole — scope authorization runs on the `flat_ids` GIN
    lookup (§8, §10), so poisoned flatIds could smuggle events into scopes they don't trace
    into. Staging fixes this for free: parents are guaranteed locally present before insert,
    so the receiver derives flatIds locally (union of parents' flatIds + parent ids — the
    same derivation `append` runs). Derived data never crosses the wire.
  - `persistedAt` is the *sender's* local persistence time, meaningless to the receiver, who
    stamps its own.
  This collapses the near-duplicate `PersistedEventSchema` (`EventChain.ts`) /
  `FetchEventResponseSchema` (`SyncProtocol.ts`) pair into one `WireEvent` schema.

**Why `EventChain` dies entirely** (verified against the code, not the docstrings):

- `chainId` was **never persisted** — no store has a `chain_id` column; `getPendingChains`
  mints a *fresh random* UUID per packaging call. The chain only ever existed in the window
  between `getPendingChains` and the ACK: it was always a transport envelope.
- Its two stated purposes are both already vestigial. *Dedup:* a retry re-packages the same
  events under a **new** chainId, so chain-level dedup never actually worked — event-level
  content-address convergence is what saves retries; the chain claimed credit for the hash's
  work. *ACK correlation:* dissolves with ACKs themselves.
- Its one real job — topological ordering — moves to receiver-side staging (above), where it
  must live anyway.
- `deviceId` provenance → session-level `Hello.peerId` (transmission provenance, loggable
  locally); authorship-as-*fact* is already the in-hash actor backlink.

Once `getPendingChains` dissolves, `EventChain` has **zero producers**: delete `EventChain.ts`
(type, schema, `ChainId` brand, namespace utilities — `validateInternal`/external-backlink
checks are subsumed by staging + per-event hash verification). **`DraftEventChain` is a
different thing and survives untouched**: it is command-side construction ergonomics plus one
atomic transactional append, not a sync concept — the naming collision was hiding this.

The clean formulation: **the unit of replication is the event; the unit of atomicity is the
command (`DraftEventChain.execute`'s transaction); the unit of consistency is the DAG
closure.** The chain conflated all three.

### 4.2 Protocol assessment — five revisions from adversarial review (2026-08-04)

The message set above already incorporates these; this records what the review found and why
each revision is the fix.

**1. The original per-`Want` auth check (§10, first resolution) had a deadlock bug.**
"Every `Want`ed id must trace into the granted scope" *denies out-of-scope ancestors*: an
in-scope `SurveyStarted_v1` traces to the project, but its `actorAccountCreation` backlink
targets a `UserAccountCreated_v1` that does **not** trace to the project. The closure walk
must fetch it to insert the head; the tracesTo test denies it; the head stages forever.
Fix — the **offered-set rule**: a `Want` is authorized iff the id appears in what I have
*revealed to this session* (ids in my sent `Heads`/`Have` entries plus backlinks of my sent
`Data`). This is the exact information-flow rule ("you may fetch what I showed you"), an O(1)
session-local set-membership test instead of a `flat_ids` GIN query per `Want`, and it
composes with gossip. The granted *filter set* still governs what I **announce**;
the offered-set governs what I **serve**. Confidentiality corollary worth naming: closure
completeness means shared ancestors (identity events like `UserAccountCreated_v1`) replicate
to any peer that can see any of their descendants — inherent to Merkle-closure replication,
already true of today's server→device sync, but now explicit. If some ancestor payloads must
not spread, that is a future "opaque stub" problem (hard under content-addressing — a stub
cannot re-hash) — deferred, named.

**2. Silent-hang on partial grants.** Per-filter `Heads` messages had no completion marker,
and a *denied* filter produced no message at all — indistinguishable from "not sent yet";
the peer waits forever. Fix: `Heads` is **one atomic snapshot** over all granted filters;
absence of a requested filter from `entries` is the denial signal, and completeness is
structural. (Size is fine by construction: heads are DAG *tips* — a scope with a huge
frontier is a modeling smell, same family as the collision-prone-event smell.)

**3. "Once terminates when both `Want` queues drain" is not locally observable** — the
classic distributed-termination trap. I know my outstanding `Want`s; I cannot know whether
your next `Data` reveals parents that make you `Want` more. Fix: `Bye` is a **two-phase
half-close** — send `Bye(DRAINED)` when locally satisfied, keep serving the peer's residual
`Want`s, close when both `Bye`s have crossed. This is what the `Draining` state in §3 was
already shaped for. (A `Have` arriving after I send `Bye` is ignorable in `once` mode —
convergence targets the handshake snapshot; the next session picks up the rest.)

**4. An unanswered `Want` would leak the flow-control window** — a `maxOutstandingWants`
slot that is never freed throttles the walk toward deadlock. Under the **closure-completeness
invariant** — *a peer only announces events whose full closure it holds locally* (staging
guarantees this on ingest; `append` guarantees it for local writes) — there is no legitimate
"not found": everything in the offered-set is servable by construction. So a `Want` outside
the offered-set is a protocol violation ⇒ `Bye(PROTOCOL_VIOLATION)`. No `Nack` message
needed; honest peers never trigger it; the window cannot leak.

**5. Asymmetries and missing bounds.** `Have` gains `filterKey` (it is exactly "incremental
`Heads`" — same key, delta semantics; an unkeyed `Have` would force a lineage query just to
update the per-`filterKey` Level-1 frontier). `Hello` gains `limits`
(`maxIdsPerMessage`, `maxOutstandingWants`) — negotiated caps in the HTTP/2-SETTINGS spirit
that bound `Heads`/`Want` message sizes *and* the staging buffer (staged events ≤ ids I have
`Want`ed, so the window bounds staging memory transitively). Verification stays **before**
staging — the hash covers `{tag, payload, occurredAt, backlinks}`, all present in `WireEvent`,
so an event is verifiable without its parents; unverifiable garbage never occupies the buffer.

**Deliberately not added:** `unwant`/cancel (hypercore has it; our scope is fixed per session
— changing interest = close and reopen, cheap at O(heads)); `Nack` (finding 4); protocol-level
`Data` batching (the ndjson channel already chunks; one event per message keeps verify/stage
per-event and loss-free on mid-stream close).

### 4.3 Sequence diagrams — the protocol in motion

Five scenarios, one per §4.2 concern. Time flows down; both lifelines run the identical
state machine.

**Scenario 1 — happy-path `once` session: closure walk, staging, asymmetric drain.**
Note that B is *locally satisfied* almost immediately (it lacks nothing) and half-closes
early — yet keeps serving. Direction of bulk transfer is emergent, not configured.

```mermaid
sequenceDiagram
    participant A as Peer A (mobile)
    participant B as Peer B (server)
    Note over A,B: socket established (any transport) — both send Hello immediately
    A->>B: Hello {A, v1, scope [S], once, limits}
    B->>A: Hello {B, v1, scope [S], once, limits}
    Note over A: granted = scopeA ∩ scopeB ∩ authGrant(B)
    Note over B: granted = scopeB ∩ scopeA ∩ authGrant(A)
    A->>B: Heads {entries [{S, [h1]}]}
    B->>A: Heads {entries [{S, [h1, h2]}]}
    Note over B: lacks nothing → locally satisfied
    B->>A: Bye {DRAINED} (half-close — still serving)
    Note over A: holds h1, lacks h2
    A->>B: Want {[h2]}
    B->>A: Data {h2, backlinks {parent p1, actor u1}}
    Note over A: re-hash h2 ✓ — p1, u1 missing → STAGE h2 keyed by {p1, u1}
    A->>B: Want {[p1, u1]}
    B->>A: Data {p1}
    B->>A: Data {u1}
    Note over A: p1, u1 insert → h2 unstages, inserts, flatIds derived locally
    Note over A: no outstanding Wants → locally satisfied
    A->>B: Bye {DRAINED}
    Note over A,B: both Byes crossed → Closed
```

**Scenario 2 — partial grant: denial is structural, not a timeout.**
The old per-filter `Heads` form made a denied filter indistinguishable from a
not-yet-sent one; the atomic snapshot closes that hole.

```mermaid
sequenceDiagram
    participant M as Peer M
    participant S as Server
    M->>S: Hello {scope [projectP, surveyQ], once}
    S->>M: Hello {scope [projectP, surveyQ], once}
    Note over S: authGrant(M) allows projectP only → granted = {projectP}
    S->>M: Heads {entries [{projectP, [...]}]}
    Note over M: surveyQ ABSENT from the one atomic snapshot = denied
    Note over M: no waiting, no hang — proceed with projectP only
    Note over M,S: (M's own Heads to S mirrors this, with S's grant)
```

**Scenario 3 — the offered-set rule: out-of-scope ancestors are fetchable (the deadlock
fix), unrevealed ids are violations.** `u1` is the `actorAccountCreation` target — it does
*not* trace into scope S, so the original tracesTo check would have denied it and stranded
`h1` in staging forever.

```mermaid
sequenceDiagram
    participant A as Requester
    participant B as Responder
    B->>A: Heads {entries [{S, [h1]}]}
    Note over B: offered-set = {h1}
    A->>B: Want {[h1]}
    B->>A: Data {h1, backlinks {actor u1}}
    Note over B: offered-set = {h1, u1} — revealed via backlink
    Note over A: u1 does NOT trace into S (actor ancestor)
    A->>B: Want {[u1]}
    Note over B: u1 ∈ offered-set → serve ("you may fetch what I showed you")
    B->>A: Data {u1}
    A->>B: Want {[x9]}
    Note over B: x9 ∉ offered-set → never revealed → violation
    B->>A: Bye {PROTOCOL_VIOLATION}
```

**Scenario 4 — why `Bye` must be a half-close: the termination race.**
A is satisfied, but A cannot observe that B's walk is still unfolding — B's next `Want`
is *caused by* Data B has not finished digesting.

```mermaid
sequenceDiagram
    participant A
    participant B
    Note over A: no outstanding Wants, nothing to announce → locally satisfied
    A->>B: Bye {DRAINED}
    Note over B: still walking — last Data revealed missing parent p7
    B->>A: Want {[p7]}
    Note over A: half-closed: no new Wants/Haves, but MUST serve
    A->>B: Data {p7}
    Note over B: closure complete → locally satisfied
    B->>A: Bye {DRAINED}
    Note over A,B: both Byes crossed → Closed
    Note over A,B: a unilateral close at A's Bye would have stranded p7 — "both queues drained" is not locally observable
```

**Scenario 5 — `live` mode and transitive convergence: A's event reaches B through the
server, no gossip protocol.** The server's inbound insert wakes its *other* session's
outbound fiber via `store.subscribe`; `Have` epidemically forwards new tips. A and B never
meet.

```mermaid
sequenceDiagram
    participant A as Device A
    participant S as Server
    participant B as Device B
    Note over A,S: live session, scope surveyX
    Note over S,B: live session, scope surveyX
    Note over A: local append: e42 (new head under surveyX)
    A->>S: Have {surveyX, [e42]}
    S->>A: Want {[e42]}
    A->>S: Data {e42}
    Note over S: verify, insert → store.subscribe wakes the S⇄B outbound fiber
    S->>B: Have {surveyX, [e42]}
    B->>S: Want {[e42]}
    S->>B: Data {e42}
    Note over A,B: transitive convergence — a redundant offer to a peer that already holds e42 costs one membership check, no transfer
```

---

## 5. Transport: `@effect/platform` `Socket`

`Socket` is a pure abstraction over a duplex byte channel (`run`/`runRaw` inbound, `writer`
outbound). It privileges no wire; the platform packages ship **constructors** that produce a
`Socket` from each concrete transport. We write the six-message codec and the session — and
**zero custom transport code**.

| Transport | Client side (`Socket`) | Server accept side | Live push? |
|---|---|---|---|
| **WebSocket** | `Socket.makeWebSocket(url)` / `NodeSocket.layerWebSocket(url)` | `NodeSocketServer.layerWebSocket(wsOpts)` | ✅ yes |
| **HTTP (upgrade)** | connect via WS over the HTTP port | `HttpServerRequest.upgrade: Effect<Socket, RequestError>` | ✅ yes (upgrade *is* the WS path) |
| **Raw TCP** | `NodeSocket.makeNet(opts)` / `layerNet` | `NodeSocketServer.layer(netOpts)` | ✅ yes |
| **In-process / BLE / any** | `Socket.fromTransformStream({readable, writable})` / `NodeSocket.fromDuplex` | pair two `fromTransformStream` ends | ✅ yes |

Key consequences:

- **`@effect/rpc` is dropped.** RPC models "call a method, await a typed reply" — it *is*
  the caller/callee asymmetry we are removing. Layering it on reconciliation would fight the
  tool. We keep the **schemas** (`EventIdSchema`, `LineageEventFilterWireSchema`, and the
  minimal `WireEvent` that slims down `FetchEventResponseSchema` — §4.1) as message payloads
  and drop `Rpc.make`/`RpcGroup`. (`EventChainSchema` is deleted outright — §4.1.)
- **HTTP means upgrade, not request/response.** `HttpServerRequest.upgrade` turns an inbound
  HTTP request into a persistent duplex `Socket` **in place**, on the same port as existing
  GraphQL/mesh traffic. There is no separate "long-poll HTTP `Socket`" and we do not want one.
- **In-process = `fromTransformStream`.** (Signature note: it takes an *acquire* `Effect`
  yielding `{readable, writable}`, not the bare pair.) Two `TransformStream`s wired crosswise
  give two `Socket`s whose bytes flow into each other — a network-free loopback. This is the
  device↔device-same-runtime path, the deterministic **test harness** (two in-memory stores
  replicating with no sockets), and the seam where **BLE** later slots in (implement BLE as
  `{readable, writable}`, wrap with `fromTransformStream`).
- **Universal accept loop.** `SocketServer.run: (handler: (socket: Socket) => Effect) => Effect<never>`.
  The server side is literally *"for each accepted `Socket`, open a `ReplicationSession`."*
  One handler, transport-agnostic — WS server, TCP server, and HTTP-upgrade route all deliver
  the identical `Socket` to the identical session logic.

### 5.1 Why not RPC-over-WebSocket?

`@effect/rpc` *does* run over a `Socket`/WebSocket, so "RPC over WebSocket" is a real, supported
option. It is nonetheless the wrong **shape** for this protocol — and the reason is worth stating
precisely, because it also explains what we keep.

**The discriminating test: does every message have a reply it is correlated to?**

- **RPC's model.** Every message is *either* a request *or* a reply, and replies are correlated
  by id to a pending call. The **caller always initiates; the callee always responds.** Streaming
  RPC relaxes "one reply" to "a stream of replies," but the caller/callee roles stay fixed for the
  call's lifetime.
- **Our model.** `Have` is nobody's reply. `Heads` is nobody's reply. A peer emits `Have {newTips}`
  *unprompted* the instant it appends an event — the other side called nothing. Both peers emit
  `Heads`/`Want`/`Data`/`Have` independently, driven by their own local state, not by correlation
  to a pending request. **There is no caller and no callee** — deleting that asymmetry is the whole
  point of the redesign.

`Want`→`Data` *looks* request/response, and one could model that single leg as an RPC. But `Have`
and all of live-mode push have **no requesting side**. Forcing them into RPC means either (a)
inverting roles so the server is *also* an RPC client back to the mobile — two role assignments,
the asymmetry back and doubled — or (b) modeling `Have` as a fire-and-forget "notification" RPC
with no response, i.e. using RPC as a plain message bus while paying for request-correlation that
is now dead weight.

**What RPC's value actually is, and why we don't need it here.** RPC earns its keep by giving you
*typed method calls with correlated replies and error channels* — precisely today's
`submitBatch(chains) → ChainAck | SyncError` surface. This redesign's premise is that
**reconciliation replaces request/response**: you stop *asking* and start *converging*. Keeping RPC
would keep the request/response mental model and merely rename the transport.

**What we keep from that world:** the *serialization / framing* machinery, not the *semantics*.
`@effect/rpc` internally is `RpcSerialization` (schema framing over a `Socket`: `json`/`ndjson`/
`msgPack`) **plus** request-id correlation. We want the framing half — and `@effect/platform`
ships it directly as `Ndjson.duplexSchema` / `MsgPack.duplexSchema` (§10), no rpc dependency —
and explicitly **not** the correlation half, which *is* the request/response semantics we are
removing.

**Escape hatch.** If, during implementation, the `Want`→`Data` closure walk reads more cleanly as
`fetch(ids) → events`, that one leg *may* be modeled as a request/response call while `Hello`/
`Heads`/`Have`/`Bye` stay raw messages. This is a hybrid that muddies the "six symmetric messages"
clarity, so resist it unless the raw-message version proves painful.

---

## 6. Session modes & degradation policy

**`live` vs `once` is a session mode; reconnect cadence is a policy.** They are independent
axes, and both are orthogonal to the transport — *except* that live server→peer push requires
a long-lived duplex socket.

- **`live` (requires a persistent duplex socket — WS/upgrade, TCP, in-process):** after
  convergence, the outbound fiber parks on `store.subscribe` and pushes `Have`/`Data` the
  instant a new in-scope event is appended. True real-time, both directions.
- **`once` (works over any socket, even one closed immediately after):** reconcile to
  convergence, then the mutual-`Bye` drain (§4.2, finding 3). A single `once` session over an
  HTTP-upgraded-then-closed socket *is* a full sync — you lose *instant* server→peer push but
  keep full convergence.

**Mobile ↔ server policy:**

- **When a WebSocket is available:** run a `live` session. Real-time push both ways. (This is
  what today's `event-sync-server` `/ws` already provides; the session rides that socket.)
- **When WS is not available:** run **`once`-on-a-schedule** — reconnect every N seconds,
  reconcile to convergence, close. For an offline-first mobile app this is a perfectly good
  *degraded* mode, not a broken one: the app already tolerates delay, and convergence is
  unaffected — only push latency changes.

The reconciliation logic does not know or care which mode/policy is active. `live`-when-WS /
poll-`once`-otherwise is a policy chosen at session open, nothing more.

---

## 7. Persistence & resumability

The local DAG is already durable and *is* the "what I have" set — membership is an O(1)
content-address lookup, so we never need a separate have-bitfield. The only question is how
much **remote** knowledge to persist across reconnects. Three levels:

- **Level 0 — stateless handshake (baseline, ships first).** Persist nothing about peers.
  Every session recomputes heads-under-scope from the local DAG and exchanges them. Reconnect
  = fresh `Hello` + `Heads`. Cost is **O(heads), not O(events)** — content-addressing means
  exchanging tips reconciles the whole history, and for our scopes (a survey, a project) heads
  are a handful of hashes. Cheap enough to be the default. *(This is hypercore's own choice:
  it drops remote bitfields on disconnect and re-handshakes.)*

- **Level 1 — per-peer frontier watermark (DEFERRED OPTIMIZATION, to be implemented).**
  Store, per `(peerId, scopeKey)`, the last `Have`-frontier we successfully exchanged — a
  small local `sync_peer_frontier` table `(peerId, filterKey, headIds, exchangedAt)`. On
  reconnect, `Hello` carries "last frontier I saw from you"; the peer skips re-announcing
  everything below it and streams only what advanced. Turns reconnect from O(heads) into
  O(new-since-last-time). **Recommended for mobile** (frequent reconnects; a device offline
  for an hour resumes exactly where it left off). Correctness **never** depends on it — if the
  table is empty or stale, fall back to Level 0 automatically. Pure optimization, droppable
  anytime.

- **Level 2 — persist inflight/partial transfer.** YAGNI. Transfers are per-event and
  idempotent (re-`Want`ing a hash you already hold is a no-op membership check), so a dropped
  session just re-diffs and re-fetches the few missing tips. Convergence makes partial-transfer
  recovery automatic. Skip.

**Critical discipline:** the `sync_peer_frontier` table (Level 1) is **local, per-store,
ephemeral sync state**. It is *not* replicated and must **never** enter an event's hash —
categorically different from domain events. Same rule as `is_synced`.

---

## 8. P2P topology — discovery, auth, transitive convergence

**Discovery — who do I dial?** Deliberately *out of scope* for the protocol. The session
takes a `Socket`; *how* you obtained it (mDNS on a LAN, a rendezvous server, a BLE
advertisement, a hardcoded server URL) is a separate, pluggable layer — "give me a `Socket`
to peer X," nothing more. Near-term reality: the **server is a well-known peer** (hardcoded
URL); **device↔device on the same LAN** is the first genuine p2p case (mDNS → `makeNet`/WS).
**Do not build a DHT.** One alignment worth naming now: `filterKey` (the content-hash of a
canonical scope filter, §10) is exactly the shape of hypercore's *discovery key*
(`hash(publicKey)`, announced to the DHT so the rendezvous point never leaks the read
capability). If LAN discovery ever ships, a device announces "I replicate `filterKey` X"
(e.g. in an mDNS TXT record) without revealing what the filter contains — the rendezvous
key we would need already exists as a by-product of `Heads` bookkeeping.

**Auth at `Hello` — the gatekeeper moves, does not vanish.** Today's `SyncAuthMiddleware`
stops being RPC middleware and becomes a **`Hello`-acceptance policy**: when a session opens,
before any `Heads` flow, the receiving side validates the peer's identity **and the scope
they ask to replicate**. "May this peer replicate survey S?" is answered once, at handshake,
and bounds the entire session. Enforcement splits cleanly in two (§4.2, finding 1): the
granted filter set governs what I **announce** (`Heads`/`Have` only cover granted filters);
the session's **offered-set** governs what I **serve** (a `Want` must reference an id I have
revealed — anything else is `Bye(PROTOCOL_VIOLATION)`). This is *stronger* than per-RPC auth:
authorization is a property of the session, not re-litigated per message — and the per-`Want`
check is an O(1) set lookup, not a lineage query.

**Two guarantees, cleanly separated (the "three concerns the DAG keeps apart"):**

- **Auth-at-`Hello` governs what a peer may PULL** — confidentiality / scope. The server
  enforces strictly; device↔device negotiates a scope intersection (below).
- **Content-addressing governs what a peer may PUSH** — integrity. Every `Data` is
  self-verifying (`ContentAddressMismatch`), so a malicious peer cannot inject forged events;
  the worst it can do is *withhold* or *offer junk you reject*. No side is a trust root, and
  none needs to be.

**Transitive convergence (gossip) — free.** Because identity is content and `Have` announces
new tips, convergence is **transitive**: if A syncs to the server and B syncs to the server, B
gets A's events without ever meeting A. The server is a convergence *hub*, not a coordinator.
On a LAN, A→B directly then B→server means the server converges via B. **No special gossip
protocol** — the six messages already produce epidemic spread: every peer offers its heads to
every peer it meets, and content-addressing makes redundant offers free (membership check, no
transfer). Convergence composes across arbitrary topologies with zero coordination — the deep
pay-off of content-addressing for p2p.

**Guardrail — scope intersection.** When A (scoped to project P) meets B (scoped to survey
S ⊂ P), the session replicates only (S ∩ P)'s closure. `Hello` negotiates the **intersection**
of what each side will offer and wants — you never leak events outside the agreed scope, even
on transitive paths.

**Concurrent sessions — the cross-session inflight registry (deferred, named).** The
`maxOutstandingWants` window (§4.2) is *per-session*. The moment a device holds concurrent
sessions — server plus a LAN peer, exactly the topology above — both closure walks can
`Want` the same missing parent and fetch it twice. Hypercore solves this with replicator-level
inflight tracking shared across all peers (`Replicator._inflight`): before requesting a
block from *any* peer, check whether *some* session already has it inflight. Ours is the
same shape: a small **store-level inflight set of event ids**, consulted by every session's
walk driver before emitting a `Want`; on `Data`-insert or session close, the id is released
(a dropped session must not leak its inflight claims — release on scope exit, same
`acquireRelease` discipline as the session itself). Not needed while a device holds one
session at a time — build it with the first multi-session topology, not before. (Hypercore
also *adapts* its per-peer inflight window to transport quality; our negotiated static
`limits` are the v1 of that — an adaptive window is a future refinement, not a protocol
change, since `limits` are advertised caps, not promises.)

---

## 9. What dissolves, what survives, what's new

**Dissolves:**

- **`SyncRpc.ts` (`EventSyncRpcs`)** — `SubmitBatch`, `FetchEvent`, `FetchByFilter`,
  `IsProcessed` are all special cases of "open a session and let reconciliation run."
  `SubmitBatch` = a `once` session scoped to my pending chains. `FetchEvent`/`FetchByFilter`
  = a `once` session scoped to a filter. The request/response surface collapses into the six
  symmetric messages.
- **`Sender` / `Fetcher` context tags** — no more two-tag split. One session drives the
  `Socket` bidirectionally.
- **`SyncClient` submit/ack/retry machinery** — the `TrackedChain` state machine
  (`pending→submitting→acknowledged→failed`), per-chain retry schedule, `ChainAck`. Replaced
  by session state + `Have`/`Bye` convergence. Retry becomes *reconnect the session*, not
  *resubmit a chain*.
- **`getPendingChains` as a sync primitive** — the session computes heads-under-scope directly.
- **`EventChain.ts` — deleted entirely** (§4.1): `ChainId` brand, `EventChainSchema`,
  `PersistedEventSchema`, and the namespace utilities (`validateInternal`, external-backlink
  extraction — subsumed by staging + per-event hash verification). `chainId` was never
  persisted and both of its stated purposes (dedup, ACK correlation) were already vestigial.
  `SyncServer`'s chain-level validation goes with it.
- **`@effect/rpc` dependency** for sync.

**Survives (and is reused):**

- **`replicateFromRemote`'s verification** — the re-hash + `ContentAddressMismatch` check *is*
  the `Data` handler. Already built. (Its recursive parent-fetch inverts into the staging
  buffer's `Want` driver — §4.1.)
- **`LineageEventFilter` + `flat_ids` GIN index** — the scope / `Want`-derivation engine.
- **`subscribe(fromSeq, filters)`** — `live` mode's outbound driver.
- **`markEventsSynced` / `is_synced`** — softens to "offered to ≥1 peer" (per-peer, not
  global), survives as a cheap local hint for which local events to offer first.
- **`DraftEventChain`** — survives untouched; it was never a sync concept. Command-side
  construction ergonomics plus one atomic transactional append. (The similarly-named
  `EventChain` wire envelope is deleted — see dissolves and §4.1.)
- **Message payload schemas** — `EventIdSchema`, `LineageEventFilterWireSchema`, and
  `FetchEventResponseSchema` slimmed to the `WireEvent` hash-preimage shape (§4.1), reused
  inside the six protocol message schemas.

**New files (approximate):**

- `ReplicationSession.ts` — the object, lifecycle, both reconciliation fibers, the staging
  buffer (§4.1).
- `ReplicationProtocol.ts` — the six message schemas incl. `WireEvent` (replaces
  `SyncProtocol.ts`'s RPC types and `EventChain.ts`).
- `ReplicationServer.ts` — `SocketServer.run` accept loop: one session per accepted `Socket`;
  `Hello`-time auth gate (absorbs `SyncGatekeeper`/`SyncAuthMiddleware`).
- (later) `sync_peer_frontier` table + Level-1 resume logic.

---

## 10. Resolutions (open questions, decided 2026-08-03)

All resolved with the maintainer's support; each is a starting decision, revisitable if
evidence pushes back.

- **Framing over the byte `Socket` → RESOLVED: use `Ndjson.duplexSchema` (Effect-native,
  verified against `@effect/platform` 0.96).** The one-call primitive is
  `Socket.toChannel(socket).pipe(Ndjson.duplexSchema({ inputSchema, outputSchema }))` — it does
  **both** layers at once: newline-delimited framing (bytes ⇄ JSON values) *and* schema
  encode/decode (values ⇄ typed messages), yielding a typed duplex
  `Channel<Chunk<InMsg>, Chunk<OutMsg>>`. Ndjson is human-inspectable during bring-up;
  `MsgPack.duplexSchema` is the identically-shaped binary drop-in if payloads get hot — both
  live in `@effect/platform` itself. *Correction from an earlier draft:* `ChannelSchema.duplex`
  is **not** sufficient on its own — it only maps typed ⇄ *encoded values* and does no byte
  framing; it is the schema half that `Ndjson.duplexSchema` already composes in. The session's
  two fibers read/write typed messages, never raw bytes.

- **Backpressure → RESOLVED: protocol-level flow control, not a transport knob.**
  *Finding:* `Socket.currentSendQueueCapacity` exists as a FiberRef but is consumed by **zero**
  socket implementations at our installed versions (`@effect/platform` 0.96 /
  `platform-node-shared`) — the WebSocket writer calls `ws.send` directly, which buffers
  unboundedly. Relying on it would be relying on a vestigial export. Fortunately the protocol
  is *naturally windowed*: bulk `Data` flows only in response to `Want`, so the **receiver**
  bounds inflow by capping ids per `Want` batch and outstanding un-`Data`'d `Want`s (walk the
  closure one bounded layer at a time). `Have`/`Heads` announcements are tiny. So flow control
  is a session parameter (`maxOutstandingWants`), enforced where the demand originates —
  no dependency on transport buffering behavior.

- **Scope negotiation representation → RESOLVED: reuse `LineageEventFilterWireSchema`.** It
  already exists (built for the RPC `FetchByFilter` path) and round-trips a filter set; it
  becomes the `Hello.scope` payload verbatim. `filterKey` = a stable content-hash of the
  canonical filter (same `canonicalStringify` + sha256 machinery as `EventHash`), used to key
  `Heads`/frontier and the Level-1 `sync_peer_frontier` table.

- **Auth scope grammar → REVISED 2026-08-04 (the first resolution had a deadlock bug —
  §4.2, finding 1).** The `Hello`-time gate still grants a `LineageEventFilter` set, and that
  set still governs what a peer's `Heads`/`Have` may **announce**. But the original per-`Want`
  enforcement ("each `Want`ed id must `tracesTo` the granted scope") *denies out-of-scope
  ancestors* — e.g. the `actorAccountCreation` target of an in-scope event — deadlocking the
  closure walk. Per-`Want` enforcement is now the **offered-set rule**: a `Want` is authorized
  iff the id was revealed to this session (my sent `Heads`/`Have` ids + backlinks of my sent
  `Data`). O(1) session-local membership, no lineage query, composes with gossip.

- **Multiplexing multiple scopes over one socket → RESOLVED (deferred): one session = one
  socket = one negotiated scope.** Premature to mux now. But the investigation changed the
  *cost* of the deferred case: **there is no single protomux-equivalent primitive in Effect, yet
  the pieces compose into one in ~10 lines** — this is cheaper than "reimplement protomux."

  Effect primitive survey (what each is, and whether it multiplexes):
  - **`Mailbox<A,E>`** — an Effect-native async queue with completion/error signaling
    (`offer`/`take`/`end`/`done`/`fail`). *One* typed inbox — the per-channel building block a
    demuxer feeds, **not** the demuxer.
  - **`PubSub`** — broadcast fan-out (one publish → all subscribers). Not key-routed demux.
  - **`Stream.groupByKey(f)`** — splits one stream into sub-streams keyed by `f` (a `GroupBy`,
    drained via `GroupBy.evaluate`). **The closest native fit:**
    `inbound.groupByKey(m => m.channelId)` yields one sub-stream per channel — this *is*
    protomux's `(protocol, id)` routing, in one combinator.
  - **`Ndjson.duplexSchema`** — the layer *below* the mux: turns the byte `Socket` into a typed
    message duplex (the framing resolution above).
  - **`HttpMultiplex`** — routes *HTTP requests* by header/host. Unrelated (not a channel mux).

  So the protomux equivalent, if ever needed, is a composition, not a missing library:
  `Ndjson.duplexSchema` (typed framing) → `Stream.groupByKey(m => m.channelId)`
  (demux) → each group drains into its own `Mailbox` (per-channel inbox). You write only the
  routing key.

  Reference points (do **not** adopt as-is):
  - **protomux** (`.repos/protomux`, ~one file) — hypercore's muxer: channels paired by
    `(protocol, id)`, per-channel `onopen`/`onclose`/messages. The shape to mirror, not import.
  - **`@effect/rpc`** — multiplexes concurrent *requests* over one `Socket`, but that is
    request/response correlation (see §5.1), not a peer-symmetric channel mux. Reference, not
    drop-in.

  **Decision:** if a device ever needs many disjoint scopes to one peer simultaneously, build the
  `Ndjson.duplexSchema` + `groupByKey` + `Mailbox` composition above — *not* `@effect/rpc`. Until
  then, open a second `Socket` per scope: cheap, and keeps the "one socket, one scope" session
  invariant intact.

---

## 11. Revision (2026-08-06): unidirectional `ReplicationStream`s over a multiplexed connection

Asked: is bidirectionality necessary, or can it be an implementation detail — two
unidirectional streams internally sharing one duplex channel? Answer: the second, and
the split DISSOLVES two artifacts of the braided design. (§3's own text conceded the
usage was per-purpose sessions already: "sync to server = a session scoped to my
pending work; fetch = a session scoped to what I want to read" — two purposes, each
effectively one-way.)

**Artifact 1 — the two-phase Bye dance (§4.2 finding 3) existed only because
directions were braided.** "Both queues drained" is not locally observable for a
bidirectional session. Split the roles and termination IS locally observable: a sink
knows when it is satisfied (no outstanding Wants, announced heads resolved) and closes
its stream unilaterally; a live source never closes; the connection closes when no
streams remain. The protocol's subtlest termination problem evaporates.

**Artifact 2 — scope/mode negotiation intersections.** `granted = ownScope ∩
peerScope ∩ authGrant` and "live only if BOTH ask" forced one scope and one mode onto
two directions that rarely want the same thing (mobile: pull reference data LIVE, have
own work pulled ONCE). Per-stream: the sink states its scope, the source's gate
prunes, mode is a stream property. The intersections disappear.

**The two layers:**

```
CONNECTION (implementation substrate — one per socket)
  Hello once { peerId, protocolVersion, limits } + auth (challenge-response later)
  mux: frames tagged { stream, msg }; round-robin fairness (NOT HTTP/2 priority trees)
  Bye { reason }: connection-fatal only (VERSION_MISMATCH, AUTH_DENIED, SHUTDOWN,
                  PROTOCOL_VIOLATION escalation)
  optimizations: per-connection heads-cache; echo-suppression via receivedFrom
                 ("don't announce back to P what arrived from P")

REPLICATION STREAM (semantic unit — N per connection, UNIDIRECTIONAL, sink-initiated)
  Open { scope, mode: once|live } → source gate grants/prunes per filter
        (absent filter = denial — the atomic-snapshot denial semantics move here;
         T_identity staleness check runs per-Open)
  Heads / Want / Data / Have — today's shapes, tagged streamId; events source→sink,
        wants sink→source; offered-set rule PER STREAM
  Close { reason }: sink closes when satisfied; source closes on revoke
  staging stays PER STORE (cross-stream: a parent arriving on any stream settles
        events staged by another)
```

**API (lands exactly on the granular-sessions result — hardening doc §5.1):**

```ts
const conn = yield* store.connect(socket)                                 // Hello + auth once
const live = yield* conn.pull({ scope: currentSurvey, mode: "live" })     // own stats
const backfill = yield* conn.pull({ scope: olderWork, mode: "once" })     // own stats
// hub side, standing policy: on connection, pull the principal's granted scopes
```

**"Push" disappears as a protocol concept.** Connection direction, stream direction,
and initiation decouple: mobile dials the hub (NAT), and over that socket the hub
opens its own pull for the mobile's work while mobile opens pulls for reference data.
Everything is a pull; "push" = the other side's standing policy to pull from you when
you connect. Peer symmetry survives at the connection layer: either end may open
streams in either direction, subject to the gate.

**Costs, honestly:** full-mirror case (both directions, same scope) announces heads
twice — id-sized, cacheable at the connection layer. The mux is a small framing layer
with strong precedent: protomux (hypercore's channel mux — in `.repos/protomux`),
CouchDB replication (unidirectional source→target; bidirectional = two replications),
Git fetch/push. The unidirectional stream is the BETTER-precedented design; the
symmetric session was the less-precedented one.

**Correction (2026-08-07): "push disappears" was a slogan hiding three initiatives.**
Challenged: in broader hub-less p2p, push semantics = a peer HAS information and
WANTS to pass it on. Decomposed:

1. _Transfer of bytes_ — stays PULL, defended without hedging: no byte enters a store
   without a Want that store issued → sink sovereignty (nothing unsolicited to store
   or DoS with), natural backpressure (sink paces via maxOutstandingWants; push
   protocols bolt on separate consent+flow machinery), one stream machine. Even
   push-flavored systems retain recipient consent after transfer (Nostr relay
   policies); pull moves consent BEFORE the bytes — strictly better on field
   bandwidth.
2. _Announcement of availability_ — IS push, and never left: `Have` is unprompted,
   holder-initiated, fired on local append, nobody's reply (§5.1's own argument
   against RPC). This is the mature-protocol split — **push the digest, pull the
   content**: BitTorrent pushes HAVE broadcasts / pieces are requested; Bitswap
   gossips haves; Demers push-pull anti-entropy pushes digests. The broader-p2p
   intuition and the design agree at this layer.
3. _Proposal of a scope_ — the REAL gap in hub-less p2p: a sink can only pull scopes
   it can NAME. Content it can't name is covered (Heads/Have name content within a
   scope); a scope it doesn't know to ask about is not (mule case: B meets A carrying
   project-Y data; B not on Y). Three answers, by machinery cost:
   - **Self-lineage inbox (free, covers most):** new designations backlink YOUR
     UserAccountCreated; enrollment verdicts trace YOUR $StoreAnnounced — a standing
     pull of your own lineage is the universal bootstrap. "Push to you" = "something
     appeared in the lineage tracing to you," discovered by subscribing to yourself;
     new grants arrive there and seed new project pulls.
   - **Wildcard pull (covers the mule):** "everything your gate will give me" —
     supply-side selection moves entirely into the source's gate. No new messages.
   - **Optional connection-level `Advertise{scopes}`:** a gate-pruned CATALOG, not a
     transfer — supply-driven scope proposal that converts into pulls. We HAD this
     accidentally as old §4 `Hello.scope` advertisement, lost when scope moved into
     per-stream Open; if it returns, it returns as catalog-only.

   _Latency recovery without unsolicited push:_ `mode:"live"` IS A STANDING WANT
   ("everything that will ever appear in this scope") — so direct `Data` for new
   in-scope events on live streams (skip Have→Want round-trip, bounded by
   flow-control credits) is pre-authorized delivery against a subscription, not
   unsolicited transfer. Same optimization hypercore/Bitswap make.

   Refined claim actually signed: pull-only transfer; push-shaped announcement;
   scope proposal in both directions — demand-driven by naming (common case: grants +
   self-lineage make scopes nameable) or supply-driven by advertisement (optional,
   catalog-only).

**Mobile→hub upload, pull-only (worked example).** Who DIALS (mobile — NAT), who
OPENS a stream (either end), and which way EVENTS FLOW (per stream) are three
independent facts. Upload = the hub acting as sink over the mobile-dialed socket:
mobile connects → principal established → hub's standing policy
`onConnect(principal)` opens `conn.pull({ scope: grantsOf(principal), mode: "live" })`
— the SAME lineage query the gate runs to decide what to serve, reused as what to
pull (designated-project closures + self-lineage floor; registry backlinks guarantee
mobile-authored events fall inside them). Live: mobile's source side Have-announces
each new event, hub Wants it — continuous upload, no push message anywhere. Mobile's
own source-side gate is allow-hub-everything in observer's deployment.

**Transports under the stream model (restates §5/§6).** §5 carries over verbatim:
HTTP means UPGRADE (`HttpServerRequest.upgrade` → persistent duplex `Socket` in
place, same port as GraphQL; no long-poll Socket exists or should); WS/TCP/in-process
(`fromTransformStream`, also the BLE seam) all yield the same `Socket` →
`store.connect(socket)`. §6's degradation policy becomes PER-STREAM: `mode: "live"`
is the only thing that cares about transport longevity; a `once` pull completes over
any socket, even one torn down right after convergence — degraded HTTP =
once-on-a-schedule per tick, and the hub's standing policy runs its own once-pull on
the same short-lived connection, so upload degrades gracefully WITH download. Any
medium that can carry bytes for a few seconds can carry a full sync; lesser
transports cost only push latency.

**Supersessions:** §3's symmetric `ReplicationSession` (direction-emergent, two
fibers) → `ReplicationConnection` + N `ReplicationStream`s (sink machine:
reveal/want/stage/settle; source machine: grant/announce/serve — two SMALLER pure
state machines replacing one braided one). §4 `Hello` sheds scope/mode (move to
stream `Open`); `Bye(DRAINED)` half-close dies (per-stream `Close`); other four
message shapes carry over per-stream. §10's "one socket, one scope; second socket per
extra scope until muxing is needed" decision → muxing IS the model (the need arrived
via priority sync). All §4.1/§4.2 adversarial findings (staging, WireEvent,
offered-set, verify-before-stage) carry over unchanged, applied per-stream.
Implementation plan Task 5: the single `Ref<SessionState>` splits into per-stream
refs + thin connection state; two-phase-Bye transitions and their tests die.

---

## Appendix: hypercore reference (what we borrowed and what we dropped)

- **Borrowed:** the persistent per-peer object with an open→active→close lifecycle
  (`lib/replicator.js` `class Peer`); declarative interest that persists until retracted or
  the channel closes (`lib/wants.js` `LocalWants`/`RemoteWants`, `want`/`unwant`); symmetric
  protocol where `isInitiator` decides only *who dials*, not *who uploads/downloads*; a `sync`
  handshake advertising local state.
- **Dropped (content-addressing makes them unnecessary):** bitfields and `range` announcements
  (position-based; our have-set is the DAG itself); merkle proofs and signed core keys
  (`Data` is self-verifying by re-hash); persistent remote bitfields (Level 0 recomputes heads;
  Level 1 keeps a small frontier watermark instead).
- **Improved on:** hypercore does not persist remote knowledge across reconnects. Our Level 1
  `sync_peer_frontier` optionally does, making mobile reconnects incremental — an option the
  linear-log handshake's cheapness let hypercore skip, but which matters for our frequent-reconnect
  mobile clients.

### Prior-art check: Kademlia / BitTorrent (2026-08-04)

Kademlia is often misattributed as "the torrent sync protocol." It is the **discovery**
layer — a DHT routing lookups by XOR distance (BitTorrent's Mainline DHT, hypercore's
Hyperswarm/hyperdht). It never moves payload. The **sync** layer is the peer wire protocol
(BitTorrent: `have`/`bitfield`/`request`/`piece`; hypercore: the replicator) — and our six
messages already *are* that wheel, re-derived for a DAG: `Heads`≙`bitfield`, `Want`≙`request`,
`Data`≙`piece`, `Have`≙`have`. Our "discovery is out of scope; the session takes a `Socket`"
(§8) is the same layer split hypercore made — Kademlia is one pluggable implementation
*behind* that seam, mDNS another, a well-known server URL the degenerate case we ship first.

**Imported from this check:** the discovery-key pattern (`filterKey` as rendezvous — §8) and
cross-session inflight dedup (`Replicator._inflight` — §8).

**Deliberately not imported** — each solves a problem we structurally do not have:

| Mechanism | Problem it solves | Why we don't have it |
|---|---|---|
| XOR routing / k-buckets | locating strangers in a global overlay | we are a known fleet plus a hub |
| Hole punching (UDX/STUN-style) | NAT-to-NAT connectivity | the server doubles as relay |
| Tit-for-tat choking | free-rider incentives among adversaries | our fleet is cooperative by construction |
| Rarest-first scheduling | scarcity economics in a swarm | an always-on server hub kills scarcity |
| Endgame-mode duplicate requests | racing stragglers at the tail | the inverse of our inflight dedup; YAGNI |

### Appendix addendum: hypercore's security model (2026-08-10, verified in `.repos/hypercore`)

Asked: is hypercore's p2p security only multi-peer integrity checking, and does anything
defend the mesh? Answer: the DATA plane is secured absolutely, the NETWORK plane barely,
and an authorization/trust plane does not exist — near-zero overlap with where our
design carries weight.

**Data plane (all verified in source):**

1. **Origin-bound authenticity, not just integrity** — writer signs
   `(TREE, manifestHash, treeHash, length, fork)` (`lib/caps.js:32`); any peer's block
   verifies Merkle-chains-to-root AND root-signs-under-core-key. Untrusted relays free
   because SINGLE-WRITER bakes origin into the data type (we buy the same per-event via
   witnesses).
2. **Per-connection capability proofs** — replication handshake proves knowledge of the
   core key via `hash([REPLICATE_*, key], keyed by Noise handshakeHash)`
   (`lib/caps.js:22`): discovery-key lurkers cannot complete it; keying to the session's
   handshake hash kills cross-connection replay. Transport = Noise/secret-stream E2E.
3. **Equivocation: they shipped our §8.10 L1** — signatures cover the FORK counter;
   replicator tracks remoteFork (`lib/replicator.js:691`); two signed roots at the same
   (length, fork) = portable misbehavior proof; `lib/fully-remote-proof.js` makes proofs
   self-contained. Same design as our signed-Heads level: detection by cross-peer
   comparison of signed statements.
4. **Intelligibility plane** — `lib/default-encryption.js`: block encryption keys
   separate from replication keys; blind mirrors serve ciphertext.
5. **`lib/multisig.js` — write-side quorum**: m-of-n manifest signing of tree roots.
   Independently corroborates §8.9's classification: threshold attestation WITHOUT
   consensus (no ordering to agree on; conflicts are forks to detect). Their multisig
   manifests and our `witnessedBy(atLeast(k))` are the same object on opposite sides of
   the write.

**Network plane (hyperswarm/dht-rpc, not vendored):** classic Kademlia hardening only —
IP-bound node ids, BitTorrent-style write tokens, parallel disjoint lookups, long-lived
bucket preference. NO Sybil resistance (like every open DHT): eclipse of a keyspace
region, announcement censorship, and interest-metadata leakage (who wants which
discovery key) remain possible for a resourced adversary. Holepunch's practical
mitigations are TOPOLOGICAL (multiple bootstraps, direct connections, mDNS side-path) —
independently the same conclusion as our §8.10: against network-position attacks the
defense is PATH PLURALITY, not cryptography. Their cut vertices are DHT keyspace
regions; ours are hub stars.

**Absent entirely (= our territory):** authorization is binary-and-eternal (key = whole
core forever; no scoping/grants/revocation — no gate, no grammar); no domain trust
vocabulary (sources/graduated trust/discerning queries); writer-key compromise is total
below multisig/autobase; DoS discipline thin (timeouts + pause flags). Complementarity
is why borrowing has been clean.
