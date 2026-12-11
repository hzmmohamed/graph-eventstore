# PR24: Conformance: new cases pinned with bug ids (B1–B4, B8–B10, B20, order, idempotence)

**PR title:** `test(conformance): new cases pinned with bug ids — B1–B4, B8–B10, B20, read order, idempotence (T03, second half)`  
**Branch:** `pr/24-conformance-cases`  
**Todos:** T03 (second half)  
**Depends on:** [PR19](PR19-conformance-harness.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR32](PR32-sqlite-fixes.md), [PR33](PR33-filter-combinators.md), [PR35](PR35-append-plan.md), [PR37](PR37-history-generator-plan.md), [PR86](PR86-testing-package.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Add the contract cases that expose today's divergences, each passing on the stores that behave correctly and marked `it.fails` with its bug id on the others, so later PRs turn them green one by one.

## Context: what exists today

- PR19 built `src/test/conformance/` (harness, capabilities, library fixture) and moved the nine contract files.
- Bug ids are defined in `docs/architecture/module-analysis.md` §2; the contract rules in `docs/decisions/2026-12-contract-rules.md`.
- Three stores (memory, SQLite, Postgres).

### Builds on

- **PR19** (T03 (first half)): Conformance harness, capabilities, library fixture; nine contract files moved; today's behaviour pinned.

## Todos covered

**This PR's part:** The body's new cases: missing parent (B1), multi-filter read with different predicates and with different `tracesTo` (B2), concurrent conflicting appends (B3), empty-context append (B4), read order (parents before children), append idempotence and id determinism across stores, undecodable row (B20), duplicate delivery after a replicated insert of a held event (B8), a reader view hearing a writer view (B9), `revisePayload` upcast on read (B10).

### T03. One conformance suite driven by capabilities, pinning today's behaviour

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T01, T02, KV00 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Capped (C-19): pin today's behaviour and record new divergences in the analysis table; do not fix them here. Capability names per T28 (`sequenced`, `prunable`, `syncQueue`, `syncInbox`, `syncStatus`; no `frontier`, and no `contexts`, which contract rule 2 makes core on every store).
- **Review round 2:** Lands as two PRs: the harness, capabilities and library fixture with the nine contract files moved and today's behaviour pinned; then the new cases pinned with bug ids. The fixture registry is `examples/library-loans.ts`'s.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T03. One conformance suite, driven by capabilities, pinning today's behaviour

- **Goal:** every contract case runs on all four stores from one place; differences between stores are visible as
  named expectations, not as flags and tolerant assertions.
- **Read first:** module-map `10` (sections "Contract suites", "Coverage gaps") and `11`; analysis 3.17.
- **Files:** the nine contract files in `src/test/` (`advisoryReadContract.ts`, `backlinkTagContract.ts`,
  `deleteContract.ts`, `encodedReadContract.ts`, `idsReadContract.ts`, `localOnlyContract.ts`,
  `queryWindowContract.ts`, `subscribeContract.ts`, `unionCommutativityContract.ts`); new
  `src/test/conformance/index.ts` and `src/test/conformance/capabilities.ts`; the four store test files that call
  them; one neutral fixture registry `src/test/conformance/libraryRegistry.ts` (books, members, loans) replacing
  the four re-declared `testRegistry`/`seedProjectHierarchy` copies.
- **In scope:** `runConformance(name, layer, capabilities)` where `capabilities` is
  `{ sequenced, contexts, frontier, prunable, syncQueue, syncInbox, syncStatus }`; the per-store options
  `contexts`, `sequences`, `parking` become those. New cases, each written to pass on the stores that behave
  correctly today and marked `it.fails` with the bug id on the stores that do not: missing parent (`B1`),
  multi-filter read with different predicates and with different `tracesTo` (`B2`), concurrent conflicting appends
  (`B3`), empty-context append (`B4`), read order (parents before children), append idempotence and id
  determinism across stores, undecodable row (`B20`), duplicate delivery after a replicated insert of a held event
  (`B8`), a reader view hearing a writer view (`B9`), `revisePayload` upcast on read (`B10`). Replace
  `subscribeContract.ts:178` (`toBeLessThanOrEqual(2)`) and `backlinkTagContract.ts:386-414` with exact
  expectations per capability.
- **Out of scope:** fixing any store. Exporting the suite as a package (T46).
- **Depends on:** T01 (the rules say which behaviour is "correct"), T02. **Parallel with:** T04.
- **Done when:** the four stores run the same case list; every `it.fails` carries a bug id; removing an `it.fails`
  marker makes that case fail (so each marker is real).
- **Size:** L. **Risk:** medium (finding more divergences than listed is likely; add them to the analysis table).

## Decisions that bind it

- **Contract rule 1** — An `append` whose backlink points at an event that is neither stored nor earlier in the same chain fails with one error, `MissingCausalParent`, naming the event and the backlink. Sync code that receives children before parents parks them outside the store's append; it does not weaken the rule. (`docs/decisions/2026-12-contract-rules.md` §1)
- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- **Contract rule 3** — There is no implicit meaning for a list of filters: filters combine only through explicit combinators, each leaf evaluated on its own (tag, window, ids, predicate, lineage). `Filter.tag("A", "B")` means any of the tags with the same narrowing. (`docs/decisions/2026-12-contract-rules.md` §3 (DR-B))
- **Contract rule 4** — SQLite decodes payloads like the other stores. (`docs/decisions/2026-12-contract-rules.md` §4)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

The cases above in the conformance suite. Write each case against the contract rule (not today's behaviour) and mark failures `it.fails` with the bug id. For B2 the filter list means the union per rule 3's intent; write the case with today's list API and a comment that PR33 converts it to `or(...)`.

**Out (later todos; do not start them):**

Fixing any store.

## Done when

- Every new case runs on the three stores; every `it.fails` carries a bug id; removing any one marker makes that case fail (spot-check three and say which).
- Postgres suite on 16 and 17 and SQLite pass (paste summaries, with the `it.fails` counts per store).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/test/conformance/*` (new case files), possibly `docs/architecture/module-analysis.md` (new divergences).

## Risks and defaults

- New divergences: add them with a new bug id to the analysis table in this PR.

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
