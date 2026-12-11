# PR70: Read-your-writes by token on one store

**PR title:** `feat(queries): read-your-writes by token on one store (Q03)`  
**Branch:** `pr/70-read-your-writes`  
**Todos:** Q03  
**Depends on:** [PR09](PR09-command-returns-ids.md), [PR42](PR42-query-fold-engine.md), [PR67](PR67-positions-callers.md)  
**Wave:** 14 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

`run(query, params, { after: token })` answers including the writes the token names. On one store no waiting is needed: the engine reads at or past the token's position; a token naming a position beyond the head or an unknown source fails at once.

## Context: what exists today

- `docs/architecture/queries.md` §3–4. PR67 made the commit token a position; PR42 has the engine. The live engine (`Queries.watch`) is U03 (0.2).

### Builds on

- **PR09** (T32): A command returns what it created; emits checked (sequence-number token until T27a).
- **PR42** (Q02): Query, Fold (kit form) and the one-shot reference engine.
- **PR67** (T27a (second half)): Positions: callers (commands, contexts, in-memory projector, sync cursors, projector reads).

## Todos covered

### Q03. Read-your-writes by token on one store

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** Q02, T32, T27a · **detail** [`architecture/queries.md`](../../../architecture/queries.md) §3–4
- **Review round 2:** Trimmed (R2C-18): on one store `run(q, p, { after: token })` needs no waiting. The live engine (`Queries.watch`) moves to U03 in 0.2 with its first consumers.

**Detailed body:**

From `docs/architecture/queries.md`, §3, §4 (copied; if the file has changed since, the file wins):

#### 3. Running

| Call | Meaning |
|---|---|
| `Queries.run(q, params)` | Fold the sources as of the store's current head |
| `Queries.run(q, params, { after: token })` | The answer includes every event the token names (read-your-writes) |
| `Queries.run(q, params, { upTo: frontier })` | The answer as of a frontier (used by `Verify` and by reproducible reports) |
| `Queries.watch(q, params)` | A stream of answers; one subscription per `(query, params)` however many watchers. Milestone 0.2 (U03), with its first consumers; 0.1 ships `run` only |

The reference engine (Q02) folds `store.query(sources)` in process; it is the oracle every faster path (fold
caches, SQL accelerators) is tested against.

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

## Decisions that bind it

- **DR-07** — The query design is accepted and settles positions. Until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value. (`docs/decisions/README.md` DR-07 (decided 2026-12-11); `docs/architecture/queries.md`)
- **Contract rule 2** — Reads and contexts take an opaque `Position`; sequence numbers become the `Sequenced` capability. (`docs/decisions/2026-12-contract-rules.md` §2)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

§3–4 trimmed (R2C-18): `after` on `run`; `PositionAhead` and an unknown-source error fail fast.

**Out (later todos; do not start them):**

Waiting across replicas; `Queries.watch` (U03, 0.2).

## Done when

- A test: execute a command, run a query with `after: token`, the answer includes the write; a forged token beyond the head fails with `PositionAhead` at once.
- API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- the import-cycle check (PR06)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/QueryEngine.ts` (or `Query.ts`), tests.

## Risks and defaults

- None beyond the body.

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
