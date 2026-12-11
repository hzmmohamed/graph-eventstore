# PR47: Typed query registry

**PR title:** `feat(queries): a typed query registry (Q05)`  
**Branch:** `pr/47-query-registry`  
**Todos:** Q05  
**Depends on:** [PR36](PR36-typed-command-registry.md), [PR39](PR39-requirement-renames.md), [PR42](PR42-query-fold-engine.md)  
**Wave:** 7 · **Size:** M (1 d)  
**Unblocks:** [PR52](PR52-model-make-kit.md), [PR55](PR55-api-rpc-group.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Queries are collected in an immutable typed registry, like commands, so a model and an API can enumerate them with their parameter and answer types.

## Context: what exists today

- `docs/architecture/queries.md` §10. After PR36 the command registry is immutable and typed (follow its pattern); after PR42 `Query` exists.

### Builds on

- **PR36** (T35 (first half), R04): Immutable, typed, registry-bound command registry; `.require` across registries.
- **PR39** (T35 (second half)): "Requirement" everywhere (Requirement.ts, RequirementFailed).
- **PR42** (Q02): Query, Fold (kit form) and the one-shot reference engine.

## Todos covered

### Q05. A typed query registry

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** Q02, T35 · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §10
- **Review round 2:** A typed registry only in 0.1; merging with modules is R07, later (R2C-20).

**Detailed body:**

From `docs/architecture/queries.md`, §10 (copied; if the file has changed since, the file wins):

#### 10. The registry of queries

`queries.add(q)` builds a typed registry, as T35 does for commands (Q05, milestone 0.1: a typed registry only).
Later, if modules land, modules contribute queries and R07's merge covers both. The surfaces (U01, U02) take exposed queries from it from the start. A query's **fingerprint** (its
sources' shape and its fold's declared version) is in the deployment manifest (L02), so a changed fold is a
visible change and, under a materialisation policy, a replay.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

§10 within the round-2 note: a typed registry only (merging with modules is R07, later); `ParamsOf`, `AnswerOf` helpers; duplicate names are a type and construction error.

**Out (later todos; do not start them):**

Module merging (R07); exposing queries (U01).

## Done when

- Type tests extract a query's params and answer types; a duplicate does not compile.
- API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

new `src/QueryRegistry.ts`, tests, `src/index.ts`.

## Risks and defaults

- Share the registry machinery with `CommandRegistry` only if it is a small extraction; otherwise duplicate the pattern and leave a note.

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
