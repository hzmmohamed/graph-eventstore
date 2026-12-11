# PR95: The same domain in Alchemy's package and here, side by side

**PR title:** `docs: the same domain in Alchemy's package and here, side by side (DOC02)`  
**Branch:** `pr/95-side-by-side`  
**Todos:** DOC02  
**Depends on:** [PR61](PR61-http-openapi.md), [PR62](PR62-mcp-tools.md), [PR91](PR91-shrinking-stories.md)  
**Wave:** 25 · **Size:** M+ (1½ d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

One documentation page shows the same small domain written with Alchemy's domain package and with this library, side by side, both type-checked, with an honest comparison of what each verifies.

## Context: what exists today

- `docs/architecture/release.md` §5 and `docs/evaluation/2026-12-10-alchemy-domain-comparison.md`. PR91's `Verify.model`; PR61/PR62's surfaces; PR22's docs site type-checks examples. DR-16 makes `alchemy` and `@alchemy.run/domain` dev dependencies.

### Builds on

- **PR61** (U02 (first half)): HTTP with OpenAPI.
- **PR62** (U02 (second half)): MCP tools (McpServer; tested with McpClient and McpTest).
- **PR91** (V08 (second half)): Shrinking, Story, Mermaid counterexample.

## Todos covered

### DOC02. The same domain in Alchemy's package and in this library, side by side

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** V08, U02 · **detail** [`architecture/release.md`](../../../architecture/release.md) §5
- **Review round 2:** `alchemy` and `@alchemy.run/domain` are dev dependencies (DR-16).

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

- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

A docs page with two example folders (`examples/side-by-side/alchemy/` and `examples/side-by-side/graph-eventstore/`) implementing the library fixture's loans (or the comparison's domain), both type-checked in CI; the page states what each checks (Alchemy's prover vs this library's explorer and rules) without claims the examples do not show.

**Out (later todos; do not start them):**

V10 (the prover spike, later).

## Done when

- Both example folders type-check and their tests run in CI; the page builds in the docs site.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

the docs site page, `examples/side-by-side/`, CI workflow.

## Risks and defaults

- Installing `@alchemy.run/domain` is approved (DR-16); `z3-solver` is not (DR-64 is for V10): if Alchemy's domain package needs it to run, show the Alchemy side type-checked only and say so on the page.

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
