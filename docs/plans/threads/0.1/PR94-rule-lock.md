# PR94: Rule lock and require

**PR title:** `feat(testing): rule lock and require (V09)`  
**Branch:** `pr/94-rule-lock`  
**Todos:** V09  
**Depends on:** [PR91](PR91-shrinking-stories.md)  
**Wave:** 25 · **Size:** S (½ d)  
**Unblocks:** [PR96](PR96-store-schema-gate.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

A rule cannot be deleted, weakened or silently downgraded: a lock file per model records each rule's name, kind, footprint, merge class and source text, and `Verify.model` fails on a missing rule, a narrower footprint, a changed class or changed text; `require: { byConstruction, underMerge }` pins expectations.

## Context: what exists today

- PR91 finished `Verify.model` with shrinking and stories in `graph-eventstore-testing`.

### Builds on

- **PR91** (V08 (second half)): Shrinking, Story, Mermaid counterexample.

## Todos covered

### V09. Rule lock and `require`

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** V08 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (Alchemy amendment):** The rule lock's hash is a `Graph.gate` input; `UPDATE_VERIFY_LOCK` is refused when `ALCHEMY_PHASE` is set by CI

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V09. Rule lock and `require`

- **Goal:** a rule cannot be deleted, weakened or silently downgraded.
- **Files:** `laws/Lock.ts`.
- **In scope:** a lock file per model holding each rule's name, kind, footprint, `merge` class and source text;
  failure on a missing rule, a narrower footprint, a changed class or changed text; `UPDATE_VERIFY_LOCK=1`
  outside `CI` only; `require: { byConstruction: [...], underMerge: [...] }`.
- **Out of scope:** semantic comparison of predicates (Alchemy uses the solver for it).
- **Depends on:** V08.
- **Done when:** weakening a fixture rule fails the test with the rule named.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`laws/Lock.ts`; `UPDATE_VERIFY_LOCK=1` updates the lock outside CI only, and is refused when `CI` or `ALCHEMY_PHASE` is set (Alchemy amendment); the lock's hash is exposed for `Graph.gate`.

**Out (later todos; do not start them):**

Semantic comparison of predicates.

## Done when

- Weakening a fixture rule fails the test with the rule named; `UPDATE_VERIFY_LOCK=1` with `CI=1` is refused (tests).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore-testing/src/laws/Lock.ts`, the fixture's lock file, tests.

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
