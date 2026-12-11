# PR37: History generator: the plan

**PR title:** `feat(laws): history generator — the plan (V01, first half)`  
**Branch:** `pr/37-history-generator-plan`  
**Todos:** V01 (first half)  
**Depends on:** [PR08](PR08-registry-refusals-seal.md), [PR15](PR15-registry-domain-fingerprint.md), [PR24](PR24-conformance-cases.md)  
**Wave:** 5 · **Size:** M (1 d)  
**Unblocks:** [PR43](PR43-history-generator-realise.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Random, well-formed history *plans* from any registry: which tags, which parents (as indices), payload seeds and logical times, satisfying optional and union backlinks and commutativity rules. Realising plans into chains, shrinking and the discard rate are PR43.

## Context: what exists today

- `src/EventRegistry.ts` exposes `backlinkTargets`, `isOptionalBacklink`, `isUnionBacklink`, `CommutativityRule`, `deprecationOf` (body cites lines 127, 117, 136, 334, 1333; verify after PR08/PR15/PR25).
- No `src/laws/` folder yet; laws live in the core's `src/laws/` until T46 moves them to the testing package (R2C-11).
- The library fixture (PR19) and `unionCommutativityContract.ts`'s registry are the two test registries.
- `effect/Arbitrary` (`Arbitrary.schema`) and `fast-check` (dev dependency) are available.

### Builds on

- **PR08** (T11 (first half)): Registry: refusals, real seal, deletions.
- **PR15** (T11 (second half)): Registry: group → domain, `Registry.fingerprint`, un-exports.
- **PR24** (T03 (second half)): Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence).

## Todos covered

**This PR's part:** `History.arbitrary(registry, { maxEvents, maxRootsPerTag, sharing })` producing a plan; deprecated tags never generated; structural commutativity handled by choosing the meeting ancestor first. Not `History.realise` (PR43).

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

- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The part above, with property tests on the plan: every parent index points earlier; required backlinks are filled with a parent of an allowed tag; deprecated tags never appear.

**Out (later todos; do not start them):**

`realise`, the memory-store rejection fallback and discard rate, shrink validity (PR43); commands (V05); old revisions (V03).

## Done when

- Plan property tests pass on both fixtures at a stated run count.
- `src/laws/History.ts` exports the plan type and `History.arbitrary`; no public entry exports `laws/` yet (internal until T46).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/laws/History.ts`, `src/laws/History.test.ts` (add `./src/laws/*.test.ts` to `vitest.config.ts`'s include).

## Risks and defaults

- The type cost of a registry-generic signature: keep `History.arbitrary`'s parameter a plain registry value with runtime introspection; do not thread the registry's full type through the plan.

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
