# PR58: Typed clients (HTTP, in-process) and request-context middleware

**PR title:** `feat(api): typed clients (HTTP, in-process) and request-context middleware (U01, second half)`  
**Branch:** `pr/58-api-clients`  
**Todos:** U01 (second half)  
**Depends on:** [PR20](PR20-request-context-actor.md), [PR55](PR55-api-rpc-group.md)  
**Wave:** 9 · **Size:** M (1 d)  
**Unblocks:** [PR61](PR61-http-openapi.md), [PR62](PR62-mcp-tools.md), [PR90](PR90-publishable-packages.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Clients for the `Api`: `Api.clientHttp(api, { baseUrl })` and `Api.clientInProcess(api)`, both typed from the declaration, and middleware that builds the request context (the `Actor` and other `.uses` services) per request.

## Context: what exists today

- PR55 created `packages/graph-eventstore-api` with `Api.make`, the RPC group and the `HttpApp`. PR20 introduced `.uses(Tag)` and `Actor`.

### Builds on

- **PR20** (T33): Request context replaces userData; `.uses`; the Actor service.
- **PR55** (U01 (first half)): Api declaration and RPC group (commands and queries); the -api package.

## Todos covered

**This PR's part:** The clients and the middleware (round-2 note's second PR).

### U01. `Api`: an exposed subset of commands and queries, an RPC group and a typed client

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T32–T35, Q05, ER01; DR-10 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md) (S01)
- **Review round 1:** Renamed from S01 (A-14). Takes queries from Q05 from the start (C-19).
- **Also (Alchemy amendment):** `Api` exposes a single `fetch` (Effect `HttpApp`) so one host mounts HTTP, RPC, MCP and sync
- **Review round 2:** Signatures (R2C-17): `Api.make(model, { expose: { commands, queries }, access? })`; `Api.clientHttp(api, { baseUrl })` and `Api.clientInProcess(api)`; one `HttpApp` (`fetch`); a refusal travels as the error catalogue's tagged JSON with the status from ER01. New package `packages/graph-eventstore-api`, scaffolded from the core's `tsconfig` and `tsup` settings. Lands as two PRs: the declaration and RPC group; then the clients and the request-context middleware.
- **Done when (0.1):** a test calls a fixture command and a query through `clientHttp` against the `HttpApp`, and through `clientInProcess`, with the same results; a refusal arrives as its catalogue tag (the body's "web page" is not in 0.1).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### U01 (was S01). `Api`: a typed, exposed subset, and an RPC group with a typed client

- **Goal:** one declaration that names which commands (and later queries) a client may reach, and serves them.
- **Files:** new `packages/graph-eventstore-api/`: `Api.ts`, `Rpc.ts`.
- **In scope:** `Api(name, { commands, expose })`, nothing exposed by default; an Effect `RpcGroup` (a procedure
  per command, with its declared refusals as typed errors); `clientHttp`, `clientInProcess`; request context
  through middleware (T33).
- **Depends on:** T32–T35.
- **Done when:** the example's web page calls `LoanBook` through the generated client with typed refusals.
- **Size:** L. **Risk:** medium (type cost; measure with T04's benchmark).

## Decisions that bind it

- **DR-10** — Nothing is exposed by default; HTTP status codes come from the error catalogue (`docs/architecture/operations.md` §3). (`docs/decisions/README.md` DR-10 (decided 2026-12-11))
- **DR-29** — `Actor` in 0.1 is a `Context.Service` whose value type the application declares (`Actor.Service<A>()`); the pipeline only provides and removes it. I02 (0.2) gives the library's own value. (`docs/decisions/README.md` DR-29 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`clientHttp` over the `HttpApp`, `clientInProcess` calling handlers directly, request-context middleware that provides `.uses` services from the request (a pluggable function; the host adapters come with L13/Alchemy).

**Out (later todos; do not start them):**

OpenAPI and MCP (PR61, PR62); `serve` on a Worker (PR92).

## Done when

- A test calls a fixture command and a query through `clientHttp` against the `HttpApp`, and through `clientInProcess`, with the same results; a refusal arrives as its catalogue tag (the plan's "Done when (0.1)").
- Middleware test: a command using `Actor` gets the value the request supplied. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check (PR05): regenerate the reports and commit the diff
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore-api/src/Client.ts`, `src/Middleware.ts`, tests.

## Risks and defaults

- If PR55 took `{ registry, commands, queries }` instead of a `Model`, switch to `Model` here when PR52 has merged.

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
