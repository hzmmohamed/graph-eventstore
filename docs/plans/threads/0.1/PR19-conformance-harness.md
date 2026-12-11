# PR19: Conformance harness, capabilities, library fixture; nine contract files moved; today's behaviour pinned

**PR title:** `test(conformance): harness, capabilities and the library fixture; nine contract files moved; today's behaviour pinned (T03, first half)`  
**Branch:** `pr/19-conformance-harness`  
**Todos:** T03 (first half)  
**Depends on:** [PR03](PR03-kv-out-of-build.md), [PR04](PR04-self-contained-tests.md)  
**Wave:** 3 · **Size:** M+ (1½ d)  
**Unblocks:** [PR24](PR24-conformance-cases.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

One conformance suite runs every contract case on memory, SQLite and Postgres from one place, with store differences visible as named capabilities. This half builds the harness and moves today's nine contract files into it, pinning today's behaviour; the new bug-id cases are PR24.

## Context: what exists today

- The nine contract files in `src/test/`: `advisoryReadContract.ts`, `backlinkTagContract.ts`, `deleteContract.ts`, `encodedReadContract.ts`, `idsReadContract.ts`, `localOnlyContract.ts`, `queryWindowContract.ts`, `subscribeContract.ts`, `unionCommutativityContract.ts`; the store test files that call them (`MemoryGraphEventStore.test.ts`, `SqliteGraphEventStore.test.ts`, `PostgresGraphEventStore.test.ts`); four re-declared `testRegistry`/`seedProjectHierarchy` copies.
- Per-store options today: `contexts`, `sequences`, `parking`. `subscribeContract.ts:178` (`toBeLessThanOrEqual(2)`) and `backlinkTagContract.ts:386-414` are tolerant assertions.
- `examples/library-loans.ts` has the fixture registry (books, members, loans) the round-2 note names.
- The key-value store is gone (PR03): three stores.

### Builds on

- **PR03** (KV00): The key-value store leaves the build.
- **PR04** (T02): Self-contained tests; the Postgres CI job becomes required.

## Todos covered

**This PR's part:** The harness, capabilities and fixture with the nine contract files moved and today's behaviour pinned (round-2 note). Capability names per T28: `sequenced`, `prunable`, `syncQueue`, `syncInbox`, `syncStatus` (no `frontier`, no `contexts`: contract rule 2 makes contexts core). The tolerant assertions become exact expectations per capability.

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
- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

- `src/test/conformance/index.ts` (`runConformance(name, layer, capabilities)`), `src/test/conformance/capabilities.ts`, `src/test/conformance/libraryRegistry.ts` built from `examples/library-loans.ts`'s registry (move the registry into a module the example and the fixture both import, or import the example's export).
- The nine files move under `src/test/conformance/` with their cases unchanged in meaning; the three store test files call `runConformance`.
- Where a store differs today, the case states the expectation per capability or carries `it.fails` with a bug id from `docs/architecture/module-analysis.md` §2.

**Out (later todos; do not start them):**

New cases (B1–B4, B8–B10, B20, order, idempotence: PR24); fixing any store (C-19 cap); exporting the suite as a package (T46).

## Done when

- The three stores run the same case list; every `it.fails` carries a bug id; the tolerant assertions are gone.
- Test counts before and after are listed in the PR body (no case lost; moved cases named).
- Postgres suite on 16 and 17 and SQLite pass (paste summaries).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/test/conformance/` (new), the nine contract files (moved), the three store test files, `examples/library-loans.ts` (export the registry).

## Risks and defaults

- Divergences beyond the listed ones are likely: pin them as `it.fails` with a new bug id and add a row to the analysis table (`module-analysis.md` §2) in this PR.
- `unionCommutativityContract.ts` has its own registry; keep it where its cases need it.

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
