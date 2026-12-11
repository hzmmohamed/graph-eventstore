<!-- Saved verbatim from the review thread "Review R1-C: gaps, coverage and fit with the goals" (T3 delegate task 11f6ac86-1c42-4af0-a171-9934e0aa9c56). The thread's final message summarised and pointed to this file; the file's full text follows unchanged. -->

# Round 1, reviewer C: gaps and coverage

**Checkout:** `/home/hfahmi/work/oss/graph-eventstore`, branch `plan/integration`, commit `3a27a08`. Read only.
**Read in full:** `docs/decisions/*` (3 files), `docs/plans/2026-12-10-rebuild-todos.md`, the interface
evaluation §5–§7, the Alchemy comparison summary, §5–§7, `target-api.md` §3 and "does not settle",
`deployment-design-space.md` §13, `alchemy-integration.md` §4.3, §5 (amendments), L17, and every todo heading
and the relevant bodies of the seven studies (S, P, R, A, I, L, B). **Searched** all 22,161 lines of `docs/` for
each topic in the brief; a topic marked "absent" below returned no hit or only a passing sentence.

**Scale of what is planned:** 49 T + 3 E + 20 C + 10 V + 3 S (surfaces) + 12 S (storage) + 21 P + 7 R + 18 A +
17 I + 17 L + 16 B = **about 193 todos**, mostly M and L. At the plan's own sizes that is well over a year of
one-PR threads. The case for the library (queries, verified rules, generated surfaces, a one-command deploy)
sits behind roughly a hundred of them in the current order. That is the main coverage problem; most other
findings follow from it.

Severity: **blocker** = an implementation thread cannot be started or ordered correctly without it;
**major** = a goal is not reached or a costly rework is likely; **minor** = worth fixing, not on the critical path.

Counts: **4 blockers, 17 majors, 7 minors** (28 findings).

---

## Blockers

### C-01. No single plan: amendments live in seven studies, ids collide, there is no global DAG

**What is missing.** `rebuild-todos.md` is the only file a thread is told to start from ("Each can be started
from its own text plus the 'For every todo' block"), but it is stale against the studies merged after it:

- C01 still specifies `scopeRoot: true` and a home rule (`rebuild-todos.md:1051-1062`), while
  `dynamic-placement.md:945, 1025` and `alchemy-integration.md:649` declare C01, C06, C07, C17, C20 superseded
  and the owner has rejected fixed scopes. P01 is the todo that is supposed to edit the plan; it has not run, so a
  thread picking C01 today builds the rejected design.
- Decided rule 1 (`contract-rules.md` §1, "a missing parent is refused, on every store") is rewritten by P18
  ("Rule 1′: stubs and known ids"), pending owner question O4. Two todos (T18, P18) encode opposite rules.
- Decision 1 of `identity-and-access.md` says A06's sync-acceptance part "changes accordingly"; A06
  (`authorization.md:1001-1015`) still has `authorizeChain` and `asOf: "RECEIPT" | "OCCURRED"`, the question the
  decision removed.
- Scope notes for existing todos are spread over four tables (`rebuild-todos.md` second pass and 4.2.1 notes;
  `alchemy-integration.md` §5 "Amendments" for T, E, C, S, P, R, A, I, V; storage and blob studies add more).
  A thread reading T28 must find its additions in three documents.
- **Id collisions** that will confuse every brief: `B1…B37` are bugs and `B01…B16` are blob todos (B12 is both
  "stamped deletes resurrect" and "query prefetch"); `S01…S03` are surfaces and `S00…S11` are storage todos;
  `T1…T8` are topologies and `T01…T49` todos; `C02…C32` are authorization cases and `C01…C20` Cloudflare todos;
  `Q1…Q12` are reachability questions and will clash with any query-registry prefix; `S1…S8` are spikes.
- The only dependency picture (`rebuild-todos.md:1489-1534`) covers T todos only. Nothing orders V, S, P, R, A, I,
  L, B against each other or against T, so "one PR each, in order" has no order beyond wave 5.

**Where.** A new `docs/plans/master-plan.md` (or a rewrite of `rebuild-todos.md`), with the studies kept as
reasoning only.

**Proposal.** New todo **M00**, first in line:

- **Goal:** one authoritative backlog that every thread starts from.
- **Files:** new `docs/plans/backlog.md` (or `rebuild-todos.md` rewritten); `scripts/backlog-graph.ts` that parses
  `Depends on:` lines and renders one Mermaid DAG plus a cycle and dangling-reference check.
- **In scope:** every todo from all eight sets, each with its amendments folded into its own text (no "scope
  notes" tables left); superseded todos struck with a pointer; renamed prefixes so no two families share a letter
  (proposal: bugs `BUG-1…`, blob todos `BL01…`, storage `SC00…`, surfaces `SF01…`, Cloudflare `CF01…`,
  authorization cases `AC02…`, queries `Q01…`); a milestone column (see the roadmap at the end); a status column.
- **Out of scope:** changing any todo's substance beyond folding in amendments already written.
- **Depends on:** C-04's decision register (so superseded/decided states are known).
- **Done when:** the graph script reports no dangling id, no cycle, and every todo reachable from M00; `grep` of the
  studies for "Amendment"/"scope note" tables finds none that are not reflected; each study's todo section is
  replaced by a link.
- **Size:** M. **Risk:** low.

### C-02. The query registry, the central read concept, has no todos, and four designs of "position" diverge

**What is missing.** The owner's goal puts the query at the centre. The plan says only "after wave 5 the
evaluation's stage 2 (the query registry) can start" (`rebuild-todos.md:46`) and "What is deliberately not here:
the query registry" (`:1538`). The Alchemy comparison ranks it gap 4 with "Closed by: evaluation stage 2 (no
todos yet)". Yet S10, P10, A09, B12, V06, S03, L02, L08 and the target API all depend on it. The design exists only
in fragments: evaluation §5.1 (four needs: sources as data, deterministic fold, per-query frontier, provenance;
option B), `target-api.md` §3 (`Query.make`, `Fold.*`, `Materialize.*`, `Query.accelerate`), the comparison §3
(rules need a fold), placement §4.5 (commit tokens).

Worse, "where is this answer up to" is being designed four times, independently:
T26/T27 (an opaque `Position` per store), P06 (key-vector positions `(unit, epoch, position)` per key), P09 (commit
tokens, `Replica.await(token, keys)`), and the evaluation's per-query frontier ("a set of event ids the answer
includes"). T26 lists RouteLab's read-your-writes wait among its questions but not the query frontier; P06
depends on T26 but T26 does not know P06 exists. If T27 (XL, high risk, every store) lands before the query
frontier is designed, it is likely to be redone by P06.

**Where.** New `docs/decisions/2026-12-queries.md` and a todo family Q in the master plan.

**Proposal.** Pull the query design forward: Q01 must be written **before T26** so positions are designed once,
and Q02–Q05 run on the memory store in parallel with waves 3–4 (they need T22 and the current `subscribe`, not
wave 5). Todos:

**Q01. Design note: queries, frontiers and tokens.**
- **Goal:** one design for queries and for every "up to where" value in the library.
- **Files:** new `docs/decisions/2026-12-queries.md`; edits T26's scope to "implement the position part of
  Q01".
- **In scope:** `Query.make` shape (params schema, `sources(params) → Filter`, fold, result schema, optional
  `materialize`, `freshness`, `bound`); fold forms (`exists`, `count`, `list`, `reduce` with a total order
  `(occurredAt, id)`, `rows` through the intent algebra); what an answer carries (`value`, `frontier`, optional
  provenance, `pendingLocal` on devices); one token family covering store position (T26), commit token (P09),
  key vector (P06) and per-query frontier, with which is a refinement of which; read-your-writes semantics on one
  store and across replicas; the declared bound and what happens beyond it (refuse, warn, require
  materialisation); how a requirement is a query plus a verdict; how a sync selection is a query's sources;
  query versioning (fold fingerprint); RouteLab's `lineage.ts` shared folds as the worked example.
- **Out of scope:** code; composition/joins (option C).
- **Depends on:** T01. **Blocks:** T26, P06, P09, Q02+.
- **Done when:** owner accepts; every signature it adds or changes in T26/T27/P06/P09 is listed.
- **Size:** M. **Risk:** medium; needs the owner.

**Q02. `Query` and `Fold`, and the reference engine (one-shot).**
- **Goal:** `Queries.run(query, params)` over any store, the conformance oracle for everything faster.
- **Files:** new `src/query/Query.ts`, `Fold.ts`, `Engine.ts`; tests on the library fixture.
- **In scope:** `exists`, `count`, `list`, `reduce`; `rows` via `ModelTable` once T36 lands (stub until then);
  answer `{ value, frontier }`; deterministic order.
- **Out of scope:** live answers (Q03), caching (Q06), SQL (Q07).
- **Depends on:** Q01, T22. **Parallel with:** wave 3.
- **Done when:** "open loans for this book" answers on memory and Postgres stores; a law: the answer at frontier
  `f` equals the fold over `query(sources, { upTo: f })` for generated histories (uses V01 when present).
- **Size:** M. **Risk:** low.

**Q03. Live queries and read-your-writes.**
- **Goal:** `Queries.watch(query, params)` and `run(…, { after: token })`.
- **Files:** `src/query/Live.ts`; `CommandBuilder.ts` result (token from T32).
- **In scope:** incremental fold on `subscribe`; single-flight per (query, params); `after` waits by folding the
  missing tail itself, never by waiting on a projector; backpressure; teardown.
- **Depends on:** Q02, T32 (and T27 for opaque tokens; until then the sequence number behind a capability).
- **Done when:** a command's token passed to `run` always includes its events, on memory and Postgres; 1,000 live
  watchers of one query cost one subscription.
- **Size:** L. **Risk:** medium.

**Q04. Requirements are queries.**
- **Goal:** `Query.isEmpty/exists/count(…).refuseWith(Error)` used in `.require`; pinned filters = the query's
  sources.
- **Files:** `src/query/Requirement.ts`, `CommandBuilder.ts`, `Precondition.ts`.
- **Depends on:** Q02, T34. **Done when:** the example's `BookAlreadyLoaned` is a query; V05's conflict case passes
  with it.
- **Size:** M. **Risk:** low.

**Q05. A typed query registry and module composition.**
- **Goal:** `queries.add(q)` typed like T35's command registry, merged by R06/R07; consumed by S01.
- **Depends on:** Q02, T35. **Size:** M. **Risk:** medium (type cost; measure with T04/R05).

**Q06. Fold-state snapshots at a frontier.**
- **Goal:** a cold read does not replay all sources; "cache fold states at a frontier, never answers".
- **In scope:** a `FoldCache` port; memory and Postgres implementations; the declared bound enforced.
- **Depends on:** Q03. **Done when:** a 100,000-event scope's second cold read reads only the tail.
- **Size:** L. **Risk:** medium.

**Q07. Materialisation policies and the SQL accelerator.**
- **Goal:** `Materialize.lazy | warmOnActivity | alwaysWarm` and `Query.accelerate(Postgres.table(intents))`
  through the existing emitter; shadow reads.
- **Depends on:** Q06, T36–T38, T39. **Done when:** a query moves from lazy to materialised by changing only its
  policy, and a shadow-read law (table = fold) holds over generated histories.
- **Size:** L (split per policy if it grows). **Risk:** high.

**Q08. Projectors become queries.** See C-20 (RouteLab's projectors).

**Q09. Freshness per query.** See C-23.

### C-03. RouteLab's migration has no track, no canary and no production-data audit

**What is missing.** The plan excludes it: "RouteLab's migration. Each todo that breaks an import says so; the
migration itself is work in the RouteLab repository" (`rebuild-todos.md:1541`). The only migration todo, L17, is
a note about deleting stack glue after L05–L08. Meanwhile the plan contains changes that hit RouteLab's
production data, not only its imports:

- T18 refuses appends with missing parents, and "RouteLab data written with a missing parent exists in
  production" (T18 risk). Re-append and sync of those histories will fail.
- T06, T07, T09, T36, T40 change stored DDL, indexes, channel names, a sync side table, projector table shapes
  (tombstone columns), and setup-hash versions on the production table.
- Decision 4 (`identity-and-access.md`): "RouteLab decides per tag … because dropping a backlink changes that
  tag's ids" — an id change cascades to every descendant (see C-09).
- T22 changes read semantics of multi-filter queries (pooled lineage → explicit `or`), silently, unless call
  sites are found.
- T27 replaces the sequence number RouteLab's `x-required-event-seq` read-your-writes depends on.
- The registry has a cycle across seven groups (domains decision 3) that blocks modules (R06) for RouteLab.
- RouteLab's phones hold unsynced events in the KV store across app updates (see C-08).

There is also no mechanism that tells a library PR it has broken RouteLab: the library repo has no RouteLab
registry fixture, and RouteLab consumes the code how? (vendored copy, workspace link, or npm — not stated).

**Where.** New `docs/plans/routelab-migration.md` in the library repo (RouteLab-neutral wording: "the first
consumer") plus todos in the master plan; the execution PRs live in RouteLab.

**Proposal.**

**RL01. Consumption and the canary.**
- **Goal:** every library PR knows whether it breaks the first consumer.
- **Files:** new `fixtures/consumer/` holding a sanitised export of RouteLab's event registry and command
  definitions (names kept or mapped; payloads kept; no data); a CI job that type-checks and runs its command
  tests against HEAD; a written statement of how RouteLab consumes the library (recommendation: git dependency
  pinned to a tag until 0.1 on npm).
- **Depends on:** T02. **Done when:** a deliberately breaking change to `DraftEventChain` fails the canary job.
- **Size:** M. **Risk:** low (the 259-event registry also becomes the realistic type-cost fixture T04 and R05 lack).

**RL02. Production-data audit, read-only.**
- **Goal:** know before T18/T24/T06 land what production data the new rules reject.
- **Files:** `scripts/audit/` queries: events whose backlink parents are absent; rows that do not decode under the
  current registry; fractional or out-of-range `occurredAt`; events of deprecated tags written after deprecation;
  ids that do not re-hash; size of the `_sync_status` table.
- **Done when:** a report exists from a production snapshot, and each finding has a decided remedy (repair event,
  rewrite via C-09, or accept and document).
- **Size:** S. **Risk:** low (read-only; run by the owner).

**RL03. Migration checkpoints.** One RouteLab PR per checkpoint, each listing what breaks and the exact
replacement: after wave 2 (filters, chains, registry refusals), after wave 3 (positions, plain events, capability
layers; read-your-writes moves to tokens), after wave 4 (commands: `userData` → request context, requirements,
`execute` returns), after wave 5 (packages and entry points), after Q07/Q08 (projectors), after the sync
milestone (phones). Each checkpoint includes a DDL migration rehearsal on a production snapshot.
- **Done when:** each checkpoint's RouteLab PR is merged with production up; the library's changelog links it.
- **Size:** M per checkpoint. **Risk:** high at the wave-3 and sync checkpoints.

Make **T06, T07, T18, T36, T40** depend on RL02, and every breaking todo carry a "consumer impact" line that the
canary verifies.

### C-04. Owner decisions are scattered and many block the first thread of each study; several are buried in implementation todos

**What is missing.** There are three decision files. Pending owner decisions are spread over: deployment D1–D8
and spikes S1–S8 (`deployment-design-space.md` §13), placement O1–O15, authorization's open questions (A01),
authentication's (I01), blobs (B01), storage classes (S02, S11), Alchemy (L01), scopes (C01/C20, now superseded),
positions (T26). Each study's first todo is "record the decisions", so each study is blocked on the owner in a
different file. Several design decisions are hidden inside implementation todos where a thread would have to
make them alone:

| Todo | Decision buried in it |
|---|---|
| T22 | whether `not` ships in the first cut |
| T25 | null, missing field, numeric-string and date semantics for predicates, "choose one behaviour per case" |
| T30 | the typed-store form ("decide using T04's numbers") |
| T36 | the stored tombstone shape for every declared projection |
| T44 | `deviceId` → `origin`, push selectors as data, wire header names |
| T45 | keep or drop `effect-wide-event` "after checking its licence" |
| T47 | the LICENSE holder; the peer range |
| S01 (surfaces) | what is exposed by default and how refusals map onto HTTP status codes |
| P18 vs rule 1 | O4 (see C-01) |

**Where.** New `docs/decisions/README.md` as a register: id, question, options, recommendation, status, decided
on, blocks.

**Proposal.** Todo **D00**: the register, populated from all studies; each implementation todo above gets its
decision moved into the register and replaced by "per decision Dxx". Schedule one owner session per milestone to
clear the decisions that milestone needs (the roadmap below lists them). **Done when:** no todo in the master plan
contains "decide", "choose" or "owner" without a register id. **Size:** S. **Risk:** low; needs the owner.

---

## Majors

### C-05. The order delays the case; there is no release definition

**What is missing.** No document defines a first release. The interface evaluation says stages 0–4 "are the
publishable argument" and "need no database server and no cloud account", but the plan sequences all of waves 0–5
(49 T todos, including XL T27, three package splits and the Postgres/SQLite file splits) before stage 2 starts,
then queries, then surfaces, then deploy. V01–V04 are allowed in parallel; nothing else of the case is.

Waves 0–5 also contain work whose value is to RouteLab's current code rather than to the published library:
T09's SQLite fixes are largely rewritten by T18 and C04; T41/T42 file splits precede T44 package moves that
could do both at once; many todos keep deprecated aliases "for one release" for strangers who do not exist yet
(T17, T20, T29, T43 notes). Before a first public release the only consumer is RouteLab, which can pin.

**Where.** The master plan's milestone column; see "Release roadmap" below.

**Proposal.** Define milestone 0.1 as a vertical slice (roadmap below). Drop "keep an alias for one release"
from every todo before 0.1, replacing it with an entry in RouteLab's checkpoint list (C-03). Merge T41/T42 into
T44 (move straight into package folders). Mark T09's sequence-number and delivery fixes "RouteLab-only, skip if
SQLite append is rewritten by C04 first".

### C-06. Registry evolution across stores and devices, and version skew between phone and hub

**What is missing.** Read-time evolution exists (`revisePayload`, `addBacklink`, `deprecate`; T24 makes every
store upcast; V03 has an *evolution* law). What no document covers:

- **Skew.** A phone running an older registry pulls events of a tag or revision it does not know; a phone running
  a newer one pushes events the hub cannot decode. `module-map/06-sync.md:128`: "There is no protocol version
  field in any schema". L02 defines a registry fingerprint for deploys, but sync never exchanges one. T24 skips
  unknown-tag rows on read; whether a device must *keep* them (so they decode after the app updates and still
  sync onwards) is unstated.
- **Ordering rule.** Nothing says "the hub's registry must be a superset of every device's" or how a deploy
  enforces it.
- **Forward compatibility.** `revisePayload` gives old→new; what an old reader does with a new payload shape
  (unknown fields, a widened union) is undefined.
- **Evolution of commands and queries.** A command's input schema and a query's fold change too; generated
  clients (S01) on old phones call them.
- **Deprecation lifecycle.** `deprecate` refuses emission; a phone on an old app still emits; the hub then
  receives a "deprecated" tag. Accept (facts are facts, decision 1) or refuse?

**Where.** New `docs/decisions/2026-12-evolution-and-skew.md`.

**Proposal.** Todo **EV01** (design note, S, owner): registry fingerprint and revision index per tag; the
superset rule; devices store unknown tags encoded and re-decode after update; hub accepts deprecated tags from
devices whose fingerprint predates the deprecation; command/query versions and what a generated client sends.
**EV02** (M): fingerprint exchange in the sync handshake and refusal with `RegistryTooOld`/`RegistryTooNew`;
conformance cases for unknown-tag retention on every store. **EV03** (S): extend V03's evolution law to the
two-replica case (device on revision n, hub on n+1, both directions). Depends on T24, T12.

### C-07. The sync protocol is redesigned by five todo families with no spec and no version

**What is missing.** T12 changes the wire (adds `chainId`), S07 adds frames for storage classes, P08 is "Feed
protocol, version 1" with `Data/Have/Seal/Digest/Watermark`, P17 moves devices onto it, B09 adds blob frames,
I12 adds device-key challenges, C11 serves it from a Durable Object, T44 renames headers. Phones in the field
cannot all upgrade together, yet there is no protocol document, no version negotiation and no compatibility
window.

**Where.** New `docs/spec/sync-protocol.md` (normative), owned by one todo.

**Proposal.** **SP01** (M): write the protocol spec from today's wire, add a `protocolVersion` to the handshake
and a support window rule (hub supports N and N-1); every later todo that changes frames edits the spec and bumps
the version in the same PR. Make T12, S07, P08, B09, I12 depend on SP01. **Done when:** a recorded-traffic test
replays a v(N-1) client against a vN hub.

### C-08. Store format upgrades, especially phones holding unsynced events

**What is missing.** T06, T07, T09, C05, T36 and the setup gate (T40) each carry their own migration; there is
no shared migration mechanism or layout version for the event stores. Alchemy's `Graph.UnitLayout`/
`StoreSchema` (L07) stamp a layout version for deployed units only. The phone's KV store has no layout version
at all, and a phone with unsynced events that receives an OTA update with a new KV layout (T31 changes writes;
P18 adds stubs; S08 adds `series`) must upgrade in place or lose data. "Drain before upgrade" is not stated
anywhere either.

**Proposal.** **MG01** (M): one `StoreLayout` version per store (row/meta key), a migration runner shared by
the stores (Effect `Migrator` for SQL, a step list for KV), refusal to open a newer layout, a re-runnable
contract; T06/T07/T09/T36 add numbered migrations instead of ad hoc ones. **MG02** (M): KV layout migration
under unsynced data, with a test that writes 1,000 pending events on layout n, upgrades, and syncs them all.

### C-09. No tool to rewrite history when ids must change

**What is missing.** Content addressing means any change to hash inputs changes ids and cascades to all
descendants: dropping or renaming a backlink on a tag (decision 4 asks RouteLab to do exactly this), fixing
fractional `occurredAt`, repairing missing parents (C-03), erasing hashed personal data (C-10). Alchemy ships
"rewrites, compaction and crypto-shredding" (comparison summary, point 1). The library has `addBacklink` as a
read-time derivation only, and no write-time rewrite.

**Proposal.** **RW01** (design note, S): a rewrite is a new history plus an id map; old ids stay resolvable as
aliases (`EventAliased`, or a side table) so references outside the store (URLs, exports, other systems)
survive; devices receive the map through sync. **RW02** (L): `Rewrite.plan(store, transform)` → new chain set +
map, applied offline to a copy, verified by re-hashing and by a law "every query over the rewritten store equals
the query over the original mapped through the alias table" for queries not reading the changed fields. Depends
on T18, T29, Q02.

### C-10. Erasure of personal data in event payloads has no design

**What is missing.** Placement O8: "the library has no erasure story across stores today" (open).
Authentication's `eraseAccount` deletes the credential store only and says "full erasure of payload fields is"
left for later. Blob B15 covers sealed blobs. Event payloads — names, phone numbers, free text in questionnaire
answers — are part of the content address, copied to phones, materialised in projections, exported to archives.
This also constrains the **id format**: the history note referenced by `blob-storage.md:78` proposes
commitments in the hash. If that is the answer, it must be decided before the hash function and canonical form
are frozen for a public release (C-21), not after.

**Proposal.** **PD01** (design note, M, owner, before 0.1's id spec): a `Personal` schema annotation on payload
fields; sealed values (ciphertext + per-subject key, commitment in the hash); key destruction as erasure; how
projections, fold caches, archives, devices and blobs purge (tombstone feed); what an erased event looks like on
read. **PD02** (L): implement sealed fields on memory and Postgres with a law "after erasure, no store, cache or
projection returns the plaintext, and every id is unchanged". **PD03**: extend to devices and archives after the
sync milestone.

### C-11. No threat model; the "events are facts" decision leaves device submission unguarded

**What is missing.** No document has a threat model (zero hits for threat/tamper/malicious). Pieces exist:
content addressing makes replay idempotent; I11–I13 add device keys and detached signatures; A06/A09 cover what a
device receives. Decision 1 says sync "never re-authorizes stored events as if they were commands" and only
checks what a device may receive. Read literally, a compromised or buggy device may push well-formed events under
any anchor, including other tenants', and they become facts. Not covered either: resource exhaustion (huge
chains, unbounded parked children, deep closures), malicious payloads that pass schemas but break folds,
multi-tenant isolation on a shared Postgres table (tenancy is only lineage; nothing proves a query cannot cross
it), key compromise and rotation for device keys, timing of `occurredAt` claims (C-12).

**Proposal.** **SEC01** (design note, M): assets, actors, trust boundaries (device, hub, unit, projection,
surface), and for each threat the control and the todo that implements it. In it, separate **admission** from
**authorization**: the hub does not re-decide the act, but admits a chain only under anchors in the device's
standing at pairing or receipt (a structural check, not a command re-run), and refuses chains above size and
depth budgets. **SEC02** (M): admission gate and budgets on the hub, with laws "a device never lands an event
outside its standing" and "a parked set never exceeds its budget". **SEC03** (S): a tenancy law over generated
two-tenant histories for every query and surface. Fix A06's text to match decision 1 in the same PR as SEC01.

### C-12. Time and clocks have no policy

**What is missing.** `occurredAt` is in the hash, in whole milliseconds; it is the tie-break of stamped folds
(intents' last-writer-wins), the "as of occurrence" axis of authorization (A14), the window leaf of filters, and
the time axis of storage classes and retention. Devices' clocks are wrong; `Date.now()` is frozen in Workers
(`cloudflare.md:249`); RouteLab already needed an NTP package and a fractional-`occurredAt` repair. Nothing
says: whether the hub records receipt time and where (not in the hash); a maximum future skew; how folds that
order by `occurredAt` behave under skew (a wrong clock can win every last-writer-wins); what the explorer's
"logical time" maps to; which clock commands use (`Clock` service vs `DateTime.now`).

**Proposal.** **TM01** (design note, S): claimed time (`occurredAt`, device clock, hashed) vs recorded time (hub
receipt, stored, not hashed); a `Clock` port with an NTP-corrected implementation for devices; maximum accepted
future skew at the hub (refuse or flag); stamped folds tie-break documented with the skew caveat; a lint for folds
that use `occurredAt` as authority. **TM02** (M): store `recordedAt` on every store; a law over generated
histories with skewed device clocks for the library fixture's rules.

### C-13. No error model across the stack

**What is missing.** Many todos fix individual errors (T08 causes, T12 retryable, T15 classification, T24
`StoredPayloadUndecodable`, T34 violations, E03 transient), and the generated surfaces (S01/S02) must put errors on the
wire. No document lists the library's error tags, which are expected vs defects, which are retryable, which are
stable public API (and so semver-relevant), and how each maps onto RPC, HTTP status, MCP tool results and sync
verdicts.

**Proposal.** **ER01** (S, design note + generated table): an error catalogue by layer (definition, append,
read, command, sync, projection, surface), with `retryable`, `expected`, wire shape and HTTP status; T49's API
report includes error tags; S01/S02 derive mappings from it.

### C-14. "As general as Alchemy" without reactions or processes

**What is missing.** The comparison lists "No processes (policy, saga, schedule): deliberately out of scope"
(rank 9). Alchemy's package has `Policy`, `Saga`, scheduled commands and explores them. A general application
needs "when X happens, do Y" (send an email on `LoanOverdue`, close a case after a deadline). Without it the
claim is "as general as Alchemy's aggregates, minus processes", and RouteLab's wake/drain code shows the need.

The DAG makes a strong, cheap version possible: a reaction whose emitted events backlink the triggering event
and take its `occurredAt` hashes to the same ids on every retry and on every replica, so exactly-once append is
free.

**Proposal.** **RX01** (design note, S): `Reaction.make({ on: Filter | Query, run: command, idempotency: "by
content" })`; schedules as reactions to time-bucket events or a `Schedule` port; what is not offered (long sagas
with compensation) and why. **RX02** (L): implementation over `subscribe` with a durable cursor on memory and
Postgres; laws: duplicate delivery and reordering yield the same events (V02's orders). **RX03** (M): reactions in
V05's explorer. Milestone 0.2, not 0.1, but say so publicly in the comparison.

### C-15. No client bindings for live queries, and no offline UX contract

**What is missing.** The visible payoff of "the query is central and you never wait on catch-up" is a UI that
renders a live query including the user's own write immediately. No document mentions effect-atom or React
bindings (target API, evaluation and Alchemy docs: no hit beyond Alchemy's "Foldkit and Effect UI surfaces").
Offline UX is also unspecified: is an answer provisional (includes unsynced local events)? How many pending
events does it include? Was a request event (decision 1) later rejected?

**Proposal.** **UI01** (M): `graph-eventstore-atom`: `Query.atom(query, params)` backed by the in-process engine
(device/browser store) or by S03's `watch` over RPC; result type carries `frontier`, `pendingLocal`,
`lastSyncedAt`; a command atom that returns the token and makes dependent query atoms wait on it. Depends on Q03,
S01. **UI02** (S): offline UX guidance in the docs (provisional answers, request/approval pattern).

### C-16. The public case has no documentation plan beyond a README

**What is missing.** T48 rewrites READMEs and doc comments for the library-loans example; the comparison §6
lists what may be said publicly. There is no docs site, no "why entity-less" essay, no side-by-side of one domain
written in Alchemy's domain package and in this library (the single most convincing artefact for the stated
goal), no tutorial path, no generated API reference, no "from `npm install` to deployed" guide, no developer
tooling (a DAG/inspector view; placement O11 mentions "a placement report in the developer tools" that has no
todo; no `create-*` scaffolder; L16's CLI covers deploy without Alchemy only).

**Proposal.** **DOC01** (M): docs site skeleton (static, generated API reference from T49's reports, examples
type-checked in CI). **DOC02** (M): "The same library in both": the library fixture in Alchemy's domain package
(V10 already writes half of it) and in this library, with the verification reports side by side and honest
limits ("checked, not proved"). **DOC03** (M): getting started — install, define, command, query, test with
`Verify.model`, deploy — each step a page and a test. **DX01** (M): an inspector (CLI or small web page) that
renders a query's sources, the events it folded, and a counterexample DAG (V08 already makes Mermaid).

### C-17. No performance budgets or end-to-end benchmarks

**What is missing.** Benchmarks exist for type cost (T04, R05), storage (S00), the feed (`FeedLoad`), and spikes
in placement (E1–E5) and deployment (S3–S6). There is no budget for the numbers a newcomer asks first: append
latency and throughput per store, cold and warm query latency at a given source count, sync throughput per
device, phone start-up time with N events in the KV store (C17 measures this for Alchemy's host only), bundle
size per entry (C15 has a size budget for Workers only). The plan's "What is not here" excludes performance work.
No benchmark runs in CI to catch regressions from the big rewrites (T18, T23, T27).

**Proposal.** **PF01** (M): a `bench/` suite with these five numbers on memory, SQLite and Postgres, results
checked in, run nightly (non-blocking) with a regression threshold; numbers published in the docs. Run it before
T18 and after T27 so the rewrites are measured.

### C-18. Packaging, versioning and release policy are missing

**What is missing.** T47 gets `npm publish --dry-run` working and asks the owner for the LICENSE holder. Not
covered: version policy (0.x semantics, when 1.0), changesets or equivalent, release automation and provenance,
a deprecation policy (the "one release" aliases assume releases), npm name availability for the eight-plus
unscoped package names (`graph-eventstore-postgres`, `-projection-postgraphile`, `-alchemy`, …), Effect peer
policy across Effect 4 minors (T47 sets `^4.2.1`, but Effect 4 is moving fortnightly), Alchemy beta pinning (L04
has a canary), supported runtimes (Node versions, Bun, Deno, Hermes, workerd), and the licence of every
dependency (`effect-wide-event` is flagged in T45 only).

**Proposal.** **REL01** (S): release policy note (0.x until the query API settles; breaking changes only in
minors; changesets; npm provenance; supported runtimes table; peer ranges). **REL02** (S): reserve package names
on npm now. **REL03** (M): release workflow in CI with changesets and provenance, plus a licence check of the
dependency tree. Depends on T47.

### C-19. Todos too large or not independently verifiable

- **T27** (XL, high risk, all four stores): already says "split by store"; make it four todos now (contract +
  memory; Postgres; SQLite; KV), each with the old arguments kept until the last.
- **C07** (XL), **C10** (XL), **P16** (XL "split per binding") — split now; C07 and C06 are also superseded in
  substance (C-01).
- **T03** (L, "finding more divergences than listed is likely") — cap: pin today's behaviour and record new
  divergences in the analysis table; do not fix.
- **T48** (L) mixes a docs rewrite with a source sweep — split: sweep (S, grep-checked) and docs (M, DOC-family).
- **T36** changes stored table shapes of every declared projection *and* adds property tests *and* extends
  `ModelTable` — split the tombstone migration off (it is RouteLab-facing; see C-03).
- **V08** "prints the report of 3.5" — "done when" depends on a document's example rather than a test; restate as
  a snapshot test of the report on the fixture.
- **T26, C01, P01, A01, I01, B01, L01, S02** — "done when the owner accepts". Acceptable for notes, but they all
  sit on the critical path of separate studies; batch them through the register (C-04).
- **S01** ships commands now and "queries later": define S01 to take queries from Q05 from the start, or name the
  follow-up todo.

### C-20. Projector-to-query migration for RouteLab's projectors has no plan

**What is missing.** RouteLab runs 15 imperative and about 19 declared projectors read through PostGraphile, plus
runner views. The evaluation's stage 5 says production experience "returns as an implementation detail of a
policy"; `interface-redundancy.md` says four builders become "one concept after the query registry". T43/T45 move
the classic builders to a private `legacy` package. There is no todo that turns a declared projector into a query
with `Materialize.alwaysWarm` and a Postgres accelerator while keeping its table (and so its PostGraphile
schema) byte-compatible, and none for the imperative ones.

**Proposal.** **Q08** (L): `Projector.for(...)` becomes a thin constructor of a `Query` with `alwaysWarm` and
`accelerate(Postgres.table(...))`; the generated DDL and the PostGraphile smart tags (T37's layer) stay identical
(snapshot test against today's emitter output); one RouteLab declared projector migrated as the proof (via the
canary fixture). Imperative projectors: stated as staying on `legacy-projectors` until each is rewritten as a
query, with a per-projector list in RouteLab's migration plan. Depends on Q07, T37, RL01.

### C-21. The event id format is not specified as a public, frozen contract

**What is missing.** Ids are "the multibase base32 SHA-256 multihash of a canonical JSON form of (tag, payload,
occurredAt in whole ms, backlinks)" (module-map 01), pinned by golden tests. For a public library whose ids are
stored forever and computed on phones, hubs and Durable Objects, the canonical form must be a written
specification (number formatting, key order, unicode normalisation, how `Option`/`DateTime` encode, how optional
backlinks are omitted) with a version, so a second implementation (or a future Effect `Schema` encoding change)
cannot silently fork ids. Decisions in C-10 (commitments) and C-09 (aliases) also touch it.

**Proposal.** **ID01** (S): `docs/spec/event-id.md`, normative, with test vectors generated from the golden
tests; a canonical-form version in the multihash or in a registry-level setting; a test that encodes every
schema kind in the fixture registry and compares to the vectors. Before 0.1. Depends on PD01's decision.

---

## Minors

### C-22. Identical acts in one millisecond collapse into one event

`interface-evaluation.md:253` and `cloudflare.md:249` note it; no decision says whether that is intended
(idempotence) or a bug (two real loans of two copies by one member). Add to the register: either "commands may
add a nonce field by declaration" or "identical content is the same fact, documented". One law in V03 either way.

### C-23. The latency-requirement metric is not carried into the query world

Freshness is a projector concept today (`projector/Freshness.ts`, `.freshness()`), used by placement signals
(P04) and alarms (L15). Q01 should make `freshness` a query property and **Q09** (M) should emit one metric per
query, `lag / requirement`, with a health state, replacing per-projector freshness; plus OpenTelemetry attribute
conventions for spans across store, command, query, sync (today span prefixes are being renamed piecemeal in
T09, T44).

### C-24. Backups and restore are only planned for Durable Objects

C14 exports a scope's log to R2. Content addressing makes a universal format easy: ndjson segments imported
through the replicated insert, hash-checked. **BK01** (M): `Export`/`Import` for every store, with fold caches
and projections rebuilt rather than backed up, and a restore drill test (export → wipe → import → every query
equal). It also gives users a way off a store, which is part of the "run anywhere" case.

### C-25. Testing strategy gaps beyond the laws

Covered well: conformance, differential tests, laws, `Verify`. Not covered: a runtime matrix (Hermes for the KV
store, workerd via C12, Bun/Deno, two Postgres major versions); the consumer canary (C-03); fuzzing the sync
decoder with malformed frames (C-11); a long-running soak for the projector runtime. Add them to REL01's
supported-runtimes table with one CI job each.

### C-26. Cost model

Only placement mentions costs. For the Alchemy-style one-command deploy, a user wants the idle and per-event cost
of each target. L02's manifest and L03's `Budget` port could produce an estimate; add a docs page per target with
measured numbers from PF01 and the platform's price list (dated).

### C-27. Overbuilt or premature for a first release

- **Two Cloudflare paths** (SQLite in Durable Objects, C02–C10, and Alchemy `ObjectHost` key-value, C17/L10)
  plus Hyperdrive (C13). Pick one for the first serverless milestone; deployment D8 is the decision.
- **Placement** (21 todos) and **storage classes** (12) address scale RouteLab does not yet have (deployment
  §13.3 says Postgres has no pressure but observations). Keep P02 (conflict keys) and P09 (tokens) only insofar
  as Q01 needs them; the rest after 1.0 or on evidence from spike S1.
- **Authorization** stages beyond A01–A06 and **authentication** beyond I01–I05/I11–I12 (emailed codes, sessions
  as events, Yielded adapter) are product features for a later milestone.
- **Blob storage** (16) after the sync milestone.

### C-28. `module-restructure.html` and the effect-4.2 changelog are not linked from any plan

Minor housekeeping: the HTML file is the only visual of the package restructure; link it from the master plan
and check it agrees with T43–T45 after C-01.

---

## Release roadmap

Each milestone is a set of PRs from the master plan; a milestone ends with a tag, a changelog, a RouteLab
checkpoint (C-03) and the decisions it needs cleared (C-04).

### Milestone 0 — foundations (not published; now)

M00 (master plan), D00 (register), RL01 (canary), RL02 (production audit), Q01 (queries and tokens design),
ID01 + PD01 (id spec with the erasure decision), T02, T03, T04, T10, T11, T16, T17, T22, V01, V02.
**Decisions:** O4 (rule 1 vs stubs), filter `not`, predicate null semantics, id canonical form, commitments,
identical-acts, release policy.

### Milestone 0.1 — the case, on one machine (first public release)

*"Events and their relationships are the model; commands and queries are both defined by the events they read;
rules are checked over every legal order and under offline merge; one declaration serves a client and an agent."*

- **Core:** T18, T19 (no sync package yet), T20, T21, T23, T24, T25, T26/T27 (split, positions per Q01), T28,
  T29, T30, T05–T08 (Postgres correctness RouteLab needs).
- **Commands:** T32–T35 (requirements, typed registry, request context), ER01.
- **Queries:** Q02, Q03, Q04, Q05 (memory, SQLite, Postgres; no materialisation yet).
- **Rules:** V03, V04, V05, V06, V07 (merge over in-memory replicas, no transport needed), V08, V09. V07 is the
  headline nothing aggregate-based can say.
- **Surfaces:** S01, S02 (RPC, typed client, HTTP/OpenAPI, MCP) including queries; UI01 (atoms) on the in-process
  engine.
- **Packaging:** T43, T44 (core, memory, sqlite, postgres, testing only; sync stays unpublished), T46, T47, T48,
  T49, REL01–REL03.
- **Docs:** DOC01–DOC03, DOC02 the side-by-side with Alchemy, PF01 numbers.
- **Deploy (one target):** L01–L05 + C19: Postgres and a function on AWS with one command, the path RouteLab
  already runs. Cloudflare waits.

Not in 0.1: sync, KV store, projectors/materialisation, placement, storage classes, blobs, authz beyond the
request context, authentication, Cloudflare.

### Milestone 0.2 — offline

SP01 (protocol spec), EV01–EV03 (skew), MG01–MG02 (layouts, phone upgrades), T12–T14, T31, the sync and kv
packages, P17 if Q01 chose feeds, I11–I12 (device keys), SEC01–SEC03 (threat model, admission), TM01–TM02
(clocks), RX01–RX03 (reactions), UI01 over S03 `watch`, C-09 RW01–RW02 if RouteLab's decision-4 changes need it.
**RouteLab checkpoint:** the phone app on the published packages.

### Milestone 0.3 — materialised and serverless

T36–T40, E01–E03, T45, Q06–Q09 (fold caches, policies, projectors as queries, freshness per query), BK01, L06–L08,
one Cloudflare path (D8: SQLite C02–C06 + L09, or `ObjectHost` C17/L10), C12, C16/C18.
**RouteLab checkpoint:** the server's declared projectors as queries; drain and wake deleted from its stack
(L17).

### Milestone 0.4 — identity, access and personal data

A01–A11, I01–I10, I13, I15–I17, PD02–PD03, B01–B10, B15.

### Later, on evidence

Placement P03–P21, storage classes S03–S11, blob retention and previews (B11–B14, B16), A12–A18, I14, V10,
composable modules R06–R07 (after RouteLab's registry cycle is resolved), composition over queries (option C).
1.0 when the query API and the sync protocol have been stable for one minor release with RouteLab in production
on them.
