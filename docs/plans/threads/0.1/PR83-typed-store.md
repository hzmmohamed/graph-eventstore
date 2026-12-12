# PR83: A store typed by its registry once

**PR title:** `feat(stores): a store typed by its registry once — EventStore.for(registry) (T30)`  
**Branch:** `pr/83-typed-store`  
**Todos:** T30  
**Depends on:** [PR10](PR10-type-cost-bench.md), [PR81](PR81-ghosts-opt-in.md)  
**Wave:** 21 · **Size:** L (2 d)  
**Unblocks:** [PR100](PR100-type-bench-repaired.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Remove per-method `Reg` type parameters and the `as any` on `append` and `subscribe`: `EventStore.for(registry)` gives a store service typed by its registry, so `store.getById(id, "BookAdded")` and `store.append(chain)` infer from the store.

## Context: what exists today

- DR-03 decided the form (`EventStore.for(registry)`); PR10's `bench/types/RESULTS.md` has the numbers. PR81 finished the plain event and ghosts; `src/EventStore.ts` and the store files carry `Reg` per method and `as any`.

### Builds on

- **PR10** (T04, R05): Type-cost benchmark on a scaled synthetic model, with composition and the API-shape candidates.
- **PR81** (T29 (second half)): Ghosts opt-in: withAncestors; projector handler contexts.

## Todos covered

### T30. A store typed by its registry once

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T04, T28, T29; DR-03 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T30. A store typed by its registry once

- **Goal:** remove per-method `Reg` type parameters and the `as any` on `append` and `subscribe` in every store.
- **Files:** `EventStore.ts`, the four stores, `CommandBuilder.ts`, call sites in tests.
- **In scope:** `EventStore.for(registry)` (or a service class generic in `Reg`) so `store.getById(id, "BookAdded")`
  and `store.append(chain)` infer from the store. Decide the form using T04's numbers.
- **Depends on:** T04, T28, T29.
- **Done when:** the example and the tests pass no explicit type argument to a store method; the count of `as any`
  and `@ts-expect-error` in the store files drops to zero or each remaining one names a library.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **DR-03** — The typed-store form is `EventStore.for(registry)`, chosen against T04's numbers. (`docs/decisions/README.md` DR-03 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body with DR-03's form.

**Out (later todos; do not start them):**

Anything else in the store files.

## Done when

- The example and the tests pass no explicit type argument to a store method.
- The count of `as any` and `@ts-expect-error` in the store files is zero, or each remaining one names a library limitation in a comment (list counts before/after).
- `pnpm typecheck` time within PR10's budget (report it). Postgres 16/17 and SQLite pass. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/EventStore.ts`, the store files, `src/CommandBuilder.ts`, tests, `examples/`.

## Risks and defaults

- If the typed form exceeds the budget on the scaled model, apply `RESULTS.md`'s fallback and say so; DR-03's form stands.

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
