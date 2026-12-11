# PR02: Decision notes: deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01)

**PR title:** `docs(decisions): deployment-boundary note (L01), the signatures T27 changes (Q01), designs marked accepted (PD01)`  
**Branch:** `pr/02-decision-notes`  
**Todos:** Q01, PD01, L01  
**Depends on:** nothing  
**Wave:** 1 · **Size:** S (½ d)  
**Unblocks:** [PR42](PR42-query-fold-engine.md), [PR59](PR59-deployment-manifest.md), [PR65](PR65-positions-contract-memory.md), [PR87](PR87-alchemy-skeleton.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

The owner has accepted the query design (DR-07), the personal-data design (DR-08) and the deployment boundary (DR-09), so no owner session is needed. What remains are three short documents: L01's decision note, Q01's list of every signature the positions work (T27a–c) changes, and the "accepted" status on the two design notes. This PR writes them; it changes no code.

## Context: what exists today

- `docs/architecture/queries.md` (status line: "design, 2026-12-11 … accepting it (DR-07) settles both"); §4 "Positions, frontiers and tokens" holds the decisions T27 implements but not the list of signatures.
- `docs/architecture/personal-data.md` (status line: "design, 2026-12-11"); DR-08 accepted it.
- `docs/architecture/alchemy-integration.md` §3.1 (the ports), §4.1 (what stays out of the core) and the L01 body; no `docs/decisions/2026-12-deployment-boundary.md` exists yet.
- The T27 body (in `docs/plans/2026-12-10-rebuild-todos.md`) lists the files positions touch: `Cursor.ts` → `Position.ts`, `FineGrainedContext.ts` → `ReadContext.ts`, `GraphEventStoreClient.ts`, the read and conflict-check paths of the stores, `ContextReads.ts`, `CommandBuilder.ts` (`atSequence`, `lastSequenceNumber`), `InMemoryProjector.ts`, `SyncServer.ts` cursors, the `projector/*` call sites of `queryStream(filters, max, from)`.
- `docs/decisions/README.md` lists DR-07, DR-08, DR-09 as decided; PR02's "blocking decisions" are all decided.

## Todos covered

**This PR's part:** Q01: write the list of every signature T27 changes (R2C-21) and mark `queries.md` accepted. PD01: mark `personal-data.md` accepted. L01: the whole todo.

### Q01. Owner accepts the query design, which also settles positions (absorbs T26)

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T01; DR-07 · **detail** [`architecture/queries.md`](../../../architecture/queries.md)
- **Review round 1:** Writing it was done in review round 1; what remains is acceptance and listing every signature T27 changes.
- **Review round 2:** An owner acceptance (a gate, not an agent thread), though an agent writes its PR: the list of every signature T27 changes is written in that PR (R2C-21).
- **Accepted 2026-12-11 (DR-07).** What remains, the list of signatures T27 changes and the accepted status on `queries.md`, is PR02.

**Detailed body:**

From `docs/architecture/queries.md`, §4 (copied; if the file has changed since, the file wins):

#### 4. Positions, frontiers and tokens: one family

Four designs of "up to where" existed: T26's opaque position, P06's key-vector positions, P09's commit tokens and
the evaluation's per-query frontier. They are one family, each a refinement of the one before:

| Value | Shape | Issued by | Used for |
|---|---|---|---|
| **Position** | opaque bytes with a store instance id; ordered within that instance | a store, on every append and read | `captureContext`'s `at`; `query({ from, upTo })`; subscription resume; a projector's checkpoint |
| **Frontier** | a map from source (a store instance, later a unit) to a position | an answer; a replica | "this answer includes everything up to these positions" |
| **Commit token** | a frontier restricted to the writer's source, plus the ids written | a command's result | `run(…, { after: token })` |
| **Key frontier** (later, placement) | per conflict key: `(unit, epoch, position)` | a placement unit | contexts that leave a store (P06) |

Decisions, which T27 implements:

- `Position` is opaque to callers and comparable only within one store instance. A store with a total order
  issues its sequence number inside it (`Sequenced` keeps the numeric view as a capability, contract rule 2). The
  key-value store issues a vector of per-writer heads it already tracks (KV near 578-597); its comparison is the
  pointwise order.
- `captureContext` returns `{ at: Position, … }`; `append({ validatedAgainst })` asks "any event matching the
  pinned expression after `at`?". `AppendResult.lastSequenceNumber` becomes `position`.
- A store instance id changes on restore from backup, so positions from before the restore are refused
  (`PositionFromAnotherInstance`), never silently compared.
- **Read-your-writes waits by position, not by id presence** (finding B-08). A token carries the writer's position
  per source; a replica answers once its applied position for that source has passed the token's, and a feed
  sends watermarks past events its filter drops. Checking that the token's ids are held is only a fast path. So a
  replica whose feed filters the written event out, or a reader not allowed to receive it, does not hang.
- On one store (milestone 0.1) the token's frontier is one position, and `after` needs no waiting: the engine
  reads at or past it. Across replicas (placement) the same token works unchanged.
- **Tokens written on a device.** A token a device issues names the device's own store instance, which the hub
  cannot wait on. The sync acknowledgement returns a hub token for the events it admitted, and the client swaps
  its local token for it.
- **Tokens that cannot be met fail fast.** A token naming a position beyond the issuing source's known head is
  refused at once (`PositionAhead`), and one naming a source the reader does not know fails at once, so a forged
  token never holds a server wait until its timeout.
- A token crosses the wire in a header the generated client sets. (RouteLab's `x-required-event-seq` becomes it
  at RouteLab's migration milestone, `docs/plans/routelab-migration.md`.)

### PD01. Owner accepts the personal-data design

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** DR-08 · **detail** [`architecture/personal-data.md`](../../../architecture/personal-data.md)
- **Review round 1:** Written in review round 1.
- **Review round 2:** An owner acceptance (gate). The design as amended in round 2 (erasure ledger, separate key-store database, writers encrypt to the hub, opaque `Personal<A>`).
- **Accepted 2026-12-11 (DR-08).** PR02 records the status on `personal-data.md`.

**Detailed body:**

_The design is the whole of `docs/architecture/personal-data.md`; read its status line and section headings. Accepted by the owner (DR-08); this PR only records that._

### L01. Decision note: ports and a manifest, never Alchemy in the core

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** DR-09 · **detail** [`architecture/alchemy-integration.md`](../../../architecture/alchemy-integration.md)
- **Accepted 2026-12-11 (DR-09);** PR02 writes the note.

**Detailed body:**

From `docs/architecture/alchemy-integration.md` (copied):

#### L01. Decision note: ports and a manifest, never Alchemy in the core

- **Goal:** record the boundary of section 4.1 and the port list of 3.1 before any code.
- **Files:** new `docs/decisions/2026-12-deployment-boundary.md`.
- **In scope:** the port list with owner todo per port; the rule "every deploy step is a core function first";
  the three Layers per port (values, `Config`, resources); the lint that forbids Alchemy imports outside the
  Alchemy package.
- **Out of scope:** any API.
- **Depends on:** nothing; the owner's acceptance is DR-09.
- **Done when:** the note is merged and T39, T44 and T47 link to it.
- **Size:** S. **Risk:** low.

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- **DR-08** — The personal-data design is accepted as amended in round 2: erasure ledger, separate key-store database, writer data keys wrapped to the hub, opaque `Personal<A>`. (`docs/decisions/README.md` DR-08 (decided 2026-12-11); `docs/architecture/personal-data.md`)
- **DR-09** — The deployment boundary: ports and a manifest, never Alchemy in the core, as written in `docs/architecture/alchemy-integration.md` §4.1. (`docs/decisions/README.md` DR-09 (decided 2026-12-11))
- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

- New `docs/decisions/2026-12-deployment-boundary.md` (L01): the boundary of `alchemy-integration.md` §4.1 and the port list of §3.1, with the owner todo per port; the rule "every deploy step is a core function first"; the three Layers per port (values, `Config`, resources); the lint that forbids Alchemy imports outside the Alchemy package (L04 implements it). Say "accepted by the owner on 2026-12-11 (DR-09)".
- Link the note from the T39, T44 and T47 bodies (in `docs/plans/2026-12-10-rebuild-todos.md`) and from L04's plan entry, and add it to `docs/decisions/README.md`'s DR-09 row ("Recorded in").
- A new section in `docs/architecture/queries.md` (after §4): "Signatures T27 changes", a table of every exported function, method or type whose signature changes with positions (today's signature → the new one → which of T27a/T27b/T27c changes it). Build it by grepping `packages/graph-eventstore/src` for `lastSequenceNumber`, `atSequence`, `fromSequence`, `sequenceNumber` parameters, `CursorToken`, `captureContext`, `queryStream(`, `queryCount(`, `subscribe(` and `getLatestSequenceNumber`, and checking each against `queries.md` §4. Exclude the key-value store (KV00).
- Status lines: `queries.md` and `personal-data.md` say "accepted by the owner on 2026-12-11 (DR-07 / DR-08)".
- The plan: mark Q01, PD01 and L01 done in their entries ("Done in PR02") and keep their rows in the index (later todos depend on them).

**Out (later todos; do not start them):**

- Any code. The positions implementation (T27a–c). Personal fields (PD02, 0.4).

## Done when

- The deployment-boundary note exists, is linked from T39, T44, T47, L04 and the register.
- `queries.md` has the signature table; every row names a real symbol (grep it) and the todo that changes it.
- Both design notes carry the accepted status. `pnpm` checks are unaffected (documents only), but the plan-graph check from PR01 must pass if PR01 has merged.

**Commands:**

Documents only: no code check applies. Run the plan-graph check if PR01 has merged (`scripts/plan-graph.ts`), and make sure every link you add resolves.

## Files likely touched

`docs/decisions/2026-12-deployment-boundary.md` (new), `docs/decisions/README.md`, `docs/architecture/queries.md`, `docs/architecture/personal-data.md`, `docs/plans/2026-12-10-rebuild-todos.md`, `docs/plans/2026-12-11-rebuild-plan.md`.

## Risks and defaults

- If a signature's fate is not settled by `queries.md` §4, write the row as "decided by T27a's PR" rather than inventing one.
- This PR runs in wave 1 beside PR01; if PR01 has not merged, there is no CI to run. Rebase on it if it merges first.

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
