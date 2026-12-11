# PR92: serve: one fetch for HTTP, RPC and MCP on a Worker

**PR title:** `feat(alchemy): serve — one fetch for HTTP, RPC and MCP on a Worker (L13)`  
**Branch:** `pr/92-serve-worker`  
**Todos:** L13  
**Depends on:** [PR20](PR20-request-context-actor.md), [PR61](PR61-http-openapi.md), [PR62](PR62-mcp-tools.md), [PR89](PR89-worker-postgres-layer.md)  
**Wave:** 24 · **Size:** M (1 d)  
**Unblocks:** [PR97](PR97-deploy-smoke.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`serve` mounts the generated surfaces (HTTP with OpenAPI, RPC, MCP) on a Cloudflare Worker with one call, building the request context from the host and carrying the commit token in a header.

## Context: what exists today

- PR89's Worker Postgres Layer; PR61/PR62's HTTP and MCP; PR58's clients and middleware; PR20's `Actor`.

### Builds on

- **PR20** (T33): Request context replaces userData; `.uses`; the Actor service.
- **PR61** (U02 (first half)): HTTP with OpenAPI.
- **PR62** (U02 (second half)): MCP tools (McpServer; tested with McpClient and McpTest).
- **PR89** (L05a): The Postgres store as a Layer in a Cloudflare Worker (Hyperdrive path).

## Todos covered

### L13. `serve`: one `fetch` for HTTP, RPC and MCP

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** U01, U02, T33, L05a · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md)
- **Review round 1:** Sync joins in 0.2.
- **Done when (0.1):** under `alchemy dev`, the generated HTTP client and an MCP client reach the same Worker and run the same command and query; the CLI and a device join in 0.2.
- **Review round 2:** The 0.1 host is the Worker (L05a); the Lambda host is 0.3.

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### L13. `serve`: one `fetch` for HTTP, RPC, MCP and sync

- **Goal:** the generated surfaces mounted on a Worker or a Lambda function with one call.
- **Files:** `Aws.ts`, `Cloudflare.ts`; uses U01–U03.
- **In scope:** request context from each host; the commit-token header; in-account typed clients over a service
  binding or function invoke.
- **Depends on:** U01, U02, T33.
- **Done when (0.1):** under `alchemy dev`, the generated HTTP client and an MCP client (`effect`'s `McpClient`)
  reach the same Worker and run the same command and query. The CLI (U03) and a device (sync) join in 0.2; the
  Lambda host in 0.3.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-10** — Nothing is exposed by default; HTTP status codes come from the error catalogue (`docs/architecture/operations.md` §3). (`docs/decisions/README.md` DR-10 (decided 2026-12-11))
- **DR-29** — `Actor` in 0.1 is a `Context.Service` whose value type the application declares (`Actor.Service<A>()`); the pipeline only provides and removes it. I02 (0.2) gives the library's own value. (`docs/decisions/README.md` DR-29 (decided 2026-12-11))
- **DR-16** — `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only. (`docs/decisions/README.md` DR-16 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`serve` in `src/Cloudflare.ts`: one `fetch` for HTTP, RPC and MCP; request context from the Worker request (the Worker `fetch` adapter named by T33's amendment); the commit-token header; the example Worker uses it.

**Out (later todos; do not start them):**

Sync (0.2), the CLI (U03), the Lambda host (0.3).

## Done when

- Under `alchemy dev`, the generated HTTP client and an MCP client (`McpClient`) reach the same Worker and run the same command and query (paste the run).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`packages/graph-eventstore-alchemy/src/Cloudflare.ts`, `examples/company/`, tests.

## Risks and defaults

- Same `wrangler`/Miniflare note as PR89.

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
