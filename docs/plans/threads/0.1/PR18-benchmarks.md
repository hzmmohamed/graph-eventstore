# PR18: Benchmarks: append, query, start-up, bundle on three stores

**PR title:** `bench: append, query, start-up and bundle size on memory, SQLite and Postgres, with budgets (PF01)`  
**Branch:** `pr/18-benchmarks`  
**Todos:** PF01  
**Depends on:** [PR04](PR04-self-contained-tests.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** [PR35](PR35-append-plan.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Measure append, query, start-up and bundle size on the three stores and set budgets, so the append-plan rewrite (T18) and later changes are measured against a baseline.

## Context: what exists today

- `docs/architecture/operations.md` §4 lists the budgets; its sync and key-value rows moved to PF02 (0.2).
- Stores: memory (`InMemoryStoreLayer`), SQLite (`@effect/sql-sqlite-node` dev dependency), Postgres (`GES_PG_URL`). The example `examples/library-loans.ts` has a small registry; the synthetic model generator from PR10 (if merged) can provide a larger one.

### Builds on

- **PR04** (T02): Self-contained tests; the Postgres CI job becomes required.

## Todos covered

### PF01. Benchmarks: append, query, start-up, bundle size on memory, SQLite and Postgres, with budgets

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T02 · **detail** [`architecture/operations.md`](../../../architecture/operations.md) §4
- **Review round 2:** The sync and key-value rows of `operations.md` §4 move to PF02 (0.2) (R2C-19).

**Detailed body:**

From `docs/architecture/operations.md`, §4 (copied; if the file has changed since, the file wins):

#### 4. Performance budgets

A `bench/` suite (PF01, milestone 0.1) measures on memory, SQLite and Postgres, with results checked in and a
nightly, non-blocking run that flags a regression over 20%. The sync and key-value rows need 0.2's code, so they
are PF02's (milestone 0.2):

| Number | Fixture | First budget |
|---|---|---|
| Append latency, one event, p50 / p99 | library fixture | Postgres local 2 / 10 ms; SQLite 0.5 / 3 ms |
| Append throughput, chains of 100 | library fixture | Postgres local 5,000 events/s |
| Query latency, cold and warm, at 1,000 and 10,000 source events | `OpenLoans`-shaped | cold under 50 ms at 1,000 on Postgres |
| Sync throughput per device (PF02, 0.2) | 10,000 pending events | 1,000 events/s to a local hub |
| Device start-up with N events in the key-value store (PF02, 0.2) | 10,000 and 100,000 | under 1 s at 10,000 |
| Store start-up with N events (PF01) | 10,000 and 100,000, memory and SQLite | under 1 s at 10,000 |
| Bundle size per entry, gzipped | each `exports` path | core under 60 kB |

The budgets are starting points, revised with the first measurements. The suite runs before T18 and after T27 so
the two largest rewrites are measured, and the storage benchmark (SC00) joins it if storage classes are built.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

A benchmark folder (`packages/graph-eventstore/bench/runtime/`) with: append (single and chains of 10/100), query (by tag, by lineage, with a payload predicate), start-up (store layer to first read), and bundle size (the root and each store entry, bundled with esbuild from `dist`). Results written to `bench/runtime/RESULTS.md` with machine notes; budgets in a JSON file; a script that compares a run against the budgets and a non-blocking CI job (Postgres from the service).

**Out (later todos; do not start them):**

Sync and key-value rows (PF02); optimising anything.

## Done when

- `RESULTS.md` has numbers for every row of §4 that is in 0.1, on all three stores; budgets are set at the measured value plus a margin stated in the file.
- The compare script fails when a scratch change slows append beyond its budget (show it).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`packages/graph-eventstore/bench/runtime/`, root `package.json` script, CI workflow (non-blocking job).

## Risks and defaults

- Noise: report medians of several runs; budgets are for regressions of 2× or more, not small drifts.
- `esbuild` is already present through tsup; do not add a new bundler.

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
