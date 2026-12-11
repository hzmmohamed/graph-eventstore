# PR34: Identity modes per tag and the seal() lint

**PR title:** `feat(ids): identity modes per tag and the seal() lint (ID03)`  
**Branch:** `pr/34-identity-modes`  
**Todos:** ID03  
**Depends on:** [PR08](PR08-registry-refusals-seal.md), [PR15](PR15-registry-domain-fingerprint.md), [PR28](PR28-canonical-form-v1.md)  
**Wave:** 5 · **Size:** S (½ d)  
**Unblocks:** nothing in 0.1

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Each tag declares how its id is formed — `content`, `content-per-run`, `occurrence` (with a derived nonce) or `{ key: [...] }` — and `seal()` refuses a registry whose tags break the lint: a tag with no actor backlink needs `occurrence` or a key; a tag with a personal field needs a key or `content-per-run`.

## Context: what exists today

- After PR08/PR15: `seal()` really freezes the registry and tags carry an optional `domain`. After PR28: `EventHash` implements v1, including the reserved `$nonce` member and nonce derivation from a per-command seed.
- Spec §5 (identity modes) and §4.1 (derived salts and nonces).

### Builds on

- **PR08** (T11 (first half)): Registry: refusals, real seal, deletions.
- **PR15** (T11 (second half)): Registry: group → domain, `Registry.fingerprint`, un-exports.
- **PR28** (ID02): Canonical form v1 in EventHash; rev, reserved members, receiver checks; golden vectors.

## Todos covered

### ID03. Identity modes per tag (`content`, `occurrence` with a nonce) and the `seal()` lint

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** S · **depends on** ID02, T11; DR-05 · **detail** [`spec/event-id.md`](../../../spec/event-id.md) §5
- **Review round 2:** One slot syntax: `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }`; the lint requires `occurrence` or a key for tags with no actor backlink, and a key or `content-per-run` for tags with a personal field (spec §4.1, §5).

**Detailed body:**

From `docs/spec/event-id.md`, §5 (copied; if the file has changed since, the file wins):

#### 5. Identity modes

Content addressing makes two recordings of identical content one event. That is right for a fact whose identity
is its content (a package registered with a given code by a given act), and wrong for an occurrence (two counters
each counting one microbus in the same millisecond). Every tag declares its mode in one slot, the same in this
spec, `target-api.md` §1 and DR-05:

```ts
identity: "content" | "content-per-run" | "occurrence" | { key: ReadonlyArray<string> }
```

| Mode | Preimage | Default for |
|---|---|---|
| `content` | as above | tags with an actor backlink and no personal field (decision 4 puts an actor backlink on every act) |
| `content-per-run` | as above; the derived salts make equal content from two runs two events (section 4.1) | the acknowledgement a tag with a personal field and no natural key must give |
| `occurrence` | the payload gains `"$nonce": <16 bytes, base32>`, derived as section 4.1 says and kept in the stored payload | required, by a `seal()` lint, for tags with neither an actor backlink nor a declared natural key |
| `{ key: [...] }` | as `content`; the named non-personal fields (and backlinks) are what make two recordings one fact | tags whose identity is a natural key, such as a time bucket (`{ key: ["bucket"] }`) |

An `occurrence` tag recorded twice is two events; a retry of the same chain derives the same nonce, so idempotent
append still holds for retries.

**Derived events.** An event emitted by a reaction takes its nonce and salts from the reaction's seed (section
4.1), so every delivery and every replica running the reaction appends the same ids. Time-bucket events appended
by a `Schedule` port declare `identity: { key: ["bucket"] }`, so every replica's port appends one event per
bucket. `queries.md` §8 relies on both.

## Decisions that bind it

- **DR-05** — One slot, `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }`. `content` for tags with an actor backlink; `occurrence` required by lint for tags with neither an actor backlink nor a natural key; a tag with a personal field declares a key over non-personal fields or acknowledges `content-per-run`; reactions derive their nonce from the trigger. (`docs/decisions/README.md` DR-05 (decided 2026-12-11))
- **DR-04** — JCS canonical form (RFC 8785), NFC strings, NUL and lone surrogates refused, whole-millisecond time, personal fields as commitments, identity modes; amended in round 2: salts and occurrence nonces derived from a per-command seed (§4.1), the payload revision recorded as `rev` outside the preimage (§2), receivers check canonical form (§6), the encodings of recommended schemas pinned by vectors. (`docs/decisions/README.md` DR-04 (decided 2026-12-11); `docs/spec/event-id.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Spec §5 and the round-2 note: one slot `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }` in `.add`'s options; the id computation honours it (occurrence adds the derived nonce; a key hashes only the key fields plus tag and backlinks, per spec); the lint in `seal()` with errors naming the tag and the fix. How does the lint know a backlink is an actor backlink? Use the actor-marked backlink of the spec/identity decision if the registry has one; otherwise an option on the backlink (`actor: true`) — say which in the PR.

**Out (later todos; do not start them):**

Personal fields themselves (PD02); reactions (0.3).

## Done when

- Vectors for each mode from PR16 pass through `hashEvent`.
- Lint tests: a tag with no actor backlink and no mode is refused at `seal()`; with `occurrence` it passes; a tag with a personal field and plain `content` is refused.
- The fixtures and the example declare modes where the lint requires them. API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start

## Files likely touched

`src/EventRegistry.ts`, `src/EventHash.ts`, `examples/`, test fixtures, `src/test/registry-evolution.test.ts` or a new `IdentityModes.test.ts`.

## Risks and defaults

- Default mode when unspecified: `content` (spec); the lint then forces the explicit choice where content would collide.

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
