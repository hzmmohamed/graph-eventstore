# PR05: API report per package and its CI check

**PR title:** `build: an API report per package and its CI check (T49)`  
**Branch:** `pr/05-api-report`  
**Todos:** T49  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** S (½ d)  
**Unblocks:** [PR11](PR11-release-policy.md), [PR21](PR21-error-catalogue.md), [PR22](PR22-docs-site.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Write down every package's public surface in a checked-in report, so any added or removed export is visible in review and CI fails when the report is stale.

## Context: what exists today

- `packages/graph-eventstore/package.json` `exports`: `.`, `./sqlite`, `./memory`, `./postgres`, `./kv` (removed by PR03 if merged), `./display-alias`, `./projector`, `./projector/testing`. `packages/json-logic-effect` exports `.`.
- The body counts 709 exported declarations, 238 with no user. No `scripts/` existed before PR01; PR01 added `scripts/plan-graph.ts` and the CI workflow.

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### T49. An API report per package, including the error catalogue

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** — · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** An API report for the Alchemy package too: a beta bump that changes its surface is then visible in review

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T49. An API report per package

- **Goal:** the public surface is written down and cannot grow unnoticed (709 exported declarations today; 238
  with no user in source, tests or the example).
- **Files:** new `scripts/api-report.ts` (lists every exported declaration reachable from each `exports` path,
  with its kind and source file); generated `api/<package>.api.md` checked in; a CI step that fails when the
  generated files differ from the checked-in ones; a budget per package in `api/budget.json`.
- **In scope:** the script and the first reports. Budgets start at today's counts and are lowered by the todos
  that remove exports.
- **Depends on:** nothing; most useful before T43. **Parallel with:** everything.
- **Done when:** adding an export without updating the report fails CI; the core report after T43 lists fewer
  than 120 declarations.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

As the body says: `scripts/api-report.ts` (use the TypeScript compiler API from the `typescript` dev dependency to walk each `exports` path's declarations; list name, kind and source file, sorted), generated `api/<package>.api.md`, `api/budget.json` with today's counts, a root script `api-report` (write) and `api-report:check` (fail on a diff or an exceeded budget), and a CI step. Include the error catalogue section the plan names: list every exported class whose name ends in `Error` or that extends `Schema.TaggedError`/`Data.TaggedError` under a separate heading, so ER01 can build on it. Make the script take the package list from `pnpm-workspace.yaml` so new packages (`-api`, `-postgres`, `-sqlite`, `-testing`, `-alchemy`) get reports without editing it (the Alchemy amendment).

**Out (later todos; do not start them):**

Removing exports (later todos lower the budgets); the changeset rule (REL01, PR11).

## Done when

- `api/graph-eventstore.api.md` and `api/json-logic-effect.api.md` are checked in; CI runs the check.
- Adding an export in a scratch edit fails the check (show it in the PR body); removing it passes.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`scripts/api-report.ts`, `api/*.api.md`, `api/budget.json`, root `package.json`, `.github/workflows/ci.yml`.

## Risks and defaults

- Re-exports (`export * from`) must be followed to their declarations; type-only exports count.
- Keep the output stable (sorted, no absolute paths, no line numbers) so it does not churn on unrelated edits.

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
