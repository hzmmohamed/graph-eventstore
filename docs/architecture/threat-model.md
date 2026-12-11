# Threat model

**Status:** design, 2026-12-11, written for review round 1 (findings C-11, C-12, B-01, B-02, B-05, B-11, B-12,
B-19, B-23), amended by review round 2 (R2A-01, R2A-02, R2A-10, R2A-12, R2B-01, R2B-02, R2B-04, R2B-07, R2B-13,
R2B-14, R2B-16) and the owner's round-2 item 4. Decision register DR-22 (accept this model and its budgets), DR-23
(time policy), DR-26 (standing as of the last acknowledged sync; quarantine). Todos SEC01 (acceptance), SEC02
(admission and budgets), SEC04 (the 0.2 receive and standing ports), SEC03 (tenancy law), TM01–TM02.

## 1. Assets and parties

| Asset | Why it matters |
|---|---|
| The event log of each tenant | the record of what happened; integrity and confidentiality |
| Grants and identity facts | they decide everything else an actor may do |
| Personal values (sidecars) and subject keys | erasure and confidentiality (`personal-data.md`) |
| Blobs | confidentiality; storage cost |
| Device keys, session tokens, link tokens, the deployment's digest key | impersonation |
| Availability of the hub and its projections | field work stops without sync |

| Party | Trusted for |
|---|---|
| The hub (server units, their database) | everything; it is the authority for `hub`-class tags and holds keys |
| A paired device with its key | what it records about its own work: observations under its own episodes, request events, acts its holder's declared write relation allows |
| A signed-in browser or API client | nothing it sends is a fact until a hub command accepts it |
| A replica or copy | serving reads it was given; never authoring |
| Anyone else | nothing |

## 2. Trust boundaries

1. **Client → hub command** (HTTP, RPC, MCP): authentication, then authorization, then requirements, all on the
   hub. Standard.
2. **Device → hub sync**: the boundary the "events are facts" decision changes. Section 3.
3. **Hub → device or replica**: what leaves the hub. The receive gate and personal-field keys
   (`personal-data.md` §4). In 0.2 both the receive gate and standing are functions the application supplies to
   `Sync.hub` (SEC04); A06 derives them from the policy in 0.4.
4. **Unit → unit** (placement, later): authenticated server sources only; closures and stubs are accepted from
   them, never from a device (contract rule 1′).
5. **Deployment → backups and archives**: commitments and ciphertext only (section 6).

## 3. Admission: the device → hub boundary

Decision 1 says synced events are facts, never re-authorized as commands. Read alone it would let a modified
client with a valid device key append `MembershipGranted { holder: self, role: "ADMIN" }` (finding B-01). The
owner's refinements (authoring classes, `2026-12-identity-and-access.md` items 5 and 11) close it. On every synced
submission the hub runs **admission**, which is structural and cheap. Verdicts are **per event**; an event's
descendants in the submission follow it; the admitted prefix commits.

| Check | On failure |
|---|---|
| The submission is authenticated (a device key or, until I12, a bearer token) | refused whole: anonymous |
| Budgets: chain size, depth, parked children and bytes (defaults: 2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request) | refused whole, retryable in smaller submissions: resource exhaustion |
| Every event re-hashes to its id; its payload is canonical (NFC, no U+0000 or lone surrogate, integral `occurredAt`, well-formed commitments: `spec/event-id.md` §6); parents are held or earlier in the submission (rule 1) | refused (`PayloadNotCanonical`, `MissingCausalParent`, hash mismatch): forged, detached or non-canonical events |
| Every tag is of authoring class `device`, read from the hub's current registry, never the device's | refused (`AuthoringClassRefused`): grants, revocations, admin acts |
| Every act's actor backlink is the authenticated actor (once I13 exists, the actor bound by the event's attestation, so a phone handed over at shift change keeps its first courier's events) | refused (`AuthorMismatch`, an admission error, not `Forbidden`): acting as someone else |
| Path agreements (`agree`) hold, from the backlink paths alone, as on every store's replicated insert | refused (`PathAgreementFailed`): a scan whose assignment and shift name different couriers |
| Every personal commitment has its sidecar in the submission, which opens, matches and names the declared subject; no key or sidecar is for a subject in the erasure ledger | refused (`SidecarMissing`, `SidecarMismatch`); an erased subject's sidecar or key is dropped and the device gets the purge instruction, the event is admitted (`personal-data.md` §6) |
| **Write authority:** the tag's declared write relation (`authoring: { device: { relation, at } }`) holds for the author at its anchor; request tags declare theirs (usually "may read the target"); an observation's anchor traces to an episode authored by the same actor or device | **quarantined**, never dropped |
| **Standing:** every backlink of every event points inside the author's read standing, or into the same submission | **quarantined** |
| Claimed time is at most 5 minutes ahead of the hub's recorded time (`ClockAhead`, an option) | **quarantined** until the hub's clock passes it or a hub command accepts it |
| The submission's signature covers every event id in it (section 4, B-12), once device keys exist | refused whole: events slipped into a genuinely signed chain |

**As of when.** Write authority and standing are judged as of the hub position the device last acknowledged
(owner, round-2 item 4): a position the hub issued, which the device cannot forge. A revocation stored after that
position does not refuse what the device recorded before it could hear of it (catalogue item AC32: a scan made
before the device was returned stays valid). A permission's `maxContextAge`, measured at receipt, bounds how old
that position may be; beyond it the event is quarantined, not refused.

**Quarantine.** A quarantined event is stored on the hub with its reason, visible to a quarantine query and in the
device's `syncProgress`, and excluded from every other fold, last-writer-wins stamp, feed and receive selection.
An authorized hub command accepts it (it joins the folds at its position of acceptance) or rejects it (a rejection
event backlinks it). The device marks it locally and stops re-offering it, so a quarantined event never blocks
sync. A refused event stays on the device, marked refused with its reason, and is never re-offered forever (T13).

**What admission is not.** It runs one relation lookup per event at a declared anchor, in the relation index
(authorization RQ1), and a closure check against the author's cached standing. It never evaluates a permission's
conditions, a relation chain beyond that lookup, or a requirement. A device act that needs more is recorded as a
request event, decided by a command on the hub. Until relations exist (A03, 0.4), the write relation and standing
are application-supplied functions of `(actor, asOf)` given to `Sync.hub` (SEC04).

**Skew claims.** Evolution rule 4 (a deprecated tag from an old device) reads the registry fingerprint the hub
recorded for that device at pairing or at its last acknowledged sync; a device's fingerprint only moves forward,
and `Graph.gate` ignores fingerprints that match no published registry build listed in a manifest.

**Blobs.** At admission a blob reference is accepted only if this device staged that hash; the "can read an
existing event that references it" branch is a command-time check (`blob-storage.md` §6.5).

## 4. Threats and controls

| # | Threat | Control | Todo |
|---|---|---|---|
| 1 | A device authors a grant or admin act | Authoring class `hub` by default; admission refuses it | SEC02, I05 |
| 2 | A device acts on objects outside its standing, or uses read access to author acts | Admission's write-relation check at the declared anchor and the standing check on every backlink, as of the last acknowledged sync; failures quarantined | SEC02, SEC04, A06 |
| 3 | A revocation pruned on a device makes the grant live again there (B-02) | Revocations, returns and resolutions are **negating events**, derived from relation declarations and from requirements with an absence leaf; no store prunes or evicts one while its target is held. Law: deleting any deletable set never turns a refused check into an allowed one | T50, A07 |
| 4 | A device backdates `occurredAt` to beat unpairing or revocation (B-11) | Device clocks are advisory. Pairing state for an attestation is judged as of **receipt**; standing as of the hub position the device last acknowledged, never as of a claimed time. After a device is unpaired, the hub accepts from it only events at or below the last head it acknowledged from that device before the unpairing | I11, I13, TM02 |
| 5 | Events added to a signed submission (B-12) | The device signs a digest over every event id in the submission, not the chain head; an attestation is stored per (event, key), several per event allowed | I13 |
| 6 | Reading another tenant's blob by knowing its hash (B-05) | In a synced event a blob reference is accepted only if this device staged the hash; in a command, also if the actor can read an existing event that references it; the stager is recorded in the reference index | BL05, BL09 |
| 7 | Hidden fields leak on sync (B-04) | Field-level read restrictions only on personal fields, whose keys the gate withholds | A13, PD02 |
| 8 | Existence oracle through deterministic ids (B-23) | Backlink targets are authorized before existence is checked; an unreadable target is answered exactly as a missing one; an idempotent re-append by an actor who cannot read the existing event is answered as a fresh append | A05, A09 |
| 9 | Dictionary attack on ids of erased or stubbed events (B-03) | Personal fields are salted commitments | ID02, PD02 |
| 10 | Linking an account across exports through a provider's subject id (B-22) | Computed principal ids use the keyed digest by default | I04 |
| 11 | A relay withholds events and shows a matching digest (B-19) | Key digests detect faults, not attacks. Where a digest backs a completeness claim the authorization depends on (revoker feeds), it is a non-linear multiset hash (LtHash over a large modulus), or the claim is checked by listing ids | P07 |
| 12 | Tenancy crossing: a query, a surface or a feed returns events of another tenant | Tenancy is lineage; law: over generated two-tenant histories, every registered query and surface answers identically with the other tenant's events removed | SEC03 |
| 13 | Requirements read the actor through `Effect.serviceOption` (B-18) | Requirements run in a context with `Actor` removed; a lint | A05 |
| 14 | A malicious payload passes the schema and breaks a fold (huge arrays, deep nesting) | Schema-level size limits on `S.Array` and string fields, lint for unbounded ones on `device` tags; folds run under the query bound | SEC02, Q02 |
| 15 | A stolen device key | Unpairing (I11) ends acceptance beyond the acknowledged head (row 4); keys rotate by pairing a new key and unpairing the old | I11 |
| 16 | A stolen session or link token | Sessions are digests in the credential store, revocable (I16); link tokens are single-use where declared | I08, I09, I16 |
| 17 | Metadata: tags, times and DAG shape outlive erasure | Stated, not solved; a deployment that needs it keeps sensitive tags on separate units | — |
| 18 | Erasure undone by a late sync, a restore, or a key store in the event store's backups (R2B-02) | The erasure ledger, replayed on every restore and checked by admission; the key store in a separate database | PD03, PD04 |
| 19 | A request or observation backlinked into another tenant's lineage (injection, an existence oracle, an undeletable event) | Standing on every backlink of every device-class event. To the device, a backlink to an id it cannot read (as of its last acknowledged sync) gets the same verdict as one to a missing id (`ParentUnavailable`), so admission is no existence oracle; on the hub the first is quarantined and the second is not stored | SEC02, SEC03 |
| 20 | A modified writer omits or poisons a sidecar, or encrypts it under the wrong key | Admission's sidecar check; writers encrypt to the hub, which re-encrypts under the subject's key | SEC02, PD04 |

## 5. Time and clocks (finding C-12)

- **Claimed time** is `occurredAt`: set by the writer's clock, hashed, whole milliseconds. It orders folds
  (`(occurredAt, id)`), stamps last-writer-wins upserts and drives windows and retention.
- **Recorded time** is when a store first held the event: `stored.persistedAt` on every store (T29), the hub's
  receipt time on the hub. Never hashed. Authorization and attestation use the hub's recorded time (row 4).
- **Clocks.** Commands read time from Effect's `Clock`, never `Date.now()`. Devices provide an NTP-corrected
  `Clock` (RouteLab's `effect-ntp` is the model). Workers' frozen `Date.now()` is a property of that host's
  `Clock`.
- **Future skew.** The hub **quarantines** an event whose claimed time is more than 5 minutes ahead of its own
  recorded time (`ClockAhead`, an option): `occurredAt` is in the id, so a refused event could never be re-sent
  with a corrected time without becoming another event, and its descendants would be stranded. It is released
  into the folds when the hub's clock passes its claimed time, or when a hub command accepts it. Events far in the
  past are accepted (devices are offline for days) but flagged in `syncProgress` when older than the device's last
  acknowledged sync.
- **Skew and last-writer-wins.** A device with a fast clock wins every stamped upsert it touches. Folds that use
  `occurredAt` as authority over other writers ("the latest status wins") are flagged by a lint; the
  documentation recommends deciding such state by a hub command.

## 6. Backups

Covered in `operations.md` §1: backups hold no plaintext personal values; restores change the store instance id;
devices delete synced events only below the hub's backup-safe watermark.
