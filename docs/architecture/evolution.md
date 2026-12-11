# Evolution: registries, protocols, store layouts and history

**Status:** design, 2026-12-11, written for review round 1 (findings C-06, C-07, C-08, C-09, B-07). Decision
register DR-20, DR-21, DR-24. Todos EV01–EV03, SP01, MG01–MG02, RW01–RW02. Amended by review round 2 (R2A-25,
R2A-32, R2B-03, R2B-08, R2B-13).

What changes over a deployment's life, and how each change reaches phones that cannot all upgrade at once:

| What changes | Mechanism | Section |
|---|---|---|
| A tag's payload or backlinks | `revisePayload`, `addBacklink`, `deprecate` (exist today) | 2 |
| Which registry a peer runs | registry fingerprint and per-tag revision index, exchanged in the handshake | 2 |
| The sync wire | a protocol version, a written spec, a support window | 3 |
| A store's own tables or keys | a layout version per store and one migration runner | 4 |
| Ids themselves | a history rewrite with an alias table | 5 |

## 1. What already holds

Reads upcast through `revisePayload` on every store (contract rule 4, T24). A migrated backlink points into the
event's existing ancestor closure, so ids and lineage do not change (`BacklinkMigration.ts`). Deprecated tags
cannot be emitted. V03's evolution law reads a history written under revision n with registry n+1.

## 2. Registry evolution and skew between phone and hub

**What a registry says about itself.** `Registry.fingerprint` and `Registry.revisions`: for each tag, its latest
payload revision, backlink set and deprecation state. The fingerprint is defined in 0.1 by T11 (order-independent
over tags, and over modules if R06 lands) and consumed by the manifest (L02) and, in 0.2, the handshake (EV02).

**What an event says about itself.** Its stored form records `rev`, the payload revision its writer encoded with
(`spec/event-id.md` §2). Every rule below reads `rev`; none guesses a revision from which shape decodes.

**Rules.**

1. **The hub's registry is a superset of every device's.** Every tag and revision a device can write, the hub can
   decode. A deploy enforces it: `Graph.gate` (L07) compares the new hub registry against the fingerprints the hub
   recorded for devices in the last N days and fails if a device revision would become unreadable. Fingerprints
   that match no published registry build (the manifests list them) are ignored, so a modified client claiming an
   unknown fingerprint cannot block deploys.
   Removing a tag is never a registry change; it is `deprecate`.
2. **A device keeps what it cannot decode.** Events of an unknown tag or whose recorded `rev` is newer than its
   registry knows are stored encoded, unread (skipped by queries, reported once to `onUndecodable` as `UNKNOWN_TAG` or
   `NEWER_REVISION`), kept for onward sync, and decoded after the app updates. No store drops them.
3. **Old readers never decode new shapes.** A payload revision is decoded only by a registry that knows that
   revision; there is no "ignore unknown fields" mode, because a fold that silently misses a field is worse than
   one that reports it. New fields are added as a revision with an upcast from the old one. Effect's `Struct`
   drops excess properties by default, so payload decoding sets `onExcessProperty: "error"`; with `rev` selecting
   the revision, an excess property is a defect, not a newer shape.
4. **Deprecation and old devices.** Under decision 1 (events are facts), a deprecated tag arriving from a device
   whose fingerprint, **as the hub recorded it** at pairing or at the device's last acknowledged sync, predates
   the deprecation is accepted; from a device that knows the deprecation it is refused as a defect. A device's
   recorded fingerprint only moves forward; the one a device claims in a handshake is never trusted for this.
5. **Commands and queries have versions too.** A command's input schema and a query's fold carry a version
   (optional, default 1). The generated client sends the version it was built for; the server keeps the previous
   input version decodable for the support window (section 3) by an input upcast, as payloads have.
6. **Keys and indexes read decoded payloads** (finding B-07). Anything derived from a payload for a conflict key,
   a refined watch shape, a blind index or a storage-class column reads the payload decoded at the latest
   revision, never the stored encoding. A revision that changes a field used by one of these is a **shape-version
   bump**, which brings in the activation barrier of `dynamic-placement.md` §3.6.

**Done when (EV02, EV03).** A device on revision n and a hub on n+1 sync both ways with every event kept; a
device with an unknown tag keeps it, and decodes it after its registry gains the tag; a hub deploy that would
strand a recently seen device fails at the gate.

## 3. The sync protocol: one spec, one version, a window

Seven todo families change the wire (T12 result pairing, SEC02 per-event admission verdicts and quarantine, SC07
columnar batches, P08 feed frames, BL09 blob sections, I12 device-key challenges, PD04 sidecar sections, wrapped
keys and purge instructions) and today no schema has a version field (module-map `06-sync.md`).

- **The spec.** `docs/spec/sync-protocol.md` (todo SP01) describes today's wire as version 1: the handshake, each
  RPC, each message schema, the error union, the pairing of results to chains. It is normative: every later todo
  that changes the wire edits it and bumps the version in the same pull request.
- **The handshake** carries `protocolVersion`, the registry fingerprint and revisions (section 2) and the id
  format version (`spec/event-id.md` §7).
- **The window.** A hub supports the current and the previous protocol version. A device older than that is
  refused with `ProtocolTooOld` and the minimum version; the app shows "update required". A device newer than
  the hub is refused with `ProtocolTooNew` (hubs deploy first).
- **Tested by recorded traffic.** A fixture of recorded version N-1 sessions replays against a version N hub in
  CI.

## 4. Store layouts and migrations

Each store has a **layout version** (Postgres and SQLite: a row in a meta table; key-value: a meta key), and one
**migration runner** shared by the stores: numbered steps, run under the store's setup lock, re-runnable, each
recorded. A store refuses to open a layout newer than its code knows (`StoreLayoutTooNew`), naming both versions.
Every todo that changes stored structure (T06, T07, T09, T36b, T40, the storage-class and relation-index todos)
adds a numbered step instead of an ad hoc migration (MG01). The layout record also holds the id format version.

**Phones holding unsynced events** (MG02). An app update can change the key-value layout while events wait to
sync. The rule: migrations run in place under data, and never require the device to drain first, because a field
device may be offline for days. Each key-value step is written as "write the new keys, then switch the index
entry, then delete the old keys", the store's existing commit-record rule, so a crash mid-step leaves the old
layout readable. Test: 1,000 pending events on layout n, upgrade, crash at every step boundary, restart, sync; all
1,000 arrive with their ids.

## 5. History rewrites

Some changes alter ids, and an id change cascades to every descendant: dropping an actor backlink from an
observation tag (identity decision 4), repairing events written with a missing parent, turning plain personal
fields into commitments (`personal-data.md` §8), fixing fractional `occurredAt` written before truncation.

**A rewrite is a new history plus an alias table** (RW01, RW02):

- `Rewrite.plan(store, transform)` computes, in parents-first order, the new event for each changed one and for
  every descendant (whose backlinks now name new ids), and an id map `old → new`.
- It is applied to a copy, verified (every new event re-hashes; the law "every query over the rewritten store
  equals the query over the original, mapped through the alias table, for queries that do not read the changed
  fields" holds over the deployment's registered queries), then swapped in.
- Old ids stay resolvable: `getById(old)` returns the new event with `aliasOf: old`, so references outside the
  store (URLs, exports, other systems) survive. The alias table is synced to devices; a device holding old events
  applies the same map or receives the rewritten events. The map is deterministic given the transform and the
  rewrite's key: a rewrite that turns plain fields into commitments derives each salt from
  `HMAC(rewriteKey, oldEventId)` (`spec/event-id.md` §4.1), never at random, so the hub and every device compute
  the same new ids.
- A rewrite is an operation, not an event: it is recorded in the store's layout record with its transform's name,
  and a deployment does it rarely, with devices drained or able to apply the map.

## 6. Migrating RouteLab's data

The first consumer's path through all of the above (the production audit, the steps, the per-tag decisions) is
the final "RouteLab migration" milestone, after the library's APIs have settled
([`../plans/routelab-migration.md`](../plans/routelab-migration.md)).
