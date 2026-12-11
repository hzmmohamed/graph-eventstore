# PR46: Requirements are queries

**PR title:** `feat(commands): requirements are queries (Q04)`  
**Branch:** `pr/46-requirements-are-queries`  
**Todos:** Q04  
**Depends on:** [PR39](PR39-requirement-renames.md), [PR42](PR42-query-fold-engine.md)  
**Wave:** 7 · **Size:** M (1 d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

A command's requirement is a query with a refusal condition: `Requirement.make` takes a query (sources and fold) plus the condition, so the read the requirement pins is the query's sources, and the same query can be run on its own.

## Context: what exists today

- `docs/architecture/queries.md` §5 (copied below). After PR42, `Query`/`Fold`/engine exist; after PR39, `Requirement.make` and `RequirementFailed` exist; after PR27 requirement parameters come only from `getById` and backlink walks.

### Builds on

- **PR39** (T35 (second half)): "Requirement" everywhere (Requirement.ts, RequirementFailed).
- **PR42** (Q02): Query, Fold (kit form) and the one-shot reference engine.

## Todos covered

### Q04. Requirements are queries

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** Q02, T34, T35 · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §5
- **Review round 2:** Depends on T35, which introduces `Requirement.make` (R2C-11).

**Detailed body:**

From `docs/architecture/queries.md`, §5 (copied; if the file has changed since, the file wins):

#### 5. Requirements are queries

A requirement is a predicate over a query's answer, with an error:

```ts
export const BookNotOnLoan = Requirement.make("BookNotOnLoan", {
  over: OpenLoans,
  holds: (loans) => loans.length === 0,
  fails: ({ book }) => new BookAlreadyLoaned({ book }),
})
```

Its pinned sources are the query's sources, so a command's consistency boundary is exactly what its requirements
read (contract rule 3). Requirements never see the actor (identity-and-access item 7).

**`resolve` reads are narrowed** (finding B-14). Today a requirement's `resolve` step gets the full reader, and
the filters it builds from "the current X" are not pinned. In the query design, inputs to a requirement's
parameters can be computed only from `getById` and backlink walks (immutable facts); a read of a mutable answer
must be its own pinned query. The reader type says so, which turns today's comment into a type.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- **DR-C** — `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements". One vocabulary for the whole library. (`docs/decisions/2026-12-domains-and-vocabulary.md` (DR-C, DR-I))

- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`queries.md` §5: a requirement built from a query; its pinned filter for the conflict check is the query's sources; command execution runs requirement queries against the captured context (not the live store).

**Out (later todos; do not start them):**

The query registry (Q05); rules (V06).

## Done when

- The library fixture's `LoanBook` requirement ("one open loan per book") is written as a query and refuses a second loan; the same query run alone returns the open loan.
- Command tests from PR27 still pass. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/Requirement.ts`, `src/CommandBuilder.ts`, `src/Query.ts`, tests, `examples/`.

## Risks and defaults

- Keep a requirement that is not query-shaped (a pure payload check) expressible; if `queries.md` §5 removes that form, follow §5.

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
