# PR23: Postgres: event cache as SqlResolver; batched migration side table; bounded cache

**PR title:** `refactor(postgres): event cache as SqlResolver; batched migration side table; bounded cache (T08 second half, E01)`  
**Branch:** `pr/23-pg-event-cache-resolver`  
**Todos:** T08 (second half), E01  
**Depends on:** [PR13](PR13-pg-small-defects.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR89](PR89-worker-postgres-layer.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Replace the hand-written Postgres event-cache resolver with `SqlResolver.findById` batched by `RequestResolver.batchN(1000)`, with tests for concurrent transactions, and batch the backlink-migration side table so reading a migrated tag no longer costs one query per event; bound its cache.

## Context: what exists today

- PG:173-329 (verify) is the hand-written resolver; PG:306 caches failures for five minutes; PG:318 and PG:2744 ask "is there a live transaction". The side table's `load`/`save` are near PG:1598-1641, `migrator.apply` runs per node in `queryStream` (near 1473) and `decodeBatchRows` (near 3355). `src/BacklinkMigration.ts` holds the `MigrationMaterialisation` port.
- PR13 fixed `getById` inside a transaction and the other small defects.
- Tests: `src/test/PostgresBatchedLookup.test.ts`, `PostgresParentCache.test.ts`, `PostgresRegistryEvolution.test.ts`.

### Builds on

- **PR13** (T08 (first half)): Postgres: smaller defects (causes, schema option, transaction getById, dead code).

## Todos covered

**This PR's part:** T08's scope note, its Effect 4.2.1 note and its Alchemy amendment (the second half), and all of E01 including the migration-cache bound moved from T29 (A-32).

### T08. Postgres: smaller defects, and the event-cache resolver as `SqlResolver`

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** Replace the hand-written event-cache resolver (PG:173-329) with `SqlResolver.findById` + `RequestResolver.batchN(1000)`; first write a test with two concurrent transactions calling `getById` (a batch must not run on another transaction's connection). Decode per entry; map `NoSuchElementError` to `EventNotFoundError`
- **Also (Effect 4.2.1 note):** Since 4.1.3 a statement under a transaction that has ended fails with `SqlError` "the transaction has already ended". Add two cases to the concurrent-transaction test: (1) a caller inside a transaction is interrupted while a caller outside waits on the same id: the outside caller gets the event, not that error; (2) a failed lookup is not cached (`timeToLive` as a function returning zero for a failure; today PG:306 caches failures for five minutes, as SQ:240 does). Use `SqlClient.activeTransactionConnection` where the code asks "is there a live transaction" (PG:318, PG:2744). `SqlResolver` is unchanged in 4.2.1, so the replacement stands
- **Also (Alchemy amendment):** Add a test for the per-execution pool: a store built, used and closed inside one scope, twice, leaves no cached transaction state

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T08. Postgres: smaller defects

- **Goal:** fix `B17`.
- **Files:** PG only.
- **In scope:** `getById` inside a transaction reuses the transaction's connection (near 3246); the cache-hit
  counter counts hits only (3253); every `PersistedStorageError` carries a message and its cause (3450 and the
  sites near 1766, 1830, 1865, 1890, 1928, 2498); the wrong message "error in subscribe.live" in
  `getLatestSequenceNumber` (1704); `OptimisticLockError` is not logged at error level (2985); a `live: false`
  reader on a database without the table fails with `EventStoreSchemaPendingError`, not a raw `SqlError` (1120);
  the schema name comes from an option instead of the literal `public` (611, 627, 1070); delete
  `subscriptionEventsTotal`, the unused `cacheHitsTotal` parameter, the `Chunk` import and the unreachable
  `tapCause` near 2130; correct the stale comments at 1720, 2360 and 3006.
- **Out of scope:** the `deleteEvents` table scan (note it in a comment; an index is a schema change for T06 or
  later).
- **Done when:** a test covers each of: cause preserved, schema-pending error, non-`public` schema; the Postgres
  suite passes.
- **Size:** M. **Risk:** low.

### E01. Batch the backlink-migration side table, and bound its cache

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Also owns the migration-cache bound moved from T29 (A-32); rebased explicitly on T08's resolver change.
- **Review round 2:** Also lands T08's second half in the same PR (the `SqlResolver` change it rebases on).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### E01. Batch the backlink-migration side table

- **Goal:** remove the one query per event on reads of a migrated tag.
- **Files:** `GraphEventStoreClientPostgres.ts` (the side-table `load` and `save`, near lines 1598-1641, and the
  places `migrator.apply` runs per node: `queryStream` near 1473, `decodeBatchRows` near 3355),
  `BacklinkMigration.ts` (the `MigrationMaterialisation` port), a new case in
  `src/test/PostgresRegistryEvolution.test.ts`.
- **In scope:** `load` becomes a `SqlResolver.grouped` keyed on `event_id` (no rows means "derive"); `save` becomes
  a `SqlResolver.void` (one multi-row insert); `apply` runs with `Stream.mapEffect(…, { concurrency: 16 })`, order
  kept.
- **Out of scope:** the other stores (in-process, nothing to batch).
- **Effect 4.2.1:** unchanged. `SqlResolver.ts` is identical to 4.1.1; `sql.batch` (4.2.0) runs a fixed list of
  statements and does not collect requests from different fibres, so it is not a substitute here.
- **Depends on:** nothing; rebase over T08. **Parallel with:** anything not touching those regions.
- **Done when:** a test reading 500 events of a tag with an added backlink issues at most 40 side-table reads
  (counted with a wrapping `SqlClient`); results equal the unbatched path.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The T08 notes (first the concurrent-transaction test; decode per entry; `NoSuchElementError` → `EventNotFoundError`; the two 4.2.1 cases; `SqlClient.activeTransactionConnection`; the per-execution pool test) and E01's body (`SqlResolver.grouped` for `load`, `SqlResolver.void` for `save`, `Stream.mapEffect(…, { concurrency: 16 })` keeping order) plus a bound on the migration cache with `Cache.make` (capacity as an option with a stated default).

**Out (later todos; do not start them):**

The other stores (in-process); `sql.batch` for append (PR38).

## Done when

- The concurrent-transaction test (two transactions calling `getById`; the interrupted-caller case; a failed lookup not cached) passes and failed before where applicable.
- Reading 500 events of a tag with an added backlink issues at most 40 side-table reads (counting `SqlClient` wrapper); results equal the unbatched path.
- A store built, used and closed inside one scope, twice, leaves no cached transaction state.
- Postgres suite on 16 and 17 passes (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientPostgres.ts`, `src/BacklinkMigration.ts`, the three Postgres test files above.

## Risks and defaults

- Batching across transactions is the hazard the first test guards: a batch must never run a transaction's lookup on another connection. If `SqlResolver` cannot be made transaction-aware, key the resolver per connection and say so.

## Working rules

These are the same in every thread file of milestone 0.1.

1. **Start.** `cd ~/work/oss/graph-eventstore && git fetch origin`, then work on the branch named at the top of this file, created from the latest `origin/main` (in a worktree of its own if the checkout is shared: `git worktree add -b <branch> ../graph-eventstore-<branch-suffix> origin/main`). Read this file, the plan's "For every todo" block (`docs/plans/2026-12-11-rebuild-plan.md`) and the files named under Context before changing anything. Line numbers quoted here are from 2026-12-10/11: verify them.
2. **Commit as you go**, in focused commits, staging paths explicitly. Never `--no-verify`. Follow your harness's commit-attribution rule.
3. **Keep the diff to this PR.** Change only what the todos above name. A behaviour change comes with a test that fails before it. A defect found outside scope goes in the PR body (and, if it is a store divergence, in `docs/architecture/module-analysis.md` §2 with a new bug id), not in the diff.
4. **Plan upkeep.** If this PR finishes, splits or adds a todo, update `docs/plans/2026-12-11-rebuild-plan.md` in the same PR (the plan-graph check from PR01 enforces it). A stored-structure change adds a numbered migration (after MG01); an API-report change adds a changeset (after REL01).
5. **Owner decisions.** Every decision this PR needs is quoted above and decided, unless a box at the top says otherwise. Where this file gives a default, take it and record it in the PR body. Only if you meet a choice that is genuinely the owner's and not covered here, ask with the question tool, citing this PR's row and the `DR-…` id; never decide an owner decision alone.
6. **Installs.** Do not install or download anything this file does not name; when you do install what it names, say so in the PR body.
7. **Finish.** `git fetch origin && git rebase origin/main`; run every command under "Done when" again and get them green; push (`--force-with-lease` after a rebase of a pushed branch).
8. **Progress row.** In `docs/plans/threads/0.1/README.md`, set this PR's row in the progress table to `merged`, with the PR link and this thread's link or id (the row reaches `main` only when the PR merges, so it is true there). If that table conflicts on rebase, keep every other row as on `origin/main` and only your row as yours.
9. **Open the PR** with `gh pr create --base main --title "<the PR title above>"`; the body names the todo ids, links this file (`docs/plans/threads/0.1/<this file>`), lists the checks run with their summary lines (the Postgres 16 and 17 lines for a SQL PR), every default taken from "Risks and defaults", and anything left undone.
10. **Report.** Your last message starts with one status line (`Done.`, `Needs you: <the one thing>.` or `Stopped: <why>.`), then the PR URL, the head SHA and the state of its checks.
