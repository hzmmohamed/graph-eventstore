# Operations: backups, observability, errors, performance, testing, cost

**Status:** design, 2026-12-11, written for review round 1 (findings B-13, C-13, C-17, C-23, C-24, C-25, C-26).
Decision register DR-14. Todos BK01, T51, ER01, PF01, PF02, Q09, REL01, DOC04. Amended by review round 2 (R2A-16,
R2A-19, R2A-24, R2B-02, R2C-19).

## 1. Backups and restore

**What is backed up.** The event log is the only state that must be. Projections, fold caches, the relation index
and materialised tables are rebuilt from it; the key store for personal data is a separate database with its own
backup and a shorter retention, and holds the blind index (not rebuildable from the log); every restore replays
the erasure ledger first (`personal-data.md` §6–7); blob bytes follow `blob-storage.md` §6.4.

**A universal format.** `Export.run(store, { to })` writes the log as NDJSON segments in position order, each
line an event in stored form (tag, encoded payload, `occurredAt`, backlinks, id), segment keys naming the position
range, one footer per segment with the digest of its ids. `Import.run(store, { from })` replays segments through
the replicated insert, which re-hashes every event. The same format serves backups, moving between stores
("a way off a store") and the Cloudflare export (C14, which adopts it). BK01, milestone 0.3. On Postgres the
platform's point-in-time recovery stays the first line; the export is the portable second.

**Restore changes the store's instance id**, so every position issued before is refused, cursors restart from a
full comparison, and projectors replay (`queries.md` §4).

**Devices and restores** (finding B-13). A device deletes a synced event (retention, storage classes) only when
the hub has confirmed it is below the hub's **backup-safe watermark**: a position the hub declares durable in
its backups (at least the point-in-time-recovery window behind its head). After a restore (a new instance id
seen in the handshake), a device re-offers every event it holds above the watermark it last received, and the
hub takes what it lacks. T51 (milestone 0.2) tests this with a store-level snapshot (in memory: copy, wipe,
restore under a new instance id; devices reconnect; every event present). The export-based drill (export, wipe,
import, devices reconnect) is BK01's, milestone 0.3.

## 2. Observability

- **Spans** are named `ges.<area>.<operation>`: `ges.store.append`, `ges.store.query`, `ges.command.run`,
  `ges.query.run`, `ges.sync.submit`, `ges.sync.admit`, `ges.projection.step`. Attributes use the `ges.` prefix:
  `ges.tag`, `ges.command`, `ges.query`, `ges.store.kind`, `ges.position` (as a string), `ges.chain.size`.
  Application names never appear in library span names; T09 and T44a's renames converge on this scheme.
- **Metrics** (Effect metrics, exported by the host): append latency and events appended per tag; conflict and
  refusal counts per command and error tag; query latency and events folded per query; sync admission refusals per
  reason; parked events per device; per query with a policy, `lag / requirement` and its health state (Q09,
  replacing per-projector freshness gauges); pool gauges per database pool (T39).
- **Logs** carry the span context; no payload is logged at any level by default, and personal fields never are.
- **Alarms** come from the manifest (L15): one per freshness class, dead-letter depth, admission refusal rate.

## 3. Errors

One catalogue, generated from the error classes and checked in as `api/errors.md` (ER01), with a row per error
tag:

| Column | Meaning |
|---|---|
| layer | definition, append, read, command, query, sync, projection, surface |
| expected / defect | an expected error is part of the API (typed, documented); a defect is a bug |
| retryable | whether repeating the same request can succeed (`ConflictRetryExhausted`: yes; `MissingCausalParent`: no) |
| public | whether it is stable API; renaming or removing a public tag is a breaking change |
| HTTP status, MCP result, sync verdict | the wire mapping the surfaces derive (decision register DR-10) |

The mapping defaults: a requirement's refusal → 409 with the error's tagged JSON; `Forbidden` → 403;
`NotFound` (including masked targets) → 404; a decode failure of the input → 400; `ConflictRetryExhausted`
(the one public name for a conflict that outlived the command's retries; it wraps the last `OptimisticLockError`,
which stays internal) → 409 with `retryable: true`; `QueryBoundExceeded` → 422; storage and transport failures → 503 with
`retryable: true`; defects → 500 with no detail. T49's API report includes the catalogue, so a new public error
is a visible change.

**One name per error.** Admission refusals have their own tags, never authorization's: `AuthoringClassRefused`,
`AuthorMismatch`, `PathAgreementFailed`, `PayloadNotCanonical`, `SidecarMissing`, `SidecarMismatch`,
`ParentUnavailable`; a quarantined event is a sync verdict (`Quarantined { reason }`), not an error.

## 4. Performance budgets

A `bench/` suite (PF01, milestone 0.1) measures on memory, SQLite and Postgres, with results checked in and a
nightly, non-blocking run that flags a regression over 20%. The sync and key-value rows need 0.2's code, so they
are PF02's (milestone 0.2):

| Number | Fixture | First budget |
|---|---|---|
| Append latency, one event, p50 / p99 | library fixture | Postgres local 2 / 10 ms; SQLite 0.5 / 3 ms |
| Append throughput, chains of 100 | library fixture | Postgres local 5,000 events/s |
| Query latency, cold and warm, at 1,000 and 10,000 source events | `OpenLoans`-shaped | cold under 50 ms at 1,000 on Postgres |
| Sync throughput per device (PF02, 0.2) | 10,000 pending events | 1,000 events/s to a local hub |
| Device start-up with N events in the key-value store (PF02, 0.2) | 10,000 and 100,000 | under 1 s at 10,000 |
| Store start-up with N events (PF01) | 10,000 and 100,000, memory and SQLite | under 1 s at 10,000 |
| Bundle size per entry, gzipped | each `exports` path | core under 60 kB |

The budgets are starting points, revised with the first measurements. The suite runs before T18 and after T27 so
the two largest rewrites are measured, and the storage benchmark (SC00) joins it if storage classes are built.

## 5. Testing beyond the laws

The supported-runtimes table (`release.md` §3) has one CI job per row: Node LTS versions; Bun; Hermes for the
key-value store (a smoke run under the Hermes CLI); workerd through C12; Postgres at the two latest major
versions. Also: the synthetic shipping-company model's tests on every store (a consumer canary against RouteLab
runs in RouteLab's repository, DR-17); a fuzz job for the sync decoder with malformed messages (SP01's
schemas as the generator); a soak run of the projection runtime for one hour (0.3).

## 6. Cost

Each deploy target gets a documentation page (DOC04, milestone 0.3) with its idle cost and its cost per million
events appended and per million queries, from PF01's measurements and the platform's price list, dated, with the
manifest (L02) as the input of a `Deployment.estimate`.
