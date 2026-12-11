# PR17: Layout version per store and one migration runner

**PR title:** `feat(stores): one layout version per store and one migration runner (MG01)`  
**Branch:** `pr/17-layout-version-migrations`  
**Todos:** MG01  
**Depends on:** [PR04](PR04-self-contained-tests.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** [PR29](PR29-pg-per-table-names.md), [PR31](PR31-pg-sync-table-opt-in.md), [PR32](PR32-sqlite-fixes.md), [PR41](PR41-sqlite-filter-compiler.md), [PR59](PR59-deployment-manifest.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Each SQL store records a layout version (and the id format version) and runs numbered migrations through one runner, so the schema changes that follow (T06, T07, T09, T23's SQLite half) are numbered steps instead of re-run DDL gated on a hash.

## Context: what exists today

- Today the Postgres and SQLite stores gate idempotent DDL on `hashDdl` (`src/DdlHash.ts`, a sha256 of the statements) stored in `<table>_schema_meta`; the Postgres DDL block is roughly PG:553-1123, its migration near PG:402-447; SQLite has its own `_schema_meta`.
- `docs/architecture/evolution.md` §4 is the design; spec §7 says the layout record also stamps the id format version (`Registry.idFormat`, default 1).
- `@effect/sql` 4.2.1 has a `Migrator`; since 4.1.6 a baseline migration numbered `0` works.

### Builds on

- **PR04** (T02): Self-contained tests; the Postgres CI job becomes required.

## Todos covered

### MG01. One layout version per store and one migration runner

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/evolution.md`](../../../architecture/evolution.md) §4
- **Review round 1:** Lands before T06, T07, T09 so their schema changes are numbered steps; the layout record also stamps the id format version.

**Detailed body:**

From `docs/architecture/evolution.md`, §4 (copied; if the file has changed since, the file wins):

#### 4. Store layouts and migrations

Each store has a **layout version** (Postgres and SQLite: a row in a meta table; key-value: a meta key), and one
**migration runner** shared by the stores: numbered steps, run under the store's setup lock, re-runnable, each
recorded. A store refuses to open a layout newer than its code knows (`StoreLayoutTooNew`), naming both versions.
Every todo that changes stored structure (T06, T07, T09, T36b, T40, the storage-class and relation-index todos)
adds a numbered step instead of an ad hoc migration (MG01). The layout record also holds the id format version.

**Phones holding unsynced events** (MG02). An app update can change the key-value layout while events wait to
sync. The rule: migrations run in place under data, and never require the device to drain first, because a field
device may be offline for days. Each key-value step is written as "write the new keys, then switch the index
entry, then delete the old keys", the store's existing commit-record rule, so a crash mid-step leaves the old
layout readable. Test: 1,000 pending events on layout n, upgrade, crash at every step boundary, restart, sync; all
1,000 arrive with their ids.

## Decisions that bind it

- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Per `evolution.md` §4: a layout record per store (layout version, id format version, applied migrations), one migration runner shared by the SQL stores (numbered steps, each run once in a transaction, recorded), a baseline step that brings an existing table at today's DDL hash to layout 1 without data change, refusal to open a store whose recorded layout is newer than the code's (both versions named in the error). The memory store reports a layout too (constant).

**Out (later todos; do not start them):**

The schema changes themselves (T06 PR29, T07 PR31, T09 PR32, SQLite `backlink_paths` PR41); `Graph.StoreSchema` (L07).

## Done when

- Tests on Postgres and SQLite: a fresh store lands at layout 1; a store created by today's code migrates to layout 1; a store with a newer recorded layout is refused with both versions; running the runner twice applies nothing the second time.
- Postgres suite on 16 and 17 and the SQLite tests pass (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

new `src/Migrations.ts` (or `Layout.ts`), `src/DdlHash.ts`, the Postgres and SQLite store files (their init), new tests.

## Risks and defaults

- Default: use `@effect/sql`'s `Migrator` if it fits both dialects with a per-table record; otherwise a small runner of your own — say which and why.
- Re-runnable: a migration interrupted halfway must be safe to re-run (transaction per step).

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
