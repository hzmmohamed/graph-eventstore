# Migrating the first consumer (RouteLab): the final milestone

**Status:** plan, 2026-12-11, written for review round 1 (findings C-03, C-20) and rewritten after review round 2
by the owner's decisions (`../decisions/2026-12-review-round-2.md` items 1 and 2). It is the plan of the
**RouteLab migration** milestone, which starts only once the library has reached its mature form and APIs. The
execution pull requests live in RouteLab's repository; this file is what the library owes them. Todos RL01–RL09
in [`2026-12-11-rebuild-plan.md`](2026-12-11-rebuild-plan.md), milestone "RouteLab migration".

## 1. What changed in round 2

- **No library milestone waits on RouteLab.** The production audit (RL02) and the checkpoints (RL03–RL09) gated
  0.1–0.4; they now all sit in this milestone. Nothing in 0.1–0.4 matches RouteLab's existing ids or waits on its
  production data.
- **RouteLab keeps its own copy** of the package in its monorepo and runs on it unchanged until this milestone. It
  takes no git dependency on this repository (DR-13 withdrawn).
- **No compatibility with today's code.** The library replaces or removes today's sync, key-value, leases and
  relational projector code as its new modules land (DR-15); nothing is kept in private packages for RouteLab.
  The migration tool translates ids and shapes when this milestone comes.
- **RouteLab's domain stays out of this repository** (DR-17). The library tests against the synthetic
  shipping-company model (`../architecture/target-api.md`); the consumer canary runs in RouteLab's repository.

## 2. The canary (RL01, in RouteLab's repository)

A CI job in RouteLab's repository type-checks RouteLab's event registry and command definitions against a chosen
version of the library and runs its command tests. It starts when this milestone starts; until then RouteLab's
copy does not move. This repository holds no export of RouteLab's registry.

## 3. The production audit (RL02, read-only, run by the owner)

Run on a production snapshot at the start of this milestone, with queries kept in RouteLab's repository (they read
RouteLab's production schema, and this repository is public). The steps that depend on its findings are RL03 onward,
not any library todo.

| Query | Why |
|---|---|
| Events whose backlink parents are absent | rule 1 (T18) refuses them on re-append and sync |
| Rows that do not decode under the current registry | T24 reports them on every store |
| `occurredAt` with a fraction, or outside a plausible range | the id format truncates to whole ms |
| Strings containing NFD sequences, U+0000 or lone surrogates | the id format (version 0 → 1 equivalence, `../spec/event-id.md` §7) |
| Events of deprecated tags written after their deprecation | evolution rule 4 |
| Ids that do not re-hash from stored content | integrity |
| Size of `_sync_status`; count of rows per tag | T07; storage classes |
| Observation tags carrying actor backlinks, with counts | identity decision 4 (DR-R2) |
| Plain fields that hold personal data, per tag | DR-R3 |
| Payloads whose shape no current revision decodes without excess properties | the recorded `rev` and strict decoding (`../spec/event-id.md` §2) |

**Done when** each finding has a decided remedy, written in RouteLab's repository: a repair event, a history
rewrite (`../architecture/evolution.md` §5), a step in the migration tool, or accepted and documented.

## 4. Steps

One RouteLab pull request per step, each with the list of what breaks and the exact replacement, and a rehearsal of
every DDL migration on a production snapshot. The steps follow the library's milestones, but they run only in this
milestone, against the library as it then is.

| Step | Library content it adopts | What changes for RouteLab |
|---|---|---|
| RL03 (A) | the 0.1 core (filters, chains, registry refusals, `group` → `domain`) | multi-filter reads become explicit `Filter.or`; `registry.eventId` is a free function; duplicate tags and bad backlinks fail at definition |
| RL04 (B) | positions, capabilities, plain events (T27, T28, T29) | `x-required-event-seq` becomes the commit token header; `lastSequenceNumber` → `position`; store files and service names; the plain event type |
| RL05 (C) | commands and requirements (T32–T35, Q04) | `userData` → request context; "invariants" → requirements; `execute` returns ids; the typed command registry |
| RL06 (D) | the published packages (T43, T44a, T47) | imports from the published packages |
| RL07 (E) | 0.2 sync | the phone app on `-kv` and `-sync`; authoring classes and write relations declared on every device-emitted tag; protocol version in the handshake; the phone's existing key-value data translated by the migration tool into the 0.2 layout |
| RL08 (F) | 0.3 materialisation | declared projectors as queries (Q08); drain and wake from the Alchemy Layers (L05b, L06), deleting the stack glue listed in `../architecture/alchemy-integration.md` §4.3; imperative projectors rewritten as queries, ordered by how often each is read |
| RL09 (G) | 0.4 identity | the actor from the `Authentication` port with the bearer-token adapter for better-auth (I06); the policy compiled to row-level security (A10), with RouteLab's 13 classes from spike A12; personal fields for new tags; rewrites for chosen existing ones (DR-R3) |

## 5. The migration tool

Where the library's ids or layouts differ from RouteLab's stored data (id format version 0 against 1 for the
cases the audit finds, actor backlinks dropped from observations, plain personal fields made commitments, the
key-value layout), the tool writes a new history and an alias table (`../architecture/evolution.md` §5) rather
than the library keeping old shapes alive. It is built in this milestone, on RW02.

## 6. Per-tag decisions RouteLab owes

From the decision register: DR-R1 (`DataCollection`), DR-R2 (actor backlinks on observations), DR-R3 (which
personal fields to rewrite). DR-R2 changes ids of the tags it touches, so it is a history rewrite (RW02).
