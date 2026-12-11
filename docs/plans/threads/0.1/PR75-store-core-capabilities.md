# PR75: Store core plus capabilities as Layers; "not supported" dies removed; files renamed

**PR title:** `refactor(stores): store core plus capabilities as Layers; "not supported" dies removed; files renamed (T28, part 1)`  
**Branch:** `pr/75-store-core-capabilities`  
**Todos:** T28 (part 1)  
**Depends on:** [PR56](PR56-reader-writer-derived.md), [PR72](PR72-positions-sqlite.md)  
**Wave:** 16 · **Size:** L (2 d)  
**Unblocks:** [PR77](PR77-store-read-shape.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The store service becomes a core (`registry`, `append`, `getById`, `query`, `count`, `subscribe`, `captureContext`) plus capability services (`Sequenced` with `head`, `Prunable`), each store's Layer providing what it implements, so a missing capability is a type error instead of an `Effect.die("not supported")`. Store files are renamed. The read shape and the sync ports are PR77 and PR78.

## Context: what exists today

- GESC (`src/GraphEventStoreClient.ts`) and the three stores after positions (PR72). Members today include `queryStream`, `queryEncodedStream`, `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges`, sync members, `CycleDetected`, `makeGetByIdAndTag`. Callers: `SyncServer.ts`, `SyncClient.ts`, `PushScheduler.ts`, `Replicator.ts`, `projector/Feed.ts`, `Runtime.ts`, `CatchUp.ts`, `Drain.ts`, `RelationalProjector.ts`, `InMemoryProjector.ts`.

### Builds on

- **PR56** (T20): Reader and writer derived from one instance.
- **PR72** (T27c): Positions in the SQLite store; old positional arguments removed.

## Todos covered

**This PR's part:** Core plus capabilities as Layers with the file renames (`GraphEventStoreClient*.ts` → `EventStore{Postgres,Sqlite,Memory}.ts`, GESC → `EventStore.ts`, `StoreErrors.ts`, `StoreCapabilities.ts`); the "not supported" dies removed with their members; the deletions the body lists that belong here (`CycleDetected`, `AnyEmittableEvent`, `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value, `makeGetByIdAndTag` → `getById(id, tag)`); doc comments rewritten as contract statements. Keep today's member names for reads (PR77 renames).

### T28. The store service becomes a core plus capabilities

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T19, T20, T27c · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** Capabilities are `Sequenced` (with `head`) and `Prunable`; sync ports `SyncQueue`, `SyncInbox`, `SyncStatus`; no `Frontier` capability (A-28). Members per the 16-member shape of the scope note.
- **Also (second-pass scope note):** Take the 16-member shape: `query(filters, { decode, from, upTo, onUndecodable })` replaces `queryStream` and `queryEncodedStream`; `count`; one `head { current, changes }` on `Sequenced` (the safe head) replaces `getLatestSequenceNumber`, `subscribeToLatestSequence`, `safeFrontier`, `safeFrontierChanges`; `recordSyncOutcome` replaces `markEventsSynced`, `recordSyncFailure`, `unparkEvents`; `syncProgress` replaces `localStats` and `scopeProgress`; delete `getPendingLocalEvents`; `advisory` moves from the filter to the command's read declaration
- **Also (Alchemy amendment):** Capabilities appear as Layer requirements, so "this host cannot provide `Sequenced`" is a type error at the Worker, as an unsatisfied binding Layer is in Alchemy
- **Review round 2:** Sync members are moved to the ports, not redesigned, in 0.1 (DR-15, R2C-20); SP01 and T12–T14 reshape them in 0.2. Its PR also renames `queryStream` in Q02, Q04, Q05 and V05's code, which its size counts. Lands as three PRs: core plus capabilities as Layers with the file renames; the read shape (`query`, `count`, `head`); the sync ports and their callers.

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T28. The store service becomes a core plus capabilities

- **Goal:** no member that dies. A store's layer type says what it can do.
- **Read first:** analysis 3.5 and the capability table in section 6.
> Review round 2 (R2A-18): the plan's T28 entry wins. The members take the 16-member shape (`query`, `count`,
> `head`), the capabilities are `Sequenced` (with `head`) and `Prunable`, and there is **no `Frontier`
> capability**; sync members are moved, not redesigned, in 0.1 (DR-15); the key-value store is out of 0.1 (KV00).

- **Files:** GESC splits into `EventStore.ts` (members `registry`, `append`, `getById`, `query`, `count`,
  `subscribe`, `captureContext`), `StoreErrors.ts`, `StoreCapabilities.ts` (`Sequenced`, `Prunable`); `SyncPorts.ts` gains `SyncQueue`, `SyncInbox`, `SyncStatus`; the four
  stores (each layer provides the services it implements); every caller: `SyncServer.ts`, `SyncClient.ts`,
  `PushScheduler.ts`, `Replicator.ts`, `projector/Feed.ts`, `Runtime.ts`, `CatchUp.ts`, `Drain.ts`,
  `RelationalProjector.ts`, `InMemoryProjector.ts`; conformance suite (capabilities come from the layer type).
- **In scope:** move members, do not change their behaviour. Delete `CycleDetected`, `AnyEmittableEvent`,
  `DraftRegistryEventUnionWithNow`, the `SequenceNumberSchema` value, `makeGetByIdAndTag` (replace with
  `getById(id, tag)`), `getPendingLocalEvents` from the reader (it goes to `SyncQueue`). Every `Effect.die("…not
  supported…")` in the stores disappears with the member it implemented. Rewrite each member's doc comment as a
  contract statement with no SQL, JSONB, NOTIFY, application event names or incident dates. Rename the store
  files `GraphEventStoreClient*.ts` → `EventStore{Postgres,Sqlite,KV,Memory}.ts`.
- **Depends on:** T19, T20, T27.
- **Done when:** `grep -n "Effect.die" src/EventStore*.ts` finds no "not supported" or "implemented only by";
  a type test asserts that requiring a capability the memory layer does not provide (`Prunable`) does not
  compile; the conformance suite derives its skips from the layer type.
- **Size:** L. **Risk:** high (every consumer's imports change; keep the old `EventStore` name for the core
  service).

## Decisions that bind it

- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The part above; the conformance suite derives skips from the layer type; the Alchemy amendment (capabilities as Layer requirements, so "this host cannot provide `Sequenced`" is a type error).

**Out (later todos; do not start them):**

`query`/`count`/`head` (PR77); sync ports (PR78); plain events (T29).

## Done when

- `grep -n "Effect.die" src/EventStore*.ts` finds no "not supported" or "implemented only by".
- A type test: requiring `Prunable` from the memory layer does not compile; the conformance suite's skips come from the layer type.
- Postgres 16/17 and SQLite pass (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

GESC → `src/EventStore.ts`, `src/StoreErrors.ts`, `src/StoreCapabilities.ts`, the three store files (renamed), entry files, every caller listed, conformance harness.

## Risks and defaults

- Sized L (2 d): a refactor. Rename files with `git mv` in a commit of their own so review can follow.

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
