# Threat model

**Status:** design, 2026-12-11, written for review round 1 (findings C-11, C-12, B-01, B-02, B-05, B-11, B-12,
B-19, B-23). Decision register DR-22 (accept this model and its budgets) and DR-23 (time policy). Todos SEC01
(acceptance), SEC02 (admission and budgets), SEC03 (tenancy law), TM01–TM02.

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
| A paired device with its key | what it records about its own work: observations, request events, acts within its holder's standing |
| A signed-in browser or API client | nothing it sends is a fact until a hub command accepts it |
| A replica or copy | serving reads it was given; never authoring |
| Anyone else | nothing |

## 2. Trust boundaries

1. **Client → hub command** (HTTP, RPC, MCP): authentication, then authorization, then requirements, all on the
   hub. Standard.
2. **Device → hub sync**: the boundary the "events are facts" decision changes. Section 3.
3. **Hub → device or replica**: what leaves the hub. The receive gate (A06) and personal-field keys
   (`personal-data.md` §4).
4. **Unit → unit** (placement, later): authenticated server sources only; closures and stubs are accepted from
   them, never from a device (contract rule 1′).
5. **Deployment → backups and archives**: commitments and ciphertext only (section 6).

## 3. Admission: the device → hub boundary

Decision 1 says synced events are facts, never re-authorized as commands. Read alone it would let a modified
client with a valid device key append `MembershipGranted { holder: self, role: "ADMIN" }` (finding B-01). The
owner's refinement (authoring classes, `2026-12-identity-and-access.md` item 5) closes it. On every synced chain
the hub runs **admission**, which is structural and cheap:

| Check | Refuses |
|---|---|
| The submission is authenticated (a device key or, until I12, a bearer token) | anonymous chains |
| Every event re-hashes to its id; parents are held or earlier in the chain (rule 1) | forged or detached events |
| Every tag in the chain is of authoring class `device` | grants, revocations, admin acts: `hub` tags in a device chain (`AuthoringClassRefused`) |
| Every act's actor backlink is the authenticated actor | acting as someone else |
| Every device act's object lies inside the author's standing, computed as the receive gate computes it | acting on another team's or tenant's objects |
| Chain size, depth, parked children and bytes stay under budgets (defaults: 2,000 events a chain, 64 ancestors deep inside a chain, 10,000 parked events a device, 8 MB a request) | resource exhaustion |
| The submission's signature covers every event id in it (section 4, B-12), once device keys exist | events slipped into a genuinely signed chain |

Admission is not the policy: no permission condition, relation chain or requirement runs. What a device can
author is bounded by the class and by its standing; anything more needs a request event, decided by a command on
the hub.

## 4. Threats and controls

| # | Threat | Control | Todo |
|---|---|---|---|
| 1 | A device authors a grant or admin act | Authoring class `hub` by default; admission refuses it | SEC02, I05 |
| 2 | A device acts on objects outside its standing | Admission's standing check | SEC02 |
| 3 | A revocation pruned on a device makes the grant live again there (B-02) | Revocations, returns and resolutions are **negating events**, derived from relation declarations and from requirements with an absence leaf; no store prunes or evicts one while its target is held. Law: deleting any deletable set never turns a refused check into an allowed one | T50, A07 |
| 4 | A device backdates `occurredAt` to beat unpairing or revocation (B-11) | Device clocks are advisory. Pairing and grant state for an attestation is judged as of **receipt**. After a device is unpaired, the hub accepts from it only events at or below the last head it acknowledged from that device before the unpairing | I11, I13, TM02 |
| 5 | Events added to a signed submission (B-12) | The device signs a digest over every event id in the submission, not the chain head; an attestation is stored per (event, key), several per event allowed | I13 |
| 6 | Reading another tenant's blob by knowing its hash (B-05) | A blob reference is accepted in a command or a synced event only if the actor or device staged that hash, or can read an existing event that references it; the stager is recorded in the reference index | BL05, BL09 |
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

## 5. Time and clocks (finding C-12)

- **Claimed time** is `occurredAt`: set by the writer's clock, hashed, whole milliseconds. It orders folds
  (`(occurredAt, id)`), stamps last-writer-wins upserts and drives windows and retention.
- **Recorded time** is when a store first held the event: `stored.persistedAt` on every store (T29), the hub's
  receipt time on the hub. Never hashed. Authorization and attestation use the hub's recorded time (row 4).
- **Clocks.** Commands read time from Effect's `Clock`, never `Date.now()`. Devices provide an NTP-corrected
  `Clock` (RouteLab's `effect-ntp` is the model). Workers' frozen `Date.now()` is a property of that host's
  `Clock`.
- **Future skew.** The hub refuses an event whose claimed time is more than 5 minutes ahead of its own recorded
  time (`ClockAhead`, an option); events far in the past are accepted (devices are offline for days) but
  flagged in `syncProgress` when older than the device's last acknowledged sync.
- **Skew and last-writer-wins.** A device with a fast clock wins every stamped upsert it touches. Folds that use
  `occurredAt` as authority over other writers ("the latest status wins") are flagged by a lint; the
  documentation recommends deciding such state by a hub command.

## 6. Backups

Covered in `operations.md` §1: backups hold no plaintext personal values; restores change the store instance id;
devices delete synced events only below the hub's backup-safe watermark.
