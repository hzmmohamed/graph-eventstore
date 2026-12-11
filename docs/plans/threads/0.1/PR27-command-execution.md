# PR27: Command execution: all violations, reads in context, retryOnConflict

**PR title:** `feat(commands): all violations, reads in the context, retryOnConflict (T34)`  
**Branch:** `pr/27-command-execution`  
**Todos:** T34  
**Depends on:** [PR20](PR20-request-context-actor.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR36](PR36-typed-command-registry.md), [PR64](PR64-command-explorer-1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Fix B28 and cover the untested paths of command execution: every failed requirement is reported (not just the first), `.queryById` reads inside the captured context, a command that pins nothing skips context capture, and `.retryOnConflict(n)` re-runs the pipeline on an optimistic-lock conflict.

## Context: what exists today

- After PR09 and PR20: `execute(input)` returns ids and a `Sequenced` token; services come through `.uses(Tag)`; `Actor` exists. `src/CommandBuilder.ts`: precondition evaluation near 730-778, `.queryById` near 796-799 and 899, the phase check near 351 (verify). `src/ContextReads.ts` (234 lines) has a budget and a deployment-sizing comment near 29-37.
- Requirements are still called "preconditions" in code until PR39.

### Builds on

- **PR20** (T33): Request context replaces userData; `.uses`; the Actor service.

## Todos covered

### T34. Command execution: all violations, reads in the context, optional retry

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** T33 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Requirement parameters may be computed only from `getById` and backlink walks; `resolve`'s reader type is narrowed so (B-14, `queries.md` §5). Requirements run in a context without `Actor` (identity-and-access item 7).
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T34. Command execution: all violations, reads in the context, optional retry

- **Goal:** fix `B28`; cover the untested paths.
- **Files:** `CommandBuilder.ts` (precondition evaluation near 730-778; `.queryById` near 796-799 and 899; the
  phase check near 351), `ContextReads.ts` (budget as an option; remove the deployment-sizing comment near
  29-37), new cases in `src/test/CommandBuilder.test.ts`.
- **In scope:** preconditions run with bounded concurrency and all violations are returned in declaration order;
  `.queryById` reads inside the captured context and a missing id is a typed domain error; a `.queryById` key
  equal to a `.query` key is rejected when the command is built; calling `require`/`query` after `handler` does
  not type-check; a command that pins nothing skips `captureContext` and `validatedAgainst`; `.retryOnConflict(n)`
  re-runs the whole pipeline on `OptimisticLockError`. Precondition streams are keyed by a structured key, not the
  `inv_<key>_<name>` string, and the two casts that the prefix forced are removed.
- **Depends on:** T33.
- **Done when:** tests exist for: a rejection through `execute`; two violations both reported; `alsoRefusesWith`;
  `.queryById` hit and miss; a conflict produces `OptimisticLockError`; a conflict with `retryOnConflict(2)`
  succeeds; each defect mapping.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-29** — `Actor` in 0.1 is a `Context.Service` whose value type the application declares (`Actor.Service<A>()`); the pipeline only provides and removes it. I02 (0.2) gives the library's own value. (`docs/decisions/README.md` DR-29 (decided 2026-12-11))
- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The body, plus round 1: requirement parameters may be computed only from `getById` and backlink walks — narrow `resolve`'s reader type so (B-14, `queries.md` §5); requirements run in a context without `Actor`. Scope note: `.read` and `.require` only, `.queryById` as sugar with the same semantics; three failure names; `version` optional (do the parts that touch these lines; T35 finishes renames).

**Out (later todos; do not start them):**

The immutable typed registry and the renames (T35: PR36, PR39); requirements as queries (Q04).

## Done when

- Tests for: a rejection through `execute`; two violations both reported in declaration order; `alsoRefusesWith`; `.queryById` hit and miss (miss is a typed domain error); a conflict produces `OptimisticLockError`; a conflict with `retryOnConflict(2)` succeeds; each defect mapping; a command that pins nothing does not call `captureContext` (spy layer).
- A type test: calling `require`/`query` after `handler` does not compile; `resolve`'s reader exposes only `getById` and backlink walks.
- API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/CommandBuilder.ts`, `src/ContextReads.ts`, `src/CmdRegistry.ts` (types), `src/test/CommandBuilder.test.ts`, a type-test file.

## Risks and defaults

- Bounded concurrency for requirements: default 8, as an option on the registry or command; say which.
- Structured stream keys replace `inv_<key>_<name>`: `src/test/ContextReads.test.ts` asserts on them; update it.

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
