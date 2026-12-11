# PR16: Event id v1 test vectors (the amended spec)

**PR title:** `test(ids): event id v1 test vectors from the amended spec (ID01)`  
**Branch:** `pr/16-event-id-vectors`  
**Todos:** ID01  
**Depends on:** [PR04](PR04-self-contained-tests.md)  
**Wave:** 3 · **Size:** S (½ d)  
**Unblocks:** [PR28](PR28-canonical-form-v1.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Generate `test-vectors/event-id-v1.json` from a reference function that follows `docs/spec/event-id.md` as amended in round 2, and add the test that checks the vectors. The vectors pin the format before the implementation (ID02) changes `EventHash`.

## Context: what exists today

- The spec is `docs/spec/event-id.md` (§1 id, §2 preimage, §3 canonical form, §4 personal fields, §5 identity modes, §6 receiver, §7 versions, §8 test vectors — §8 lists every case).
- `src/EventHash.ts` today: `canonicalStringify`, `hashCanonical`, `hashEvent`, `EventIdString` (pattern `^b[a-z2-7]+$`), `EventIdSchema`; golden hashes are pinned by `src/test/golden-hashes.test.ts`.
- No `test-vectors/` folder exists. `@noble/hashes` is a dependency.

### Builds on

- **PR04** (T02): Self-contained tests; the Postgres CI job becomes required.

## Todos covered

### ID01. The event id format v1 as a normative spec with test vectors

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** T02; DR-04, DR-05 · **detail** [`spec/event-id.md`](../../../spec/event-id.md)
- **Review round 1:** Spec written in review round 1; this todo generates `test-vectors/event-id-v1.json` from a reference function and adds the vector test.
- **Review round 2:** Generates the vectors from the spec as amended in round 2 (derived salts and nonces, `rev`, personal array elements, absent optionals, recommended schema encodings, the receiver-side refusals); the vector suite also runs under Hermes once 0.2 adds that job.

**Detailed body:**

From `docs/spec/event-id.md`, §7, §8 (copied; if the file has changed since, the file wins):

#### 7. Versions

- The **id format version** is a property of a registry (`Registry.idFormat`, default `1`) and is stamped in each
  store's layout record (`docs/architecture/evolution.md` §4). A store refuses to open a registry with another
  version.
- The sync handshake carries it; peers with different versions refuse to exchange events
  (`IdFormatMismatch`).
- Today's ids are **version 0**. Version 0 and version 1 agree on every event without NFD strings, U+0000, lone
  surrogates, personal fields or occurrence nonces. A store with existing data is read as version 1 after an
  audit confirms it has none of the first three (RouteLab's at its migration milestone, todo RL02).

#### 8. Test vectors

`packages/graph-eventstore/test-vectors/event-id-v1.json` (todo ID01) lists, for each case, the preimage, its
canonical bytes in hex and the id: every scalar kind; key ordering with non-ASCII keys; `null` against an absent
member; numbers at the edges of `Number::toString` (`1e21`, `1e-7`, `-0`); an NFD input and its NFC form;
optional and union backlinks; a personal field with a salt derived from a fixed test seed; a personal array
element with its index in the path; an absent optional personal field; an `occurrence` tag whose nonce is derived
from a fixed seed, round-tripped through decode and encode with the id unchanged; a reaction's derived seed; two
revisions of one tag, showing `rev` outside the preimage; the encoded form of each recommended schema (dates and
times, `BigDecimal`, `Geo`); and the refused inputs (U+0000, a lone surrogate, `NaN`, an NFD string arriving at a
receiver). Every store's test suite and any second implementation must reproduce them, and the suite also runs
under Hermes (`operations.md` §5).

## Decisions that bind it

- **DR-04** — JCS canonical form (RFC 8785), NFC strings, NUL and lone surrogates refused, whole-millisecond time, personal fields as commitments, identity modes; amended in round 2: salts and occurrence nonces derived from a per-command seed (§4.1), the payload revision recorded as `rev` outside the preimage (§2), receivers check canonical form (§6), the encodings of recommended schemas pinned by vectors. (`docs/decisions/README.md` DR-04 (decided 2026-12-11); `docs/spec/event-id.md`)
- **DR-05** — One slot, `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }`. `content` for tags with an actor backlink; `occurrence` required by lint for tags with neither an actor backlink nor a natural key; a tag with a personal field declares a key over non-personal fields or acknowledges `content-per-run`; reactions derive their nonce from the trigger. (`docs/decisions/README.md` DR-05 (decided 2026-12-11))
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

- A reference implementation used only to generate and check the vectors (e.g. `packages/graph-eventstore/test-vectors/reference.ts`): JCS (RFC 8785) canonical bytes, NFC, the refusals, derived salts and nonces from a fixed test seed, `rev` outside the preimage, personal array elements with their index, absent optionals, the recommended schemas' encodings.
- `test-vectors/event-id-v1.json` with every case of §8, each with the preimage, canonical bytes in hex and the id (or the refusal).
- A vitest file that loads the JSON and checks the reference function reproduces every case, plus a script to regenerate it.

**Out (later todos; do not start them):**

Changing `EventHash.ts` (ID02, PR28); identity modes in the registry (ID03); running under Hermes (0.2).

## Done when

- The vector file covers every bullet of spec §8 (list them in the PR body with their case names).
- The test passes; regenerating produces no diff.
- Where today's `hashEvent` already agrees (no NFD, NUL, lone surrogate, personal field or nonce), a test shows the vector id equals `hashEvent`'s (spec §7: v0 and v1 agree there).

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`packages/graph-eventstore/test-vectors/` (JSON, reference, generator), `src/test/eventIdVectors.test.ts`.

## Risks and defaults

- Ambiguity in the spec: if a case is underspecified, choose the reading that keeps v0 and v1 equal where §7 says they agree, write the choice as a one-line note under the spec's §8 in this PR, and list it in the PR body. That is a spec clarification, not a new decision; only if it would change DR-04's content, stop and ask.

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
