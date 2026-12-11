# PR54: Order-independence for query folds

**PR title:** `test(laws): order-independence for query folds (V04)`  
**Branch:** `pr/54-order-independence`  
**Todos:** V04  
**Depends on:** [PR42](PR42-query-fold-engine.md), [PR48](PR48-linear-extensions.md)  
**Wave:** 8 · **Size:** M (1 d)  
**Unblocks:** [PR88](PR88-verify-model.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`Verify.orderIndependent(fold)` for query folds: run a fold over sampled and (to 8 events) all linear extensions and batchings of generated histories; on a difference, reduce to one swap and print the two events and the answer.

## Context: what exists today

- PR42 added `Query`/`Fold`; PR48 added `Orders` with `singleSwap`. The declared-projector half (T36a, 0.3) is out: `projector/ModelTable.ts` and the T36 dependency are 0.3's.

### Builds on

- **PR42** (Q02): Query, Fold (kit form) and the one-shot reference engine.
- **PR48** (V02): Linear extensions: all, sample, singleSwap, downSets.

## Todos covered

**This PR's part:** The query-fold half only (round 1, B-09).

### V04. Order-independence as a user-facing law (query folds first)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** V02, Q02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Query folds in 0.1; the declared-projector half after T36a (0.3), whose creating-event rule decides "by construction" (B-09).
- **Review round 2:** Depends on Q02 for query folds; the body's T36 dependency and `projector/ModelTable.ts` belong to the declared-projector half after T36a (0.3).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V04. Order-independence as a user-facing law

- **Goal:** `Verify.orderIndependent(fold)` for `InMemoryProjector` folds and declared projectors, with the
  one-swap report; and the by-construction class stated in types.
- **Files:** new `laws/OrderIndependence.ts`; reads `InMemoryProjector.ts`, `projector/Intent.ts`,
  `projector/Combine.ts`, `projector/ModelTable.ts` (after T36), `projector/Lookup.ts`.
- **In scope:** run a fold over sampled and (to 8 events) all linear extensions and batchings of generated
  histories; compare answers; on a difference, `Orders.singleSwap` and print the two events and the row;
  footprint-based reduction (3.4, item 2) so independent swaps are skipped; a classification function
  `orderClass(projector)` returning `"by-construction"` (handlers return only `Upsert`, `Delta`, stamped
  `Delete`, read no lookup) or `"searched"` (anything using `Restate`, `Raw`, `Undo`, a lookup, or a reducer).
- **Out of scope:** the query registry's folds (they get the same function when they exist).
- **Depends on:** V02, T36 (without stamped deletes the law fails on `B12` by design; ship with that case marked).
- **Done when:** a deliberately order-dependent fold is caught and reduced to one swap; the fixture's folds pass;
  the reduction's saving is printed (orders run versus orders possible).
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/laws/OrderIndependence.ts` with the function above, footprint-based reduction so independent swaps are skipped, and the saving printed (orders run vs possible). The "by-construction" classification is for projectors (0.3): out.

**Out (later todos; do not start them):**

Declared projectors, `orderClass(projector)` (after T36a, 0.3).

## Done when

- A deliberately order-dependent fold is caught and reduced to one swap; the fixture's folds pass; the saving is printed.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/laws/OrderIndependence.ts`, its test.

## Risks and defaults

- None beyond the body.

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
