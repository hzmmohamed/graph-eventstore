# PR85: Leftover sweep: no application names in source

**PR title:** `chore: leftover sweep — no application names in source (T48a)`  
**Branch:** `pr/85-leftover-sweep`  
**Todos:** T48a  
**Depends on:** [PR84](PR84-store-packages.md)  
**Wave:** 22 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Remove RouteLab and other application names, paths, deployment facts and plan references from source comments and identifiers, now that files are in their 0.1 places.

## Context: what exists today

- After PR84 the stores are packages. `docs/architecture/module-analysis.md` §4 lists the comments; the T48 body gives the grep.

### Builds on

- **PR84** (T44a (second half)): Workspace packages -postgres and -sqlite; layout picture.

## Todos covered

**This PR's part:** The code half of T48 (round 1: the documentation half is DOC01–DOC03): comments and identifiers in `packages/*/src`, the dated incident comments collected in `packages/graph-eventstore/docs/history/incidents.md`.

### T48a. The leftover sweep: no application names in source

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T44a · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (T48)
- **Review round 1:** Split (C-19); the documentation half is DOC01–DOC03.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T48. Documentation and the leftover sweep

- **Goal:** a stranger can read the packages; no application name outside history.
- **Read first:** analysis section 4.
- **Files:** `README.md` of each package (the core README rewritten: the model and its limits; the corrected
  claims about stores and commands; a snippet that compiles; "preconditions"); `examples/library-loans.ts` (no `as
  any`; add a return, a query with `InMemoryProjector`, and a precondition refusal); `CHANGELOG.md`; doc comments
  in every public module, rewritten as API documentation; new
  `packages/graph-eventstore/docs/history/incidents.md` collecting each dated incident comment with the rule it
  produced; the comments listed in analysis section 4 (application event names, application paths, deployment
  facts, plan references).
- **In scope:** comments and documents only. Replace application examples with the library-loans domain.
- **Depends on:** T44, T45 (so the sweep runs once over files in their final place).
- **Done when:** `grep -rniE "routelab|observer|gql-api|networkmodel|tripcreated|useraccountcreated|mmkv|hermes|lambda"
  packages/*/src --include=*.ts` matches nothing outside test fixtures named for the purpose; the example is
  type-checked in CI.
- **Size:** L. **Risk:** low.

## Decisions that bind it

- **DR-17** — RouteLab's domain stays out of this repository: tests use the synthetic shipping-company model (`docs/architecture/target-api.md`); any canary against RouteLab runs in RouteLab's repository. (`docs/decisions/README.md` DR-17 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above.

**Out (later todos; do not start them):**

READMEs and guides (DOC03); behaviour changes.

## Done when

- `grep -rniE "routelab|observer|gql-api|networkmodel|tripcreated|useraccountcreated|mmkv|hermes|lambda" packages/*/src --include=*.ts` matches nothing outside test fixtures named for the purpose (list any kept match and why).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/*/src/**`, `packages/graph-eventstore/docs/history/incidents.md`.

## Risks and defaults

- "lambda" may match legitimate words (e.g. a function parameter); keep those and list them.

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
