# PR73: Replicas: k memory stores, partition, convergence

**PR title:** `feat(laws): replicas — k memory stores, partition, convergence (V07, first half)`  
**Branch:** `pr/73-replicas-1`  
**Todos:** V07 (first half)  
**Depends on:** [PR50](PR50-pending-chains.md), [PR71](PR71-rules-2.md)  
**Wave:** 15 · **Size:** M+ (1½ d)  
**Unblocks:** [PR76](PR76-rules-under-merge.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

In-memory replicas for the rule checker: `k` memory stores, commands placed on replicas, sync steps moving downward-closed sets through `insertReplicatedEvent` (no transport), one partition by default, children-before-parents delivery parking and later applying, and convergence after quiescence.

## Context: what exists today

- PR50 finished the shared replication and pending-chain functions; PR71 the rules with footprints. `src/PendingChains.ts`, `src/Replication.ts`.

### Builds on

- **PR50** (T19 (second half)): Shared pending-chain builder and isPending.
- **PR71** (V06 (second half)): Rules: footprint skipping and the unpinned-filter lint.

## Todos covered

**This PR's part:** Replicas, partition, convergence (R6). Classification under merge is PR76.

### V07. Replicas and rules under merge (in-memory replicas)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** V06, T19 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** In-memory replicas through `insertReplicatedEvent`, no transport (C-05); the sync-path variant is V11.
- **Review round 2:** Lands as two PRs.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V07. Replicas and rules under merge

- **Goal:** the under-merge rule and the replica half of convergence: classify each rule as *holds under merge* or
  *needs coordination*.
- **Files:** new `laws/Replicas.ts`; reads `SyncServer.ts` (`insertReplicatedEvent` path near 363),
  `Replicator.ts`, `PendingChains.ts`.
- **In scope:** `k` memory stores; commands placed on replicas; sync steps moving downward-closed sets; one
  partition by default; children-before-parents delivery asserted to park and later apply; after quiescence all
  replicas equal (R6) and each rule re-checked (R4); `merge: "required" | "coordinated"` on a rule and
  `offline: true | false` on a command, with the test failing only on a contradiction (a `required` rule
  broken, or a `coordinated` rule breakable by commands that are all `offline: true`); the two-branch
  counterexample.
- **Out of scope:** clock skew; more than one partition by default; the real transport.
- **Depends on:** V06, T19 (in-memory replicas through `insertReplicatedEvent`; review round 1, C-05). The variant
  through the real sync path is V11 (0.2, after T12).
- **Done when:** on the fixture, `OneOpenLoanPerBook` is reported as needing coordination with the counterexample
  of 3.5, and `AReturnedLoanStaysReturned` as holding under merge.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/laws/Replicas.ts` with the part above.

**Out (later todos; do not start them):**

Rule classification and the counterexample (PR76); the real sync path (V11, 0.2); clock skew.

## Done when

- After quiescence all replicas are equal on the fixture across sampled schedules; children-before-parents delivery parks then applies (test).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/laws/Replicas.ts`, its test.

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
