# PR79: One plain StoredEvent: parents, stored.position and persistedAt

**PR title:** `refactor(events): one plain StoredEvent — parents, stored.position, persistedAt (T29, first half)`  
**Branch:** `pr/79-plain-stored-event`  
**Todos:** T29 (first half)  
**Depends on:** [PR78](PR78-sync-ports-moved.md)  
**Wave:** 19 · **Size:** M+ (1½ d)  
**Unblocks:** [PR81](PR81-ghosts-opt-in.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

What a read returns is plain data: `StoredEvent<Reg, Tag>` = `{ id, tag, payload, occurredAt, parents, ancestors }` with `stored: { position, persistedAt }` filled by the store; one `parents` field replaces `backlinks`, `immediateBacklinkIds` and `encodedBacklinks`; `syncedAt` leaves the node. Ghosts (`withAncestors`) are PR81.

## Context: what exists today

- `src/GraphNode.ts` (434 lines: `LiveEventNode`, `LiveEventNodeSingle`), `src/LiveEventNodeBuilder.ts`, `src/BacklinkMigration.ts` (closure types), the stores' node construction, `src/CmdRegistry.ts`/`CommandRegistry.ts` (`BasicLiveEventNode`). PR78's store shape.

### Builds on

- **PR78** (T28 (part 3)): Sync members moved to ports (SyncQueue, SyncInbox, SyncStatus), no redesign.

## Todos covered

**This PR's part:** The plain type and the stores producing it (`GraphNode.ts`/`LiveEventNodeBuilder.ts` → `Event.ts`), `stored.persistedAt` as the recorded time (`threat-model.md` §5), no `LiveEventNode` alias (round 1).

### T29. One plain event type; ghosts are opt-in; `stored.persistedAt` as recorded time

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** L · **depends on** T28 · **detail** [`plans/2026-12-10-rebuild-todos.md`](../../2026-12-10-rebuild-todos.md)
- **Review round 1:** `stored.persistedAt` is the recorded time of `threat-model.md` §5. No `LiveEventNode` alias before 0.1. The migration-cache bound moved to E01.
- **Review round 2:** One `parents` field in place of `backlinks`, `immediateBacklinkIds`, `encodedBacklinks`; `persistedAt` off the node with `syncedAt`. The backlink-migration cache bound is E01's alone (R2A-18, R2C-26).

**Detailed body:**

From `docs/plans/2026-12-10-rebuild-todos.md` (copied):

#### T29. One plain event type; ghosts are opt-in

- **Goal:** what a read returns is plain data; fix `B26`.
- **Files:** `GraphNode.ts`, `LiveEventNodeBuilder.ts` → `Event.ts` and `Ancestors.ts`; `BacklinkMigration.ts`
  (closure types reused); the stores' node construction; `CmdRegistry.ts` (drop `BasicLiveEventNode`);
  `InMemoryProjector.ts`, `projector/Lookup.ts`, `projector/Runtime.ts` handler contexts.
- **In scope:** `StoredEvent<Reg, Tag>` = `{ id, tag, payload, occurredAt, parents, ancestors }`; `stored: {
  position, persistedAt }` filled by the store; `syncedAt` leaves the node (it is the append time on every store
  today, `B19`). `withAncestors(event)` returns the lazy typed walk (`backlinks.x.fetch`, `narrow`, `match`) and
  is the only thing that needs `EventStoreReader`; it refuses unknown keys, checks the fetched tag, and its error
  types are complete. `LiveEventNode` stays as a deprecated alias for one release.
- **Depends on:** T28.
- **Done when:** handlers in the tests receive plain events; a type test shows an event is assignable to a
  `Schema`-encodable struct; ghost tests cover unknown key, wrong tag and missing ancestor.
- **Size:** L. **Risk:** high (the most-used type in consumer code).

## Decisions that bind it

- **DR-15** — The key-value store leaves the build in 0.1 (KV00) and is rebuilt in 0.2. Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them. No compatibility is kept. (`docs/decisions/README.md` DR-15 (decided))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).

## Scope

**In:**

The part above; callers read plain events; the projector handler contexts are PR81.

**Out (later todos; do not start them):**

`withAncestors` and projector handler contexts (PR81); the migration-cache bound (E01, done in PR23).

## Done when

- A type test: an event is assignable to a `Schema`-encodable struct.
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

`src/GraphNode.ts`, `src/LiveEventNodeBuilder.ts` → `src/Event.ts`, the store files, `src/CommandRegistry.ts`, callers.

## Risks and defaults

- The most-used type in consumer code; the changeset must list the field mapping (`backlinks` → `parents`, etc.).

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
