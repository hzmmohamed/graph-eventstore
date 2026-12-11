# PR61: HTTP with OpenAPI

**PR title:** `feat(api): HTTP with OpenAPI (U02, first half)`  
**Branch:** `pr/61-http-openapi`  
**Todos:** U02 (first half)  
**Depends on:** [PR21](PR21-error-catalogue.md), [PR58](PR58-api-clients.md)  
**Wave:** 10 · **Size:** M (1 d)  
**Unblocks:** [PR92](PR92-serve-worker.md), [PR95](PR95-side-by-side.md), [PR98](PR98-getting-started.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The same `Api` served as plain HTTP with an OpenAPI document: `toHttpApi(api)` on Effect's `HttpApi`, `/openapi.json` generated, a `description` annotation feeding it.

## Context: what exists today

- PR58 finished the RPC group, clients and middleware in `packages/graph-eventstore-api`. Effect 4.2.1 has `effect/http-api` (`HttpApi`, `OpenApi`). PR21's catalogue gives statuses.

### Builds on

- **PR21** (ER01): Error catalogue, generated, with wire mappings.
- **PR58** (U01 (second half)): Typed clients (HTTP, in-process) and request-context middleware.

## Todos covered

**This PR's part:** HTTP with OpenAPI (round-2 note's first PR).

### U02. HTTP with OpenAPI, and MCP tools

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** U01, ER01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (S02)
- **Also (Alchemy amendment):** `openapi.json` is a stack Output; MCP is mounted at a path on the same host
- **Review round 2:** Tools named (R2C-17): MCP through `effect`'s `McpServer`, tested with `McpClient` and `McpTest` (in 4.2.1); `/openapi.json` checked by a snapshot and by one request generated from it, with no new validator dependency. Lands as two PRs (HTTP with OpenAPI; MCP).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### U02 (was S02). HTTP with OpenAPI, and MCP tools

- **Goal:** the same Api for scripts and agents.
- **Files:** `packages/graph-eventstore-api/Http.ts`, `Ai.ts`.
- **In scope:** `toHttpApi(api)` on Effect `HttpApi`; `toToolkit(api)` and `toMcp(api)` on `effect/ai`; a
  `description` annotation feeding all three; a refusal as a tagged JSON result. State the same limits Alchemy
  states (no per-caller tool listing, no approval prompt).
- **Depends on:** U01.
- **Done when:** an MCP client lists and calls `LoanBook`; `/openapi.json` validates.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-10** — Nothing is exposed by default; HTTP status codes come from the error catalogue (`docs/architecture/operations.md` §3). (`docs/decisions/README.md` DR-10 (decided 2026-12-11))
- **DR-14** — The error catalogue's shape in `operations.md` §3 is accepted. (`docs/decisions/README.md` DR-14 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/Http.ts`: one endpoint per exposed command and query; refusals as the catalogue's tagged JSON with its status; `/openapi.json` mounted on the same `HttpApp`. Alchemy amendment: `openapi.json` must be producible as a value (for a stack Output).

**Out (later todos; do not start them):**

MCP (PR62); serving on a Worker (PR92).

## Done when

- `/openapi.json` is checked by a snapshot and by one request generated from it (build the request from the document's path and schema, send it, check the answer), with no new validator dependency.
- Tests call a command and a query over HTTP. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore-api/src/Http.ts`, tests.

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
