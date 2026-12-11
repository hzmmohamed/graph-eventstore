# Migrating the first consumer (RouteLab)

**Status:** plan, 2026-12-11, written for review round 1 (findings C-03, C-20). The execution pull requests live
in RouteLab's repository; this file is what the library owes them. Todos RL01–RL03, Q08, RW02.

## 1. How RouteLab consumes the library

Until 0.1 is on npm: a git dependency pinned to a tag of this repository, bumped by a RouteLab pull request per
checkpoint (decision register DR-13). After 0.1: the npm packages, pinned to an exact version.

## 2. The canary (RL01, milestone 0.1)

`fixtures/consumer/` holds a sanitised export of RouteLab's event registry and command definitions: tag names and
payload schemas kept (they are already the domain's vocabulary, not data), no events, no deployment facts. A CI
job type-checks it and runs its command tests against the library's HEAD. A library pull request that breaks it
either fixes the break or adds the exact replacement to the current checkpoint's list (section 4). The fixture is
also the realistic registry the type-cost benchmark (T04, R05) measures.

## 3. The production audit (RL02, milestone 0.1, read-only)

Run by the owner on a production snapshot before T06, T07, T18, T24 and T36 land, with queries in
`scripts/audit/`:

| Query | Why |
|---|---|
| Events whose backlink parents are absent | T18 refuses them on re-append and sync (rule 1) |
| Rows that do not decode under the current registry | T24 reports them on every store |
| `occurredAt` with a fraction, or outside a plausible range | the id format truncates to whole ms |
| Strings containing NFD sequences, U+0000 or lone surrogates | the id format (version 0 → 1 equivalence, `spec/event-id.md` §7) |
| Events of deprecated tags written after their deprecation | evolution rule 4 |
| Ids that do not re-hash from stored content | integrity |
| Size of `_sync_status`; count of rows per tag | T07; storage classes later |
| Observation tags carrying actor backlinks, with counts | identity decision 4 (DR-R2) |
| Plain fields that hold personal data, per tag | DR-R3 |

**Done when** each finding has a decided remedy: a repair event, a history rewrite (`evolution.md` §5), or
accepted and documented. T06, T07, T18, T36 and T40 depend on it.

## 4. Checkpoints (RL03)

One RouteLab pull request per checkpoint, each with the list of what breaks and the exact replacement, and a
rehearsal of every DDL migration on a production snapshot.

| Checkpoint | After | What changes for RouteLab |
|---|---|---|
| A | the 0.1 core (filters, chains, registry refusals, `group` → `domain`) | multi-filter reads become explicit `Filter.or` (the grep list from T22); `registry.eventId` is a free function; duplicate tags and bad backlinks fail at definition |
| B | positions and capabilities (T27, T28) | `x-required-event-seq` becomes the commit token header; `lastSequenceNumber` → `position`; store files and service names; the plain event type (T29) |
| C | commands (T32–T35) | `userData` → request context; "invariants" → requirements; `execute` returns ids; the typed command registry |
| D | packages (T43, T44a) | imports from the published packages |
| E | 0.2 sync | the phone app on `-kv` and `-sync`; authoring classes declared on every device-emitted tag; protocol version in the handshake; key-value layout migration under unsynced data (MG02) |
| F | 0.3 materialisation | declared projectors as queries (Q08), tables byte-compatible; drain and wake replaced by the Alchemy Layers (L05b, L06), deleting the stack glue listed in `alchemy-integration.md` §4.3 (formerly L17) |
| G | 0.4 identity | the actor from the `Authentication` port with the OIDC adapter for better-auth (I06); the policy compiled to row-level security (A10), with RouteLab's 13 classes from spike A12; personal fields for new tags; rewrites for chosen existing ones (DR-R3) |

## 5. Projectors (Q08, milestone 0.3)

RouteLab runs 15 imperative projectors and about 19 declared ones, read through PostGraphile.

- **Declared projectors** become queries with `Materialize.alwaysWarm()` and `Query.accelerate(Postgres.table(…))`
  through the existing emitter. The generated DDL and the PostGraphile smart tags stay byte-identical (a snapshot
  test against today's emitter output), so the GraphQL schema does not change. One RouteLab projector is migrated
  first, through the canary fixture, as the proof.
- **Imperative projectors** stay on the private `legacy-projectors` package (T45) until each is rewritten as a
  query. RouteLab's migration plan keeps the per-projector list, ordered by how often each is read.

## 6. Per-tag decisions RouteLab owes

From the decision register: DR-R1 (`DataCollection`), DR-R2 (actor backlinks on observations, before more
production data), DR-R3 (which personal fields to rewrite). DR-R2 changes ids of the tags it touches, so it is a
history rewrite (RW02) if taken after data exists.
