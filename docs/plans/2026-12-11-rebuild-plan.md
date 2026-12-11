# graph-eventstore: the rebuild plan

**Date:** 2026-12-11. **Status:** the one plan every implementation thread starts from (review round 1, finding
C-01; owner decisions in `../decisions/2026-12-review-round-1.md`). It replaces the index, waves, scope-note tables
and dependency picture of [`2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) and the todo lists inside
each architecture study. **Where this plan and a todo's detailed body differ, this plan wins**: ids, milestone,
dependencies, size, and the review-round-1 notes and amendments listed under each todo. Bodies stay where they were
written (the "Detail" link) and hold files, scope and "done when".

Words follow [`../decisions/2026-12-domains-and-vocabulary.md`](../decisions/2026-12-domains-and-vocabulary.md);
open owner decisions are `DR-…` ids in [`../decisions/README.md`](../decisions/README.md). The package layout's one
picture is [`../architecture/module-restructure.html`](../architecture/module-restructure.html) (T44a updates it).

## For every todo

- **Repository:** `~/work/oss/graph-eventstore`, a pnpm workspace. The library is `packages/graph-eventstore`
  (source in `src/`, tests in `src/test/`); its sibling is `packages/json-logic-effect`. Effect 4 (`effect` and
  `@effect/sql-pg` 4.2.1; what changed from 4.1.1 is in
  [`../architecture/effect-4.2-changelog.md`](../architecture/effect-4.2-changelog.md)).
- **Checks:** in `packages/graph-eventstore`: `pnpm typecheck` and `pnpm test`. Until T02 lands, six test files
  need a Postgres at `localhost:5432/routelab`; after it, set `GES_PG_URL` to run them. Do not install or download
  anything without saying so.
- **Read first:** this plan's entry (its notes and amendments), then the detailed body it links, then the module-map
  file and analysis section the body names. Line references move; verify each against the code.
- **Rules:** change only what the todo names. A behaviour change comes with a test that fails before it. A todo
  that changes the store contract changes every store in the milestone and the contract tests in the same pull
  request. A todo that needs an owner decision cites its `DR-…` id and does not decide it alone. A todo that
  changes the sync wire edits `docs/spec/sync-protocol.md` (after SP01). A todo that changes stored structure adds
  a numbered migration (after MG01). Before 0.1 no compatibility aliases are kept: breaking changes go into
  RouteLab's checkpoint list (`routelab-migration.md`) instead. Short names: PG, SQ, KV, Mem, GESC as in the
  detailed bodies.
- **Sizes:** S = under a day; M = one to three days; L = three to five days; XL = more than a week, which this plan
  splits (no XL remains). One todo is one thread and one pull request.
- **Upkeep:** a pull request that finishes, splits or adds a todo updates this file in the same pull request.

## Milestones

| Milestone | What ships | Todos |
|---|---|---|
| **0.1** the case, on one machine | the store contract on memory, SQLite and Postgres; queries without materialisation; `Verify` with rules under merge; generated RPC, HTTP and MCP; docs with the side-by-side; AWS Postgres and a function through Alchemy | 84 |
| **0.2** sync and phones | the key-value store, sync with a versioned protocol, admission by authoring class, skew and layout upgrades, the actor and its authentication port, client atoms | 29 |
| **0.3** materialisation and serverless | the intent algebra, projectors as queries, fold caches, the drain and wake, reactions, backups, one Durable Object unit | 44 |
| **0.4** identity, access and personal data | relations, permissions and the policy; identity facts, credentials, devices, sign-in; personal fields and erasure | 31 |
| **later**, on evidence | placement, storage classes, blobs, domain modules, boxed notes | 55 |

Each milestone ends with a tag, a changelog, its RouteLab checkpoint and the decisions it needed cleared. Within a
milestone the tables list todos in an order that respects every dependency (computed from the "Depends on" column;
a todo may start as soon as its dependencies are merged, so many run in parallel).

## Milestone 0.1: the case, on one machine

Decisions to clear at the start: DR-01 to DR-14 (`../decisions/README.md`). The first threads, all startable now: Q01, PD01, ID01, RL02, T02, T04, T05, T08, T10, T11, T16, T32, T49, R01.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| Q01 | Owner accepts the query design, which also settles positions (absorbs T26) | T01; DR-07 | S |
| PD01 | Owner accepts the personal-data design | DR-08 | S |
| RL02 | Read-only audit of production data against the new rules (run by the owner) | — | S |
| T02 | Make `pnpm test` self-contained (`GES_PG_URL`) | — | S |
| T03 | One conformance suite driven by capabilities, pinning today's behaviour | T01, T02 | L |
| T04 | Type-cost benchmark for the registry, at realistic size and with the rebuild's type features | — | M |
| R05 | Composition in the type-cost benchmark | T04 | M |
| MG01 | One layout version per store and one migration runner | T02 | M |
| T05 | Postgres: stop running every query twice | — | S |
| T06 | Postgres: every owned object named per table; payload indexes an option | MG01, RL02 | M |
| T07 | Postgres: the sync side table is opt-in | MG01, RL02 | M |
| T08 | Postgres: smaller defects, and the event-cache resolver as `SqlResolver` | — | M |
| E01 | Batch the backlink-migration side table, and bound its cache | T08 | S |
| T09 | SQLite: delivery, sequence numbers, cache, parameters | MG01 | M |
| T10 | Chains: `provide`, `compose`, `concatAllScoped`, typed decode failures | — | M |
| T11 | Registry: refuse bad definitions, real `seal`, `group` → `domain`, delete what nothing reads | — | M |
| T16 | Sync ports leave the files the stores import (break the type cycle) | — | S |
| T17 | The registry stops importing a service | T11 | M |
| T22 | Filter combinators, role paths and their reference matcher | T01, T03; DR-01, DR-06 | S |
| T23 | One SQL filter compiler per SQL store, following the rule | T22, T05, T09 | L |
| T25 | One predicate language with one semantics in three engines | T23; DR-02 | L |
| T32 | A command returns what it created (ids and a commit token) | — | M |
| T33 | Request context replaces `userData`; the `Actor` service | T32 | M |
| T34 | Command execution: all violations, reads in the context, optional retry | T33 | M |
| T35 | An immutable, typed command registry; "requirement" everywhere | T34, T04 | L |
| R04 | `.require` accepts a requirement of another registry | T35 | S |
| T49 | An API report per package, including the error catalogue | — | S |
| Q02 | `Query` and `Fold`, and the reference engine (one-shot) | Q01, T22 | M |
| Q04 | Requirements are queries | Q02, T34 | M |
| Q05 | A typed query registry, mergeable with modules | Q02, T35 | M |
| V01 | History generator from the registry | T03, T11 | L |
| V02 | Linear extensions: enumerate, sample, reduce to one swap | V01 | M |
| V04 | Order-independence as a user-facing law (query folds first) | V02 | M |
| P03 | `Footprint`: watch shapes and free tags from the command registry (the one owner) | T35, V01 | M |
| R01 | The domain map | T11 | S |
| R02 | The domain lint and its baseline | R01 | S |
| R03 | Guide: one file per domain on today's API | R01 | S |
| U01 | `Api`: an exposed subset of commands and queries, an RPC group and a typed client | T32–T35, Q05; DR-10 | L |
| ER01 | The error catalogue, generated, with wire mappings | T49; DR-14 | S |
| PF01 | Benchmarks: append, query, sync, start-up, bundle size, with budgets | T02 | M |
| REL01 | Release policy: versions, changesets, provenance, runtimes, peers | DR-11 | S |
| REL02 | Reserve the package names on npm | DR-12 (the owner's account) | S |
| DOC01 | Docs site skeleton: reference from the API reports, examples type-checked | T49 | M |
| L01 | Decision note: ports and a manifest, never Alchemy in the core | DR-09 | S |
| L02 | `Deployment.manifest(model)` | L01 | M |
| RL03 | RouteLab checkpoint A: the 0.1 core (filters, chains, registry) | T11, T17, T22 | M |
| RL05 | RouteLab checkpoint C: commands and requirements | T35, Q04 | M |
| ID01 | The event id format v1 as a normative spec with test vectors | DR-04, DR-05; T02 | S |
| RL01 | The consumer canary: RouteLab's registry and commands as a CI fixture | T02; DR-13 | M |
| ID02 | Canonical form v1 in `EventHash`: JCS, NFC, refused strings, the reserved commitment form, golden vectors | ID01, RL02 | M |
| ID03 | Identity modes per tag (`content`, `occurrence` with a nonce) and the `seal()` lint | ID02, T11; DR-05 | S |
| T18 | One chain resolver and one append plan; missing parents refused everywhere | T01, T03, T10, T17, RL02, PF01 | L |
| T19 | Replication and pending chains as shared functions | T16, T18 | L |
| T20 | Reader and writer are derived; no second store instance | T19 | M |
| T21 | Memory store: strict, and simple inside | T18, T20 | M |
| T24 | SQLite decodes; every store reports undecodable rows the same way | T01, T09, T21 | M |
| T27a | Positions in the contract and the memory store | Q01, T21, T23, T24 | L |
| T27b | Positions in the Postgres store | T27a | M |
| T27c | Positions in the SQLite store | T27a | M |
| T28 | The store service becomes a core plus capabilities | T19, T20, T27c | L |
| T29 | One plain event type; ghosts are opt-in; `stored.persistedAt` as recorded time | T28 | L |
| T30 | A store typed by its registry once | T04, T28, T29; DR-03 | L |
| T43 | The root entry exports the core only | T16, T17, T28 | M |
| T44a | Workspace packages for the Postgres and SQLite stores, split into files on the way | T43, T23, T27c, T28 | L |
| T46 | The testing package | T03, T28, T44a | M |
| T47 | Publishable packages | T25, T44a, T46; DR-12 | M |
| T48a | The leftover sweep: no application names in source | T44a | S |
| Q03 | Live queries and read-your-writes by token | Q02, T32, T27a | L |
| V03 | Store laws: convergence, conformance, contract, evolution | V02, T03; T22 and T27a for their laws | L |
| V05 | Command explorer with stale snapshots | T21, T32, T34, T35 | L |
| V06 | Rules (`always`, `stable`, `sometimes`) and the static checks | V05, P03 | L |
| V07 | Replicas and rules under merge (in-memory replicas) | V06, T19 | L |
| V08 | `Verify.model`: one call, the report, shrinking, stories | V07 | L |
| V09 | Rule lock and `require` | V08 | S |
| U02 | HTTP with OpenAPI, and MCP tools | U01, ER01 | M |
| REL03 | Release workflow in CI with changesets, provenance and a licence check | T47, REL01 | M |
| DOC02 | The same domain in Alchemy's package and in this library, side by side | V08, U02 | M |
| L04 | The Alchemy package skeleton, peer range and the canary | L01, T44a | S |
| L05a | AWS: the Postgres store as a Layer | L04, T05–T08 | M |
| L07 | `Graph.StoreSchema` and `Graph.gate` | L02, L04, T06, MG01 | M |
| L13 | `serve`: one `fetch` for HTTP, RPC and MCP | U01, U02, T33, L05a | M |
| RL04 | RouteLab checkpoint B: positions, capabilities, plain events | T27c, T28, T29 | M |
| RL06 | RouteLab checkpoint D: the published packages | T44a, T47 | S |
| DOC03 | Getting started, one tested page per step, and the `create-graph-eventstore` template | U02, L13, V08 | M |

### Dependencies inside the milestone

```mermaid
flowchart LR
  T02 --> T03
  T04 --> R05
  T02 --> MG01
  MG01 --> T06
  RL02 --> T06
  MG01 --> T07
  RL02 --> T07
  T08 --> E01
  MG01 --> T09
  T11 --> T17
  T03 --> T22
  T22 --> T23
  T05 --> T23
  T09 --> T23
  T23 --> T25
  T32 --> T33
  T33 --> T34
  T34 --> T35
  T04 --> T35
  T35 --> R04
  Q01 --> Q02
  T22 --> Q02
  Q02 --> Q04
  T34 --> Q04
  Q02 --> Q05
  T35 --> Q05
  T03 --> V01
  T11 --> V01
  V01 --> V02
  V02 --> V04
  T35 --> P03
  V01 --> P03
  T11 --> R01
  R01 --> R02
  R01 --> R03
  T32 --> U01
  T33 --> U01
  T34 --> U01
  T35 --> U01
  Q05 --> U01
  T49 --> ER01
  T02 --> PF01
  T49 --> DOC01
  L01 --> L02
  T11 --> RL03
  T17 --> RL03
  T22 --> RL03
  T35 --> RL05
  Q04 --> RL05
  T02 --> ID01
  T02 --> RL01
  ID01 --> ID02
  RL02 --> ID02
  ID02 --> ID03
  T11 --> ID03
  T03 --> T18
  T10 --> T18
  T17 --> T18
  RL02 --> T18
  PF01 --> T18
  T16 --> T19
  T18 --> T19
  T19 --> T20
  T18 --> T21
  T20 --> T21
  T09 --> T24
  T21 --> T24
  Q01 --> T27a
  T21 --> T27a
  T23 --> T27a
  T24 --> T27a
  T27a --> T27b
  T27a --> T27c
  T19 --> T28
  T20 --> T28
  T27c --> T28
  T28 --> T29
  T04 --> T30
  T28 --> T30
  T29 --> T30
  T16 --> T43
  T17 --> T43
  T28 --> T43
  T43 --> T44a
  T23 --> T44a
  T27c --> T44a
  T28 --> T44a
  T03 --> T46
  T28 --> T46
  T44a --> T46
  T25 --> T47
  T44a --> T47
  T46 --> T47
  T44a --> T48a
  Q02 --> Q03
  T32 --> Q03
  T27a --> Q03
  V02 --> V03
  T03 --> V03
  T22 --> V03
  T27a --> V03
  T21 --> V05
  T32 --> V05
  T34 --> V05
  T35 --> V05
  V05 --> V06
  P03 --> V06
  V06 --> V07
  T19 --> V07
  V07 --> V08
  V08 --> V09
  U01 --> U02
  ER01 --> U02
  T47 --> REL03
  REL01 --> REL03
  V08 --> DOC02
  U02 --> DOC02
  L01 --> L04
  T44a --> L04
  L04 --> L05a
  T05 --> L05a
  T06 --> L05a
  T07 --> L05a
  T08 --> L05a
  L02 --> L07
  L04 --> L07
  T06 --> L07
  MG01 --> L07
  U01 --> L13
  U02 --> L13
  T33 --> L13
  L05a --> L13
  T27c --> RL04
  T28 --> RL04
  T29 --> RL04
  T44a --> RL06
  T47 --> RL06
  U02 --> DOC03
  L13 --> DOC03
  V08 --> DOC03
```

### Todos

#### Q01. Owner accepts the query design, which also settles positions (absorbs T26)

- **Milestone** 0.1 · **size** S · **depends on** T01; DR-07 · **detail** [`architecture/queries.md`](../architecture/queries.md)
- **Review round 1:** Writing it was done in review round 1; what remains is acceptance and listing every signature T27 changes.

#### PD01. Owner accepts the personal-data design

- **Milestone** 0.1 · **size** S · **depends on** DR-08 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md)
- **Review round 1:** Written in review round 1.

#### RL02. Read-only audit of production data against the new rules (run by the owner)

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §3

#### T02. Make `pnpm test` self-contained (`GES_PG_URL`)

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The self-contained `pnpm test` is also what `GraphTest.stack` runs under `Test.make({ dev: true })`: keep the Postgres start-up behind one Layer the Alchemy test can replace

#### T03. One conformance suite driven by capabilities, pinning today's behaviour

- **Milestone** 0.1 · **size** L · **depends on** T01, T02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Capped (C-19): pin today's behaviour and record new divergences in the analysis table; do not fix them here. Capability names per T28 (`sequenced`, `contexts`, `prunable`, `syncQueue`, `syncInbox`, `syncStatus`; no `frontier`).

#### T04. Type-cost benchmark for the registry, at realistic size and with the rebuild's type features

- **Milestone** 0.1 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Extended (B-16): realistic payloads from RL01's fixture, revisions, a 5-tag leaf, a two-hop relation leg, a `Path` of depth 4; a budget (under 2× baseline per command file) and a fallback per feature. Done with R05 in the same folder.

#### R05. Composition in the type-cost benchmark

- **Milestone** 0.1 · **size** M · **depends on** T04 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 1:** Same pull request as T04 if convenient.

#### MG01. One layout version per store and one migration runner

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §4
- **Review round 1:** Lands before T06, T07, T09 so their schema changes are numbered steps; the layout record also stamps the id format version.

#### T05. Postgres: stop running every query twice

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** When measuring the read path, try `PgClient.queryTextValues` (4.1.6) for `queryEncodedStream` and the feed, which decode rows only to encode them again. Adopt only with a benchmark

#### T06. Postgres: every owned object named per table; payload indexes an option

- **Milestone** 0.1 · **size** M · **depends on** MG01, RL02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6
- **Also (Alchemy amendment):** Every owned object named per table means `Graph.StoreSchema` can host two stores in one database: expose the object list and the DDL hash as data for the manifest

#### T07. Postgres: the sync side table is opt-in

- **Milestone** 0.1 · **size** M · **depends on** MG01, RL02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The opt-in sync side table is a field of the manifest (`store.syncTable`), so the schema resource creates it only when asked

#### T08. Postgres: smaller defects, and the event-cache resolver as `SqlResolver`

- **Milestone** 0.1 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Replace the hand-written event-cache resolver (PG:173-329) with `SqlResolver.findById` + `RequestResolver.batchN(1000)`; first write a test with two concurrent transactions calling `getById` (a batch must not run on another transaction's connection). Decode per entry; map `NoSuchElementError` to `EventNotFoundError`
- **Also (Effect 4.2.1 note):** Since 4.1.3 a statement under a transaction that has ended fails with `SqlError` "the transaction has already ended". Add two cases to the concurrent-transaction test: (1) a caller inside a transaction is interrupted while a caller outside waits on the same id: the outside caller gets the event, not that error; (2) a failed lookup is not cached (`timeToLive` as a function returning zero for a failure; today PG:306 caches failures for five minutes, as SQ:240 does). Use `SqlClient.activeTransactionConnection` where the code asks "is there a live transaction" (PG:318, PG:2744). `SqlResolver` is unchanged in 4.2.1, so the replacement stands
- **Also (Alchemy amendment):** Add a test for the per-execution pool: a store built, used and closed inside one scope, twice, leaves no cached transaction state

#### E01. Batch the backlink-migration side table, and bound its cache

- **Milestone** 0.1 · **size** S · **depends on** T08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Also owns the migration-cache bound moved from T29 (A-32); rebased explicitly on T08's resolver change.

#### T09. SQLite: delivery, sequence numbers, cache, parameters

- **Milestone** 0.1 · **size** M · **depends on** MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Its sequence-number and delivery fixes are needed for the SQLite store published in 0.1, whatever C04 later rewrites (C-05 considered and kept).
- **Also (second-pass scope note):** SQLite append as one bound `sql.insert(rows)`, chunked by bound-parameter count (make the chunk size an option; a Durable Object allows 100)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6

#### T10. Chains: `provide`, `compose`, `concatAllScoped`, typed decode failures

- **Milestone** 0.1 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** `concatAllScoped` is renamed `concatAllIndexed` (A-25: "scope" is retired).
- **Also (second-pass scope note):** One `add` (overloaded with a name) and one `concat(chains, { names })`; un-export `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` and the four free concat functions

#### T11. Registry: refuse bad definitions, real `seal`, `group` → `domain`, delete what nothing reads

- **Milestone** 0.1 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames `group` to `domain` (vocabulary decision 1); the per-tag options slot of `target-api.md` §1 is the target shape.
- **Also (second-pass scope note):** `group` becomes an optional label; delete `defineGroups`' typing and `grade`; un-export the helper types listed in redundancy section 3

#### T16. Sync ports leave the files the stores import (break the type cycle)

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T17. The registry stops importing a service

- **Milestone** 0.1 · **size** M · **depends on** T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No deprecated delegate for `registry.eventId` before 0.1 (C-05): RouteLab's checkpoint A lists the replacement.

#### T22. Filter combinators, role paths and their reference matcher

- **Milestone** 0.1 · **size** S · **depends on** T01, T03; DR-01, DR-06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Adds role paths: `tracesTo(x, { via })`, path-free written `anyRole` (B-10, DR-06). `not` does not ship (DR-01).

#### T23. One SQL filter compiler per SQL store, following the rule

- **Milestone** 0.1 · **size** L · **depends on** T22, T05, T09 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Lineage leaves match on stored backlink paths when they name a role path; SQLite gains `backlink_paths` (B-10).

#### T25. One predicate language with one semantics in three engines

- **Milestone** 0.1 · **size** L · **depends on** T23; DR-02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T32. A command returns what it created (ids and a commit token)

- **Milestone** 0.1 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics); three failure names; `version` optional

#### T33. Request context replaces `userData`; the `Actor` service

- **Milestone** 0.1 · **size** M · **depends on** T32 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Services a command needs are declared with `.uses(Tag)`, not `.requires` (A-05); the test service is `Actor`, not `CurrentActor` (A-06).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics); three failure names; `version` optional
- **Also (Alchemy amendment):** The request context is built by host middleware: name the two adapters (Lambda function URL, Worker `fetch`) as the Alchemy package's

#### T34. Command execution: all violations, reads in the context, optional retry

- **Milestone** 0.1 · **size** M · **depends on** T33 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Requirement parameters may be computed only from `getById` and backlink walks; `resolve`'s reader type is narrowed so (B-14, `queries.md` §5). Requirements run in a context without `Actor` (identity-and-access item 7).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics); three failure names; `version` optional

#### T35. An immutable, typed command registry; "requirement" everywhere

- **Milestone** 0.1 · **size** L · **depends on** T34, T04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames to **requirement**, not precondition (A-04): `DomainPrecondition.ts` → `Requirement.ts`, `PreconditionViolationError` → `RequirementFailed`, `definePrecondition` → `Requirement.make`. The rule kind is `Rule.always`, so the `grep -ri invariant` check has no exception (A-27).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics); three failure names; `version` optional

#### R04. `.require` accepts a requirement of another registry

- **Milestone** 0.1 · **size** S · **depends on** T35 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 1:** Fold into T32–T35 if in flight.

#### T49. An API report per package, including the error catalogue

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** An API report for the Alchemy package too: a beta bump that changes its surface is then visible in review

#### Q02. `Query` and `Fold`, and the reference engine (one-shot)

- **Milestone** 0.1 · **size** M · **depends on** Q01, T22 · **detail** [`architecture/queries.md`](../architecture/queries.md) §1–3

#### Q04. Requirements are queries

- **Milestone** 0.1 · **size** M · **depends on** Q02, T34 · **detail** [`architecture/queries.md`](../architecture/queries.md) §5

#### Q05. A typed query registry, mergeable with modules

- **Milestone** 0.1 · **size** M · **depends on** Q02, T35 · **detail** [`architecture/queries.md`](../architecture/queries.md) §10

#### V01. History generator from the registry

- **Milestone** 0.1 · **size** L · **depends on** T03, T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### V02. Linear extensions: enumerate, sample, reduce to one swap

- **Milestone** 0.1 · **size** M · **depends on** V01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** States per use what is exhaustive (bound, count printed), sampled (seed, count) or reduced; reports "sampled k of N" (B-17).

#### V04. Order-independence as a user-facing law (query folds first)

- **Milestone** 0.1 · **size** M · **depends on** V02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Query folds in 0.1; the declared-projector half after T36a (0.3), whose creating-event rule decides "by construction" (B-09).

#### P03. `Footprint`: watch shapes and free tags from the command registry (the one owner)

- **Milestone** 0.1 · **size** M · **depends on** T35, V01 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Review round 1:** Moved to 0.1 because V06's lint needs it; it replaces V06's planned `laws/Footprint.ts` (A-20).

#### R01. The domain map

- **Milestone** 0.1 · **size** S · **depends on** T11 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)

#### R02. The domain lint and its baseline

- **Milestone** 0.1 · **size** S · **depends on** R01 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Also (Alchemy amendment):** The domain lint runs in `Graph.gate` as well as in CI

#### R03. Guide: one file per domain on today's API

- **Milestone** 0.1 · **size** S · **depends on** R01 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)

#### U01. `Api`: an exposed subset of commands and queries, an RPC group and a typed client

- **Milestone** 0.1 · **size** L · **depends on** T32–T35, Q05; DR-10 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S01)
- **Review round 1:** Renamed from S01 (A-14). Takes queries from Q05 from the start (C-19).
- **Also (Alchemy amendment):** `Api` exposes a single `fetch` (Effect `HttpApp`) so one host mounts HTTP, RPC, MCP and sync

#### ER01. The error catalogue, generated, with wire mappings

- **Milestone** 0.1 · **size** S · **depends on** T49; DR-14 · **detail** [`architecture/operations.md`](../architecture/operations.md) §3

#### PF01. Benchmarks: append, query, sync, start-up, bundle size, with budgets

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/operations.md`](../architecture/operations.md) §4

#### REL01. Release policy: versions, changesets, provenance, runtimes, peers

- **Milestone** 0.1 · **size** S · **depends on** DR-11 · **detail** [`architecture/release.md`](../architecture/release.md) §2–3

#### REL02. Reserve the package names on npm

- **Milestone** 0.1 · **size** S · **depends on** DR-12 (the owner's account) · **detail** [`architecture/release.md`](../architecture/release.md) §4

#### DOC01. Docs site skeleton: reference from the API reports, examples type-checked

- **Milestone** 0.1 · **size** M · **depends on** T49 · **detail** [`architecture/release.md`](../architecture/release.md) §5
- **Also (Alchemy amendment):** The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI)

#### L01. Decision note: ports and a manifest, never Alchemy in the core

- **Milestone** 0.1 · **size** S · **depends on** DR-09 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L02. `Deployment.manifest(model)`

- **Milestone** 0.1 · **size** M · **depends on** L01 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 1:** In 0.1 the manifest carries the registry fingerprint, the store DDL hash and layout version, and query fingerprints; projector and class fields are added by 0.3 todos, once T39 makes options plain values.

#### RL03. RouteLab checkpoint A: the 0.1 core (filters, chains, registry)

- **Milestone** 0.1 · **size** M · **depends on** T11, T17, T22 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### RL05. RouteLab checkpoint C: commands and requirements

- **Milestone** 0.1 · **size** M · **depends on** T35, Q04 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### ID01. The event id format v1 as a normative spec with test vectors

- **Milestone** 0.1 · **size** S · **depends on** DR-04, DR-05; T02 · **detail** [`spec/event-id.md`](../spec/event-id.md)
- **Review round 1:** Spec written in review round 1; this todo generates `test-vectors/event-id-v1.json` from a reference function and adds the vector test.

#### RL01. The consumer canary: RouteLab's registry and commands as a CI fixture

- **Milestone** 0.1 · **size** M · **depends on** T02; DR-13 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §2

#### ID02. Canonical form v1 in `EventHash`: JCS, NFC, refused strings, the reserved commitment form, golden vectors

- **Milestone** 0.1 · **size** M · **depends on** ID01, RL02 · **detail** [`spec/event-id.md`](../spec/event-id.md) §3–4
- **Review round 1:** Existing golden hashes must not change (the audit RL02 confirms production has no NFD, NUL or lone surrogates). `Personal.field` itself is PD02 (0.4); only the commitment encoding and its vectors ship here.

#### ID03. Identity modes per tag (`content`, `occurrence` with a nonce) and the `seal()` lint

- **Milestone** 0.1 · **size** S · **depends on** ID02, T11; DR-05 · **detail** [`spec/event-id.md`](../spec/event-id.md) §5

#### T18. One chain resolver and one append plan; missing parents refused everywhere

- **Milestone** 0.1 · **size** L · **depends on** T01, T03, T10, T17, RL02, PF01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** PF01 runs before it, so the rewrite is measured.
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** In the Postgres `append`, send the insert and the `MAX(sequence_number)` read as one `sql.batch` (PG:2876, 2915), and the advisory lock with the first read. The pending-row insert depends on `RETURNING`; after T07 it is off by default, and when on it becomes a CTE of the insert. The property test uses `Arbitrary.checkEffect`, which hung on non-blank string filters before 4.2.1

#### T19. Replication and pending chains as shared functions

- **Milestone** 0.1 · **size** L · **depends on** T16, T18 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T20. Reader and writer are derived; no second store instance

- **Milestone** 0.1 · **size** M · **depends on** T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No aliases kept before 0.1 (C-05).

#### T21. Memory store: strict, and simple inside

- **Milestone** 0.1 · **size** M · **depends on** T18, T20 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** The fix for `B3` is to call `checkConflicts` on the state read inside the existing `Effect.tx`; no new primitive

#### T24. SQLite decodes; every store reports undecodable rows the same way

- **Milestone** 0.1 · **size** M · **depends on** T01, T09, T21 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Also reports `NEWER_REVISION` alongside `UNKNOWN_TAG` (`evolution.md` §2 rule 2).

#### T27a. Positions in the contract and the memory store

- **Milestone** 0.1 · **size** L · **depends on** Q01, T21, T23, T24 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)
- **Review round 1:** T27 split per store (C-19). Old positional arguments are kept until T27c lands, then removed.

#### T27b. Positions in the Postgres store

- **Milestone** 0.1 · **size** M · **depends on** T27a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)

#### T27c. Positions in the SQLite store

- **Milestone** 0.1 · **size** M · **depends on** T27a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)

#### T28. The store service becomes a core plus capabilities

- **Milestone** 0.1 · **size** L · **depends on** T19, T20, T27c · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Capabilities are `Sequenced` (with `head`) and `Prunable`; sync ports `SyncQueue`, `SyncInbox`, `SyncStatus`; no `Frontier` capability (A-28). Members per the 16-member shape of the scope note.
- **Also (second-pass scope note):** Take the 16-member shape: `query(filters, { decode, from, upTo, onUndecodable })` replaces `queryStream` and `queryEncodedStream`; `count`; one `head { current, changes }` on `Sequenced` (the safe head) replaces `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges`; `recordSyncOutcome` replaces `markEventsSynced`, `recordSyncFailure`, `unparkEvents`; `syncProgress` replaces `localStats` and `scopeProgress`; delete `getPendingLocalEvents`; `advisory` moves from the filter to the command's read declaration
- **Also (Alchemy amendment):** Capabilities appear as Layer requirements, so "this host cannot provide `Sequenced`" is a type error at the Worker, as an unsatisfied binding Layer is in Alchemy

#### T29. One plain event type; ghosts are opt-in; `stored.persistedAt` as recorded time

- **Milestone** 0.1 · **size** L · **depends on** T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** `stored.persistedAt` is the recorded time of `threat-model.md` §5. No `LiveEventNode` alias before 0.1. The migration-cache bound moved to E01.
- **Also (second-pass scope note):** One `parents` field in place of `backlinks`, `immediateBacklinkIds`, `encodedBacklinks`; `persistedAt` off the node with `syncedAt`; bound the backlink-migration cache with `Cache.make`

#### T30. A store typed by its registry once

- **Milestone** 0.1 · **size** L · **depends on** T04, T28, T29; DR-03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T43. The root entry exports the core only

- **Milestone** 0.1 · **size** M · **depends on** T16, T17, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No compatibility re-exports before 0.1; the moved-export list goes to RouteLab's checkpoint D. The projection entries wait for 0.3 (T45).
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`

#### T44a. Workspace packages for the Postgres and SQLite stores, split into files on the way

- **Milestone** 0.1 · **size** L · **depends on** T43, T23, T27c, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T44, T41, T42)
- **Review round 1:** Absorbs T41 and T42's SQLite half.
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it

#### T46. The testing package

- **Milestone** 0.1 · **size** M · **depends on** T03, T28, T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** Same `Arbitrary` note as T18
- **Also (Alchemy amendment):** The testing package exports the conformance suite as a function of a store Layer, callable inside a Worker (C12) and from `GraphTest.conformance`

#### T47. Publishable packages

- **Milestone** 0.1 · **size** M · **depends on** T25, T44a, T46; DR-12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** The peer range `effect: ^4.0.0` is wider than what is tested and than the pinned `@effect/sql-pg` 4.2.1 allows. Set it to the tested floor (`^4.2.1`; `sql.batch` in E02 needs 4.2.0)
- **Also (Alchemy amendment):** Publish `graph-eventstore-alchemy` with a tested peer range; set the core's `effect` range to `^4.2.1` (Alchemy beta.88 needs `~4.2.0`)

#### T48a. The leftover sweep: no application names in source

- **Milestone** 0.1 · **size** S · **depends on** T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T48)
- **Review round 1:** Split (C-19); the documentation half is DOC01–DOC03.
- **Also (Alchemy amendment):** The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI)

#### Q03. Live queries and read-your-writes by token

- **Milestone** 0.1 · **size** L · **depends on** Q02, T32, T27a · **detail** [`architecture/queries.md`](../architecture/queries.md) §3–4

#### V03. Store laws: convergence, conformance, contract, evolution

- **Milestone** 0.1 · **size** L · **depends on** V02, T03; T22 and T27a for their laws · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Same exhaustive/sampled reporting as V02 (B-17).
- **Also (Alchemy amendment):** The store laws take a Layer, so they run against deployed substrates through `GraphTest.conformance`

#### V05. Command explorer with stale snapshots

- **Milestone** 0.1 · **size** L · **depends on** T21, T32, T34, T35 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### V06. Rules (`always`, `stable`, `sometimes`) and the static checks

- **Milestone** 0.1 · **size** L · **depends on** V05, P03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Consumes P03's `Footprint` (A-20); the home-rule check is dropped (A-01). Kind renamed `Rule.always`.

#### V07. Replicas and rules under merge (in-memory replicas)

- **Milestone** 0.1 · **size** L · **depends on** V06, T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** In-memory replicas through `insertReplicatedEvent`, no transport (C-05); the sync-path variant is V11.

#### V08. `Verify.model`: one call, the report, shrinking, stories

- **Milestone** 0.1 · **size** L · **depends on** V07 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Done when: a snapshot test of the report on the fixture (C-19).
- **Also (Alchemy amendment):** `Verify.model` emits a machine-readable summary the gate reads

#### V09. Rule lock and `require`

- **Milestone** 0.1 · **size** S · **depends on** V08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The rule lock's hash is a `Graph.gate` input; `UPDATE_VERIFY_LOCK` is refused when `ALCHEMY_PHASE` is set by CI

#### U02. HTTP with OpenAPI, and MCP tools

- **Milestone** 0.1 · **size** M · **depends on** U01, ER01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S02)
- **Also (Alchemy amendment):** `openapi.json` is a stack Output; MCP is mounted at a path on the same host

#### REL03. Release workflow in CI with changesets, provenance and a licence check

- **Milestone** 0.1 · **size** M · **depends on** T47, REL01 · **detail** [`architecture/release.md`](../architecture/release.md) §2

#### DOC02. The same domain in Alchemy's package and in this library, side by side

- **Milestone** 0.1 · **size** M · **depends on** V08, U02 · **detail** [`architecture/release.md`](../architecture/release.md) §5

#### L04. The Alchemy package skeleton, peer range and the canary

- **Milestone** 0.1 · **size** S · **depends on** L01, T44a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L05a. AWS: the Postgres store as a Layer

- **Milestone** 0.1 · **size** M · **depends on** L04, T05–T08 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) (L05)
- **Review round 1:** Split from L05 (wake half is L05b).

#### L07. `Graph.StoreSchema` and `Graph.gate`

- **Milestone** 0.1 · **size** M · **depends on** L02, L04, T06, MG01 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L13. `serve`: one `fetch` for HTTP, RPC and MCP

- **Milestone** 0.1 · **size** M · **depends on** U01, U02, T33, L05a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 1:** Sync joins in 0.2.

#### RL04. RouteLab checkpoint B: positions, capabilities, plain events

- **Milestone** 0.1 · **size** M · **depends on** T27c, T28, T29 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### RL06. RouteLab checkpoint D: the published packages

- **Milestone** 0.1 · **size** S · **depends on** T44a, T47 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### DOC03. Getting started, one tested page per step, and the `create-graph-eventstore` template

- **Milestone** 0.1 · **size** M · **depends on** U02, L13, V08 · **detail** [`architecture/release.md`](../architecture/release.md) §5–6
- **Also (Alchemy amendment):** The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI)

## Milestone 0.2: sync and phones

Decisions: DR-20 to DR-25. The milestone is sync made safe to publish: no sync package ships without admission (SEC02) and a versioned protocol (SP01).

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| T31 | Key-value store: atomic chains and honest counters | T19 | M |
| T50 | Negating events are never pruned or evicted while their target is held; the law | T28 | M |
| U03 | Live reads (`watch`) and the CLI | U01, Q03 | M |
| EV01 | Owner accepts the evolution and skew rules | DR-20 | S |
| SP01 | The sync protocol spec, a version in the handshake, the support window | DR-21 | M |
| MG02 | Key-value layout migration under unsynced data | MG01, T31 | M |
| RW01 | Owner accepts the history-rewrite design (alias table) | DR-24 | S |
| RW02 | `Rewrite.plan` and the alias table, verified by re-hashing and the query law | RW01, T18, T29, Q02 | L |
| SEC01 | Owner accepts the threat model | DR-22 | S |
| TM01 | Time policy accepted; a `Clock` port with an NTP-corrected device implementation | DR-23 | S |
| I02 | `Actor` value: authentication context, digests, identity (absorbs A02) | T33; DR-40 | S |
| I03 | The `Authentication` port and its composition | I02 | M |
| I05 | Actor-marked backlinks and the authoring-class field | I02, T33 | M |
| I06 | OIDC and bearer-token provider adapter | I03 | M |
| UI01 | `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt` | Q03, U01 | M |
| UI02 | Guide: offline answers and request events | UI01 | S |
| T12 | Sync hub: result order, duplicates, failures | SP01 | M |
| T13 | Sync device: worker backoff, honest idle, tests | T12 | M |
| T14 | Replicator: record what it did; one declaration per shape | T12 | M |
| T27d | Positions and command contexts in the key-value store | T27a, T31 | M |
| T44b | Workspace packages for the key-value store and sync | T44a, T31, T12; DR-25 | L |
| T51 | Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore | T13, T27d | M |
| EV02 | Registry fingerprints in the handshake; unknown tags kept on every store | EV01, SP01, T24 | M |
| EV03 | The evolution law across two replicas | EV02, V03 | S |
| SEC02 | Admission on the hub: authoring classes, author, standing, budgets | SEC01, I05, T12 | M |
| TM02 | Recorded time at the hub, the future-skew refusal, the skewed-clock law | TM01, T29, T12 | M |
| SC01 | The hub persists a chain in one transaction | T12 | M |
| RL07 | RouteLab checkpoint E: the phone app on the 0.2 packages | T44b, SEC02, MG02, I06 | M |
| V11 | Convergence and rules under merge through the real sync path | V07, T12, SEC02 | M |

### Dependencies inside the milestone

```mermaid
flowchart LR
  T31 --> MG02
  RW01 --> RW02
  I02 --> I03
  I02 --> I05
  I03 --> I06
  UI01 --> UI02
  SP01 --> T12
  T12 --> T13
  T12 --> T14
  T31 --> T27d
  T31 --> T44b
  T12 --> T44b
  T13 --> T51
  T27d --> T51
  EV01 --> EV02
  SP01 --> EV02
  EV02 --> EV03
  SEC01 --> SEC02
  I05 --> SEC02
  T12 --> SEC02
  TM01 --> TM02
  T12 --> TM02
  T12 --> SC01
  T44b --> RL07
  SEC02 --> RL07
  MG02 --> RL07
  I06 --> RL07
  T12 --> V11
  SEC02 --> V11
```

### Todos

#### T31. Key-value store: atomic chains and honest counters

- **Milestone** 0.2 · **size** M · **depends on** T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T50. Negating events are never pruned or evicted while their target is held; the law

- **Milestone** 0.2 · **size** M · **depends on** T28 · **detail** this plan
- **Review round 1:** B-02. Derived from relation `revokedBy` declarations and from requirements with an absence leaf; until A03 exists a store option lists negating tags. Law: deleting any deletable set never turns a refused check into an allowed one.

#### U03. Live reads (`watch`) and the CLI

- **Milestone** 0.2 · **size** M · **depends on** U01, Q03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S03)
- **Also (Alchemy amendment):** `watch` over `ObjectState.sockets` on object hosts, Server-Sent Events on functions; the CLI reads the URL from the stack's outputs

#### EV01. Owner accepts the evolution and skew rules

- **Milestone** 0.2 · **size** S · **depends on** DR-20 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2

#### SP01. The sync protocol spec, a version in the handshake, the support window

- **Milestone** 0.2 · **size** M · **depends on** DR-21 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §3
- **Review round 1:** Every later todo that changes the wire (T12, SC07, P08, BL09, I12) edits the spec and bumps the version in the same pull request.

#### MG02. Key-value layout migration under unsynced data

- **Milestone** 0.2 · **size** M · **depends on** MG01, T31 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §4

#### RW01. Owner accepts the history-rewrite design (alias table)

- **Milestone** 0.2 · **size** S · **depends on** DR-24 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §5

#### RW02. `Rewrite.plan` and the alias table, verified by re-hashing and the query law

- **Milestone** 0.2 · **size** L · **depends on** RW01, T18, T29, Q02 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §5

#### SEC01. Owner accepts the threat model

- **Milestone** 0.2 · **size** S · **depends on** DR-22 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md)

#### TM01. Time policy accepted; a `Clock` port with an NTP-corrected device implementation

- **Milestone** 0.2 · **size** S · **depends on** DR-23 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §5

#### I02. `Actor` value: authentication context, digests, identity (absorbs A02)

- **Milestone** 0.2 · **size** S · **depends on** T33; DR-40 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I03. The `Authentication` port and its composition

- **Milestone** 0.2 · **size** M · **depends on** I02 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** The port's Layers take values; the JWKS address arrives as an Output when the provider is in the same stack

#### I05. Actor-marked backlinks and the authoring-class field

- **Milestone** 0.2 · **size** M · **depends on** I02, T33 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I06. OIDC and bearer-token provider adapter

- **Milestone** 0.2 · **size** M · **depends on** I03 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Review round 1:** Needed by RouteLab's phones at checkpoint E (better-auth's JWT). I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given.

#### UI01. `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt`

- **Milestone** 0.2 · **size** M · **depends on** Q03, U01 · **detail** [`architecture/queries.md`](../architecture/queries.md) §9

#### UI02. Guide: offline answers and request events

- **Milestone** 0.2 · **size** S · **depends on** UI01 · **detail** [`architecture/queries.md`](../architecture/queries.md) §9

#### T12. Sync hub: result order, duplicates, failures

- **Milestone** 0.2 · **size** M · **depends on** SP01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Moves to 0.2 with sync; the wire change goes through the protocol spec.
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data
- **Also (Effect 4.2.1 note):** In `SyncRpc.ts`, drop the middleware's errors from each RPC's own `error` schema: since 4.1.3 a handler may fail with them directly. Document for hosts that `RpcServer.make({ onInvalidRequest })` (4.2.0) reports requests rejected before dispatch
- **Also (Alchemy amendment):** The hub returns results per chain: document the mapping to a queue's partial-batch response for hosts that accept batches from a queue

#### T13. Sync device: worker backoff, honest idle, tests

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data

#### T14. Replicator: record what it did; one declaration per shape

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data

#### T27d. Positions and command contexts in the key-value store

- **Milestone** 0.2 · **size** M · **depends on** T27a, T31 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)

#### T44b. Workspace packages for the key-value store and sync

- **Milestone** 0.2 · **size** L · **depends on** T44a, T31, T12; DR-25 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T44, T42)
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it

#### T51. Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore

- **Milestone** 0.2 · **size** M · **depends on** T13, T27d · **detail** [`architecture/operations.md`](../architecture/operations.md) §1
- **Review round 1:** B-13.

#### EV02. Registry fingerprints in the handshake; unknown tags kept on every store

- **Milestone** 0.2 · **size** M · **depends on** EV01, SP01, T24 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2

#### EV03. The evolution law across two replicas

- **Milestone** 0.2 · **size** S · **depends on** EV02, V03 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2

#### SEC02. Admission on the hub: authoring classes, author, standing, budgets

- **Milestone** 0.2 · **size** M · **depends on** SEC01, I05, T12 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §3
- **Review round 1:** B-01 and owner decision 1. Standing comes from a function the application supplies until A06 derives it from the policy.

#### TM02. Recorded time at the hub, the future-skew refusal, the skewed-clock law

- **Milestone** 0.2 · **size** M · **depends on** TM01, T29, T12 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §5

#### SC01. The hub persists a chain in one transaction

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** One transaction per chain on a per-execution pool: state the pool size a hub function needs

#### RL07. RouteLab checkpoint E: the phone app on the 0.2 packages

- **Milestone** 0.2 · **size** M · **depends on** T44b, SEC02, MG02, I06 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### V11. Convergence and rules under merge through the real sync path

- **Milestone** 0.2 · **size** M · **depends on** V07, T12, SEC02 · **detail** this plan

## Milestone 0.3: materialisation and serverless

Decisions: DR-30 to DR-33.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| T15 | Declared projector steps classify failures; the drain reports what happened | — | M |
| T36a | Close the intent algebra: stamped deletes, the creating-event rule, a reference applier, the permutation law | T03 | L |
| T36b | Tombstone columns on every declared projector's stored table, with a re-runnable migration | T36a, RL02; DR-30 | M |
| T37 | Pure intents apart from SQL; PostGraphile apart from the declaration | T36a | M |
| T38 | Split the emitter; one home for SQL text helpers | T37 | M |
| T39 | Projector runtime: one of each, options instead of environment names | T15, T28 | L |
| T40 | Leases, setup gates, tracing, transient errors, test helpers | T39, T02, MG01 | L |
| T45 | Workspace packages: projection | T36a–T40, T43; DR-31 | L |
| Q06 | Fold-state caches at a frontier | Q03 | L |
| Q07 | Materialisation policies and the SQL accelerator, shadow-read tested | Q06, T36a–T39 | L |
| Q08 | Declared projectors as queries kept warm, byte-compatible tables | Q07, T37, RL01 | L |
| Q09 | Freshness per query: `lag / requirement` metric and health | Q07 | M |
| DOC04 | Cost per deploy target | PF01, L02 | S |
| DX01 | `graph-eventstore inspect`: sources, folded events, counterexample DAGs, footprints | Q03, V08, P03 | M |
| L03 | The `Wake` and `Budget` ports | T15, T39 | M |
| L05b | AWS: the wake as queues per class | L03, L05a | M |
| L06 | AWS: the drain and its schedules | L05b, T15 | M |
| L08 | `Graph.Materialisation` (and later `Graph.StorageClassLayout`) | L06, L07, Q07 | L |
| L15 | Alarms and telemetry from the manifest | L06, T39, Q09 | S |
| L16 | CLI for the path without Alchemy | L02, L07, L08 | M |
| C02 | A SQL port for Durable Objects and a Node shim | — | S |
| C03 | A `SqlClient` over Durable Object SQLite (`@effect/sql-sqlite-do`) | C02 | M |
| C04 | A synchronous commit for the SQLite store | T09, T18, T44a, C02 | L |
| C05 | A normalised ancestors table (option) | T23, C04 | M |
| C06 | The unit store: one store on one Durable Object | T24, T28, C03, C04 | L |
| C08 | WebSocket subscription bridge | C06, T22, T27a | M |
| C09 | Keyed alarm scheduler (or Alchemy `Callbacks`) | C06 | M |
| C10a | SQLite projection target: the emitter from pure intents | T36a–T38, C04 | L |
| C10b | The alarm step host and the inline mode | C10a, C09, T15, T39 | M |
| C11 | Sync hub on a Durable Object | T12, T13, T28, T44b, C06, SEC02 | L |
| C12 | Conformance under workerd | T46, C06 | M |
| C13 | Postgres through Hyperdrive | T05–T08, T39, T40 | M |
| C15 | Workers hygiene | — | S |
| C16 | Deploy example (the `wrangler` path) | C06, C08 | M |
| E02 | The projector step commit in one or two round trips | T15, T38 | M |
| E03 | A connection error from the driver is transient | — | S |
| BK01 | `Export` and `Import` for every store; the restore drill | T28, T29 | M |
| RX01 | Owner accepts reactions' scope | DR-33 | S |
| RX02 | Reactions over `subscribe` with a durable cursor; schedules | RX01, Q03, T39 | L |
| RX03 | Reactions in the command explorer | RX02, V05 | M |
| RL08 | RouteLab checkpoint F: projectors as queries; drain and wake from the Alchemy package | Q08, L06 | M |
| L09 | Cloudflare: one unit on a Durable Object, layout, serve (absorbs C18) | C06, C08, L04; DR-32 | L |
| L14 | `GraphTest`: conformance and stacks under the test harness | T46, L05a, L09, C12 | M |
| C14 | Export and backfill to R2 in the shared segment format | C06, C09, BK01 | M |

### Todos

#### T15. Declared projector steps classify failures; the drain reports what happened

- **Milestone** 0.3 · **size** M · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The drain's report gets a stable schema (`Drain.Report`): it is what `Wake.toBatchResponse` and `Graph.Materialisation`'s progress line read

#### T36a. Close the intent algebra: stamped deletes, the creating-event rule, a reference applier, the permutation law

- **Milestone** 0.3 · **size** L · **depends on** T03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T36)
- **Review round 1:** Split from the stored-table migration (C-19). An upsert that arrives before its row exists is no longer dropped: it creates a shadow row a later `insert` completes, insert-only columns resolve by minimum stamp (B-09). A fold is "by construction" only if every non-creating intent's event has the creating event in its closure (a registry check).

#### T36b. Tombstone columns on every declared projector's stored table, with a re-runnable migration

- **Milestone** 0.3 · **size** M · **depends on** T36a, RL02; DR-30 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T36)

#### T37. Pure intents apart from SQL; PostGraphile apart from the declaration

- **Milestone** 0.3 · **size** M · **depends on** T36a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### T38. Split the emitter; one home for SQL text helpers

- **Milestone** 0.3 · **size** M · **depends on** T37 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Typed array parameters (`PgTypes.Parameter` with an array OID from the column's declared type) in place of `bindableArray`'s inference workaround; geometry, enums and domains keep the text path
- **Also (Effect 4.2.1 note):** `bindableArray` now covers only arrays mixing `int4`, `int8` and `float8`: the all-null branch was deleted on the upgrade branch because sql-pg 4.2.0 binds arrays of only strings and nulls as an untyped literal itself. Typed parameters are still the goal. Plain string arrays are no longer `text[]`: keep the explicit `::type[]` cast on every array placeholder the emitter writes

#### T39. Projector runtime: one of each, options instead of environment names

- **Milestone** 0.3 · **size** L · **depends on** T15, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** "Frontier" there means the store's `head` capability (A-28).
- **Also (second-pass scope note):** A built projector is `{ run, step, status }`; one freshness constructor; classify transient errors through `SqlError.reason`, keeping a short SQLSTATE list; make `projector/Parse.ts`'s parser load lazy and `projector/testing.ts` free of import-time reads
- **Also (Effect 4.2.1 note):** A gauge per pool from `PgClient.poolStats` (`used`, `pending`, and `acquiring`, new in 4.2.0), so an exhausted pool is visible instead of silent. Optional: `Semaphore.withPermitsTraced` around the batch permits
- **Also (Alchemy amendment):** "Options instead of environment names" is the precondition for all of this: every option must be passable as a value, with `layerConfig` as a separate, optional reader; pool gauges become alarms in the manifest

#### T40. Leases, setup gates, tracing, transient errors, test helpers

- **Milestone** 0.3 · **size** L · **depends on** T39, T02, MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** A built projector is `{ run, step, status }`; one freshness constructor; classify transient errors through `SqlError.reason`, keeping a short SQLSTATE list; make `projector/Parse.ts`'s parser load lazy and `projector/testing.ts` free of import-time reads
- **Also (Effect 4.2.1 note):** E03 does the connection-error part now; T40 finishes the move to `SqlError.reason`. Note for hosts: `PgClient.layer({ connectRetrySchedule })` (4.2.0) retries a failed connect before any statement is sent, which makes `retryTransient`'s connect cases a second line of defence
- **Also (Alchemy amendment):** State which pieces a function host must not use (leases, the lease session) so `GraphAws.postgres` can refuse them in types

#### T45. Workspace packages: projection

- **Milestone** 0.3 · **size** L · **depends on** T36a–T40, T43; DR-31 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it

#### Q06. Fold-state caches at a frontier

- **Milestone** 0.3 · **size** L · **depends on** Q03 · **detail** [`architecture/queries.md`](../architecture/queries.md) §11

#### Q07. Materialisation policies and the SQL accelerator, shadow-read tested

- **Milestone** 0.3 · **size** L · **depends on** Q06, T36a–T39 · **detail** [`architecture/queries.md`](../architecture/queries.md) §11

#### Q08. Declared projectors as queries kept warm, byte-compatible tables

- **Milestone** 0.3 · **size** L · **depends on** Q07, T37, RL01 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §5

#### Q09. Freshness per query: `lag / requirement` metric and health

- **Milestone** 0.3 · **size** M · **depends on** Q07 · **detail** [`architecture/queries.md`](../architecture/queries.md) §7; operations.md §2

#### DOC04. Cost per deploy target

- **Milestone** 0.3 · **size** S · **depends on** PF01, L02 · **detail** [`architecture/operations.md`](../architecture/operations.md) §6

#### DX01. `graph-eventstore inspect`: sources, folded events, counterexample DAGs, footprints

- **Milestone** 0.3 · **size** M · **depends on** Q03, V08, P03 · **detail** [`architecture/release.md`](../architecture/release.md) §5

#### L03. The `Wake` and `Budget` ports

- **Milestone** 0.3 · **size** M · **depends on** T15, T39 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L05b. AWS: the wake as queues per class

- **Milestone** 0.3 · **size** M · **depends on** L03, L05a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) (L05)

#### L06. AWS: the drain and its schedules

- **Milestone** 0.3 · **size** M · **depends on** L05b, T15 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L08. `Graph.Materialisation` (and later `Graph.StorageClassLayout`)

- **Milestone** 0.3 · **size** L · **depends on** L06, L07, Q07 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L15. Alarms and telemetry from the manifest

- **Milestone** 0.3 · **size** S · **depends on** L06, T39, Q09 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L16. CLI for the path without Alchemy

- **Milestone** 0.3 · **size** M · **depends on** L02, L07, L08 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### C02. A SQL port for Durable Objects and a Node shim

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The SQL port's Node shim is also what `alchemy dev` needs when a unit runs outside workerd: one shim, two uses

#### C03. A `SqlClient` over Durable Object SQLite (`@effect/sql-sqlite-do`)

- **Milestone** 0.3 · **size** M · **depends on** C02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** The check is answered: `@effect/sql-sqlite-do` 4.2.1 is on npm (`latest`, seen 2026-12-10). Adopt it; record how it treats transactions (the 4.2.1 `SqlClient` docs say it does not start one with a SQL statement). If a client is hand-built after all, pass `isTransaction` (statements after a rollback are then refused, 4.2.1) and implement `Connection.executeBatch` (4.2.0) so `sql.batch` is one synchronous commit, which is what C04 needs
- **Also (Alchemy amendment):** Reach the SQL handle through `Cloudflare.DurableObjectState` (`storage.sql`), not through `ObjectState.storage`, whose type has no `sql`

#### C04. A synchronous commit for the SQLite store

- **Milestone** 0.3 · **size** L · **depends on** T09, T18, T44a, C02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The synchronous commit is required only on the SQL path; on the neutral path `ObjectStorage.transaction(effect)` is the commit

#### C05. A normalised ancestors table (option)

- **Milestone** 0.3 · **size** M · **depends on** T23, C04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### C06. The unit store: one store on one Durable Object

- **Milestone** 0.3 · **size** L · **depends on** T24, T28, C03, C04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Reworded from "the scope store" (A-01): one unit holds everything in 0.3; C05 is optional, not a dependency. Capabilities `Sequenced`, `Prunable`, `SyncInbox` (no `Frontier`).
- **Also (Alchemy amendment):** The unit store takes its layout version from the manifest and refuses to open a newer one

#### C08. WebSocket subscription bridge

- **Milestone** 0.3 · **size** M · **depends on** C06, T22, T27a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Sockets come from `ObjectState.sockets` (`accept`, `all`, attachments), which is already host-neutral

#### C09. Keyed alarm scheduler (or Alchemy `Callbacks`)

- **Milestone** 0.3 · **size** M · **depends on** C06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Compare with `Alchemy.Callbacks` (`DurableObjectCallbacks` keeps jobs in storage and fires them from the alarm): adopt it on Alchemy hosts, keep the table for hosts without it

#### C10a. SQLite projection target: the emitter from pure intents

- **Milestone** 0.3 · **size** L · **depends on** T36a–T38, C04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (C10)
- **Review round 1:** Split from C10 (C-19).
- **Also (Alchemy amendment):** The SQLite projection target's tables are part of the unit layout version; a changed target DDL is a `Graph.Materialisation` replay per unit

#### C10b. The alarm step host and the inline mode

- **Milestone** 0.3 · **size** M · **depends on** C10a, C09, T15, T39 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (C10)
- **Also (Alchemy amendment):** The SQLite projection target's tables are part of the unit layout version; a changed target DDL is a `Graph.Materialisation` replay per unit

#### C11. Sync hub on a Durable Object

- **Milestone** 0.3 · **size** L · **depends on** T12, T13, T28, T44b, C06, SEC02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** One unit: no split by home scope.
- **Also (Alchemy amendment):** The hub's route is mounted by `GraphCloudflare.serve`; the Worker's split by home unit uses the placement router

#### C12. Conformance under workerd

- **Milestone** 0.3 · **size** M · **depends on** T46, C06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Run it as `GraphTest.conformance` under `Test.make({ dev: true })`, which already boots workerd

#### C13. Postgres through Hyperdrive

- **Milestone** 0.3 · **size** M · **depends on** T05–T08, T39, T40 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Use `Cloudflare.Hyperdrive.Connect` and `SQL.PostgresLayer` (per-execution pool); the consumer is `consumeQueueMessages`; this is the AWS drain's body unchanged

#### C15. Workers hygiene

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The bundle check also runs on the Alchemy package's runtime entries with `__ALCHEMY_RUNTIME__` defined, to prove no provider code is bundled

#### C16. Deploy example (the `wrangler` path)

- **Milestone** 0.3 · **size** M · **depends on** C06, C08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Keep the `wrangler` example as the "without Alchemy" path; the Alchemy half moved to C18

#### E02. The projector step commit in one or two round trips

- **Milestone** 0.3 · **size** M · **depends on** T15, T38 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Record round trips per step through Hyperdrive and through RDS Proxy as well as a direct connection: batching matters most on the remote paths

#### E03. A connection error from the driver is transient

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Add the per-execution pool's failure (a URL that fails to resolve at connect) to the transient table, since `SQL.Postgres` resolves the URL on first statement

#### BK01. `Export` and `Import` for every store; the restore drill

- **Milestone** 0.3 · **size** M · **depends on** T28, T29 · **detail** [`architecture/operations.md`](../architecture/operations.md) §1

#### RX01. Owner accepts reactions' scope

- **Milestone** 0.3 · **size** S · **depends on** DR-33 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8

#### RX02. Reactions over `subscribe` with a durable cursor; schedules

- **Milestone** 0.3 · **size** L · **depends on** RX01, Q03, T39 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8

#### RX03. Reactions in the command explorer

- **Milestone** 0.3 · **size** M · **depends on** RX02, V05 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8

#### RL08. RouteLab checkpoint F: projectors as queries; drain and wake from the Alchemy package

- **Milestone** 0.3 · **size** M · **depends on** Q08, L06 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### L09. Cloudflare: one unit on a Durable Object, layout, serve (absorbs C18)

- **Milestone** 0.3 · **size** L · **depends on** C06, C08, L04; DR-32 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Also (Alchemy amendment):** Bindings map one to one onto Alchemy: `ObjectHost` (neutral), `declareHostClass` (Cloudflare SQL), Postgres-logical, memory; jurisdiction and location hint are placement constraints fixed at first deploy

#### L14. `GraphTest`: conformance and stacks under the test harness

- **Milestone** 0.3 · **size** M · **depends on** T46, L05a, L09, C12 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### C14. Export and backfill to R2 in the shared segment format

- **Milestone** 0.3 · **size** M · **depends on** C06, C09, BK01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** One segment format with SC09, written through the `SegmentArchive` port bound to R2

## Milestone 0.4: identity, access and personal data

Decisions: DR-40 to DR-48.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| A03 | `Relation` declarations and the reference evaluator | I02, T04 | L |
| A04 | `Permission` and `Access.policy`, the lint and the lock file | A03 | L |
| A05 | The authorization stage in the command pipeline | A04, T32, T33 | M |
| A07 | The relation index in every store, revocations kept as tombstones | A03, T19 | L |
| A08 | The "any of" lineage leaf | T22, T23 | M |
| A09 | Query restriction | A04, A07, A08, Q03, T27a | L |
| A10 | Postgres row-level security as a compile target | A07, A09, Q07 | L |
| A12 | Spike: RouteLab's classes as permissions | A04 | M |
| A14 | Time: expiry, "as of", windows | A04, A07 | M |
| A15 | Decisions, explain, audit, break-glass | A05, U01 | M |
| I04 | Timeless roots and computed principal ids, keyed digest by default, aliases | I02, T17; DR-41 | M |
| I07 | The identity domain: facts and their fold | I04 | M |
| I08 | The credential store | I07; DR-44 | L |
| I09 | Link tokens, identifier commands, invitations by copied link | I07, I08, T32; DR-43 | L |
| I10 | The `Secret` guard | — (lint half: R02) | S |
| I11 | Device keys and pairing | I04, I07 | M |
| I12 | Device-key authentication on the sync hub, and the offline actor | I03, I11, SP01 | L |
| I13 | Attestations over every id of a submission, judged at receipt | I11, I12 | L |
| I14 | Yielded Auth adapter (pinned beta) | I03, I04, I07; DR-48 | L |
| I15 | Emailed code and magic-link sign-in | I08, I09 | L |
| I16 | Sessions as events, and revocation | I07, I14 or I15; DR-42 | M |
| PD02 | `Personal.field`: commitments, the encrypted sidecar, the key store port, on memory and Postgres | PD01, ID02, T28 | L |
| PD03 | Erasure: `Personal.erase`, `SubjectErased`, purges, and the laws | PD02, T50 | M |
| PD04 | Personal fields on SQLite, key-value and devices; archives and backups | PD03, T44b, BK01 | M |
| RL09 | RouteLab checkpoint G: identity, the policy, personal fields | A10, A12, I06, PD03 | M |
| L12 | Identity Layers | I08, I09, I15 | M |
| SEC03 | The tenancy law over generated two-tenant histories, every query and surface | A09, U01 | M |
| A06 | The receive gate (and the standing admission uses) | A04, A07, SEC02 | M |
| A11 | The access laws in `Verify` | V01, A03, A05, A06, A09 | L |
| A13 | Field visibility (personal fields only) and aggregates | A09, T24, PD02 | M |
| I17 | Laws for identity, and the example | V01, I09, I11, A11 | L |

### Todos

#### A03. `Relation` declarations and the reference evaluator

- **Milestone** 0.4 · **size** L · **depends on** I02, T04 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A04. `Permission` and `Access.policy`, the lint and the lock file

- **Milestone** 0.4 · **size** L · **depends on** A03 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A05. The authorization stage in the command pipeline

- **Milestone** 0.4 · **size** M · **depends on** A04, T32, T33 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Review round 1:** B-18, B-23, `maxContextAge`.

#### A07. The relation index in every store, revocations kept as tombstones

- **Milestone** 0.4 · **size** L · **depends on** A03, T19 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Also (Alchemy amendment):** The declaration hash is in the manifest; the rebuild is `Graph.RelationIndex`

#### A08. The "any of" lineage leaf

- **Milestone** 0.4 · **size** M · **depends on** T22, T23 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A09. Query restriction

- **Milestone** 0.4 · **size** L · **depends on** A04, A07, A08, Q03, T27a · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A10. Postgres row-level security as a compile target

- **Milestone** 0.4 · **size** L · **depends on** A07, A09, Q07 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Also (Alchemy amendment):** `Reconcile` exposes PLAN as data so `alchemy plan` can print it; modes OFF, SHADOW, ON are resource props

#### A12. Spike: RouteLab's classes as permissions

- **Milestone** 0.4 · **size** M · **depends on** A04 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A14. Time: expiry, "as of", windows

- **Milestone** 0.4 · **size** M · **depends on** A04, A07 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A15. Decisions, explain, audit, break-glass

- **Milestone** 0.4 · **size** M · **depends on** A05, U01 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Also (Alchemy amendment):** Audit and break-glass records are events; the alarm on a break-glass event is a manifest alarm

#### I04. Timeless roots and computed principal ids, keyed digest by default, aliases

- **Milestone** 0.4 · **size** M · **depends on** I02, T17; DR-41 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I07. The identity domain: facts and their fold

- **Milestone** 0.4 · **size** M · **depends on** I04 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I08. The credential store

- **Milestone** 0.4 · **size** L · **depends on** I07; DR-44 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** The credential store's tables are created by `Graph.StoreSchema`; on object hosts the driver is the identity unit's storage (the driver the todo leaves out)

#### I09. Link tokens, identifier commands, invitations by copied link

- **Milestone** 0.4 · **size** L · **depends on** I07, I08, T32; DR-43 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** `Delivery` gets `layerSes` and `layerCloudflare` in the Alchemy package, `layerLog` in the core

#### I10. The `Secret` guard

- **Milestone** 0.4 · **size** S · **depends on** — (lint half: R02) · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** The `Secret` guard also refuses a `Redacted` in the manifest

#### I11. Device keys and pairing

- **Milestone** 0.4 · **size** M · **depends on** I04, I07 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I12. Device-key authentication on the sync hub, and the offline actor

- **Milestone** 0.4 · **size** L · **depends on** I03, I11, SP01 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I13. Attestations over every id of a submission, judged at receipt

- **Milestone** 0.4 · **size** L · **depends on** I11, I12 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I14. Yielded Auth adapter (pinned beta)

- **Milestone** 0.4 · **size** L · **depends on** I03, I04, I07; DR-48 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** Mounting Yielded's routes beside the generated `Api` is done in `serve`; note the shared-transaction question for per-execution pools

#### I15. Emailed code and magic-link sign-in

- **Milestone** 0.4 · **size** L · **depends on** I08, I09 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** `RateLimit` fails closed; the Cloudflare binding only offers 10 and 60 second periods, so it serves per-network limits and the SQL driver serves per-identifier limits

#### I16. Sessions as events, and revocation

- **Milestone** 0.4 · **size** M · **depends on** I07, I14 or I15; DR-42 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** Session revocation reaches other units by feed; no resource

#### PD02. `Personal.field`: commitments, the encrypted sidecar, the key store port, on memory and Postgres

- **Milestone** 0.4 · **size** L · **depends on** PD01, ID02, T28 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §3–5

#### PD03. Erasure: `Personal.erase`, `SubjectErased`, purges, and the laws

- **Milestone** 0.4 · **size** M · **depends on** PD02, T50 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §6, §9

#### PD04. Personal fields on SQLite, key-value and devices; archives and backups

- **Milestone** 0.4 · **size** M · **depends on** PD03, T44b, BK01 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §5–7

#### RL09. RouteLab checkpoint G: identity, the policy, personal fields

- **Milestone** 0.4 · **size** M · **depends on** A10, A12, I06, PD03 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4

#### L12. Identity Layers

- **Milestone** 0.4 · **size** M · **depends on** I08, I09, I15 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### SEC03. The tenancy law over generated two-tenant histories, every query and surface

- **Milestone** 0.4 · **size** M · **depends on** A09, U01 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §4

#### A06. The receive gate (and the standing admission uses)

- **Milestone** 0.4 · **size** M · **depends on** A04, A07, SEC02 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Review round 1:** Retitled from "the sync gate"; no `authorizeChain`, no "as of" (A-02).
- **Also (Alchemy amendment):** The gate needs no resource; note that on object hosts it reads grants from the serving unit's replica

#### A11. The access laws in `Verify`

- **Milestone** 0.4 · **size** L · **depends on** V01, A03, A05, A06, A09 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A13. Field visibility (personal fields only) and aggregates

- **Milestone** 0.4 · **size** M · **depends on** A09, T24, PD02 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### I17. Laws for identity, and the example

- **Milestone** 0.4 · **size** L · **depends on** V01, I09, I11, A11 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

## Later, on evidence

Each family starts only on evidence named in its study (placement §12.2 experiments, storage classes §7, blobs §11.1). Decisions DR-60 to DR-63.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| V10 | Spike: can Alchemy's prover read a fold? | V06 | S |
| R06 | `EventModule`, `use`, `mergeModules` | T04, R05, T11, T17 | M |
| R07 | Merging command registries (and query registries) | T35, R04, R06, Q05 | S |
| A16 | Design note: nested groups and a flattened closure (boxed) | A07 | S |
| A17 | Design note: a standing as a capability token (boxed) | A06 | S |
| A18 | Role definitions as events (boxed) | A04, A09 | M |
| P01 | Record the placement decision | DR-60 | S |
| P02 | `ConflictKey`: keys with role paths, from decoded payloads; law:placement-1 | T22, T25 | M |
| P04 | Signals | P02 | M |
| P05 | Postgres: key locks under a safe-frontier fence; activation at the log position | P02, P03, T18, T05–T08 | L |
| P06 | Frontier rows and key-vector positions (a refinement of Q01's positions) | Q01, T27c, P05 | L |
| P07 | Key digests (faults, not attacks; LtHash where authorization relies on them) | P02 | M |
| P08 | Feed protocol, version 1 (a version of SP01's spec) | T12, T14, T16, T19, P06, P07, SP01 | L |
| P09 | Commit tokens across replicas, waiting by position | T32, Q03, P06 | M |
| P10 | Replica host | P08, T36a, Q07 | L |
| P11 | Placement map, anchor index and router | P06 | L |
| P13 | `PlacementSim` and the placement laws | V02, V05, V07, P02, P06 | L |
| P17 | Devices on the feed protocol | P08, T13, T27d, T31 | L |
| P18 | Rule 1′ in every store: stubs, known ids, `BeyondHorizon` | T03, T18, T19 | L |
| P19 | Reach: the recording reader and ghost, and the guard (spike-1) | V01 | M |
| P20 | Horizon tags and the copy rule | P18, P19 | L |
| P21 | Declared walks and the footprint lock | P19, P20, T35 | M |
| SC00 | A storage benchmark in the repository | T02 | S |
| SC02 | Decision note: the storage-class contract | T01; DR-61 | S |
| SC03 | Layout derivation and the columnar codec | SC02 | M |
| SC04 | The `storage` slot and the derived requirements | T11, SC02, P03 | M |
| SC05 | The driver port and the router in the Postgres store | T03, T18, T23, T27b, SC04 | L |
| SC06 | The `series` driver for Postgres, and the mover | SC03, SC05 | L |
| SC07 | Columnar batches in the feed protocol | SC01, SC03, P08, SP01 | L |
| SC08 | `series` on SQLite and the key-value store | SC03, SC05, T31, T44b, T50, T51 | L |
| SC09 | The archive tier | SC06, SC07, BK01 | L |
| SC10 | Access paths in the query registry | SC05, SC06, Q05 | M |
| SC11 | Measurement: the append lock under free tags | SC00, SC01 | S |
| BL01 | Decision note: blob rules | T01; DR-62 | S |
| BL02 | `Blob.Ref` and `Blob.field` | BL01, T11 | M |
| BL03 | `BlobStore` port, memory driver, conformance, `Blobs` service | BL02 | M |
| BL04 | Table drivers: Postgres and SQLite | BL03 | M |
| BL05 | The command check with proof of possession, and the reference index | BL03, T32, T35 | M |
| BL06 | The directory driver and the two combinators | BL03 | M |
| BL07 | The bucket driver | BL03 | M |
| BL08 | Hub blob endpoints and the generated client | BL05, BL07, U01–U03, A05 | L |
| BL09 | Sync: awaited blobs, device uploader | BL05, BL08, P08, P17, T31, I12, SEC02 | L |
| BL10 | The phone driver | BL03 | M |
| BL11 | Garbage collection and audit | BL05 | M |
| BL12 | Query prefetch and device blob selection | BL03, Q03, T27a | M |
| BL13 | Previews and the `ImageResizer` port | BL03 | S |
| BL15 | Sealed blobs and erasure on the subject keys | BL01, I10, PD02 | L |
| BL16 | Retention tiers | BL07, BL11 | M |
| L11 | Archive and blob Layers (absorbs BL14) | SC09, BL07, L04 | M |
| P12 | Authority handover | P08, P11, P13 | L |
| P14 | Free appends outside the root | P03, P08, SC11 | M |
| P15 | The Placer | P04, P10, P12 | L |
| P16a | `UnitHost` port with memory and Postgres-logical bindings | P12, C06 | L |
| L10 | Host-neutral units on `ObjectHost` (absorbs C17) | T31, L09, P16a | L |
| C07 | The unit router and outbox (under P11 and P16) | C06, P11, P16a | XL |

### Todos

#### V10. Spike: can Alchemy's prover read a fold?

- **Milestone** later · **size** S · **depends on** V06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)

#### R06. `EventModule`, `use`, `mergeModules`

- **Milestone** later · **size** M · **depends on** T04, R05, T11, T17 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 1:** After RouteLab's registry cycle is resolved (vocabulary decision 3).
- **Also (Alchemy amendment):** `Registry.merge` yields the fingerprint the manifest and every resource diff on: define it here (order-independent over modules)

#### R07. Merging command registries (and query registries)

- **Milestone** later · **size** S · **depends on** T35, R04, R06, Q05 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)

#### A16. Design note: nested groups and a flattened closure (boxed)

- **Milestone** later · **size** S · **depends on** A07 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A17. Design note: a standing as a capability token (boxed)

- **Milestone** later · **size** S · **depends on** A06 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A18. Role definitions as events (boxed)

- **Milestone** later · **size** M · **depends on** A04, A09 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### P01. Record the placement decision

- **Milestone** later · **size** S · **depends on** DR-60 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P02. `ConflictKey`: keys with role paths, from decoded payloads; law:placement-1

- **Milestone** later · **size** M · **depends on** T22, T25 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P04. Signals

- **Milestone** later · **size** M · **depends on** P02 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** Signals are Effect metrics; list the ones that become alarms

#### P05. Postgres: key locks under a safe-frontier fence; activation at the log position

- **Milestone** later · **size** L · **depends on** P02, P03, T18, T05–T08 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P06. Frontier rows and key-vector positions (a refinement of Q01's positions)

- **Milestone** later · **size** L · **depends on** Q01, T27c, P05 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P07. Key digests (faults, not attacks; LtHash where authorization relies on them)

- **Milestone** later · **size** M · **depends on** P02 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P08. Feed protocol, version 1 (a version of SP01's spec)

- **Milestone** later · **size** L · **depends on** T12, T14, T16, T19, P06, P07, SP01 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** Name the transport port (`FeedTransport`) with three bindings: Effect RPC, object stub, queue

#### P09. Commit tokens across replicas, waiting by position

- **Milestone** later · **size** M · **depends on** T32, Q03, P06 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** The commit token crosses hosts in a response header the generated client reads; say so for the surfaces

#### P10. Replica host

- **Milestone** later · **size** L · **depends on** P08, T36a, Q07 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** The replica host's target is a `SqlClient` from any binding (D1, Hyperdrive, unit SQL)

#### P11. Placement map, anchor index and router

- **Milestone** later · **size** L · **depends on** P06 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** `PlacementMap` bindings: Postgres table, one object, memory; the object's class is declared by the units Layer

#### P13. `PlacementSim` and the placement laws

- **Milestone** later · **size** L · **depends on** V02, V05, V07, P02, P06 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P17. Devices on the feed protocol

- **Milestone** later · **size** L · **depends on** P08, T13, T27d, T31 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** The hub URL a device uses is a stack Output written to a file the app build reads

#### P18. Rule 1′ in every store: stubs, known ids, `BeyondHorizon`

- **Milestone** later · **size** L · **depends on** T03, T18, T19 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Review round 1:** Rule 1′ is decided; no longer waits on O4.

#### P19. Reach: the recording reader and ghost, and the guard (spike-1)

- **Milestone** later · **size** M · **depends on** V01 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P20. Horizon tags and the copy rule

- **Milestone** later · **size** L · **depends on** P18, P19 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)

#### P21. Declared walks and the footprint lock

- **Milestone** later · **size** M · **depends on** P19, P20, T35 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** The footprint lock is an input of `Graph.gate`

#### SC00. A storage benchmark in the repository

- **Milestone** later · **size** S · **depends on** T02 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)

#### SC02. Decision note: the storage-class contract

- **Milestone** later · **size** S · **depends on** T01; DR-61 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** The contract note lists what a class contributes to the manifest: layout hash, indexes, window, retention, schedules

#### SC03. Layout derivation and the columnar codec

- **Milestone** later · **size** M · **depends on** SC02 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)

#### SC04. The `storage` slot and the derived requirements

- **Milestone** later · **size** M · **depends on** T11, SC02, P03 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** The `storage` slot's declaration is serialisable, since the manifest carries it

#### SC05. The driver port and the router in the Postgres store

- **Milestone** later · **size** L · **depends on** T03, T18, T23, T27b, SC04 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** `LayoutMeta` is what `Graph.StorageClassLayout` reads back; expose `Layout.plan(from, to)` as a pure function

#### SC06. The `series` driver for Postgres, and the mover

- **Milestone** later · **size** L · **depends on** SC03, SC05 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** `maintain` and the mover are core functions with a budget and a checkpoint, callable from a schedule and from a resource; partitions ahead is a manifest schedule

#### SC07. Columnar batches in the feed protocol

- **Milestone** later · **size** L · **depends on** SC01, SC03, P08, SP01 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)

#### SC08. `series` on SQLite and the key-value store

- **Milestone** later · **size** L · **depends on** SC03, SC05, T31, T44b, T50, T51 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** `device.retain` pruning runs on the phone; on a unit it is a `Callbacks` job

#### SC09. The archive tier

- **Milestone** later · **size** L · **depends on** SC06, SC07, BK01 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** `SegmentArchive` Layers for R2 and S3 live in the Alchemy package; sealing is a manifest schedule; the bucket's lifecycle rule comes from `retain`

#### SC10. Access paths in the query registry

- **Milestone** later · **size** M · **depends on** SC05, SC06, Q05 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** "A missing index is a registration error" is also a `Graph.gate` check against the deployed layout

#### SC11. Measurement: the append lock under free tags

- **Milestone** later · **size** S · **depends on** SC00, SC01 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Review round 1:** Was "design note: a lane per class" (A-12).
- **Also (Alchemy amendment):** Reduced to a measurement (lanes are not a library concept, `storage-classes.md` §4.11); no manifest change

#### BL01. Decision note: blob rules

- **Milestone** later · **size** S · **depends on** T01; DR-62 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL02. `Blob.Ref` and `Blob.field`

- **Milestone** later · **size** M · **depends on** BL01, T11 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL03. `BlobStore` port, memory driver, conformance, `Blobs` service

- **Milestone** later · **size** M · **depends on** BL02 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL04. Table drivers: Postgres and SQLite

- **Milestone** later · **size** M · **depends on** BL03 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL05. The command check with proof of possession, and the reference index

- **Milestone** later · **size** M · **depends on** BL03, T32, T35 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL06. The directory driver and the two combinators

- **Milestone** later · **size** M · **depends on** BL03 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL07. The bucket driver

- **Milestone** later · **size** M · **depends on** BL03 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL08. Hub blob endpoints and the generated client

- **Milestone** later · **size** L · **depends on** BL05, BL07, U01–U03, A05 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL09. Sync: awaited blobs, device uploader

- **Milestone** later · **size** L · **depends on** BL05, BL08, P08, P17, T31, I12, SEC02 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL10. The phone driver

- **Milestone** later · **size** M · **depends on** BL03 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL11. Garbage collection and audit

- **Milestone** later · **size** M · **depends on** BL05 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL12. Query prefetch and device blob selection

- **Milestone** later · **size** M · **depends on** BL03, Q03, T27a · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL13. Previews and the `ImageResizer` port

- **Milestone** later · **size** S · **depends on** BL03 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL15. Sealed blobs and erasure on the subject keys

- **Milestone** later · **size** L · **depends on** BL01, I10, PD02 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### BL16. Retention tiers

- **Milestone** later · **size** M · **depends on** BL07, BL11 · **detail** [`architecture/blob-storage.md`](../architecture/blob-storage.md)

#### L11. Archive and blob Layers (absorbs BL14)

- **Milestone** later · **size** M · **depends on** SC09, BL07, L04 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### P12. Authority handover

- **Milestone** later · **size** L · **depends on** P08, P11, P13 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** A handover across a deploy: the layout version is checked before a family opens on new code

#### P14. Free appends outside the root

- **Milestone** later · **size** M · **depends on** P03, P08, SC11 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** Ingest units' outbox to keepers is the queue sink of C07

#### P15. The Placer

- **Milestone** later · **size** L · **depends on** P04, P10, P12 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Also (Alchemy amendment):** The Placer's host is a manifest schedule (or a cluster singleton); `dryRun` output is a stack Output

#### P16a. `UnitHost` port with memory and Postgres-logical bindings

- **Milestone** later · **size** L · **depends on** P12, C06 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md) (P16)
- **Review round 1:** P16 split (C-19); the Cloudflare and `ObjectHost` bindings are L09 and L10.
- **Also (Alchemy amendment):** Bindings map one to one onto Alchemy: `ObjectHost` (neutral), `declareHostClass` (Cloudflare SQL), Postgres-logical, memory; jurisdiction and location hint are placement constraints fixed at first deploy

#### L10. Host-neutral units on `ObjectHost` (absorbs C17)

- **Milestone** later · **size** L · **depends on** T31, L09, P16a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Also (Alchemy amendment):** Bindings map one to one onto Alchemy: `ObjectHost` (neutral), `declareHostClass` (Cloudflare SQL), Postgres-logical, memory; jurisdiction and location hint are placement constraints fixed at first deploy

#### C07. The unit router and outbox (under P11 and P16)

- **Milestone** later · **size** XL · **depends on** C06, P11, P16a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Reworded (A-01): routing comes from the placement map, not a home declaration; copies follow rule 1′, not copy-on-`MissingCausalParent`. Split into router and outbox (C-19).
- **Also (Alchemy amendment):** The outbox drains into a `FeedTransport`; the Queue binding is `Cloudflare.Queues.QueueSink`, the retry is a `Callbacks` job, not a hand-set alarm

## Done, withdrawn, merged and split

| Id | Was | Now |
|---|---|---|
| M00 | One authoritative plan every thread starts from (this file) | done: Done in review round 1. Kept current by every pull request that adds, splits or finishes a todo; `scripts/plan-graph.ts` (part of M00's upkeep, first PR that needs it) checks dangling ids and cycles. |
| D00 | One register of open and decided owner decisions | done: Done in review round 1; each milestone starts with an owner session that clears its decisions. |
| T01 | Record the four contract rules | done: Decided 2026-12-10; rule 1′ added 2026-12-11. |
| T26 | Design note: positions | withdrawn: Absorbed by Q01 (`queries.md` §4). |
| T41 | Split the Postgres store file | withdrawn: Merged into T44a: files move straight into the package folders (C-05). |
| T42 | Split the SQLite and key-value store files | withdrawn: Merged into T44a (SQLite) and T44b (key-value). |
| T48b | Documentation rewrite | withdrawn: Absorbed by DOC01–DOC03. |
| L17 | RouteLab migration note | withdrawn: Merged into RL08 (checkpoint F). |
| C01 | Design note: scopes and the home rule | withdrawn: Declared scopes were rejected; the decision is recorded by P01 (A-01). |
| C20 | Cross-scope protocol and home-rule law | withdrawn: Withdrawn with C01. |
| C17 | Scope object on `ObjectHost` | withdrawn: Merged into L10 (A-16). |
| C18 | `GraphCloudflare.layerScopes()` | withdrawn: Merged into L09 (A-16). |
| C19 | Function and Postgres constructs from RouteLab's stack | withdrawn: Split into L05 and L06 (A-17). |
| A01 | Record the authorization decisions | withdrawn: Folded into `decisions/2026-12-identity-and-access.md` items 5–10 and DR-45–DR-47 (A-30). |
| A02 | The authorization side of the actor contract | withdrawn: Merged into I02 (A-06, A-31). |
| I01 | Record the authentication decisions | withdrawn: Folded into `decisions/2026-12-identity-and-access.md` and DR-40–DR-44, DR-48 (A-30). |
| BL14 | Alchemy layers for blobs | withdrawn: Merged into L11 (A-17). |
| T27 | (split, review round 1, C-19) | T27a, T27b, T27c, T27d |
| T36 | (split, review round 1, C-19) | T36a, T36b |
| T44 | (split, review round 1, C-19) | T44a, T44b |
| T48 | (split, review round 1, C-19) | T48a (and DOC01–DOC03) |
| C10 | (split, review round 1, C-19) | C10a, C10b |
| L05 | (split, review round 1, C-19) | L05a, L05b |
| P16 | (split, review round 1, C-19) | P16a (and L09, L10) |

## Renamed ids

Applied on 2026-12-11 (`../decisions/2026-12-domains-and-vocabulary.md`, "Ids for numbered things"): storage-class
todos S00–S11 are SC00–SC11; surface todos S01–S03 are U01–U03; blob todos B01–B16 are BL01–BL16 (bug ids B1–B37
unchanged); the deployment spikes, topologies and decisions are spike-N, topo-N and DS-N; the authorization
catalogue is AC01–AC34; numbered laws are `law:<area>-N`; rule kinds are named.

## What is deliberately not here

- **RouteLab's own pull requests.** The checkpoints RL03–RL09 are the library's side; the execution is in RouteLab
  (`routelab-migration.md`).
- **Composition and joins across queries** (the evaluation's option C), long-running sagas with compensation, and
  a binary generic wire encoding: not planned.
