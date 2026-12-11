# PR31: Postgres: sync side table opt-in

**PR title:** `fix(postgres): the sync side table is opt-in (T07)`  
**Branch:** `pr/31-pg-sync-table-opt-in`  
**Todos:** T07  
**Depends on:** [PR17](PR17-layout-version-migrations.md), [PR29](PR29-pg-per-table-names.md)  
**Wave:** 5 · **Size:** M (1 d)  
**Unblocks:** [PR89](PR89-worker-postgres-layer.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B7: a Postgres server store no longer writes a `_sync_status` row for every append. The side table exists only with `trackPending: true`, and the legacy column migration stops re-queuing events on every boot.

## Context: what exists today

- PG: `_sync_status` creation and the insert near 2900, the legacy column migration near 1068-1094, `localStats` near 2460-2499, `getPendingLocalEvents`, `markEventsSynced`, `getPendingChains`. Several Postgres tests reference `_sync_status` (`PostgresGraphEventStore`, `PostgresLiveDelivery`, `PostgresBatchedLookup`, `PostgresParentCache`, `PostgresRegistryEvolution`, `projector/Undecodable.pg`).
- PR17's runner and PR29's per-table names are merged.

### Builds on

- **PR17** (MG01): Layout version per store and one migration runner.
- **PR29** (T06): Postgres: per-table object names, payload indexes option, migration.

## Todos covered

### T07. Postgres: the sync side table is opt-in

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The opt-in sync side table is a field of the manifest (`store.syncTable`), so the schema resource creates it only when asked

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T07. Postgres: the sync side table is opt-in

- **Goal:** fix `B7`.
- **Files:** PG (`_sync_status` creation and the insert near line 2900; the legacy column migration near
  1068-1094; `localStats` near 2460-2499; `getPendingLocalEvents`, `markEventsSynced`, `getPendingChains`).
- **In scope:** new option `PostgresStoreOptions.trackPending: boolean`, default `false`. When false: no side
  table, no row per append, and the pending members report nothing pending. Finish the legacy column migration
  (run once, recorded) or delete it; it must not re-queue events on every boot.
- **Out of scope:** removing the sync members from the service (T28).
- **Done when:** with the default options, appending 1,000 events leaves no `_sync_status` table; with
  `trackPending: true` the existing pending tests pass; a second boot does not change the pending set.
- **Size:** M. **Risk:** medium (RouteLab's server must set nothing; its phone does not use this store).

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The body, with the Alchemy amendment: the option is also a manifest field (`store.syncTable`); expose it in the data function PR29 added. The legacy column migration becomes a numbered, recorded step (or is deleted if no layout before layout 1 can need it; say which).

**Out (later todos; do not start them):**

Removing the sync members from the service (T28, PR78).

## Done when

- With default options, appending 1,000 events leaves no `_sync_status` table.
- With `trackPending: true` the existing pending tests pass (set the option in those tests).
- A second boot does not change the pending set (test).
- Postgres suite on 16 and 17 (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientPostgres.ts`, the migrations module, the Postgres test files above.

## Risks and defaults

- Pending-members contract with `trackPending: false`: they report nothing pending (empty results), they do not fail.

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
