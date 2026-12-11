# PR49: Footprint from the command registry (own watch-shape type)

**PR title:** `feat(commands): Footprint from the command registry — watch shapes and free tags (P03)`  
**Branch:** `pr/49-footprint`  
**Todos:** P03  
**Depends on:** [PR36](PR36-typed-command-registry.md), [PR39](PR39-requirement-renames.md), [PR43](PR43-history-generator-realise.md)  
**Wave:** 7 · **Size:** M (1 d)  
**Unblocks:** [PR68](PR68-rules-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Derive, without new declarations, each command's footprint: the shapes of the filters it pins (watch shapes), the tags it reads and emits, and the registry's free tags (tags no command pins). V06's lint and later placement read it.

## Context: what exists today

- After PR36/PR39 the command registry is typed and requirements are named; PR43's history generator provides generated inputs for probing.
- P03's body (copied below) mentions P19's reach and law:placement-12; in 0.1 define the watch-shape type here and leave the placement law out (round-2 note: P02 extends it later).

### Builds on

- **PR36** (T35 (first half), R04): Immutable, typed, registry-bound command registry; `.require` across registries.
- **PR39** (T35 (second half)): "Requirement" everywhere (Requirement.ts, RequirementFailed).
- **PR43** (V01 (second half)): History generator: realise, path agreement, discard rate, shrinking.

## Todos covered

### P03. `Footprint`: watch shapes and free tags from the command registry (the one owner)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T35, V01 · **detail** [`architecture/dynamic-placement.md`](../../../architecture/dynamic-placement.md)
- **Review round 1:** Moved to 0.1 because V06's lint needs it; it replaces V06's planned `laws/Footprint.ts` (A-20).
- **Review round 2:** Defines the watch-shape type it needs itself; P02 extends it with role paths and refinements later (R2A-27).

**Detailed body:**

From `docs/architecture/dynamic-placement.md` (copied):

#### P03. `Footprint`: watch shapes from the command registry

- **Goal:** the watch-shape set and the free-tag list, derived without declarations; with P19's reach, one
  footprint record per command. **The one owner of `Footprint`** (review round 1, A-20): V06 consumes it, storage
  classes read the free-tag list from it. Milestone 0.1, because V06's static lint needs it.
- **Files:** new `src/Footprint.ts`; reads `src/CommandRegistry.ts`, `src/CommandBuilder.ts`, `src/Requirement.ts`;
  replaces V06's planned `laws/Footprint.ts`.
- **In scope:** probing filter functions with generated inputs; a recorder layer that logs shapes at
  `captureContext`; `Footprint.shapes(registry)`, `Footprint.freeTags(registry)`; a printed report; law:placement-12 as a
  static check.
- **Out of scope:** `resolvedFilters` that need a populated store (use the recorder for those).
- **Depends on:** T35 (typed command registry), V01 (generated inputs). **Parallel with:** P02.
- **Done when:** the library fixture's shapes are listed and stable across runs; a command pinning a tag removes it
  from the free list.
- **Size:** M. **Risk:** medium (filters are opaque functions; probing can miss a branch, hence the recorder).

## Decisions that bind it

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/Footprint.ts`: probing each command's filter functions with generated inputs; a recorder layer logging shapes at `captureContext`; `Footprint.of(command)`, `Footprint.shapes(registry)`, `Footprint.freeTags(registry)`; a printed report. The watch-shape type is defined here.

**Out (later todos; do not start them):**

`resolvedFilters` needing a populated store (use the recorder); role-path refinement (P02); placement laws.

## Done when

- The library fixture's shapes are listed and stable across runs (snapshot); a command pinning a tag removes it from the free list.
- API report and changeset updated if exported.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

new `src/Footprint.ts`, tests.

## Risks and defaults

- Probing can miss a branch: say so in the report output; the recorder is the backstop.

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
