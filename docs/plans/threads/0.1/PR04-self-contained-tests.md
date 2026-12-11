# PR04: Self-contained tests; the Postgres CI job becomes required

**PR title:** `test: make pnpm test self-contained with GES_PG_URL; Postgres CI job required (T02)`  
**Branch:** `pr/04-self-contained-tests`  
**Todos:** T02  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** S (½ d)  
**Unblocks:** [PR12](PR12-pg-query-once.md), [PR13](PR13-pg-small-defects.md), [PR16](PR16-event-id-vectors.md), [PR17](PR17-layout-version-migrations.md), [PR18](PR18-benchmarks.md), [PR19](PR19-conformance-harness.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`pnpm test` passes on a machine with no database and says what it skipped; with `GES_PG_URL` set, the Postgres tests run against that URL. Then the CI Postgres job from PR01 becomes required.

## Context: what exists today

- Six test files fail without a database today; the connection literals (`routelab`, `password`) are repeated across them. The files are those the T02 body names: `PostgresBatchedLookup`, `PostgresGraphEventStore`, `PostgresLiveDelivery`, `PostgresParentCache`, `PostgresRegistryEvolution`, `ProjectorSetup` tests, plus the eight `src/test/projector/*.pg.test.ts` gated by `PROJECTOR_IT`; `src/projector/testing.ts` holds an `enabled` flag and connection literals; `src/test/probe.test.ts` is to be deleted.
- `src/test/fixtures.ts` mixes store-neutral and Postgres fixtures.
- PR01 added `compose.yaml` (Postgres 16 on 5416, 17 on 5417) and an advisory Postgres CI job.

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### T02. Make `pnpm test` self-contained (`GES_PG_URL`)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The self-contained `pnpm test` is also what `GraphTest.stack` runs under `Test.make({ dev: true })`: keep the Postgres start-up behind one Layer the Alchemy test can replace

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T02. Make `pnpm test` self-contained

- **Goal:** the suite passes on a machine with no database, and says clearly what it skipped.
- **Files:** `src/test/fixtures.ts` (split into `fixtures.ts`, store-neutral, and `postgresFixtures.ts`);
  `src/test/PostgresBatchedLookup.test.ts`, `PostgresGraphEventStore.test.ts`, `PostgresLiveDelivery.test.ts`,
  `PostgresParentCache.test.ts`, `PostgresRegistryEvolution.test.ts`, `ProjectorSetup.test.ts`; the eight
  `src/test/projector/*.pg.test.ts`; `src/projector/testing.ts` (only its `enabled` flag and connection literals);
  `vitest.config.ts`; delete `src/test/probe.test.ts`.
- **In scope:** one environment variable, `GES_PG_URL`; without it every test that needs Postgres is skipped with
  `describe.skipIf` and a one-line reason; with it they connect to that URL. The connection literals (`routelab`,
  `password`), repeated in six files, live in `postgresFixtures.ts` only. `PROJECTOR_IT` is removed. Memory-only
  tests (`CommandBuilder.test.ts`, `ContextReads.test.ts`) stop importing anything that loads `@effect/sql-pg`.
- **Out of scope:** changing what any test asserts; `projector/testing.ts`'s public shape (T40).
- **Depends on:** nothing. **Parallel with:** T03, T04.
- **Done when:** `pnpm test` exits 0 with no database and prints the skipped Postgres files; with `GES_PG_URL` set
  the same tests run as before; `grep -rn "routelab" src/test` matches only `postgresFixtures.ts` and comments.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

As the body says, plus: keep the Postgres start-up behind one Layer (in `postgresFixtures.ts`) that a later Alchemy test can replace (the Alchemy amendment). Flip the CI Postgres job to required (remove `continue-on-error`), running the suite once per Postgres version with `GES_PG_URL`. Remove `PROJECTOR_IT` everywhere, including CI. Update the plan's "For every todo" Checks line if its wording about `localhost:5432/routelab` is now wrong.

**Out (later todos; do not start them):**

Changing what any test asserts; `projector/testing.ts`'s public shape (T40, later).

## Done when

- `pnpm test` exits 0 with no database and prints the skipped Postgres files (paste the summary).
- With `GES_PG_URL` for Postgres 16 and for 17 the same tests run as before (paste both summaries; compare counts with the pre-change `PROJECTOR_IT=1` run).
- `grep -rn "routelab" packages/graph-eventstore/src/test` matches only `postgresFixtures.ts` and comments.
- The CI Postgres job is required and green.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** if PR04 has merged, `pnpm test` with `GES_PG_URL` for Postgres 16 and 17 (`compose.yaml`, root README); otherwise a Postgres at `localhost:5432/routelab` with `PROJECTOR_IT=1`; paste the summary lines

## Files likely touched

`src/test/fixtures.ts`, new `src/test/postgresFixtures.ts`, the six Postgres test files, the eight `src/test/projector/*.pg.test.ts`, `src/projector/testing.ts`, `vitest.config.ts`, `src/test/probe.test.ts` (deleted), `.github/workflows/ci.yml`, root `README.md`.

## Risks and defaults

- Tests that share one database must not collide: give each file its own table name or schema if they do today; do not change assertions.
- Memory-only tests (`CommandBuilder.test.ts`, `ContextReads.test.ts`) must stop importing modules that load `@effect/sql-pg`; if one does so through `index.ts`, import from the specific module instead.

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
