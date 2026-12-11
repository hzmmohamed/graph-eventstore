# PR14: Chains: one add, one concat (`concatAllIndexed`), un-exports, README

**PR title:** `refactor(chains): one add, one concat (concatAllIndexed), un-exports, README (T10, second half)`  
**Branch:** `pr/14-chains-api`  
**Todos:** T10 (second half)  
**Depends on:** [PR07](PR07-chains-fixes.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR35](PR35-append-plan.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Finish the chain API: one `add` overloaded with a name, one `concat(chains, { names })`, `concatAllScoped` renamed `concatAllIndexed`, and the builder internals un-exported.

## Context: what exists today

- After PR07, `src/DraftEventChain.ts` has the B23/B29 fixes and the deleted members. `add`/`addWithRef`, `concat`, `concatAll`, `concatAllScoped` and the free concat functions exist; `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` are exported.
- Callers: `src/test/*`, `examples/library-loans.ts`, stores (`append` takes chains), `CommandBuilder.ts`.

### Builds on

- **PR07** (T10 (first half)): Chains: fixes for B23 and B29, typed decode failures, deletions.

## Todos covered

**This PR's part:** The scope note and the rename: one `add` (overloaded with a name: `add(name, node)` and `add(node)`), one `concat(chains, { names })`, `concatAllScoped` → `concatAllIndexed` (A-25), un-export the eight internals and the four free concat functions, update `README.md` and `src/AGENTS.md`.

### T10. Chains: `provide`, `compose`, `concatAllIndexed`, typed decode failures

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** RD01 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** `concatAllScoped` is renamed `concatAllIndexed` (A-25: "scope" is retired).
- **Also (second-pass scope note):** One `add` (overloaded with a name) and one `concat(chains, { names })`; un-export `NodeRef`, `InputSlot`, `nodeRef`, `inputSlot`, `BacklinkValue`, `DraftNode`, `ConstrainedBacklinks`, `BuilderContext` and the four free concat functions

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T10. Chains: `provide`, `compose`, `concatAllScoped`, typed decode failures

- **Goal:** fix `B23` and `B29`.
- **Files:** `DraftEventChain.ts`, `src/test/DraftEventChain.test.ts`, `src/test/DraftEventChain.test.types.ts`.
- **In scope:** `provide({ x: undefined })` and a `compose` mapping to `undefined` leave the slot required
  (lines near 585, 646, 678-681). A slot name reused with a different tag is a runtime error, not a silent
  overwrite. A payload that fails to decode in `add`/`addWithRef` becomes a `ChainExecutionError` raised when the
  chain is appended, not a thrown exception at build time (the two TODOs near 444-445). `concatAllScoped` types
  `namedIds` as the `"i:name"` keys the stores return. `concat` rejects chains built on different registries.
  Delete `DraftEventChain.Satisfied`, `UnnamedEventCounts` and `getUnnamedEventCounts()` (no caller); update
  `README.md` and `src/AGENTS.md` mentions.
- **Out of scope:** a chain resolver (T18).
- **Done when:** a test for each bullet; `pnpm typecheck` passes with the type tests updated.
- **Size:** M. **Risk:** low.

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The part above; update every caller in `src`, tests and the example. No compatibility aliases (DR-15).

**Out (later todos; do not start them):**

The chain resolver (T18, PR35).

## Done when

- `pnpm typecheck` and tests pass with the type tests rewritten for the new API.
- The API report shows the removed exports and the rename; a changeset lists every replaced name with its replacement.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/DraftEventChain.ts`, its two test files, `src/CommandBuilder.ts` and other callers, `examples/library-loans.ts`, `README.md`, `src/AGENTS.md`, `api/graph-eventstore.api.md`.

## Risks and defaults

- If overloading `add` costs noticeably in type-check time (compare `pnpm typecheck` time before and after), say so in the PR body; keep the overload.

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
