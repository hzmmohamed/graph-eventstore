# PR22: Docs site skeleton

**PR title:** `docs: docs site skeleton — reference from the API reports, examples type-checked (DOC01)`  
**Branch:** `pr/22-docs-site`  
**Todos:** DOC01  
**Depends on:** [PR05](PR05-api-report.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** [PR98](PR98-getting-started.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Stand up the documentation site: a skeleton whose reference section is generated from the API reports and whose code examples are type-checked in CI.

## Context: what exists today

- `docs/architecture/release.md` §5 is the design. PR05 checked in `api/*.api.md`. `packages/graph-eventstore/docs/` holds `concepts/` and `history/` (prose from the old monorepo); `examples.tsconfig.json` type-checks `examples/` and `src/` (no CI uses it yet).
- The "Deploying" page belongs to DOC03 (PR98), not here.

### Builds on

- **PR05** (T49): API report per package and its CI check.

## Todos covered

### DOC01. Docs site skeleton: reference from the API reports, examples type-checked

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T49 · **detail** [`architecture/release.md`](../../../architecture/release.md) §5
- **Review round 2:** The "Deploying" page is DOC03's (one owner, R2C-26).

**Detailed body:**

From `docs/architecture/release.md`, §5 (copied; if the file has changed since, the file wins):

#### 5. Documentation (DOC01–DOC04)

A static docs site in the repository (`docs-site/`), built in CI, with:

- **Getting started** (DOC03), one page per step and each page a test: install; define a domain; a command with a
  requirement; a query; test with `Verify.model`; serve the `Api`; deploy. The pages' code is type-checked and
  run in CI, so the guide cannot rot.
- **Why entity-less**: the model, what the DAG buys and what it costs, honestly ("checked, not proved").
- **The same domain in both** (DOC02): the library fixture written in Alchemy's domain package and in this
  library, side by side, with both verification reports (Alchemy's domain package is a dev dependency, DR-16).
- **Reference**: generated from the API reports (T49) and doc comments; the error catalogue; the id format and
  sync protocol specs.
- **Guides**: registry by domain (R03); offline answers and request events (UI02); deploying with Alchemy (DOC03
  owns the "Deploying" page; the path without Alchemy joins it with L16 in 0.3); cost per target (DOC04, 0.3).
- **Developer tools** (DX01, 0.3): `graph-eventstore inspect` renders a query's sources, the events it folded and
  a counterexample DAG from `Verify` (V08's Mermaid output), and the footprint report.

`docs/architecture/module-restructure.html` is the one visual of the package layout; the plan links it and T44a's
pull request updates it.

## Decisions that bind it

- **DR-11** — 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges as written in `release.md`. (`docs/decisions/README.md` DR-11 (decided 2026-12-11); `docs/architecture/release.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Per `release.md` §5: choose the site tool §5 names (if it names none, use a static generator that needs no server, e.g. VitePress, and say so), a reference section generated from `api/*.api.md`, a type-check step for every code block marked as an example (extract to files and run `tsgo` with `examples.tsconfig.json`), the site build in CI (no deploy).

**Out (later todos; do not start them):**

Getting-started pages and "Deploying" (DOC03); the side-by-side page (DOC02); hosting.

## Done when

- `pnpm docs:build` builds the site locally and in CI; the reference pages exist for each package.
- A broken example in a scratch edit fails the type-check step (show it).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`docs-site/` (or the folder §5 names), root `package.json` scripts, CI workflow.

## Risks and defaults

- New dev dependency (the site generator): name it in the PR body. Keep the site out of the published packages.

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
