# Review round 2, lens C: can the plan be run as a sequence of implementation PRs?

**Reviewer:** lens C (executability). **Date:** 2026-12-11. **Read at:** `plan/integration`, commit 281ab75.
**Read:** `docs/plans/2026-12-11-rebuild-plan.md` (milestone 0.1 in full, 0.2 lightly), the detailed bodies in
`docs/plans/2026-12-10-rebuild-todos.md`, `docs/decisions/` (the register and records), `docs/architecture/`
(`queries.md`, `release.md`, `operations.md`, `alchemy-integration.md` §3.3 and §6, `target-api.md` §7),
`docs/plans/routelab-migration.md`, `docs/reviews/round-1/C-gaps.md` (release roadmap), and the source:
`packages/*`, the root `package.json`, `pnpm-workspace.yaml` and `.gitignore`.

**Question:** can an agent that has only its thread description start each 0.1 todo, finish it in one thread,
rebase it and prove it green? If not, what has to change first?

## Verdict

**Not yet.** Most of the design is far enough along to code from. What stops it is the repository and a few
missing decisions:

1. **Nothing exists to prove a PR green.** The repository has no CI, `pnpm lint` fails, and there is no documented
   way to get a Postgres. The plan itself is not on `main` either.
2. **Four decisions shape the PRs and are not taken.** They are: (a) what happens to today's sync, key-value and
   projector code in 0.1; (b) how a contract change reaches a store that is not in 0.1; (c) who writes the
   production audit that blocks the critical path; (d) which todo actually deploys to AWS.
3. **The todos are too big for one thread each.** 19 of the 84 are L (three to five days by the plan's own
   scale), and T28 and T44a are bigger than L. Agents can get through 0.1 in about **101 PRs of roughly a day
   each** in this repository. Another five todos happen outside it: the owner's npm reservation and four RouteLab
   checkpoints.

The 0.1 graph in the plan is acyclic, and its index matches its mermaid picture. A script checked every edge and
found no ordering violation. The problems are edges that are **missing**, not cycles.

Counts: **6 blockers, 15 majors, 7 minors** (28 findings).

## What was run

| Check | Result |
|---|---|
| `pnpm typecheck` in `packages/graph-eventstore` | passes (tsgo) |
| `pnpm test` in `packages/graph-eventstore`, no database | 56 files: 6 fail (ECONNREFUSED on 5432), 42 pass, 8 skipped. 661 tests: 86 failed, 526 passed, 49 skipped. This matches the plan ("six test files need a Postgres") |
| `pnpm test` and `pnpm typecheck` in `packages/json-logic-effect` | pass (186 tests, 11 skipped) |
| `pnpm lint` at the root | **fails**: `.oxlintrc.json` extends `../oxlint-config/base.json`, which does not exist |
| `pnpm build` in `packages/graph-eventstore` | builds (tsup, cjs + esm + dts). It left a git-ignored `dist/` behind; removing it was not permitted in this session |
| `git ls-files` for `.github/`, `.changeset/`, CI config | none |
| `git log main..plan/integration` | 49 commits ahead; `main` has none of the plan |
| Dependency graph of the 0.1 index (script) | 84 todos (23 S, 42 M, 19 L); index = mermaid; no cycle; the only dependency outside 0.1 is T01 (done) |
| Effect 4.2.1 in `node_modules` | `effect/ai` ships `McpServer`, `McpClient` and `McpTest`, so U02's premise holds |

## Findings

### Blockers

#### R2C-01 (blocker). There is no CI, so no thread can prove its work green

The repository has no `.github/workflows` and no other CI configuration (`git ls-files`). Even so, these 0.1
todos write "run in CI" or "fails CI" into their done-when:

- T16 (`scripts/import-cycles.ts`, run in CI)
- T49 ("adding an export without updating the report fails CI")
- RL01 ("a CI job type-checks it")
- REL01 ("a PR that changes an API report without a changeset fails CI")
- L04 (a weekly canary job)
- DOC01 ("built in CI")
- T43 ("the check passes in CI")

The first todo that writes a CI workflow is **T47** (its body: "a CI workflow (typecheck, tests without
Postgres, tests with a Postgres service, …)"). In dependency order that is roughly the 70th of 84. Until then,
"green" means whatever the agent ran on its own machine, and the Postgres half of the suite is skipped unless
that agent has a database.

**Fix:** a readiness PR before any todo (PR01 below). It adds a CI workflow on Node 22 and 24 (`pnpm install
--frozen-lockfile`, typecheck, lint, build, test). It adds a Postgres 16/17 service job that T02 switches on
through `GES_PG_URL`. It also adds the plan-graph check (R2C-24), changesets (R2C-09) and a pull-request template
that asks for the plan upkeep line. Branch protection on `main` (required checks, linear history) is a setting
the owner applies.

#### R2C-02 (blocker). The plan, the decisions and the spec are not on `main`

`plan/integration` is 49 commits ahead of `main`. Under the one-thread-one-branch rule, an implementation thread
branches from `main` and would not see `docs/plans/2026-12-11-rebuild-plan.md`, `docs/decisions/` or
`docs/spec/event-id.md`. Every brief says "read this plan's entry first".

**Fix:** merge `plan/integration` (after round 2) before the first implementation thread starts. Make that merge
the gate in front of PR01.

#### R2C-03 (blocker). RL02 is an owner-only gate on the critical path, and nobody is assigned to write it

The plan makes T06, T07, T18 and ID02 depend on RL02 ("run by the owner"). Its done-when is that "each finding
has a decided remedy" (`routelab-migration.md` §3). The queries it runs are meant to live in `scripts/audit/`,
which does not exist, and no todo writes them. T18 is on the critical path, so the whole store rewrite waits on
three things: an unassigned script, a production run by the owner, and a remedy for every finding.

The migration plan also says the audit runs "before T06, T07, T18, **T24** and T36", but T24's row does not list
RL02 (see R2C-11).

**Fix:** split RL02 into an agent half (write the read-only queries, PR04) and an owner half (run them and record
the remedies, PR05).

- Make only T18's behaviour change (missing parents refused, PR38) and T24 wait for PR05.
- Let the pure refactor half of T18 (PR37) start without it.
- Say in which repository the queries live. They read RouteLab's production schema, so RouteLab's repository is
  the natural home. This repository is public.

#### R2C-04 (blocker). The "every store in the same PR" rule contradicts the splits, and the key-value store has no rule in 0.1

The plan's rule reads: "A todo that changes the store contract changes every store in the milestone and the
contract tests in the same pull request." Three things conflict with it:

- **T22 and T23.** T22 replaces `ReadonlyArray<filter>` with a filter expression in every read, count,
  subscription and context signature (body: "replaces `ReadonlyArray<filter>` in reads, counts, subscriptions and
  contexts"). That changes Postgres and SQLite signatures, yet their compilers are T23's job.
- **T27a, T27b and T27c.** Positions are split per store. The T27a note says "old positional arguments are kept
  until T27c lands, then removed", but T27b (Postgres) and T27c (SQLite) are parallel siblings. If T27c lands
  first, removing the old arguments breaks Postgres. T28 and T44a depend on T27c but not on T27b.
- **The key-value store.** It is in `src/`, exported (`./kv`), tested (`KVGraphEventStore.test.ts`), and used by
  RouteLab's phone, but it is not "in the milestone". The 0.1 bodies of T18, T19, T20, T24 and T28 still edit KV
  ("the four stores"). Its positions are T27d, in 0.2. Once T27a/c removes the old arguments, KV no longer
  compiles, and no todo says whether that is allowed.

**Fix:** write a 0.1 rule into "For every todo":

- The key-value store keeps compiling and keeps its tests, with `it.fails` or `it.skip` plus the 0.2 todo id
  where it lags. It is never deleted in 0.1.
- A contract change may land in parts when the plan says so. The part that removes old signatures depends on
  every store's part: T27b and T27c both before the removal, with T28 and T44a depending on T27b.

#### R2C-05 (blocker). The plan never says what happens to today's sync, key-value and projector code in 0.1

Today the root entry (`src/index.ts`) exports the sync client and server, the push scheduler, the replicator,
leases, `RelationalProjector`, `InMemoryProjector` and projector setup. `tsup` builds `./kv`, `./projector`,
`./projector/testing` and `./display-alias` as entries. The plan contradicts itself about this code:

- **T43** (body) moves this code to `sync.ts`, `projection.ts`, `projection-postgres.ts` and `delivery.ts`
  entries. It depends on T37–T40, which are 0.3. The plan's note says "the projection entries wait for 0.3 (T45)"
  but never says where that code lives meanwhile.
- **T44** (body) has the done-when "core's package.json has no SQL or RPC dependency". That cannot hold if
  `projection-postgres` stays an entry of core.
- **`release.md` §1** publishes core, `-postgres`, `-sqlite`, `-api`, `-testing`, `-alchemy` and
  `json-logic-effect` in 0.1, with no sync and no projection. Round 1's roadmap (`C-gaps.md`) said "sync stays
  unpublished".
- **RL06** (checkpoint D) has RouteLab importing "from the published packages". But RouteLab runs the sync
  server, the phone's sync client and 15 imperative projectors on this code in production.

So nobody can write T43, T44a, T47 or RL06 without deciding this first.

**Fix:** a new register entry (DR-15, proposed). In 0.1, sync, KV and projection code moves in T44a to private
workspace packages (`graph-eventstore-kv`, `-sync`, `-projection-legacy`, with `private: true`). They are built
and tested but not published, and RouteLab consumes them through its git tag (DR-13) until 0.2 and 0.3. T43's
done-when then stands as written for the published core.

#### R2C-06 (blocker). "One AWS deploy via Alchemy" has no todo that deploys anything

The 0.1 Alchemy todos are L01, L02, L04, L05a, L07 and L13. None of them has a done-when that deploys to AWS
within 0.1's scope:

- **L05a** inherits L05's done-when, which belongs to the wake (L05b, 0.3): "in `alchemy dev`, a function
  appends through the Layer and **a message appears on the emulated queue**".
- **L13**'s done-when is "the example's **CLI**, an MCP client and **a device** all reach the same deployed
  function". The CLI is U03 and the device is sync, both 0.2.
- **L06** is the only body with "in an AWS account", and it is 0.3.

The example stack in `alchemy-integration.md` §3.3 uses `GraphAws.wake`, `archive`, `blobs`, `identity`,
`Graph.Materialisation`, `StorageClassLayout`, `RelationIndex` and `AccessPolicies`, none of which is 0.1. No todo
names the 0.1 stack, an AWS account, credentials for CI, or teardown.

**Fix:** add DEP01, "the 0.1 example stack (`Graph.gate`, `Graph.StoreSchema`, RDS Postgres, one function serving
`serve(api)`) deployed once with `alchemy deploy`, smoke-tested through the HTTP client and MCP, and destroyed",
recorded in the PR. Rewrite the 0.1 done-when of L05a and L13 to match. Add a register entry for the AWS account
and secrets (DR-18, proposed).

### Majors

#### R2C-07 (major). `pnpm lint` fails on a missing shared config

Both packages' `.oxlintrc.json` extend `../oxlint-config/base.json`, a leftover from the monorepo the library was
copied out of. Root `pnpm lint` exits 1 before it lints anything. This is a one-line fix (inline the rules or add
`packages/oxlint-config`), but every thread's "green" includes lint. It belongs in PR01.

#### R2C-08 (major). The toolchain is not pinned, and a thread has no documented way to get a Postgres

- No `.envrc`, `flake.nix`, `.nvmrc` or `engines` field. Threads get whatever Node is on `PATH` (24.15 here;
  `release.md` promises Node 22 and 24).
- The root `packageManager` is `pnpm@12.16.0`, while the shell here has pnpm 11.4.0. It works locally, but CI
  with corepack will fetch 12.16.0. Check that this version exists and pick one.
- Twenty-plus 0.1 PRs touch Postgres (T05–T09, E01, MG01, T18, T19, T23, T24, T27b, T28, L05a, L07) and must run
  the Postgres suite. T02 only makes it skippable. The "Checks" line says "set `GES_PG_URL`" but not how to get a
  database: no compose file, no nix recipe, nothing about Postgres 16 and 17 (`release.md` §3).

**Fix:** in PR01, add a `compose.yaml` (or a dev shell) with Postgres 16 and 17. In "For every todo", add one
line: "PRs that touch a SQL store run the suite with `GES_PG_URL` and paste the summary line".

#### R2C-09 (major). Changesets arrive after the work they should record

REL01 (S, needs only DR-11) states the rule: "a pull request that changes an API report without a changeset
fails CI". The changesets tooling, however, comes with REL03, after T47, near the end of 0.1. About 90 PRs would
then land with no changeset. The 0.1 changelog and RouteLab's checkpoint lists (each "with the list of what
breaks and the exact replacement") would have to be rebuilt by hand from git history.

**Fix:** initialise changesets in PR01. Land REL01 right after T49 (PR06, PR07), and make the changeset-per-API-change
check live from then on. REL03 then only adds the publish workflow.

#### R2C-10 (major). `Model.make` has no todo, yet six 0.1 todos consume it

Four todos take a model as input: `Verify.model(model)` (V08), `Deployment.manifest(model)` (L02),
`Graph.gate(model)` (L07) and DOC03's template. The static check "a command that can break a rule but pins no
requirement … is reported at `Model.make`" (`target-api.md` §7, V06) needs it too, and so does `Model.make`'s
warning about unbounded exposed queries (`queries.md` §6). No todo, in any milestone, defines
`Model.make({ registry, commands, queries, rules })`.

**Fix:** add MD01 (PR55). It depends on Q05 and T35, and V06 adds the `rules` field. Make V06, V08, L02 and L07
depend on it.

#### R2C-11 (major). Missing and wrong dependencies

None of these creates a cycle. Each one would let a thread start before what it needs exists.

| Edge to add or fix | Why (evidence) |
|---|---|
| T04 → RL01 | T04's round-1 note (B-16) wants "realistic payloads from RL01's fixture", and `routelab-migration.md` §2 says the fixture "is also the realistic registry the type-cost benchmark (T04, R05) measures". The plan lists T04 as startable now |
| T09 → T03 | T09's done-when is "the `it.fails` markers for `B8` … pass on SQLite". T03 creates those markers |
| T24 → RL02 | `routelab-migration.md` §3: "before T06, T07, T18, T24 and T36" |
| T28, T44a → T27b | T27a's note removes old arguments when T27c lands; Postgres must be done by then (R2C-04) |
| Q02 → T27a, or a stated stub | `Answer.frontier` and `run(…, { upTo: frontier })` (`queries.md` §2–3) need positions. Q02 currently depends only on Q01 and T22 |
| Q04 → T35 | Q04's API is `Requirement.make` (`queries.md` §5), a name T35 introduces |
| V04 → Q02 | The note says "query folds in 0.1", and query folds are Q02's. The body still depends on T36 (0.3) and reads `projector/ModelTable.ts`, which does not exist |
| V06 → Q02 | The V06 body lists "V05, P03, Q02" ("rules over a fold (a query, Q02)"). The plan dropped Q02 |
| L02 → Q05, MD01 | In 0.1 the manifest carries query fingerprints (plan note), and its input is a model. The body's T39 dependency (0.3) should be struck out explicitly |
| L07 → V09, R02 | V09's note: "the rule lock's hash is a `Graph.gate` input". R02's note: "the domain lint runs in `Graph.gate`" |
| V08 → T46, or relocate | The V08 body puts `Story.ts` "in the testing package", which T46 creates. Or say where `Verify.ts` and `laws/` live before T46 (V01 writes `laws/History.ts` with no package named) |
| T47 → U01, L04 (and REL03 → REL02) | `release.md` publishes `-api` and `-alchemy` in 0.1, but T47 depends only on T25, T44a and T46, and REL03 on T47 and REL01. Publishing also needs the names reserved |
| "First threads, all startable now" | It lists **R01**, which depends on T11, and **ID01**, which depends on T02 |

#### R2C-12 (major). Bodies' done-when lines are out of 0.1's scope, and threads read done-when from the bodies

The plan wins on ids, dependencies and size, and its notes override some lines. But a thread reads "Files" and
"Done when" from the body, and these were never rewritten for 0.1:

- **T03**: the capability set includes `frontier`. The note fixes this.
- **T17, T20, T29, T43**: "keep an alias for one release". Overridden by the notes and `release.md` §1.
- **V03**: convergence "through `insertReplicatedEvent` and through the sync path". The sync path is V11, in 0.2.
- **V04**: depends on T36 and reads `projector/ModelTable.ts` (0.3).
- **U01**: done when "the example's **web page** calls `LoanBook`". There is no web page in `examples/`.
- **L02**: wake classes, schedules and materialised projectors (0.3); depends on T39.
- **L04**: entries `./Cloudflare` and `./Objects` (0.3).
- **L05a, L13**: see R2C-06.
- **T43, T47, T48a**: depend on T37–T40 or T45 (0.3).
- **PF01**: sync throughput and device start-up (0.2).

**Fix:** where a body's done-when reaches past 0.1, the plan entry gets its own "Done when (0.1)" line. Then a
thread never has to work out which half of a body applies.

#### R2C-13 (major). 19 L todos are too big for one thread, and T28 and T44a are bigger than L

The plan's scale is "L = three to five days" and "one todo is one thread and one pull request". The worst two:

- **T28** asks for all of these in one PR: the capability split, the scope note's 16-member reshape (`query`,
  `count`, `head`, `recordSyncOutcome`, `syncProgress`, deleting `getPendingLocalEvents`), the sync ports, the
  file renames `GraphEventStoreClient*.ts` → `EventStore*.ts`, and edits to about 15 caller files including the
  sync and projector code.
- **T44a** splits the 3,677-line Postgres file and the 2,348-line SQLite file, *and* creates two packages and
  the workspace layout.

The table below splits every L at a seam where each part is green on its own. T18, for example, becomes a pure
refactor with a property test, then the behaviour change. T03 becomes the harness, then the new pinned cases.

#### R2C-14 (major). Owner decisions with no DR id

These are buried in bodies or simply missing:

- **Adding `alchemy` as a dev dependency.** L04: "the owner's agreement to add `alchemy` as a dev dependency".
  DOC02 also needs Alchemy's domain package, and `release.md` §5 says V10 (later) "already writes half of it".
  Proposed DR-16.
- **Publishing a sanitised export of RouteLab's registry and commands in a public repository** (RL01, as
  `fixtures/consumer/`). Tag names and payload schemas are a client's domain model. DR-13 covers how RouteLab
  consumes the library, not this. Proposed DR-17.
- **An AWS account, credentials, and CI secrets for DEP01** (R2C-06). Proposed DR-18.
- **GitHub settings:** branch protection, an npm token or trusted publishing for provenance (REL03). Owner
  actions, not decisions, but they gate REL03.
- **The fate of sync, KV and projector code in 0.1** (R2C-05). Proposed DR-15.

#### R2C-15 (major). T33 introduces "the `Actor` service" without saying what it is in 0.1

T33's done-when is "a test command uses the `Actor` service and fails to compile when it is not provided". The
`Actor` *value* (authentication context, digests, identity) is I02, in 0.2. The `Authentication` port is I03, in
0.2. Nothing says what `Actor` carries in 0.1: an opaque user-supplied type, `{ id: string }`, or a placeholder
that I02 replaces. Every command test, U01's middleware, and L13's "request context from each host" depend on
this choice.

**Fix:** state the 0.1 shape in T33's entry, for example "`Actor` is a `Context.Service` whose value type the
application declares; I02 later gives the library's own value". Say which decision covers it (DR-D is about
authorisation, not this shape).

#### R2C-16 (major). The query and command todos come before the positions and store shape they return

- **T32** (startable now) returns `{ ids, namedIds, insertedIds, position }` and "a commit token". Positions arrive
  with T27a, about ten PRs later on the critical path. The body says "rebase over T27 for `position`", but T32
  cannot wait. Say what it returns until T27a: `lastSequenceNumber`, with the token as a sequence-number value.
- **Q02** and **Q03**: as R2C-11 notes, Q02 needs positions for `Answer.frontier`.
- **Q02, Q04, Q05 and V05** are written on `queryStream`, which T28 renames to `query(filters, { … })`. That churn
  is acceptable, but T28's PR then has to update them. Say so in T28's entry so its size estimate counts it.
- **Q02** should also say that `Fold.rows` (the intent algebra, T36a, 0.3) is out of scope.

#### R2C-17 (major). U01 and U02 cannot start without asking

- **U01**'s body is `Api(name, { commands, expose })`. The note adds queries (C-19) and a single `fetch` (Alchemy
  amendment), but the entry gives no signature for queries, no client signatures (`clientHttp`,
  `clientInProcess`), no wire form for a refusal beyond "from ER01", and no package scaffolding. `-api` is a new
  package created before T44a sets the conventions. Its done-when needs a web page that does not exist.
- **U02**'s "an MCP client lists and calls `LoanBook`" and "`/openapi.json` validates" do not say with what.
  `effect/ai`'s `McpClient` and `McpTest` exist in 4.2.1, and an OpenAPI validator would be a new dependency.

**Fix:** a short U01 entry with the target signatures (from `target-api.md` §8), the done-when replaced by a test
through `clientHttp` against `HttpApp`, and U02's tools named.

#### R2C-18 (major). Q03 (L, live queries) is in 0.1, but its consumers are in 0.2

`queries.md` §4: "On one store (milestone 0.1) the token's frontier is one position, and `after` needs no
waiting." The users of `Queries.watch` are U03 (`watch` over sockets, 0.2) and UI01 (atoms, 0.2). In 0.1, Q03
costs an L for a read-your-writes that is trivial on one store, plus a live engine with no surface.

**Fix:** in 0.1, keep `run(q, p, { after: token })` (S, PR62) and move `watch` to 0.2 with U03.

#### R2C-19 (major). PF01 measures 0.2 features, and it is on the critical path

PF01 has to land before T18 ("so the rewrite is measured"). Its table (`operations.md` §4) includes "sync
throughput per device" and "device start-up with N events in the key-value store", which means sync and KV
fixtures. **Fix:** cut 0.1's PF01 to append, query, start-up and bundle size on memory, SQLite and Postgres
(PR20), and move the sync and KV rows to a 0.2 todo.

#### R2C-20 (major). Other later work inside 0.1

- **T28** designs the sync ports (`SyncQueue`, `SyncInbox`, `SyncStatus`, `recordSyncOutcome`, `syncProgress`) in
  0.1. The protocol spec (SP01) and the hub fixes (T12–T14) are 0.2, so the same members may be reshaped twice.
  Either move only the members (no redesign) in 0.1, or defer this part to 0.2 behind DR-15.
- **L04** creates `./Cloudflare` and `./Objects` entries (0.3).
- **Q05** is "mergeable with modules", but modules (R06) and merging (R07) are "later". In 0.1 it should be a
  typed registry only.
- **R05** benchmarks the type cost of composition (modules), which is later. That is cheap to keep, but it is
  not 0.1's case.
- **V03**'s sync-path convergence (R2C-12).
- **"Deploying" guide**: DOC01, T48a and DOC03 each carry the same Alchemy amendment ("The guide gains
  'Deploying'…"). Three owners for one page (also R2C-26).

#### R2C-21 (major). Eight of the 84 0.1 todos are not agent PRs in this repository

- **RL03, RL04, RL05 and RL06** are checkpoints whose "execution pull requests live in RouteLab's repository"
  (`routelab-migration.md`, first line).
- **RL02** needs the owner, on production data.
- **REL02** needs the owner's npm account (DR-12).
- **Q01 and PD01** are owner acceptances, though an agent can write their PRs.

They belong in the milestone, but they are gates, not threads. The plan should mark them, so that "84 todos" is
not read as 84 agent threads, and so the RouteLab checkpoints are scheduled in RouteLab's thread list.

### Minors

#### R2C-22 (minor). "One todo is one thread and one pull request" contradicts its own notes

R05 says "same pull request as T04 if convenient". R04 says "fold into T32–T35 if in flight". The splits proposed
here put two halves of one todo in two PRs. **Fix:** the rule becomes "one PR per row of the PR table". The plan
keeps todo ids, and a PR names the todo (and half) it closes.

#### R2C-23 (minor). Stale facts in the shared brief

The bodies' "For every todo" block says "Until **T01** lands, six test files fail" (it is T02) and "55 files, 658
tests" (now 56 files, 661 tests). The plan's own block is correct. Since threads read both, strike out the
bodies' block or point it at the plan's.

#### R2C-24 (minor). `scripts/plan-graph.ts` is promised but not written

M00's row says the plan-graph check (dangling ids, cycles) comes with "the first PR that needs it". Every PR that
edits the plan needs it, so it belongs in PR01. The script used for this review (parse the index, expand
`T05–T08`, compare with the mermaid, check order, compute the critical path) is about 50 lines.

#### R2C-25 (minor). T22 is sized S

T22 changes the filter type in every read, count, subscription and context signature across all four stores and
their callers (the projector feed and the sync selectors). It also adds role paths and a reference matcher. That
is M at least (PR35: 1½ days).

#### R2C-26 (minor). Duplicate ownership

- The migration-cache bound appears in T29's scope note ("bound the backlink-migration cache with `Cache.make`")
  and in E01's note ("owns the migration-cache bound moved from T29"). Remove it from T29's note.
- The "Deploying" guide has three owners (R2C-20).

#### R2C-27 (minor). Package names and packaging

- `create-graph-eventstore` (DOC03's template) is not in REL02's list of names to reserve.
- `json-logic-effect` becomes publishable inside T25, a predicate-semantics todo (L). Packaging it fits T47
  better, leaving T25 with only the semantics.

#### R2C-28 (minor). Briefs point into a private repository

L05's "Pattern source: `RL:infra/stack/src/serverless/…`" and similar references assume the thread can read
RouteLab's repository. A thread in this repository with only its brief cannot do that, and it should not copy
from a client's infrastructure into public code without the owner. **Fix:** quote the needed facts in the entry,
or say "no RouteLab source needed".

## Proposed PR sequence for 0.1

Each row is one thread and one PR, sized to finish, rebase and get green in about a day. ½ d is the smallest.
Nothing is over 2 d, and the 2 d rows are pure refactors with a property test. **Wave** is the earliest round in
which a PR can start if every PR in earlier waves has merged: PRs in the same wave can run in parallel. Waves are
computed from the "Depends on" column, which includes the fixes of R2C-11.

The table has **101 PRs in this repository**, covering 79 of the 84 0.1 todos plus PR01 (readiness), MD01
(`Model.make`) and DEP01 (the deploy). The other five todos are gates outside this repository, listed after the
table.

- **Critical path:** 28 PRs, about 32½ agent-days end to end, not counting review, rebase waits and the owner's
  audit (PR05): PR01 → PR02 → PR21 → PR22 → PR37 → PR38 → PR46 → PR47 → PR48 → PR49 → PR50 → PR58 → PR59 → PR60 →
  PR61 → PR73 → PR74 → PR75 → PR80 → PR81 → PR83 → PR86 → PR87 → PR88 → PR94 → PR96 → PR100 → PR101.
- **Total work:** about 104 agent-days.
- **Parallelism:** wave 3 has 14 PRs ready at once and waves 2–8 have 6–8 each. The store track, from PR37
  through PR75, is strictly sequential, as the plan's track A says.

| PR | What | Todos | Depends on | Wave | Blocking decisions | Size |
|---|---|---|---|---|---|---|
| PR01 | Repo readiness: CI, lint fix, toolchain pins, changesets init, plan-graph check, Postgres compose | — (readiness; M00 upkeep) | — | 1 | plan/integration merged to main; owner: branch protection | M (1 d) |
| PR02 | Self-contained tests and the Postgres CI job | T02 | PR01 | 2 | — | S (½ d) |
| PR03 | Owner session: record decisions; accept queries and personal-data designs; deployment-boundary note | Q01, PD01, L01 | — | 1 | DR-01, 02, 04–11, 13, 14; new DR-15–DR-18 (R2C-06, -07, -14) | S (½ d) |
| PR04 | Read-only production audit queries | RL02 (agent half) | PR01 | 2 | — | S (½ d) |
| PR05 | Audit results and remedies recorded (owner runs the queries) | RL02 (owner half) | PR04 | 3 | owner gate | S (½ d) |
| PR06 | API report per package and its CI check | T49 | PR01 | 2 | — | S (½ d) |
| PR07 | Release policy written down; changeset check wired to the API report | REL01 | PR01, PR06 | 3 | DR-11 | S (½ d) |
| PR08 | Sync ports leave the store files; import-cycle check in CI | T16 | PR01 | 2 | — | S (½ d) |
| PR09 | Postgres: run every query once | T05 | PR02 | 3 | — | S (½ d) |
| PR10 | Postgres: smaller defects (causes, schema option, transaction getById, dead code) | T08 (first half) | PR02 | 3 | — | M (1 d) |
| PR11 | Postgres: event cache as SqlResolver; batched migration side table; bounded cache | T08 (second half), E01 | PR10 | 4 | — | M (1 d) |
| PR12 | Chains: fixes for B23 and B29, typed decode failures, deletions | T10 (first half) | PR01 | 2 | — | M (1 d) |
| PR13 | Chains: one add, one concat, un-exports, README | T10 (second half) | PR12 | 3 | — | S (½ d) |
| PR14 | Registry: refusals, real seal, dead code deleted | T11 (first half) | PR01 | 2 | — | M (1 d) |
| PR15 | Registry: group → domain, optional label, un-exports | T11 (second half) | PR14 | 3 | — | S (½ d) |
| PR16 | A command returns what it created; emits checked | T32 | PR01 | 2 | — | M (1 d) |
| PR17 | Event id v1 test vectors | ID01 | PR02, PR03 | 3 | DR-04, DR-05 | S (½ d) |
| PR18 | Consumer canary fixture and CI job | RL01 | PR02, PR03 | 3 | DR-13; new DR-17 (publishing the sanitised registry) | M (1 d) |
| PR19 | Layout version per store and one migration runner | MG01 | PR02 | 3 | — | M (1 d) |
| PR20 | Benchmarks: append, query, start-up, bundle (sync rows deferred to 0.2) | PF01 (trimmed) | PR02 | 3 | — | M (1 d) |
| PR21 | Conformance harness, capabilities, library fixture; nine contract files moved, today's behaviour pinned | T03 (first half) | PR02 | 3 | — | M+ (1½ d) |
| PR22 | Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence) | T03 (second half) | PR21 | 4 | — | M (1 d) |
| PR23 | Type-cost benchmark with composition | T04, R05 | PR18 | 4 | — | M+ (1½ d) |
| PR24 | Registry stops importing a service; StoreSchemas, CommutativityPath, AppendChecks | T17 | PR15 | 4 | — | M (1 d) |
| PR25 | Domain map and domain lint with baseline | R01, R02 | PR15 | 4 | — | M (1 d) |
| PR26 | Guide: one file per domain | R03 | PR25 | 5 | — | S (½ d) |
| PR27 | Request context replaces userData; .uses; the Actor service | T33 | PR16, PR03 | 3 | new: Actor shape in 0.1 (R2C-20) | M (1 d) |
| PR28 | Command execution: all violations, reads in context, retryOnConflict | T34 | PR27 | 4 | — | M (1 d) |
| PR29 | Error catalogue, generated, with wire mappings | ER01 | PR06, PR03 | 3 | DR-14 | S (½ d) |
| PR30 | Docs site skeleton | DOC01 | PR06 | 3 | — | M (1 d) |
| PR31 | Canonical form v1 in EventHash; golden vectors | ID02 | PR17, PR05 | 4 | DR-04, DR-08 | M (1 d) |
| PR32 | Postgres: per-table object names, payload indexes option, migration | T06 | PR19, PR05 | 4 | — | M (1 d) |
| PR33 | Postgres: sync side table opt-in | T07 | PR19, PR05, PR32 | 5 | — | M (1 d) |
| PR34 | SQLite: delivery, counter sequence, cache, bound parameters, insert chunking | T09 | PR19, PR22 | 5 | — | M+ (1½ d) |
| PR35 | Filter combinators, role paths, reference matcher; signatures in all stores | T22 | PR22, PR03 | 5 | DR-01, DR-06 | M+ (1½ d) |
| PR36 | Identity modes per tag and the seal() lint | ID03 | PR31, PR14 | 5 | DR-05 | S (½ d) |
| PR37 | One append plan shared by all four stores, no behaviour change (property test) | T18 (first half) | PR22, PR12, PR24, PR20 | 5 | — | L (2 d) |
| PR38 | Missing parents refused on every store; Postgres append batched | T18 (second half) | PR37, PR05 | 6 | — | M (1 d) |
| PR39 | Immutable, typed command registry; .require across registries | T35 (first half), R04 | PR28, PR23 | 5 | — | M+ (1½ d) |
| PR40 | "Requirement" everywhere (Requirement.ts, RequirementFailed) | T35 (second half) | PR39 | 6 | — | S (½ d) |
| PR41 | Postgres filter compiler (one WHERE builder, windows in conflicts) | T23 (Postgres half) | PR35, PR09 | 6 | — | M+ (1½ d) |
| PR42 | SQLite filter compiler and backlink_paths (numbered migration) | T23 (SQLite half) | PR35, PR34, PR19 | 6 | — | M+ (1½ d) |
| PR43 | Query, Fold and the one-shot reference engine | Q02 | PR35, PR03 | 6 | DR-07 | M+ (1½ d) |
| PR44 | History generator: the plan | V01 (first half) | PR22, PR14 | 5 | — | M (1 d) |
| PR45 | History generator: realise, commutativity, discard rate, shrinking | V01 (second half) | PR44 | 6 | — | M (1 d) |
| PR46 | Shared replicateFromRemote and checkReplicated (Postgres gains it) | T19 (first half) | PR08, PR38 | 7 | — | M+ (1½ d) |
| PR47 | Shared pending-chain builder and isPending | T19 (second half) | PR46 | 8 | — | M (1 d) |
| PR48 | Reader and writer derived from one instance | T20 | PR47 | 9 | — | M (1 d) |
| PR49 | Memory store strict and simple inside | T21 | PR48 | 10 | — | M (1 d) |
| PR50 | SQLite decodes; one undecodable-row report on every store | T24 | PR49, PR34, PR05 | 11 | — | M (1 d) |
| PR51 | json-logic-effect: operator set = compiler set, typed errors, publishable package | T25 (first half) | PR41, PR42 | 7 | — | M (1 d) |
| PR52 | One predicate semantics in three engines, with the table test | T25 (second half) | PR51, PR03 | 8 | DR-02 | M (1 d) |
| PR53 | Requirements are queries | Q04 | PR43, PR40 | 7 | — | M (1 d) |
| PR54 | Typed query registry | Q05 | PR43, PR39 | 7 | — | M (1 d) |
| PR55 | Model.make: registry, commands, queries, rules slot (new todo MD01) | MD01 (new) | PR54, PR39 | 8 | — | M (1 d) |
| PR56 | Linear extensions: all, sample, singleSwap, downSets | V02 | PR45 | 7 | — | M (1 d) |
| PR57 | Footprint from the command registry | P03 | PR39, PR45 | 7 | — | M (1 d) |
| PR58 | Positions: the type, the contract and the memory store | T27a (first half) | PR03, PR49, PR41, PR42, PR50 | 12 | DR-07 | M+ (1½ d) |
| PR59 | Positions: callers (commands, contexts, InMemoryProjector, sync cursors, projector reads) | T27a (second half) | PR58 | 13 | — | M (1 d) |
| PR60 | Positions in the Postgres store | T27b | PR59 | 14 | — | M (1 d) |
| PR61 | Positions in the SQLite store; old positional arguments removed | T27c | PR59, PR60 | 15 | — | M (1 d) |
| PR62 | Read-your-writes by token on one store (watch moves to 0.2) | Q03 (trimmed) | PR43, PR59, PR16 | 14 | — | S (½ d) |
| PR63 | Store laws: idempotence, order, missing parent | V03 (part 1) | PR56, PR38 | 8 | — | M (1 d) |
| PR64 | Store laws: filter algebra and SQL agreement | V03 (part 2) | PR63, PR41, PR42 | 9 | — | M (1 d) |
| PR65 | Store laws: positions and evolution | V03 (part 3) | PR64, PR61 | 16 | — | M (1 d) |
| PR66 | Order-independence for query folds | V04 | PR56, PR43 | 8 | — | M (1 d) |
| PR67 | Command explorer: plans, staleness, outcomes | V05 (first half) | PR49, PR16, PR28, PR39 | 11 | — | M+ (1½ d) |
| PR68 | Command explorer: outcomes table and seeded walks | V05 (second half) | PR67 | 12 | — | M (1 d) |
| PR69 | Rules: always, stable, sometimes, checked over explored histories | V06 (first half) | PR68, PR57, PR43, PR55 | 13 | — | M+ (1½ d) |
| PR70 | Rules: footprint skipping and the unpinned-filter lint | V06 (second half) | PR69 | 14 | — | M (1 d) |
| PR71 | Api declaration and RPC group (commands and queries) | U01 (first half) | PR39, PR54, PR29, PR03 | 8 | DR-10 | M+ (1½ d) |
| PR72 | Typed clients (HTTP, in-process) and request-context middleware | U01 (second half) | PR71, PR27 | 9 | — | M (1 d) |
| PR73 | Store core plus capabilities as Layers; 'not supported' dies removed; files renamed | T28 (part 1) | PR48, PR61 | 16 | — | L (2 d) |
| PR74 | The 16-member read shape: query, count, head | T28 (part 2) | PR73 | 17 | — | M+ (1½ d) |
| PR75 | Sync members as ports (SyncQueue, SyncInbox, SyncStatus) and their callers | T28 (part 3) | PR74 | 18 | — | M (1 d) |
| PR76 | One plain StoredEvent: parents, stored.position and persistedAt | T29 (first half) | PR75 | 19 | — | M+ (1½ d) |
| PR77 | Ghosts opt-in: withAncestors; projector handler contexts | T29 (second half) | PR76 | 20 | — | M (1 d) |
| PR78 | A store typed by its registry once | T30 | PR77, PR23, PR03 | 21 | DR-03 | L (2 d) |
| PR79 | Root entry exports the core only; sync and projection code per the new DR | T43 | PR08, PR24, PR75, PR03 | 19 | new DR-15 (fate of sync, KV, projector code in 0.1) | M (1 d) |
| PR80 | Split the Postgres and SQLite store files in place | T44a (first half; T41, T42) | PR75, PR41, PR42 | 19 | — | M (1 d) |
| PR81 | Workspace packages -postgres and -sqlite; layout picture updated | T44a (second half) | PR80, PR79 | 20 | — | M+ (1½ d) |
| PR82 | Leftover sweep: no application names in source | T48a | PR81 | 21 | — | S (½ d) |
| PR83 | The testing package | T46 | PR22, PR81 | 21 | — | M (1 d) |
| PR84 | Replicas: k memory stores, partition, convergence | V07 (first half) | PR70, PR47 | 15 | — | M+ (1½ d) |
| PR85 | Rules under merge: classification and the counterexample | V07 (second half) | PR84 | 16 | — | M (1 d) |
| PR86 | Verify.model: composition, report, snapshot test | V08 (first half) | PR85, PR83, PR55, PR65, PR66 | 22 | — | M+ (1½ d) |
| PR87 | Shrinking, Story, Mermaid counterexample | V08 (second half) | PR86 | 23 | — | M (1 d) |
| PR88 | Rule lock and require | V09 | PR87 | 24 | — | S (½ d) |
| PR89 | HTTP with OpenAPI | U02 (first half) | PR72, PR29 | 10 | — | M (1 d) |
| PR90 | MCP tools (tested with effect's McpClient) | U02 (second half) | PR72 | 10 | — | M (1 d) |
| PR91 | Deployment.manifest(model) for 0.1 fields | L02 | PR03, PR55, PR32, PR19 | 9 | DR-09 | M (1 d) |
| PR92 | Alchemy package skeleton, import lint, weekly canary | L04 | PR03, PR81 | 21 | new DR-16 (alchemy as a dev dependency) | S (½ d) |
| PR93 | AWS: the Postgres store as a Layer (RDS.Connect, live: false) | L05a | PR92, PR09, PR11, PR32, PR33 | 22 | — | M (1 d) |
| PR94 | Graph.StoreSchema and Graph.gate (lock, domain lint, evolution) | L07 | PR91, PR92, PR88, PR25 | 25 | — | M+ (1½ d) |
| PR95 | serve: one fetch for HTTP, RPC and MCP on a function | L13 | PR89, PR90, PR27, PR93 | 23 | — | M (1 d) |
| PR96 | The 0.1 example stack deployed once to AWS and torn down (new todo DEP01) | DEP01 (new) | PR94, PR95 | 26 | new DR-18 (AWS account, CI secrets) | M (1 d) |
| PR97 | Publishable packages (core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect) | T47 | PR51, PR81, PR83, PR72, PR92, PR03 | 22 | DR-12 | M (1 d) |
| PR98 | Release workflow with provenance and licence check | REL03 | PR97, PR07 | 23 | DR-12, REL02 done (owner) | M (1 d) |
| PR99 | The same domain in Alchemy's package and here, side by side | DOC02 | PR87, PR89, PR90 | 24 | new DR-16 (Alchemy domain package as a dev dependency) | M+ (1½ d) |
| PR100 | Getting started: one tested page per step | DOC03 (first half) | PR96, PR87, PR89, PR30 | 27 | — | M (1 d) |
| PR101 | The create-graph-eventstore template | DOC03 (second half) | PR100, PR97 | 28 | — | M (1 d) |

**Gates outside this repository** (they are 0.1 todos, but not threads here):

| Gate | Who | After |
|---|---|---|
| REL02, reserve npm names (add `create-graph-eventstore`) | owner (DR-12) | before PR98 |
| RL03, RouteLab checkpoint A | RouteLab thread | PR15, PR24, PR35 |
| RL04, checkpoint B | RouteLab thread | PR61, PR75, PR77 |
| RL05, checkpoint C | RouteLab thread | PR40, PR53 |
| RL06, checkpoint D | RouteLab thread | PR81, PR97 (and DR-15 for sync and projector imports) |

## What each PR still lacks before it can start without asking

These are the PRs whose entries, read with their bodies, leave a question a thread would have to ask. PRs not
listed here are specified well enough: files, scope and a testable done-when are given, and the premise matches
today's code (checked by searching for the symbols each entry names: `query.raw`, `idx_synced_at`,
`effective_backlinks`, `_sync_status`, `concatAllScoped`, `getUnnamedEventCounts`, `HistoryGrade`,
`schemaGraph`, `GetLineageUnion`, `RemoteEventFetcher`, `CommandRegistry.validateEventId`, `_Emits`,
`withUserData`, `defineUserScopedPrecondition`, `inv_`, `materializeStreamContext`, `PreconditionsBinder`,
`CycleDetected`, `makeGetByIdAndTag`, the nine contract files, the eight `*.pg.test.ts` files and
`PROJECTOR_IT`. All are present).

| PR | Gap | Blocking decision |
|---|---|---|
| PR01 | Which pnpm version (12.16.0 pinned, 11.4.0 installed); the Node versions; whether the CI Postgres job is required or advisory until PR02 | owner: branch protection |
| PR03 | Q01's remaining work: "listing every signature T27 changes" is an agent task inside an owner acceptance. Write the list in this PR | DR-07, DR-08, DR-09 |
| PR04, PR05 | Which repository holds `scripts/audit/`; who runs it, against what snapshot; what "decided remedy" looks like in a file | owner |
| PR18 | Whether the sanitised RouteLab registry may be public; how it is exported (by hand or a script in RouteLab's repo) | DR-13, new DR-17 |
| PR21, PR22 | The fixture registry (books, members, loans) has no schema written down. Name its tags, or point at `examples/library-loans.ts` | — |
| PR27 | The `Actor` shape in 0.1 (R2C-15) | new |
| PR16 | What `position` and the token are before positions exist (R2C-16) | — |
| PR35 | How Postgres and SQLite compile an `or` until PR41 and PR42 land: pass the leaves through today's builder with `it.fails` markers? (R2C-04) | DR-01, DR-06 |
| PR37, PR38 | The Postgres `sql.batch` note (4.2.1) belongs to PR38 and must not change behaviour in PR37 | RL02 remedies (PR05) |
| PR43 | `Answer.frontier` before positions: return the store head as a `Sequenced` value, then PR58 replaces it | DR-07 |
| PR44, PR56, PR63 | Where `laws/` lives before the testing package exists (core `src/laws/`, then moved by PR83?) | — |
| PR55 | No design text beyond `target-api.md` §7's example. Fields, validation at construction, the warnings it emits | — |
| PR58–PR61 | Which PR removes the old positional arguments (PR61, after PR60), and what the KV store does meanwhile (R2C-04) | — |
| PR71, PR72 | Signatures for exposed queries and both clients; refusal wire form; package scaffolding before T44a's conventions (R2C-17) | DR-10, DR-14 |
| PR73–PR75 | Whether the sync members are only moved or also redesigned in 0.1 (R2C-20); how much of the projector code is kept compiling | DR-15 |
| PR78 | The typed-store form | DR-03 (needs PR23's numbers) |
| PR79, PR81 | Where sync, KV and projector code goes (R2C-05) | DR-15 |
| PR84–PR88 | Which package holds `Verify`, `Story` and the lock (the testing package from PR83?) | — |
| PR90 | Which MCP client in tests (effect's `McpClient` and `McpTest`), and which OpenAPI validator (a new dev dependency?) | — |
| PR91 | The manifest's 0.1 field list, as one schema (the plan note lists fingerprints and the DDL hash; the body lists 0.3 fields) | DR-09 |
| PR92–PR96 | The Alchemy version (beta.88 per T47's note), whether it may be a dev dependency, the 0.1 stack, the AWS account and secrets, teardown | new DR-16, DR-18 |
| PR97, PR98 | Licence holder; npm names; trusted publishing setup | DR-12, REL02 |
| PR99 | Whether `@alchemy.run/domain` is a dev dependency; V10 (later) "writes half of it", so 0.1 has to write that half | new DR-16 |

## Repository readiness: what must exist before the first implementation PR

| Item | State today | Needed |
|---|---|---|
| Plan on `main` | only on `plan/integration` | merge (R2C-02) |
| CI | none | typecheck, lint, build and test on Node 22/24; a Postgres 16/17 service job after T02; API-report, import-cycle and plan-graph checks as their PRs land (R2C-01) |
| Lint | fails (missing `oxlint-config/base.json`) | fixed config (R2C-07) |
| Toolchain | Node from `PATH`; `packageManager` pnpm 12.16.0 vs 11.4.0 installed; no dev shell | `.nvmrc` or `engines`, one pnpm version, optional `.envrc` or flake (R2C-08) |
| Postgres for threads | none documented | `compose.yaml` with 16 and 17, plus a `GES_PG_URL` line in the brief (R2C-08) |
| Changesets | none | `.changeset/` initialised; a changeset required once T49's report exists (R2C-09) |
| Branch protection | not checked here (it needs the GitHub API) | owner: required checks on `main`, PRs only |
| Release tooling | none | REL03 at the end (publish with provenance); npm names (REL02) |
| Plan upkeep check | promised (`scripts/plan-graph.ts`), not written | in PR01 (R2C-24) |
| Commands every thread runs | `pnpm typecheck`, `pnpm test` per package (in the plan) | add the root `pnpm lint` and `pnpm build`, and, for SQL-touching PRs, `GES_PG_URL=… pnpm test` |

## Does 0.1 as scoped deliver "the case, on one machine"?

| Promise | Todos | Delivered? |
|---|---|---|
| Store contract on memory, SQLite, Postgres | T03, T05–T09, MG01, T18–T30, E01 | Yes, once the KV rule (R2C-04) and DR-15 (R2C-05) are settled |
| Queries without materialisation | Q02, Q04, Q05 (Q03 trimmed) | Yes. Q02 needs positions (R2C-16); `watch` belongs to 0.2 (R2C-18) |
| `Verify` with rules under merge | V01–V09, P03 | Yes, except that `Model.make` is missing (R2C-10) and `laws/`'s home is unnamed |
| Generated RPC, HTTP, MCP | U01, U02, ER01 | Yes, once U01's entry is specified (R2C-17) |
| Docs with the Alchemy side-by-side | DOC01–DOC03 | Partly. DOC02 depends on an undecided dev dependency and on half of V10 (later) (R2C-14) |
| One AWS deploy via Alchemy | L01, L02, L04, L05a, L07, L13 | **No todo deploys** (R2C-06); add DEP01 |
| Nothing that belongs later | — | Leaks: Q03's live engine, PF01's sync and KV rows, the T28 sync-port redesign, L04's Cloudflare and Objects entries, Q05's module merging, V03's sync path (R2C-18 to R2C-20) |

What the plan already does well:

- The 0.1 graph is acyclic, and the index and the picture agree.
- Most premises match today's code.
- The round-1 splits (T27a–c, L05a/b, T44a/b, T36a/b) are in the right places.
- Every 0.1 decision is either already decided or "recommended". Only DR-03 (by design, after T04) and DR-12 (the
  owner's account) are truly open, so one owner session can clear the start, as the plan says.
