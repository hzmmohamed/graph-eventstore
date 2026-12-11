# PR12: Postgres: run every query once

**PR title:** `fix(postgres): run every query once (T05)`  
**Branch:** `pr/12-pg-query-once`  
**Todos:** T05  
**Depends on:** [PR04](PR04-self-contained-tests.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md), [PR89](PR89-worker-postgres-layer.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B5: Postgres `queryCount` and `queryStream` log by evaluating `query.raw`, which executes the statement, so every read runs twice; and a per-row debug tap stringifies every row.

## Context: what exists today

- `src/GraphEventStoreClientPostgres.ts` (PG, 3,677 lines): `queryCount` (the `Effect.logDebug` near 1347), `queryStream` (near 1436), the per-row `Stream.tap` with `JSON.stringify` (near 1442-1460), `Effect.runSync` per decoded node (near 3650). `query.raw` appears only in this file.
- Postgres tests run with `GES_PG_URL` (PR04) against `compose.yaml`'s Postgres 16 and 17.

### Builds on

- **PR04** (T02): Self-contained tests; the Postgres CI job becomes required.

## Todos covered

### T05. Postgres: stop running every query twice

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Effect 4.2.1 note):** When measuring the read path, try `PgClient.queryTextValues` (4.1.6) for `queryEncodedStream` and the feed, which decode rows only to encode them again. Adopt only with a benchmark

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T05. Postgres: stop running every query twice

- **Goal:** fix `B5` and the per-row debug work.
- **Files:** PG only. `queryCount` (the `Effect.logDebug` near line 1347) and `queryStream` (near 1436) evaluate
  `yield* query.raw`, which executes the statement; the per-row `Stream.tap` with `JSON.stringify` (near
  1442-1460); `Effect.runSync` per decoded node (near 3650).
- **In scope:** log the compiled SQL text (the statement's `compile()`), not its result; remove the per-row tap or
  put it behind a log-level check evaluated once.
- **Out of scope:** any change to which rows a query returns.
- **Done when:** a test with a counting `SqlClient` wrapper (or `pg_stat_statements` in the Postgres suite) shows
  one execution per `queryStream` and per `queryCount`; the existing Postgres suite passes.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body's scope: log the compiled SQL text (`compile()`), not its result; remove the per-row tap or put it behind a log-level check evaluated once. Optional (Effect 4.2.1 note): try `PgClient.queryTextValues` for `queryEncodedStream` and the feed, adopting it only with a benchmark in the PR.

**Out (later todos; do not start them):**

Which rows a query returns.

## Done when

- A test with a counting `SqlClient` wrapper (or `pg_stat_statements`) shows one execution per `queryStream` and per `queryCount`; it fails before the fix.
- The Postgres suite passes on 16 and 17 (paste both summary lines).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/GraphEventStoreClientPostgres.ts`, a new case in `src/test/PostgresGraphEventStore.test.ts` (or a new file).

## Risks and defaults

- PR13 and PR17 touch the same file in the same wave; keep the diff to these functions to ease their rebase.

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
