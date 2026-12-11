# PR53: Store laws: idempotence, order, missing parent

**PR title:** `test(laws): store laws — idempotence, order, missing parent (V03, part 1)`  
**Branch:** `pr/53-store-laws-1`  
**Todos:** V03 (part 1)  
**Depends on:** [PR38](PR38-missing-parents-refused.md), [PR48](PR48-linear-extensions.md)  
**Wave:** 8 · **Size:** M (1 d)  
**Unblocks:** [PR57](PR57-store-laws-2.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Run the first store laws over generated histories on all three stores: appending a history twice changes nothing; every linear extension yields the same events, ids and closures; any non-extension order fails with `MissingCausalParent` and stores nothing.

## Context: what exists today

- PR48 added `src/laws/Orders.ts`; PR43 the realised history generator; PR38 refuses missing parents on every store.

### Builds on

- **PR38** (T18 (second half)): Missing parents refused on every store; Postgres append batched.
- **PR48** (V02): Linear extensions: all, sample, singleSwap, downSets.

## Todos covered

**This PR's part:** Idempotence, order and missing parent (round-2 note's first PR). Exhaustive/sampled reporting as V02 (B-17).

### V03. Store laws: convergence, conformance, contract, evolution

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** V02, T03; T22 and T27a for their laws · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Same exhaustive/sampled reporting as V02 (B-17).
- **Also (Alchemy amendment):** The store laws take a Layer, so they run against deployed substrates through `GraphTest.conformance`
- **Done when (0.1):** convergence through `insertReplicatedEvent` only; the sync-path variant is V11 (0.2).
- **Review round 2:** Lands as three PRs: idempotence, order and missing parent; filter algebra and SQL agreement; positions and evolution.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### V03. Store laws: convergence, conformance, contract, evolution

- **Goal:** the convergence and contract rules over generated histories, on every store.
- **Read first:** `docs/decisions/2026-12-contract-rules.md`; module-map `11`; analysis 3.17.
- **Files:** new `laws/StoreLaws.ts`; the four store test files call it; reads `FilterMatch.ts`,
  `EventHash.ts`, `test/registryEvolutionFixtures.ts`.
- **In scope:** *idempotence* (appending a history twice changes nothing); *order* (every linear extension
  yields the same event set, ids and ancestor closures); *missing parent* (any non-extension order fails with
  `MissingCausalParent` and stores nothing); *convergence* (two stores given two halves and then each other's
  half, in any legal order, are equal, through `insertReplicatedEvent` and through the sync path); *conformance*
  (reads, counts and subscriptions for generated filter expressions equal the memory store's); *filter algebra*
  (`or`/`and` commutative, associative, idempotent; each SQL compiler agrees with `filterMatcher`); *positions*
  (a subscription resumed from any position has no gap and no repeat); *evolution* (a history written under
  registry revision n reads under n+1 with every payload decoding and every migrated backlink inside the
  event's ancestor closure).
- **Out of scope:** fixing what it finds (mark with the bug id, as T03 does).
- **Depends on:** V02, T03; the filter laws on T22; the position law on T27. Land in parts as those land.
- **Done when:** each law runs at 200 histories per store in `pnpm test`; every known divergence it reproduces
  carries its bug id; removing a marker fails.
- **Size:** L. **Risk:** medium (it will find more divergences).

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

`src/laws/StoreLaws.ts` with the three laws taking a store Layer (so they can later run against deployed substrates, Alchemy amendment); the three store test files call them at 200 histories per store.

**Out (later todos; do not start them):**

Convergence, filter algebra and SQL agreement (PR57); positions and evolution (PR74); fixing what it finds (mark with a bug id).

## Done when

- The three laws run at 200 histories per store in `pnpm test` (Postgres with `GES_PG_URL`); divergences carry bug ids; removing a marker fails.
- Postgres 16/17 and SQLite pass (paste summaries and run times).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/laws/StoreLaws.ts`, the three store test files or a new `src/test/StoreLaws.test.ts`.

## Risks and defaults

- Postgres run time at 200 histories: if over a minute, reduce per-history size before the count, and print what was run.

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
