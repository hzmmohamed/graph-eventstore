# PR28: Canonical form v1 in EventHash; rev, reserved members, receiver checks; golden vectors

**PR title:** `feat(ids): canonical form v1 in EventHash — JCS, NFC, refused strings, rev, reserved members, receiver checks, golden vectors (ID02)`  
**Branch:** `pr/28-canonical-form-v1`  
**Todos:** ID02  
**Depends on:** [PR16](PR16-event-id-vectors.md)  
**Wave:** 4 · **Size:** M (1 d)  
**Unblocks:** [PR34](PR34-identity-modes.md)

This file is a complete brief for one pull request of milestone 0.1 of graph-eventstore. It assumes nothing but the repository.

## Goal

Make `EventHash` produce v1 ids as the spec defines and PR16's vectors pin: JCS canonical form, NFC strings, refused NUL and lone surrogates, the reserved commitment form for personal fields, `rev` outside the preimage, strict decoding, and receiver-side canonical checks on every store's replicated insert.

## Context: what exists today

- `src/EventHash.ts` (237 lines): `canonicalStringify` (custom, not JCS), `hashCanonical`, `hashEvent`, wire helpers. `src/test/golden-hashes.test.ts` pins existing ids; `src/test/EventHash.test.ts`.
- PR16 added `test-vectors/event-id-v1.json`, a reference function and a vector test.
- Stores' replicated insert: `insertReplicatedEvent` in the memory, SQLite and Postgres store files.

### Builds on

- **PR16** (ID01): Event id v1 test vectors (the amended spec).

## Todos covered

### ID02. Canonical form v1 in `EventHash`: JCS, NFC, refused strings, the reserved commitment form, golden vectors

**Plan entry** (`docs/plans/2026-12-11-rebuild-plan.md`; it wins over the body: ids, dependencies, size, notes, amendments and any "Done when (0.1)"):

- **Milestone** 0.1 · **size** M · **depends on** ID01; DR-04, DR-08 · **detail** [`spec/event-id.md`](../../../spec/event-id.md) §3–4
- **Review round 1:** Existing golden hashes must not change for payloads with no NFD string, NUL or lone surrogate; checking existing data is RL02's, in the RouteLab migration milestone. `Personal.field` itself is PD02 (0.4); only the commitment encoding and its vectors ship here.
- **Review round 2:** Implements the amended spec: the reserved `$nonce` and `$personal` members declared in the payload schema, `rev` in the stored form outside the preimage, strict decoding (`onExcessProperty: "error"`), and the receiver-side canonical checks (`PayloadNotCanonical`) on every store's replicated insert.

**Detailed body:**

From `docs/spec/event-id.md`, §3, §4 (copied; if the file has changed since, the file wins):

#### 3. Canonical form

The canonical form is **JSON Canonicalization Scheme, RFC 8785 (JCS)**, applied to the preimage after these
rules:

1. **Members whose value is `undefined` are omitted.** `null` is kept: it survives a JSON round trip, so it is
   content. Arrays keep their order; an `undefined` element is `null`.
2. **Object members are sorted by UTF-16 code units** (JCS's rule; the same as JavaScript's default `sort`).
3. **Numbers** are written as ECMAScript's `Number::toString` (JCS's rule). Non-finite numbers are refused at
   encode time. A schema that needs exact decimals or large integers encodes them as strings.
4. **Strings are NFC-normalised** in the payload encode step, before hashing, for every string the schema
   produces, including object keys that come from data. A field that must keep its exact code points declares
   `Canonical.raw` and is hashed as given.
5. **Refused strings.** A string containing U+0000, or a lone surrogate, fails to encode with
   `PayloadNotCanonical`. Postgres `jsonb` refuses both, so accepting them elsewhere would leave a chain that
   can never reach the hub.
6. **Dates and times inside payloads** are whatever the schema encodes them to (an ISO string for
   `S.DateTimeUtc`); the canonical form does not interpret them. Because that makes ids depend on a schema
   library's encoding, the library wraps the schemas it recommends for payloads (dates and times, `BigDecimal`,
   the `Geo` types) and the test vectors pin each one's encoded form (section 8): an Effect upgrade that changes
   an encoding fails the vectors instead of forking ids.

**Equivalence with today.** For every payload that contains no NFD string, no U+0000 and no lone surrogate, rules
1–3 produce exactly the bytes `canonicalStringify` produces today, so existing ids are unchanged. Stored events
keep their stored encoded payload and are re-hashed from it, never re-encoded, so an old event with an NFD string
keeps its id; NFC applies to new appends. Before a store with existing data adopts version 1, an audit counts the
events that would differ (for RouteLab, todo RL02 in its migration milestone).

#### 4. Personal fields: salted commitments

A payload field declared `Personal.field(schema, { subject })` (the design is in
`docs/architecture/personal-data.md`) does not enter the preimage as its value. It enters as a commitment:

```
commitment = { "$personal": "b" ‖ base32lower_nopad( SHA-256( salt ‖ UTF-8( canonical(value) ) ) ) }
```

- `salt` is 16 bytes, **derived** as section 4.1 says, unique per (event, field path), and secret. It lives only
  in the encrypted sidecar, next to the value. Receivers verify `H(salt ‖ value)` whatever produced the salt, so
  the derivation is the writer's obligation, not part of what a receiver checks.
- `canonical(value)` is section 3 applied to the field's encoded value.
- The stored payload holds the commitment in place of the value, so the stored payload, the wire payload and the
  preimage agree byte for byte. Readers that hold the subject's key replace the commitment with the value on
  decode; readers that do not see `Personal.Redacted`, and after erasure `Personal.Erased`.

Consequences, which are the point:

- **Erasure changes no id.** Destroying the subject's key makes the value and the salt unreadable; the commitment
  stays and still verifies the id.
- **No dictionary attack.** Without the salt, a commitment reveals nothing about a low-entropy value such as a
  name. An unsalted hash would.
- **Ids of stubs and known ids carry no personal content.** A copy that keeps only ids past a horizon keeps
  nothing that names a person.
- **Equality without plaintext.** Uniqueness requirements over a personal field ("one account per email address")
  use a keyed blind index, `HMAC(deploymentKey, NFC(value))`, kept in the hub's index and never in the preimage.

**Several subjects in one field.** A personal field inside an array names its subject per element
(`Personal.field(schema, { subject: (element) => element.person })`); its commitment and sidecar path carry the
element's index. A `seal()` lint refuses `Personal.field` as a record key (commitments replace values, not keys)
and a personal field nested inside another. An optional personal field that is absent has no commitment, so a
receiver learns that it is absent: presence is not hidden, and the documentation says so.

##### 4.1 Where salts and nonces come from

Salts (section 4) and occurrence nonces (section 5) are derived, not drawn fresh, so that a retry, a duplicate
delivery or a second replica produces the same bytes and therefore the same ids:

```
seed  = 32 bytes, chosen once per command invocation (see below)
salt  = HMAC-SHA256(seed, "ges/salt/v1"  ‖ tag ‖ 0x00 ‖ fieldPath ‖ 0x00 ‖ indexInChain)[0..16]
nonce = HMAC-SHA256(seed, "ges/nonce/v1" ‖ tag ‖ 0x00 ‖ indexInChain)[0..16]
```

`indexInChain` is the event's position in the drafted chain, as a decimal string; `fieldPath` includes array
indexes. The seed is:

| Writer | Seed |
|---|---|
| A command run through a surface | 32 random bytes the client generates and sends as the request's idempotency key; a client retry after a timeout resends it, so a write that committed before the timeout is not appended twice |
| A command run in process | 32 random bytes generated when the run starts, kept across the library's conflict retries (`retryOnConflict`) |
| A command on a device | as in process, persisted with the draft until the hub acknowledges it |
| A reaction | `HMAC-SHA256(reactionKey, triggeringEventId ‖ reactionName)`, so every delivery and replica agrees |
| A history rewrite | `HMAC-SHA256(rewriteKey, oldEventId)`; devices that apply the alias map receive `rewriteKey` with it, or receive the rewritten events |

The seed is as secret as the salts it yields: it is never stored with the event, never logged, and sent only
over an authenticated channel. A modified writer can choose any seed; that only lets it choose its own salts,
which it could already do.

**Content identity and personal fields.** Two independent writers that record the same content with different
seeds produce different salts, so two events. For a tag with a personal field, content identity therefore holds
per command run, not across writers. A `seal()` lint requires such a tag either to declare a natural key over
non-personal fields (`identity: { key: [...] }`, section 5), or to acknowledge per-run identity
(`identity: "content-per-run"`).

The commitment form is reserved in version 1 from the first publication, even though `Personal.field` itself
ships in milestone 0.4 (todo PD02). Tags published before then with plain personal fields stay un-erasable
except by a history rewrite (`docs/architecture/evolution.md` §5); the 0.1 documentation says so.

## Decisions that bind it

- **DR-04** — JCS canonical form (RFC 8785), NFC strings, NUL and lone surrogates refused, whole-millisecond time, personal fields as commitments, identity modes; amended in round 2: salts and occurrence nonces derived from a per-command seed (§4.1), the payload revision recorded as `rev` outside the preimage (§2), receivers check canonical form (§6), the encodings of recommended schemas pinned by vectors. (`docs/decisions/README.md` DR-04 (decided 2026-12-11); `docs/spec/event-id.md`)
- **DR-08** — The personal-data design is accepted as amended in round 2: erasure ledger, separate key-store database, writer data keys wrapped to the hub, opaque `Personal<A>`. (`docs/decisions/README.md` DR-08 (decided 2026-12-11); `docs/architecture/personal-data.md`)
- Vocabulary: `docs/decisions/2026-12-domains-and-vocabulary.md` (domain, requirement and every other word used here).
- No compatibility aliases are kept (round-2 decision 1, DR-15); the key-value store is out of 0.1 (KV00).

## Scope

**In:**

Spec §3–4 and the round-2 note: JCS (RFC 8785) serialisation, NFC normalisation of strings, refusal of U+0000 and lone surrogates and `NaN`, whole-millisecond time; the reserved `$nonce` and `$personal` members declared in the payload schema; `rev` stored outside the preimage; decoding with `onExcessProperty: "error"`; `PayloadNotCanonical` raised by every store's replicated insert for a non-canonical payload. Only the commitment encoding and its vectors ship; `Personal.field` itself is PD02 (0.4).

**Out (later todos; do not start them):**

Identity modes in the registry and the lint (ID03, PR34); `Personal.field` (PD02); checking existing production data (RL02, RouteLab's milestone).

## Done when

- `hashEvent` reproduces every vector of `event-id-v1.json` (the vector test now runs against `EventHash`, not only the reference).
- `golden-hashes.test.ts` is unchanged (existing golden hashes do not change for payloads with no NFD string, NUL or lone surrogate).
- A conformance case: a replicated insert of a non-canonical payload fails with `PayloadNotCanonical` on all three stores.
- Postgres suite on 16 and 17 and SQLite pass (paste summaries). API report and changeset updated.

**Commands:**

At the repository root, all green (plus anything else `.github/workflows/` runs on `main` when you start):

- `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`
- the plan-graph check (`scripts/plan-graph.ts`, as PR01 wired it into `package.json` and CI)
- the API report check if PR05 has merged when you start (regenerate and commit the reports)
- a changeset whenever an API report changed, if PR11's check exists when you start
- **SQL store touched:** `docker compose up -d`, then `pnpm test` with `GES_PG_URL` set for Postgres 16 and again for 17 (the two URLs in the root README, from PR01/PR04); paste both summary lines

## Files likely touched

`src/EventHash.ts`, the three store files (replicated insert), `src/test/golden-hashes.test.ts` (unchanged), `src/test/EventHash.test.ts`, the vector test, conformance case file.

## Risks and defaults

- If a golden hash changes, stop: that contradicts the spec's §7 promise. Find the canonicalisation difference (likely number formatting or key order with non-ASCII keys) and fix it, or list the payload and ask with the question tool (DR-04).
- JCS number formatting must follow ECMAScript `Number::toString`; do not hand-roll it differently from the reference in PR16.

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
