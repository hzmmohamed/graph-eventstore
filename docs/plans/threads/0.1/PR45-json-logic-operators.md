# PR45: json-logic-effect: operator set = compiler set, typed errors

**PR title:** `fix(json-logic-effect): the operator set is the compiler's set; typed errors (T25, first half)`  
**Branch:** `pr/45-json-logic-operators`  
**Todos:** T25 (first half)  
**Depends on:** [PR40](PR40-pg-filter-compiler.md), [PR41](PR41-sqlite-filter-compiler.md)  
**Wave:** 7 · **Size:** M (1 d)  
**Unblocks:** [PR51](PR51-predicate-semantics.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`json-logic-effect` admits exactly the operators the SQL compiler accepts: other operators are a type error for typed input and a typed `JsonLogicError` at construction for untyped input; `JsonLogicError` is exported and extends `Error`; dead samples and branches go.

## Context: what exists today

- `packages/json-logic-effect/src/`: `evaluator.ts` (176 lines), `jsonlogic-types.ts` (434; sample constants at 394-434, an unreachable `date` branch), `jsonlogic-to-sql.ts` (811; the Postgres literal-key special case at 288-308), `index.ts`. `TypedRulesLogic` is the typed rule type.
- After PR40/PR41 both SQL stores compile predicates through their compilers.

### Builds on

- **PR40** (T23 (Postgres half)): Postgres filter compiler (one WHERE builder, windows in conflicts).
- **PR41** (T23 (SQLite half)): SQLite filter compiler and backlink_paths (numbered migration).

## Todos covered

**This PR's part:** The operator set, `TypedRulesLogic` restricted to it, construction-time `JsonLogicError`, `JsonLogicError` exported and extending `Error`, the third argument of `<`/`<=` working or rejected, the literal-key special case as an option the Postgres store passes, deleting the sample constants and the unreachable branch. Not the null/missing/date semantics table (PR51) and not packaging (T47).

### T25. One predicate language with one semantics in three engines

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T23; DR-02 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 2:** Making `json-logic-effect` publishable moves to T47 (R2C-27); this todo keeps the semantics and the operator set.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T25. One predicate language

- **Goal:** fix `B37`; make `json-logic-effect` publishable.
- **Read first:** module-map `05`, the `json-logic-effect` sections.
- **Files:** `packages/json-logic-effect/src/*` and `package.json`; `FilterMatch.ts`; `LineageEventFilter.ts`
  (the predicate type); PG option plumbing for literal keys; new
  `packages/json-logic-effect/src/test/conformance.test.ts`; `packages/graph-eventstore/package.json`.
- **In scope:** the supported operators are the ones the SQL compiler accepts; `TypedRulesLogic` admits only
  those; constructing a filter with another operator is a type error and, for untyped input, a typed
  `JsonLogicError` at construction. The in-memory matcher evaluates the same set with the same rules for null,
  missing fields, numeric strings and dates as the two SQL dialects (choose one behaviour per case and make the
  three engines agree; table in the test). The third argument of `<`/`<=` works or is rejected. `JsonLogicError`
  is exported and extends `Error`. Predicates are evaluated over the encoded payload everywhere. The Postgres
  literal-key special case (`jsonlogic-to-sql.ts:288-308`) becomes an option the store passes. Package: remove
  `private`, add the `require` condition, delete the sample constants (`jsonlogic-types.ts:394-434`) and the
  unreachable `date` branch; in graph-eventstore's `package.json`, list the dependency once.
- **Depends on:** T23 (same SQL call sites).
- **Done when:** the conformance test runs every operator over a value table through the in-memory engine, SQLite
  and (when `GES_PG_URL` is set) Postgres, with identical results.
- **Size:** L. **Risk:** medium.

## Decisions that bind it

- **DR-02** — A missing field equals `null`; comparisons with `null` do not match (SQL's unknown collapses to "no match" in all three engines); no numeric-string coercion; dates compare as their encoded ISO strings. (`docs/decisions/README.md` DR-02 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above.

**Out (later todos; do not start them):**

Semantics across engines (PR51); publishing the package (T47, PR90).

## Done when

- A type test: an unsupported operator in a typed rule does not compile; a test: the same in untyped input fails with `JsonLogicError` at construction.
- `json-logic-effect` and graph-eventstore tests pass; Postgres suite on 16/17 (the literal-key option) pass (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`packages/json-logic-effect/src/*`, `src/LineageEventFilter.ts` (predicate type), the Postgres store's option plumbing.

## Risks and defaults

- The compiler's accepted set: derive it from `jsonlogic-to-sql.ts`'s switch, not from docs; list it in the PR body.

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
