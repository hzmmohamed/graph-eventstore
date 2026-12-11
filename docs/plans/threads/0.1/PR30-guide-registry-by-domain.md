# PR30: Guide: one file per domain

**PR title:** `docs: guide — one file per domain on today's API (R03)`  
**Branch:** `pr/30-guide-registry-by-domain`  
**Todos:** R03  
**Depends on:** [PR26](PR26-domain-map-lint.md)  
**Wave:** 5 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Show applications how to split a large registry and command file by domain now, with no library change, using the library example split into files.

## Context: what exists today

- `examples/library-loans.ts` (one file); `examples.tsconfig.json` type-checks `examples/`. After PR26 the domain map (`domainMap`, `toMermaid`) exists; after PR14/PR15 the chain API and `domain` label are final for 0.1.
- No `docs/guides/` folder in the package yet.

### Builds on

- **PR26** (R01, R02): Domain map and domain lint with baseline.

## Todos covered

### R03. Guide: one file per domain on today's API

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** R01 · **detail** [`architecture/composable-registries.md`](../../../architecture/composable-registries.md)

**Detailed body:**

From `docs/architecture/composable-registries.md` (copied):

#### R03. Guide: one file per domain on today's API

- **Goal:** applications can split a large registry and command file now, with no library change.
- **Files:** new `packages/graph-eventstore/docs/guides/registry-by-domain.md`; `examples/library-loans.ts` split
  into `examples/library/{catalog,lending,commands-lending,registry}.ts` as the worked example;
  `examples.tsconfig.json` if paths change.
- **In scope:** continuing a chain across files (`export const withLending = withCatalog.add(…)`); that the order
  of files is a valid order of tags; where seam events go; command files registering into one
  `CommandRegistry`; that this changes nothing for the type checker (cite section 4); how R01's map picks the
  order and finds the seams.
- **Out of scope:** modules (R06).
- **Depends on:** nothing; better after R01 (the guide can show the map).
- **Done when:** the split example type-checks and runs; the guide is linked from the README.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The R03 body: `packages/graph-eventstore/docs/guides/registry-by-domain.md`; split the example into `examples/library/{catalog,lending,commands-lending,registry}.ts` (keep `examples/library-loans.ts` as the runnable entry importing them, or replace it and update every reference); the guide shows the domain map's diagram.

**Out (later todos; do not start them):**

Modules (R06, later).

## Done when

- The split example type-checks (`examples.tsconfig.json`) and runs (`tsx`).
- The guide is linked from the package README; the conformance fixture (PR19) still imports the registry from its new place.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore/docs/guides/registry-by-domain.md`, `examples/library/*`, `examples/library-loans.ts`, `examples.tsconfig.json`, `README.md`, `src/test/conformance/libraryRegistry.ts`.

## Risks and defaults

- "Section 4" in the body means `composable-registries.md` §4; cite it by file.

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
