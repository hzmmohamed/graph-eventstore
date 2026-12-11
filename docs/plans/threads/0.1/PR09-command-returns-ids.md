# PR09: A command returns what it created; emits checked (sequence-number token until T27a)

**PR title:** `feat(commands): a command returns what it created; emits checked (T32)`  
**Branch:** `pr/09-command-returns-ids`  
**Todos:** T32  
**Depends on:** [PR01](PR01-repo-readiness.md)  
**Wave:** 2 · **Size:** M (1 d)  
**Unblocks:** [PR20](PR20-request-context-actor.md), [PR64](PR64-command-explorer-1.md), [PR70](PR70-read-your-writes.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`execute` returns the ids it created and a commit token, and `.emits([...])` is enforced at run time and in types. Until positions exist (T27a), the token wraps the last sequence number as a `Sequenced` value.

## Context: what exists today

- `src/CommandBuilder.ts` (933 lines): `execute`, the append near line 841, `ChainHandler`'s unused `_Emits`, `withUserData` (removed by T33), `.queryById`, `inv_` keys. `src/CmdRegistry.ts` (250 lines) holds the registry types.
- The stores' `AppendResult` has `lastSequenceNumber` (GESC and each store).
- `DraftEventChain.InferAppended` gives a chain's appended tags.
- Tests: `src/test/CommandBuilder.test.ts`; the example `examples/library-loans.ts`.

### Builds on

- **PR01** (RD01): Repo readiness: CI (Node 22/24, Postgres 16/17 service), lint fix, toolchain pins, compose.yaml, changesets init, plan-graph check, PR template.

## Todos covered

### T32. A command returns what it created (ids and a commit token)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Also (second-pass scope note):** `.read` and `.require` only (`.queryById` as sugar with the same semantics), plus `.uses(Tag)` for services (T33); three failure names; `version` optional
- **Review round 2:** Until positions land (T27a) the result carries `lastSequenceNumber` and the commit token wraps it as a `Sequenced` value; T27a replaces both with a position (R2C-16).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T32. A command returns what it created

- **Goal:** `execute` returns ids; `.emits` is checked.
- **Files:** `CommandBuilder.ts` (`execute`, result type near the append at 841; `ChainHandler`'s unused `_Emits`),
  `CmdRegistry.ts` (types), `src/test/CommandBuilder.test.ts`, `examples/library-loans.ts`.
- **In scope:** success is `{ ids, namedIds, insertedIds, position }` plus an optional typed `reply` declared with
  `.reply(schema)` and produced by the handler. At run time, a chain that contains a tag outside `.emits([...])`
  is a handler defect; at the type level the handler's chain must have appended tags within `Emits` (use
  `DraftEventChain.InferAppended`).
- **Depends on:** nothing in wave 3 (reads `AppendResult` as it is; rebase over T27 for `position`).
- **Done when:** the example prints the new loan's id from `execute`; a test proves an undeclared emitted tag is
  rejected, and a type test proves it does not compile.
- **Size:** M. **Risk:** medium.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Success is `{ ids, namedIds, insertedIds, position }` with `position` (and the commit token) as a `Sequenced` value wrapping `lastSequenceNumber` (round-2 note, R2C-16; name the type so T27a can replace it), plus an optional typed `reply` declared with `.reply(schema)`. A chain with a tag outside `.emits` is a handler defect; at the type level the handler's chain must append only tags in `Emits`. The scope note's naming applies where this PR touches it: `version` optional; three failure names. The example prints the new loan's id.

**Out (later todos; do not start them):**

Request context and `.uses` (T33, PR20); violations, retry (T34); the immutable registry (T35); positions (T27a).

## Done when

- The example prints the new loan's id from `execute`.
- A test proves an undeclared emitted tag is rejected; a type test proves it does not compile.
- API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/CommandBuilder.ts`, `src/CmdRegistry.ts`, `src/test/CommandBuilder.test.ts`, a type-test file next to it, `examples/library-loans.ts`.

## Risks and defaults

- Default name for the stand-in: `Sequenced` (a branded number in a tagged struct, e.g. `{ _tag: "Sequenced", sequence }`) exported from one module so T27a has one place to change.
- "Three failure names": if the body's three names are not obvious in the code, keep today's names and note it; T35 renames.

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
