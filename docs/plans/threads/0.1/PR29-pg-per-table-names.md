# PR29: Postgres: per-table object names, payload indexes option, migration

**PR title:** `fix(postgres): every owned object named per table; payload indexes an option; numbered migration (T06)`  
**Branch:** `pr/29-pg-per-table-names`  
**Todos:** T06  
**Depends on:** [PR17](PR17-layout-version-migrations.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR31](PR31-pg-sync-table-opt-in.md), [PR59](PR59-deployment-manifest.md), [PR89](PR89-worker-postgres-layer.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B6: two Postgres stores in one database must not share a notify function, a NOTIFY channel or index names; the hard-coded `UserAccountCreated` payload indexes become an option. The change lands as a numbered migration on MG01's runner.

## Context: what exists today

- PG's DDL block (roughly 553-1123), `subscribeToLatestSequence` (near 3456), the literal payload-index list near 906, `idx_synced_at`, `idx_tag`, `idx_lineage`, the `effective_backlinks` view (also referenced by `src/test/PostgresRegistryEvolution.test.ts`); `src/PostgresLiveDelivery.ts` holds the channel name.
- PR17 added layout versions and the migration runner; PR13 added the `schema` option.

### Builds on

- **PR17** (MG01): Layout version per store and one migration runner.

## Todos covered

### T06. Postgres: every owned object named per table; payload indexes an option

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** MG01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** If `Migrator` is taken, a baseline migration may be numbered `0`: the skip of id `0` was fixed in 4.1.6
- **Also (Alchemy amendment):** Every owned object named per table means `Graph.StoreSchema` can host two stores in one database: expose the object list and the DDL hash as data for the manifest

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T06. Postgres: every owned object is named per table; payload indexes are an option

- **Goal:** fix `B6`; remove the hard-coded `UserAccountCreated` indexes.
- **Files:** PG (the DDL block, roughly lines 553-1123, and `subscribeToLatestSequence` near 3456);
  `PostgresLiveDelivery.ts` (the channel name); `src/test/PostgresGraphEventStore.test.ts` (new case).
- **In scope:** prefix the notify function, the NOTIFY channel and every index with the table name. Drop
  `idx_synced_at` (no query uses it) and `idx_tag` (covered by the `(tag, sequence_number)` index); stop creating
  then dropping `idx_lineage` on a fresh store; delete the `effective_backlinks` view (never read). One helper
  for "create index if absent and valid" (four copies) and one for the `pg_index` validity query (three copies).
  New option `PostgresStoreOptions.payloadIndexes: ReadonlyArray<{ tag: string; field: string }>`, default empty,
  replacing the literal list near line 906. The DDL hash changes: provide the migration for an existing table
  (rename or recreate indexes; old function and channel dropped).
- **Out of scope:** the sync side table (T07).
- **Done when:** a test creates two stores with different `tableName`s in one database, appends to one, and the
  other's `subscribeToLatestSequence` stays silent and both tables have their indexes; an existing table at the old
  DDL hash migrates.
- **Size:** M. **Risk:** medium (a migration on RouteLab's production table; write it to be re-runnable).

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body, with the migration as a numbered step on PR17's runner (re-runnable), and the Alchemy amendment: expose the object list and the DDL hash as data (a function returning `{ objects: [...], ddlHash }` for a given options value) so `Graph.StoreSchema` can host two stores in one database.

**Out (later todos; do not start them):**

The sync side table (T07, PR31).

## Done when

- A test creates two stores with different `tableName`s in one database, appends to one; the other's `subscribeToLatestSequence` stays silent and both tables have their indexes.
- An existing table at the old layout migrates (test from a table created by the pre-change DDL).
- `payloadIndexes: []` by default; a test with one configured index shows it exists.
- Postgres suite on 16 and 17 (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientPostgres.ts`, `src/PostgresLiveDelivery.ts`, the migrations module from PR17, `src/test/PostgresGraphEventStore.test.ts`, `src/test/PostgresRegistryEvolution.test.ts`.

## Risks and defaults

- Index rename on a large table: prefer `ALTER INDEX … RENAME` over recreate; use `CREATE INDEX CONCURRENTLY` only outside a transaction and say how the runner handles it.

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
