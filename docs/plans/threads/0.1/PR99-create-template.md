# PR99: The create-graph-eventstore template

**PR title:** `feat: the create-graph-eventstore template (DOC03, second half)`  
**Branch:** `pr/99-create-template`  
**Todos:** DOC03 (second half)  
**Depends on:** [PR90](PR90-publishable-packages.md), [PR98](PR98-getting-started.md), [PR112](PR112-example-docs-rewrite.md)  
**Wave:** 31 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`npm create graph-eventstore` scaffolds a project equal to the getting-started guide's end state, and CI proves the scaffolded project installs, tests and type-checks.

## Context: what exists today

- PR98's guide pages and their tested code; PR90's publishable packages. `create-graph-eventstore` is one of the names the owner reserves (OA-2); publishing it is REL03's workflow.

### Builds on

- **PR112** (AE11): The example, the side-by-side, the docs site and the README in the new shape (the template starts from it, DR-72).
- **PR90** (T47): Publishable packages (core, -postgres, -sqlite, -api, -testing, -alchemy, json-logic-effect).
- **PR98** (DOC03 (first half)): Getting started: one tested page per step, "Deploying" included.

## Todos covered

**This PR's part:** The template package.

### DOC03. Getting started, one tested page per step, and the `create-graph-eventstore` template

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** U02, L13, V08, T47, DOC01, DEP01 · **detail** [`architecture/release.md`](../../../architecture/release.md) §5–6
- **Also (Alchemy amendment):** The guide gains "Deploying": with Alchemy (two stacks of section 3) and without (the `Config` table and the CLI)
- **Review round 2:** Owns the "Deploying" page (R2C-26). Lands as two PRs: the tested pages; then the `create-graph-eventstore` template.

**Detailed body:**

From `docs/architecture/release.md`, §5, §6 (copied; if the file has changed since, the file wins):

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

#### 6. From `npm install` to deployed (the 0.1 path)

```
npm create graph-eventstore@latest my-app      # DOC03's template: a domain, a command, a query, a test, an Api, a stack
cd my-app
npm test                                        # Verify.model on the memory store
npm run dev                                     # alchemy dev: the Worker in workerd and a local Postgres
npm run deploy                                  # alchemy deploy: a Cloudflare Worker over Neon Postgres, schema applied by Graph.StoreSchema
```

What each step needs: the template (DOC03 ships it as `create-graph-eventstore`, a small package); `Verify`
(V08); the `Api` and `serve` (U01, U02, L13); the Worker's Postgres Layer and the schema resource (L05a, L07);
the manifest and gate (L02, L07); proven once by deploying, smoke-testing and destroying it (DEP01). Without
Alchemy, the same path is four CLI commands against any Postgres (L16, 0.3). AWS (RDS and a function) is a later
target (L05b, L06).

## Decisions that bind it

- **DR-12** — MIT licence, copyright held by Hazem Fahmi personally; npm names reserved by the owner from their account (owner action OA-2). (`docs/decisions/README.md` DR-12 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`packages/create-graph-eventstore/` (a small `bin` that copies a template folder and rewrites the package name), the template built from the guide's final code, a CI job that runs the creator into a temp folder, installs the local packed tarballs and runs the template's tests.

**Out (later todos; do not start them):**

Publishing (REL03 workflow does it once names are reserved).

## Done when

- The CI job scaffolds, installs (from packed tarballs) and passes the template's tests and type-check.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/create-graph-eventstore/`, CI workflow, `.changeset/config.json`.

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
