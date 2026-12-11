# PR87: Alchemy package skeleton (., ./Cloudflare, ./Testing), import lint, weekly canary

**PR title:** `build: the Alchemy package skeleton (., ./Cloudflare, ./Testing), import lint, weekly canary (L04)`  
**Branch:** `pr/87-alchemy-skeleton`  
**Todos:** L04  
**Depends on:** [PR02](PR02-decision-notes.md), [PR84](PR84-store-packages.md)  
**Wave:** 22 · **Size:** S (½ d)  
**Unblocks:** [PR89](PR89-worker-postgres-layer.md), [PR90](PR90-publishable-packages.md), [PR96](PR96-store-schema-gate.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`packages/graph-eventstore-alchemy` exists and builds, is the only place that imports Alchemy, and a weekly CI job on `alchemy@latest` tells within a week when Alchemy breaks it.

## Context: what exists today

- The decision note `docs/decisions/2026-12-deployment-boundary.md` (PR02) and `docs/architecture/alchemy-integration.md` §3.2, §4.1–4.2. `alchemy` is not installed anywhere; DR-16 makes it a dev dependency of this package (and a peer). The version the design was written against is beta.88 (T47's note: it needs `effect ~4.2.0`).
- PR84 made the store packages.

### Builds on

- **PR02** (Q01, PD01, L01): Decision notes: deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01).
- **PR84** (T44a (second half)): Workspace packages -postgres and -sqlite; layout picture.

## Todos covered

### L04. The Alchemy package skeleton, peer range and the canary

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** L01, T44a · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md)
- **Review round 2:** `alchemy` as a dev dependency is decided (DR-16). Entries in 0.1: `.`, `./Cloudflare` (the Worker's Postgres Layer and `serve`), `./Testing`; `./Aws` and `./Objects` arrive with their 0.3 todos (R2C-20).

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### L04. Package skeleton, peer range and the canary

- **Goal:** `packages/graph-eventstore-alchemy` exists, builds, and tells us within a week when Alchemy breaks it.
- **Files:** the package; `internal/alchemy.ts` (the only file importing Alchemy: `Binding`, `Resource`, `Action`,
  `Provider`, `ProviderLayer`, `Stack`, `Output`, `ObjectHost`, `Callbacks`, `RuntimeContext`); a CI workflow.
- **In scope:** entries `.`, `./Cloudflare` (in 0.1: the Worker's Postgres Layer and `serve` only), `./Testing`;
  `./Aws` and `./Objects` arrive with their 0.3 todos; optional peers; the import lint on every other package; a
  weekly job on `alchemy@latest` running type-check and the dev-mode smoke; a `COMPATIBILITY.md` table of tested
  versions.
- **Out of scope:** any construct.
- **Depends on:** L01, T44a; the 4.2.1 upgrade merged. `alchemy` as a dev dependency is decided (DR-16).
- **Done when:** the canary is green on beta.88 and fails visibly when the pinned symbol list changes.
- **Size:** S. **Risk:** medium (the dependency itself).

## Decisions that bind it

- **DR-09** — The deployment boundary: ports and a manifest, never Alchemy in the core, as written in `docs/architecture/alchemy-integration.md` §4.1. (`docs/decisions/README.md` DR-09 (decided 2026-12-11))
- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The L04 body and round-2 entries: `.`, `./Cloudflare` (in 0.1: the Worker's Postgres Layer and `serve` only — empty stubs here, filled by PR89 and PR92), `./Testing`; `internal/alchemy.ts` the only file importing Alchemy; optional peers; the import lint on every other package (a script or oxlint rule failing on `alchemy` imports outside this package); a weekly workflow on `alchemy@latest` running type-check and a dev-mode smoke; `COMPATIBILITY.md` with tested versions.

**Out (later todos; do not start them):**

Any construct (`./Aws`, `./Objects` arrive in 0.3).

## Done when

- The package builds and type-checks pinned to `alchemy` beta.88 (or the latest beta compatible with `effect` 4.2.1; say which); the canary workflow runs on `workflow_dispatch` once green and fails visibly when the pinned symbol list changes (show a scratch run).
- The import lint fails on an `alchemy` import added to the core in a scratch edit.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore-alchemy/` (`package.json`, `src/index.ts`, `src/Cloudflare.ts`, `src/Testing.ts`, `src/internal/alchemy.ts`, `COMPATIBILITY.md`), `.github/workflows/alchemy-canary.yml`, the import-lint script, `pnpm-lock.yaml`.

## Risks and defaults

- Installing `alchemy` is approved (DR-16); name the version in the PR body. If beta.88 needs an `effect` other than 4.2.1, stop and report the conflict.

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
