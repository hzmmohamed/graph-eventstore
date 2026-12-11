# PR20: Request context replaces userData; `.uses`; the Actor service

**PR title:** `feat(commands): request context replaces userData; .uses(Tag); the Actor service (T33)`  
**Branch:** `pr/20-request-context-actor`  
**Todos:** T33  
**Depends on:** [PR09](PR09-command-returns-ids.md)  
**Wave:** 3 · **Size:** M (1 d)  
**Unblocks:** [PR27](PR27-command-execution.md), [PR58](PR58-api-clients.md), [PR92](PR92-serve-worker.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Remove RouteLab's auth shape (`userData`) from the command pipeline. A command declares the services it needs with `.uses(Tag)` and reads them with `yield* Tag`; `execute(input)` takes one argument; the library ships an `Actor` service whose value type the application declares.

## Context: what exists today

- `src/CommandBuilder.ts`: `execute(payload, userData)` near 622, `withUserData`, the `SchemaError` mapping near 883-892. `defineUserScopedPrecondition` and its builder types are in `src/CmdRegistry.ts` (the body says `DomainPrecondition.ts`; verify — grep shows `CmdRegistry.ts`). `src/test/CommandBuilder.test.ts` uses `withUserData`.
- PR09 made `execute` return `{ ids, namedIds, insertedIds, position }`.

### Builds on

- **PR09** (T32): A command returns what it created; emits checked (sequence-number token until T27a).

## Todos covered

### T33. Request context replaces `userData`; the `Actor` service

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T32; DR-29 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Services a command needs are declared with `.uses(Tag)`, not `.requires` (A-05); the test service is `Actor`, not `CurrentActor` (A-06).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Also (Alchemy amendment):** The request context is built by host middleware: name the two adapters (Lambda function URL, Worker `fetch`) as the Alchemy package's
- **Review round 2:** `Actor` in 0.1 is a `Context.Service` whose value type the application declares (DR-29); the pipeline only provides it and removes it for requirements. I02 (0.2) gives the library's own value.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T33. Request context replaces `userData`

- **Goal:** remove RouteLab's auth shape from the command pipeline.
- **Files:** `CommandBuilder.ts` (`execute(payload, userData)` near 622; `withUserData`; the `SchemaError`
  mapping near 883-892), `DomainPrecondition.ts` (delete `defineUserScopedPrecondition`,
  `UserScopedPreconditionBuilder`, `UserScopedPreconditionDescription`, `BoundUserScopedPrecondition`),
  `CmdRegistry.ts`, `index.ts`, tests.
- **In scope:** `.uses(Tag)` adds a service to the command's environment (review round 1, A-05: `require` and
  "requirement" mean domain rules only); the handler reads it with `yield* Tag`; requirements never read the
  `Actor`. `execute(input)` has one argument. Provide a migration note for a
  consumer: `withUserData(schema)` becomes a `Context.Service` the host provides per request.
- **Depends on:** T32 (same file).
- **Done when:** no `userData` identifier remains in `src`; a test command uses the `Actor` service and fails to
  compile when it is not provided.
- **Size:** M. **Risk:** medium (every RouteLab command changes; the note must be exact).

## Decisions that bind it

- **DR-29** — `Actor` in 0.1 is a `Context.Service` whose value type the application declares (`Actor.Service<A>()`); the pipeline only provides and removes it. I02 (0.2) gives the library's own value. (`docs/decisions/README.md` DR-29 (decided 2026-12-11))
- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body plus: `Actor` is `Actor.Service<A>()`, a `Context.Service` factory whose value type the application declares (DR-29); the pipeline provides it to handlers and removes it from the environment of requirements (requirements never read the `Actor`). Name the two host adapters that will build the request context (Lambda function URL, Worker `fetch`) as the Alchemy package's in a doc comment (Alchemy amendment); no adapter code here. A migration note for consumers in the changeset: `withUserData(schema)` becomes a `Context.Service` the host provides per request.

**Out (later todos; do not start them):**

All violations, `retryOnConflict` (T34); the library's own actor value (I02, 0.2).

## Done when

- No `userData` identifier remains in `src` (`grep -rn userData packages/graph-eventstore/src`).
- A test command uses `Actor`; a type test shows it fails to compile when `Actor` is not provided; a test shows a requirement cannot read `Actor` (type-level or run-time).
- API report and changeset (with the migration note) updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/CommandBuilder.ts`, `src/CmdRegistry.ts`, `src/DomainPrecondition.ts`, new `src/Actor.ts`, `src/index.ts`, `src/test/CommandBuilder.test.ts`, `examples/library-loans.ts`.

## Risks and defaults

- `.uses` must accumulate service types without blowing up the builder's type; compare `pnpm typecheck` time before and after and report it.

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
