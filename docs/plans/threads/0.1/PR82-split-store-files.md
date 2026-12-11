# PR82: Split the Postgres and SQLite store files in place

**PR title:** `refactor(stores): split the Postgres and SQLite store files in place (T44a, first half)`  
**Branch:** `pr/82-split-store-files`  
**Todos:** T44a (first half)  
**Depends on:** [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md), [PR78](PR78-sync-ports-moved.md), [PR80](PR80-root-entry-core-only.md)  
**Wave:** 20 · **Size:** M (1 d)  
**Unblocks:** [PR84](PR84-store-packages.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Split the two large SQL store files into modules by concern (DDL and migrations, append, reads, subscriptions, contexts, sync ports, layers) inside `src/`, so the next PR can move them into packages without mixing a split with a move.

## Context: what exists today

- After PR75 the files are `src/EventStorePostgres.ts` and `src/EventStoreSqlite.ts` (renamed), plus `PostgresFilterSql.ts`, `SqliteFilterSql.ts`, `PostgresLiveDelivery.ts`, `PostgresUtils.ts`. T41 (Postgres split) and T42's SQLite half were merged into T44a; their bodies are copied below.

### Builds on

- **PR40** (T23 (Postgres half)): Postgres filter compiler (one WHERE builder, windows in conflicts).
- **PR41** (T23 (SQLite half)): SQLite filter compiler and backlink_paths (numbered migration).
- **PR78** (T28 (part 3)): Sync members moved to ports (SyncQueue, SyncInbox, SyncStatus), no redesign.
- **PR80** (T43): Published root entry exports the core only; legacy code unexported (DR-15).

## Todos covered

**This PR's part:** The split in place (`src/store-postgres/`, `src/store-sqlite/`), pure moves, no behaviour change.

### T44a. Workspace packages for the Postgres and SQLite stores, split into files on the way

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T43, T23, T27c, T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (T44, T41, T42)
- **Review round 1:** Absorbs T41 and T42's SQLite half.
- **Also (second-pass scope note):** Namespaces only from the projection packages; no symbol exported from two entry points; an `export` that reaches no entry point is removed or marked `@internal`
- **Also (Alchemy amendment):** Add `graph-eventstore-alchemy` to the workspace layout with no dependency from any other package on it
- **Review round 2:** Lands as two PRs: split the Postgres and SQLite store files in place; then the two workspace packages and the layout picture.
- **Done when (0.1):** `graph-eventstore-postgres` and `graph-eventstore-sqlite` build and test as packages; the core's published entries import no SQL driver (its `package.json` keeps `@effect/sql-pg` until T45 moves the projector code in 0.3).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T44. Workspace packages: stores and sync

- **Goal:** `graph-eventstore-postgres`, `-sqlite`, `-kv`, `-sync` exist as packages.
- **Files:** `packages/graph-eventstore-postgres/` (from `src/store-postgres/`), `-sqlite/`, `-kv/`, `-sync/`
  (`protocol/`: `SyncProtocol`, `WireChain` from `EventChain.ts` with `ChainId` and its seven unused helpers
  deleted, the wire id helpers from `EventHash.ts`, `SyncRpc`, the middleware with the caller type as a parameter
  instead of `CurrentUser { sub, email }`; `hub/`: `SyncServer`, `SyncRpcServer`; `device/`: `SyncClient`,
  `PushScheduler`, `Replicator`, `ReplicationStream`, `StreamState`, `PendingChains`, `LocalOnly`); each with its
  `package.json` (driver as a peer dependency: `@effect/sql-pg` and `pg`; `@effect/sql-sqlite-node`; none),
  `tsup.config.ts`, `tsconfig.json`; `pnpm-workspace.yaml`.
- **In scope:** moves and import rewrites. In sync: `RPC_PROTOCOL_HEADER` and the span attribute prefix become
  options with neutral defaults (`x-ges-rpc`, `ges.sync.*`); `PushSettings` and `StandingScope` become a list of
  named selectors with priorities supplied by the caller; `deviceId` becomes `origin`.
- **Depends on:** T41, T42, T43.
- **Done when:** core's `package.json` has no SQL or RPC dependency; each package builds and runs its tests alone
  (`pnpm --filter <pkg> test`); the conformance suite runs from each store package.
- **Size:** L. **Risk:** medium.

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T41. Split the Postgres store file (withdrawn: merged into T44a)

- **Goal:** `EventStorePostgres.ts` (3,677 lines when this was written) becomes the nine files of analysis 3.7.
- **Files:** new folder `src/store-postgres/`: `Schema.ts`, `FilterSql.ts`, `Decode.ts`, `Caches.ts`, `Append.ts`,
  `Read.ts`, `Subscribe.ts`, `SyncTables.ts`, `Layers.ts`, plus `LiveDelivery.ts` (from `PostgresLiveDelivery.ts`)
  and `SqlErrors.ts` (the Postgres part of `PostgresUtils.ts`); `failureFields`/`failureMessage` move to
  `src/Failure.ts`; `DdlHash.ts` moves to `src/internal/`; `postgres.ts` re-exports.
- **In scope:** moves only. Un-export what only the store uses (`make`, `tagLineage*`, `payloadFieldIndexOf`,
  `contiguousEnd`, `PendingGap`, `FrontierState`, `FrontierView`, `ListenConnectionError`,
  `liveNodesCreatedTotal`, `decodeLiveEventNode`, `toLiveEventNode`).
- **Depends on:** every todo that edits the Postgres store (T05–T08, T18–T20, T23, T27, T28).
- **Done when:** no file in the folder exceeds 700 lines; the Postgres suite passes; the public exports of
  `postgres.ts` are the layers, the options type and `describeSqlError`.
- **Size:** M. **Risk:** low.

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T42. Split the SQLite and key-value store files (withdrawn: merged into T44a and T44b)

- **Goal:** the same for `EventStoreSqlite.ts` and `EventStoreKV.ts`.
- **Files:** `src/store-sqlite/` (`Schema.ts`, `FilterSql.ts`, `Append.ts`, `Read.ts`, `Subscribe.ts`,
  `SyncColumns.ts`, `Layers.ts`); `src/store-kv/` (`Layout.ts` for key formats and the index, `Append.ts`,
  `Read.ts`, `Subscribe.ts`, `SyncState.ts`, `Layers.ts`, `ListenableKeyValueStore.ts`,
  `ListenableKeyValueStoreMemory.ts`, `Metrics.ts`); `src/store-memory/`; `sqlite.ts`, `kv.ts`, `memory.ts`.
- **Depends on:** T09, T24, T31 and the wave 2 and 3 todos that edit these stores.
- **Done when:** moves only; tests pass; entry points export layers, option types, `ListenableKeyValueStore` and
  `withStoreCallLabel`.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above, following T41/T42's split plans where they still fit the code after the 0.1 changes.

**Out (later todos; do not start them):**

Workspace packages (PR84).

## Done when

- No file in the two store folders is over ~800 lines; the API report shows no change other than source-file columns.
- Postgres 16/17 and SQLite pass unchanged (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/store-postgres/*`, `src/store-sqlite/*`, `src/postgres.ts`, `src/sqlite.ts`, tests' imports.

## Risks and defaults

- Do the move with `git mv` and split in small commits so blame survives.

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
