# PR43: History generator: realise, path agreement, discard rate, shrinking

**PR title:** `feat(laws): history generator — realise, path agreement, discard rate, shrinking (V01, second half)`  
**Branch:** `pr/43-history-generator-realise`  
**Todos:** V01 (second half)  
**Depends on:** [PR37](PR37-history-generator-plan.md)  
**Wave:** 6 · **Size:** M (1 d)  
**Unblocks:** [PR48](PR48-linear-extensions.md), [PR49](PR49-footprint.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Turn PR37's plans into satisfied `DraftEventChain` lists that append to the memory store, with a rejection fallback for commutativity constraints, a reported discard rate, and shrinking that keeps plans valid.

## Context: what exists today

- PR37 added `src/laws/History.ts` with `History.arbitrary` producing plans. PR38 made missing parents refused everywhere; PR14 settled the chain API.

### Builds on

- **PR37** (V01 (first half)): History generator: the plan.

## Todos covered

**This PR's part:** `History.realise(plan)`; rejection through the memory store as the fallback with the discard rate reported; path agreement (realised chains' backlink paths agree with the plan); shrinking that keeps a plan valid.

### V01. History generator from the registry

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T03, T11 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V01. History generator from the registry

- **Goal:** random well-formed histories from any registry, shrinkable, as the input to every law.
- **Read first:** this document, 3.3 (G1); module-map `01`; `effect-features.md` (the `Arbitrary.schema` row).
- **Files:** new `laws/History.ts`, `laws/History.test.ts`. Reads `EventRegistry.ts` (`backlinkTargets:127`,
  `isOptionalBacklink:117`, `isUnionBacklink:136`, `CommutativityRule:334`, `deprecationOf:1333`).
- **In scope:** `History.arbitrary(registry, { maxEvents, maxRootsPerTag, sharing })` producing a *plan* (tags,
  parent picks as indices, payload seeds, logical times) and `History.realise(plan)` producing a satisfied
  `DraftEventChain` list; payloads from `Arbitrary.schema`; optional and union backlinks; structural
  commutativity rules satisfied by choosing the meeting ancestor first, with rejection through the memory store
  as the fallback and a reported discard rate; deprecated tags never generated.
- **Out of scope:** commands (V05); old registry revisions (V03).
- **Depends on:** T03 (the neutral library fixture), T11 (the registry refuses bad definitions).
- **Done when:** every realised history appends to the memory store without error for the library fixture and
  for `unionCommutativityContract.ts`'s registry; the discard rate is under 20% on both; a shrunk plan is still
  valid (property test).
- **Size:** L. **Risk:** medium (commutativity constraints; the type cost of a registry-generic signature).

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above.

**Out (later todos; do not start them):**

Orders (V02, PR48).

## Done when

- Every realised history appends to the memory store without error for the library fixture and for `unionCommutativityContract.ts`'s registry; the discard rate is under 20% on both (printed).
- A shrunk plan is still valid (property test).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/laws/History.ts`, `src/laws/History.test.ts`.

## Risks and defaults

- If the discard rate exceeds 20% on the union fixture, improve meeting-ancestor selection before raising the threshold; if you cannot, report the rate and the reason.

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
