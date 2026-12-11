# PR71: Rules: footprint skipping and the unpinned-filter lint

**PR title:** `feat(rules): footprint skipping and the unpinned-filter lint (V06, second half)`  
**Branch:** `pr/71-rules-2`  
**Todos:** V06 (second half)  
**Depends on:** [PR68](PR68-rules-1.md)  
**Wave:** 14 · **Size:** M (1 d)  
**Unblocks:** [PR73](PR73-replicas-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Use P03's `Footprint` to skip commands that cannot affect a rule, and lint "command C can break rule R and pins no filter over R's sources" before any history is generated.

## Context: what exists today

- PR68 added `src/Rule.ts` and `src/laws/Rules.ts`; PR49 `src/Footprint.ts`. The home-rule check is dropped (A-01).

### Builds on

- **PR68** (V06 (first half)): Rules: always, stable, sometimes over explored histories.

## Todos covered

**This PR's part:** `Footprint.of(rule)` (source tags, read from the fold's sources), skipping, and the lint.

### V06. Rules (`always`, `stable`, `sometimes`) and the static checks

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** V05, P03, Q02, MD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Consumes P03's `Footprint` (A-20); the home-rule check is dropped (A-01). Kind renamed `Rule.always`.
- **Review round 2:** Depends on Q02 (rules over a fold) and MD01 (the `rules` field) (R2A-18, R2C-11).
- **Review round 2:** Lands as two PRs.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V06. Rules: always, stable, sometimes; the static checks

- **Goal:** the declarations of 3.7 and their checking over V05's histories; the static cone of influence and
  the unpinned-filter lint.
- **Files:** new `Rule.ts` in the core package (declarations are pure data), `laws/Rules.ts`. `Footprint` comes
  from P03 (review round 1, A-20), not a `laws/Footprint.ts` of its own.
- **In scope:** `Rule.always`, `Rule.stable`, `Rule.sometimes` over a fold (a query, Q02) with `forEach: <tag>`;
  checking "always" at every reachable history, "stable" across `Orders.downSets` pairs, "sometimes" by first hit;
  `Footprint.of(rule)` and P03's `Footprint.of(command)` (source tags, emitted tags, pinned-filter tags); skip
  commands that cannot affect a rule; lint "command C can break rule R and pins no filter over R's sources". (The
  home-rule check is dropped with C01.)
- **Out of scope:** merge (V07); reporting (V08).
- **Depends on:** V05, P03, Q02.
- **Done when:** the fixture's three rules are checked; the lint fires on the fixture with the pin removed,
  before any history is generated.
- **Size:** L. **Risk:** medium (the footprint is tag-level and therefore conservative; say so in the report).

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above.

**Out (later todos; do not start them):**

Merge (V07); reporting (V08).

## Done when

- The lint fires on the fixture with the pin removed, before any history is generated (test).
- Skipping reduces the explored sequences on the fixture (print before/after counts).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/Footprint.ts`, `src/laws/Rules.ts`, tests.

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
