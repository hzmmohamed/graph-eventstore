# PR88: Verify.model: composition, report, snapshot test

**PR title:** `feat(testing): Verify.model — composition, the report, snapshot test (V08, first half)`  
**Branch:** `pr/88-verify-model`  
**Todos:** V08 (first half)  
**Depends on:** [PR52](PR52-model-make-kit.md), [PR54](PR54-order-independence.md), [PR74](PR74-store-laws-3.md), [PR76](PR76-rules-under-merge.md), [PR86](PR86-testing-package.md)  
**Wave:** 23 · **Size:** M+ (1½ d)  
**Unblocks:** [PR91](PR91-shrinking-stories.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

One call, `Verify.model(model, options)`, composes the store laws, order-independence, the explorer, rules and replicas, and prints the report with its sections; a pass means the whole check was done. Shrinking and stories are PR91.

## Context: what exists today

- `graph-eventstore-testing` (PR86) holds the laws; PR52's `Model`; PR54 order-independence; PR74 the last store laws; PR76 rules under merge.

### Builds on

- **PR52** (MD01): Model.make and Model.kit.
- **PR54** (V04): Order-independence for query folds.
- **PR74** (V03 (part 3)): Store laws: positions and evolution.
- **PR76** (V07 (second half)): Rules under merge: classification and the counterexample.
- **PR86** (T46): The testing package (laws move from src/laws/).

## Todos covered

**This PR's part:** `Verify.model` composing V03–V07; the report sections *By construction*, *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*, *Not done*; `allow: { truncated }`; a machine-readable summary the gate reads (Alchemy amendment).

### V08. `Verify.model`: one call, the report, shrinking, stories

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** V07, T46, MD01, V03, V04 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Done when: a snapshot test of the report on the fixture (C-19).
- **Also (Alchemy amendment):** `Verify.model` emits a machine-readable summary the gate reads
- **Review round 2:** `Verify`, `Story` and the lock live in the testing package (T46); V01–V07's `laws/` live in the core's `src/laws/` until T46 moves them (R2C-11).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V08. `Verify.model`: one call, the report, shrinking, stories

- **Goal:** the single test of 3.7 and the report of 3.5.
- **Files:** new `Verify.ts`, `laws/Report.ts`, `laws/Shrink.ts`, `Story.ts` in the testing package.
- **In scope:** `Verify.model(model, options)` composing V03–V07; the report sections *By construction*,
  *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*, *Not done*; a pass means the whole
  check was done, with `allow: { truncated }`; shrinking by descendant-closed removal and the order of 3.5; a
  minimal `Story` (given a chain, when a command, then events or a refusal, strict about unasserted events) and
  every counterexample rendered as one; a Mermaid rendering of the counterexample DAG.
- **Out of scope:** clocks, stubs and the rest of Alchemy's `Story`.
- **Depends on:** V07.
- **Done when:** a snapshot test of the report on the fixture passes (review round 1, C-19); a counterexample's
  story, pasted into a test, fails the same way.
- **Size:** L. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`Verify.ts` and `laws/Report.ts` in the testing package, with the part above.

**Out (later todos; do not start them):**

Shrinking, `Story`, Mermaid (PR91); the lock (PR94).

## Done when

- A snapshot test of the report on the fixture passes (round 1, C-19); the machine-readable summary is a `Schema` value and is snapshot-tested too.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore-testing/src/Verify.ts`, `src/laws/Report.ts`, tests.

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
