# graph-eventstore: the rebuild plan

**Date:** 2026-12-11, revised after review round 2. **Status:** the one plan every implementation thread starts from
(review round 1, finding C-01; owner decisions in `../decisions/2026-12-review-round-1.md` and
`../decisions/2026-12-review-round-2.md`). It replaces the index, waves, scope-note tables and dependency picture of
[`2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) and the todo lists inside each architecture study.
**Where this plan and a todo's detailed body differ, this plan wins**: ids, milestone, dependencies, size, the
review notes and amendments listed under each todo, and any **"Done when (0.1)"** line, which replaces the body's
done-when for milestone 0.1. Bodies stay where they were written (the "Detail" link) and hold files and scope.

Words follow [`../decisions/2026-12-domains-and-vocabulary.md`](../decisions/2026-12-domains-and-vocabulary.md);
owner decisions are `DR-…` ids and owner actions `OA-…` ids in [`../decisions/README.md`](../decisions/README.md).
The package layout's one picture is [`../architecture/module-restructure.html`](../architecture/module-restructure.html)
(T44a updates it). Milestone 0.1 is cut into pull requests in the section "0.1 PR sequence" below.

## For every todo

- **Repository:** `~/work/oss/graph-eventstore`, a pnpm workspace. The library is `packages/graph-eventstore`
  (source in `src/`, tests in `src/test/`); its sibling is `packages/json-logic-effect`. Effect 4 (`effect` and
  `@effect/sql-pg` 4.2.1; what changed from 4.1.1 is in
  [`../architecture/effect-4.2-changelog.md`](../architecture/effect-4.2-changelog.md)). Branch from `main`, after
  `plan/integration` is merged (OA-5).
- **Checks:** at the root, `pnpm typecheck`, `pnpm lint`, `pnpm build` and `pnpm test` (CI runs the same, from
  RD01). `pnpm test` needs no database: without `GES_PG_URL` the Postgres suites are skipped and listed.
  A PR that touches a SQL store runs the suite with `GES_PG_URL` against `compose.yaml`'s Postgres 16 and 17
  (PostGIS images) and pastes the summary line. Do not install or download anything without saying so.
- **Read first:** this plan's entry (its notes, amendments and "Done when (0.1)" line), then the detailed body it
  links, then the module-map file and analysis section the body names. Line references move; verify each against
  the code. No brief needs RouteLab's source; where a body cites `RL:` paths, the facts needed are quoted in the
  entry or the study.
- **Rules:** change only what the todo names. A behaviour change comes with a test that fails before it. A todo
  that changes the store contract changes every store in the milestone (in 0.1: memory, SQLite and Postgres; the
  key-value store is out until 0.2, KV00) and the contract tests in the same pull request, **unless this plan
  names its parts**: then each part keeps every store compiling, marks what it cannot yet answer `it.fails` with
  the id of the part that will, and the part that removes old signatures depends on every store's part (T22 and
  T23's halves; T27a, T27b, T27c). A todo that needs an owner decision cites its `DR-…` id and does not decide it
  alone. A todo that changes the sync wire edits `docs/spec/sync-protocol.md` (after SP01). A todo that changes
  stored structure adds a numbered migration (after MG01). No compatibility aliases are kept: the library owes
  today's code and RouteLab no compatibility (round-2 decision 1, DR-15). A PR that changes an API report adds a
  changeset (from REL01). Short names: PG, SQ, KV, Mem, GESC as in the detailed bodies.
- **Sizes:** S = under a day; M = one to three days; L = three to five days; XL = more than a week, which this plan
  splits (no XL remains). In 0.1 **one PR is one row of the PR sequence**; a todo may take several rows, and a PR
  names the todo (and half) it closes. Later milestones get their PR tables when they start.
- **Upkeep:** a pull request that finishes, splits or adds a todo updates this file in the same pull request;
  `scripts/plan-graph.ts` (RD01) checks it in CI.

## Milestones

| Milestone | What ships | Todos |
|---|---|---|
| **0.1** the case, on one machine | the store contract on memory, SQLite and Postgres; queries without materialisation; `Verify` with rules under merge; generated RPC, HTTP and MCP; docs with the side-by-side; one Cloudflare Worker over Neon Postgres through Alchemy, deployed once and destroyed | 93 |
| **0.2** sync and phones | the key-value store rebuilt on the 0.1 contract, sync with a versioned protocol, admission by authoring class with quarantine, skew and layout upgrades, the actor and its authentication port (DR-27), live queries, client atoms | 32 |
| **0.3** materialisation and serverless | the intent algebra, projectors as queries, fold caches, the drain and wake, AWS, reactions, backups, one Durable Object unit | 43 |
| **0.4** identity, access and personal data | relations, permissions and the policy; identity facts, credentials, devices, sign-in; personal fields and erasure | 30 |
| **later**, on evidence | placement, storage classes, blobs, domain modules, boxed notes | 57 |
| **RouteLab migration** | once the library's APIs have settled: RouteLab's canary, audit, migration tool and steps, all in RouteLab's repository (round-2 decision 1) | 10 |

Each milestone ends with a tag, a changelog and the decisions it needed cleared. No RouteLab step gates a library
milestone. Within a milestone the tables list todos in an order that respects every dependency (computed from the
"Depends on" column; a todo may start as soon as its dependencies are merged, so many run in parallel). **Gates**
are todos that are not agent threads in this repository: owner actions (REL02) and the RouteLab milestone's steps
(RouteLab's repository). Q01 and PD01 were owner acceptances; the owner accepted both on 2026-12-11 (DR-07, DR-08),
and PR02 writes what they still call for.

## Milestone 0.1: the case, on one machine

Decisions: all decided on 2026-12-11 (DR-01 to DR-05, DR-07 to DR-11, DR-14, DR-19 and DR-29, with DR-06, DR-12 and DR-15 to DR-18 earlier; `../decisions/README.md`), and the API ergonomics batch's DR-65 to DR-73 on 2026-12-12 (`../decisions/2026-12-api-ergonomics.md`), so the milestone needs no owner session. Owner actions: OA-5 is done (the plan is on `main`); OA-1 after RD01, OA-2 and OA-3 before REL03, OA-4 before DEP01. The first threads: RD01 and PR02 (the decision notes Q01, PD01 and L01 still call for), then (once RD01 is merged) KV00, T02, T04 with R05, T05, T08, T10, T11, T16, T32 and T49. Each PR of the sequence below has a thread brief in [`threads/0.1/`](threads/0.1/README.md), which also holds the launch waves and the progress table.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| RD01 | Repository readiness: CI, lint, toolchain pins, Postgres for threads, changesets, the plan-graph check | — (OA-5: `plan/integration` merged to `main`) | M |
| KV00 | The key-value store leaves the build until 0.2 rebuilds it | RD01 | S |
| Q01 | Owner accepts the query design, which also settles positions (absorbs T26) | T01; DR-07 | S |
| PD01 | Owner accepts the personal-data design | DR-08 | S |
| T02 | Make `pnpm test` self-contained (`GES_PG_URL`) | RD01 | S |
| T03 | One conformance suite driven by capabilities, pinning today's behaviour | T01, T02, KV00 | L |
| T04 | Type-cost benchmark for the registry, at realistic size and with the rebuild's type features | RD01 | M |
| R05 | Composition in the type-cost benchmark | T04 | M |
| MG01 | One layout version per store and one migration runner | T02 | M |
| T05 | Postgres: stop running every query twice | RD01 | S |
| T06 | Postgres: every owned object named per table; payload indexes an option | MG01 | M |
| T07 | Postgres: the sync side table is opt-in | MG01 | M |
| T08 | Postgres: smaller defects, and the event-cache resolver as `SqlResolver` | RD01 | M |
| E01 | Batch the backlink-migration side table, and bound its cache | T08 | S |
| T09 | SQLite: delivery, sequence numbers, cache, parameters | MG01, T03 | M |
| T10 | Chains: `provide`, `compose`, `concatAllIndexed`, typed decode failures | RD01 | M |
| T11 | Registry: refuse bad definitions, real `seal`, `group` → `domain`, delete what nothing reads | RD01 | M |
| T16 | Sync ports leave the files the stores import (break the type cycle) | RD01 | S |
| T17 | The registry stops importing a service | T11 | M |
| T22 | Filter combinators, role paths and their reference matcher | T01, T03; DR-01, DR-06 | M |
| T23 | One SQL filter compiler per SQL store, following the rule | T22, T05, T09 | L |
| T25 | One predicate language with one semantics in three engines | T23; DR-02 | L |
| T32 | A command returns what it created (ids and a commit token) | RD01 | M |
| T33 | Request context replaces `userData`; the `Actor` service | T32; DR-29 | M |
| T34 | Command execution: all violations, reads in the context, optional retry | T33 | M |
| T35 | An immutable, typed command registry; "requirement" everywhere | T34, T04 | L |
| R04 | `.require` accepts a requirement of another registry | T35 | S |
| T49 | An API report per package, including the error catalogue | — | S |
| Q02 | `Query` and `Fold`, and the reference engine (one-shot) | Q01, T22; DR-07 | M |
| Q04 | Requirements are queries | Q02, T34, T35 | M |
| Q05 | A typed query registry | Q02, T35 | M |
| V01 | History generator from the registry | T03, T11 | L |
| V02 | Linear extensions: enumerate, sample, reduce to one swap | V01 | M |
| V04 | Order-independence as a user-facing law (query folds first) | V02, Q02 | M |
| P03 | `Footprint`: watch shapes and free tags from the command registry (the one owner) | T35, V01 | M |
| R01 | The domain map | T11 | S |
| R02 | The domain lint and its baseline | R01 | S |
| R03 | Guide: one file per domain on today's API | R01 | S |
| ER01 | The error catalogue, generated, with wire mappings | T49; DR-14 | S |
| U01 | `Api`: an exposed subset of commands and queries, an RPC group and a typed client | T32–T35, Q05, ER01; DR-10 | L |
| PF01 | Benchmarks: append, query, start-up, bundle size on memory, SQLite and Postgres, with budgets | T02 | M |
| REL01 | Release policy: versions, changesets, provenance, runtimes, peers | T49; DR-11 | S |
| REL02 | Reserve the package names on npm, including `create-graph-eventstore` (owner action OA-2) | DR-12 (the owner's account) | S |
| DOC01 | Docs site skeleton: reference from the API reports, examples type-checked | T49 | M |
| L01 | Decision note: ports and a manifest, never Alchemy in the core | DR-09 | S |
| ID01 | The event id format v1 as a normative spec with test vectors | T02; DR-04, DR-05 | S |
| ID02 | Canonical form v1 in `EventHash`: JCS, NFC, refused strings, the reserved commitment form, golden vectors | ID01; DR-04, DR-08 | M |
| ID03 | Identity modes per tag (`content`, `occurrence` with a nonce) and the `seal()` lint | ID02, T11; DR-05 | S |
| T18 | One chain resolver and one append plan; missing parents refused everywhere | T01, T03, T10, T17, PF01, KV00 | L |
| T19 | Replication and pending chains as shared functions | T16, T18 | L |
| T20 | Reader and writer are derived; no second store instance | T19 | M |
| T21 | Memory store: strict, and simple inside | T18, T20 | M |
| T24 | SQLite decodes; every store reports undecodable rows the same way | T01, T09, T21 | M |
| T27a | Positions in the contract and the memory store | Q01, T21, T23, T24 | L |
| T27b | Positions in the Postgres store | T27a | M |
| T27c | Positions in the SQLite store | T27a, T27b | M |
| T28 | The store service becomes a core plus capabilities | T19, T20, T27c | L |
| T29 | One plain event type; ghosts are opt-in; `stored.persistedAt` as recorded time | T28 | L |
| T30 | A store typed by its registry once | T04, T28, T29; DR-03 | L |
| T43 | The root entry exports the core only | T16, T17, T28 | M |
| T44a | Workspace packages for the Postgres and SQLite stores, split into files on the way | T43, T23, T27c, T28 | L |
| T46 | The testing package | T03, T28, T44a | M |
| T48a | The leftover sweep: no application names in source | T44a | S |
| Q03 | Read-your-writes by token on one store | Q02, T32, T27a | S |
| V03 | Store laws: convergence, conformance, contract, evolution | V02, T03; T22 and T27a for their laws | L |
| V05 | Command explorer with stale snapshots | T21, T32, T34, T35 | L |
| U02 | HTTP with OpenAPI, and MCP tools | U01, ER01 | M |
| L04 | The Alchemy package skeleton, peer range and the canary | L01, T44a | S |
| T47 | Publishable packages | T25, T44a, T46, U01, L04; DR-12 | M |
| REL03 | Release workflow in CI with changesets, provenance and a licence check | T47, REL01, REL02 | M |
| L05a | The Postgres store as a Layer in a Cloudflare Worker (Neon) | L04, T05–T08; DR-19 | M |
| L13 | `serve`: one `fetch` for HTTP, RPC and MCP | U01, U02, T33, L05a | M |
| MD01 | `Model.make` and `Model.kit` | Q05, T35 | M |
| L02 | `Deployment.manifest(model)` | L01, Q05, MD01; DR-09 | M |
| V06 | Rules (`always`, `stable`, `sometimes`) and the static checks | V05, P03, Q02, MD01 | L |
| V07 | Replicas and rules under merge (in-memory replicas) | V06, T19 | L |
| V08 | `Verify.model`: one call, the report, shrinking, stories | V07, T46, MD01, V03, V04 | L |
| V09 | Rule lock and `require` | V08 | S |
| DOC02 | The same domain in Alchemy's package and in this library, side by side | V08, U02 | M |
| L07 | `Graph.StoreSchema` and `Graph.gate` | L02, L04, T06, MG01, V09, R02 | M |
| DEP01 | The 0.1 deploy: one Cloudflare Worker over Neon, deployed once, smoke-tested over HTTP and MCP, destroyed | L05a, L07, L13; DR-18, DR-19 (OA-4) | M |
| AE01 | Type-cost benchmark repaired: fixtures compile and a broken one fails the run; the study's command and model shapes as styles | T04, T30 | S |
| AE02 | `Registry.define`: the registry as one literal grouped by domain, `oneFactPer` required and typed; `.add`, `.seal()` and the identity lint removed | AE01; DR-65, DR-66, DR-67 | L |
| AE03 | Filters as a sentence: `.tracesTo(id, { via })` with a typed path, `.only`, `.where`; the leaf's `lineage` field | AE01; DR-06 | M |
| AE04 | `Query.make` with `description` and plain `params`; `Requirement.make(name, { over, holds, otherwise })` and `.for(params)` | AE03; DR-69 | M |
| AE05 | `Command.make(name, { … })` as one definition object; `Id.existing`; the builder chain removed | AE02, AE04; DR-68, DR-69 | L |
| AE06 | `Command.record(tag, …)`: commands derived from a fact, named by the tag | AE05; DR-67 | M |
| AE07 | `Model.make({ events, commands: [...], queries, rules })`; `Api.make` exposing by value; `underMerge` | AE05; DR-70 | M |
| AE08 | `Commands.run`; a result's `ids`, `all` and `appended`, on the wire too | AE05 | M |
| AE09 | Vocabulary: path agreements (`agree`, `PathAgreementViolated`), `_tag: "Requirement"`, `Memory.layer` and its siblings | AE02; DR-70 | M |
| AE10 | Entry points: the root for model authors, `graph-eventstore/store` for the contract | AE06–AE09; DR-71 | M |
| AE11 | The company example, the side-by-side, the docs site and the README in the new shape; the sketch layer retired | AE10 | M |
| DOC03 | Getting started, one tested page per step, and the `create-graph-eventstore` template | U02, L13, V08, T47, DOC01, DEP01, AE10, AE11 | M |

### Dependencies inside the milestone

```mermaid
flowchart LR
  RD01 --> KV00
  RD01 --> T02
  T02 --> T03
  KV00 --> T03
  RD01 --> T04
  T04 --> R05
  T02 --> MG01
  RD01 --> T05
  MG01 --> T06
  MG01 --> T07
  RD01 --> T08
  T08 --> E01
  MG01 --> T09
  T03 --> T09
  RD01 --> T10
  RD01 --> T11
  RD01 --> T16
  T11 --> T17
  T03 --> T22
  T22 --> T23
  T05 --> T23
  T09 --> T23
  T23 --> T25
  RD01 --> T32
  T32 --> T33
  T33 --> T34
  T34 --> T35
  T04 --> T35
  T35 --> R04
  Q01 --> Q02
  T22 --> Q02
  Q02 --> Q04
  T34 --> Q04
  T35 --> Q04
  Q02 --> Q05
  T35 --> Q05
  T03 --> V01
  T11 --> V01
  V01 --> V02
  V02 --> V04
  Q02 --> V04
  T35 --> P03
  V01 --> P03
  T11 --> R01
  R01 --> R02
  R01 --> R03
  T49 --> ER01
  T32 --> U01
  T33 --> U01
  T34 --> U01
  T35 --> U01
  Q05 --> U01
  ER01 --> U01
  T02 --> PF01
  T49 --> REL01
  T49 --> DOC01
  T02 --> ID01
  ID01 --> ID02
  ID02 --> ID03
  T11 --> ID03
  T03 --> T18
  T10 --> T18
  T17 --> T18
  PF01 --> T18
  KV00 --> T18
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
  T27b --> T27c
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
  T44a --> T48a
  Q02 --> Q03
  T32 --> Q03
  T27a --> Q03
  V02 --> V03
  T03 --> V03
  T21 --> V05
  T32 --> V05
  T34 --> V05
  T35 --> V05
  U01 --> U02
  ER01 --> U02
  L01 --> L04
  T44a --> L04
  T25 --> T47
  T44a --> T47
  T46 --> T47
  U01 --> T47
  L04 --> T47
  T47 --> REL03
  REL01 --> REL03
  REL02 --> REL03
  L04 --> L05a
  T05 --> L05a
  T06 --> L05a
  T07 --> L05a
  T08 --> L05a
  U01 --> L13
  U02 --> L13
  T33 --> L13
  L05a --> L13
  Q05 --> MD01
  T35 --> MD01
  L01 --> L02
  Q05 --> L02
  MD01 --> L02
  V05 --> V06
  P03 --> V06
  Q02 --> V06
  MD01 --> V06
  V06 --> V07
  T19 --> V07
  V07 --> V08
  T46 --> V08
  MD01 --> V08
  V03 --> V08
  V04 --> V08
  V08 --> V09
  V08 --> DOC02
  U02 --> DOC02
  L02 --> L07
  L04 --> L07
  T06 --> L07
  MG01 --> L07
  V09 --> L07
  R02 --> L07
  L05a --> DEP01
  L07 --> DEP01
  L13 --> DEP01
  U02 --> DOC03
  L13 --> DOC03
  V08 --> DOC03
  T47 --> DOC03
  DOC01 --> DOC03
  DEP01 --> DOC03
  AE10 --> DOC03
  AE11 --> DOC03
```

### Todos

#### RD01. Repository readiness: CI, lint, toolchain pins, Postgres for threads, changesets, the plan-graph check

- **Milestone** 0.1 · **size** M · **depends on** — (OA-5: `plan/integration` merged to `main`) · **detail** this plan, "0.1 PR sequence"
- **Review round 2:** New (R2C-01, R2C-02, R2C-07, R2C-08, R2C-09, R2C-24). A GitHub Actions workflow on Node 22 and 24: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, plus a job with a Postgres 16 and 17 service that sets `GES_PG_URL` (advisory until T02 lands, then required). Fix `pnpm lint` (both `.oxlintrc.json` extend a missing `../oxlint-config/base.json`: inline the rules). Pin the toolchain: `engines` and `.nvmrc` (Node 22), one `packageManager` pnpm version that exists and matches CI's corepack. `compose.yaml` with Postgres 16 and 17 for threads. `.changeset/` initialised. `scripts/plan-graph.ts` (parse this plan's index tables, expand ranges, check dangling ids, cycles, milestone order and table order) run in CI. A pull-request template asking for the plan upkeep line. Branch protection is owner action OA-1.
- **Done when (0.1):** CI is green on `main` with every job above; the plan-graph check fails on a dangling id in a scratch edit.
- **Done in PR01:** `.github/workflows/ci.yml` (jobs `check` on Node 22 and 24, `postgres` on 16 and 17, `plan-graph`), root `.oxlintrc.json`, `engines` and `.nvmrc`, `compose.yaml`, `.changeset/`, `scripts/plan-graph.ts` (`pnpm plan-graph`), `.github/pull_request_template.md`. Until T02, the `check` job leaves out the six files that need Postgres (`src/test/Postgres*.test.ts`, `ProjectorSetup.test.ts`) and the `postgres` job is advisory.

#### KV00. The key-value store leaves the build until 0.2 rebuilds it

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** decision register DR-15
- **Review round 2:** New (R2C-04, DR-15). Delete `GraphEventStoreClientKV.ts`, `kv.ts`, `KVStoreMetrics.ts`, `ListenableKeyValueStore*.ts` and `KVGraphEventStore.test.ts`, and the `./kv` entry; keep `PendingChains.ts` (sync uses it). Git history keeps the code for T31. From here "every store" in 0.1 means memory, SQLite and Postgres.
- **Done when (0.1):** the package builds and tests with no key-value store; no 0.1 todo body's "four stores" applies to it.
- **Done in PR03:** the store, its port and in-memory port, its metrics, the `./kv` entry and their tests are deleted. `StreamState.ts` keeps `makeKVStreamStateStore` over an inlined `StreamStateKV` (the four `ListenableKV` methods it used); the tests that ran the KV store as one more store now run the memory store (`InMemoryProjector`, `PushScheduler`) or drop the KV case (`backlinkTag`, `unionCommutativity`, `registry-evolution`). `Cursor.ts` keeps its `kv` envelope kind for T31.

#### Q01. Owner accepts the query design, which also settles positions (absorbs T26)

- **Milestone** 0.1 · **size** S · **depends on** T01; DR-07 · **detail** [`architecture/queries.md`](../architecture/queries.md)
- **Review round 1:** Writing it was done in review round 1; what remains is acceptance and listing every signature T27 changes.
- **Review round 2:** An owner acceptance (a gate, not an agent thread), though an agent writes its PR: the list of every signature T27 changes is written in that PR (R2C-21).
- **Accepted 2026-12-11 (DR-07).** What remains, the list of signatures T27 changes and the accepted status on `queries.md`, is PR02.
- **Done in PR02:** `queries.md` carries the accepted status and §4.1 lists every signature T27 changes.

#### PD01. Owner accepts the personal-data design

- **Milestone** 0.1 · **size** S · **depends on** DR-08 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md)
- **Review round 1:** Written in review round 1.
- **Review round 2:** An owner acceptance (gate). The design as amended in round 2 (erasure ledger, separate key-store database, writers encrypt to the hub, opaque `Personal<A>`).
- **Accepted 2026-12-11 (DR-08).** PR02 records the status on `personal-data.md`.
- **Done in PR02:** `personal-data.md` carries the accepted status.

#### T02. Make `pnpm test` self-contained (`GES_PG_URL`)

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The self-contained `pnpm test` is also what `GraphTest.stack` runs under `Test.make({ dev: true })`: keep the Postgres start-up behind one Layer the Alchemy test can replace
- **From PR01:** drop the `--exclude` flags of the `check` job's test step and the `continue-on-error` of the `postgres` job in `.github/workflows/ci.yml`, and point the `postgres` service's database at `ges` (as in `compose.yaml`).
- **Done in PR04:** `src/test/postgresFixtures.ts` (`GES_PG_URL`, `describePg`, `pgLayer`: the one Postgres start-up of the tests) split from the store-neutral `src/test/fixtures.ts`; the six Postgres files and the eight `src/test/projector/*.pg.test.ts` skip with a one-line reason without `GES_PG_URL`, and `vitest.config.ts` lists the skipped files; `PROJECTOR_IT` is gone (`src/projector/testing.ts` reads `GES_PG_URL`); `src/test/probe.test.ts` deleted. CI: the `check` job runs the whole `pnpm test`; the `postgres` job is required, on `postgis/postgis:{16,17}-3.5-alpine` (the projector emit tests use geometry columns), as is `compose.yaml`. `projector/testing.ts`'s own `layer` stays a second start-up until T40 reshapes it.

#### T03. One conformance suite driven by capabilities, pinning today's behaviour

- **Milestone** 0.1 · **size** L · **depends on** T01, T02, KV00 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Capped (C-19): pin today's behaviour and record new divergences in the analysis table; do not fix them here. Capability names per T28 (`sequenced`, `prunable`, `syncQueue`, `syncInbox`, `syncStatus`; no `frontier`, and no `contexts`, which contract rule 2 makes core on every store).
- **Review round 2:** Lands as two PRs: the harness, capabilities and library fixture with the nine contract files moved and today's behaviour pinned; then the new cases pinned with bug ids. The fixture registry is `examples/library-loans.ts`'s.
- **Second half done in PR24:** `appendContract.ts` (B1 stores nothing, B3, B4, B39, idempotence, one id literal on every store), `multiFilterContract.ts` (B2, B38), `readContract.ts` (read order, B10, B20), `deliveryContract.ts` (B8 via `subscribeToLatestSequence`, B9 through each store's standalone reader and writer layers, `runConformance`'s new `views` argument). Two bugs split so each case marks only the stores that fail it: **B38** is B2's lineage pooling (all stores; T22, T23) and **B39** is B4's ignored window in conflict checks (SQLite, memory; T21, T23); B2 and B4 keep the predicate and empty-context halves. Known bugs today: memory B1 B3 B9 B20 B38 B39; SQLite B1 B2 B4 B8 B9 B10 B20 B38 B39; Postgres B1 B2 B4 B38.

#### T04. Type-cost benchmark for the registry, at realistic size and with the rebuild's type features

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Extended (B-16): realistic payloads from a generator that scales the synthetic shipping-company model to RouteLab's size (about 260 tags; RouteLab's registry stays out of the repository, DR-17), revisions, a 5-tag leaf, a two-hop relation leg, a `Path` of depth 4; a budget (under 2× baseline per command file) and a fallback per feature. Done with R05 in the same folder.
- **Review round 2:** Also measures the shapes that decide the API's form (R2B-10): a fold kit (`fold: (f) => f.reduce(…)`) against the curried `Query.make(…).fold(…)`, definitions from `Model.kit(registry)`, and a `PathRef` type for requirement parameters. R05 lands in the same PR.
- **Done in PR10:** `packages/graph-eventstore/bench/types/` (`gen.mjs`, `run.mjs`, `styles.ts`, `shapes.ts`, `compose.ts`, `RESULTS.md`; root `pnpm bench:types`). Recommends the object-literal style (`defineEvents({...})`): 9.3 s whole program at 600 events against 19.3 s for today's chain; a class per event fails at 600 tags in one registry (TS2589). Every target-API feature is within budget on the literal; the fold kit and `Model.kit` cost the same as their alternatives; confirms DR-03.

#### R05. Composition in the type-cost benchmark

- **Milestone** 0.1 · **size** M · **depends on** T04 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 2:** Same PR as T04 (one PR per row of the 0.1 PR sequence).
- **Done in PR10:** modules check 2.6–3.1× faster than one registry at 600 events, the merge costs at most 0.05 s, seam modules about 1%; the parametrised module of composable-registries §3.3 fails as sketched (TS2322) and compiles with `moduleOver` (imports typed as a plain `Pick`). R06 is to be built on the literal style (`bench/types/RESULTS.md`).

#### MG01. One layout version per store and one migration runner

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §4
- **Review round 1:** Lands before T06, T07, T09 so their schema changes are numbered steps; the layout record also stamps the id format version.
- **Done in PR17:** `src/Migrations.ts` is the runner (its own, not `@effect/sql`'s `Migrator`, which runs every step in one transaction and keeps no layout record): numbered steps 1…n, each in its own transaction under the store's setup lock, recorded in `<table>_schema_meta` (`layout_version`, `id_format_version`, `migration:<n>`). Step 1 is the baseline (today's DDL; nothing for a table at today's `ddl_hash`). A newer recorded layout fails with `StoreLayoutTooNew`; `EventStore.layout` reports `{ version, idFormat }` (memory: constant 1). The id format is stamped as 1; refusing a registry with another one waits for `Registry.idFormat`, which no todo has added yet.

#### T05. Postgres: stop running every query twice

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** When measuring the read path, try `PgClient.queryTextValues` (4.1.6) for `queryEncodedStream` and the feed, which decode rows only to encode them again. Adopt only with a benchmark
- **Done in PR12:** `queryCount` and `queryStream` log `query.compile()`'s text instead of evaluating `query.raw`, and `queryStream`'s predicate details are logged once per query, not in a per-row `Stream.tap`; a test counts executions through `Statement.CurrentTransformer` (one per call). `PgClient.queryTextValues` was not tried (no benchmark in this PR); the per-node `Effect.runSync` in `buildLiveEventNode` (metric and debug log) stays.

#### T06. Postgres: every owned object named per table; payload indexes an option

- **Milestone** 0.1 · **size** M · **depends on** MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6
- **Also (Alchemy amendment):** Every owned object named per table means `Graph.StoreSchema` can host two stores in one database: expose the object list and the DDL hash as data for the manifest
- **Done in PR29:** layout 2 of the Postgres store (step `2 per-table object names`, re-runnable, in the step's transaction) creates `<table>_notify_inserted()` sending on `<table>_inserted` and the trigger `<table>_inserted_trg`, drops `trg_event_inserted`, drops `notify_event_inserted()` once no trigger uses it, and drops `<table>_effective_backlinks` unless something depends on it. The baseline step keeps its frozen DDL (and hash) but a fresh store no longer runs its shared-name statements; `idx_tag` and `idx_synced_at` are dropped at init (outside a transaction, CONCURRENTLY on a table with rows) once `<table>_tag_sequence_idx` is valid, `idx_lineage` once the (tag, ancestor) index is. One `indexState` validity query and one `ensureIndex` helper. `PostgresStoreOptions.payloadIndexes` (default none) replaces the `UserAccountCreated` indexes. `postgresStoreSchema(options)` returns `{ table, layout, objects, ddlHash }` (the Alchemy amendment). Tests: `src/test/PostgresPerTableNames.test.ts` (two stores in one database; a layout-1 table migrates). SQLite's index names (B6's SQLite half) stay with T09.

#### T07. Postgres: the sync side table is opt-in

- **Milestone** 0.1 · **size** M · **depends on** MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The opt-in sync side table is a field of the manifest (`store.syncTable`), so the schema resource creates it only when asked
- **Done in PR31:** `PostgresStoreOptions.trackPending` (default `false`): without it no `<table>_sync_status` table, no row per append, the pending members return nothing, `markEventsSynced` is a no-op and `localStats` counts every event received; with it, the side table as before (created at init outside the numbered steps, like the backlink-migration table, since it does not change the events table). `postgresStoreSchema(options)` takes `trackPending` and returns `syncTable` (the manifest's `store.syncTable`); the side table is in `objects` only then. The legacy `is_replicated`/`is_synced` backfill is deleted rather than made a numbered step: those columns predate the sidecar, every store that had them booted through builds that copied them, and DR-15 keeps no compatibility; it was what re-queued settled events on each boot. A side table left by an earlier build is neither read nor dropped. Tests: `src/test/PostgresSyncTable.test.ts`; the conformance layers set `trackPending: true`.

#### T08. Postgres: smaller defects, and the event-cache resolver as `SqlResolver`

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Replace the hand-written event-cache resolver (PG:173-329) with `SqlResolver.findById` + `RequestResolver.batchN(1000)`; first write a test with two concurrent transactions calling `getById` (a batch must not run on another transaction's connection). Decode per entry; map `NoSuchElementError` to `EventNotFoundError`
- **Also (Effect 4.2.1 note):** Since 4.1.3 a statement under a transaction that has ended fails with `SqlError` "the transaction has already ended". Add two cases to the concurrent-transaction test: (1) a caller inside a transaction is interrupted while a caller outside waits on the same id: the outside caller gets the event, not that error; (2) a failed lookup is not cached (`timeToLive` as a function returning zero for a failure; today PG:306 caches failures for five minutes, as SQ:240 does). Use `SqlClient.activeTransactionConnection` where the code asks "is there a live transaction" (PG:318, PG:2744). `SqlResolver` is unchanged in 4.2.1, so the replacement stands
- **Also (Alchemy amendment):** Add a test for the per-execution pool: a store built, used and closed inside one scope, twice, leaves no cached transaction state
- **Done in PR13 (first half):** B17's list. `getById` inside a live transaction (`SqlClient.activeTransactionConnection`) reads a cache miss on the transaction's connection and does not cache it, so it sees the transaction's own events and never serves a rolled-back one; the cache-hit counter counts hits only; every `PersistedStorageError` carries a message and its cause (`captureContext` no longer returns an empty one); `getLatestSequenceNumber`'s message names its read; an `OptimisticLockError` from `append` is logged at debug, not error; a `live: false` reader on a database the store never migrated fails with `EventStoreSchemaPendingError`; `PostgresStoreOptions.schema` (default `"public"`) replaces the literal `public` in the catalog reads; `subscriptionEventsTotal`, `makeCachedLookup`'s unused `cacheHitsTotal`, the `Chunk` import and the LISTEN loop's unreachable `tapCause` are gone; the stale comments (the duplicate replicated-insert doc, `deleteEvents`' index claim, `append`'s encoding note) are corrected. The `deleteEvents` table scan is noted in a comment (no index covers bare `flat_ids`; one is a schema change). The `SqlResolver` change, the concurrent-transaction cases (PG:2744 still uses `serviceOption`) and the per-execution pool test remain for PR23.

#### E01. Batch the backlink-migration side table, and bound its cache

- **Milestone** 0.1 · **size** S · **depends on** T08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Also owns the migration-cache bound moved from T29 (A-32); rebased explicitly on T08's resolver change.
- **Review round 2:** Also lands T08's second half in the same PR (the `SqlResolver` change it rebases on).
- **Done in PR23 (with T08's second half):** T08: the event cache reads misses with `SqlResolver.findById` + `RequestResolver.batchN(1000)`, batched per transaction, rows decoded per entry, `NoSuchElementError` → `EventNotFoundError`; a failed lookup is not cached (`timeToLive` zero for a failure); a miss outside a live transaction goes through the cache with the transaction service omitted (the 4.2.1 cache runs its lookup in the first caller's context), one inside a live transaction (`SqlClient.activeTransactionConnection`) on its connection, uncached; `getById` and the migrator's ancestor reads share that path. `append`'s "outermost transaction" check (the PG:2744 of the note) asks the depth of `append`'s own, necessarily live, transaction, so it keeps `serviceOption`. Tests: two transactions reading one id at once, an interrupted caller inside a transaction, a failed lookup not cached, a store built and closed in one scope twice. E01: `load` is `SqlResolver.grouped` on `event_id`, `save` a `SqlResolver.void` (one multi-row insert), `queryStream` and `captureContext`'s batch decode apply 16 at a time, order kept: 500 events of a migrated tag read the side table 33-35 times (was 500). The migrator's cache is a `Cache.make` bounded by `cacheCapacity` (`PostgresStoreOptions.backlinkMigrationCacheCapacity`, default 10 000, `DEFAULT_MIGRATION_CACHE_CAPACITY`); the memory and SQLite stores get the default.

#### T09. SQLite: delivery, sequence numbers, cache, parameters

- **Milestone** 0.1 · **size** M · **depends on** MG01, T03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Its sequence-number and delivery fixes are needed for the SQLite store published in 0.1, whatever C04 later rewrites (C-05 considered and kept).
- **Also (second-pass scope note):** SQLite append as one bound `sql.insert(rows)`, chunked by bound-parameter count (make the chunk size an option; a Durable Object allows 100)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6
- **Review round 2:** Depends on T03, which creates the `it.fails` markers for `B8` its done-when turns green (R2C-11).
- **Done in PR32:** SQLite publishes only rows it inserted, after the commit (`B8` off its list); sequence numbers come from a counter in `<table>_schema_meta` (layout 2), so a deleted head's number is not reused; `deleteEvents` invalidates the event cache and a failed lookup is not cached (`B11`); every id, tag, bound and window is a bound parameter (`B22`); `append` is one bound multi-row insert chunked by the `maxBoundParameters` option (default 32,766; 100 for a Durable Object); index names carry the table name (layout 3, SQLite's half of `B6`); `subscribeToLatestSequence` attaches before reading the head; the live path filters by tag before fetching and matches before migrating, and reads a sequence range up to each notification (safe now that rows are published after commit); spans are `graph_eventstore.sqlite.*`. New conformance cases: "delete the head, append, resume from a saved cursor delivers the new event" and "getById after delete fails with `EventNotFoundError`" (green on memory, SQLite and Postgres). The layout contract takes the store's newest layout (`latest`).

#### T10. Chains: `provide`, `compose`, `concatAllIndexed`, typed decode failures

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** `concatAllScoped` is renamed `concatAllIndexed` (A-25: "scope" is retired).
- **Also (second-pass scope note):** One `add` (overloaded with a name) and one `concat(chains, { names })`; un-export `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` and the four free concat functions
- **Done in PR07 (first half):** `provide` and `compose` leave a slot given `undefined` required (B23); a slot name reused with another tag throws; a payload that fails to decode is recorded on its node and fails the append with `ChainExecutionError` ("Payload decoding failed for node …") in every store; `concatAllScoped` defines and types its `"i:name"` names (B29); the concat family refuses a chain on another registry object (B29); `DraftEventChain.Satisfied`, `UnnamedEventCounts` and `getUnnamedEventCounts()` are deleted. The rename, one `add`, one `concat` and the un-exports remain for PR14.
- **Second half done in PR14:** `add(name, event)` and `add(event)` replace `addWithRef`/`add`; `DraftEventChain.concat(chains, { names: "keep" | "indexed" })` replaces `concat(...chains)`, `concatAll` and `concatAllScoped`, whose rename to `concatAllIndexed` (A-25) lands as the `names: "indexed"` mode, not a separate name, since the scope note asks for one `concat`; it refuses chains on different registry types at compile time and an empty list at runtime. The eight builder internals and the four free concat functions are module-private. `src/AGENTS.md` mentions no chain API (nothing to update). T10 is done.

#### T11. Registry: refuse bad definitions, real `seal`, `group` → `domain`, delete what nothing reads

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames `group` to `domain` (vocabulary decision 1); the per-tag options slot of `target-api.md` §1 is the target shape.
- **Review round 2:** `group` is renamed `domain` (an optional label); delete `defineGroups`' typing and `grade`; un-export the helper types listed in redundancy section 3. Defines `Registry.fingerprint` (order-independent over tags; R06 extends it over modules), which L02 and EV02 consume (R2A-25). Lands as two PRs: refusals, real `seal` and deletions; then the rename and un-exports.
- **First half done in PR08:** `add` refuses a registered tag; `addBacklink` refuses the tag itself, a later tag and an unregistered one; `seal()` returns a frozen `{ groups, events, eventId, liveEventNode }` with frozen records and definitions. Deleted: `HistoryGrade`, `GroupMetadata.grade`, the six helper types (`addBacklink` keeps a private `TargetTags`), the commented-out blocks, `schemaGraph` (and the constructor's third argument), `findNodeIndexByTag`; `tagsReaching` builds an adjacency map. The span is `EventRegistry.eventId`; `domain.entity` is dropped rather than set to the tag (`event.tag` carries it). Left for PR15: `group` → `domain`, `defineGroups`' typing, `Registry.fingerprint`, un-exports.
- **Second half done in PR15:** `group` is `domain`, an optional label on `.add`; `defineGroups`, `GroupMetadata`, `groups` and the registry's first type parameter are gone (`EventRegistry<Events>`; `new EventRegistry()` starts at `{}`). `Registry.fingerprint` (`src/Registry.ts`) hashes, per tag, its name, current payload revision index (a new `revision` on each definition: 0, one more per `revisePayload`), backlinks (targets, union, required) and deprecation (successors, not the reason), with `hashCanonical` over a record keyed by tag; the domain, description, rules and migrations are not covered. Un-exported from the package entry (they stay in the module): `WritePayloadSchema`, `PathTerminal`, `AnyPathTerminal`, `RuleFn`, `CommutesOption`, `DeprecationInfo`, `deprecationOf`, `createPathBuilder`, `extractPathSteps`, `tagsReaching`. The type-cost bench keeps its own `GroupMetadata` for the prototype styles.

#### T16. Sync ports leave the files the stores import (break the type cycle)

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Done in PR06:** `src/SyncPorts.ts` holds `Fetcher`, `RemoteEventFetcher`, `FetchEventResponse(Schema)`, the seven store-side sync views from GESC, and also the nine `SyncError` classes with `SyncError`/`SyncErrorSchema` (the fetcher's error type names them, and `SyncProtocol.ts` would pull the knot back in). It imports `effect`, `EventHash`, `LineageEventFilter` and, for `ScopeSelector`, `type SealedEventRegistry` from `EventRegistry`. `scripts/import-cycles.ts` (`pnpm import-cycles`, CI's `check` job): the core knot is 12 modules without `SyncClient`, `SyncProtocol`, `PushScheduler`, `ReplicationStream`; `SyncPorts` sits inside it by design and is exempt from the `Sync*` rule. Export names unchanged.

#### T17. The registry stops importing a service

- **Milestone** 0.1 · **size** M · **depends on** T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No deprecated delegate for `registry.eventId` before 0.1 (C-05): RouteLab's checkpoint A lists the replacement.
- **Done in PR25:** `registry.eventId` and `registry.liveEventNode` are removed with no delegate; `eventIdSchema(registry, tag)` and `liveEventNodeSchema(registry, tag)` in `src/StoreSchemas.ts` replace them (exported from the package entry). A missing id is "not found"; the wrong tag names the event's tag and is not re-wrapped; a storage failure or defect becomes a defect of the decode carrying the store's error (a schema getter can fail only with a `SchemaIssue`, which has no cause), never "does not exist". The path builder and its types are `src/CommutativityPath.ts`; `Commutativity.ts` is `src/AppendChecks.ts` and also holds `ensureEmittable` (it was the registry's last value import of `GraphEventStoreClient.ts`). `EventRegistry.ts` imports `GraphEventStoreClient.ts` not at all.

#### T22. Filter combinators, role paths and their reference matcher

- **Milestone** 0.1 · **size** M · **depends on** T01, T03; DR-01, DR-06 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Adds role paths: `tracesTo(x, { via })`, path-free written `anyRole` (B-10, DR-06). `not` does not ship (DR-01).
- **Review round 2:** Sized M (R2C-25). Changes the filter type in every read, count, subscription and context signature on memory, SQLite and Postgres and their callers; until T23's two halves land, the SQL stores compile an `or` by evaluating leaves through today's builder, and cases they cannot yet answer are `it.fails` with T23's id (the parts rule, "For every todo").
- **Done in PR33:** `FilterExpr` (a leaf, `Filter.or`, `Filter.and`; `Filter.tag(registry, [A, B], options)` as one leaf per tag) replaces the filter list in `queryStream`, `queryEncodedStream`, `queryCount`, `subscribe` and every context entry on memory, SQLite and Postgres; internal list callers (projectors, `SyncServer.fetchByFilter`) pass `Filter.or(...list)`. `filterMatcher(expr)` evaluates each leaf on its own (no pooling, B38 fixed on memory) and a throwing predicate fails (`PredicateEvaluationError`). Role paths: a `tracesTo` entry is ids, `{ ids, via }` or `{ ids, anyRole: true }`; `makeLineageEventFilter` refuses a bare list when the target is reachable by more than one path and a `via` that does not lead to it; memory matches `via` on stored backlink paths. SQL stores: a union of leaves keeps today's list builder (B2, B38 stay); an `and` is built leaf by leaf from the single-leaf builder (exact); a role path matches as `anyRole`, so the role-path conformance case is `it.fails` with `T23` on both. Memory's conflict check keeps ignoring windows (B39, T21). `GetLineageUnion` deleted. T22 is done.

#### T23. One SQL filter compiler per SQL store, following the rule

- **Milestone** 0.1 · **size** L · **depends on** T22, T05, T09 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Lineage leaves match on stored backlink paths when they name a role path; SQLite gains `backlink_paths` (B-10).
- **Review round 2:** Lands as two PRs, one per SQL store (Postgres; SQLite with `backlink_paths` as a numbered migration).
- **Postgres half done in PR40:** `src/PostgresFilterSql.ts` `compileFilter(expr, bounds)` renders `or`/`and` and each leaf (tag, payload predicate, window, `ids`, lineage as one (tag, ancestor) index probe, role paths as `backlink_paths @>` per union member on the way); `queryStream`, `queryEncodedStream`, `queryCount`, the conflict check and the batched `captureContext` (row membership computed per member in SQL) use it. Payload type maps are introspected once per tag. A context that read nothing conflicts with nothing (B4). `subscribe` matches the stored row (stored payload and `backlink_paths`). B2, B4, B38 and T23 come off Postgres's list; a differential test (`src/test/FilterDifferential.test.ts`) checks memory and Postgres against `filterMatcher`.
- **SQLite half done in PR41:** `src/SqliteFilterSql.ts` (`makeSqliteFilterCompiler(registry).compileFilter(expr, bounds)`: each leaf's tag, window, ids, lineage and payload predicate AND-ed, `or` as OR, `and` as AND; payload schemas introspected once per tag) builds the WHERE clause of `queryStream`, `queryEncodedStream`, `queryCount` and the conflict check. Layout 4 (`backlink_paths`) adds the column and back-fills it in sequence order from the stored backlinks, in JS batches (the closure is impractical in SQL); append and `insertReplicatedEvent` fill it. A role path matches on it (`json_extract` at the path's `_id`, one JSON path per union member). Conflict checks honour windows and an empty context conflicts with nothing; `subscribe` matches the stored row before decoding. SQLite's B2, B4, B38, B39 and T23 markers are gone; a differential test (`SqliteFilterSql.test.ts`) compares SQLite with memory and `filterMatcher`. With PR40's Postgres half, T23 is done.

#### T25. One predicate language with one semantics in three engines

- **Milestone** 0.1 · **size** L · **depends on** T23; DR-02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 2:** Making `json-logic-effect` publishable moves to T47 (R2C-27); this todo keeps the semantics and the operator set.
- **Done in PR45 (first half):** `packages/json-logic-effect/src/operators.ts`. The operator set is the SQL compilers' (`SUPPORTED_OPERATORS`: `and`, `or`, `!`, `==`, `===`, `!=`, `!==`, `>`, `>=`, `<`, `<=`, `in`, `var`); `TypedRulesLogic<T>` admits only those, in the compilers' shapes (a field on the left of a comparison; exactly two operands, so the three-operand `<`/`<=` is refused by the type, the compilers and the evaluator); `validateJsonLogic` refuses anything else in untyped input with `JsonLogicError` (exported, extends `Error`, catalogued), and `makeLineageEventFilter` runs it. The Postgres literal-key case is `jsonLogicToPostgresWhere(…, { literalKeys: true })`, passed by the Postgres store; keys are bound by default. Sample constants and the unreachable `date` branch deleted. Still open for PR51: one semantics for null, missing fields, numeric strings and dates in the three engines, and the conformance table test.
- **Done in PR51 (second half):** one semantics (DR-02) in the three engines, over the encoded payload: `json-logic-effect`'s `matchesJsonLogic` is the in-memory engine (`filterMatcher` uses it; `json-logic-js` is gone), and both SQL dialects render the same rules: a missing field equals `null`; a comparison with `null` never matches and is collapsed to no match under `!` (`NOT COALESCE(…, FALSE)`); no coercion (a comparison across the schema's types is decided at compile time: `==` false, `!=` "both present", orderings false); dates compare as their ISO strings (no `::TIMESTAMP`); strings order by code point (Postgres `COLLATE "C"` on orderings, equality untouched so PR40's expression indexes still match); `null` is never an `in` member, and SQLite's array containment checks the element's JSON type. `makeLineageEventFilter`'s predicate is typed over the encoded payload. `introspectSchema` maps a plain `S.Array` to `array`. `src/test/PredicateConformance.test.ts` runs a hand-written table and every operator × field × literal grid (with negations) through `matchesJsonLogic`, the memory store, SQLite and Postgres. T25 is done; packaging is T47.

#### T32. A command returns what it created (ids and a commit token)

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Review round 2:** Until positions land (T27a) the result carries `lastSequenceNumber` and the commit token wraps it as a `Sequenced` value; T27a replaces both with a position (R2C-16).
- **Done in PR09:** `execute` succeeds with `CommandSuccess` `{ ids, namedIds, insertedIds, position, reply }`; `position` is `Sequenced` (`src/Sequenced.ts`, `{ _tag: "Sequenced", sequence }`), the one module T27a changes. `.reply(schema)` makes the handler return `{ chain, reply }`. A chain tag outside `.emits` fails to compile (`EmitsWithin`, from `DraftEventChain.InferDefined`/`InferAppended`) and dies at run time with `UndeclaredEventEmitted` before the append. `version` is optional. The three failure names keep today's names (`PreconditionViolationError`, `OptimisticLockError`, `SchemaError`); T35 renames.

#### T33. Request context replaces `userData`; the `Actor` service

- **Milestone** 0.1 · **size** M · **depends on** T32; DR-29 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Services a command needs are declared with `.uses(Tag)`, not `.requires` (A-05); the test service is `Actor`, not `CurrentActor` (A-06).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Also (Alchemy amendment):** The request context is built by host middleware: name the two adapters (Lambda function URL, Worker `fetch`) as the Alchemy package's
- **Review round 2:** `Actor` in 0.1 is a `Context.Service` whose value type the application declares (DR-29); the pipeline only provides it and removes it for requirements. I02 (0.2) gives the library's own value.
- **Done in PR20:** `src/Actor.ts`: `Actor.Service<A>()` returns `Context.Service<Actor.Identifier, A>` on the one key `"graph-eventstore/Actor"`; `Actor.Any` is that slot. `.uses(Tag)` adds the tag's identifier to the builder's `Services` and to `execute`'s environment (`CommandDefinition`'s fifth parameter `R`); the handler reads it in `.handlerEffect`. The pipeline resolves and validates requirements under `Context.omit(Actor.Any)`, so even `Effect.serviceOption` sees none. `execute(input)`; `withUserData` and the user-scoped precondition builder and types are gone. The registry's `commandSpecs` stores definitions with `R = unknown`. The Lambda function URL and Worker `fetch` adapters that build the request context are named in `Actor.ts` as the Alchemy package's.

#### T34. Command execution: all violations, reads in the context, optional retry

- **Milestone** 0.1 · **size** M · **depends on** T33 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Requirement parameters may be computed only from `getById` and backlink walks; `resolve`'s reader type is narrowed so (B-14, `queries.md` §5). Requirements run in a context without `Actor` (identity-and-access item 7).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Done in PR27:** Requirements resolve and validate with bounded concurrency (`DEFAULT_REQUIREMENT_CONCURRENCY` = 8, per command with `.limits({ requirementConcurrency, contextRowBudget })`), all of them; `PreconditionViolationError` keeps its name and gains `violations` (declaration order, the top-level fields the first's). The context is captured under each read's position, with a slot table (`.query` key, `.queryById` key, requirement index and filter key) in place of the `inv_<key>_<name>` prefix and its two casts. `.queryById` is a pinned filter on its id and tag read in the context; a miss (or another tag) is `Result.fail(SchemaError)`, keeping the three failure names. A `.query`/`.queryById` key declared twice does not compile (`NewQueryKeys`); a computed `.query` key that clashes dies at run time. `HandlerState` is a phantom field, so `require`/`query`/`queryById`/`uses`/`reply` after `handler` and `build` before it do not compile. No reads: no `captureContext`; no pinned read: no `validatedAgainst` (B4 for commands). `.retryOnConflict(n)` wraps the whole pipeline in `Effect.retry` on `OptimisticLockError`. `resolve` takes `(input, facts: FactReader)` with `getById`, `follow`, `followOptional` and no services (B-14). `readContext` takes `{ rowBudget }`; the deployment-sizing comment is gone.

#### T35. An immutable, typed command registry; "requirement" everywhere

- **Milestone** 0.1 · **size** L · **depends on** T34, T04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Renames to **requirement**, not precondition (A-04): `DomainPrecondition.ts` → `Requirement.ts`, `PreconditionViolationError` → `RequirementFailed`, `definePrecondition` → `Requirement.make`. The rule kind is `Rule.always`, so the `grep -ri invariant` check has no exception (A-27).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Review round 2:** Commands are defined from the registry they are typed by (`Model.kit(registry).Command.make`, or `registry.command`), never as free functions (R2B-10). Lands as two PRs: the immutable typed registry with R04; then the "requirement" renames.
- **First half done in PR36:** `src/CommandRegistry.ts` (was `CmdRegistry.ts`) is an immutable value: `new CommandRegistry(eventRegistry)` gives the definitions typed by that registry (`defineCommand`, `definePrecondition`, its methods, not free functions), and `add(definition)` returns a new registry typed `Commands & { [name]: definition }`; a duplicate or non-literal name does not compile (`NewCommandName`) and a duplicate throws at construction. `InputOf`, `InputEncodedOf`, `ErrorsOf` (the requirements' `errorTypeName` literals, from `definePrecondition<const M>`), `EmitsOf`, `ReplyOf`. `CommandDefinition` gains `Name`, `Emits` and `Errors`; `CommandBuilder` gains `Name`. Deleted: `MutableHashMap`, `registerCommand`, `materializeStreamContext`, `PreconditionsBinder`, `bindToCommand`, `CommandExecutionError`, `CommandMetadata.deprecated`, `PreconditionBuilder`'s unread `reg`. The accumulated type costs nothing measurable: the package checks in 2.89 M instantiations against 2.84 M before, the 63 k difference being the two new test files. Left for the second half (PR39): the renames to "requirement" and the removal of `PreconditionViolationError.description`/`.context` (not in this half's list).
- **Second half done in PR39:** `src/DomainPrecondition.ts` is `src/Requirement.ts`, exported as the `Requirement` namespace (`make`, `Builder`, `Refused`, `Outcome`); `definePrecondition` is `Requirement.make(commands, metadata)` (typed by the command registry it is given); `PreconditionViolationError` is `RequirementFailed`, without `description`/`context`; every other `Precondition…` identifier, field and span attribute says `Requirement…` (the changeset `requirement-renames.md` lists each). `grep -riE "invariant|precondition" packages/graph-eventstore/src packages/graph-eventstore/README.md` finds nothing; `packages/graph-eventstore/docs/history/` and `CHANGELOG.md` keep their wording as historical record. T35 is done.

#### R04. `.require` accepts a requirement of another registry

- **Milestone** 0.1 · **size** S · **depends on** T35 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 1:** Fold into T32–T35 if in flight.
- **Review round 2:** Lands in the same PR as T35's first half.
- **Done in PR36:** `.require` takes `PreconditionDescription<I, PReg, F, M>` of any registry; `CombinedContext<Requirements>` types each requirement's context by its own registry. The refused case of §3.2 compiles in `src/test/CommandRegistry.test.types.ts` (two registries sharing `DeviceIssued`'s entry by reference) and runs in `src/test/CommandRegistry.test.ts` over a store of both. Adding a command of a module to a command registry of the merged registry still does not compile (`EventIdBrand` of a tag union is not covariant in the union); that is R07's merge.

#### T49. An API report per package, including the error catalogue

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** An API report for the Alchemy package too: a beta bump that changes its surface is then visible in review
- **Done in PR05:** `scripts/api-report.ts` (`pnpm api-report`, `pnpm api-report:check`, run by CI's `check` job), reports `api/graph-eventstore.api.md` and `api/json-logic-effect.api.md` with an error-catalogue section, budgets in `api/budget.json` (518 and 11: distinct declarations reachable from `exports`; the body's 709 counted every `export` in source). Packages come from `pnpm-workspace.yaml`, so the Alchemy package gets its report when it exists.

#### Q02. `Query` and `Fold`, and the reference engine (one-shot)

- **Milestone** 0.1 · **size** M · **depends on** Q01, T22; DR-07 · **detail** [`architecture/queries.md`](../architecture/queries.md) §1–3
- **Review round 2:** `Query.make` is reached from the registry's kit; the fold takes a kit typed by the sources (`fold: (f) => f.reduce(…)`, R2B-10). Until T27a, `Answer.frontier` carries the store head as a `Sequenced` value (DR-07). `Fold.rows` (the intent algebra, T36a) is out of scope. Written on `queryStream`; T28 renames the call.
- **Done in PR42:** `queryKit(registry)` (`src/Query.ts`) gives `Query`, `Filter` (`tag`, `or`, `and`) and `Id` typed by the registry; `Query.make(name, { params, sources, fold })` with `fold: (f) => …` over a `FoldKit` typed by the sources' `LiveEventNode`s (`src/Fold.ts`: `exists`, `count`, `list`, `reduce`). `Queries.run(q, params, { upTo? })` (`src/Queries.ts`) reads the sources with `queryStream` up to the store head (or `upTo`), sorts them by `(occurredAt, id)`, folds them and returns `{ value, frontier: Sequenced }`. The `OpenLoans` query of §1 runs in the conformance suite on memory, SQLite and Postgres (`src/test/conformance/queryContract.ts`); `src/test/Query.test.types.ts` checks a fold sees only its sources' events. The definition's `result`, `bound` and `freshness` fields (§1, §6, §7) and `Queries.explain` are not in it; `Model.kit` (MD01) assembles this kit later. Q02 is done.

#### Q04. Requirements are queries

- **Milestone** 0.1 · **size** M · **depends on** Q02, T34, T35 · **detail** [`architecture/queries.md`](../architecture/queries.md) §5
- **Review round 2:** Depends on T35, which introduces `Requirement.make` (R2C-11).
- **Done in PR46:** `Requirement.make(commands, metadata, { over, holds, fails })` (and the kit's `Requirement.make(metadata, { over, holds, fails })`) makes a requirement from a query and a condition on its answer: its input is the query's parameters (`.require(key, r, (payload) => params)`), its one read is the query's sources keyed by the query's name (pinned, so the conflict check is what the query reads), and the command answers it by folding that read of its captured context in `(occurredAt, id)` order (`Fold.runInOrder`, shared with `Queries.run`), never the live store. `holds(answer, params)` decides; `fails(params, answer)` may return a `Refused` (subject, message, or which declared error). Errors stay declared in the metadata (`errorTypeName`, `alsoRefusesWith`) rather than §5's error-class `fails`. The builder form (`.input().filters().validate()`) stays for a payload-only check or filters that are not a query. The library fixture (`graph-eventstore-api`'s `src/test/fixture.ts`) and `examples/library-loans.ts` write `LoanBook`'s rule over `OpenLoans`.

#### Q05. A typed query registry

- **Milestone** 0.1 · **size** M · **depends on** Q02, T35 · **detail** [`architecture/queries.md`](../architecture/queries.md) §10
- **Review round 2:** A typed registry only in 0.1; merging with modules is R07, later (R2C-20).
- **Done in PR47:** `src/QueryRegistry.ts`, exported as the `QueryRegistry` namespace (one export, within the API budget): `QueryRegistry.make(registry).add(q)` returns a new immutable registry typed by one event registry whose type records each query under its name (`QueriesOf`, `QueryName`, `QueryOf`); a duplicate name, a name that is not a literal or a query of another event registry does not compile, and a duplicate also throws when the registry is built. `ParamsOf` and `AnswerOf` (`src/Query.ts`, re-exported by the namespace) also take a registry and a name: `ParamsOf<typeof queries, "OpenLoans">`. `AnswerOf` of a single query was `never` (a query's contravariant `sources` never matched `unknown` parameters) and is fixed; `src/test/QueryRegistry.test.types.ts` compares exactly. The machinery repeats `CommandRegistry`'s pattern rather than sharing it (the shared part is one conditional type and one `hasOwn`).

#### V01. History generator from the registry

- **Milestone** 0.1 · **size** L · **depends on** T03, T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **First half done in PR37:** `src/laws/History.ts` (internal; no entry exports `laws/` until T46): the `HistoryPlan` type (tags, parents as indices of earlier events, payload seeds, logical times) and `arbitrary(registry, { maxEvents, maxRootsPerTag, sharing })`, interpreting raw fast-check choices so every shrink is still a well-formed plan. Deprecated tags never appear; optional and union backlinks; `{ pathA, pathB }` and `{ convergesTo, via }` rules hold by choosing the meeting ancestor (or a way to skip the rule) first. Optional keys `addBacklink` added are always filled when they can be, since the plan cannot run `migrate` to see what readers derive. `src/laws/History.test.ts`: 500 runs per fixture (library, `unionCommutativityContract.ts`'s registry, library with a deprecated tag).
- **Second half done in PR43:** `realise(registry, plan)` gives satisfied `DraftEventChain`s, one per connected part of the plan (nodes `e<index>`, payloads from `Arbitrary.schema` of the current payload by seed, encoded; `occurredAt` from the logical time); `append(chains)` returns ids by plan index; `tryAppend` and `accepted(registry, options)` are the rejection fallback through a fresh memory store (commutativity refusals discarded and counted in `stats()`, any other failure throws). Tests: 200 runs per fixture append and agree with the plan (stored backlinks and rule paths), the discard rate is printed and under 20% (0% on both fixtures), every plan fast-check shrinks through is well-formed and appends.

#### V02. Linear extensions: enumerate, sample, reduce to one swap

- **Milestone** 0.1 · **size** M · **depends on** V01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** States per use what is exhaustive (bound, count printed), sampled (seed, count) or reduced; reports "sampled k of N" (B-17).
- **Done in PR48:** `src/laws/Orders.ts` (internal, like `History.ts`): orders are arrays of plan indices over any `Dag` (`History.HistoryPlan` is one). `all(dag, { limit })` is a lazy backtracking generator over Kahn's choices; `count(dag)` is exact (bigint, by dynamic programming over down-sets, `undefined` past `maxStates`); `sample(dag, n, seed)` gives up to `n` distinct seeded Kahn walks (mulberry32; not uniform); `adversarial(dag, { replicaOf })` gives oldest-first, newest-first and replica-0-first (default replicas: connected parts alternate); `batchings(order)` all 2^(n−1) contiguous cuts, lazy; `singleSwap(orderA, orderB, differs)` bubbles A towards B and returns the first adjacent swap of unrelated events where `differs` flips; `downSets(dag, { limit })` lazy. `choose(dag, { exhaustiveUpTo: 8, samples: 200, seed })` applies 3.4's bounds and returns a `Coverage` (`Exhaustive` with bound and count, `Sampled` with seed, k and N, or `Reduced` with the swap) that `describe` prints. Tests: on random DAGs of up to 7 events and generated library histories `all` equals a naive permutation filter and `count`; `singleSwap` on a last-root-wins fold.

#### V04. Order-independence as a user-facing law (query folds first)

- **Milestone** 0.1 · **size** M · **depends on** V02, Q02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Query folds in 0.1; the declared-projector half after T36a (0.3), whose creating-event rule decides "by construction" (B-09).
- **Review round 2:** Depends on Q02 for query folds; the body's T36 dependency and `projector/ModelTable.ts` belong to the declared-projector half after T36a (0.3).
- **Query-fold half done in PR54:** `src/laws/OrderIndependence.ts` (internal, like `Orders.ts`): `check(fold, { dag, events }, options)` folds every arrival order of the events the fold sees (`sees`; the others are not ordered) up to 8 of them, beyond that `Orders.choose`'s seeded samples and adversarial orders, and, given the engine's `batchOrder`, every batching of each (seeded beyond 2^7) with each batch sorted by it; on a difference `Orders.singleSwap` reduces it to one adjacent swap and `describeDependence` prints the two events and the answer either side. A `footprint` (cells an event touches) runs one order per Mazurkiewicz trace (`traceRepresentatives`, a sleep-set search; checked against normal forms); every run reports orders run against orders possible. `orderIndependent(query, { registry, params, footprint, equals })` generates histories (`History.accepted`), appends each to a fresh memory store, reads the sources per parameter value and fails with `OrderDependence`; `exists`, `count` and `list` are reported by construction, not run. The declared-projector half (`orderClass(projector)`, intents as footprints) stays with T36a (0.3).

#### P03. `Footprint`: watch shapes and free tags from the command registry (the one owner)

- **Milestone** 0.1 · **size** M · **depends on** T35, V01 · **detail** [`architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)
- **Review round 1:** Moved to 0.1 because V06's lint needs it; it replaces V06's planned `laws/Footprint.ts` (A-20).
- **Review round 2:** Defines the watch-shape type it needs itself; P02 extends it with role paths and refinements later (R2A-27).
- **Done in PR49:** `src/Footprint.ts` (internal: not exported from the package entry, so no API change): `WatchShape` `(tag, anchor)` with anchor an ancestor tag, `self` (an `ids` leaf) or ⊤; `Footprint.of(command, eventRegistry)` probes the command's own pipeline with 32 seeded inputs from `Arbitrary.schema` of its input against a memory store that records the filters at `captureContext` and stops the run there; `all`, `shapes`, `freeTags`, `report` (one record per command: pins, reads, emits with the shapes they register under, probes reached, misses named); `Footprint.recorder()`, a layer over a real store, is the backstop. law:placement-12 and role paths are left to P02 and later.

#### R01. The domain map

- **Milestone** 0.1 · **size** S · **depends on** T11 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Done in PR26:** `src/DomainMap.ts` (`DomainMap.domainMap(registry, { commands?, unassigned? })`: per domain its tags, imports and surface; cross-domain links and edges with counts; cyclic components (Tarjan) each with `breakBy`, the edges to cut by the heuristic "drop the edge with the fewest links until acyclic"; per command the domains of its emits; unlabelled tags in `"(none)"`), with `toMermaid`, `toDot` and `toMarkdown` (inline-snapshot tested). A test greps that no library file under `src/` other than `EventRegistry.ts` and `DomainMap.ts` reads `.domain` (tests may read it). The package README has the paragraph and the library example's diagram, checked against `toMermaid`.

#### R02. The domain lint and its baseline

- **Milestone** 0.1 · **size** S · **depends on** R01 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Also (Alchemy amendment):** The domain lint runs in `Graph.gate` as well as in CI
- **Done in PR26:** `src/DomainLint.ts`: `checkDomainMap(map, baseline, rules?)` (a plain function, for `Graph.gate` later) finds `NewLink`, `StaleBaselineEntry`, `NewCycle` (a cyclic set the baselined links alone do not form) and, from rules as data (`{ deny: [from, to] }` with `"*"`, `{ surface }`, `{ everyEventLinks }`), `RuleBroken` and `MissingLink`; each prints the event, the key and the baseline line `From -> To: Tag.key -> Target`. `baselineOf(map)`, `parseBaseline`, and `expectDomainMap(registry, { baselinePath, rules? })` for tests, which rewrites the file when `GES_UPDATE_DOMAIN_BASELINE` is set. "Domain X may not link to domain Y" is `{ deny: ["X", "Y"] }`.

#### R03. Guide: one file per domain on today's API

- **Milestone** 0.1 · **size** S · **depends on** R01 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Done in PR30:** `packages/graph-eventstore/docs/guides/registry-by-domain.md` (the chain continued across files, the order of files as an order of tags, seam events in the linking domain's file, command files typed by the whole registry and added to one `CommandRegistry`, how `DomainMap` gives the order (edges), the cycles to break and the seams (imports, surface), the example's Mermaid map, and that the split changes nothing for the checker, citing `composable-registries.md` §4), linked from the package README. The example is split into `examples/library/{catalog,lending,registry,commands-lending}.ts` with `examples/library-loans.ts` as the runnable entry; the conformance fixture `src/test/conformance/libraryRegistry.ts` re-exports the registry from `examples/library/registry.ts`, so the package `tsconfig.json`'s `rootDir` is the package (`noEmit` only; tsup builds `dist`).

#### ER01. The error catalogue, generated, with wire mappings

- **Milestone** 0.1 · **size** S · **depends on** T49; DR-14 · **detail** [`architecture/operations.md`](../architecture/operations.md) §3
- **Done in PR21:** `src/ErrorCatalogue.ts` declares `ErrorCatalogue`, one entry per error tag (layer, `kind` expected/defect, `retryable`, `public`, `legacy` for sync, replicator, lease and projector errors that leave the published entries in T43, `http`, `mcp` as `tool-error`/`internal-error`, `sync` verdict, meaning). `scripts/error-catalogue.ts` (`pnpm error-catalogue`, `pnpm error-catalogue:check`, run by CI's `check` job after `api-report:check`) writes `api/errors.md` and fails when an exported error class in the API reports' error-catalogue sections has no entry, or an entry names none. 44 tags today; the `query` and `surface` layers are empty until their errors exist (`ConflictRetryExhausted`, `QueryBoundExceeded`, `Forbidden`, `NotFound` come with the todos that add them).

#### U01. `Api`: an exposed subset of commands and queries, an RPC group and a typed client

- **Milestone** 0.1 · **size** L · **depends on** T32–T35, Q05, ER01; DR-10 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S01)
- **Review round 1:** Renamed from S01 (A-14). Takes queries from Q05 from the start (C-19).
- **Also (Alchemy amendment):** `Api` exposes a single `fetch` (Effect `HttpApp`) so one host mounts HTTP, RPC, MCP and sync
- **Review round 2:** Signatures (R2C-17): `Api.make(model, { expose: { commands, queries }, access? })`; `Api.clientHttp(api, { baseUrl })` and `Api.clientInProcess(api)`; one `HttpApp` (`fetch`); a refusal travels as the error catalogue's tagged JSON with the status from ER01. New package `packages/graph-eventstore-api`, scaffolded from the core's `tsconfig` and `tsup` settings. Lands as two PRs: the declaration and RPC group; then the clients and the request-context middleware.
- **Done when (0.1):** a test calls a fixture command and a query through `clientHttp` against the `HttpApp`, and through `clientInProcess`, with the same results; a refusal arrives as its catalogue tag (the body's "web page" is not in 0.1).
- **Done in PR55 (first half):** new package `packages/graph-eventstore-api` (`src/Api.ts`, `src/Rpc.ts`). `Api.make({ registry, commands, queries }, { expose: { commands, queries } })` takes the exposed names (none by default; an unknown name, a name given twice, or a command and a query of one name throw); `api.group` is an `RpcGroup` with one procedure per exposed command (the encoded input in, decoded by `execute`) and query (its parameters in, `{ value, frontier }` out); `api.handlers` runs them; `Api.layerHttp` mounts the group at `/rpc` on a host's `HttpRouter` (HTTP protocol, JSON serialization) and `Api.toWebHandler(api, storeLayer)` serves it as one `fetch`. Failures are catalogue tags: `RequirementFailed` (typed `Refusal<ErrorsOf>`), `InvalidInput` (400, new, layer `surface`), `ConflictRetryExhausted` (409, retryable, new; wraps `OptimisticLockError`), `ChainExecutionError`, `PersistedStorageError` (detail dropped); defects reach the caller without detail. `httpStatusOf` reads a tag's status from `ErrorCatalogue` (RPC answers are framed in a 200; per-error statuses are for PR61's HTTP surface). Still open for PR58: `clientHttp`, `clientInProcess`, request-context middleware; `access` waits for the access policy.
- **Done in PR58 (second half):** `src/Client.ts`, `src/Middleware.ts`. `Api.make(model, { expose })` now takes a `Model` (PR52 merged first; the brief's default). `Api.clientHttp(api, { baseUrl, path?, headers?, fetch? })` is an Effect `RpcClient` of the group over HTTP with JSON (scoped; `fetch` defaults to the global one); `Api.clientInProcess(api, { headers? })` calls the handlers (`api.procedures`) directly in the caller's fiber, its calls needing `Api.Requirements<api>` (the store, and any `.uses` service no middleware provides). `Api.withRequestContext(api, context)` is the request-context middleware: `context({ procedure, headers, payload })` returns an Effect `Context` of the services it provides (the `Actor`), which the handlers no longer need; it cannot refuse (that is `access`), and a defect in it reaches the caller without detail. U01 is done for 0.1 except `access`, which waits for the access policy.

#### PF01. Benchmarks: append, query, start-up, bundle size on memory, SQLite and Postgres, with budgets

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/operations.md`](../architecture/operations.md) §4
- **Review round 2:** The sync and key-value rows of `operations.md` §4 move to PF02 (0.2) (R2C-19).
- **Done in PR18:** `packages/graph-eventstore/bench/runtime/` measures append (one event; chains of 10 and 100), query (by tag, by lineage, with a payload predicate; cold and warm at 1,000 and 10,000), start-up (10,000 and 100,000) and bundle size (every `exports` path) on memory, SQLite and Postgres; `RESULTS.md` holds the numbers, `budgets.json` the budgets (measured value plus the margin stated there), `compare.ts` fails a run over budget, and the non-blocking `Bench` workflow runs it nightly. Found: the memory store's `insertReplicatedEvent` copies the whole graph per event, so loading N events is quadratic (start-up 9 s at 10,000), and SQLite's one-event append is over §4's first budget; both are T18's or later work to judge, not PF01's.

#### REL01. Release policy: versions, changesets, provenance, runtimes, peers

- **Milestone** 0.1 · **size** S · **depends on** T49; DR-11 · **detail** [`architecture/release.md`](../architecture/release.md) §2–3
- **Review round 2:** The changeset-per-API-change check is wired to T49's report here, right after T49, not at REL03 (R2C-09).
- **Done in PR11:** `RELEASING.md` states `release.md` §2–3 as policy (versions, what is API, changesets, deprecation, peers, provenance, licences, runtimes). `scripts/changeset-check.ts`, run on every pull request by the `Changeset` workflow, fails when `api/*.api.md` changed against the base and no `.changeset/*.md` was added; an empty changeset or the `no-changeset` label says "no release note needed". Publishing, provenance and the licence check stay REL03's.

#### REL02. Reserve the package names on npm, including `create-graph-eventstore` (owner action OA-2)

- **Milestone** 0.1 · **size** S · **depends on** DR-12 (the owner's account) · **detail** [`architecture/release.md`](../architecture/release.md) §4
- **Review round 2:** An owner gate, not an agent thread (R2C-21, R2C-27).

#### DOC01. Docs site skeleton: reference from the API reports, examples type-checked

- **Milestone** 0.1 · **size** M · **depends on** T49 · **detail** [`architecture/release.md`](../architecture/release.md) §5
- **Review round 2:** The "Deploying" page is DOC03's (one owner, R2C-26).
- **Done in PR22:** `docs-site/` is a VitePress 1.6.4 site (§5 names no tool; static, no server). `scripts/docs-site.ts reference` generates `docs-site/reference/` (git-ignored) from `api/*.api.md` (one page per package), `api/errors.md` and `docs/spec/*.md`, links outside the page rewritten to GitHub; `scripts/docs-site.ts examples` extracts every `ts example` block to `packages/graph-eventstore/examples/docs/` (git-ignored) and runs `tsgo -p examples.tsconfig.json`; examples import the package by name and check against `dist`. `pnpm docs:build`, `pnpm docs:examples`, `pnpm docs:dev`; CI's `docs` job runs the examples and the build (no deploy). Pages: home and "Contributing to the docs"; the rest of §5 stays with DOC02–DOC04.

#### L01. Decision note: ports and a manifest, never Alchemy in the core

- **Milestone** 0.1 · **size** S · **depends on** DR-09 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Accepted 2026-12-11 (DR-09);** PR02 writes the note.
- **Done in PR02:** [`../decisions/2026-12-deployment-boundary.md`](../decisions/2026-12-deployment-boundary.md).

#### ID01. The event id format v1 as a normative spec with test vectors

- **Milestone** 0.1 · **size** S · **depends on** T02; DR-04, DR-05 · **detail** [`spec/event-id.md`](../spec/event-id.md)
- **Review round 1:** Spec written in review round 1; this todo generates `test-vectors/event-id-v1.json` from a reference function and adds the vector test.
- **Review round 2:** Generates the vectors from the spec as amended in round 2 (derived salts and nonces, `rev`, personal array elements, absent optionals, recommended schema encodings, the receiver-side refusals); the vector suite also runs under Hermes once 0.2 adds that job.
- **Done in PR16:** `packages/graph-eventstore/test-vectors/`: `reference.ts` (JCS, NFC, the refusals, derived salts, nonces and reaction seeds, commitments, `rev` outside the preimage, the receiver's checks; only `@noble/hashes`), `cases.ts` (one or more cases per bullet of spec §8), `generate.ts` (`pnpm --filter graph-eventstore vectors`) writing `event-id-v1.json` (60 cases), and `eventIdVectors.test.ts` (the file equals a regeneration; every case holds from the file alone; today's `hashEvent` equals the vector id exactly on the cases §7 says agree; Effect's JSON codec still encodes each recommended schema as pinned). Spec §1's id length corrected to 56 and the clarifications listed under spec §8.

#### ID02. Canonical form v1 in `EventHash`: JCS, NFC, refused strings, the reserved commitment form, golden vectors

- **Milestone** 0.1 · **size** M · **depends on** ID01; DR-04, DR-08 · **detail** [`spec/event-id.md`](../spec/event-id.md) §3–4
- **Review round 1:** Existing golden hashes must not change for payloads with no NFD string, NUL or lone surrogate; checking existing data is RL02's, in the RouteLab migration milestone. `Personal.field` itself is PD02 (0.4); only the commitment encoding and its vectors ship here.
- **Review round 2:** Implements the amended spec: the reserved `$nonce` and `$personal` members declared in the payload schema, `rev` in the stored form outside the preimage, strict decoding (`onExcessProperty: "error"`), and the receiver-side canonical checks (`PayloadNotCanonical`) on every store's replicated insert.
- **Done in PR28:** `src/EventHash.ts`: `canonicalStringify` is JCS with the refusals (`PayloadNotCanonical`, public, with `CanonicalRefusal`), `normalizePayload` (the encode step's NFC pass, run by `resolveChain`; a refusal fails the append with `ChainExecutionError` naming it), `checkCanonical` (spec §6, run first by `checkReplicated`, so `insertReplicatedEvent` and `replicateFromRemote` refuse on all three stores, and by the sync server on a pushed chain), `derivePersonalSalt`, `personalCommitment`, `PersonalCommitmentSchema`, `OccurrenceNonceSchema` (internal until ID03 and PD02 use them). `rev` stored beside each event (SQLite layout 5, Postgres layout 3, memory), on `LiveEventNode`, `EncodedEventNode`, `FetchEventResponse` and `PersistedEvent`; the registry refuses `$nonce`/`$personal` as a tag's own members; stored payloads decode with `onExcessProperty: "error"` (memory, Postgres, backlink migration; SQLite does not decode). The vector test runs every vector through `EventHash`; `golden-hashes.test.ts` unchanged; conformance `canonicalFormContract.ts`. Not done: `Canonical.raw` (spec §3 rule 4): a receiver requires NFC everywhere, so a raw field needs a receiver-side exemption that the registry must carry first.

#### ID03. Identity modes per tag (`content`, `occurrence` with a nonce) and the `seal()` lint

- **Milestone** 0.1 · **size** S · **depends on** ID02, T11; DR-05 · **detail** [`spec/event-id.md`](../spec/event-id.md) §5
- **Review round 2:** One slot syntax: `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }`; the lint requires `occurrence` or a key for tags with no actor backlink, and a key or `content-per-run` for tags with a personal field (spec §4.1, §5).
- **Done in PR34:** `.add` takes `identity` (`IdentityMode`, default `"content"`) and `actorBacklinks` (the backlink keys that carry the act's actor: the brief's fallback, since actor-marked backlinks, `actor("Tag")`, are I02's in 0.2). An `occurrence` tag's payload schema declares an optional `$nonce`; `resolveChain` adds `$nonce` = `deriveOccurrenceNonce(seed, tag, indexInChain)` (`src/EventHash.ts`, spec §4.1) before hashing, from the seed `append(chain, { seed })` passes (a command run draws one with `drawCommandSeed` and keeps it across `retryOnConflict`; a bare append draws one when the chain needs it). A key and `content-per-run` hash as `content` (spec §5's table; the brief's "a key hashes only the key fields" is not what the spec says, and the spec wins). `seal()` throws listing every refusal: no actor backlink and neither `occurrence` nor a key; a personal field (a `PersonalCommitment` member, found by `personalFieldsOf`) on plain `content`. Deprecated tags are skipped. `.add` and `.revisePayload` refuse a key naming an unknown or personal field; `.add` refuses an undeclared actor backlink. Test fixtures and the library example declare keys (ids unchanged); `src/test/IdentityModes.test.ts` runs the occurrence and key vectors through `resolveChain`. Not done: `Registry.fingerprint` does not cover the mode.
- **Replaced (DR-66, PR102):** the `seal()` lint is gone with `.seal()`: `Registry.define`'s `oneFactPer` type refuses the content modes without an `actor`, and `define` itself refuses a personal field under plain `"content"`.

#### T18. One chain resolver and one append plan; missing parents refused everywhere

- **Milestone** 0.1 · **size** L · **depends on** T01, T03, T10, T17, PF01, KV00 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** PF01 runs before it, so the rewrite is measured.
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** In the Postgres `append`, send the insert and the `MAX(sequence_number)` read as one `sql.batch` (PG:2876, 2915), and the advisory lock with the first read. The pending-row insert depends on `RETURNING`; after T07 it is off by default, and when on it becomes a CTE of the insert. The property test uses `Arbitrary.checkEffect`, which hung on non-blank string filters before 4.2.1
- **Review round 2:** Lands as two PRs: one append plan shared by the three stores with no behaviour change (a property test); then missing parents refused everywhere and the Postgres `sql.batch` append. The 4.2.1 note belongs to the second. Its body's "four stores" are three (KV00).
- **First half done in PR35:** `src/ChainResolution.ts` (`resolveChain(registry, chain, now)`) and `src/AppendPlan.ts` (`planAppend(registry, chain, { now, checkConflicts, parents, missingParents, backlinkPaths, derivePending, commutativity })`, returning `{ events, namedIds }`); the store's conflict check runs inside the plan, after the ids are known and before the parents read (Postgres takes its advisory lock there). `missingParents: "accept" | "refuse"` keeps today's split (SQLite refuses with `ChainExecutionError`); the second half removes the option and refuses with `MissingCausalParent`. `src/test/AppendPlan.test.ts` checks 500 random chains against the old path.
- **Second half done in PR38:** `planAppend` has no `missingParents` option: an external parent neither in the chain nor stored fails the append with `MissingCausalParent` (`{ id, tag, backlink }`: the parent, the event's tag and the backlink key; `tag` and `backlink` are optional fields, as `insertReplicatedEvent` raises it with `id` alone) on all three stores, and the `B1` markers are gone. The property test now also checks that a chain with a missing parent is refused by the plan and the memory store and stores nothing. Postgres `append`: the advisory lock goes out with the first statement (the conflict read, else the parents read, else the insert) and the insert, its pending sync rows (a CTE of the insert; PR31 has not made them opt-in yet, so they are always on) and the `MAX(sequence_number)` read as one `sql.batch`; `src/test/PostgresAppendRoundTrips.test.ts` counts round trips 6/7/8 before, 3/4/5 after (no external parent / a stored parent read / validated against a context).

#### T19. Replication and pending chains as shared functions

- **Milestone** 0.1 · **size** L · **depends on** T16, T18 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 2:** Lands as two PRs (shared `replicateFromRemote` and `checkReplicated`; then the pending-chain builder). Three stores (KV00).
- **First half done in PR44:** `src/Replication.ts`: `checkReplicated(registry, event, parents)` re-hashes the event (`ContentAddressMismatch`), refuses a tag the registry does not declare (new `UnregisteredEventTag`, catalogued 400, sync `refused`), refuses an absent parent (`MissingCausalParent`) and a parent of an undeclared tag (`InvalidBacklinkTag`), and returns the derived closure; every store's `insertReplicatedEvent` runs it before its "already held" shortcut. `replicateFromRemote(inbox, eventId)` over `{ has, insertReplicated }` and `Fetcher` (held → `AlreadyExists`; fetch, re-hash against the requested id before any parent is fetched, parents depth-first, insert → `Fetched`; a failed fetch is a `PersistedStorageError` with the remote's error as `cause`) is the one implementation on memory, SQLite and Postgres (which died before). `SyncServer` maps the two new refusals to a non-retryable `SyncPersistenceError`, the replicator `UnregisteredEventTag` to `ReplicationIntegrityError`. Conformance: `test/conformance/replicationContract.ts`. B21 fixed. Still open for PR50: `buildPendingChains`, `isPending`.
- **Second half done in PR50:** `src/PendingChains.ts` `buildPendingChains(rows, options)` (rows in queue order; roots, forward growth, Kahn's order, a fresh chain id, `createdAt` and `deviceId`, then the window and budget) is the one pending-chain algorithm of memory, SQLite and Postgres; the key-value store's component budget is its `budgetBy: "component"` option (window and budget over causal components before any chain is built, for 0.2's rebuild). `isPending(meta, localOnly)` replaces the written copies in memory (3), SQLite (1, plus the SQL `WHERE`s) and Postgres (3). Both stay internal (not in `index.ts`; API report unchanged). Conformance: `test/conformance/pendingChainsContract.ts` (structure and order, synced and replicated parents, budget, window) on the three stores, Postgres with `trackPending: true`. B40 (a chain can precede one of its parents) found and recorded, not fixed. T19 is done.

#### T20. Reader and writer are derived; no second store instance

- **Milestone** 0.1 · **size** M · **depends on** T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No aliases kept before 0.1 (C-05).
- **Done in PR56:** `EventStoreReader` and `EventStoreWriter` are `Pick`s of `EventStore`'s service (one `getPendingChains` signature); `readerOf`/`writerOf` give an instance's views, and memory, SQLite and Postgres build their store layer as one instance with both views projected from it. Deleted without aliases: `InMemoryReaderLayer`, `InMemoryWriterLayer`, `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `SqliteStoreLayer` (`SqliteStoreLayerWith` stays). `PostgresReaderLayer`/`PostgresWriterLayer` keep separate instances over the shared database; the conformance case "a reader view reads and hears what a writer view appends" runs on all three (B9 fixed, its `it.fails` gone). Type test: `src/test/ReaderWriterViews.test.ts`. The key-value store is out of the build (KV00) and was not touched. T20 is done.

#### T21. Memory store: strict, and simple inside

- **Milestone** 0.1 · **size** M · **depends on** T18, T20 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** The fix for `B3` is to call `checkConflicts` on the state read inside the existing `Effect.tx`; no new primitive
- **Review round 2:** Three stores in 0.1 (KV00).
- **Done in PR60:** the memory store holds each event by id, the ids in sequence order and a per-tag index of them (the `Graph` and its unread edges are gone); reads walk the lists of the tags their filter can select. `append` runs `checkConflicts` again on the state read inside its write `Effect.tx` (the early check stays, so a stale context is still reported before the chain's other faults); the check evaluates each pinned expression as a read does, windows included, and a context that pins nothing conflicts with nothing. A stored payload that does not decode, or a tag the registry does not know, is an `UndecodableEvent` reported to `onUndecodable` on `queryStream` and `subscribe`, else the read (and `getById`) dies with `StoredPayloadUndecodable`. Memory's B3, B20 and B39 markers are gone; a test runs 50 concurrent appends against one pinned context and exactly one succeeds. `localStats` unchanged. T21 is done.

#### T24. SQLite decodes; every store reports undecodable rows the same way

- **Milestone** 0.1 · **size** M · **depends on** T01, T09, T21 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Also reports `NEWER_REVISION` alongside `UNKNOWN_TAG` (`evolution.md` §2 rule 2).
- **Done in PR63:** SQLite decodes payloads with the registry schema (rule 4), so `revisePayload` upcasts run (`encodedPayload` keeps the stored bytes), and honours `onUndecodable` on `queryStream` and `subscribe`; without it, and on `getById`, an unreadable row dies with `StoredPayloadUndecodable`. Memory, SQLite and Postgres classify a stored row with one `decodeStoredPayload` (`LiveEventNodeBuilder.ts`): `UNKNOWN_TAG`, `NEWER_REVISION` (a recorded `rev` above the registry's revision for the tag; `UndecodableReason` gains it) and `PAYLOAD`. Each store passes the `rev` ID02 stores (PR28), and decodes strictly (`onExcessProperty: "error"`), SQLite included. SQLite's B10 and B20 markers are gone; new conformance cases (through `subscribe`, and the named defect without a reporter) run on the three stores, and `revise-payload.test.ts` runs on all three. T24 is done.

#### T27a. Positions in the contract and the memory store

- **Milestone** 0.1 · **size** L · **depends on** Q01, T21, T23, T24 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)
- **Review round 1:** T27 split per store (C-19). Old positional arguments are kept until T27c, which depends on T27b, removes them (R2C-04).
- **Review round 2:** Lands as two PRs: the type, the contract and the memory store; then the callers (commands, contexts, the in-memory projector, sync cursors, projector reads).
- **First half done in PR65:** `Position` (`Position.ts`, from `Cursor.ts`; `CursorToken` renamed, the `kv` envelope gone with KV00) carries the store instance id and the sequence number; `sequenceCursor` is `sequencePosition` and `Delivered.cursor` is `position`. `ReadContext` (`ReadContext.ts`, from `FineGrainedContext.ts`) carries `at`; `AppendResult` carries `position`; `queryStream`, `queryEncodedStream` and `queryCount` take `{ from?, upTo? }` (`QueryBounds`: `from` exclusive, `upTo` inclusive) as an overload beside the positional numbers. `PositionFromAnotherInstance` (new, in the error catalogue) refuses a read bounded by another instance's position and an append against another instance's context; a subscription from one still replays from the beginning. The memory store implements all of it and checks conflicts by `at`; Postgres and SQLite issue `at` and `position` but do not read positions (the position form of a read dies naming T27b/T27c), and `positionContract.ts` runs on all three stores, `it.fails` on Postgres (T27b) and SQLite (T27c). Deprecated until T27c: the positional numbers, `ReadContext.atSequence`, `AppendResult.lastSequenceNumber`. The callers are the second half (PR67).
- **Second half done in PR67:** the callers read and return positions. `CommandSuccess.position` is the append's `Position` (with `ids`, the commit token); `Answer.frontier` and `RunOptions.upTo` are positions (the head is an empty context's `at`; `run` may fail with `PositionFromAnotherInstance` for a foreign `upTo`), and the API package's wire schemas carry them as strings. `Sequenced.ts` is deleted. The command span reports `command.context_at`. `InMemoryProjector.startFrom` takes a position (exclusive). The sync hub's `FetchByFilter` cursor is an encoded position (`sequencePosition` of the page's last event); a cursor that does not decode is refused. The relational projectors, `projector/*` and the store laws read by `sequenceRange({ after, upTo })` (instance-less positions of their integer checkpoints, `@internal` in `Position.ts`, with `ownPositions` making the impossible refusal a defect). So that those reads run on every store, Postgres and SQLite now read position bounds (`sequenceBounds`, refusing another instance's); `positionContract.ts`'s two read cases run on all three stores, and only its conflict and foreign-context cases stay `it.fails` for T27b and T27c. T27a is done.

#### T27b. Positions in the Postgres store

- **Milestone** 0.1 · **size** M · **depends on** T27a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)
- **Done in PR69:** Postgres's conflict check reads the context's `at` (resolved against the store instance id; the deprecated `atSequence` is no longer read), and `append({ validatedAgainst })` with another instance's context fails with `PositionFromAnotherInstance` before anything is read or written. Reads, counts and subscriptions already took positions (PR67). The instance id was already persisted in the layout record table (`<table>_schema_meta`, key `instance_id`, inserted once at setup since before MG01), so no new stored state and no migration; a test rewrites it (as a restore that changes it would) and the positions issued before are refused. `positionContract.ts`'s conflict and foreign-context cases run on Postgres; the store's `T27b` markers are gone. T27b is done.

#### T27c. Positions in the SQLite store

- **Milestone** 0.1 · **size** M · **depends on** T27a, T27b · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)
- **Done in PR72:** SQLite's conflict check reads the context's `at` (resolved against the instance id already in the layout record, `<table>_schema_meta` key `instance_id`, so no migration), and `append({ validatedAgainst })` with another instance's context fails with `PositionFromAnotherInstance` before anything is read or written; a test rewrites the id (as a restore that changes it would) and the positions issued before are refused. `positionContract.ts` runs on all three stores with no marker (`itEffectUnlessAny` deleted). The old arguments are removed from the contract and every store: `queryStream`, `queryEncodedStream` and `queryCount` take only `QueryBounds` (an unbounded overload beside the bounded one; `ReadOptions` is `queryStream`'s third argument), `ReadContext.atSequence` and `AppendResult.lastSequenceNumber` are gone, and `sequenceBounds` reads only positions. Sequence numbers stay on the store service (`getLatestSequenceNumber`, `sequenceNumber` on events) until T28 moves them to `Sequenced`. T27c is done; with T27a and T27b, T27 is done for 0.1 (the key-value store's part is T27d, 0.2).

#### T28. The store service becomes a core plus capabilities

- **Milestone** 0.1 · **size** L · **depends on** T19, T20, T27c · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Capabilities are `Sequenced` (with `head`) and `Prunable`; sync ports `SyncQueue`, `SyncInbox`, `SyncStatus`; no `Frontier` capability (A-28). Members per the 16-member shape of the scope note.
- **Also (second-pass scope note):** Take the 16-member shape: `query(filters, { decode, from, upTo, onUndecodable })` replaces `queryStream` and `queryEncodedStream`; `count`; one `head { current, changes }` on `Sequenced` (the safe head) replaces `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges`; `recordSyncOutcome` replaces `markEventsSynced`, `recordSyncFailure`, `unparkEvents`; `syncProgress` replaces `localStats` and `scopeProgress`; delete `getPendingLocalEvents`; `advisory` moves from the filter to the command's read declaration
- **Also (Alchemy amendment):** Capabilities appear as Layer requirements, so "this host cannot provide `Sequenced`" is a type error at the Worker, as an unsatisfied binding Layer is in Alchemy
- **Review round 2:** Sync members are moved to the ports, not redesigned, in 0.1 (DR-15, R2C-20); SP01 and T12–T14 reshape them in 0.2. Its PR also renames `queryStream` in Q02, Q04, Q05 and V05's code, which its size counts. Lands as three PRs: core plus capabilities as Layers with the file renames; the read shape (`query`, `count`, `head`); the sync ports and their callers.
- **Part 1 done in PR75:** `GraphEventStoreClient*.ts` are `EventStore{,Memory,Postgres,Sqlite}.ts`; the core service stays `EventStore` (in `EventStore.ts`, with the sync members until part 3), the errors are in `StoreErrors.ts`, and `StoreCapabilities.ts` holds `Sequenced` (`getLatestSequenceNumber`, `subscribeToLatestSequence`, and the optional `safeFrontier`, `safeFrontierChanges`, `readRange`, `unregisteredTagsBetween`, which part 2 folds into `head`) and `Prunable` (`deleteEvents`). Each store's layer provides the core, its reader and writer views, `Sequenced` and `Prunable` from one instance (`PostgresReaderLayer`: `EventStoreReader` and `Sequenced`); a program needing a capability its layer lacks does not compile (`StoreCapabilities.test.types.ts`), and the conformance suite's `sequenced`/`prunable` flags are typed by the layer (`CapabilitiesOf`). The members only the key-value store implemented died with their dies: `recordSyncFailure`, `getParkedEvents`, `unparkEvents`, `scopeProgress` and `getPendingChains`'s scope argument, so part 3's `recordSyncOutcome` is `markEventsSynced` alone and `syncProgress` is `localStats` alone until 0.2 rebuilds parking and scoped progress; `SyncClient` logs a rejected chain without recording it, and `PushScheduler` dies on a scoped tier itself. The memory store implements `deleteEvents`, so the type test's missing capability is the Postgres reader's `Prunable` (the body's "memory lacks `Prunable`" does not hold: section 6's table gives memory `Prunable`). Deleted: `CycleDetected`, `AnyEmittableEvent`, `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value, `makeGetByIdAndTag` (`getById(id, tag)`).
- **Part 2 done in PR77:** `query(filter, { decode, from, upTo, onUndecodable })` replaces `queryStream` and `queryEncodedStream` (`decode: false`: the stored form); `count` replaces `queryCount`; `Sequenced.head { current, changes }`, the safe head, replaces `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier` and `safeFrontierChanges` (live Postgres: the tracker's frontier, `current` scanning now; otherwise the highest number, `changes` emitting it once without `live`); `readRange` and `unregisteredTagsBetween` stay on `Sequenced`. Callers renamed, Q02/Q04/Q05/V05's code included. `advisory` leaves the filter: `.query(fn, { advisory })` and `.require(…, { advisory })` declare it, `captureContext(filters, { advisory })` carries it to each store's conflict check, and a read any declaration pins stays pinned; per-leaf advisory inside an `or` is gone with it. `isPinned`, `pinnedPart` and the exported `pinnedFilters` deleted; a query's deployment fingerprint is description version 2 (no advisory flag). Part 3 (PR78) moves the sync members to the ports.
- **Part 3 done in PR78:** `SyncPorts.ts` holds three port services a store's layer provides beside the core, the members moved without redesign: `SyncQueue` (`getPendingChains`, `recordSyncOutcome(ids, outcome)`, which is `markEventsSynced` under `SyncOutcome`'s one 0.1 case, `Synced`), `SyncInbox` (`replicateFromRemote`, `insertReplicatedEvent`; `has` stays the shared `ReplicationInbox`'s, not a port member) and `SyncStatus` (`syncProgress`, which is `localStats`). `getPendingLocalEvents` is deleted (tests read the pending chains' events). Memory and SQLite provide all three; Postgres provides `SyncInbox` and `SyncStatus` always (without `trackPending`, `syncProgress` counts every event as received, as `localStats` did) and `SyncQueue` only with `trackPending: true`, typed by an overload of `PostgresStoreLayer`. The reader and writer views lose the sync members (the writer is `registry` and `append`). `PushScheduler` and `SyncWorker` need `SyncQueue`, `SyncServerLive` adds `SyncInbox`, `Replicator` needs `SyncInbox`; the laws' `StoreLayer` provides `SyncInbox`. The conformance suite's `syncQueue`, `syncInbox` and new `syncStatus` flags are typed by the layer like `sequenced` and `prunable`, and the capability case checks the built layer agrees. With parts 1 and 2, T28 is done.

#### T29. One plain event type; ghosts are opt-in; `stored.persistedAt` as recorded time

- **Milestone** 0.1 · **size** L · **depends on** T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** `stored.persistedAt` is the recorded time of `threat-model.md` §5. No `LiveEventNode` alias before 0.1. The migration-cache bound moved to E01.
- **Review round 2:** One `parents` field in place of `backlinks`, `immediateBacklinkIds`, `encodedBacklinks`; `persistedAt` off the node with `syncedAt`. The backlink-migration cache bound is E01's alone (R2A-18, R2C-26).
- **First half done in PR79:** `src/Event.ts` (from `LiveEventNodeBuilder.ts`) holds `StoredEvent<Reg, Tag>` (`StoredEventSingle` per tag) = `{ id, tag, payload, occurredAt, parents, ancestors, stored: { position, persistedAt } }`, plain data (a type test assigns and encodes it with a `Schema.Struct`); every store fills `stored.position` with its own instance's position and `stored.persistedAt` with the recorded time. `parents` holds each required key's id and each set optional key's id (absent, not `Option`, when unset), migrated keys included; `syncedAt`, `sequenceNumber`, `encodedPayload`, `rev` and the three backlink spellings leave the read event. `EncodedEventNode` (`decode: false`) is the stored form: `encodedPayload`, `parents` as stored, `ancestors`, `rev`, `stored`; the sync server serves it. `LiveEventNode`, `LiveEventNodeSingle` and `BasicLiveEventNode` are deleted with no alias; `FactReader.follow(event, key)` replaces following a ghost; `migrate` callbacks see `parents` and `ancestors`. Legacy integer-checkpoint code (projectors, sync paging, laws) reads the number through the internal `sequenceOf`. The ghost walk is reachable only through the internal `ghostsOf(registry, event)` (`GraphNode.ts`) until PR81 replaces it with `withAncestors` and moves the projector handler contexts.
- **Second half done in PR81:** `src/Ancestors.ts` `withAncestors(registry, event)` (exported from the root entry with `WithAncestors`, `Ancestors`, `GhostNode`, `AncestorError`) returns the event with `backlinks`, the lazy typed walk (`.fetch`, `.id`, `.backlinks`; `narrow`, `match` on a union); only its steps need `EventStoreReader`. It fixes B26: `backlinks` is a plain object of exactly the declared keys (a union ghost: the keys every member declares), every fetch checks the read event's tag (`EventTagMismatchError`), and every step's error type is `AncestorError`. `ghostsOf`/`makeGhost` leave `GraphNode.ts`, which keeps only the id brands. Projector handler contexts (`InMemoryProjector.ts`, `projector/Lookup.ts`, `projector/Runtime.ts`) already received the plain `StoredEvent` from PR79; tests show an in-memory and a declared-runtime handler receiving it and opting in with `withAncestors`. The registry is an argument because a plain event carries none and its type cannot infer one. T29 is done.

#### T30. A store typed by its registry once

- **Milestone** 0.1 · **size** L · **depends on** T04, T28, T29; DR-03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Done in PR83:** `src/EventStore.ts` `EventStoreShape<Reg>` is the store service typed by one registry: `append`, `subscribe`, `getById` (`GetById<Reg>`), `captureContext`, `query` and `count` take no registry type parameter; `EventStore`, `EventStoreReader` and `EventStoreWriter` provide it untyped (`Reg` = `SealedEventRegistry`; a read is typed by its filter's registry, `ReadRegistry`), and their `for(registry)` (DR-03) yields the same instance typed by `registry` after checking the store's registry declares each of `registry`'s events with the same definition (else the defect `StoreRegistryMismatch`, catalogued). `append` takes an `AppendableChain` (an unfilled input slot fails at the argument), so its result type is not conditional; on the untyped store the chain's registry is `any` (`ChainRegistry`), since relating a concrete chain to `SealedEventRegistry` structurally doubled the program's instantiations (with it: 1.75M → 1.84M, the new test file included). The `as any` and `@ts-expect-error` in the store files go from 8 to 0 (`subscribe` and `captureContext`'s streams keep a typed cast each, commented as TS limitations). `CommandBuilder` runs on `EventStore.for(eventRegistry)`; the example and the tests pass no type argument to a store method. `bench/types` gains a `store` feature (1.00–1.06× instantiations at 300 events). T30 is done.

#### T43. The root entry exports the core only

- **Milestone** 0.1 · **size** M · **depends on** T16, T17, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** No compatibility re-exports before 0.1; the moved-export list goes to RouteLab's checkpoint D. The projection entries wait for 0.3 (T45).
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Review round 2:** DR-15: sync, the replicator, push scheduler, leases and the relational and in-memory projectors stay in the source tree, compiled and tested, but no published entry point exports them; `./projector`, `./projector/testing` and `./display-alias` leave `exports`. No compatibility re-exports.
- **Done when (0.1):** the published root entry exports only the core and the memory store; an import of a sync or projector symbol from any published entry fails to compile; the legacy code still compiles and its tests pass.
- **Done in PR80:** `src/index.ts` exports the core only (186 declarations, from 525): sync and its ports, the replicator, push scheduler, leases, projector setup and trace, the relational, in-memory and declarative projectors, `TransientError` and `DisplayAlias` leave every entry, with no compatibility re-exports, and their modules are marked `@internal`; `./projector`, `./projector/testing` and `./display-alias` leave `exports` (`src/projector.ts` and `src/display-alias.ts` deleted); `sequencePosition` moves from the three store entries to the root. `pnpm api-report` refuses a declaration exported from two entries or from an unpublished module; `pnpm import-cycles` checks the root reaches none of `@effect/sql-pg`, `pg`, `pgsql-parser`, `effect-wide-event`, `effect/rpc`. tsup splits ESM and CJS (`treeshake` hands CJS to rollup), and `pnpm dist-smoke` (CI) loads every `exports` path in both formats, checks the memory store throws the root's `OptimisticLockError`, and compiles `test-dist/legacy-imports.ts` (legacy imports fail). `json-logic-effect`'s `exports` gains `require`. The moved-export list is the changeset `root-entry-core-only.md`. Not done: per-declaration `@internal` on core modules' package-internal exports (PR82/PR84 carry the same note). T43 is done.

#### T44a. Workspace packages for the Postgres and SQLite stores, split into files on the way

- **Milestone** 0.1 · **size** L · **depends on** T43, T23, T27c, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T44, T41, T42)
- **Review round 1:** Absorbs T41 and T42's SQLite half.
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it
- **Review round 2:** Lands as two PRs: split the Postgres and SQLite store files in place; then the two workspace packages and the layout picture.
- **Done when (0.1):** `graph-eventstore-postgres` and `graph-eventstore-sqlite` build and test as packages; the core's published entries import no SQL driver (its `package.json` keeps `@effect/sql-pg` until T45 moves the projector code in 0.3).
- **First half done in PR82:** the two store files are split in place, moves only: `src/store-postgres/` (`Store.ts` builds the instance from `Config.ts`, `Options.ts`, `Schema.ts`, `Migrate.ts`, `Decode.ts`, `Caches.ts`, `Backlinks.ts`, `Read.ts`, `SyncTables.ts`, `Subscribe.ts`, `Append.ts`, `CaptureContext.ts`; `Layers.ts`; `FilterSql.ts`, `LiveDelivery.ts`, `SqlErrors.ts` renamed from `PostgresFilterSql.ts`, `PostgresLiveDelivery.ts`, `PostgresUtils.ts`) and `src/store-sqlite/` (the same parts, `SyncColumns.ts` for the sync ports, `Schema.ts` holding the migration steps), no file over 610 lines; `failureFields`/`failureMessage` move to `src/Failure.ts` and `DdlHash.ts` to `src/internal/`. Each concern is a factory over the store's config, called in the original order; `postgres.ts` and `sqlite.ts` export the same names (API report: source-file column only). Still open for PR84: the two workspace packages and the layout picture.
- **Second half done in PR84:** `packages/graph-eventstore-postgres/` and `packages/graph-eventstore-sqlite/` hold the stores (the `src/store-*/` files flattened into each package's `src/`, `index.ts` from `postgres.ts`/`sqlite.ts`) with their tests: the Postgres package takes the Postgres suites, the `*.pg` projector tests, `ProjectorSetup`, `Deployment`, `StoreCapabilities` types and the four cross-store suites (`StoreLaws`, `FilterDifferential`, `PredicateConformance`, `revise-payload`, with `graph-eventstore-sqlite` as a dev dependency); the SQLite package its own suites, `registry-evolution`, `DraftEventChain`, `StoreLayout` and `BackfillFailure`. Each package has the driver as a peer dependency (`@effect/sql-pg` and `pg`; `@effect/sql-sqlite-node`), `tsup.config.ts`, `tsconfig.json` (`tsconfig.build.json` for the build), `vitest.config.ts`, and builds and tests alone (`pnpm --filter <pkg> test`). Store code imports the core by name: the root, plus a new `./internal` entry (the store kit: what the stores need beyond the root; not public API, unbudgeted in the API report; the sync ports and the event chain as types only, so no sync value is reachable from any entry, DR-15). The core's `./postgres` and `./sqlite` entries are removed; `Deployment.ManifestOptions.store` is typed structurally; the core drops its `pg` dependency (kept as a dev dependency for the runtime bench) and keeps `@effect/sql-pg` until T45. The store tests load the core from source (vitest aliases, tsconfig `paths`) and import the conformance suite and the core's test fixtures by relative path (`../graph-eventstore/src/test/`) until T46 moves them to the testing package. `pnpm import-cycles` checks every core entry reaches no SQL driver; `pnpm dist-smoke` also checks the built SQLite package throws the core's `OptimisticLockError`. `module-restructure.html` shows the store packages' files, the store kit and `graph-eventstore-alchemy` with no package depending on it. Not done: per-declaration `@internal` on core modules' package-internal exports (as PR80/PR82). T44a is done.

#### T46. The testing package

- **Milestone** 0.1 · **size** M · **depends on** T03, T28, T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Generate random payloads with `Arbitrary.schema` from each event's schema
- **Also (Effect 4.2.1 note):** Same `Arbitrary` note as T18
- **Also (Alchemy amendment):** The testing package exports the conformance suite as a function of a store Layer, callable inside a Worker (C12) and from `GraphTest.conformance`
- **Done in PR86:** `packages/graph-eventstore-testing/` holds the conformance suite (`src/conformance/`, from the core's `src/test/conformance/`), the laws with their tests (`src/laws/`, from the core's `src/laws/`, which no longer exists), `differential.ts` and the library fixture. Entries `.` (`runConformance(name, layer, capabilities, knownBugs?, views?)`, `everyCapability`/`noCapability` typed `CapabilitiesOf<Caps>`, `runDifferential`/`differential`/`compare` and `DifferentialMismatch`, `libraryRegistry`, `seedLibrary`) and `./laws` (the seven law modules as namespaces); API report `api/graph-eventstore-testing.api.md` (31), changeset. The differential test appends `History.accepted` plans (payloads from `Arbitrary.schema`) to the memory store and to the store under test and compares the events held (id, tag, stored payload, backlinks) and each read's parent-before-child order; it catches a store that reverses its reads or loses an event. The memory store runs the suite and the differential test in the testing package; SQLite and Postgres from their own tests (dev dependency, vitest aliases, tsconfig `paths`), with skips only from their flags; the README shows the lines a new store needs. The suite's modules import nothing Node-only. The package is private and not built in 0.1 (its exports point at `src/`): core symbols come from the core's entries by name, and what no entry exports (the sync ports and the in-memory projector, DR-15; chain resolution, position encoding, `paramsFor`, `Footprint`; the core's test fixtures, the library fixture among them as `src/test/libraryFixture.ts`) through one file, `src/internal/coreSource.ts`, by relative path, which T47 settles before publishing. T46 is done.

#### T48a. The leftover sweep: no application names in source

- **Milestone** 0.1 · **size** S · **depends on** T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T48)
- **Review round 1:** Split (C-19); the documentation half is DOC01–DOC03.
- **Done in PR85:** comments and identifiers in `packages/*/src` carry no application names, paths, deployment facts or plan references: examples use the library-loans domain, tests the synthetic names `PersonHired` and `NetworkCreated`, links to moved design documents point at `packages/graph-eventstore/docs/history/`, and each dated incident comment states its rule while the date and story move to `packages/graph-eventstore/docs/history/incidents.md`. The T48 grep still matches, by design: `RPC_PROTOCOL_HEADER = "x-routelab-rpc"` and the `routelab.sync.*` span attributes (wire and telemetry behaviour, T44b makes them options with neutral defaults), the `@routelab/projectors-runner` line `Rows.render` writes and its test (generated output, T38), `json-logic-effect`'s injection test's local container and database names (it skips without them), and "lambda" in `Fold.ts` (the word). T48a is done.

#### Q03. Read-your-writes by token on one store

- **Milestone** 0.1 · **size** S · **depends on** Q02, T32, T27a · **detail** [`architecture/queries.md`](../architecture/queries.md) §3–4
- **Review round 2:** Trimmed (R2C-18): on one store `run(q, p, { after: token })` needs no waiting. The live engine (`Queries.watch`) moves to U03 in 0.2 with its first consumers.
- **Done in PR70:** `Queries.run(q, p, { after: token })` takes a `CommitToken` (`{ position }`: a command's `CommandSuccess` or an append's result is one), checks the token's position against the head with `positionAtOrBefore` (`@internal`, `Position.ts`) and reads at the head. A token past the head fails with `PositionAhead` (new, in the error catalogue, layer `query`); one naming another store instance, or not decoding, with `PositionFromAnotherInstance` (the unknown-source error); both before any read. `after` and `upTo` are exclusive (`RunAfter` / `RunUpTo`), and only the `after` overload carries `PositionAhead`. `queryContract.ts` runs the three cases on memory, SQLite and Postgres. Q03 is done.

#### V03. Store laws: convergence, conformance, contract, evolution

- **Milestone** 0.1 · **size** L · **depends on** V02, T03; T22 and T27a for their laws · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Same exhaustive/sampled reporting as V02 (B-17).
- **Also (Alchemy amendment):** The store laws take a Layer, so they run against deployed substrates through `GraphTest.conformance`
- **Done when (0.1):** convergence through `insertReplicatedEvent` only; the sync-path variant is V11 (0.2).
- **Review round 2:** Lands as three PRs: idempotence, order and missing parent; filter algebra and SQL agreement; positions and evolution.
- **Part 1 done in PR53:** `src/laws/StoreLaws.ts`: `idempotence`, `order` and `missingParent` take a registry, a store Layer (`StoreLayer<R>`: an empty store per build, so a deployed substrate can stand in) and a history plan, and fail with `StoreLawViolation` naming the law, the order and what differed. Expected events come from the plan alone (ids by `resolveChain`, closures from the plan's parents). `order` runs `Orders.choose`'s orders one event per append; `missingParent` moves a child before a parent (`nonExtensions`) and delivers the order one event per append or as one chain. `Tally`/`describeTally` print what was covered (B-17). `src/test/StoreLaws.test.ts` runs each law at 200 histories of the library fixture on memory, SQLite and Postgres. Found: B42 (a chain with a child before its in-chain parent is accepted, closure shortened; `it.fails` on all three); B41 (U+0000 and unpaired surrogates stored by memory and SQLite, refused by Postgres) was fixed by ID02 (PR28) before this merged. Still open: parts 2 (PR57) and 3 (PR74).
- **Part 2 done in PR57:** `StoreLaws.filters` (checks `"algebra"`, `"agreement"`, `"conformance"`) and `StoreLaws.convergence`. Expressions are generated from the registry's tags and backlink paths and the history's own payload values, times, ids and ancestors (path-free lineage where one path reaches the ancestor, else `via` or `anyRole`), up to depth 2. Algebra: `or`/`and` commutative, associative (nested both ways and flat) and idempotent on the store's reads. Agreement: `queryStream`, `queryCount` and `subscribe` (up to the last held event) select exactly what `filterMatcher` selects over the plan's events. Conformance: the same answers equal the memory store's. Convergence: two replicas each append a random half and receive the other half through `insertReplicatedEvent`, each in its own linear extension, and hold the plan's events and the same events as each other (the sync-path variant stays V11). `src/test/StoreLaws.test.ts` runs each at 200 histories on memory, SQLite and Postgres 16/17; no divergence found. Still open: part 3 (PR74).
- **Part 3 done in PR74:** `StoreLaws.positions` and `StoreLaws.evolution`. Positions: on a fresh store the plan arrives in one linear extension, one event per append, cut once after every event and once at a seeded cut; subscriptions are opened from the beginning, from every position a reference subscription delivers and from every append's `AppendResult.position`, all before the rest arrives, and each delivers up to the plan's last event exactly the events it had not seen, each once (backlog and tail meet with no gap and no repeat). An append of an event already held may place its position anywhere from just past that event to the head ("past all of its events"), so from an append's position any cut of the store's order in that range is accepted. Evolution: a plan generated under revision n (`registryEvolutionFixtures.base`) is stored with `insertReplicatedEvent` as that build wrote it in a fresh store of revision n+1 (`registry`: `TripObserved` gains derived backlinks, `OldThing` is deprecated); `queryStream` and `subscribe` give every event, every payload decoding, stored bytes and closures unchanged, and every backlink of the current view (the derived ones too) inside the event's ancestor closure. `src/test/StoreLaws.test.ts` runs both at 200 histories on memory, SQLite and Postgres 16/17; no divergence found. V03 is done for 0.1 (the sync-path convergence is V11, 0.2).

#### V05. Command explorer with stale snapshots

- **Milestone** 0.1 · **size** L · **depends on** T21, T32, T34, T35 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 2:** Lands as two PRs.
- **Done in PR64 (first half):** `packages/graph-eventstore/src/laws/Explore.ts` (internal, like `History.ts`). `Explore.run(commandRegistry, { depth, staleness, budget, commands, inputs, setup })` runs every sequence of up to `depth` commands, each on a fresh memory store replaying the sequence, and returns every explored sequence of `Step`s (`CommandPlan` `{ command, input, picks, lag }`, the encoded input, the snapshot's sequence number, the logical time, the outcome) with `states`, `visitedSkips`, `independentSkips` and `truncated`. Event-id fields (`eventIdSchema`, found by its `ExistsInStore(Tag)` identifier, or named in `inputs[name].ids`) take every id of their tag the snapshot holds, in sequence order; other fields come from `inputs[name].values` or `Arbitrary.schema` by seed. Each command runs under a fixed `Clock` at its logical time (how many earlier accepted commands had the same name and input). Staleness: a command with lag `l` captures its context at the position `l` commands back (`Explore.snapshotAt`, the one line positions change) and appends with `validatedAgainst` it. Outcomes `Accepted` (events), `Refused` (every violation), `Conflict` (expected and actual sequence). Visited states are keyed by the sorted ids at each snapshot a later command may read plus the logical clocks in use; two fresh commands whose emitted events match none of each other's context filters (`filterMatcher`; pinned and advisory, so the skip is sound for handlers that read) are explored in one order (sleep sets). On the library fixture, two `LoanBook`s for one book against one snapshot give `Accepted` then `Conflict`, and `Accepted` twice with the requirement's filter advisory. Still open for PR66: the outcomes table, `Explore.report`, seeded walks.
- **Done in PR66 (second half):** `Exploration.outcomes`, the outcomes table: per command explored, each tag it declares in `.emits([...])` and each refusal its requirements declare (`errorTypeName`), with the shortest sequence whose last command reaches it (`undefined` when none did), and the shortest `Conflict`. `Explore.report(exploration)` prints it, a step as `Command {field: #n}` (an event-id input as the n-th id of its tag) with `(stale l)`, `unreachable` after an exhaustive search and `not reached` after a truncated one or a walk. `Explore.walk(registry, { seed, walks, depth, ... })`: seeded random walks, each command drawn uniformly from the decisions its state offers, reproducible from the seed (`Exploration.seed`). The setup now runs at logical time 0, so its ids are the same on every replay under a live clock (before, a live-clock run died on its second replay). With PR64's half, V05 is done.

#### U02. HTTP with OpenAPI, and MCP tools

- **Milestone** 0.1 · **size** M · **depends on** U01, ER01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S02)
- **Also (Alchemy amendment):** `openapi.json` is a stack Output; MCP is mounted at a path on the same host
- **Review round 2:** Tools named (R2C-17): MCP through `effect`'s `McpServer`, tested with `McpClient` and `McpTest` (in 4.2.1); `/openapi.json` checked by a snapshot and by one request generated from it, with no new validator dependency. Lands as two PRs (HTTP with OpenAPI; MCP).
- **Done in PR61 (first half):** `packages/graph-eventstore-api/src/Http.ts`. `Http.toHttpApi(api, { title?, version?, description? })` is the `Api` on Effect's `HttpApi`: a `commands` group with `POST /commands/{name}` per exposed command (the encoded input as the JSON body, handled raw and decoded by the command, so a bad input is `InvalidInput`) and a `queries` group with `POST /queries/{name}` per exposed query (its parameters decoded from the body; a failure is `InvalidInput`). Every failure answers with `ErrorCatalogue`'s status and the error as tagged JSON; a defect answers 500 with no detail. `Http.openApi(api)` is the OpenAPI 3.1 document as a value (for a stack Output); a `description` annotation on a command's input schema or a query's parameters schema becomes its operation's description. `Http.layer(api)` mounts the endpoints and `GET /openapi.json` on a host's `HttpRouter` (the `Api`'s request-context middleware runs with the request's HTTP headers); `Http.toWebHandler(api, storeLayer)` is one `fetch`. Tested by a file snapshot of the document and by a request built from the document's path and body schema. Still open for PR62: `toToolkit`, `toMcp`.
- **MCP half done in PR62 (second half):** `packages/graph-eventstore-api/src/Ai.ts`. `Ai.toToolkit(api)` is an `effect/ai` `Toolkit`, one tool per exposed command and query (description from the input or parameters schema's `description` annotation; queries read-only); `failureMode: "return"`, so over MCP a refusal is an `isError` result whose text is the tagged JSON (`RequirementFailed`, its `errorTypeName`) and whose `_meta` is `{ kind: "failure", tag }`. `Ai.toolkitHandlers` runs them through the `Api`'s request-context middleware (HTTP headers over HTTP); `Ai.mcpTools` registers them on `McpServer`; `Ai.toMcp(api)` mounts the Streamable HTTP endpoint at `/mcp` on the host's `HttpRouter`, beside `Api.layerHttp`. Limits stated in the module doc: no per-caller tool listing, no approval prompt. Tested with `McpTest.makeClient` (in memory) and `McpClient.http` against the mounted endpoint (lists, calls `LoanBook` and a query, a refusal as a tagged result). With PR61's HTTP half, U02 is done.

#### L04. The Alchemy package skeleton, peer range and the canary

- **Milestone** 0.1 · **size** S · **depends on** L01, T44a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 2:** `alchemy` as a dev dependency is decided (DR-16). Entries in 0.1: `.`, `./Cloudflare` (the Worker's Postgres Layer and `serve`), `./Testing`; `./Aws` and `./Objects` arrive with their 0.3 todos (R2C-20).
- **Boundary:** [`../decisions/2026-12-deployment-boundary.md`](../decisions/2026-12-deployment-boundary.md) (L01): the lint and the one importing file follow its §1 and §4.
- **Done in PR87:** `packages/graph-eventstore-alchemy/` with the entries `.`, `./Cloudflare` and `./Testing` (empty until L07, L05a/L13 and L14), peers `graph-eventstore`, `effect ^4.2.1` and `alchemy >=2.0.0-beta.88 <2.0.0-beta.89`; `alchemy` 2.0.0-beta.88 is its dev dependency (it peers on `effect ~4.2.0`, so 4.2.1 fits). `src/internal/alchemy.ts` is the one importing file: it re-exports the pinned list (`Action`, `Binding`, `Callbacks`, `ObjectHost`, `Output`, `Provider`, `ProviderLayer`, `Resource`, `RuntimeContext`, `Stack`; at beta.88 `Binding`, `Output` and `ProviderLayer` are modules, `alchemy/Local/ProviderLayer` holds `dual`, and `ObjectHost` is in `alchemy/Workers/ObjectHost`), and `src/test/alchemy.test.ts` checks each is a value. `scripts/alchemy-imports.ts` (`pnpm alchemy-imports`, in CI's `check` job) fails on `alchemy` or `@alchemy.run/*` in any other package's `package.json`, `src/` or `dist/`, or in any other file of the package. `.github/workflows/alchemy-canary.yml` runs weekly (and on `workflow_dispatch` with a version input, and on pull requests touching the package) against `alchemy@latest`: type-check, build, the smoke, the lint. `COMPATIBILITY.md` lists beta.88 as tested. Not done: the optional peer `@alchemy.run/cloudflare` (pnpm installs optional peers, which pulls `workerd`; PR89 adds it with the first Cloudflare import); the smoke runs `GraphTest.stack` once L14 adds it. L04 is done.

#### T47. Publishable packages

- **Milestone** 0.1 · **size** M · **depends on** T25, T44a, T46, U01, L04; DR-12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** The peer range `effect: ^4.0.0` is wider than what is tested and than the pinned `@effect/sql-pg` 4.2.1 allows. Set it to the tested floor (`^4.2.1`; `sql.batch` in E02 needs 4.2.0)
- **Also (Alchemy amendment):** Publish `graph-eventstore-alchemy` with a tested peer range; set the core's `effect` range to `^4.2.1` (Alchemy beta.88 needs `~4.2.0`)
- **Review round 2:** Publishes core, `-postgres`, `-sqlite`, `-api`, `-testing`, `-alchemy` and `json-logic-effect` (whose packaging moved here from T25).
- **Done in PR90:** every package's `package.json` is publishable (no `private`; author, repository, homepage, bugs; `files`; `prepack` builds; `exports` with `types` per format, `.d.ts` for `import` and `.d.cts` for `require`); peers `effect` and `@effect/*` `^4.2.1`, the core a peer of every other package; `json-logic-effect` 0.1.0 with `effect` as a peer and listed once in the core; the core's `@effect/sql-pg`, `pgsql-parser` and `effect-wide-event` become dev dependencies (only the unpublished projector code imports them). `LICENSE` with DR-12's holder in every package and the root; `emitDecoratorMetadata`/`experimentalDecorators` dropped; the core's `typecheck` covers `examples/` (`examples.tsconfig.json`); `tsx` is a dev dependency (`pnpm example`). `graph-eventstore-testing` is built (tsup) and `coreSource.ts` is settled: core helpers from the store kit `graph-eventstore/internal`, the sync ports' service keys declared with the core's keys (types from `./internal`, DR-15), fixtures and the library registry copied. `scripts/pack-smoke.ts` (`pnpm pack-smoke`, CI job `pack`) packs every package, runs `npm publish --dry-run` on each tarball, checks `exports` against the tarball, and installs the core's tarball in a scratch project that type-checks the walkthrough with TypeScript 5.9 (no cast) and runs it; it found `Queries.run` refusing a query of a concrete registry under TypeScript 5.9 (fixed). CI also runs the type benchmark's `--quick` mode as a non-blocking job. T47 is done.

#### REL03. Release workflow in CI with changesets, provenance and a licence check

- **Milestone** 0.1 · **size** M · **depends on** T47, REL01, REL02 · **detail** [`architecture/release.md`](../architecture/release.md) §2
- **Review round 2:** Also needs owner action OA-3 (trusted publishing).

#### L05a. The Postgres store as a Layer in a Cloudflare Worker (Neon)

- **Milestone** 0.1 · **size** M · **depends on** L04, T05–T08; DR-19 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) (L05)
- **Review round 1:** Split from L05 (wake half is L05b).
- **Review round 2:** Retargeted by the owner (round-2 item 3): the 0.1 host is a Cloudflare Worker over Neon. Builds the path DR-19 decides (Hyperdrive, so `@effect/sql-pg` runs unchanged); DEP01 confirms it by measurement. The AWS store Layer moves to L05b (0.3). No RouteLab source is needed (R2C-28).
- **Done when (0.1):** under `alchemy dev`, the Worker appends and queries through the Layer against a local Postgres, and the Postgres contract tests pass through it; no environment variable is written by hand.
- **Done in PR89:** `GraphCloudflare.postgres(connection, { registry, ... })` in `packages/graph-eventstore-alchemy/src/Cloudflare.ts`: run in the Worker's construction phase, it binds the Hyperdrive connection (`Hyperdrive.Connect`, re-exported from `src/internal/alchemy.ts` and added to the pinned list) and returns the store's Layer, which each handler provides. The Layer resolves Hyperdrive's connection string and opens a `PgClient` per event, and builds `PostgresStoreLayer` with `live: false`, `migrate: false`, no backfill and no outbound queue; `WorkerPostgresOptions` admits only `false` for `live` and `migrate` and drops the live-machinery options. Per event because a workerd socket and Hyperdrive's host and password belong to the event that opened them, and the store's build reads its instance id (one round trip per event; a store instance shared across events would need the instance id read lazily, a store change left for DEP01's measurements). `src/test/WorkerPostgres.test.ts` runs the conformance suite through that Layer with a stand-in `Connect` on `GES_PG_URL` (81 cases pass; subscribe, delivery and the outbound queue skip); the suite gained `live: false` (`ConformanceStore.live`), which skips every subscribing case visibly. `examples/company/` (a workspace package): the shipping model, a Hyperdrive connection whose `dev` origin is `compose.yaml`'s Postgres 16, and a Worker appending and querying through the Layer; `test/dev.test.ts` (`GES_ALCHEMY_DEV=1`) starts `alchemy dev` and drives it. `@alchemy.run/cloudflare` 2.0.0-beta.88 is an optional peer and dev dependency (it brings `workerd`, allowed to build); the example adds `@effect/platform-node` 4.2.1, which the Alchemy CLI needs under Node; no `wrangler`. The canary moves `@alchemy.run/cloudflare` with `alchemy`. Not done: the schema step (L07); the deployed origin (Neon, DEP01/PR97); CI does not start `alchemy dev` (the contract suite through the Layer runs in the `postgres` job). L05a is done.

#### L13. `serve`: one `fetch` for HTTP, RPC and MCP

- **Milestone** 0.1 · **size** M · **depends on** U01, U02, T33, L05a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 1:** Sync joins in 0.2.
- **Done when (0.1):** under `alchemy dev`, the generated HTTP client and an MCP client reach the same Worker and run the same command and query; the CLI and a device join in 0.2.
- **Review round 2:** The 0.1 host is the Worker (L05a); the Lambda host is 0.3.
- **Done in PR92:** `GraphCloudflare.serve(api, { store, context, http, rpc, mcp })` in `packages/graph-eventstore-alchemy/src/Cloudflare.ts`, run in the Worker's construction phase: `Http.layer` (endpoints and `/openapi.json`), `Api.layerHttp` (`/rpc`) and `Ai.toMcp` (`/mcp`) on one `HttpRouter`, each movable or `false`. The router is built once per isolate, on the first request, in an empty context (so no request's store or Worker request is captured; each request's services come from its own fiber) under a scope never closed (workerd has no isolate teardown); MCP sessions live in it. `store` (the Layer `postgres` returns) is built per request; one that fails to build answers 503 with `PersistedStorageError` and logs the cause; without `store`, `fetch` needs the store's services. `context` is the Worker `fetch` request-context adapter T33 named (`WorkerRequestContext`: the `Api.Request` plus the Worker's `HttpServerRequest`), applied with `Api.withRequestContext`. A response that ran a command carries its position in the `graph-commit-token` header (`commitTokenHeader`; an RPC batch's last command); the command's procedures write it to a per-request cell, so the RPC handlers are rebuilt over them. `graph-eventstore-api` is a new peer of the Alchemy package. `src/test/serve.test.ts`: `Api.clientHttp` and `McpClient` (protocols 2025-11-25, sessionful, and 2026-07-28, stateless) run the same command and query on one `fetch`; the header on HTTP and RPC; the store per request (two stores alternate); a surface turned off answers 404; a store that cannot be built answers 503. `examples/company/`: the model gained `RegisterPackage`, `ScanPackage` (it `.uses` a `Courier` actor, from the `x-courier` header) and the `Scans` query, exposed as `CompanyApi`; the Worker is `serve(CompanyApi, { store, context })`; `test/dev.test.ts` runs the generated HTTP client and an MCP client against it under `alchemy dev`. Not done: the generated client does not yet read the header back, and a query does not take a token from a request header (P09, later); the in-account typed client over a service binding works through `Api.clientHttp`'s `fetch` option, untested here; sync, the CLI (0.2) and the Lambda host (0.3). L13 is done.

#### MD01. `Model.make` and `Model.kit`

- **Milestone** 0.1 · **size** M · **depends on** Q05, T35 · **detail** [`architecture/target-api.md`](../architecture/target-api.md) §2–3, §7; [`architecture/queries.md`](../architecture/queries.md) §1, §6
- **Review round 2:** New (R2C-10, R2B-10). `Model.kit(registry)` returns `Query`, `Command`, `Requirement`, `Filter` and `Id` bound to that registry (Q02 and T35 build their registry-bound halves; this assembles them). `Model.make(name, { registry, commands, queries, rules? })` validates at construction: every command's and query's tags are in the registry, every exposed query has a bound or a policy (`queries.md` §6, a warning), a query selecting a tag the model marks as a horizon-only copy warns (`BeyondHorizon`). V06 adds the `rules` field's static check; V08, L02, L07 and DOC03 take a model.
- **Done when (0.1):** a type test shows a query defined from one domain's kit cannot name another domain's tag; `Model.make` refuses a command whose emitted tag is not in the registry; the warnings are snapshot-tested.
- **Done in PR52:** `src/Model.ts`: `Model.kit(registry)` gives the query kit (`Query`, `Filter`, `Id`) with `Command.make` (the command registry's `defineCommand`) and `Requirement.make`, all typed by `registry`; a domain's kit is a kit over the domain's own registry, merged into the model's registry by spreading `events` (R04's pattern; sub-registries are R06), since `.add` records `domain` as a plain string a type cannot restrict by. `Model.make(name, { registry, commands, queries, rules?, horizonOnly? })` throws `ModelInvalid` for a command emitting, or a query selecting, a tag outside `registry` (also a duplicate query name or an unknown `horizonOnly` tag); a query's tags are found by calling `sources` on parameters drawn from its `params` schema by fixed seeds (as `Footprint.of` probes commands). It warns on `model.warnings` (`QueryUnbounded`, `BeyondHorizon`, `QuerySourcesUnprobed`; snapshot in `src/test/Model.test.ts`); every listed query counts as exposed. A query definition takes `bound: { events }`, stored only: `run` refusing beyond it (`QueryBoundExceeded`) is not in it. `rules` is stored; V06 checks it. MD01 is done.

#### L02. `Deployment.manifest(model)`

- **Milestone** 0.1 · **size** M · **depends on** L01, Q05, MD01; DR-09 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 1:** In 0.1 the manifest carries the registry fingerprint, the store DDL hash and layout version, and query fingerprints; projector and class fields are added by 0.3 todos, once T39 makes options plain values.
- **Review round 2:** Its input is a `Model` (MD01). The body's T39 dependency and its wake-class, schedule and projector fields are 0.3's.
- **Done when (0.1):** `Deployment.manifest(model)` returns one schema with the registry fingerprint, the store DDL hash and layout version, and the query fingerprints; a snapshot test on the shipping model.
- **Done in PR59:** `src/Deployment.ts`: `Deployment.manifest(model, { store })` returns a value of the `Manifest` schema: `version: 1`, the model's name, `registry.fingerprint` (`Registry.fingerprint`), `store` (`table`, `ddlHash`, `layout`, `syncTable`, taken from `postgresStoreSchema(options)` passed as `store`, since the root entry does not import the Postgres store) and `queries` sorted by name, each with `Deployment.queryFingerprint`: `hashCanonical` of the name, the params schema's `SchemaRepresentation` and the sources' shape, probed as `Model.make` probes (seeded generated parameters; `src/QueryProbe.ts`, shared), with each value equal to a generated parameter's scalar replaced by a placeholder, so tags, roles and constants count and parameter values do not. `Deployment.diff(a, b)` lists `RegistryChanged`, `StoreChanged` per field and `QueryAdded`/`QueryRemoved`/`QueryChanged`. Tests: `src/test/Deployment.test.ts` (inline snapshot on the two-domain shipping model, schema round-trip through JSON, two module and query orders give one manifest, a sources change changes only that query's fingerprint).

#### V06. Rules (`always`, `stable`, `sometimes`) and the static checks

- **Milestone** 0.1 · **size** L · **depends on** V05, P03, Q02, MD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Consumes P03's `Footprint` (A-20); the home-rule check is dropped (A-01). Kind renamed `Rule.always`.
- **Review round 2:** Depends on Q02 (rules over a fold) and MD01 (the `rules` field) (R2A-18, R2C-11).
- **Review round 2:** Lands as two PRs.
- **Done in PR68 (first half):** `packages/graph-eventstore/src/Rule.ts` (the `Rule` namespace, pure data): `Rule.always`, `Rule.stable` (`holds({ before, after })`), `Rule.sometimes`, each `{ over: <query>, forEach?: <tag>, param?, holds, merge? }`; a `forEach` id fills the query's only parameter, or the one `param` names. `Model.make` checks rules statically (query sources and `forEach` tag in the registry, the parameter bound, names unique; `RuleSourcesUnprobed` warns). `src/laws/Rules.ts` (internal): `Rules.evaluate` / `Rules.check(model, options)` replay every explored sequence (`Explore.replay`, new; or an `exploration` passed in, a walk included), shortest first: always at every history, stable across every pair of `Orders.downSets` one inside the other (reduced to pairs of distinct source sets, since a source is a per-event property), sometimes by first hit (`Unreachable` after an exhaustive exploration, `NotReached` otherwise); `check` fails with `RuleBroken`, whose report names the shortest history. On the library fixture `OneOpenLoanPerBook` holds, `AReturnedLoanStaysReturned` holds, `ABookCanBeLoaned` is reached by one `LoanBook`; with the pin made advisory `OneOpenLoanPerBook` fails on `LoanBook → LoanBook (stale 1)`. Still open for PR71: `Footprint.of(rule)`, skipping commands that cannot affect a rule, the unpinned-filter lint.
- **Done in PR71 (second half; V06 done):** `Footprint.of(rule)` (`src/Footprint.ts`): the tags a rule's query sources select (probed, `QueryProbe.sourceTags`) and its `forEach` tag; `Footprint.of(command)` takes a `setup` to probe over and fills `eventIdSchema` inputs from that store. `Rules.evaluate` / `Rules.check` explore only the rules' cone of influence (the tags rules read, the commands emitting them, the tags those commands read through filters and event-id inputs, to a fixed point; `skip: false` turns it off) and report the commands skipped: on the fixture, with a `ReviewBook` no rule reads, 91 explored sequences become 26 with the same verdicts. `Rules.lint` flags an always or stable rule's source tag emitted by a command that pins no filter over the rule's sources; `check` fails with `UnpinnedFilter` before any history is generated (`lint: "warn"` reports it instead); a command no probe reached is reported as unprobed, not failed (`probeSetup` gives a richer store to probe over). Both are tag-level and conservative: the lint can fire on a safe command, the cone can keep an irrelevant one, neither drops one that can affect a rule.

#### V07. Replicas and rules under merge (in-memory replicas)

- **Milestone** 0.1 · **size** L · **depends on** V06, T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** In-memory replicas through `insertReplicatedEvent`, no transport (C-05); the sync-path variant is V11.
- **Review round 2:** Lands as two PRs.
- **Done in PR73 (first half):** `packages/graph-eventstore/src/laws/Replicas.ts` (internal): `Replicas.make(commands, { replicas, setup })` builds `k` memory stores (default 3), `setup` on each at logical time 0; `run(replica, command, input)` decides against that replica's store at the cluster's next tick (so two replicas append different events); `sync(from, to, { ids, close, delivery })` moves a downward-closed set (by default everything `to` lacks) through `to`'s `insertReplicatedEvent`, parents first, children first or shuffled; an event refused with `MissingCausalParent` is parked outside the store and retried after each insert, so it applies once its parent arrives (contract rule 1 kept); `partition(groups)` blocks syncs across groups until `heal`; `quiesce` syncs every reachable pair until a round moves nothing; `compare` checks every replica holds the same events (id, tag, encoded payload, backlinks, `occurredAt`, closure) with nothing parked. `Replicas.converge(commands, options)` draws seeded schedules under one partition (`ceil(k/2)` against the rest) of commands and sync steps (random down-sets and delivery orders), heals, quiesces and compares, failing with `Diverged`; `afterQuiescence` runs on each converged cluster (for PR76's rule re-check). `Explore.modelOf`, `runDecision` and `fixedClock` are exported for it. Tests (`src/laws/Replicas.test.ts`, the library fixture): 30 sampled schedules of 3 replicas converge, with loans accepted on both sides of the partition and parked deliveries; a child delivered alone parks and applies when its parent arrives; an unhealed partition leaves the replicas different. Still open for PR76: `merge` on a rule, `offline` on a command, the classification and the two-branch counterexample.
- **Done in PR76 (second half; V07 done):** `offline?: boolean` on a command's metadata (`Command.make(name, { offline })`); a rule's `merge` (from V06) is now read. `Replicas.classify(model, options)` re-checks every always and stable rule on merged replicas (R4) through `Rules.failuresHere` (the per-history check `Rules.evaluate` uses, run on the store as it stands): first the two-branch search (every pair of sequential branches of up to `branch` commands, default 1, from the setup, as `Explore.run` reaches them; replica 0 runs one, replica 1 the other, replica 2 receives both), then sampled `converge` schedules (default 20) re-checked after quiescence. Each rule is classified `holds` or `needs-coordination` with its first counterexample: `TwoBranches` (the common past, each branch with the rule's answer on its replica, the merged answer, and the same commands on one store, where the second is refused) or `Schedule`. A contradiction is a `required` rule that needs coordination, or a `coordinated` rule broken by the search re-run over only the commands marked `offline: true`; `Replicas.checkUnderMerge` fails with `MergeContradiction` on it and on nothing else. The report prints §3.5's shape with short ids (`ba1`, `mr1`, `bl1`). Tests (`src/laws/Replicas.test.ts`): on the fixture `OneOpenLoanPerBook` (coordinated) needs coordination with the two-branch counterexample and `AReturnedLoanStaysReturned` (required) holds under merge; a `required` `OneOpenLoanPerBook`, or a coordinated one with `LoanBook` marked offline, fails; undeclared rules and unset `offline` never fail; with the two-branch search off a sampled schedule is the counterexample.

#### V08. `Verify.model`: one call, the report, shrinking, stories

- **Milestone** 0.1 · **size** L · **depends on** V07, T46, MD01, V03, V04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Done when: a snapshot test of the report on the fixture (C-19).
- **Also (Alchemy amendment):** `Verify.model` emits a machine-readable summary the gate reads
- **Review round 2:** `Verify`, `Story` and the lock live in the testing package (T46); V01–V07's `laws/` live in the core's `src/laws/` until T46 moves them (R2C-11).
- **Done in PR88 (first half):** `packages/graph-eventstore-testing/src/Verify.ts`: `Verify.model(model, options)` (exported as the `Verify` namespace of the package's `.` entry) runs `Rules.evaluate` (depth, staleness, budget, the cone of influence and the unpinned-filter lint), `OrderIndependence.orderIndependent` on every query of the model and every rule's query (parameters given per query, or each `forEach` event of a rule reading it; `exists`/`count`/`list` folds by construction), the store laws (idempotence, order, missing parent, filter algebra, agreement, conformance, convergence, positions) on each store of `stores` (memory by default), `Replicas.classify` and seeded walks (`Explore.walk`, then `Rules.evaluate`), and fails with `VerifyFailed` when any line fails. `src/laws/Report.ts` holds the sections (*By construction*, *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*, *Not done*), the text rendering and the machine-readable `Summary` (a `Schema`: passed, failures, not-done count, coverage counts, every line). A pass means the whole check was done: a search the budget cut short, an unprobed lint, or a query with no parameters to check at is *Not done* and fails, except a cut search under `allow: { truncated: true }`; a rule that needs coordination is marked and fails only on a contradicted declaration. `src/test/Verify.test.ts` snapshots the report and the summary on the library fixture (C-19). Still open for PR91: shrinking, `Story`, the Mermaid rendering.
- **Done in PR91 (second half):** `packages/graph-eventstore-testing/src/laws/Shrink.ts` (`Shrink.counterexample`) shrinks a rule's one-store counterexample in §3.5's order as it applies to one store: drop a command with every later command naming its events (the rest keep their ids), staleness toward sequential, payloads toward the first base input; a candidate is kept when the same rule fails the same way. `src/Story.ts`: `Story.make(model).given(chain | setup).when(command, input, { stale }).then(events) | .refused(...) | .conflict()`, run on a fresh memory store at the explorer's logical times, strict (a `when` with nothing asserted fails), the model's always and stable rules checked after the last step (`StoryFailed`); `Story.fromCounterexample` prints a history as a story (setup events as a named given chain, ids as `Story.ref`) and `Story.mermaid` draws its DAG. `Verify.model` shrinks each broken rule's counterexample in *Checked* and *Sampled*, prints its story under the line and returns them (`counterexamples`, with the Mermaid). Tests: a seeded 8-command walk shrinks to one command (snapshot); each pass; a counterexample's printed story, evaluated and pasted as source, fails with the same instance and answer. Under-merge counterexamples are not stories (they hold on one store). V08 is done.

#### V09. Rule lock and `require`

- **Milestone** 0.1 · **size** S · **depends on** V08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The rule lock's hash is a `Graph.gate` input; `UPDATE_VERIFY_LOCK` is refused when `ALCHEMY_PHASE` is set by CI
- **Done in PR94:** `packages/graph-eventstore-testing/src/laws/Lock.ts`: a lock file per model (`Lock.LockFile`, JSON) holds each rule's name, kind, query, `forEach`, `param`, tag-level footprint (`Footprint.of(rule).reads`), merge class (the `merge` declaration and the classification under merge) and the source of `holds` (whitespace collapsed). `Lock.compare` fails on a missing rule, a changed kind, a narrower footprint, a changed class or changed text; a new rule or a wider footprint is stale (`⚠`, not failing). `Verify.model(model, { lock })` checks after the run under merge and puts each finding under *Checked* with the rule named; `UPDATE_VERIFY_LOCK=1` rewrites the file and is refused when `CI` or `ALCHEMY_PHASE` is set; `ModelReport.lock.hash` (`Lock.hash`, SHA-256 of the file's text) is the gate's input. `require: { byConstruction: [query], underMerge: [rule] }` fails a query not order-independent by construction or a rule that does not hold under merge. The library fixture's lock is `src/test/Library.lock.json`; `src/test/VerifyLock.test.ts` weakens, deletes and downgrades a fixture rule and refuses an update under `CI=1`. Predicates are compared as text, not semantically. V09 is done.

#### DOC02. The same domain in Alchemy's package and in this library, side by side

- **Milestone** 0.1 · **size** M · **depends on** V08, U02 · **detail** [`architecture/release.md`](../architecture/release.md) §5
- **Review round 2:** `alchemy` and `@alchemy.run/domain` are dev dependencies (DR-16).
- **Done in PR95:** `docs-site/side-by-side.md` ("The same domain in both", in the nav and on the home page) shows the library-loans fixture written with `@alchemy.run/domain` 2.0.0-beta.88 (`examples/side-by-side/alchemy/`: `Book` and `Member` aggregates, `LoanBook` as a `Decision` over both, a transition, a model invariant, a `sometimes` rule, an `Api`) and with this library (`examples/side-by-side/graph-eventstore/`: the registry, `OpenLoans` and `LoanStatus`, requirements, commands, the fixture's three rules, `Model.make`, `Api.make`), region by region from the files themselves, with a table of how each models it and what each verifies. `examples/side-by-side/` is a private workspace package (`examples/*` added to `pnpm-workspace.yaml`), so `pnpm typecheck` and `pnpm test` cover it. Alchemy's side runs as `Story` tests in memory (5 tests); its `Verify.model` call is type-checked only, because `z3-solver` is stripped by a pnpm override (`@alchemy.run/domain>z3-solver: -`; DR-64, V10), and the page says so and describes Alchemy's report from its documentation. This library's `Verify.model` runs, its report is a snapshot, and the test checks that the page quotes it verbatim. DOC02 is done.

#### L07. `Graph.StoreSchema` and `Graph.gate`

- **Milestone** 0.1 · **size** M · **depends on** L02, L04, T06, MG01, V09, R02 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Review round 2:** Depends on V09 (the rule lock is a gate input) and R02 (the domain lint runs in the gate) (R2C-11).
- **Done in PR96:** `packages/graph-eventstore-postgres/src/StoreSchema.ts`: `applyStoreSchema(options)` runs the store's migration (the numbered steps, the indexes, the side tables) without building a store, refuses a newer recorded layout with `StoreLayoutTooNew` (both versions named) before writing, and stamps `postgresStoreSchema(options).ddlHash` in the meta table (`store_ddl_hash`); `readStoreSchema(options)` reads the recorded layout and that hash (layout 0 for a fresh database). `Registry.describe` (the data `Registry.fingerprint` hashes; the fingerprint's value is unchanged) and `Registry.evolution(previous, next)` (a tag removed, a revision lowered, a backlink key or target removed) are in the core. `packages/graph-eventstore-alchemy/src/StoreSchema.ts`: `Graph.StoreSchema`, a Resource over the manifest's store fields and the registry fingerprint, registered with `ProviderLayer.dual` (live over `url`; local, `alchemy dev`, over `devUrl ?? url`); it refuses a newer layout at plan time (the deployed props) and at apply time (the database), and keeps the tables on delete. `src/Gate.ts`: `Graph.gate(model, { lock, domains })` fails the plan on the rule lock (`Lock.compare`), the domain lint (`checkDomainMap` against a baseline file) and `Registry.evolution` against the registry the last deploy recorded; it is a **Resource, not the Action §3.2 names**, because the evolution check reads back the deployed registry, which only a resource's state holds. `StoreSchema` takes the gate so the schema is applied only after it passed. `src/internal/alchemy.ts` pins `Provider` as its module and `Plan`, `Apply`, `InMemoryState`, `AlchemyContext` and `Stage`, with which `src/test/harness.ts` runs a stack in-process as `alchemy dev` does. Tests: `Gate.test.ts` (an unchanged second deploy plans `noop`; a weakened rule, a new cross-domain link and a lowered revision each fail the plan) and `StoreSchema.test.ts` (with `GES_PG_URL`: an unchanged second deploy plans `noop`; a newer layout fails at plan and at apply time naming both versions; a failing gate applies nothing). Not done: a connection from inside a VPC (0.3), `examples/company/` (PR89's Worker example; a stack with `Graph.gate` and `Graph.StoreSchema` comes with DEP01). L07 is done.

#### DEP01. The 0.1 deploy: one Cloudflare Worker over Neon, deployed once, smoke-tested over HTTP and MCP, destroyed

- **Milestone** 0.1 · **size** M · **depends on** L05a, L07, L13; DR-18, DR-19 (OA-4) · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) §3.4 and DEP01
- **Review round 2:** New (R2C-06; owner, round-2 item 3). Its first step **confirms DR-19** (decided 2026-12-11: Hyperdrive) by recording round trips per command for Hyperdrive and Neon's serverless driver against a Neon branch. Then a `workflow_dispatch` workflow deploys the 0.1 stack with `alchemy deploy` to the owner's Cloudflare and Neon accounts (credentials from GitHub secrets, DR-18), smoke-tests a command and a query through the generated HTTP client and an MCP client, and runs `alchemy destroy` always, even on failure.
- **Done when (0.1):** the workflow's log, linked from the PR, shows deploy, both smoke paths green and destroy; the accounts hold nothing afterwards; DR-19 is recorded as confirmed by measurement.

#### AE01. Type-cost benchmark repaired: fixtures compile and a broken one fails the run; the study's command and model shapes as styles

- **Milestone** 0.1 · **size** S · **depends on** T04, T30 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §5.6, §5.7
- **API ergonomics (owner, 2026-12-12):** AE01 (P14). First PR of the batch (DR-72). Split by PR: one row, PR100.
- **Done in PR100:** `packages/graph-eventstore/bench/types/`: `gen.mjs` emits today's public API (each domain's queries, requirements over them, `Command.make(…)…build()` with `chain.add`, command registry and `Model.make`; `compose.ts` and `styles.ts` import only core exports); `run.mjs` checks every fixture with `tsgo --noEmit` before timing it and exits 1 naming those that do not compile (CI's `type benchmark` job fails on it; timings never do). New command styles `fluent`, `list`, `object`, `record` over a bench-only copy of the study sketch's P2–P6 (`ergonomics.ts`; README says which AE todo deletes each part). `RESULTS.md` regenerated with a full run: the study's §5.6 slope holds on the realistic model (`record` over the chained registry 1.6×, 2.2×, 2.6× faster at 100, 300, 600 events). Found, outside scope: a registry with a revised payload makes no requirement over a query compile (revisions are now the opt-in `rev` extra), and a module's command is not accepted by the merged registry (`CommandSuccess.ids`).

#### AE02. `Registry.define`: the registry as one literal grouped by domain, `oneFactPer` required and typed; `.add`, `.seal()` and the identity lint removed

- **Milestone** 0.1 · **size** L · **depends on** AE01; DR-65, DR-66, DR-67 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §2, §5.1, §6 rows 7–9
- **API ergonomics (owner, 2026-12-12):** AE02 (P1, P6). Lands as two PRs: `Registry.define` and every model a reader sees moved onto it (PR101); the chain, `.seal()`, `identity:` and the identity lint removed, the rest of the tests moved (PR102). The registry refuses a tag whose payload field and backlink share a name (DR-67). Replaces ID03's `seal()` lint by the type of `oneFactPer` (DR-66).
- **Done in PR101:** `Registry.define(domains)` (`src/RegistryDefine.ts`, in the `Registry` namespace with `Registry.optional`): per tag `payload` (plain fields) and `oneFactPer` required, `backlinks`, `actor` and `description` (default: the tag) optional; the type refuses a tag in two domains, a backlink to no tag, an `actor` that is not a backlink, a `oneFactPer` key that is neither field nor backlink, and `"content"`/`"content-per-run"` without an `actor` (`src/test/RegistryDefine.test.types.ts`); `define` refuses a backlink cycle, naming it, and a payload field sharing a backlink's name. The result (`DefinedRegistry`, exported at the root so declarations can name it) is today's sealed registry with `revisePayload`, `addBacklink` (refusing a cycle, not a later target), `addRules` and `deprecate` as methods. Same fingerprint and identity modes as the chain (core test of the company model; the example pins the chain's fingerprint and the day's ids). Moved onto it: `examples/company`, `examples/side-by-side`, the library model (core `examples/library/` and graph-eventstore-testing's `src/library/`, one `as const` block per domain file), the docs site, the READMEs, the by-domain guide, and the bench's `literal` one-registry style (`defineEvents` deleted). 600-event registry alone: 0.70 s and 434k instantiations against the chain's 5.10 s and 2,582k. `.add`, `.seal()`, `identity:` and the lint stay until PR102.
- **Done in PR102:** `EventRegistry` (the class, `.add`, `.seal()`) is exported by no entry point (`test-dist/legacy-imports.ts` expects it missing from the root, `./memory` and `./internal`); `define` builds through it internally and seals with `sealRegistry`. The `seal()` identity lint is deleted: its no-actor rule is `oneFactPer`'s type (DR-66); its personal-field rule (a personal field under plain `"content"`) is kept as a refusal `define` and each evolution method make when they run, since the type cannot see personal fields. `IdentityMode` stays exported (the `identity` of each event in `DefinedRegistry`'s type). Refusal messages say `Registry.define` (or the evolution method) instead of `EventRegistry`. Every test, fixture, conformance suite, store test and the runtime bench fixture is written with `define`, by a TypeScript-AST script over the `.add` chains (the chain's unmarked `"content"` with no actor became `oneFactPer` over every payload field and backlink: the same ids), sub-registries as `{ events }` slices of one defined company, and a generated registry (the Postgres feed load test) built in code with a widened type. Kept on the internal builder: `src/test/RegistryDefine.test.ts`'s chain-versus-define fingerprint test, and the type benchmark's `chained` style and `compose.ts` module prototypes (they import the source module, not an entry point).

#### AE03. Filters as a sentence: `.tracesTo(id, { via })` with a typed path, `.only`, `.where`; the leaf's `lineage` field

- **Milestone** 0.1 · **size** M · **depends on** AE01; DR-06 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §1.4
- **API ergonomics (owner, 2026-12-12):** AE03 (P5). Path-free lineage is `.tracesTo(id, { anyRole: "Tag" })` (DR-06). The leaf's data field `tracesTo` becomes `lineage` so a method cannot shadow it (the sketch's bug, study §1.4); a conformance case pins that a narrowed leaf narrows.
- **Done in PR103:** `Filter.tag` (free and the kit's) returns a filter that narrows: `.tracesTo(id | ids, { via })` takes the ancestor's tag from the id and types `via` by `PathsTo<Events, Tag, Target>` (depth 6; over several tags, the paths common to all), `.tracesTo(id, { anyRole: "Tag" })` path-free, `.only(id, …)`, `.where({ field: value })` (JSON Logic `==`; anything else is the `payload` option). The narrowings live on the filter's prototype, so its own fields stay its data; the leaf's field is `lineage` (and `makeLineageEventFilter`'s option), read by both SQL compilers, the reference matcher, the footprint and the context reads. A path that ends at a union backlink names the ancestor under each member. The options form for `tracesTo` and `ids` is gone from `Filter.tag`; every filter in packages, tests, examples, the demo and the docs is fluent. Kept as `tracesTo` on purpose: the replication seed's wire field (stream keys) and the deployment fingerprint's description (stored fingerprints). Type tests in `FluentFilter.test.types.ts`; conformance case `fluent filters` on every store. The bench's `fluent` style is the library's (P3 deleted from `ergonomics.ts`).

#### AE04. `Query.make` with `description` and plain `params`; `Requirement.make(name, { over, holds, otherwise })` and `.for(params)`

- **Milestone** 0.1 · **size** M · **depends on** AE03; DR-69 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §1.3, §1.4, §6 row 13
- **API ergonomics (owner, 2026-12-12):** AE04 (P4, P5). `.for(params)` is the bound requirement `requires` takes in AE05.
- **Done in PR104:** `Query.make(name, { description, params, sources, fold, bound? })`: `description` is required and on the `Query`; `params` are plain fields (`{}` for none) made into the struct, or a schema (the escape hatch). The Api's OpenAPI operation and MCP tool take a query's description from the field. `Requirement.make(name, { over, holds, otherwise, description?, fails? })` with `refuse(error, message)` (`Requirement.refuse`, and `refuse` on `Model.kit`); `description` defaults to the name; the error name stays a literal (`ErrorsOf<…, "AssignPackage">` is still `"PackageAlreadyAssigned"`). The four-string form is gone; the builder (requirements not over a query) starts from `Requirement.make(name, { otherwise })`, and `alsoRefusesWith` takes refusals. Every requirement (`Requirement.Definition`) has its `name` and `.for(params)`, a `Requirement.Bound` typed by its query's parameters and carrying the query's answer type (for AE05's `answers`); `.require(key, R, map)` takes it until PR105. Every query and requirement in packages, tests, the testing package's library model, the examples, the demo and the docs is rewritten; requirement names in the examples are the constants' names. The bench's queries and requirements are the library's in every style (P4 deleted from `ergonomics.ts`; `Answers` stays there, over `Requirement.Bound`, until AE05).

#### AE05. `Command.make(name, { … })` as one definition object; `Id.existing`; the builder chain removed

- **Milestone** 0.1 · **size** L · **depends on** AE02, AE04; DR-68, DR-69 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §1.2, §1.3, §5.2, §6 rows 3, 4, 13
- **API ergonomics (owner, 2026-12-12):** AE05 (P3). Lands as two PRs: the object form, with the example, demo and docs moved (PR105); the chain and `eventIdSchema` removed, the rest moved (PR106, after AE02's removal so the two migrations do not collide). No second way (DR-68).

#### AE06. `Command.record(tag, …)`: commands derived from a fact, named by the tag

- **Milestone** 0.1 · **size** M · **depends on** AE05; DR-67 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §3
- **API ergonomics (owner, 2026-12-12):** AE06 (P2). The example's four plain commands become records and the demo's names follow (`OnboardCourier` → `CourierOnboarded`).

#### AE07. `Model.make({ events, commands: [...], queries, rules })`; `Api.make` exposing by value; `underMerge`

- **Milestone** 0.1 · **size** M · **depends on** AE05; DR-70 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §1.5, §1.6
- **API ergonomics (owner, 2026-12-12):** AE07 (P7, P9). `CommandRegistry` leaves the public surface; a duplicate command name is a `ModelInvalid` problem.

#### AE08. `Commands.run`; a result's `ids`, `all` and `appended`, on the wire too

- **Milestone** 0.1 · **size** M · **depends on** AE05 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §6 rows 1, 2; §5.4
- **API ergonomics (owner, 2026-12-12):** AE08 (P8). Changes the HTTP and MCP answers.

#### AE09. Vocabulary: path agreements (`agree`, `PathAgreementViolated`), `_tag: "Requirement"`, `Memory.layer` and its siblings

- **Milestone** 0.1 · **size** M · **depends on** AE02; DR-70 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §6 rows 5, 6, 10
- **API ergonomics (owner, 2026-12-12):** AE09 (table 6 rows 5, 6, 10). The error catalogue entry is renamed with its wire mapping; status codes unchanged.

#### AE10. Entry points: the root for model authors, `graph-eventstore/store` for the contract

- **Milestone** 0.1 · **size** M · **depends on** AE06–AE09; DR-71 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §5.5
- **API ergonomics (owner, 2026-12-12):** AE10 (P10). Moves names; renames nothing. The API report budget is lowered to the new counts.

#### AE11. The company example, the side-by-side, the docs site and the README in the new shape; the sketch layer retired

- **Milestone** 0.1 · **size** M · **depends on** AE10 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §1–§3, §6, §7
- **API ergonomics (owner, 2026-12-12):** AE11. Reads the result as a whole after each PR changed its names; retires the sketch layer under `docs/architecture/api-ergonomics/`.

#### DOC03. Getting started, one tested page per step, and the `create-graph-eventstore` template

- **Milestone** 0.1 · **size** M · **depends on** U02, L13, V08, T47, DOC01, DEP01, AE10, AE11 · **detail** [`architecture/release.md`](../architecture/release.md) §5–6
- **Also (Alchemy amendment):** The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI)
- **Review round 2:** Owns the "Deploying" page (R2C-26). Lands as two PRs: the tested pages; then the `create-graph-eventstore` template.
- **API ergonomics (owner, 2026-12-12):** Written after the batch AE02–AE11, in the shape that stays (DR-72): depends on AE10 and AE11.

## 0.1 PR sequence

Review round 2 (lens C, revised for the owner's round-2 decisions: no RouteLab gate, the deploy retargeted to
Cloudflare and Neon, readiness first). Each row is one thread and one PR, sized to finish, rebase and get green in
about a day; ½ d is the smallest, nothing is over 2 d, and the 2 d rows are pure refactors with a property test.
**Group** is the earliest round in which a PR can start once every PR it depends on has merged; PRs in one group
can run in parallel. Groups are computed from "Depends on", which carries every todo dependency of the index above.
`scripts/plan-graph.ts` recomputes both.

- **112 PRs** in this repository, covering every 0.1 todo except the gate REL02 (owner action OA-2). Q01, PD01 and L01 are one decision-notes PR (PR02): the owner accepted their designs on 2026-12-11, and the PR writes what they still call for.
- **API ergonomics batch (PR100–PR112):** added on 2026-12-12 from the owner's decisions on [`../architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) (DR-65 to DR-73, [`../decisions/2026-12-api-ergonomics.md`](../decisions/2026-12-api-ergonomics.md)): AE01 first, then AE02–AE11, before the getting-started guide and the template (PR98, PR99, DR-72). AE12 and AE13 are 0.2 todos and AE14 a later one, not PRs of 0.1.
- **Thread briefs:** one per row in [`threads/0.1/`](threads/0.1/README.md), with the launch waves and the progress table.
- **Critical path:** 31 PRs, about 39.5 agent-days end to end, not counting review and rebase waits: PR01 → PR03 → PR19 → PR24 → PR35 → PR38 → PR44 → PR50 → PR56 → PR60 → PR63 → PR65 → PR67 → PR69 → PR72 → PR75 → PR77 → PR78 → PR79 → PR81 → PR83 → PR100 → PR103 → PR104 → PR105 → PR106 → PR109 → PR111 → PR112 → PR98 → PR99. From 2026-12-12, with PR01–PR92 and PR94–PR96 merged, what remains is the API ergonomics batch and the guide: PR100 → PR103 → PR104 → PR105 → PR106 → PR109 → PR111 → PR112 → PR98 → PR99, about 13.5 agent-days; PR93 and PR97 run beside it.
- **Total work:** about 121 agent-days. **Parallelism:** group 3 has 12 PRs ready at once and groups 2–8 have 6–12 each; the store track (T18 → T19 → T20 → T21 → T24 → T27 → T28 → T29) is strictly sequential.
- **Owner gates on the way:** OA-5 is done and every 0.1 decision is decided (2026-12-11); OA-1 once PR01 is green; OA-4 (credentials, requested by PR97's thread) before DEP01; OA-2 and OA-3 before REL03.

| PR | What | Todos | Depends on | Group | Blocking decisions | Size |
|---|---|---|---|---|---|---|
| PR01 | Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template | RD01 | — | 1 | — (OA-5 done); OA-1 after | M (1 d) |
| PR02 | Decision notes: deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01) | Q01, PD01, L01 | — | 1 | — (DR-07, 08, 09 decided) | S (½ d) |
| PR03 | The key-value store leaves the build | KV00 | PR01 | 2 | — | S (½ d) |
| PR04 | Self-contained tests; the Postgres CI job becomes required | T02 | PR01 | 2 | — | S (½ d) |
| PR05 | API report per package and its CI check | T49 | PR01 | 2 | — | S (½ d) |
| PR06 | Sync ports leave the store files; import-cycle check in CI | T16 | PR01 | 2 | — | S (½ d) |
| PR07 | Chains: fixes for B23 and B29, typed decode failures, deletions | T10 (first half) | PR01 | 2 | — | M (1 d) |
| PR08 | Registry: refusals, real seal, deletions | T11 (first half) | PR01 | 2 | — | M (1 d) |
| PR09 | A command returns what it created; emits checked (sequence-number token until T27a) | T32 | PR01 | 2 | — | M (1 d) |
| PR10 | Type-cost benchmark on a scaled synthetic model, with composition and the API-shape candidates | T04, R05 | PR01 | 2 | — | M+ (1½ d) |
| PR11 | Release policy; changeset check wired to the API report | REL01 | PR05 | 3 | — (DR-11 decided) | S (½ d) |
| PR12 | Postgres: run every query once | T05 | PR04 | 3 | — | S (½ d) |
| PR13 | Postgres: smaller defects (causes, schema option, transaction getById, dead code) | T08 (first half) | PR04 | 3 | — | M (1 d) |
| PR14 | Chains: one add, one concat (`concatAllIndexed`), un-exports, README | T10 (second half) | PR07 | 3 | — | S (½ d) |
| PR15 | Registry: group → domain, `Registry.fingerprint`, un-exports | T11 (second half) | PR08 | 3 | — | S (½ d) |
| PR16 | Event id v1 test vectors (the amended spec) | ID01 | PR04 | 3 | — (DR-04, DR-05 decided) | S (½ d) |
| PR17 | Layout version per store and one migration runner | MG01 | PR04 | 3 | — | M (1 d) |
| PR18 | Benchmarks: append, query, start-up, bundle on three stores | PF01 | PR04 | 3 | — | M (1 d) |
| PR19 | Conformance harness, capabilities, library fixture; nine contract files moved; today's behaviour pinned | T03 (first half) | PR03, PR04 | 3 | — | M+ (1½ d) |
| PR20 | Request context replaces userData; `.uses`; the Actor service | T33 | PR09 | 3 | — (DR-29 decided) | M (1 d) |
| PR21 | Error catalogue, generated, with wire mappings | ER01 | PR05 | 3 | — (DR-14 decided) | S (½ d) |
| PR22 | Docs site skeleton | DOC01 | PR05 | 3 | — | M (1 d) |
| PR23 | Postgres: event cache as SqlResolver; batched migration side table; bounded cache | T08 (second half), E01 | PR13 | 4 | — | M (1 d) |
| PR24 | Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence) | T03 (second half) | PR19 | 4 | — | M (1 d) |
| PR25 | Registry stops importing a service | T17 | PR15 | 4 | — | M (1 d) |
| PR26 | Domain map and domain lint with baseline | R01, R02 | PR15 | 4 | — | M (1 d) |
| PR27 | Command execution: all violations, reads in context, retryOnConflict | T34 | PR20 | 4 | — | M (1 d) |
| PR28 | Canonical form v1 in EventHash; rev, reserved members, receiver checks; golden vectors | ID02 | PR16 | 4 | — (DR-04, DR-08 decided) | M (1 d) |
| PR29 | Postgres: per-table object names, payload indexes option, migration | T06 | PR17 | 4 | — | M (1 d) |
| PR30 | Guide: one file per domain | R03 | PR26 | 5 | — | S (½ d) |
| PR31 | Postgres: sync side table opt-in | T07 | PR17, PR29 | 5 | — | M (1 d) |
| PR32 | SQLite: delivery, counter sequence, cache, bound parameters, insert chunking | T09 | PR17, PR24 | 5 | — | M+ (1½ d) |
| PR33 | Filter combinators, role paths, reference matcher; signatures in the three stores | T22 | PR24 | 5 | — (DR-01, DR-06 decided) | M+ (1½ d) |
| PR34 | Identity modes per tag and the seal() lint | ID03 | PR08, PR15, PR28 | 5 | — (DR-05 decided) | S (½ d) |
| PR35 | One append plan shared by the three stores, no behaviour change (property test) | T18 (first half) | PR03, PR07, PR14, PR18, PR24, PR25 | 5 | — | L (2 d) |
| PR36 | Immutable, typed, registry-bound command registry; `.require` across registries | T35 (first half), R04 | PR10, PR27 | 5 | — | M+ (1½ d) |
| PR37 | History generator: the plan | V01 (first half) | PR08, PR15, PR24 | 5 | — | M (1 d) |
| PR38 | Missing parents refused on every store; Postgres append batched | T18 (second half) | PR35 | 6 | — | M (1 d) |
| PR39 | "Requirement" everywhere (Requirement.ts, RequirementFailed) | T35 (second half) | PR36 | 6 | — | S (½ d) |
| PR40 | Postgres filter compiler (one WHERE builder, windows in conflicts) | T23 (Postgres half) | PR12, PR32, PR33 | 6 | — | M+ (1½ d) |
| PR41 | SQLite filter compiler and backlink_paths (numbered migration) | T23 (SQLite half) | PR12, PR17, PR32, PR33 | 6 | — | M+ (1½ d) |
| PR42 | Query, Fold (kit form) and the one-shot reference engine | Q02 | PR02, PR33 | 6 | — (DR-07 decided) | M+ (1½ d) |
| PR43 | History generator: realise, path agreement, discard rate, shrinking | V01 (second half) | PR37 | 6 | — | M (1 d) |
| PR44 | Shared replicateFromRemote and checkReplicated (Postgres gains it) | T19 (first half) | PR06, PR38 | 7 | — | M+ (1½ d) |
| PR45 | json-logic-effect: operator set = compiler set, typed errors | T25 (first half) | PR40, PR41 | 7 | — | M (1 d) |
| PR46 | Requirements are queries | Q04 | PR39, PR42 | 7 | — | M (1 d) |
| PR47 | Typed query registry | Q05 | PR36, PR39, PR42 | 7 | — | M (1 d) |
| PR48 | Linear extensions: all, sample, singleSwap, downSets | V02 | PR43 | 7 | — | M (1 d) |
| PR49 | Footprint from the command registry (own watch-shape type) | P03 | PR36, PR39, PR43 | 7 | — | M (1 d) |
| PR50 | Shared pending-chain builder and isPending | T19 (second half) | PR44 | 8 | — | M (1 d) |
| PR51 | One predicate semantics in three engines, with the table test | T25 (second half) | PR45 | 8 | — (DR-02 decided) | M (1 d) |
| PR52 | Model.make and Model.kit | MD01 | PR36, PR39, PR47 | 8 | — | M (1 d) |
| PR53 | Store laws: idempotence, order, missing parent | V03 (part 1) | PR38, PR48 | 8 | — | M (1 d) |
| PR54 | Order-independence for query folds | V04 | PR42, PR48 | 8 | — | M (1 d) |
| PR55 | Api declaration and RPC group (commands and queries); the -api package | U01 (first half) | PR21, PR36, PR39, PR47 | 8 | — (DR-10 decided) | M+ (1½ d) |
| PR56 | Reader and writer derived from one instance | T20 | PR50 | 9 | — | M (1 d) |
| PR57 | Store laws: filter algebra and SQL agreement | V03 (part 2) | PR40, PR41, PR53 | 9 | — | M (1 d) |
| PR58 | Typed clients (HTTP, in-process) and request-context middleware | U01 (second half) | PR20, PR55 | 9 | — | M (1 d) |
| PR59 | Deployment.manifest(model), 0.1 fields | L02 | PR02, PR17, PR29, PR52 | 9 | — (DR-09 decided) | M (1 d) |
| PR60 | Memory store strict and simple inside | T21 | PR56 | 10 | — | M (1 d) |
| PR61 | HTTP with OpenAPI | U02 (first half) | PR21, PR58 | 10 | — | M (1 d) |
| PR62 | MCP tools (McpServer; tested with McpClient and McpTest) | U02 (second half) | PR58 | 10 | — | M (1 d) |
| PR63 | SQLite decodes; one undecodable-row report on every store | T24 | PR32, PR60 | 11 | — | M (1 d) |
| PR64 | Command explorer: plans, staleness, outcomes | V05 (first half) | PR09, PR27, PR36, PR39, PR60 | 11 | — | M+ (1½ d) |
| PR65 | Positions: the type, the contract and the memory store | T27a (first half) | PR02, PR40, PR41, PR60, PR63 | 12 | — (DR-07 decided) | M+ (1½ d) |
| PR66 | Command explorer: outcomes table and seeded walks | V05 (second half) | PR64 | 12 | — | M (1 d) |
| PR67 | Positions: callers (commands, contexts, in-memory projector, sync cursors, projector reads) | T27a (second half) | PR65 | 13 | — | M (1 d) |
| PR68 | Rules: always, stable, sometimes over explored histories | V06 (first half) | PR42, PR49, PR52, PR66 | 13 | — | M+ (1½ d) |
| PR69 | Positions in the Postgres store | T27b | PR67 | 14 | — | M (1 d) |
| PR70 | Read-your-writes by token on one store | Q03 | PR09, PR42, PR67 | 14 | — | S (½ d) |
| PR71 | Rules: footprint skipping and the unpinned-filter lint | V06 (second half) | PR68 | 14 | — | M (1 d) |
| PR72 | Positions in the SQLite store; old positional arguments removed | T27c | PR67, PR69 | 15 | — | M (1 d) |
| PR73 | Replicas: k memory stores, partition, convergence | V07 (first half) | PR50, PR71 | 15 | — | M+ (1½ d) |
| PR74 | Store laws: positions and evolution | V03 (part 3) | PR57, PR72 | 16 | — | M (1 d) |
| PR75 | Store core plus capabilities as Layers; "not supported" dies removed; files renamed | T28 (part 1) | PR56, PR72 | 16 | — | L (2 d) |
| PR76 | Rules under merge: classification and the counterexample | V07 (second half) | PR73 | 16 | — | M (1 d) |
| PR77 | The read shape: query, count, head (callers in Q02, Q04, Q05, V05 renamed) | T28 (part 2) | PR75 | 17 | — | M+ (1½ d) |
| PR78 | Sync members moved to ports (SyncQueue, SyncInbox, SyncStatus), no redesign | T28 (part 3) | PR77 | 18 | — | M (1 d) |
| PR79 | One plain StoredEvent: parents, stored.position and persistedAt | T29 (first half) | PR78 | 19 | — | M+ (1½ d) |
| PR80 | Published root entry exports the core only; legacy code unexported (DR-15) | T43 | PR06, PR25, PR78 | 19 | — | M (1 d) |
| PR81 | Ghosts opt-in: withAncestors; projector handler contexts | T29 (second half) | PR79 | 20 | — | M (1 d) |
| PR82 | Split the Postgres and SQLite store files in place | T44a (first half) | PR40, PR41, PR78, PR80 | 20 | — | M (1 d) |
| PR83 | A store typed by its registry once | T30 | PR10, PR81 | 21 | — (DR-03 decided) | L (2 d) |
| PR84 | Workspace packages -postgres and -sqlite; layout picture | T44a (second half) | PR80, PR82 | 21 | — | M+ (1½ d) |
| PR85 | Leftover sweep: no application names in source | T48a | PR84 | 22 | — | S (½ d) |
| PR86 | The testing package (laws move from src/laws/) | T46 | PR24, PR84 | 22 | — | M (1 d) |
| PR87 | Alchemy package skeleton (., ./Cloudflare, ./Testing), import lint, weekly canary | L04 | PR02, PR84 | 22 | — | S (½ d) |
| PR88 | Verify.model: composition, report, snapshot test | V08 (first half) | PR52, PR54, PR74, PR76, PR86 | 23 | — | M+ (1½ d) |
| PR89 | The Postgres store as a Layer in a Cloudflare Worker (Hyperdrive path) | L05a | PR12, PR23, PR29, PR31, PR87 | 23 | — (DR-19 decided) | M (1 d) |
| PR90 | Publishable packages (core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect) | T47 | PR51, PR58, PR84, PR86, PR87 | 23 | — (DR-12 decided) | M (1 d) |
| PR91 | Shrinking, Story, Mermaid counterexample | V08 (second half) | PR88 | 24 | — | M (1 d) |
| PR92 | serve: one fetch for HTTP, RPC and MCP on a Worker | L13 | PR20, PR61, PR62, PR89 | 24 | — | M (1 d) |
| PR93 | Release workflow with provenance and licence check | REL03 | PR11, PR90 | 24 | OA-2 (REL02), OA-3 | M (1 d) |
| PR94 | Rule lock and require | V09 | PR91 | 25 | — | S (½ d) |
| PR95 | The same domain in Alchemy's package and here, side by side | DOC02 | PR61, PR62, PR91 | 25 | — (DR-16 decided) | M+ (1½ d) |
| PR96 | Graph.StoreSchema and Graph.gate (lock, domain lint, evolution) | L07 | PR26, PR59, PR87, PR94 | 26 | — | M+ (1½ d) |
| PR97 | Confirm the driver by measurement (DR-19), deploy the 0.1 stack once to Cloudflare and Neon, smoke-test over HTTP and MCP, destroy | DEP01 | PR92, PR96 | 27 | OA-4 (DR-18, DR-19 decided) | M (1 d) |
| PR100 | Type-cost benchmark repaired (fixtures compile, a broken one fails the run); the study's command and model shapes as styles | AE01 | PR10, PR83 | 22 | — (DR-72 decided) | S (1 d) |
| PR101 | `Registry.define`: one literal grouped by domain, `oneFactPer` required and typed; models a reader sees moved onto it | AE02 (first half) | PR100 | 23 | — (DR-65, DR-66, DR-67 decided) | L (2 d) |
| PR103 | Fluent filter leaves: `.tracesTo(id, { via })` with typed paths, `.only`, `.where`; the leaf's `lineage` field | AE03 | PR100 | 23 | — (DR-06 decided) | M+ (1½ d) |
| PR102 | The registry chain, `.seal()` and the identity lint removed; every test and fixture on `define` | AE02 (second half) | PR101 | 24 | — (DR-65, DR-66 decided) | M+ (1½ d) |
| PR104 | `Query.make` with description and plain params; `Requirement.make(name, { over, holds, otherwise })`, `.for` | AE04 | PR103 | 24 | — (DR-69 decided) | M+ (1½ d) |
| PR105 | `Command.make(name, { … })` as one definition object; `Id.existing`; example, demo and docs moved | AE05 (first half) | PR104 | 25 | — (DR-68, DR-69 decided) | L (2 d) |
| PR110 | Vocabulary: path agreements (`agree`), `_tag: "Requirement"`, `Memory.layer` and its siblings | AE09 | PR102 | 25 | — (DR-70 decided) | M (1 d) |
| PR106 | The command builder chain and `eventIdSchema` removed; every test on the object form | AE05 (second half) | PR102, PR105 | 26 | — (DR-68 decided) | M+ (1½ d) |
| PR107 | `Command.record(tag, …)`; the example's plain commands and the demo's names follow | AE06 | PR106 | 27 | — (DR-67 decided) | M (1 d) |
| PR108 | `Model.make({ events, commands: [...] })`, `Api.make` by value, `underMerge` | AE07 | PR106 | 27 | — (DR-70 decided) | M (1 d) |
| PR109 | `Commands.run`; a result's `ids`, `all`, `appended`, on the wire too | AE08 | PR106 | 27 | — | M+ (1½ d) |
| PR111 | Entry points: the root for model authors, `graph-eventstore/store` for the contract | AE10 | PR107, PR108, PR109, PR110 | 28 | — (DR-71 decided) | M+ (1½ d) |
| PR112 | The example, the side-by-side, the docs site and the README in the new shape; sketch layer retired | AE11 | PR111 | 29 | — | M (1 d) |
| PR98 | Getting started: one tested page per step, "Deploying" included | DOC03 (first half) | PR22, PR61, PR90, PR91, PR97, PR111, PR112 | 30 | — | M (1 d) |
| PR99 | The create-graph-eventstore template | DOC03 (second half) | PR90, PR98, PR112 | 31 | — | M (1 d) |

**Gates outside the PR table:** REL02 (OA-2, the owner's npm account) before the release PR; branch protection
(OA-1) once PR01 is green. RouteLab's steps are not in 0.1 at all.

**What each PR still needs before it starts without asking** is in its thread brief (`threads/0.1/`), which copies
the todo's notes (signatures for U01, tools for U02, `Actor`'s shape for T33, the parts rule for T22/T23 and T27, the
stand-in for positions in T32 and Q02, where `laws/` live before T46, the manifest's 0.1 fields for L02) and gives a
default for each open detail; every decision they cite is decided. A thread that still finds a gap asks with the
question tool, citing the PR row.


## Milestone 0.2: sync and phones

Decisions: DR-20 to DR-25, DR-27 and DR-40 (moved from 0.4). The milestone is sync made safe to publish: no sync package ships without admission (SEC02, with SEC04's interim ports) and a versioned protocol (SP01).

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| T31 | The key-value store, rebuilt on the 0.1 contract: atomic chains, honest counters | T28, T29, T46 | L |
| T50 | Negating events are never pruned or evicted while their target is held; the law | T28 | M |
| U03 | Live queries (`watch`) and the CLI | U01, Q03 | L |
| EV01 | Owner accepts the evolution and skew rules | DR-20 | S |
| SP01 | The sync protocol spec, a version in the handshake, the support window | DR-21 | M |
| MG02 | Key-value layout migration under unsynced data | MG01, T31 | M |
| RW01 | Owner accepts the history-rewrite design (alias table) | DR-24 | S |
| RW02 | `Rewrite.plan` and the alias table, verified by re-hashing and the query law | RW01, T18, T29, Q02 | L |
| SEC01 | Owner accepts the threat model | DR-22 | S |
| TM01 | Time policy accepted; a `Clock` port with an NTP-corrected device implementation | DR-23 | S |
| I02 | `Actor` value: authentication context, digests, identity (absorbs A02) | T33; DR-27, DR-40 | S |
| I03 | The `Authentication` port and its composition | I02; DR-27 | M |
| I05 | Actor-marked backlinks and the authoring-class field | I02, T33; DR-27 | M |
| I06 | OIDC and bearer-token provider adapter | I03; DR-27 | M |
| UI01 | `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt` | Q03, U01, U03 | M |
| UI02 | Guide: offline answers and request events | UI01 | S |
| T12 | Sync hub: result order, duplicates, failures | SP01 | M |
| T13 | Sync device: worker backoff, honest idle, tests | T12 | M |
| T14 | Replicator: record what it did; one declaration per shape | T12 | M |
| T27d | Positions and command contexts in the key-value store | T27a, T31 | M |
| T44b | Workspace packages for the key-value store and sync | T44a, T31, T12; DR-25 | L |
| T51 | Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore | T13, T27d | M |
| EV02 | Registry fingerprints in the handshake; unknown tags kept on every store | EV01, SP01, T24 | M |
| EV03 | The evolution law across two replicas | EV02, V03 | S |
| TM02 | Recorded time at the hub, the future-skew quarantine, the skewed-clock law | TM01, T29, T12 | M |
| SC01 | The hub persists a chain in one transaction | T12 | M |
| SEC04 | The hub's interim ports: receive gate, standing and write relations as application functions | T12, I02 | M |
| SEC02 | Admission on the hub: authoring classes, author, standing, budgets | SEC01, I05, T12, SEC04; DR-26 | M |
| V11 | Convergence and rules under merge through the real sync path | V07, T12, SEC02 | M |
| PF02 | Benchmarks: sync throughput and device start-up on the key-value store | PF01, T13, T31 | S |
| AE12 | A handler reads the answers its requirements were checked against (`handle(input, chain, { answers })`) | AE05; DR-73 | S |
| AE13 | Design note, then build: a backlink required of new events and absent on old ones, with `rev` and the skew rules | AE02, EV01; DR-04, DR-20, DR-73 | L |

### Dependencies inside the milestone

```mermaid
flowchart LR
  T31 --> MG02
  RW01 --> RW02
  I02 --> I03
  I02 --> I05
  I03 --> I06
  U03 --> UI01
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
  TM01 --> TM02
  T12 --> TM02
  T12 --> SC01
  T12 --> SEC04
  I02 --> SEC04
  SEC01 --> SEC02
  I05 --> SEC02
  T12 --> SEC02
  SEC04 --> SEC02
  T12 --> V11
  SEC02 --> V11
  T13 --> PF02
  T31 --> PF02
```

### Todos

#### T31. The key-value store, rebuilt on the 0.1 contract: atomic chains, honest counters

- **Milestone** 0.2 · **size** L · **depends on** T28, T29, T46 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 2:** Rebuilds the store KV00 removed (DR-15), on the 0.1 contract, passing the testing package's conformance suite; the old body's fixes are its requirements.

#### T50. Negating events are never pruned or evicted while their target is held; the law

- **Milestone** 0.2 · **size** M · **depends on** T28 · **detail** this plan
- **Review round 1:** B-02. Derived from relation `revokedBy` declarations and from requirements with an absence leaf; until A03 exists a store option lists negating tags. Law: deleting any deletable set never turns a refused check into an allowed one.

#### U03. Live queries (`watch`) and the CLI

- **Milestone** 0.2 · **size** L · **depends on** U01, Q03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (S03)
- **Also (Alchemy amendment):** `watch` over `ObjectState.sockets` on object hosts, Server-Sent Events on functions; the CLI reads the URL from the stack's outputs
- **Review round 2:** Absorbs Q03's live engine (R2C-18).

#### EV01. Owner accepts the evolution and skew rules

- **Milestone** 0.2 · **size** S · **depends on** DR-20 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2

#### SP01. The sync protocol spec, a version in the handshake, the support window

- **Milestone** 0.2 · **size** M · **depends on** DR-21 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §3
- **Review round 1:** Every later todo that changes the wire (T12, SEC02, SC07, P08, BL09, I12, PD04) edits the spec and bumps the version in the same pull request.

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

- **Milestone** 0.2 · **size** S · **depends on** T33; DR-27, DR-40 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I03. The `Authentication` port and its composition

- **Milestone** 0.2 · **size** M · **depends on** I02; DR-27 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** The port's Layers take values; the JWKS address arrives as an Output when the provider is in the same stack

#### I05. Actor-marked backlinks and the authoring-class field

- **Milestone** 0.2 · **size** M · **depends on** I02, T33; DR-27 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

#### I06. OIDC and bearer-token provider adapter

- **Milestone** 0.2 · **size** M · **depends on** I03; DR-27 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Review round 1:** I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given.
- **Review round 2:** In 0.2 by DR-27 because admission needs an authenticated author; done when a command runs as the subject given by a test issuer's token (R2A-18).

#### UI01. `graph-eventstore-atom`: query atoms with frontier, `pendingLocal`, `lastSyncedAt`

- **Milestone** 0.2 · **size** M · **depends on** Q03, U01, U03 · **detail** [`architecture/queries.md`](../architecture/queries.md) §9

#### UI02. Guide: offline answers and request events

- **Milestone** 0.2 · **size** S · **depends on** UI01 · **detail** [`architecture/queries.md`](../architecture/queries.md) §9

#### T12. Sync hub: result order, duplicates, failures

- **Milestone** 0.2 · **size** M · **depends on** SP01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 1:** Moves to 0.2 with sync; the wire change goes through the protocol spec.
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data
- **Also (Effect 4.2.1 note):** In `SyncRpc.ts`, drop the middleware's errors from each RPC's own `error` schema: since 4.1.3 a handler may fail with them directly. Document for hosts that `RpcServer.make({ onInvalidRequest })` (4.2.0) reports requests rejected before dispatch
- **Also (Alchemy amendment):** The hub returns results per chain: document the mapping to a queue's partial-batch response for hosts that accept batches from a queue
- **Review round 2:** Results are per event (admitted, quarantined, refused); the acknowledgement returns a hub commit token for the admitted events, which the device swaps for its local one (R2B-12).

#### T13. Sync device: worker backoff, honest idle, tests

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data
- **Review round 2:** Done when also: a chain refused or quarantined at admission is shown in `syncProgress` with its reason and is never re-offered forever (R2A-31).

#### T14. Replicator: record what it did; one declaration per shape

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** One `Hub` client port in place of `Transport`, `Sender`, `Fetcher` and `RemoteSource`; batch-only submit; `SyncRpc.ts` derives its payloads from `SyncProtocol.ts`; push selectors as data

#### T27d. Positions and command contexts in the key-value store

- **Milestone** 0.2 · **size** M · **depends on** T27a, T31 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T27)

#### T44b. Workspace packages for the key-value store and sync

- **Milestone** 0.2 · **size** L · **depends on** T44a, T31, T12; DR-25 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T44, T42)
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it
- **Review round 2:** Deletes the legacy sync code its packages replace (DR-15); nothing is kept for RouteLab.

#### T51. Devices delete synced events only below the hub's backup-safe watermark; re-offer after a restore

- **Milestone** 0.2 · **size** M · **depends on** T13, T27d · **detail** [`architecture/operations.md`](../architecture/operations.md) §1
- **Review round 1:** B-13.
- **Review round 2:** Its restore test uses a store-level snapshot (in memory); the export-based drill is BK01's (R2A-24).

#### EV02. Registry fingerprints in the handshake; unknown tags kept on every store

- **Milestone** 0.2 · **size** M · **depends on** EV01, SP01, T24 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2
- **Review round 2:** Reads the recorded `rev`; skew rules use the fingerprint the hub recorded for the device, never the one it claims (R2B-08, R2B-13).

#### EV03. The evolution law across two replicas

- **Milestone** 0.2 · **size** S · **depends on** EV02, V03 · **detail** [`architecture/evolution.md`](../architecture/evolution.md) §2

#### TM02. Recorded time at the hub, the future-skew quarantine, the skewed-clock law

- **Milestone** 0.2 · **size** M · **depends on** TM01, T29, T12 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §5
- **Review round 2:** `ClockAhead` quarantines, never refuses (R2A-10, DR-23).

#### SC01. The hub persists a chain in one transaction

- **Milestone** 0.2 · **size** M · **depends on** T12 · **detail** [`architecture/storage-classes.md`](../architecture/storage-classes.md)
- **Also (Alchemy amendment):** One transaction per chain on a per-execution pool: state the pool size a hub function needs

#### SEC04. The hub's interim ports: receive gate, standing and write relations as application functions

- **Milestone** 0.2 · **size** M · **depends on** T12, I02 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §3; [`architecture/target-api.md`](../architecture/target-api.md) §6
- **Review round 2:** New (R2A-02). `Sync.hub({ receive: (actor, selection) => …, admit: Admission.make(registry, { relations: { name: (actor, anchor, asOf) => … }, standing: (actor, asOf) => … }) })`; today's `SyncCallerGate.canRead` moves behind `receive`. A06 (0.4) implements all three from the policy. The hub records, per device, its last acknowledged position, which admission evaluates `asOf`.
- **Done when:** law:access-9's 0.2 form passes against the application functions with a stale, a revoked-after-recording and a modified device.

#### SEC02. Admission on the hub: authoring classes, author, standing, budgets

- **Milestone** 0.2 · **size** M · **depends on** SEC01, I05, T12, SEC04; DR-26 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §3
- **Review round 1:** B-01 and owner decision 1. Standing comes from a function the application supplies until A06 derives it from the policy.
- **Review round 2:** Admission as amended (owner, round-2 item 4; R2B-01, R2B-07, R2B-14, R2B-16): per-event verdicts, the declared write relation and standing on every backlink judged as of the device's last acknowledged sync, quarantine (stored, excluded from folds, accepted or rejected by a hub command) instead of refusal for those, structural refusals with admission's own error tags, path agreements and canonical form checked; the sidecar row arrives with PD04.

#### V11. Convergence and rules under merge through the real sync path

- **Milestone** 0.2 · **size** M · **depends on** V07, T12, SEC02 · **detail** this plan

#### PF02. Benchmarks: sync throughput and device start-up on the key-value store

- **Milestone** 0.2 · **size** S · **depends on** PF01, T13, T31 · **detail** [`architecture/operations.md`](../architecture/operations.md) §4
- **Review round 2:** New: the 0.2 rows split from PF01 (R2C-19).

#### AE12. A handler reads the answers its requirements were checked against (`handle(input, chain, { answers })`)

- **Milestone** 0.2 · **size** S · **depends on** AE05; DR-73 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §4, §6 row 3
- **API ergonomics (owner, 2026-12-12):** AE12 (P11). After 0.1 by DR-73; additive (the answers are already computed to check the requirements).

#### AE13. Design note, then build: a backlink required of new events and absent on old ones, with `rev` and the skew rules

- **Milestone** 0.2 · **size** L · **depends on** AE02, EV01; DR-04, DR-20, DR-73 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §4.4
- **API ergonomics (owner, 2026-12-12):** AE13 (P12). The design note comes first (DR-73): how the store tells an old event from a malformed new one (the recorded payload revision `rev`, DR-04, bumped by such a backlink) and what a device on the older build sends meanwhile (DR-20). Then the build.

## Milestone 0.3: materialisation and serverless

Decisions: DR-30 to DR-33.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| T15 | Declared projector steps classify failures; the drain reports what happened | — | M |
| T36a | Close the intent algebra: stamped deletes, the creating-event rule, a reference applier, the permutation law | T03 | L |
| T36b | Tombstone columns on every declared projector's stored table, with a re-runnable migration | T36a; DR-30 | M |
| T37 | Pure intents apart from SQL; PostGraphile apart from the declaration | T36a | M |
| T38 | Split the emitter; one home for SQL text helpers | T37 | M |
| T39 | Projector runtime: one of each, options instead of environment names | T15, T28 | L |
| T40 | Leases, setup gates, tracing, transient errors, test helpers | T39, T02, MG01 | L |
| T45 | Workspace packages: projection | T36a–T40, T43; DR-31 | L |
| Q06 | Fold-state caches at a frontier | Q03 | L |
| Q07 | Materialisation policies and the SQL accelerator, shadow-read tested | Q06, T36a–T39 | L |
| Q08 | Declared projectors as queries kept warm | Q07, T37 | L |
| Q09 | Freshness per query: `lag / requirement` metric and health | Q07 | M |
| DOC04 | Cost per deploy target | PF01, L02 | S |
| DX01 | `graph-eventstore inspect`: sources, folded events, counterexample DAGs, footprints | Q03, V08, P03 | M |
| L03 | The `Wake` and `Budget` ports | T15, T39 | M |
| L05b | AWS: the Postgres store on a function, and the wake as queues per class | L03, L04, L05a | M |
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
| C12 | Conformance under workerd | T46, C06; DR-34 | M |
| C13 | Postgres through Hyperdrive | T05–T08, T39, T40 | M |
| C15 | Workers hygiene | — | S |
| C16 | Deploy example (the `wrangler` path) | C06, C08 | M |
| E02 | The projector step commit in one or two round trips | T15, T38 | M |
| E03 | A connection error from the driver is transient | — | S |
| BK01 | `Export` and `Import` for every store; the restore drill | T28, T29 | M |
| RX01 | Owner accepts reactions' scope | DR-33 | S |
| RX02 | Reactions over `subscribe` with a durable cursor; schedules | RX01, Q03, T39 | L |
| RX03 | Reactions in the command explorer | RX02, V05 | M |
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

- **Milestone** 0.3 · **size** M · **depends on** T36a; DR-30 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (T36)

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
- **Review round 2:** Deletes the legacy projector code (relational and in-memory projectors, leases) its packages replace (DR-15); there is no private `legacy-projectors` package.

#### Q06. Fold-state caches at a frontier

- **Milestone** 0.3 · **size** L · **depends on** Q03 · **detail** [`architecture/queries.md`](../architecture/queries.md) §11

#### Q07. Materialisation policies and the SQL accelerator, shadow-read tested

- **Milestone** 0.3 · **size** L · **depends on** Q06, T36a–T39 · **detail** [`architecture/queries.md`](../architecture/queries.md) §11

#### Q08. Declared projectors as queries kept warm

- **Milestone** 0.3 · **size** L · **depends on** Q07, T37 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §5
- **Review round 2:** No byte-compatibility with RouteLab's tables is owed (owner, round-2 item 1); the RouteLab side is RL08.

#### Q09. Freshness per query: `lag / requirement` metric and health

- **Milestone** 0.3 · **size** M · **depends on** Q07 · **detail** [`architecture/queries.md`](../architecture/queries.md) §7; operations.md §2

#### DOC04. Cost per deploy target

- **Milestone** 0.3 · **size** S · **depends on** PF01, L02 · **detail** [`architecture/operations.md`](../architecture/operations.md) §6

#### DX01. `graph-eventstore inspect`: sources, folded events, counterexample DAGs, footprints

- **Milestone** 0.3 · **size** M · **depends on** Q03, V08, P03 · **detail** [`architecture/release.md`](../architecture/release.md) §5

#### L03. The `Wake` and `Budget` ports

- **Milestone** 0.3 · **size** M · **depends on** T15, T39 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### L05b. AWS: the Postgres store on a function, and the wake as queues per class

- **Milestone** 0.3 · **size** M · **depends on** L03, L04, L05a · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md) (L05)
- **Review round 2:** Takes the AWS store Layer (`RDS.Connect`, `SQL.PostgresLayer`) from L05a, which the owner retargeted to Cloudflare for 0.1.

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
- **Also (Alchemy amendment):** The hub's route is mounted by `GraphCloudflare.serve` (one unit; no split)

#### C12. Conformance under workerd

- **Milestone** 0.3 · **size** M · **depends on** T46, C06; DR-34 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Run it as `GraphTest.conformance` under `Test.make({ dev: true })`, which already boots workerd
- **Review round 2:** Installing the Cloudflare test tooling is DR-34, not an unnamed owner agreement (R2C-14).

#### C13. Postgres through Hyperdrive

- **Milestone** 0.3 · **size** M · **depends on** T05–T08, T39, T40 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Use `Cloudflare.Hyperdrive.Connect` and `SQL.PostgresLayer` (per-execution pool); the consumer is `consumeQueueMessages`; this is the AWS drain's body unchanged
- **Review round 2:** The Worker's Postgres Layer exists from L05a (0.1); C13 adds the drain over Hyperdrive.

#### C15. Workers hygiene

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The bundle check also runs on the Alchemy package's runtime entries with `__ALCHEMY_RUNTIME__` defined, to prove no provider code is bundled

#### C16. Deploy example (the `wrangler` path)

- **Milestone** 0.3 · **size** M · **depends on** C06, C08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Keep the `wrangler` example as the "without Alchemy" path; the Alchemy half moved to L09 (which absorbed C18)

#### E02. The projector step commit in one or two round trips

- **Milestone** 0.3 · **size** M · **depends on** T15, T38 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Record round trips per step through Hyperdrive and through RDS Proxy as well as a direct connection: batching matters most on the remote paths

#### E03. A connection error from the driver is transient

- **Milestone** 0.3 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** Add the per-execution pool's failure (a URL that fails to resolve at connect) to the transient table, since `SQL.Postgres` resolves the URL on first statement

#### BK01. `Export` and `Import` for every store; the restore drill

- **Milestone** 0.3 · **size** M · **depends on** T28, T29 · **detail** [`architecture/operations.md`](../architecture/operations.md) §1
- **Review round 2:** Owns the export-based restore drill (export, wipe, import, devices reconnect) (R2A-24).

#### RX01. Owner accepts reactions' scope

- **Milestone** 0.3 · **size** S · **depends on** DR-33 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8

#### RX02. Reactions over `subscribe` with a durable cursor; schedules

- **Milestone** 0.3 · **size** L · **depends on** RX01, Q03, T39 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8
- **Review round 2:** Exactly-once relies on derived seeds for nonces and salts and on time buckets declared `identity: { key: ["bucket"] }` (spec §4.1, §5; R2A-05).

#### RX03. Reactions in the command explorer

- **Milestone** 0.3 · **size** M · **depends on** RX02, V05 · **detail** [`architecture/queries.md`](../architecture/queries.md) §8

#### L09. Cloudflare: one unit on a Durable Object, layout, serve (absorbs C18)

- **Milestone** 0.3 · **size** L · **depends on** C06, C08, L04; DR-32 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)
- **Also (Alchemy amendment):** Bindings map one to one onto Alchemy: `ObjectHost` (neutral), `declareHostClass` (Cloudflare SQL), Postgres-logical, memory; jurisdiction and location hint are placement constraints fixed at first deploy

#### L14. `GraphTest`: conformance and stacks under the test harness

- **Milestone** 0.3 · **size** M · **depends on** T46, L05a, L09, C12 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### C14. Export and backfill to R2 in the shared segment format

- **Milestone** 0.3 · **size** M · **depends on** C06, C09, BK01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** One segment format with SC09, written through the `SegmentArchive` port bound to R2

## Milestone 0.4: identity, access and personal data

Decisions: DR-41 to DR-49 (DR-48 decided: I14 is the first identity-provider todo).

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
| PD02 | `Personal.field`: commitments, the encrypted sidecar, the key store port, on memory and Postgres | PD01, ID02, T28; DR-49 | L |
| PD03 | Erasure: `Personal.erase`, `SubjectErased`, purges, and the laws | PD02, T50 | M |
| PD04 | Personal fields on SQLite, key-value and devices; archives and backups | PD03, T44b, BK01 | M |
| L12 | Identity Layers | I08, I09, I15 | M |
| SEC03 | The tenancy law over generated two-tenant histories, every query and surface | A09, U01 | M |
| A06 | Admission and the receive gate from the policy (replaces SEC04's functions) | A04, A07, SEC02 | M |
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
- **Review round 2:** Keeps the `occurred_at` history columns admission's as-of evaluation reads.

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
- **Review round 2:** The first identity-provider todo of 0.4 (DR-48): its only 0.4 predecessors are I04 and I07; pinned to the beta current then, no spike gate (R2A-28).

#### I15. Emailed code and magic-link sign-in

- **Milestone** 0.4 · **size** L · **depends on** I08, I09 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** `RateLimit` fails closed; the Cloudflare binding only offers 10 and 60 second periods, so it serves per-network limits and the SQL driver serves per-identifier limits

#### I16. Sessions as events, and revocation

- **Milestone** 0.4 · **size** M · **depends on** I07, I14 or I15; DR-42 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)
- **Also (Alchemy amendment):** Session revocation reaches other units by feed; no resource

#### PD02. `Personal.field`: commitments, the encrypted sidecar, the key store port, on memory and Postgres

- **Milestone** 0.4 · **size** L · **depends on** PD01, ID02, T28; DR-49 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §3–5
- **Review round 2:** As amended in round 2: salts from the command seed; writers encrypt under a data key wrapped to the hub, which re-encrypts under the subject's key; `Personal<A>` opaque to folds, filters and keys (a type error and a lint); `Requirement.unique` on the blind index; the key store refused in the event store's database in production profiles.

#### PD03. Erasure: `Personal.erase`, `SubjectErased`, purges, and the laws

- **Milestone** 0.4 · **size** M · **depends on** PD02, T50 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §6, §9
- **Review round 2:** As amended: the erasure ledger replicated to a third place and replayed on restore; purge instructions to every device the key was wrapped for; blind-index rows deleted; `upTo` reads decode against the key store now; laws for a late sync and a joint restore.

#### PD04. Personal fields on SQLite, key-value and devices; archives and backups

- **Milestone** 0.4 · **size** M · **depends on** PD03, T44b, BK01 · **detail** [`architecture/personal-data.md`](../architecture/personal-data.md) §5–7
- **Review round 2:** Adds the sidecar section, wrapped keys and purge instructions to the sync protocol (SP01 spec edit and version bump) and admission's sidecar row (R2A-32, R2B-04).

#### L12. Identity Layers

- **Milestone** 0.4 · **size** M · **depends on** I08, I09, I15 · **detail** [`architecture/alchemy-integration.md`](../architecture/alchemy-integration.md)

#### SEC03. The tenancy law over generated two-tenant histories, every query and surface

- **Milestone** 0.4 · **size** M · **depends on** A09, U01 · **detail** [`architecture/threat-model.md`](../architecture/threat-model.md) §4

#### A06. Admission and the receive gate from the policy (replaces SEC04's functions)

- **Milestone** 0.4 · **size** M · **depends on** A04, A07, SEC02 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)
- **Review round 1:** Retitled from "the sync gate"; no `authorizeChain`, no "as of" (A-02).
- **Also (Alchemy amendment):** The gate needs no resource; note that on object hosts it reads grants from the serving unit's replica
- **Review round 2:** Derives SEC04's write relations, standing (as of an acknowledged position, from A07's history columns) and receive gate from the policy.

#### A11. The access laws in `Verify`

- **Milestone** 0.4 · **size** L · **depends on** V01, A03, A05, A06, A09 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### A13. Field visibility (personal fields only) and aggregates

- **Milestone** 0.4 · **size** M · **depends on** A09, T24, PD02 · **detail** [`architecture/authorization.md`](../architecture/authorization.md)

#### I17. Laws for identity, and the example

- **Milestone** 0.4 · **size** L · **depends on** V01, I09, I11, A11 · **detail** [`architecture/authentication.md`](../architecture/authentication.md)

## Later, on evidence

Each family starts only on evidence named in its study (placement §12.2 experiments, storage classes §7, blobs §11.1). Decisions DR-28 and DR-60 to DR-63.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| V10 | Spike: can Alchemy's prover read a fold? | V06; DR-64 | S |
| R06 | `EventModule`, `use`, `mergeModules` | T04, R05, T11, T17 | M |
| R07 | Merging command registries (and query registries) | T35, R04, R06, Q05 | S |
| A16 | Design note: nested groups and a flattened closure (boxed) | A07 | S |
| A17 | Design note: a standing as a capability token (boxed) | A06 | S |
| A18 | Role definitions as events (boxed) | A04, A09 | M |
| P01 | Record the placement decision | DR-60 | S |
| P02 | `ConflictKey`: keys with role paths, from decoded payloads; law:placement-1 | T22, T25 | M |
| P04 | Signals | P02 | M |
| P05 | Postgres: key locks under the head fence; activation at the log position | P02, P03, T18, T05–T08 | L |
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
| P14 | Free appends on units other than the key's owner | P03, P08, SC11 | M |
| P15 | The Placer | P04, P10, P12 | L |
| P16a | `UnitHost` port with memory and Postgres-logical bindings | P12, C06 | L |
| L10 | Host-neutral units on `ObjectHost` (absorbs C17) | T31, L09, P16a | L |
| C07a | The unit router (under P11) | C06, P11, P16a | L |
| C07b | The unit outbox as a `FeedTransport` sink | C07a, P08 | L |
| AE14 | `Verify`: named budgets (`Verify.budget.small`, …) and each check callable on its own (`Verify.rules`, `underMerge`, `orderIndependent`, `stores`) | AE08, V08 | M |

### Todos

#### V10. Spike: can Alchemy's prover read a fold?

- **Milestone** later · **size** S · **depends on** V06; DR-64 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md)
- **Review round 2:** `@alchemy.run/domain` is a dev dependency by DR-16; `z3-solver` is DR-64 (R2C-14).

#### R06. `EventModule`, `use`, `mergeModules`

- **Milestone** later · **size** M · **depends on** T04, R05, T11, T17 · **detail** [`architecture/composable-registries.md`](../architecture/composable-registries.md)
- **Review round 1:** After RouteLab's registry cycle is resolved (vocabulary decision 3).
- **Also (Alchemy amendment):** `Registry.merge` yields the fingerprint the manifest and every resource diff on: define it here (order-independent over modules)
- **Review round 2:** `Registry.fingerprint` is defined by T11 in 0.1; this keeps it order-independent over modules (R2A-25).
- **From PR10:** build on the object-literal style (`literalModule(...).events({...})` in `bench/types/styles.ts`), with commutativity rules as a second step (`.addRules`), and ship `moduleOver` for parametrised modules (`bench/types/RESULTS.md`).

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

#### P05. Postgres: key locks under the head fence; activation at the log position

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
- **Review round 2:** Implements rule 1′ as amended (DR-28): three levels, re-hashable stubs, body-after-stub checks, `BeyondHorizon` for a query selecting a stubbed tag.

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

#### P14. Free appends on units other than the key's owner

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

#### C07a. The unit router (under P11)

- **Milestone** later · **size** L · **depends on** C06, P11, P16a · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (C07)
- **Review round 2:** C07 split (R2A-22): routing from the placement map; copies follow rule 1′.

#### C07b. The unit outbox as a `FeedTransport` sink

- **Milestone** later · **size** L · **depends on** C07a, P08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](2026-12-10-rebuild-todos.md) (C07)
- **Review round 2:** C07 split (R2A-22). The outbox drains into a `FeedTransport`; the Queue binding is `Cloudflare.Queues.QueueSink`, the retry a `Callbacks` job.

#### AE14. `Verify`: named budgets (`Verify.budget.small`, …) and each check callable on its own (`Verify.rules`, `underMerge`, `orderIndependent`, `stores`)

- **Milestone** later · **size** M · **depends on** AE08, V08 · **detail** [`architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §5.4
- **API ergonomics (owner, 2026-12-12):** AE14 (P13). Additive; `Verify.model` stays their sum. Also prints `Model.make`'s warnings at the top of the report (study §6 row 11).

## RouteLab migration

Starts once the library has reached its mature form and APIs (owner, round-2 item 1). Every step runs in RouteLab's repository; the plan is [`routelab-migration.md`](routelab-migration.md). Decisions DR-R1 to DR-R3.

### Index

| Id | Goal | Depends on | Size |
|---|---|---|---|
| RL01 | The consumer canary, in RouteLab's repository | — | M |
| RL02 | Read-only audit of RouteLab's production data against the library's rules (run by the owner) | — | S |
| RL10 | The migration tool: RouteLab's ids and layouts translated through a rewrite and an alias table | RL02; RW02 | L |
| RL03 | RouteLab step A: the 0.1 core (filters, chains, registry) | RL02; T11, T17, T22 | M |
| RL04 | RouteLab step B: positions, capabilities, plain events | RL03; T27c, T28, T29 | M |
| RL05 | RouteLab step C: commands and requirements | RL03; T35, Q04 | M |
| RL06 | RouteLab step D: the published packages | RL04, RL05; T44a, T47 | S |
| RL07 | RouteLab step E: the phone app on the 0.2 packages; existing phone data translated by the migration tool | RL06; T44b, SEC02, MG02, I06 | M |
| RL08 | RouteLab step F: projectors as queries; drain and wake from the Alchemy package | RL07; Q08, L06 | M |
| RL09 | RouteLab step G: identity, the policy, personal fields | RL07; A10, A12, I06, PD03 | M |

### Dependencies inside the milestone

```mermaid
flowchart LR
  RL02 --> RL10
  RL02 --> RL03
  RL03 --> RL04
  RL03 --> RL05
  RL04 --> RL06
  RL05 --> RL06
  RL06 --> RL07
  RL07 --> RL08
  RL07 --> RL09
```

### Todos

#### RL01. The consumer canary, in RouteLab's repository

- **Milestone** RouteLab migration · **size** M · **depends on** — · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §2
- **Review round 2:** Moved to the RouteLab migration milestone (owner, round-2 items 1 and 2): RouteLab's registry is never exported into this repository (DR-17); the canary runs in RouteLab's CI against a chosen library version.

#### RL02. Read-only audit of RouteLab's production data against the library's rules (run by the owner)

- **Milestone** RouteLab migration · **size** S · **depends on** — · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §3
- **Review round 2:** Gates no library milestone (owner, round-2 item 1). The queries live in RouteLab's repository; done when each finding has a decided remedy there (`routelab-migration.md` §3).

#### RL10. The migration tool: RouteLab's ids and layouts translated through a rewrite and an alias table

- **Milestone** RouteLab migration · **size** L · **depends on** RL02; RW02 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §5
- **Review round 2:** New (owner, round-2 item 1): the library keeps no compatibility, so translation is this tool's job.

#### RL03. RouteLab step A: the 0.1 core (filters, chains, registry)

- **Milestone** RouteLab migration · **size** M · **depends on** RL02; T11, T17, T22 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL04. RouteLab step B: positions, capabilities, plain events

- **Milestone** RouteLab migration · **size** M · **depends on** RL03; T27c, T28, T29 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL05. RouteLab step C: commands and requirements

- **Milestone** RouteLab migration · **size** M · **depends on** RL03; T35, Q04 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL06. RouteLab step D: the published packages

- **Milestone** RouteLab migration · **size** S · **depends on** RL04, RL05; T44a, T47 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL07. RouteLab step E: the phone app on the 0.2 packages; existing phone data translated by the migration tool

- **Milestone** RouteLab migration · **size** M · **depends on** RL06; T44b, SEC02, MG02, I06 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL08. RouteLab step F: projectors as queries; drain and wake from the Alchemy package

- **Milestone** RouteLab migration · **size** M · **depends on** RL07; Q08, L06 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

#### RL09. RouteLab step G: identity, the policy, personal fields

- **Milestone** RouteLab migration · **size** M · **depends on** RL07; A10, A12, I06, PD03 · **detail** [`plans/routelab-migration.md`](routelab-migration.md) §4
- **Review round 2:** A step of the RouteLab migration milestone, run in RouteLab's repository against the library as it then is; it gates no library milestone.

## Done, withdrawn, merged and split

| Id | Was | Now |
|---|---|---|
| M00 | One authoritative plan every thread starts from (this file) | done: Done in review round 1, revised in round 2. Kept current by every pull request that adds, splits or finishes a todo; `scripts/plan-graph.ts`, written by RD01, checks dangling ids, cycles, milestone order and table order in CI. |
| D00 | One register of open and decided owner decisions | done: Done in review round 1; each milestone starts with an owner session that clears its decisions. |
| T01 | Record the four contract rules | done: Decided 2026-12-10; rule 1′ added 2026-12-11. |
| T26 | Design note: positions | withdrawn: Absorbed by Q01 (`queries.md` §4). |
| T41 | Split the Postgres store file | withdrawn: Merged into T44a: files move straight into the package folders (C-05). |
| T42 | Split the SQLite and key-value store files | withdrawn: Merged into T44a (SQLite) and T44b (key-value). |
| T48b | Documentation rewrite | withdrawn: Absorbed by DOC01–DOC03. |
| L17 | RouteLab migration note | withdrawn: Merged into RL08 (RouteLab step F). |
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
| C07 | (split, review round 2, R2A-22) | C07a (router), C07b (outbox) |
| RL01–RL09 | (moved, review round 2, owner item 1) | the RouteLab migration milestone, with RL10 (the migration tool) |

## Renamed ids

Applied on 2026-12-11 (`../decisions/2026-12-domains-and-vocabulary.md`, "Ids for numbered things"): storage-class
todos S00–S11 are SC00–SC11; surface todos S01–S03 are U01–U03; blob todos B01–B16 are BL01–BL16 (bug ids B1–B37
unchanged); the deployment spikes, topologies and decisions are spike-N, topo-N and DS-N; the authorization
catalogue is AC01–AC34; numbered laws are `law:<area>-N`; rule kinds are named.

## What is deliberately not here

- **RouteLab's own pull requests.** The steps RL01–RL10 are listed as the RouteLab migration milestone; their
  execution is in RouteLab's repository (`routelab-migration.md`).
- **Compatibility with today's code.** Today's key-value, sync, leases and relational projector code is replaced
  or removed as the new modules land (DR-15); RouteLab's ids are translated by its migration tool (RL10).
- **Composition and joins across queries** (the evaluation's option C), long-running sagas with compensation, and
  a binary generic wire encoding: not planned.
