> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-02-content-addressed-merkle-dag-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Content-Addressed Event IDs — Merkle DAG Formalization & Implementation Plan

**Status:** done — content-addressed ids landed per memory and graph-eventstore code

> Concludes the exploration begun in
> [2026-07-15-content-addressable-event-ids.md](./2026-07-15-content-addressable-event-ids.md)
> (which raised the idea and deferred it as "marginal for a trusted client-server
> system"). Revisited on 2026-08-02 after studying the **hypercore** library
> (`.repos/hypercore`) — a single-writer, totally-ordered, merkle-*tree* log with
> verifiable sparse replication — and asking what survives translation to a
> content-addressed **DAG**. The p2p-sync "Revisit If" trigger from the prior doc
> is now the live motivation.

## Status: Implemented across all three stores (memory, SQLite, Postgres). Tests green. Postgres integration test pending a live-DB run.

**Progress log**
- 2026-08-02: Design validated; API contract implemented; memory store done; all
  non-integration tests migrated to the in-memory store (fresh-per-test).
  Committed `c666533e`.
- 2026-08-02: Postgres + SQLite store bodies migrated to `hashEvent` (Bucket 2
  complete). Typecheck/lint clean; memory suite 48/48. Committed `82bc3759`.
- 2026-08-02: Doc marked as-built. Committed `78b8d66c`.
- 2026-08-03: `EventRegistry.eventId()` / `liveEventNode()` reconciled with the
  content-address shape (they validated `S.UUID`, silently rejecting content
  addresses at decode — blocking `@routelab/commands`). Introduced unbranded
  `EventIdString` to avoid a double `Brand<"EventId"> & Brand<Tag>`; `eventId(tag)`
  now yields `EventIdBrand<Tag>`. `commands` typechecks. Committed `a2547981`.

---

## 1. The formalization

Define an event as:

```
e = (tag, payload, occurredAt, backlinks)
backlinks : Key → EventId          (named, typed references — each an EventId)
id(e) = H(tag ‖ canonical(payload) ‖ occurredAt ‖ sorted(backlinks))
```

Because every value in `backlinks` is itself the `id(·)` of a parent event,
`id(e)` transitively commits to `e`'s entire causal history. This is the
definition of a **Merkle DAG**: a node's name is the hash of its content
*including the names of its children*. IPFS, Git, and Dat are all this; the only
variation is the child-edge shape (ours: named, typed backlinks).

### What it buys

1. **The ID is a proof, not just a name.** Two stores agreeing on `id(e)` are
   *mathematically guaranteed* to agree on `e` and on its whole transitive
   backlink closure. Any divergence anywhere in the ancestry changes `id(e)`.
2. **Integrity is self-authenticating and needs no signer.** `id(e)` alone proves
   the content is intact. It says nothing about *who* authored it — that is a
   separate concern (see §3).
3. **Deterministic across stores.** Same content ⇒ same ID in Postgres, SQLite,
   and memory. IDs are *derived*, not *allocated*.

### Contrast with hypercore (the study that motivated this)

|                         | Hypercore                                  | RouteLab Merkle DAG                              |
|-------------------------|--------------------------------------------|-------------------------------------------------|
| Structure               | flat, totally-ordered log                  | DAG of causal references                        |
| What is merkle-ized     | *positions* in a total order               | *causal references* (content)                   |
| A proof answers         | "is this the block at index 42?"           | "is this event, with these parents, intact?"    |
| Identity                | (core key) + (position)                    | H(content + parent hashes)                      |
| Writer distinctness     | signer pubkey in manifest → distinct keys  | must come from content (§3)                      |
| Two identical items     | always distinct (different positions)      | **same** — convergence (§2)                      |
| Multi-writer            | punted to Autobase (a layer above)         | native                                          |
| Application query       | **none** — needs a separate Hyperbee index | **the backlinks ARE the index** (LineageEventFilter) |

The key lesson from hypercore: its "sparse replication" is sparse over an
*integer block-index address space* and has **zero** application-level query
capability. To answer "which blocks are relevant to entity X" it must maintain a
*separate* B-tree core (Hyperbee) mapping `entity → block indices`. In our DAG,
**the index is the data** — backlinks already are the `entity → related-events`
map, traversable via `LineageEventFilter`. So what we borrow from hypercore is
**not** the query model (ours is strictly richer) but the *verifiable-sparse-fetch
substrate*: the ability to hand a peer a fragment of the graph and have them
cryptographically verify each event belongs to the whole without holding the
whole. Content addressing gives a DAG the local-fragment-verifiability that
hypercore's signed merkle tree gives a list.

---

## 2. The semantic theorem — collision is convergence, not dedup

**In a correctly-modeled event-sourced domain, content-collision is not a failure
mode — it is a proof of the same fact.**

Two devices producing bit-identical event closures have not created two things
that need deduping. They have independently *witnessed the same fact about the
world*, and "witnessing the same fact" is indistinguishable from "one witnessing
then syncing to the other" — and it *should* be. The DAG collapsing them to one
ID is not the store noticing a duplicate; it is the store correctly refusing to
represent one fact as two. This is **convergence**, a stronger property than the
trusted-system optimization called dedup.

In practice, collisions are near-impossible because constitutive backlinks thread
per-writer lineage through the closure — but even in the pathological
fully-identical case the model is still correct. The mechanism and the semantics
agree. That agreement is what "expressing the domain correctly as events" means.

### No nonce

A per-writer nonce (folded into the hash to force distinctness) was considered and
**rejected**. A nonce says "these differ" but cannot say *why* — useless in event
sourcing, where the *why* is the point. If two events are genuinely distinct, the
distinction must live in `payload` or `backlinks` (a finer `occurredAt`, an
observer backlink, a sequence-within-survey) — queryable and meaningful — never in
opaque entropy. **A collision-prone event is a modeling smell** (an
under-specified event); the fix is to enrich the event, not to inject a nonce.

Hypercore's per-writer element is *not* a nonce: it is the signer's public key in
the core manifest, which namespaces one writer's log from another's *because
hypercore abandoned content-addressing at the block level* (identity = core +
position). We chose content-addressing, so we accept its dual: convergence for
identical facts, and the obligation to model genuinely-distinct events as distinct.

---

## 3. Authorship is a selective, in-hash backlink — not a store-wide layer

The single question that decides whether authorship enters the hash:
**"is the author part of this fact?"**

- **OBSERVATION events** (`VehicleDeparted` describes the *vehicle*): the author is
  incidental. Authorship **must be excluded** from the hash — otherwise two
  observers of the same departure produce different IDs and convergence shatters
  *exactly where independent corroboration is most valuable*. → **no**
  `actorAccountCreation` backlink.
- **ACTOR events** (`SurveyStarted` is partly "who started it"): the author is part
  of the fact, belongs in the closure, therefore in the hash, therefore correctly
  yields different IDs per actor. → **has** `actorAccountCreation` backlink.

This retroactively gives a **structural** justification to the ACTOR/OBSERVATION
split already implemented in Batch 1 (174 ACTOR events carry
`actorAccountCreation`; ~75 OBSERVATION events do not — see design-index line 112
and `2026-07-05-survey-assignment-relationship-modeling.md`). What was a modeling
taste ("the recorder is incidental") is now a requirement of the identity scheme.

### Three concerns hypercore fuses, the DAG keeps separate

| Concern                         | Mechanism                                             | In the hash? |
|---------------------------------|------------------------------------------------------|--------------|
| Integrity                       | the content hash `id(e)`                              | is the hash  |
| Authorship-as-fact              | selective `actorAccountCreation` backlink            | yes (ACTOR only) |
| Authenticity-of-transmission    | *future* per-writer signature over `id(e)` (for p2p) | no — orthogonal |

Hypercore fuses all three into one signed core key because it is single-writer.
A multi-writer DAG *wants* them separated, and content-addressing lets us keep
them so.

---

## 4. The API contract (implemented 2026-08-02)

All changes are in `packages/graph-eventstore/src`. No backwards compatibility —
there is no production data.

### 4.1 `EventHash.ts` (new) — the single identity primitive

- `hashEvent({ tag, payload, occurredAt, backlinks }) → EventIdBrand<Tag>` — pure,
  deterministic. `payload` must already be in **canonical form** (encoded through
  the event's Schema at the call site; see §5). Internals: sorted-key canonical
  JSON → `sha256` (`@noble/hashes/sha2.js`, already a dep) → sha2-256 multihash
  prefix (`0x12 0x20`) → RFC-4648 lowercase base32, no padding → multibase `b`
  prefix. Base32 + multihash encoding is **owned code** (~20 lines), not a
  transitive dep, so the exact same encoder runs on server, browser, and React
  Native — byte-identical IDs everywhere.
- `EventIdSchema` = `S.String.pipe(S.pattern(/^b[a-z2-7]+$/), S.brand("EventId"))`;
  `EventId = Schema.Type<typeof EventIdSchema>`.
- **Boundary bridge**: `toWireEventId` / `toWireBacklinks` / `toWireEventIds` /
  `fromWireEventId` — the explicit, named conversions between the internal
  tag-branded id and the wire/validation `EventId` (see §4.4).

### 4.2 `GraphEventStoreClient.ts`

- New `ContentAddressMismatch` tagged error (`{ requested, computed }`).
- `replicateFromRemote` return type gains `| ContentAddressMismatch` (in both the
  `EventStore` tag and the `EventStoreWriter` subset). The remote is untrusted:
  the fetched event's content is re-hashed and must equal the requested id, else
  the call fails and nothing is stored.
- `AppendResult` doc now states the cross-store determinism contract.

### 4.3 `SyncProtocol.ts`

- The **8 event-id wire sites** now use `EventIdSchema`: `FetchEventRequest.eventId`,
  `FetchEventResponse.{id, backlinks values, flatIds}`, `MissingParentError.{eventId,
  missingParentId}`, `ChainValidationError.eventId`, `EventNotFoundInRemoteError.eventId`.
- The **7 chain-id sites** (`chainId`, `dependsOnChainId`) remain `S.UUID` — chain
  ids are transport-level grouping, **not** content-addressed.

### 4.4 The brand decision (idiomatic Effect)

`EventId` (validation-witness, `Brand<"EventId">`, wire/persistence — "a string
that passed the multibase shape check, tag unknown") and `EventIdBrand<Tag>`
(domain phantom, `Brand<Tag>`, internal graph — "an id known to name a tag-`T`
event") are **deliberately distinct**. Effect keeps validation-witness brands
separate from domain phantom-brands. Conversion happens **only at the sync
boundary** via the named bridge helpers — the same place that *learns* an id's tag
(`getByIdAndTag`, backlink resolution) is where the tag-brand is *earned*. The
compiler refusing to conflate the two is the feature.

---

## 5. Implementation — as built

### Bucket 1 — Wire-boundary conversions ✅

Applied the bridge helpers at every response-construction site so internal
tag-branded ids widen to the wire `EventId`: `SyncServer.ts` (`fetchEvent`,
list/batch builders, `insertReplicatedEvent` flatIds), `SyncRpcServer`,
`SyncProtocol` error constructors, and the SQLite/Postgres `getPendingChains`
builders. `SyncRpc.ts` `FetchEvent.eventId` and `EventChain.ts`
`PersistedEventSchema` (id/backlinks/flatIds) were also switched to
`EventIdSchema` — the latter was a latent miss surfaced by a failing sync test
(a real content-address backlink no longer decoded as `S.UUID`).

### Bucket 2 — The identity change ✅ (all three stores)

Done in order Memory → SQLite → Postgres. Each store's append now:

1. **Derives ids via `hashEvent` in the single topological resolution pass** —
   `generateIds`/`makeUuid7` removed from the event path (retained only for
   `chainId`, transport-level grouping). A child's backlinks resolve to earlier
   nodes' already-computed hashes, so each id is fully determined the moment its
   backlinks are resolved.
2. **Canonicalizes the payload up front** via `Reg.events[tag].payload`'s Schema
   encoder — moved *ahead* of the resolution loop (and, for SQLite/Postgres, ahead
   of the insert transaction) so the hashed bytes equal the stored bytes.
   Consequence: the now-unreachable `catchTag("ParseError")` in the SQLite/Postgres
   append pipes was removed (encoding failures now surface as `ChainExecutionError`
   before the transaction).
3. **`occurredAt` resolved once** (`occurredAt ?? now`) and reused for both the
   hash and the stored row, so they never diverge.
4. **Row-decode schemas branded.** SQLite/Postgres `EntrySql` (and Postgres
   `NotifyPayload`) use `EventIdSchema` for id/backlinks/flat_ids; downstream
   `getPendingChains` simplified since the decoder now yields branded ids directly.
5. **`id` column.** SQLite was already `TEXT`. Postgres `UUID → TEXT` (clean DDL
   change, no prod data). JSONB `backlinks`/`flat_ids` and the `flat_ids` GIN index
   are unchanged — string arrays work with `@>` identically.
6. **Verify-on-replicate.** Memory and SQLite `replicateFromRemote` recompute
   `hashEvent` from the fetched content and fail with `ContentAddressMismatch` on
   mismatch (idiomatic `Effect.catchTags` for the remaining error mapping). The
   server-side **Postgres** store does not support `replicateFromRemote` (it is the
   authority), so no verification there.

### Test migration (this pass)

All non-integration tests moved to the **in-memory** store, **fresh-per-test**
(`Effect.provide(makeMemoryLayer())` per `it.effect`, replacing shared `it.layer`
blocks). Rationale is itself a consequence of the design: under content-addressing,
re-seeding identical data across tests **converges** to the same ids, so a shared
store silently dedups the second seed — a fresh store per test keeps each hermetic.
`PostgresGraphEventStore.test.ts` stays Postgres-backed (its purpose is the Postgres
impl); `CommandBuilder` moved to a memory `MemoryTestLayer` in `fixtures.ts`.

**Bug found and fixed by the migration:** the commutativity tests built "divergent"
graphs from structurally-identical empty-payload events (two empty `Org`s → same
hash → converge), which collapsed the intended divergence so no violation was
detected. Fixed at the source by giving divergent branches genuinely-distinct
content (`name` discriminators) — exactly the "enrich the event, don't add a nonce"
principle from §2. This was also the **first-ever** coverage of the memory store's
commutativity enforcement (previously Postgres-only), which works correctly.

### Verification

Typecheck 0 errors, lint 0 issues, memory suite **48/48**. SQLite verified with a
throwaway smoke test (append produces multibase ids; `getById` round-trips), then
removed. **Pending:** a live-DB run of `PostgresGraphEventStore.test.ts` — it
requires recreating any pre-existing `test_events` table (old `id UUID` column) so
the `id TEXT` DDL applies.

### Downstream (`@routelab/commands` and consumers)

`EventRegistry.eventId(tag)` and `liveEventNode(tag)` — the schemas command inputs
use to reference event IDs — were built on `S.UUID` and would `ParseError` on a
content address at decode. Now built on the unbranded `EventIdString`, so
`eventId(tag)` yields a single `EventIdBrand<Tag>` (not a double
`Brand<"EventId"> & Brand<Tag>`, which broke assignability to what command
payloads/preconditions expect). `LineageEventFilterWireSchema.tracesTo` values
(ancestor ids) also switched UUID → EventId. `@routelab/commands` typechecks.

**Pending downstream verification:** run the `@routelab/commands` test suite
against a freshly-built `graph-eventstore` `dist` (its consumers import from
`dist`, so a rebuild is needed before the runtime path is exercised there).

### Not yet done

- A live-DB run of `PostgresGraphEventStore.test.ts` (recreate the `test_events`
  table — old `id UUID` column — so the `id TEXT` DDL applies).

### Out of scope (future)

- Per-writer **signatures** over `id(e)` for trustless p2p (authenticity, §3) — a
  separate edge, never fused into identity.
- **Fragment/sub-DAG proofs** for verifiable sparse replication (the deeper
  hypercore lesson): shipping a peer a frontier of a sub-DAG + the closure it
  needs to verify, analogous to hypercore's sibling-hash tree proof but over
  backlink ancestry.

---

## 6. Related memory / docs

- `domain_content_addressing_convergence` (memory) — the theorem, distilled.
- `project_actor_vs_observation_events` (memory) — the split this now justifies.
- `2026-07-15-content-addressable-event-ids.md` — the deferral this supersedes.
- `2026-07-15-in-memory-graph-eventstore-design.md` — the memory store this touches.
