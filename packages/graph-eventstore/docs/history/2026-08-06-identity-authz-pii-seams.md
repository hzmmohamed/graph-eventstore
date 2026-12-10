> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-06-identity-authz-pii-seams.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Identity, Authorization & PII Seams — Design

**Date:** 2026-08-06
**Status:** proposed — design-only; sync arc deferred 2026-08-12
**Builds on:** [2026-08-02-content-addressed-merkle-dag-design.md](./2026-08-02-content-addressed-merkle-dag-design.md),
[2026-08-03-p2p-replication-streams-design.md](./2026-08-03-p2p-replication-streams-design.md)
**Touches (later):** [2026-08-04-replication-memory-demo-implementation.md](./2026-08-04-replication-memory-demo-implementation.md)
(Task 3/5 — `insertWireEvent` provenance parameter)

This document folds one long exploration into decisions: how a content-addressed,
p2p-replicating event store handles **personally identifying information**, **identity**,
**sync authorization**, and **provenance** — as *framework* capabilities, without the
framework ever acquiring a notion of identity of its own.

---

## 0. Decisions up front

1. **RouteLab's `UserAccountCreated` sheds its PII.** `email` and `name` are removed from
   the payload; only `authSystemId` (the FK into the auth system, which already owns the
   GDPR obligations) remains. RouteLab's own domain then contains no PII requiring the
   framework feature — the feature below is designed for *other* domains built on the
   framework (auth systems, medical, HR…).
2. **Crypto-shredding via commitments.** PII fields contribute a salted **commitment** to
   the event hash, never plaintext; ciphertext rides beside the event; erasure = key
   destruction. Event ids never change; no backlink ever breaks.
3. **The data subject is a backlink.** `piiSubject` resolves to an *identity event id*, not
   a payload value. One subject → one key → N fields across N events.
4. **The framework stays identity-agnostic.** It gains three *seams keyed by event ids*
   (peer-authN verifier, authZ grant-query, subject-key authority), each shipping with
   exactly one centralized implementation. The **domain** declares which events mean
   identity — as it already does.
5. **Hybrid by declaration.** The store is *org-first*: local-first in the data plane,
   centralized in the control plane (credential issuance), with **portable offline
   verification** bounded by TTL. This is the shipped-industry pattern (Ditto, Signal,
   atproto), not a compromise against it.
6. **Gate-based sync authz now; encryption-based access control layered later** — they are
   layers, not rivals, and the wire protocol never changes between them.
7. **Store identity + first-hop provenance** (`receivedFrom`, local-only) are added;
   accumulated hop-paths are **rejected**; origin *proof* is the (already-deferred)
   signature-over-hash layer.

---

## 1. RouteLab: remove the PII instead of managing it

`UserAccountCreated` today carries `email` and `name`
(`packages/events/src/events.ts:522`). Both are PII under GDPR (a name is PII too). Both
already live in the auth system's database, which handles the GDPR lifecycle. The event
needs neither: `authSystemId` is the join key, and projections that want display
names/emails resolve them from the auth DB at read time (consistent with the existing rule
that `@foreignKey references auth.user` columns store `payload.authSystemId`).

```ts
// after
.add("UserAccountCreated", {
  group: "Identity",
  payload: S.Struct({
    authSystemId: S.NonEmptyTrimmedString,   // FK → auth system (owns PII + GDPR)
    historicalMetadata: S.optional(...),
  }),
  backlinks: {}, // Root
})
```

Consequences: the event log becomes PII-free for RouteLab's own domain; the right-to-erasure
path is entirely the auth system's; and because the payload participates in the content
hash, this schema change changes `UserAccountCreated` ids — do it before production data
exists, or as an explicit migration. **The rest of this document is framework design**,
needed the day someone builds a PII-bearing domain (e.g., authentication itself, or
questionnaire-respondent personal data) on graph-eventstore.

---

## 2. Crypto-shredding under content addressing

### 2.1 The apparent conflict, and the resolution

The entire payload is inside the hash (`EventHash.ts` — `canonical = {tag, payload,
occurredAt, backlinks}`). Deleting a PII value from a payload would change the event's id
and cascade through every descendant backlink — naive shredding is impossible by
construction. The resolution is the standard one, and content addressing makes it *cleaner*
here than in mutable stores:

> **Shred the value, preserve the commitment.** A PII field contributes
> `commitment = sha256(salt ‖ canonical(value))` to the hash preimage — never plaintext,
> never ciphertext. The plaintext is stored encrypted under a per-subject key, *beside* the
> DAG. To erase, destroy the key: every replica's ciphertext becomes permanent noise,
> everywhere at once, because no replica ever held the key. The commitment remains —
> proving an event existed and committed to *some* value — but the value is gone.

Erasure becomes a **key-management operation, not a DAG operation**. The DAG stays
immutable; the key vault is the mutable thing. Event ids are stable across encryption *and*
erasure; replication, backlinks, and verification are untouched.

### 2.2 Registry surface

PII is a **schema-level annotation**, so domain authors write ordinary payloads:

```ts
.add("PatientAdmitted_v1", {
  group: "Clinical",
  payload: S.Struct({
    admittedAt: S.DateTimeUtc,           // normal — plaintext in hash
    ward: S.NonEmptyString,              // normal
    fullName: PII(S.NonEmptyString),     // commitment in hash, ciphertext in sidecar
    nationalId: PII(S.NonEmptyString),
  }),
  backlinks: { patient: "PatientRegistered_v1", ... },
  piiSubject: "patient",                 // ← whose right-to-erasure governs these fields
})
```

What `PII(schema)` changes downstream:

1. **Hashing** — the field's commitment enters the preimage; the id is stable forever.
2. **Storage** — plaintext encrypted under the subject's key into a **PII sidecar** table
   keyed `(eventId, fieldPath)`; the main event row holds commitments only.
3. **Wire** — `Data` carries commitments + ciphertext, never plaintext. A peer without the
   key replicates and **verifies** the event (re-hash over commitments) while unable to
   read it — *verify-without-read* is the property the whole scheme rests on.

### 2.3 `piiSubject` — the data subject, as a backlink

`piiSubject` names the **data subject** (GDPR's term: the natural person the data is
about), so that "erase person X" can locate every ciphertext across every event and destroy
the one key. Mental model: **one subject → one key → N fields across N events.**

It resolves to a **backlink** — an identity event id — not a payload value:

- A payload value (e.g. `nationalId`) is itself PII and would need to be stable *and*
  hashed to serve as a key index — circular.
- A backlink reuses the DAG you already have: the subject is a first-class node
  (`PersonRegistered_v1`, `UserAccountCreated`), its id is a content address (not PII), and
  erasure is "destroy the key associated with identity-event X." This mirrors how the
  domain already treats `UserAccountCreated` as the root all actions trace to.

Multi-subject events (`MessageSent { from: PII, to: PII }`) need per-field-group subject
selectors — if `from`'s person erases, `from` becomes noise while `to` survives. The
single-subject event-level selector is the ergonomic default; per-field is the general form.

### 2.4 Erasure in a local-first world — three approaches, three *questions*

The known approaches to crypto-shredding in replicated/local-first systems are not
competing answers to one question; they answer **different questions**:

| Approach | Question it answers | Exemplars |
|---|---|---|
| **KMS / threshold key authority** | *"As data controller, how do I guarantee erasure across infrastructure I replicated to?"* | Axon Framework's data-protection module; Vault/KMS per-subject keys |
| **Owner-only PII sidecars** (selective sync) | *"How do I keep PII from ever reaching non-owner peers?"* — confidentiality, not erasure | Solid pods; patient-owned records; Verraes' "forgettable payloads" (centralized cousin) |
| **Epoch key rotation** | *"How do I revoke a **peer's** future read access on membership change?"* | MLS (RFC 9420) TreeKEM; Keyhive/BeeKEM; Matrix Megolm |
| *(fourth cell)* legal cooperation, no crypto | *"Erase by asking infrastructure nicely + contracts"* | atproto tombstones. Cautionary opposite: IPFS, where delete simply doesn't exist |

**Where this framework's primary deployment (RouteLab-shaped orgs) sits:** the data
subjects mostly **don't have devices** (a questionnaire respondent never touches the
system), so owner-shaped enclaves have no owner hardware to sync to. The org is the GDPR
**controller**; devices are **processors** under agreement. That is question 1. And two
observations defuse the classic local-first objections:

- **Peers aren't untrusted.** "Can't enforce key deletion on uncooperative peers" assumes
  adversarial peers; org-enrolled devices that refuse to purge are a *contract breach with
  a legal remedy*, not a threat model. Don't solve legal problems with cryptography past
  the point of diminishing returns.
- **GDPR's own deadline dissolves "instant revocation."** Erasure is due "without undue
  delay, at most one month" — not instantly. Devices cache unwrapped subject keys with a
  **TTL shorter than the erasure SLA**; a device offline past TTL can't decrypt until it
  re-contacts the hub, where it either refreshes keys or learns of erasure and purges.
  **Erasure becomes eventual consistency with a deadline** — the exact thing an
  offline-first system already knows how to promise. The "sacrifices offline decryption"
  trade-off becomes a bounded, tunable knob matched to field reality (days offline, not
  months).

**Synthesis adopted:** field-level commitments (approach 3's structural decoupling, at
field granularity — no detached-CID rework of the store) + a hub **KeyAuthority**
(approach 1 — the hub already exists) + **epoch rotation explicitly deferred as a separate
feature** (it solves peer revocation — offboarding a device — a real future need, but a
*different right* than subject erasure; conflating them is how designs bloat).

---

## 3. Identity: the framework never needs it — it needs seams keyed by event ids

The registry sees a set of events with no identity notions; a domain with
`UserAccountCreated` and one without look the same to it. That is correct and preserved.
The pattern, uniformly applied:

> **Identity is a domain concern; cryptographic anchoring is a framework concern. The
> domain declares which event-ids mean identity; the framework provides mechanisms keyed
> by opaque event ids.**

| Domain declaration | Framework mechanism |
|---|---|
| `piiSubject: "patient"` (a backlink) | a key per subject-event-id (KeyAuthority) |
| `actorAccountCreation` backlink (ACTOR events) | authorship in the hash |
| grant events (e.g. `FieldResearcherDesignatedOnProject`) | `authGrant` query evaluated at `Hello` |

### 3.1 Is decentralized IAM solved? (verdict)

| Layer | Status |
|---|---|
| **Authentication** — proving control of an identifier (DIDs, challenge-response) | Solved, boring. `did:key`/`did:web`; Credo et al. |
| **Portable claims** — issuer-attested, offline-verifiable (W3C VC, SD-JWT, OpenID4VC) | Standardized and shipping (eIDAS 2.0 forcing EU deployment) |
| **Revocation** | Half-solved: status lists need availability; bounded staleness quietly accepted |
| **Trust governance** (who is a legitimate issuer?) + decentralized **policy** | Not solved; every real deployment ends in a consortium trust registry — a federation |

The crucial reframe: the VC stack does not decentralize *authority*; it decentralizes
**verification** of claims that authorities issue. "Decentralized IAM" in shipped practice
= *portable, offline-verifiable proofs from issuers*. Choosing a hybrid architecture is not
settling — it **is** the state of the art.

### 3.2 Grant events are credentials-in-waiting

`FieldResearcherDesignatedOnProject` is a verifiable credential in everything but
signature: an issuer (designating actor, via backlink), a subject (the FR), a scoped
resource (the project), content-addressed, replicated, evaluable offline by any peer
running the same `tracesTo` query. **The DAG is already a credential registry**, and
policy-as-events is *ahead* of the VC standards on decentralized authorization (their
attempts — UCAN/zcap capability chains — are structurally what signed grant-event chains
become).

Exactly one thing is missing, and it is the thing a DAG cannot self-supply: **binding the
peer at the socket to the subject in the event**. The event says "FR-X may sync project P";
nothing proves this session's `Hello{peerId}` *is* FR-X. That is authentication — keys, not
queries. Relatedly: content addressing gives **integrity, not authenticity** — among
org-enrolled peers with the hub as write authority, fabricated grants can't enter; for
trustless peers, grant events need issuer **signatures** (at which point they literally are
VCs). That signature layer is already named in the content-addressing design: *over the
hash, detached, never touching identity* — and stays deferred until trustlessness is real.

Prior art validating policy-as-events: **Matrix**, whose `m.room.member`/power-level events
live in the replicated room DAG and are evaluated by every server (state resolution). It
works at scale; its pain (state-resolution complexity) is the thing our simpler
"grant-exists-and-traces" queries avoid.

### 3.3 The three seams (hybrid by declaration)

1. **Peer authN** — challenge-response at `Hello`: the peer signs a nonce with its device
   key. The wire shape is identical whether the key is org-registered (centralized
   enrollment — ships first) or DID-anchored with a VC presentation (Credo — later). Only
   the *trust decision* differs, and it lives inside seam 2.
2. **AuthZ** — `authGrant(principal) → LineageEventFilter[]`, a **store query over
   grant events** (replication design §8/§10 already specifies enforcement: granted filters
   govern *announce*; the session offered-set governs *serve*). Decentralized for free —
   policy replicates as events; any peer evaluates it identically. *Store-grain coherence
   (revised 2026-08-06, §4 sketch):* the principal is **whatever seam 1 can prove** —
   at the target rung that is the verified store identity only; the gate query walks
   `StoreEnrolled → principal backlink → grants`, so whether the principal behind a store
   is a user (observer) or a workstation (a shared-store domain) never surfaces in the
   framework. Authenticator and gate share a type parameter, making a mismatched pairing a
   compile error.
3. **Subject keys** — `KeyAuthority` keyed by identity-event-id, for PII
   sealing/opening/erasure. Hub implementation first; interface shaped so
   threshold/derived-key implementations can slot in for other deployments.

Each seam: one centralized implementation now, DID/VC/UCAN-shaped hole for later, zero wire
or DAG changes between them.

---

## 4. Sync authorization: the gate and the keys are layers, not rivals

Two candidate mechanisms for authorizing sync — "explicitly authorize before syncing"
vs. "sync ciphertext to anyone, control access via keys" — enforce at different points, for
different adversaries:

| | **Hello gate** (authorize-then-serve) | **Encryption** (serve-then-maybe-decrypt) |
|---|---|---|
| Controls | **Disclosure** — which bytes leave my store | **Intelligibility** — which received bytes mean anything |
| Enforced | Session open + per-`Want` (offered-set) | At read time, wherever the bytes are |
| Enforcer | The peer holding the data (local query) | Key authority / group protocol |
| Protects against | Unauthorized *pulling* | Everything downstream of disclosure: relays, backups, stolen devices, future revocation |
| Cannot protect | Anything after bytes are served | Metadata (tags, backlinks, DAG shape); plaintext decrypted before revocation |

Decomposition: the gate answers *who may receive*; keys answer *who may understand*. In an
org fleet where every receiver is enrolled and contractually bound, receive ≈ understand →
gate suffices. When those diverge (untrusted relay, stolen device, revoked member holding
old ciphertext) the second layer is needed — and adding it changes nothing about the first.

**Why group key agreement is strictly harder than a gate.** The gate is a point-in-time,
locally evaluable predicate — one query, no coordination; revocation = absence of a grant
at next evaluation. Encryption-based access turns the same policy into key distribution: a
distributed state machine over membership (add = deliver a key; remove = rekey everyone
else = epoch change), concurrent membership operations that must merge (MLS serializes
through a central delivery service; BeeKEM's causal-merge of epochs took a research
project), offline peers that cannot be rekeyed until they sync (forcing key-retention
windows — the gate's "bounded staleness" in costlier form), and the honest limit that
forward secrecy is not retroactive erasure: what a revoked member already decrypted is
theirs forever. Deploy keys only when the gate's trust assumption actually breaks.

**Scenarios (kept for the record):**

- **S1 — org fleet, gate only** (primary deployment): FR authenticates; `authGrant` finds
  the designation event; filters scoped to the project's lineage. Offboarding = a removal
  event; next `Hello` grants nothing; device residual handled by enrollment/wipe — a
  management control matching a management trust model.
- **S2 — untrusted relay** (keys earn their keep): community-run hub relays project
  closures it cannot read — ciphertext payloads, coarse carry-grant at the gate, full
  verification via commitments (*verify-without-read*), endpoint-only decryption. Wire
  protocol unchanged.
- **S3 — revocation with epochs layered**: removal triggers rotation; future ciphertext is
  noise to the removed peer even if obtained out-of-band. Pre-revocation plaintext remains
  theirs — stated honestly; only device management addresses it.
- **S4 — PII erasure**: same `PayloadCipher` machinery as S2/S3 with per-*subject* (vs
  per-project/epoch) key scoping — evidence that "keys" is one layer with pluggable
  scoping, not per-feature mechanisms.
- **S5 — keys without the gate = worst configuration**: serving ciphertext to anyone leaks
  metadata (tags, backlink topology, timing — for a transit org, *where/when* is half the
  sensitivity), maximizes exposure to future key compromise, and still pays for the hard
  key infrastructure. The gate is cheap disclosure-minimization; always keep it.

**The layering is literal Effect layering.** `WireEvent.payload` is opaque
(`S.Unknown`) to the protocol and the hash covers commitments — so encryption is a
store-side codec, not a protocol feature; deployments pick their stack by `Layer`
composition:

```ts
// Seam 1: the Hello gate — REVISED 2026-08-06 (store-grain coherence).
// The authenticator and the gate share a principal type P: the gate can only
// consume what the authenticator can PROVE. Wiring a user-keyed gate to a
// store-proving authenticator is a compile error, not a runtime surprise.
interface PeerAuthenticator<P> {
  readonly verify: (hello: Hello, proof: AuthProof) => Effect.Effect<P, AuthDenied>
}
interface SyncGate<P> {
  readonly grant: (
    principal: P,
    requested: ReadonlyArray<WireScopeFilter>
  ) => Effect.Effect<ReadonlyArray<WireScopeFilter>, AuthDenied>
}
interface AuthStack<P> {
  readonly authenticator: PeerAuthenticator<P>
  readonly gate: SyncGate<P>
}

// Target rung: P = VerifiedStore — the ONLY thing challenge-response proves.
// The gate derives everything else from the DAG itself:
//   StoreEnrolled{storePublicKey} → principal backlink → grants → filters.
// RouteLab (store → user → project designation):
export const RouteLabGate: SyncGate<VerifiedStore> = {
  grant: (store, requested) =>
    Effect.gen(function* () {
      const reader = yield* EventStoreReader
      const enrollment = yield* findStoreEnrollment(reader, store.storePublicKey) // → user backlink
      const projects = yield* designatedProjects(reader, enrollment.user)         // grant events
      if (projects.length === 0) return yield* new AuthDenied({ store: store.storeId })
      return intersectWithProjectScopes(requested, projects)
    }),
}
// Hotel-reception domain (store → workstation → property) — NO user in the sync gate;
// which HUMAN may act is the write path's question (commands + actor backlinks):
//   StoreEnrolled ← {workstation}; WorkstationAssignedToProperty → property-scoped filters.
// Interim JWT rung: P = BearerSubject{authSystemId} — a bearer token proves a USER,
// so a user-keyed gate is correct THERE. Demo/dev: P = void with an allow-all gate.

// Seam 3: the payload codec (the "keys" layer)
export class PayloadCipher extends Context.Tag("PayloadCipher")<PayloadCipher, {
  readonly seal: (e: SealInput) =>
    Effect.Effect<{ commitment: unknown; ciphertext: unknown }, KeyUnavailable>
  readonly open: (e: StoredEvent) =>
    Effect.Effect<Option.Option<unknown>>   // None = key gone (erased) or never held
}>() {}

export const PlaintextCipherLive  = Layer.succeed(PayloadCipher, /* identity codec */)
export const SubjectKeyCipherLive = Layer.effect(PayloadCipher, /* KeyAuthority-backed */)

// Deployments are Layer stacks — the session/store code never knows which it got
export const OrgFleet       = Layer.mergeAll(DagQueryGateLive, PlaintextCipherLive)   // S1
export const WithPII        = Layer.mergeAll(DagQueryGateLive, SubjectKeyCipherLive)  // S4
export const UntrustedRelay = Layer.mergeAll(CarrierGateLive,  NoOpenCipherLive)      // S2
```

---

## 5. Positioning: local-first, p2p, org-first — and what shipped systems do

**Local-first ≠ p2p.** Local-first (Ink & Switch's seven ideals) is a *data-plane*
property: the device replica is primary and fully functional offline. P2P is a *topology*
property: who you sync with. They are orthogonal — most successful local-first systems run
a centralized sync service (Linear, Actual, Obsidian Sync, Ditto); full-p2p local-first
(Anytype, SSB) is the sovereignty corner, not the definition.

**How the field handles identity/authz:**

| System | Identity | Lesson |
|---|---|---|
| Anytype | Self-custodial passphrase→keypair; loss = lockout **by design** | Correct for sovereignty tools; disqualifying for orgs (no recovery/offboarding/admin) |
| Linear-style sync engines | Fully centralized SSO; local replica is a cache | Local-first UX, cloud authority — the mainstream compromise |
| Signal | Central registration; e2ee groups | Central issuance + cryptographic membership (a keys layer) |
| **Matrix** | Federated homeservers | **Authorization-as-events in a replicated DAG** — closest prior art to our grant queries |
| **Ditto** (airlines, defense) | Central identity service issues **offline-capable certs with TTL**; peers mesh-sync | **The enterprise local-first formula — nearly exactly this design** |
| Keyhive (Ink & Switch) | Keys + BeeKEM groups | The trustless endgame; research |
| Jazz | Passphrase **or** centralized auth adapters | Even ideological frameworks ship central auth, because passphrase-only loses users |

Pattern across everything that shipped to organizations: **identity issuance centralizes;
verification goes portable and offline-tolerant, bounded by TTL.** The moment there's an
org (offboarding, recovery, delegation, audit), an issuer reappears — the org is a real
party in the trust model.

**Bluesky/atproto, the instructive non-member:** cloud-first federation with *credible
exit* — not local-first (thin client, PDS-primary), not p2p (PDS→Relay→AppView pipeline).
Identity: `did:plc` resolves via a centralized registry; signing keys are custodied by the
PDS for nearly all users — even the flagship "decentralized identity" network is
central-issuance/portable-verification with custodial keys. Its repos are single-writer
signed Merkle Search Trees: per-record authenticity for free, but **no multi-writer shared
state at all** (aggregation happens in central AppViews) — the exact opposite trade from
this store's unsigned-but-convergent multi-writer DAG, and the wrong shape for a fleet
co-authoring one network model offline. Its private-data/authz story is thin because the
product is public broadcast; erasure is tombstones + legal cooperation. What it teaches:
credible exit as an ideal (a project closure is already a self-verifying export),
separable-authority decomposition, and a warning (not a model) for private shared data.

**RouteLab's placement — "org-first software":** local-first in the data plane
(device-primary SQLite store, days-offline full function, convergence by construction),
centralized in the control plane (identity/credential issuance), with the org — not the
user — as the sovereignty boundary. Authentication moments are control-plane interactions
whose offline window is bounded by credential TTL: the Ditto formula.

**Desktop-hub topology (already paid for):** because the hub is "just an always-on peer,"
a desktop app embedding graph-eventstore is a field hub with zero protocol work — mobiles
discover it on the LAN, open the same sessions; the laptop later runs an upstream session
to the cloud (tiered: device → field-laptop → cloud; transitive convergence handles it).
Control-plane offline: **grants are events, so they replicate to the laptop** — `authGrant`
runs against its local DAG with the internet down; authN verifies challenge-response
signatures against replicated `DeviceEnrolled` events (**revised 2026-08-06** — the earlier
"org-signed certs with TTL" sketch is superseded by enrollment-as-events + a verifier
staleness policy; see the
[Ditto comparison doc §4](./2026-08-06-ditto-comparison-and-hardening-roadmap.md)).
Only *issuance* (enrollment) stays cloud-side.

---

## 6. Store identity & transmission provenance

### 6.1 The fourth concern

The content-addressing design keeps three concerns separate; provenance is a fourth,
distinct from all of them:

| Concern | Question | Lives where |
|---|---|---|
| Integrity | Is this event what it claims to be? | The hash |
| Authorship | Who witnessed/performed the fact? | Actor backlink, **in** the hash (ACTOR events) |
| Authenticity | Can I *prove* who created it? | Deferred signature layer (over the hash, detached) |
| **Provenance** | **Who did *I* receive it from?** | **Local replica metadata — never hashed, never replicated** |

Provenance is a fact about *my replica's history*, not about the event. Two stores
receiving the same event over different gossip paths must converge to the same id — so
`receivedFrom` joins `is_synced`, `persistedAt`, and `sync_peer_frontier` in the local,
per-store, never-hashed category.

### 6.2 Design

- **Store identity:** a durable `storeId` minted at store creation, persisted locally,
  distinct from user identity. Long-term form: a **keypair** (public key = store id) —
  the *same* primitive the authN seam and the signature layer need; one identity serves
  session authN, verified provenance, and origin signatures. Until authN lands, a persisted
  random id gives unverified-but-useful provenance. The user↔store binding stays domain
  material (`UserDeviceRegistered` events — already present in RouteLab).
- **Recording:** `insertWireEvent(event, provenance?: { receivedFrom, sessionId })` — the
  session knows both; locally appended events get `null` (which *is* origin, for this
  store's own events). One `received_from`/`received_at` column per store variant
  (memory-only for now, per the implementation plan's scope). Since `Data` only ever
  answers a `Want`, each event is received exactly once — single-row provenance, no
  multi-receipt bookkeeping.
- **Uses:** data-quality forensics (which device introduced a suspect batch — the org-first
  killer case), retroactive quarantine when a peer is offboarded as untrusted
  (content-*valid* spam is the one threat content addressing cannot stop; provenance is the
  lever), replication ops/analytics.
- **Emergent property:** each store records only its own inbound edge, but the *fleet
  collectively* holds the complete dissemination tree — union the per-store edges and the
  full route reconstructs. No store carries the chain; the chain is distributed across
  exactly the stores that participated.

### 6.3 Rejected: accumulated hop-paths

Accumulating peer ids on the event ("string of origins") fails structurally:

- To accumulate, the path must **travel** — becoming unhashed, mutable wire baggage on an
  immutable event. It can't enter the hash (convergence), so two replicas hold the same id
  with different path attachments, and the store has no principled merge — a merge problem
  reintroduced into a system whose point is that convergence eliminates them.
- Dissemination is a **tree, not a string**; any accumulated list records only the branch
  this copy rode.
- Unverified accumulation is worthless at both trust extremes: redundant among honest peers
  (the distributed union already exists), rewritable noise against dishonest ones — and an
  unverifiable audit trail is worse than none, because it looks like evidence.
- It leaks topology (who-syncs-with-whom broadcast downstream); the local-edge design has
  the opposite property.

**Origin proof doesn't need the path.** Nobody needs a proven *route*; they need a proven
*origin* plus an operational *edge*. The origin is one detached signature by the creating
store over the event hash (the deferred authenticity layer — never touching identity);
intermediate hops become irrelevant. Proving a route would take hop-by-hop signed
forwarding (BGPsec-style ceremony) that no requirement asks for. And once authN lands,
`receivedFrom` silently upgrades from claimed to **verified first hop** with no schema
change.

Honest limit, stated so nobody mistakes it later: **first-hop provenance is a breadcrumb
trail for a cooperating fleet, not a security boundary; origin proof is the signature
layer's job.**

---

## 7. Deferred / follow-ups

- **RouteLab domain change (actionable now):** strip `email`/`name` from
  `UserAccountCreated` (§1) — schema + any dependent projections; ids change, so do it
  pre-production or as a migration.
- **Implementation plan touch:** `insertWireEvent` gains the optional provenance parameter
  and `received_from`/`received_at` (Task 3/5 of
  [the plan](./2026-08-04-replication-memory-demo-implementation.md)) — cheapest while the
  surface is unbuilt. `storeId` can ship with it.
- **Deferred, in order of likely need:** Hello challenge-response authN (device keypairs +
  `DeviceEnrolled` events — see the
  [cert/TTL revisit](./2026-08-06-ditto-comparison-and-hardening-roadmap.md), which
  supersedes the org-signed-cert sketch); `SyncGate` as an explicit service (the plan's
  `grantScope` callback is its seam today);
  `PII()`/`piiSubject` registry support + sidecar + `KeyAuthority` (first PII-bearing
  domain); origin signatures over hashes (trustless peers); epoch rotation for peer
  revocation (offboarding with encrypted payloads); DID/VC (Credo) implementations behind
  the seams — only if cross-org federation ever appears.
- **Not planned:** decentralized trust governance (unsolved everywhere); accumulated
  hop-paths (§6.3); threshold KMS for the org deployment (overkill).

---

## 8. PII walkthrough (2026-08-07): a respondent erasure, end to end — findings

Stress-test of §2 against the realistic case: QUESTIONNAIRE RESPONDENTS — the one place
real third-party PII flows in RouteLab. Ahmed answers FR Layla's questionnaire at Ramses
Station (name, phone, income, home district), phone offline; six months later he invokes
GDPR erasure. Verdict: **the architecture holds; the specification was insufficient** —
five unwritten laws and two operational requirements, all enumerable, none
architecture-breaking. (Read §2 through the supersession ledger: shredding is now an
operation of PayloadCipher/KeyAuthority, not standalone machinery.)

**T0 capture (offline):** phone generates per-response data key `k`; commitments
`H(saltᵢ‖valueᵢ)` in the preimage; `Enc(k, values+salts)` in a local-plane sidecar;
wrapped keys `{k}→hub-pub`, `{k}→store-key`. Plaintext transient in UI only.

**T1 sync:** event + witness + ciphertext sidecar + wrapped key replicate. Ids stable,
witnesses valid, closures PII-blind — the replication machinery is untouched (the
design's genuine strength).

**T2 read:** hub decrypts DURING projection → projection DBs are the PLAINTEXT ZONE.

**T3 erasure:** verify Ahmed operationally → resolve response ids (lookup while keys
alive) → KeyAuthority destroys wrapped + cached keys → append `ErasureExecuted` (the
audit receipt — GDPR requires DEMONSTRATING compliance) → projections drop + replay
(fields → NULL) → phone key caches expire by TTL ≪ 30-day deadline.

**T4 end state:** id unchanged; commitments opaque (salts destroyed with them); witness
valid; new phones syncing the campaign receive ciphertext they can never read.

### The five unwritten laws (now written)

1. **Subject anchor.** `piiSubject`-as-backlink assumed the subject has an identity
   event. Respondents have none — the anchor is **the response event itself**
   (per-response subject keys). The anchor choice defines the erasure unit and key
   granularity; make it explicit per event type in the registry.
2. **Key-transport sidecar.** Keys must NEVER be event payload (events are forever).
   Wrapped-key records `{event, keyId, wrappedTo: storeId, blob}` sync like witnesses —
   a local-plane, append-only sidecar channel. This was the unspecified hole behind
   "PayloadCipher concreteness."
3. **Salts live in the shreddable sidecar, never the preimage.** Low-entropy fields
   (income, phone) are dictionary-attackable: an unshredded salt lets anyone brute-force
   the commitment AFTER erasure. Salt destruction is what closes brute-force. Trade
   accepted: post-erasure, nobody (including the subject) can re-prove the value.
4. **The salt is a SANCTIONED nonce** — an explicit exception to the no-nonce rule.
   PII events opt out of convergence by construction, justified: two FRs recording "the
   same" respondent answer ARE distinct observations; convergence on PII events was
   never desirable.
5. **PII fields are statically excluded from predicates** — gate `payloadPredicate`,
   command invariants, and keyless projectors cannot evaluate ciphertext. Type-level
   enforceable: `PII(schema)` fields excluded from predicate-eligible fields in the
   registry.

### The two operational requirements (mechanisms exist; policies must be run)

- **Projection erasure = drop + replay** (the rebuildable-projection principle IS the
  GDPR mechanism for derived data) + **backup retention ≤ erasure deadline** for
  projection DBs.
- **Subject identification is a process, not crypto**: account-less subjects resolve to
  event ids via identity verification + operational lookup (searchable while keys are
  alive). Must exist organizationally.

### The honest boundary (state it, don't imply universal erasure)

Erasure completes for the controlled system PLUS all honest replicas. A rooted phone
that copied `k` before destruction can still decrypt its local ciphertext — but that
actor could equally have screenshotted plaintext at capture. Same category boundary as
disclosure-is-one-time (hardening §7.2); regulator-accepted; say it plainly.

---

## 9. Verifiable binding events — the certificate in the payload (2026-08-11)

**Question:** `UserLoggedInOnDevice` carries no proof of the login verifiable against the
central auth API. Login uses JWT today — is there a scheme where the server provides a
certificate other peers can verify? (Noting: binding is broader than login — workstation
provisioning, sensor deployment are binding events too — and whatever the answer, the
event STAYS in the domain; this is payload enrichment, not a framework elevation.)

### 9.1 JWT is already a certificate — minus one property

An asymmetrically signed JWT (RS256/EdDSA + published JWKS) is verifiable by ANY holder
of the auth server's public key, offline. The "server-only verification" feel comes from
HS256 (symmetric) deployments, not from JWT itself. So the verification half of the ask
is already in hand. What disqualifies embedding the JWT in the event is the OTHER half:

1. **Bearer semantics.** The token IS the credential. An event payload replicates
   forever to every peer in scope — embedding a bearer token publishes a live credential
   until expiry. Disqualifying on its own.
2. **PII in claims** (email/name) — violates the §1 shedding decision; and claims are
   not shreddable once in a content-addressed payload.
3. **Wrong proposition.** A JWT proves *possession at emission*, said by the emitter.
   The event wants *the authority's own statement* about the binding.

### 9.2 The right construct: authority-signed certificate over a subject-held key

The SSH-user-certificate shape (same shape as WebAuthn attestation, mTLS client certs,
and OAuth DPoP's `cnf` proof-of-possession claim):

```
cert = sign(authorityKey, {
  subject: authSystemId,          // PII-clean — §1 discipline holds
  boundKey: deviceKeyFingerprint, // the device/workstation/sensor public key
  notBefore, notAfter,            // TTL, not revocation lists
  scope?,                         // optional: what this binding is for
})
```

Issuance flow: during the JWT-authenticated login session, the device presents its
public key (the seam-1 device key — already planned for Hello challenge-response); the
auth server returns the certificate; the `UserLoggedInOnDevice` payload carries it.

Why this is safe where the JWT was not: **the certificate is not a bearer credential.**
It is useless without the device's private key — replicating it forever to every peer
costs nothing. It binds three things (subject, key, window) under the authority's
signature, contains no PII, and is fixed bytes at issuance (content-addressing clean;
Ed25519 for deterministic signatures, though even ECDSA is fine since the bytes are
frozen once issued). Login events have no convergence ambitions (per-device,
ms-`occurredAt`), so the preimage question doesn't arise.

**Historical verification** asks "was the cert valid at `occurredAt`?" — expiry never
invalidates history. Requirement that follows: the authority's public-key list is
APPEND-ONLY (JWKS with history retained; rotation adds keys, never deletes). Revocation
= short TTL + re-issuance on session refresh — exactly the §3.3 hybrid ("central
issuance + portable TTL'd verification"); this section is that decision's concrete
mechanism.

### 9.3 The generalization: one payload shape for every binding species

The user's framing is the design: login is one species of *binding event*. Workstation
provisioning (frontdesk) and sensor deployment are the same shape with a different
issuing authority — the ops/provisioning tool signs instead of the auth server. One
reusable payload schema (`AuthorityCertificate`), N binding event types, per-species
authority key. Seam 1's "trust decision" (§3.3) is then literally *which authority keys
you accept for which binding species* — configuration, not architecture.

### 9.4 What it buys, and where it stops (the domain/framework line)

**Buys:** the binding event becomes self-verifying provenance — an auditor or peer
verifies the authority's signature without trusting the store that relayed the event.
"This user did authenticate and bind this key, in this window" survives any number of
replication hops with zero trust in the intermediaries.

**Stops:** the cert does NOT prove subsequent events were authored by that device. That
would need event/Heads signatures by the device key — which is the custody plane
(signed-Heads L1, hardening §5), a framework concern, deferred. The line holds exactly
as posed: **cert-in-payload = domain fact** (richer, verifiable, framework never
interprets it); **signature-chains-over-events = custody plane** (separate decision).
Forward-compatible for free: the key the cert binds is the same device key L1 would
sign Heads with — if L1 ever ships, the chain `authority key → cert (in the domain
event) → device key → signed Heads` closes end-to-end with no new enrollment machinery.

### 9.5 Feasibility with better-auth (2026-08-11): the authority half is already deployed

`packages/auth` runs better-auth 1.4 with the `jwt` plugin: RS256 keypair in the `jwks`
table, served at `/api/auth/jwks` — that JWKS IS the authority public key §9.2 requires
peers to hold. No new key infrastructure.

**The cert = a second, purpose-scoped JWT** (§9.1 rejected the *access token*, not the
format): payload `{sub: authSystemId, cnf: {jkt: deviceKeyThumbprint}, aud:
"routelab/binding-cert", iat, exp}` — `cnf` is RFC 7800 proof-of-possession (DPoP's
claim), the non-bearer ingredient. **Minting:** the jwt plugin's `/token` endpoint is
hardwired to the session token's `definePayload`, so use a small custom better-auth
plugin instead — a session-authenticated `POST /issue-binding-cert` endpoint that
receives the device public key and signs with `jose`, using either the existing jwks
keypair or (cleaner) a dedicated cert-signing key published through the same JWKS
endpoint under its own `kid`. ~50–100 lines, zero new services.

**Discipline items:** (1) audience separation — access-token verifiers MUST reject
`aud: "routelab/binding-cert"` (the rule that makes embed-in-event replay-safe);
(2) cert payload = `authSystemId` only — note the CURRENT access-token `definePayload`
emits email/name (tolerable for a never-persisted transport credential; trim per §1
spirit eventually; the cert must be clean from day one); (3) cert TTL shorter than the
15-day session token, set per-sign; (4) VERIFY against the deployed version that key
rotation appends to the jwks table rather than replacing — historical certs need old
public keys servable (or archive JWKS snapshots; public material, trivially retained).

**What better-auth does NOT provide:** the device half. No DPoP/PoP plugin, no
device-key registry (the passkey plugin's WebAuthn credentials are ceremony-bound
attestation keys — wrong tool for a seam-1 signing key). The device mints its own
Ed25519 keypair and presents the public key during the session — already the plan
(store-keypair design, §4.6). better-auth supplies exactly the authority half: session
truth, signing key, JWKS distribution — all three already in production.

---

## 10. Login-transactional binding: sync sheds the JWT (2026-08-12, user's proposal)

**The move:** the login endpoint becomes the transactional witness moment. The phone
sends its store public key with the login request; the endpoint verifies credentials
via better-auth, then — BEFORE returning success — appends `$StoreAnnounced(K)` +
`UserLoggedInOnDevice{store, accountCreation}` in one chain, hub-authored,
hub-witnessed at origin. Generalizes the §4.8/29cde394 value-carried co-witness
bootstrap from admin pre-provisioning to EVERY login; `EnrollStore`-as-command
dissolves into the login flow. Hub-authored is CORRECT here (vs phone-authored +
async witness): no unbound window, server-clock `occurredAt`, phone's genesis copy
converges via AlreadyExists. Order matters: authenticate FIRST, append second (binding
records only credential-verified logins); lost-response retry = another login event,
harmless (login history is wanted data). Cross-DB note: auth DB and event store are
two stores, no distributed txn — append after credential verification, return success
after append; an appended binding without a delivered response is truthful.

### 10.1 Sync authN = possession + the gate's first hop (SyncAuthMiddleware dies)

No JWT anywhere in sync. Replacement is not new middleware — it is the two seams
already specified: `PeerAuthenticator` (challenge-response, possession of K NOW) +
the `SyncGate` lineage query whose first hop checks THREE things:
1. **Bound** — binding traces `$StoreAnnounced(K)` → `UserAccountCreated`, AND is
   `witnessedBy(hubKeys)` — the forgery defense (rooted device can fabricate the
   event, not the hub's signature on its id);
2. **Active** — no subsequent logout/unbind/revocation event (latest-login temporal
   query);
3. **Fresh** — binding `occurredAt` within `T_identity` — the TTL migrated to the
   verifier per doctrine; re-login forced by policy, no expiring artifact.

**Attack surface:** no key → challenge fails. Self-minted K′ → announcement authorable
but unbound: self-lineage floor at most (inert; RouteLab dial = deny-unbound, lobby
floor is for self-enrollment deployments). Stolen store key → the real exposure,
strictly better than a stolen 15-day JWT: revocable PER-STORE by a domain event at
sync speed; blast radius = one user's scope under per-(device,user) partitioning.
Stolen password → attacker binds own store; same as password theft today but now
auditable (which store, when, hub-witnessed, `receivedFrom` forensics). Replay → gone;
nothing bearer crosses the wire.

### 10.2 The JWT retreats to the dashboard — and shrinks back to 15 minutes

Command classification: ~111/112 commands are online dashboard/admin ops; phone field
writes are locally-appended events that SYNC, not mutations. Post-change, the phone's
HTTP surface = login moment + sync — **the phone never holds a JWT**. The JWT survives
only as the dashboard session credential (rung 1, bearer-online, correct tool),
supplying the command layer's actor — the human front door stays better-auth. Payoff
closing the §9.5 finding: the 15-DAY TTL existed only so field hubs could verify sync
JWTs offline (rung 2). Sync no longer uses JWTs → access token drops to the 15-minute
default → the frozen-`roleInOrg` staleness liability evaporates.

### 10.3 The witness IS the certificate (§9 convergence)

Via the self-lineage floor, the phone syncs down its own hub-witnessed binding right
after login. At an offline field laptop: phone opens a lobby session, pushes binding +
hub witness; laptop verifies the witness signature against the hub's known public key
— offline, no JWKS cache, no expiry. **The hub's witness on the binding event is the
§9 certificate in native vocabulary**: an authority's detached signature over a
content-addressed statement of "this user bound this key, at this time." §9.5's
better-auth cert stays relevant only where the trust root must be the AUTH SYSTEM's
key rather than the hub store's key (federation, external auditors); inside the
fleet, witness = cert. Rung 2's cached-JWKS machinery was scaffolding for a problem
that no longer exists — the field-hub story strictly improves.

### 10.4 The one real gap: binding propagation

Fresh login → phone meets a field laptop that never saw the binding → laptop can't
evaluate hop 1 locally. Two designed mitigations, no new mechanism: (a) self-carried
credential — the phone pushes its own witnessed binding in the lobby session (§10.3);
(b) identity-plane standing pull (§8.5 directory scope: Seed($StoreAnnounced) ∪
bindings ∪ grants, tiny, witnesses riding) for topologies preferring
pre-distribution.

### 10.5 Coda: authentication has moved into the store (2026-08-12, user's naming)

§4.8 said "the store is the IAM for stores" — but that covered AUTHORIZATION. §10
completes it for AUTHENTICATION: the identity→key BINDINGS are now store facts. Full
absorption inventory: credential registry ($StoreAnnounced), policy DB (grants),
revocation list (unbind/revoke events), and now the CA's ledger (witnessed bindings)
— everything an IAM *stores*.

**Vocabulary correction (load-bearing, §5.5):** not "trusted events" — ordinary
events + witnesses + DISCERNING QUERIES. A forged binding settles as inert spam;
trust attaches at judgment time inside `witnessedBy(hubKeys)`, by the judge, per
question. Fusing trust into the event class is exactly what killed elevated events.

**The two irreducible externals:** (1) the human front door — a DAG can't check a
password; better-auth is the oracle, the login endpoint the transduction point where
external authN is minted into store vocabulary; (2) the trust root — "trusted peer"
bottoms out in a configured key set (§8.5 self-succession makes rotation event-borne;
the INITIAL set is config forever). Between the two anchors — issuance, distribution,
verification, revocation, audit — everything is store machinery. The possession proof
(challenge-response) never enters the store: authN = durable facts in store × live
liveness proof at socket. The store replaced the credential DATABASE, not the
handshake.

**The price, stated as a rule:** revocation latency = replication lag (the §8.9/8.10
withholding case, with authN stakes; PKI soft-failed here — unreachable CRLs get
ignored). `T_identity` is therefore not just "re-login every N days" — the verifier
REFUSES TO JUDGE when its identity-plane frontier is staler than policy: silent
fail-open → explicit fail-closed. Corollary: the identity plane is the one subgraph
worth multi-homing ("gossip the authority plane for pennies").

**Prior-art ledger addition:** closest shipped relative = **Key Transparency**
(CT-derived Merkle-log key directories, WhatsApp/iMessage) — identity→key bindings in
an auditable append-only log, authority equivocations provable. Same trust geometry,
two upgrades here: the log is the substrate the app already replicates (no parallel
infrastructure), and bindings participate in the DAG — gate-traversable, event-
revocable, grant-joined. A key-transparency log with a query engine attached.

### 10.6 Shared-store walkthrough: the front desk under §10 (2026-08-12)

§10 as written assumed observer's 1:1 store↔user shape (gate hop = store→USER→grants).
Stress test: one store per front-desk workstation, property = confidentiality
boundary, receptionists rotate across shifts.

**The forced question:** if the front-desk gate resolved logins as principals, three
receptionists' logins on one workstation would union their grants — the exact
scope-union leak that motivated observer's per-user stores. **Resolution = discerning
readers, one level up: same event, role assigned by the reader.** `UserLoggedInOnDevice`
states one fact in both deployments ("Layla began a session on this store"); the GATE
QUERY differs. Observer's gate consumes logins as principal-resolving
(store→login→user→grants). The front-desk gate IGNORES logins and walks the
provisioning binding (store→TerminalAccessGranted→property→filters). The partitioning
declaration lives in the gate query — not in event vocabulary, not in a store-type
flag. On a shared store, logins DEMOTE from sync principal to **actor-audit
substrate**: session brackets giving `actorAccountCreation` a credible temporal
context ("who was on shift when this appended").

**Transactional witness moment generalizes:** observer = login endpoint (§10);
front desk = the APPROVAL command — workstation self-requests via lobby
($StoreAnnounced + TerminalAccessRequested, event-carried bootstrap §4.8), manager
approves on dashboard, approval command executes ON the hub → hub-authored, witnessed
at origin automatically. Both deployments: binding minted hub-side at an
authenticated moment (endpoint / authorized command). No new mechanism.

**Offline shift change — graduated ACTOR credibility:** online shift start = login
endpoint, hub-witnessed, full credibility. Offline (WAN down): DAG can't check a
password → workstation authors the session event LOCALLY after a local unlock (PIN
against a previously-online session; NEVER cached password hashes) → store-vouched,
SELF-ASSERTED. Safe because sync never consults it (sync rides the provisioning
binding). Actor-consuming readers discern hub-witnessed vs workstation-asserted
sessions via witnessedBy — and the DOMAIN decides what unwitnessed sessions may do
(routine ops proceed + flagged in audit; strong-actor commands demand online
session). Same graduated-credibility shape as the §8.6 trust strata.

**Leak check passes structurally:** front-desk gate never reads logins → nothing to
union; observer gate reads only its single user's binding → per-user confidentiality
kept. Each deployment's leak model = its own gate query; mispairing caught by
AuthStack<P> typing.

**Sensors = the degenerate case confirming the shape:** provisioning binding by ops
(§9.3 species), no logins, no actor. General law: every store has exactly ONE
principal-resolving binding species (login for personal stores, provisioning for
shared/instrument stores); human sessions are a separate, optional, actor-plane
concern.

**New finding — `T_identity` is per-verifier AND per-binding-species:** an FR past
T_identity offline cannot re-login (needs cloud); a strict field laptop would refuse
them — stranding collection where the architecture should shine. Freshness was always
verifier policy: cloud hub strict; field laptop lenient or PUSH-ONLY posture for
stale-bound peers (ingest, defer serving until re-verification). Provisioning
bindings don't age like sessions: their freshness = revocation-absence + frontier
freshness, not binding age. §10.1's third check generalizes accordingly.

---

## 11. The judgment grammar: a temporal algebra for gate/decision queries (2026-08-12)

**Question:** is there a formal temporal algebra for the gate queries — e.g.
`TerminalAccessGranted ←request TerminalAccessRequested` (precedence) plus "valid only
if witnessed by hub"? Answer: yes, and HALF already exists — the scope grammar
(down-set algebra, [syncgate grammar doc](./2026-08-07-syncgate-grammar.md)) governs
what REPLICATES; this section names the second algebra governing what may be CONCLUDED.

### 11.1 Precedence is a construction, not a proposition

`Granted ←request Requested` needs no temporal logic: a backlink can only reference an
id the author possessed, and the id is a hash of the referent — the DAG is
**proof-carrying happens-before**. Two temporal materials, never confuse them:
`occurredAt` = CLAIMED time (extrinsic, attacker-chosen, proves nothing); backlinks =
PROVEN order (intrinsic, forgery-proof). Backlinks physically cannot reference the
future → every definable property is a PAST-ONLY formula → decidable and stable over a
growing store (the past never changes). Formal anchor: **Winskel event structures** —
configurations (downward-closed sets) = the scope grammar's down-sets/consistent cuts.

### 11.2 Three sorts of judgment, three stability classes

| Sort | Example | Formal home | Stability |
| --- | --- | --- | --- |
| Structural precedence | `Granted ←request Requested` | causal order / event structures | free — proof-carrying, checked at append |
| Monotone predicates | `witnessedBy(hubKeys)`, `tracesTo(...)` | epistemic modality; **CALM-monotone** | final once true; coordination-free |
| Guarded negation | `absent(Revoked)`, `latest(login)`, `fresh` | stratified Datalog¬ + **watermarks** | stable only relative to a guarded frontier |

- **Monotone** (CALM theorem, Hellerstein/Alvaro: monotone ⇔ coordination-free):
  witness sets and backlink reachability only GROW → any replica's positive judgment
  is final, offline, everywhere. This is why "granted-and-hub-witnessed" is safe for a
  field laptop to conclude alone.
- **Witnessed-at-origin nicety:** hub-authored events (commands run on the server)
  carry the hub witness at birth → the monotone predicate holds over the event's whole
  lifetime → validity stable from birth, no staged window. Phone-authored events:
  validity is honestly a TWO-PLACE relation `valid(e, F)` (event × judge's frontier),
  flipping monotonically when the witness arrives.
- **Witness TIME is outside the algebra by construction:** witnesses are a sidecar
  keyed on the id, no backlinks — "hub witnessed BEFORE X" is inexpressible,
  deliberately. If witnessing-order matters domain-wise (evidence custody), model it
  as a domain EVENT (§8.8 custody-as-domain-fact class).
- **Non-monotone** ("no revocation since", "latest login", "fresh"): can flip on late
  arrivals — CALM's coordination-needing class. Our coordination-free answer: GUARDS.
  `T_identity` frontier-freshness is a **watermark**: the verifier refuses to evaluate
  an absence-claim unless its identity-plane frontier is fresh within policy.
  Formally: stratified Datalog¬ with watermark guards — decidable, and incrementally
  maintainable (ties to IVM: witness arrival = differential update; the §8.6
  witness-arrival-dirty-trigger requirement falls out of the formalism).

### 11.3 The typed judgment grammar (design shape)

Counterpart of the scope grammar, with the type system enforcing CALM:
combinators `after(backlink)` (free — the registry declaration IS it),
`witnessed(policy)` (monotone, freely composable), `absent(tag, via)` /
`latest(tag, via)` — which DO NOT TYPE-CHECK without a `guard(plane, T)` freshness
declaration. Writing "no revocation" without declaring which frontier you trust and
how stale it may be = compile error (the `execute(true)` / `Scope<"Sound">` phantom-
brand trick, third instance). Two grammars, one substrate, kept apart by the existing
reconciliation law (witnessedBy never in a SERVED scope — witnessed sets aren't
down-sets): **scope grammar = what replicates (down-sets only); judgment grammar =
what may be concluded (monotone freely; negation only under guard).** Matrix state
resolution is the cautionary tale of doing this ad hoc; past-formulas + guarded
negation is the restriction their protocol lacked.

### 11.4 The fourth declaration surface (answer to "is the trust query part of the domain model?")

Yes — precisely, and §8.6 already implied it ("every sentence containing 'enough'
belongs to the domain"; witnesses are first-class queryable data, not gate
internals). The judgment grammar makes it a TYPED, DECLARED surface. A domain model
in this architecture now has FOUR declaration surfaces:

1. **Vocabulary** — events + backlinks (the registry): what facts exist and how they
   relate structurally;
2. **Write-law** — commands + invariants: who may append what, under which payload
   rules;
3. **Disclosure** — gate scopes (scope grammar): which replicas may HOLD what;
4. **Credibility** — trust/judgment queries (judgment grammar): which testimony
   COUNTS, for which question, at what freshness.

Boundaries: the domain defines trust QUERIES, never the witness MECHANISM (keys,
signature verification, storage, propagation = infra stratum, §8.6). And not every
domain writes surface 4 explicitly — a hub-and-spoke org whose write authority is the
hub may need `witnessedBy` only in the gate's binding hop; surface 4 grows exactly
where the domain has questions whose answers depend on testimony credibility
(bindings, permission displays, corroboration dashboards, audit). Where a domain
leaves it blank, the blank is now VISIBLE — an undeclared trust posture, not an
unasked question.

### 11.5 Trust roles: naming authorities without naming topology (2026-08-12)

**The tension (user's catch):** statically-checked `witnessedBy` seems to require a
taxonomy of STORES ("the hub") in domain code — which would leak topology into the
domain layer, the exact foreclosure we refused Jazz for (hardening §11.2). Keys
rotate; dev/staging/prod cast different hubs; federations have none.

**Resolution: a taxonomy of TRUST ROLES, not stores.** The domain's trust sentences
never mean "store 0x3f…" — they mean "the BINDING AUTHORITY", "the GAUGE NETWORK",
"the ENROLLMENT APPROVER": dramatis personae, legitimately domain vocabulary. The
domain declares the CAST LIST; the deployment does the CASTING (role → key policy);
the framework knows neither. "Hub" appears only in deployment config, never in domain
code — topology-transparency survives.

**Static typing = requirement accumulation (the Effect R channel):**
```ts
class BindingAuthority extends TrustRole("BindingAuthority") {}

const bindingValid = after("request")
  .and(witnessed(BindingAuthority))                 // Judgment<..., BindingAuthority>
  .and(absent("Revoked", guard(IdentityPlane, T)))  // Judgment<..., BindingAuthority | IdentityPlane>

// RouteLab:    Layer.succeed(BindingAuthority, atLeast(1, [hubAnnouncementId]))
// Federation:  Layer.succeed(BindingAuthority, atLeast(2, [orgA, orgB]))
```
Roles accumulate as phantom requirements; INSTALLING a gate with unprovided roles is
a compile error; guard planes are requirements resolved the same way. FOURTH instance
of the phantom-requirement trick (DraftEventChain Required, Scope<"Sound">,
guard-typed negation, trust roles), extending the AuthStack<P> pairing discipline.

**Casting resolution ladder** (the Layer provides a RESOLVER, not a constant):
static keys → **announcement-id-pinned** (resolve to a $StoreAnnounced id, follow the
store's key-rotation lifecycle events — config that survives re-keying) → quorum
policies (atLeast(k, …)) → event-borne self-succession (§8.5 WitnessSetRotated
chains). This is the superseded AttestationPolicy.authorizedFor ladder ("configured
keys → temporal key sets → event-borne grants") reborn PER-ROLE on the consumer side,
where §5.5 said trust belongs.

**Limit, stated plainly:** types enforce that every trust sentence is FULLY CAST,
never that the casting is WISE (role → right key = config truth, compiler-
unreachable). The good version of the §5.5 residue: role indirection concentrates the
trust burden from queries scattered across the domain into ONE deployment casting
file — the single place a security review must read.

### 11.6 The resolution ladder, thoroughly (2026-08-12)

**"Config truth" is an epistemic category, NOT the Effect Config module.** It names
where correctness comes from: the compiler verifies the casting is COMPLETE; the
store verifies chains FROM an anchor; the anchor itself ("this key/set IS the
legitimate BindingAuthority") is exogenous — asserted by an operator out of band,
whether delivered as a literal, env var, file, or Effect Config (which adds
parsing/redaction hygiene, zero epistemic upgrade). Concrete form per codebase
preference: `Layer.succeed(Role, resolver)` with literal anchors at the composition
root. This is §10.5's second irreducible external, unchanged.

**Structure correction: the "ladder" flattens a 2-AXIS GRID** — (a) where the living
truth resides: config file vs store-resident chain from a config anchor; (b) how many
parties: one vs threshold-k. Along the flattened ladder, store-residency of change
increases while the config surface SHRINKS AND HARDENS: never disappears
(regress-stopper irreducible), but degenerates from living truth operations must
maintain into immutable genesis anchors.

1. **Static keys** — resolver = constant; witness signer ∈ config-listed set. Zero
   store dependency (bootstrap-friendly). Weakness purely operational: config IS the
   living truth → rotation/compromise = fleet-wide rollout; revocation latency =
   config-distribution latency; stale verifiers reject valid new keys or keep
   accepting compromised ones. X.509-pinning economics. RouteLab today.
2. **Announcement-id-pinned** — config names the STORE: anchor = deterministic
   $StoreAnnounced id (= the genesis key, immutably). Resolver = QUERY: walk rotation
   lifecycle events (each signed by the PREVIOUS key — chain of custody on the
   self-lineage floor) to the current key. Rotation stops touching config (one signed
   event, sync-speed). Doesn't fix: genesis-key compromise before rotation = game
   over, same as rung 1. **Key structural fact: from this rung up the resolver is
   ITSELF a §11 judgment** — "current key of S" is a latest-judgment (non-monotone) →
   requires the identity-plane watermark; the ladder recurses into the grammar, so
   §10.5's stale-frontier rule covers rotation with no extra machinery.
3. **Quorum** — a COMBINATOR, not a step: atLeast(k, members), each member resolved by
   rung 1 or 2. Buys the §8.9 three cases (authority not singular / not yours / not
   safe — forgery costs k independent compromises). Spends liveness (§8.5 enrollment
   latency; RouteLab default k=1). Membership changes still config rollouts.
4. **Event-borne self-succession** — WitnessSetRotated{newSet, threshold} witnessed by
   quorum of the OLD set; config = genesis set + threshold, immutable, checked into
   the repo. Resolver answers the fully temporal question ("in the set current AS OF
   the chain when it signed") — the §5.3/5.4 temporal-authority caveat discharged
   structurally. Prior art: TUF root-role succession, CT/Sigsum witness evolution —
   imported, not invented. Failure mode = GOVERNANCE not crypto (colluding old quorum
   hands succession to attackers, undetectable as betrayal); cold-start = replay the
   succession chain (bounded, tiny).

**Operational summary — what does a rotation cost?**

| Rung | Config holds | Key rotation | Membership change |
| --- | --- | --- | --- |
| 1 static | living key set | fleet rollout | fleet rollout |
| 2 pinned | genesis key (announcement id) | one signed event | — |
| 3 quorum | k living pins + threshold | per-member rung cost | fleet rollout |
| 4 succession | genesis set + threshold (immutable) | one event | one quorum-witnessed event |

**The ladder in one sentence:** each rung migrates one more class of trust-root change
from "git commit to the casting file + redeploy" into "event in the DAG + sync" — at
rung 1 the casting file's git history is the trust-root ledger; by rung 4 that ledger
lives in the event store (replicated, witnessed, queryable) and the casting file has
become a genesis block: written once, audited forever, never edited.

### 11.7 Worked code sketch: the whole machinery in one query (2026-08-12)

Design fiction (nothing implemented); every type move has a codebase precedent.
The observer binding gate (§10.1 bound/active/fresh) + the §11 TerminalAccessGranted
example, end to end.

```ts
// 1. DOMAIN — cast list + planes (no keys, no topology)
class BindingAuthority extends TrustRole.Tag("BindingAuthority") {}
class EnrollmentApprovers extends TrustRole.Tag("EnrollmentApprovers") {}

// Grammars touch exactly here: a plane IS a scope expression;
// Plane.make only accepts Scope<"Sound"> (reconciliation law upheld).
const IdentityPlane = Plane.make("identity",
  Scope.seed("$StoreAnnounced_v1").descend(["store", "request", "grant"]))
const identityGuard = Guard.fresh(IdentityPlane, Duration.days(7))

// 2. JUDGMENTS — fourth declaration surface
const activeUserBinding = Judgment.for("UserLoggedInOnDevice_v1")
  .after("store")                    // sort 1: structural — free, registry-checked,
  .after("accountCreation")          //   proof constructed at append; brings refs
  .witnessed(BindingAuthority)       // sort 2: monotone — adds to R; CALM-final
  .latestPer("store", identityGuard) // sort 3: guarded negation — guard NOT optional
  .absent("UserLoggedOutOfDevice_v1", { via: "login" }, identityGuard)
// : Judgment<"UserLoggedInOnDevice_v1", BindingAuthority | PlaneFrontier<"identity">>

const validTerminalGrant = Judgment.for("TerminalAccessGranted_v1")
  .after("request")                  // Granted←Requested: construction, not proposition
  .witnessed(BindingAuthority)       // hub-authored ⇒ witnessed at birth ⇒ stable from birth
  .absent("TerminalAccessRevoked_v1", { via: "grant" }, identityGuard)

// 3. COMPILE ERRORS the discipline produces
//   .absent("TerminalAccessRevoked_v1", {via:"grant"})   ✗ no 2-arg overload (CALM by arity)
//   .after("approver")                                   ✗ not a backlink of the tag (registry)
//   .witnessedBefore(...)                                ✗ does not exist — witness TIME
//                                                          inexpressible by construction (§8.8)

// 4. GATES — discerning readers; same event, role assigned by the reader (§10.6)
const observerGate = SyncGate.make((peer: VerifiedKey) =>
  Effect.gen(function* () {
    const announcement = announcementIdFor(peer.publicKey)   // deterministic, no index
    const binding = yield* activeUserBinding
      .where({ store: announcement })
      .evaluate()   // Effect<Option<Verdict>, StaleFrontier, BindingAuthority | PlaneFrontier<"identity">>
    return yield* Option.match(binding, {
      onNone: () => Effect.succeed(Scope.empty),             // deny-unbound dial
      onSome: (b) => designationScopes(b.refs.accountCreation), // verdicts carry evidence
    })
  }))

const frontDeskGate = SyncGate.make((peer: VerifiedKey) =>
  validTerminalGrant
    .where({ request: requestsFrom(announcementIdFor(peer.publicKey)) })
    .evaluate()
    .pipe(Effect.flatMap(Option.match({
      onNone: () => Effect.succeed(Scope.lobby(peer.publicKey)),  // self-lineage floor
      onSome: (g) => propertyScopes(g.refs.request),
    }))))

// 5. CASTING — one file per deployment; "hub" exists here and nowhere else
const RouteLabCasting = Layer.mergeAll(          // rung 1: git history = trust ledger
  BindingAuthority.static([HUB_PUBLIC_KEY]),
  IdentityPlane.tracked)
const RouteLabCastingV2 = Layer.mergeAll(        // rung 2: resolver is itself a §11
  BindingAuthority.pinned(HUB_ANNOUNCEMENT_ID, identityGuard),  // judgment (walks
  IdentityPlane.tracked)                                        // KeyRotated, guarded)
const FederationCasting = Layer.mergeAll(        // rungs 3+4
  BindingAuthority.succession(GENESIS_WITNESS_SET, { threshold: 2 }),
  EnrollmentApprovers.quorum(2, [
    TrustRole.pinned(ORG_A_ANNOUNCEMENT, identityGuard),
    TrustRole.pinned(ORG_B_ANNOUNCEMENT, identityGuard),
    TrustRole.pinned(ORG_C_ANNOUNCEMENT, identityGuard)]),
  IdentityPlane.tracked)

// 6. INSTALLATION — the R channel settles
// serve(observerGate)  ✗ 'BindingAuthority | PlaneFrontier<"identity">' not 'never'
serve(observerGate.pipe(Layer.provide(RouteLabCasting)))      // ✓
serve(frontDeskGate.pipe(Layer.provide(FederationCasting)))   // ✓
```

Readback: the three sorts are three API SHAPES (after = free; witnessed = adds
requirement; absent/latestPer = no guard-free signature — CALM by arity).
StaleFrontier in the error channel = §10.5 fail-closed made unignorable. The casting
file is the entire deployment delta: gates differ by domain, hub-vs-federation
differs only in section 5.

### 11.8 Critique of §11.7 — four catches, renames, opportunities (2026-08-12)

**Catch 1 — Judgment.for(tag) re-attaches trust to event types** (the §5.5 dissolved
mistake returning through API ergonomics): different questions about the same tag have
different credibility demands. Fix: judgments = NAMED QUESTIONS
(Trust.question("active-binding-for-store", …)) living with consumers; §11.4
corrected — surface 4 is a LIBRARY OF QUESTIONS the domain publishes, never a
per-event registry default.

**Catch 2 — predicate/selection conflation:** valid(e,F) is a predicate on a GIVEN
event; the gate usage was a QUERY (find the satisfying event). Split:
Select.events(tag) (judgment-filtered candidates) vs Trust.check(e) (predicate),
shared combinators.

**Catch 3 — the guard's unanchored trust assumption (GENUINE GAP):** freshness is
only measurable as CONTACT RECENCY with a source serving the plane; syncing from an
arbitrary peer is worthless for absence claims (withholding relay → fresh garbage).
The watermark needs its own trust anchor: Guard.contact(Horizon, {via: Role, within})
— the guard's source role enters R like any other; GUARDS ARE ALSO CAST. (CT reached
the same rule: gossip with the log or its mirrors, not with anyone.)

**Catch 4 — combinator order is semantic:** latest orders by CLAIMED occurredAt —
sound only over already-witnessed candidates ("latest among witnessed" ≠ "witnessed
among latest"). Fix: TYPE-STATE BUILDER PHASES — structural → credibility → temporal —
temporal combinators only offered after the credibility phase bounds candidates.

**Renames:** after → **follow** (structural dereference, not temporal — "after"
undermines §11.1's own thesis); Plane → **Horizon** ("plane" collides with the four
security planes; the guard's object is a named tracked scope staleness is measured
against). "Casting" survives.

**Opportunities:** reactive judgments (question.changes() → Stream<Verdict>; §8.6
witness-arrival-dirty implies it; mid-session revocation narrows live scope); compile
BOTH grammars to the one §13 engine (witnessed = bitmap AND against witness index;
absent = ANDNOT over descendant cone); deny/lobby dial = cast config not inline gate
code; provenance semirings (Green/Tannen) as the formal vehicle for evidence-carrying
verdicts.

### 11.9 Predecessors: event sequences as distributed graph (2026-08-12)

Four strands, each deep, none unified — matching §6's ledger verdict; this sweep adds
missed antecedents:

1. **Substrate (replicated event graphs):** Lamport happens-before → git/SSB/
   Hypercore/IPFS → Merkle-CRDTs (cited). ADD: **Kleppmann Byzantine line** (hash-DAG
   replication tolerates Byzantine peers for CONVERGENCE, provably not for GLOBAL
   INVARIANTS — our command-quadrant analysis as a theorem); **blockDAG consensus**
   (Hashgraph virtual voting, SPECTRE/PHANTOM — trust decisions computed FROM graph
   structure). Matrix = closest shipped + cautionary.
2. **Formal reasoning (logic over partial orders):** Winskel (cited); **Petri-net
   unfoldings/McMillan** (model checking over occurrence nets); **temporal logics on
   Mazurkiewicz traces** (Thiagarajan local logics — §11.1's exact formal home with
   decidability results); **Halpern-Moses epistemic logic** (witnessedBy as knowledge
   modality); CALM.
3. **Authorization logics (trust calculi):** **BAN** (jurisdiction = trust role) →
   **ABLP speaks-for** → **SPKI/SDSI local names** (solved §11.5's
   topology-free-authority-naming ~1996) → **Datalog authz** (Binder/SecPAL/DKAL —
   "authz = Datalog with says" = the judgment grammar over certificates instead of a
   DAG) → **proof-carrying authorization** (verdicts-carry-evidence as a research
   program) → UCAN/ocap.
4. **Key-state-as-log:** **KERI** = the strongest single hit — self-certifying ids,
   hash-chained key event logs (inception/rotation), WITNESS RECEIPTS, duplicity
   detection = rung 2 + rung 4 + witnesses + equivocation gossip as a dedicated
   identity system; ours embeds a KERI-like KEL per store inside the general store.
   **Radicle identity docs** (delegate quorum = rung-4 shipped), TUF succession,
   CT/KT (cited), **in-toto** (policy over signed-attestation DAGs).

**Verdict:** strands decades-deep (de-risking: every hard sub-problem has
literature); the unoccupied space = the COMPOSITION — one substrate that is domain
model + replication structure + key-event log + attestation store, with a TYPED
judgment calculus (SPKI-style roles, first-class watermarks). KERI does keys-only;
in-toto attestations-only; Matrix untyped/ad-hoc; the authz logics never had a
replicated substrate. KERI + SPKI/SDSI join the §6 prior-art ledger.

### 11.10 Which domains the judgment machinery serves (2026-08-12)

Method: invert §8.9's tests — benefit ∝ how many trust conditions fail (authority not
singular / not yours / not safe) + two §10-11 additions: judgment far from the
authority (offline/multi-hop) + corroboration state visible to the decision.
RouteLab passes almost none (k=1, single org) — needs only binding judgments + audit.

**Tier A (whole stack):** multi-agency disaster/humanitarian response (§8.7's domain;
+ beneficiary PII shredding); human-rights/conflict documentation (best single fit:
untrusted relays, Berkeley-Protocol-as-judgment-grammar, courts as ultimate
discerning reader, state-shaped adversary, shreddable sources); multi-site clinical
trials (RouteLab's structural twin PLUS failed trust conditions; 21 CFR Part 11 =
a judgment query in prose); election observation (partisan authority = threat;
quorum buys legitimacy; graduated public tallies).

**Tier B (one subsystem):** supply-chain custody/trade (witnesses+roles; in-toto
proved the shape); cross-org credentialing (guarded negation offline: "issued AND
not revoked" at a dead border post; EU DCC key theft = rung-3 argument); legal
evidence/forensics (custody-as-domain-fact, §8.8's narrow class); tactical-edge/DIL
ops (graduated verdicts + per-verifier watermarks).

**Tier C (RouteLab's class):** field research, inspections, insurance assessment —
one org, fraud-shaped adversary; want binding judgments + gate + audit at k=1/rung 1;
the LADDER is what serves them (bottom rungs without upper-rung costs).

**Anti-domains:** single-org online SaaS with trusted server (every judgment
collapses to witnessedBy(server) = constant → pure overhead); construction/collab
domains (Jazz-shaped; §11.4 split already ceded them; little testimony to judge).

**Signature:** domains where observations must be MORE trustworthy than the
observers, infrastructure, or relaying authorities — and decisions happen far from
where trust is minted. Product note: the judgment machinery's natural market is
BIGGER than RouteLab — RouteLab needs the bottom rungs; the top-rung domains
(multi-authority, contested, offline) are the ones current tooling (Jazz-class,
central IAM, KERI/in-toto point solutions) serves worst.
