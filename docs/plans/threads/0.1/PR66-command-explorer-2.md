# PR66: Command explorer: outcomes table and seeded walks

**PR title:** `feat(laws): command explorer — outcomes table and seeded walks (V05, second half)`  
**Branch:** `pr/66-command-explorer-2`  
**Todos:** V05 (second half)  
**Depends on:** [PR64](PR64-command-explorer-1.md)  
**Wave:** 12 · **Size:** M (1 d)  
**Unblocks:** [PR68](PR68-rules-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Finish the command explorer: an outcomes table (each command's events and each declared refusal with the shortest sequence that reaches it, so an unreachable refusal is visible) printed by `Explore.report`, and seeded random walks for depths beyond exhaustive search.

## Context: what exists today

- PR64 added `src/laws/Explore.ts` with plans, staleness and outcomes.

### Builds on

- **PR64** (V05 (first half)): Command explorer: plans, staleness, outcomes.

## Todos covered

**This PR's part:** The outcomes table, `Explore.report` and seeded walks.

### V05. Command explorer with stale snapshots

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T21, T32, T34, T35 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 2:** Lands as two PRs.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V05. Command explorer with stale snapshots

- **Goal:** every sequence of up to `depth` commands, each decided against a snapshot up to `staleness` back, on
  the memory store; the reachable histories for the always, stable and sometimes rules.
- **Read first:** this document 3.3 (G2), 3.4; module-map `02`.
- **Files:** new `laws/Explore.ts`; reads `CommandBuilder.ts` (execution pipeline), `ContextReads.ts`,
  `FineGrainedContext.ts`, `GraphEventStoreClientMemory.ts`, `FilterMatch.ts`.
- **In scope:** command plans (3.3); event-id inputs drawn from the store by tag; command-fixed logical time;
  staleness by capturing the context at an earlier position and appending with `validatedAgainst`; outcomes
  `Accepted`, `Refused` (with all violations), `Conflict`; visited states keyed by the hash of the sorted ids;
  independence of two commands via `filterMatcher` to skip redundant orders; `budget`, `truncated`, and an
  *outcomes* table (each command's events and each declared refusal with the shortest sequence that reaches it,
  as `Explore.report` prints) so an unreachable refusal is visible; seeded walks.
- **Out of scope:** replicas (V07); rules (V06).
- **Depends on:** T21 (`B3`: the memory store's lock check must be inside the write, or every stale-snapshot run
  is meaningless), T32 (a command returns its ids), T34 (all violations), T35 (typed registry to enumerate).
- **Done when:** on the library fixture, two `LoanBook` commands for one book against the same snapshot yield
  one `Accepted` and one `Conflict`; removing the pinned filter from the precondition yields two `Accepted`.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above.

**Out (later todos; do not start them):**

Rules (V06).

## Done when

- On the library fixture, the report lists every command's events and every declared refusal with its shortest reaching sequence; a refusal made unreachable in a scratch edit shows as unreachable (test).
- A seeded walk is reproducible from its seed (test).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/laws/Explore.ts`, its test.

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
