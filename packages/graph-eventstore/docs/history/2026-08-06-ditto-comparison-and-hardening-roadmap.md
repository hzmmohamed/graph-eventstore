> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-06-ditto-comparison-and-hardening-roadmap.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# graph-eventstore vs. Ditto — Comparison, Hardening Roadmap & the Cert/TTL Revisit

**Date:** 2026-08-06
**Status:** proposed — analysis/roadmap only; sync arc deferred 2026-08-12
**Builds on:** [2026-08-03-p2p-replication-streams-design.md](./2026-08-03-p2p-replication-streams-design.md),
[2026-08-06-identity-authz-pii-seams.md](./2026-08-06-identity-authz-pii-seams.md)
**Revises:** the device-cert/TTL sketch in the identity doc §3.3/§5 — see §4 below.

Ditto is the closest shipped relative of this system: same architectural pattern (central
credential issuance, portable TTL-bounded offline verification, device-primary data,
opportunistic sync), deployed in mission-critical settings (aviation, QSR, defense). The
comparison is worth recording precisely because the gap has a precise shape: **they are
ahead on transports and operational hardening; we are ahead on data semantics,
verifiability, and erasure** — and several of their headline features are things content
addressing gives us structurally for free.

Sources: Ditto docs — [Syncing Data](https://docs.ditto.live/key-concepts/syncing-data),
[Delta State CRDTs](https://www.ditto.com/blog/dittos-delta-state-crdts),
[Mesh Networking](https://docs.ditto.live/key-concepts/mesh-networking),
[Transports Overview](https://docs.ditto.live/sdk/v4-8/sync/concepts/transports-overview),
[Cloud Authentication](https://docs.ditto.live/auth-and-authorization/cloud-authentication),
[Certificate-Based Security](https://docs.ditto.live/sdk/v4-8/auth-and-authorization/certificate-based-security).

---

## 1. What each system is

**Ditto:** a mutable **document database with CRDT merge and a hardened mesh transport
layer.** JSON-like documents; field-level Last-Write-Wins registers, counters, nested CRDT
maps; causality via per-document **version vectors** (one counter per peer) with Hybrid
Logical Clocks; sync = version-vector comparison → tree-traversal diff; deletion via
propagating tombstones, local space reclaim via `EVICT`. Small Peers (device SDKs, 6+
platforms) form flood-fill **multi-hop meshes** over BLE (~130 m) / AWDL / Wi-Fi Aware /
LAN, with a multiplexer racing transports; a **Big Peer** aggregates to cloud and exports
via CDC. Auth: **X.509 certs issued by the Big Peer** with offline validity windows;
read/write query-permissions embedded in the cert.

**graph-eventstore:** an append-only, **content-addressed event DAG.** Facts accumulate and
never merge; causality is structural (backlinks); identity is the hash; replication is
heads-frontier closure reconciliation over any `Socket`; state is derived by projectors;
partial replication and authorization share one grammar (`LineageEventFilter`).

## 2. Axis by axis

| Axis | Ditto | graph-eventstore | Verdict |
|---|---|---|---|
| **Conflict semantics** | Field-level LWW — a concurrent write **silently loses** | No merges exist; concurrent facts both persist; conflict is a domain concept in projections/commands | **Different by design — ours is right for data collection.** A survey platform must never silently drop a fact; a POS current-state system tolerates LWW |
| **Causal metadata** | Version vector per doc = one counter **per peer**, + HLC dots per tree node | **Zero** — causality *is* the backlinks; no per-peer bookkeeping | **Structurally leaner at fleet scale** (50+ devices × thousands of docs is where per-peer vectors hurt) |
| **Sync delta** | VV compare → minimal tree diff | Heads exchange → backward closure walk | **Parity** (both O(delta)); ours adds self-verifying transfer units |
| **Partial replication** | Query subscriptions over current state | Lineage scope — stable, monotonic membership, same filter language as authz | **Parity; ours more coherent** (scope = permission grammar) |
| **Clocks** | HLCs required (LWW needs total order) | `occurredAt` is part of the fact (NTP-disciplined); convergence needs no ordering | Different by design |
| **Transports/mesh** | BLE/AWDL/Wi-Fi Aware/LAN/cloud; transport racing; flood-fill live multi-hop | `Socket` abstraction (WS/TCP/in-process; BLE possible via `fromTransformStream`); no discovery/multiplexing/live mesh | **Ditto decisively ahead** — but see non-goals (§3) |
| **Identity/auth** | X.509 from Big Peer, offline TTL window, permissions **embedded in cert** | Same issuance pattern; but authZ = grant **events** in the DAG; cert binds identity only | **Their shipped pattern validates ours; our split is cleaner** — changing their permissions = reissue + expiry wait; ours = sync one event. §4 sharpens this further |
| **Deletion/space** | `EVICT` (local) vs `REMOVE` (tombstone propagates; tombstone metadata kept forever) | **No eviction story today**; append-only | **Genuine gap for us** (§3 Tier 1) |
| **Erasure/GDPR** | Tombstones — cannot reach copies on offline peers' disks | Crypto-shredding: commitments in hash; key destruction erases everywhere; ids stable | **Ours structurally stronger** (designed, not built) |
| **Audit/verifiability** | Current state only; history not queryable; data not self-verifying; audit via CDC export | Every fact retained, content-addressed, verify-without-read, future origin signatures | **Ours categorically ahead — for mission-critical data collection, audit is the product** |
| **Read-model DX** | Queryable DB out of the box (DQL) | State must be derived (projectors) | **Ditto ahead on DX**; `InMemoryProjector`/`RelationalProjector` mitigate |
| **Operational maturity** | Hardened SDKs, aviation/QSR/defense deployments, sync observability, managed cloud | Design docs + partial implementation | **Ditto far ahead — this is the real gap** |

**The honest reading:** Ditto's mission-critical credibility comes overwhelmingly from the
transport layer and operational hardening, not the data model — and the data-model
concessions they made for merge (LWW loss, O(peers) vector growth, permanent tombstone
metadata) are exactly what content addressing spares us. They optimized *"current state,
everywhere, over any radio"*; we optimized *"every fact, verifiable, converging,
attributable."* For field research where the data **is** the deliverable, the second is the
right substrate.

## 3. Hardening roadmap — closing the real gap

**Tier 0 — already designed, just implement** (the
[implementation plan](./2026-08-04-replication-memory-demo-implementation.md) + the identity
seams): replication session, Hello gate, enrollment/authN (§4), `receivedFrom` provenance,
desktop-hub.

**Tier 1 — robustness parity (the substance of "mission-critical"):**

1. **Property-based convergence suite** — highest-leverage single item: random DAGs ×
   random partition/reconnect schedules × random topologies → assert all replicas converge
   to identical head-sets. Content addressing makes the property crisply checkable
   (compare head hashes). This is our analogue of Ditto's years of mesh soak.
2. **Chaos at the socket** — kill sessions mid-closure-walk, half-open sockets, duplicate
   session attempts, clock-skewed peers; assert convergence-after-recovery (the design
   claims idempotence — prove it mechanically).
3. **Sync-health observability** — per-peer frontier lag as a first-class metric (the
   Level-1 `sync_peer_frontier` table provides it nearly free), surfaced like Ditto's
   sync-status APIs.
4. **Rolling-upgrade policy** — `protocolVersion` exists; commit to N/N−1 compatibility so
   a mixed-version fleet never partitions.
5. **Scope eviction** (Ditto's `EVICT`) — local "drop closure" once hub-acknowledged;
   content addressing makes re-fetch trivially safe; closes unbounded growth on small
   peers with none of tombstone semantics.
6. **Blob sidecar** (Ditto's attachments) — questionnaire photos/audio as
   content-addressed blobs referenced by hash from payloads, lazily fetched, independently
   evictable. Genuine missing feature.

**Tier 2 — transport breadth, on demonstrated need only:** mDNS discovery (desktop-hub LAN
— the first real case), BLE via `fromTransformStream` if a field scenario demands
infrastructure-free device↔device, transport racing last.

**Deliberate non-goals:** flood-fill live multi-hop mesh (store-and-forward via transitive
convergence covers field rhythm — any shared peer relays by *holding* data; the
untrusted-carrier scenario covers relay-without-read); LWW merge; per-peer version vectors.
Chasing the mesh would optimize for the aircraft-cabin problem we don't have while diluting
the audit-grade substrate we uniquely have.

---

## 4. The revisit: cert issuance & TTL — the DAG replaces cert *distribution*

The identity doc (§3.3, §5) sketched the Ditto pattern directly: org-signed device certs
with TTL, issued centrally, verified offline. Working the comparison exposes that we copied
one piece too many. **Ditto needs certificates because it has no trustworthy replicated
substrate to carry identity facts. We do — it's the product.**

### 4.1 What a cert is actually for — and which parts the DAG already does

An offline-verifiable cert bundles three things: (a) a **binding** (this public key ↔ this
subject), (b) an **issuer attestation** (the org vouches), (c) a **validity bound** (TTL,
because revocation can't reach offline verifiers). Examine each against what we have:

- **(a) The binding is a domain fact — at the STORE grain, not the device grain**
  *(corrected 2026-08-06: an earlier draft of this section said "device").* The party that
  authenticates at `Hello` is a **store** (a replica with a frontier and a scope), and
  observer deliberately runs **one isolated store per (device, user) pair** — a phone
  shared by two FRs hosts two stores, which must be two principals. So the keypair belongs
  to the *store*, minted at store creation, and the binding event is store-grained:
  `StoreEnrolled { storePublicKey } ← backlinks: { user, actorAccountCreation }` (name is
  the domain's choice — per the seams principle, the framework knows only `storeId`; *user*
  and *device* are domain vocabulary). Devices stay where RouteLab already keeps them:
  `UserLoggedInOnDevice` payload metadata (`deviceId`, platform, model) for diagnostics,
  aggregated **in projectors, not in the DAG** — unchanged.
- **(b) The attestation is the write path** — enrollment events are appended via commands
  executed at the hub (centralized write authority); a field hub or peer that holds the
  event received it through sync rooted at the hub. Within the org trust model that *is*
  the attestation. (When peers become independent writers — trustless p2p — this is
  exactly the deferred issuer-signature layer; nothing new.)
- **(c) The validity bound is the only piece left** — and it changes shape, see below.

**Store partitioning is an APP choice, not a framework rule.** The store is the
framework's unit of four things — sync frontier, replication scope, authN principal, local
eviction — and each app partitions stores so those boundaries land where its domain needs
them. Observer chooses per-(device, user); a hotel-reception app would correctly choose
**one shared store per front-desk workstation** (the desk is the trust boundary; staff
rotate through it), enrolling the store as a venue/terminal principal while each event's
`actorAccountCreation` backlink records *which* receptionist acted — authorship in the DAG
is per-event, not per-store, so store↔user cardinality (1:1, 1:N, N:1) is entirely the
domain's declaration. The human-level login on a shared store is the app's concern
(auth session / PIN switch feeding the command layer's actor), not the sync protocol's.

**Why observer's per-(device, user) choice is load-bearing *for observer's requirements***
(originally chosen to simplify per-user sync status — now doing four security jobs):

1. **Confidentiality boundary on shared devices** — a shared store would hold the *union*
   of its users' granted scopes, letting FR-A read FR-B's replicated project data; isolated
   stores make the store boundary coincide with the grant boundary. The Hello gate assumes
   this silently; now it's stated.
2. **Per-user sync status is a per-store frontier** — the original motivation, now the
   exact shape the heads/frontier machinery wants.
3. **Revocation granularity** — offboarding FR-A revokes *her* stores; a co-user's store on
   the same phone is untouched. Device-grained enrollment could not express this.
4. **Sharper provenance for free** — `receivedFrom = storeId` distinguishes "same phone,
   different user's replica."

**Stated trust assumption:** the current system assumes a logged-in FR has trusted access
to the device — co-users of an org phone are mutually trusted. Caveat to record: both
stores live in one app process and Android's Keystore is app-scoped (not app-*user*-scoped),
so store keys are not OS-isolated from a hostile co-user. If that assumption ever drops,
the hardening is app-level: wrap each store key under a per-user secret (unlocked at login
via the auth session or a local PIN). Optional tier, not required by today's threat model.
Cost acknowledged: shared reference closures replicate once per user-store on the same
phone (storage ×N users, N sessions per device) — Tier-1 scope eviction is the mitigation,
not store merging.

### 4.2 The revised design: enrollment-as-events + challenge-response

- **Enrollment (once per store, online — same constraint as Ditto's cert issuance):** the
  store generates a keypair at creation (first login of user U on device D; the private key
  never leaves the device), the user authenticates through the auth system (better-auth
  session — the bridge from human identity to store identity, crossed once), hub executes
  `EnrollStore` → `StoreEnrolled { storePublicKey }` with backlinks to the user's account
  creation. The event replicates like any Identity-scoped event.
- **AuthN at `Hello` (any peer, offline):** challenge-response — verifier sends a nonce,
  the peer signs with its store key, verifier checks the signature **against the
  `StoreEnrolled` event in its own replica**. No certificate parsing, no separate PKI
  distribution channel: *the sync protocol is the credential-distribution channel.*
- **Revocation is an event too:** `StoreRevoked { … } ← backlinks: { enrollment }`. It
  propagates opportunistically; any verifier that has synced it rejects the store
  immediately — even against an otherwise-valid key. (Policy-as-events applied to authN;
  the same move as the sync-authz grants.) Offboarding a user = revoking *their* stores;
  co-users' stores on the same physical device are untouched.
- **AuthZ needs no TTL at all** — already established: grants are events; revocation is
  one event away, effective at next `Hello`.

### 4.3 Where the TTL went: from the credential to the verifier

A cert TTL bounds one risk: *a revoked/compromised store authenticating to a verifier
that hasn't heard about the revocation.* With enrollment-as-events, that bound migrates
from the **credential** to the **verifier's replica freshness**:

> **Identity-staleness policy `T_identity`:** a verifier accepts offline authN only while
> its Identity-scope frontier is fresher than `T_identity` (tracked locally — last
> successful sync covering the Identity scope). A field hub offline longer than
> `T_identity` refuses *new* store authentications (or degrades to a restricted scope)
> until it re-syncs.

This is strictly better than cert TTL on three counts:

1. **No re-issuance churn.** Cert TTL forces every store to renew on a clock forever,
   online or not. Verifier staleness costs nothing while syncing is happening — and
   syncing is the system's normal condition. A verifier that synced an hour ago has
   one-hour staleness, automatically.
2. **Revocation propagates *faster* than expiry.** With certs, revoking before expiry
   requires a CRL/OCSP side-channel (which offline verifiers can't reach — the exact
   reason modern PKI gave up on revocation in favor of short-lived certs). With events,
   the revocation rides the same sync sessions as everything else; TTL-equivalent safety
   is the *floor*, not the mechanism.
3. **One mechanism fewer.** No X.509 stack, no cert store, no renewal scheduler on
   devices. The DAG, the replication protocol, and one staleness check on the verifier.

The full TTL inventory collapses to **one knob per plane**, each with a distinct
justification:

| Plane | Bound | Justification |
|---|---|---|
| AuthN | `T_identity` verifier-staleness | Caps the revoked-store × stale-verifier window |
| PII keys | key-cache TTL < erasure SLA | Caps erasure latency (GDPR month) — identity doc §2.4 |
| AuthZ | none | Grants/revocations are events; next `Hello` re-evaluates |

### 4.4 Honest limits, and where real certs return

- **Bootstrap:** a fresh verifier with an empty Identity replica can authenticate nobody —
  first contact must be online (identical to Ditto: their cert is "generated when a
  network connection is available"). A field hub must sync the Identity scope before
  deploying offline. Acceptable and unavoidable in every variant of this pattern.
- **Trust root = write authority.** The scheme's authenticity rests on enrollment events
  entering only via the hub's command path. When independent writers arrive, enrollment
  events need issuer signatures — the already-deferred layer, and at that point a signed
  `StoreEnrolled` event *is* a certificate in DAG clothing (issuer sig + binding), minus
  only the TTL it no longer needs.
- **Federation is where certificates genuinely return:** a peer from *another org* shares
  no DAG with you, so no enrollment event can vouch for it — that's the DID/VC seam
  (identity doc §3.3), unchanged and still deferred.
- **Key rotation/compromise:** new `StoreEnrolled` (new key) + `StoreRevoked` (old) —
  both ordinary facts; history stays intact and auditable, which a cert re-issue never is.

### 4.5 Why not OAuth M2M / client credentials (Logto-style) for store↔store

Evaluated 2026-08-06 (prompted by Logto's M2M offering; applies to any client-credentials
product). The flow — `(client_id, client_secret)` → token endpoint → bearer JWT with
scopes → resource-server validation — fails the store-to-store layer on four structural
counts, each one a thing this design specifically solved:

| Test | Client-credentials M2M | Store↔store requirement |
|---|---|---|
| Credential type | **Bearer** token (replayable by any verifier) | Proof-of-possession (challenge-response; nothing reusable revealed) |
| Role symmetry | Fixed client → resource-server | **Mutual** — both peers authenticate to each other |
| Issuance | Online token endpoint at TTL cadence (renewal churn, offline hubs can't refresh) | Offline verification against the local replica; `T_identity` staleness only |
| Principal scale | Dozens of *services*, provisioned long-lived secrets | Thousands of *stores*; per-store keypairs, no secret ever transmitted |

Fifth, quieter mismatch: token-embedded roles/scopes duplicate authorization in a second
system — the cert-embedded-permissions weakness (§2 table) that grant-events specifically
beat (change = sync one event vs. reissue + wait).

**Where client-credentials IS the right shape:** the cloud control plane — service-to-
service calls among always-online, few-in-number backend components (projectors → APIs,
export tools → management endpoints). Genuinely client→resource-server, non-interactive.
Even there, prefer the incumbent better-auth ecosystem over adopting a second IAM for one
flow. Rule of thumb: **if the caller/callee roles are fixed, the parties are few and
online, and every verifier is trusted not to replay — client credentials fits. Store↔store
fails all four clauses.**

### 4.6 RouteLab before `StoreEnrolled` exists — the `P = BearerSubject` deployment

Assessed 2026-08-06: the store-grain design degrades gracefully to today's RouteLab, which
has no store identity at all — because the principal type parameter makes user-grain a
*coherent deployment*, not a broken one. Today's authenticator (better-auth JWT/session)
proves a **user** (`authSystemId`); by the coherence rule the gate is user-keyed, and the
whole chain exists in the domain now, zero new events:

```
JWT proves authSystemId
  → UserAccountCreated where payload.authSystemId = subject   (the existing FK join key)
  → FieldResearcherDesignatedOnProject grants for that user
  → project-scoped LineageEventFilters
```

The domain grant query — `designatedProjects(reader, userAccountCreation)` — is **shared
across rungs**: rung 1 feeds it the JWT's resolved user; rung 3 feeds it
`enrollment.user` after one extra hop. One query, two thin principal adapters. The
desktop-hub even works at rung 2 (JWT verified offline against cached JWKS + `exp`;
grants replicate as events).

**Honest ledger of what user-grain lacks:** (1) bearer replay — every verifier shown the
JWT could replay it; confined while verifiers are the cloud hub and org laptops;
**hard-blocks device↔device sync**; (2) no per-store revocation (user-grain only — cannot
offboard one device of a user); (3) provenance is claimed, not proven — but works now,
and the identity should be keypair-shaped **from day one**: at store creation, generate an
Ed25519 keypair from random entropy (`@noble/curves`, sister of the existing `@noble/hashes`
dep; private key never leaves the device; deliberately derived from NEITHER user nor device
— pure entropy, per store) and set `storeId = multibase(publicKey)` — a **self-certifying
identifier** (the id *is* the verification key, hypercore-style). `Hello` carries it;
`receivedFrom` records it; still a breadcrumb, not a security boundary — the authenticated
user and the claimed storeId ride the same `Hello` at different trust levels, by design.
This makes the rung ladder attest an *unchanging* identity instead of replacing one: a free
intermediate rung — challenge-response against the *claimed* key, no enrollment anywhere —
already yields self-certified **continuity** ("same store as last session", unforgeable by
third parties, TOFU-style), and rung 3's `EnrollStore` then attests the already-existing
key: no identity migration, no provenance discontinuity, no fleet re-keying. A plain random
UUID now would force an identity cutover at rung 3; the keypair costs microseconds and
avoids the cliff. (`storeId` never enters any event hash — replica-level, not fact-level.);
(4)
deny-by-default holds (valid JWT + no `UserAccountCreated` yet, or no designations → no
grants → denied; no special cases).

**`StoreEnrolled` is therefore a pay-when-needed upgrade with named triggers** — first of:
device↔device sync, per-store revocation, verified provenance for forensics, origin
signatures. The upgrade is additive (`EnrollStore` authorized by the same better-auth
session; `AuthStack<BearerSubject>` → `AuthStack<VerifiedStore>`; grant query untouched).
Until a trigger fires, rung 1 is the right-sized deployment, not technical debt.

### 4.7 Correction: the enrollment event dissolves into the domain

*(2026-08-06, superseding `StoreEnrolled`/`StoreRevoked`/`EnrollStore` in §4.1–§4.2 above —
kept in place as the record of how the design got here.)*

`StoreEnrolled` was the framework minting a noun again — the same mistake as "device," one
level up. No domain narrator says "a store was enrolled," and the decisive tell is that
**enrollment *workflows* are domain-specific**: RouteLab pre-provisions (admin designates,
binding rides the provisioning flow); a front-desk domain flows the other way (the terminal
*requests* access with an org code, someone *approves* — `TerminalAccessRequested` →
`TerminalAccessGranted`, a two-step shape no framework event could anticipate).

The framework event dissolves into three things:

1. **The store exposes its identity to the app:** `store.identity: { publicKey, sign }`.
   The app's provisioning flow hands `publicKey` to whatever domain command fits.
2. **The binding is a domain event under a domain name** — the framework contributes only
   `StorePublicKeySchema` (branded, multibase — the shared id vocabulary) so the field is
   typed. RouteLab: `FieldWorkspaceProvisioned { storePublicKey } ← { user, actor… }` (or
   folded into existing provisioning events). Hotel:
   `TerminalAccessRequested { storePublicKey, orgCode }` →
   `TerminalAccessGranted ← { request, approver }`.
3. **The only consumer was always the gate query — which is already domain-supplied.** The
   authenticator therefore proves less than §4.2 said: not a `VerifiedStore`
   (store-with-principal) but a **`VerifiedKey`** — "this peer possesses this key," the
   maximum the framework can know. The domain's gate resolves
   *my-binding-event-for-this-key → my principal → my grants → filters* in one traversal,
   all domain nouns.

Revocation dissolves identically (no `StoreRevoked` — `FieldWorkspaceDecommissioned`,
`TerminalAccessRevoked`, whatever the domain's lifecycle says; the gate query accounts for
it, which it had to anyway). `T_identity` survives as a verifier policy over **the gate
query's own read-scope** — the gate knows which event tags it reads and can declare the
filter set whose freshness matters. Optional registry touch (mechanics, not semantics): an
annotation marking a payload field as a store-key binding, so stores auto-index it for the
hot authN lookup and tooling can surface a domain's binding events.

**`StorePublicKeySchema` mechanics — verified against effect 3.21 (2026-08-06):**

- **Symbol as the property key: supported by Schema, fatal here.** `Struct.Fields` is keyed
  by `PropertyKey` incl. symbols (`Schema.d.ts:1232`) — but `canonicalStringify` iterates
  `Object.keys` (`EventHash.ts:113`) and `JSON.stringify` (the ndjson wire) both silently
  drop symbol keys: the field would exist in memory yet never hash and never replicate.
  Property key = plain string, domain-chosen name.
- **Symbol as the annotation id: the Effect-native marker.** `Annotations` accepts custom
  symbol keys (`SchemaAST.d.ts:224-227`), read back via `SchemaAST.getAnnotation` (`:239`).
  `StorePublicKeySchema` = `S.String` + multibase pattern + `S.brand("StorePublicKey")` +
  `{ [StoreProvidedAnnotationId]: true }`. The registry walks payload ASTs for the
  annotation → auto-index for the hot pubkey→event lookup, docs, shape validation — zero
  new registry concepts; the value hashes and replicates as an ordinary branded string.
- **"Runtime-provided" means *originated*, not *injected*.** `withConstructorDefault` is a
  sync thunk (`Schema.d.ts:1000`) — no Effect context — and append-time injection would be
  semantically wrong anyway: the binding event is appended at the *hub* but binds the
  *phone* store's key; injection would bind the wrong store. The value travels: app reads
  `store.identity.publicKey` (the brand's blessed source) → command input → hub appends.
  The brand is compile-time discipline, not security — none is needed: binding a key you
  don't control grants access to whoever holds its private key; the real gates are
  command-level authZ (who may provision) and challenge-response at `Hello`. Where a store
  appends its *own* request event locally (self-request flows, future local writes), the
  mechanism is a `.withStoreIdentity` command-builder combinator — the existing
  `.withUserData` context-injection precedent, which runs in Effect and has no sync-thunk
  limitation.

Third instance of the same move (authorship → `actorAccountCreation`; erasure subject →
`piiSubject`; store binding → domain event with a framework-typed field), which is the
evidence it's the right one: **the framework's identity vocabulary reduces to keys and
event-ids; every noun belongs to the domain.**

### 4.8 Revision: the binding is a BACKLINK to a system event, not a payload field

*(2026-08-06, supersedes §4.7's payload-field mechanism and its annotation/index
apparatus; §4.7's dissolution of enrollment-as-a-framework-event stands untouched.)*

The store identity announcement becomes a **system event** — framework-defined, expressed
in the same medium as domain facts (KurrentDB's system-streams instinct, transplanted to a
DAG) — and domains weave it in by **backlink**, not payload:

```
$StoreAnnounced           (system; group "System"; "$" prefix reserved)
  payload:    { publicKey }          — StorePublicKeySchema, now framework-internal
  backlinks:  {}                     — root; OBSERVATION-class by construction
  occurredAt: EPOCH (pinned)        — "store K exists" is timeless

FieldWorkspaceProvisioned            (domain, unchanged name/workflow)
  backlinks: { store: "$StoreAnnounced", accountCreation: "UserAccountCreated" }
```

**The deterministic-id property does the heavy lifting.** With payload `{publicKey}`, no
backlinks, and pinned `occurredAt`, the announcement id is a **pure function of the public
key**: `announcementId = hashEvent(...)`. Consequences:

1. **No lookup machinery.** The gate computes the id from its `VerifiedKey` and queries
   `tracesTo: { $StoreAnnounced: [announcementId] }` — the existing lineage engine and
   `flat_ids` GIN. §4.7's `StoreProvidedAnnotationId` auto-index apparatus is superseded
   by a hash computation.
2. **Bootstrap ordering dissolves by convergence.** The phone appends its genesis
   announcement locally; the hub — which cannot backlink an event it doesn't hold —
   simply **co-witnesses**: it appends the identical announcement (same pubkey → same
   hash → same event) in the same `DraftEventChain` as the binding. When phone and hub
   sync, the two genesis events converge (`AlreadyExists`). "Collision = convergence"
   doing load-bearing work: independent honest witnesses of the same fact arrive at the
   same identity, so no announce-then-provision handshake exists.
3. **Identity distribution is closure-carried.** The binding backlinks to the
   announcement, so any verifier pulling the binding's closure *provably* holds the key it
   binds — the DAG enforces what the payload field only achieved by colocation. And a
   binding cannot reference a never-announced store (backlinks must resolve), where any
   regex-passing string satisfied the field.

Symmetry restored: every identity anchor is now uniformly a **backlink** — actor
(`actorAccountCreation`), erasure subject (`piiSubject`), store (`store` →
`$StoreAnnounced`). The payload-field design had quietly broken the rule the PII design
established ("the subject is a backlink, not a payload value").

Registry mechanics (contained): system tags pre-seeded at construction/seal under a
`System` group; `$` prefix reserved (domain tags rejected); the tag union implicitly
includes system tags so backlink typing, `eventId()`, docs export work unchanged; the
framework pins system events' `occurredAt` and forbids actor backlinks on them
(timeless, authorless — authorship belongs to the *binding*, via the domain's actor
backlink). The noun test passes where `StoreEnrolled` failed: the announcement states the
only fact the framework possesses ("a store with key K exists") — the canonical bridge
from the framework's vocabulary (keys) to the DAG's (event-ids). Domains never narrate
it; their binding events point at it silently, exactly as `actorAccountCreation` points.

**Two bootstrap topologies, one enabling property (worked 2026-08-06 via the front-desk
example).** The deterministic announcement id enables both of the enrollment workflows the
domains actually have, used two different ways:

- **Value-carried + co-witness** (RouteLab, admin pre-provisions): the key travels as a
  value in an authenticated command; the hub *co-witnesses* the announcement (identical
  deterministic event) in the same chain as the binding — backlink resolves without the
  hub ever seeing the phone's copy.
- **Event-carried + lobby scope** (front-desk, device self-requests): the terminal authors
  `$StoreAnnounced` and `TerminalAccessRequested ← {store}` **locally** (backlink resolves
  against its own genesis) and pushes them through sync. The gate, meeting an
  unbound-but-proven key, does NOT deny — it grants the **lobby scope**:
  `tracesTo { $StoreAnnounced: [f(publicKey)] }`, computable from the bare key. Under it a
  peer may push exactly its own enrollment conversation and pull exactly the decisions
  about it (`Granted`/`Rejected` trace to its announcement via the request — a live lobby
  session delivers the verdict in real time; the decision's out-of-scope ancestors —
  approver, property — arrive via the offered-set ancestor rule). Approval widens the
  gate's grant on next evaluation; revocation collapses it back to lobby (a revoked store
  can still sync its own decommissioning notice, nothing else).

Spam is inert by construction in both: announcements and requests grant nothing — only
command-authorized bindings / approver-authored decisions do — and the lobby scope bounds
an unenrolled peer to its own tiny closure.

**The lobby generalizes into a framework-owned SELF-LINEAGE FLOOR.** The lobby grant is
made entirely of framework vocabulary (`tracesTo { $StoreAnnounced: [f(publicKey)] }` —
system tag + hash + lineage engine; no domain noun), so the framework offers it as a
built-in gate layer: *any proven key may always replicate the sub-DAG rooted at its own
announcement.* Safe to bake in because **the registry's backlink declarations statically
bound the lobby's content**: an event can only trace to `$StoreAnnounced` if its type
declares a backlink targeting it — a malicious peer cannot construct a `BookingCreated`
that enters the lobby. Division of control: framework owns the boundary; the domain owns
the content by choosing what backlinks to `$StoreAnnounced` (wire request events → opt into
sync-native enrollment; wire nothing → the floor is inert). Composition:
`gate = selfLineageFloor ∪ domainGrant`, disableable. The floor is not enrollment-specific:
it is the store's standing entitlement to its own identity lineage (decommissioning
notices, key-rotation links, lifecycle facts).

**There is no IAM system in this example — the event store absorbed it.** Identity
registry = `$StoreAnnounced` events; credential issuance = approver-authored grant events;
policy engine = gate lineage queries; verification = challenge-response + hash, offline
anywhere; revocation = events; audit log = the store itself. This resolves the arc's
original question ("does the sync protocol have to interface with an IAM system?"): **the
store is the IAM for stores**, landing exactly on the shipped-industry pattern — issuance
centralizes (write authority), verification is portable (any replica) — with the
"portable credential" being simply the data. Two honest residues: the **human front door**
stays external (Layla's login to her own app — a DAG cannot check a password; only human
*authentication* is external, human *authorization* can be event-borne role facts), and the
**trust root is still write authority** until the deferred signature layer.

### 4.9 Deltas to prior docs

- Identity doc §3.3 seam 1 & §5 desktop-hub: "org-signed device certs with TTL" →
  **enrollment-as-events + challenge-response + `T_identity` verifier-staleness policy**;
  certs deferred to the federation seam only.
- Replication design §8 (auth at `Hello`): unchanged in shape — the gate now verifies the
  nonce signature against the local `StoreEnrolled` event before running `authGrant`.
- RouteLab domain: a NEW store-grained enrollment event (`StoreEnrolled { storePublicKey }`
  ← `{ user }`) is added when the authN seam is implemented — `UserLoggedInOnDevice` stays
  exactly as-is (session/diagnostics fact; `deviceId` remains payload metadata aggregated
  in projectors, deliberately not a DAG entity). Same events-package touch window as the
  §1 `UserAccountCreated` PII removal.

---

## 5. Two further results (2026-08-06)

### 5.1 Granular sessions dissolve the store-per-user forcing function

Why observer has a store per (device, user) — the actual causal chain, reconstructed:

1. Early design: ONE monolithic sync worker (a single fiber) per store, synchronizing
   everything in it.
2. One worker → one unified stats `Ref` ("N events remaining, M bytes").
3. The UI must show each user *their own* progress, not a blend.
4. Therefore: one store per user, so that the one-worker-one-stat design yields
   per-user stats.

Only link 1 was a free choice; links 2–4 were forced by it. The replication redesign
breaks link 1: a `ReplicationSession` is instantiated **with a scope** (a closure
filter), runs once or live, and its progress *is* per-scope by construction — "how far
behind is the current survey's closure" is that session's frontier lag, already the
observability primitive of Tier 1 (§3). Consequences:

- **Per-user stats without per-user stores** — per-user-scoped sessions over one shared
  store.
- **Priority sync becomes expressible**: a live session for the in-progress survey's
  closure (dashboard sees fresh data first) + a backfill session for older closures,
  sequenced/throttled by app policy. The monolithic worker structurally could not say
  this.
- **De-duplication**: per-user stores on one device currently download shared project
  reference data redundantly; a shared store downloads it once. (Asymmetric traffic —
  server→mobile is the big volume; mobile→server is per-user-authored and never
  duplicated.)

What *survives* as arguments for per-user stores: blast-radius isolation (one user's
corrupted store doesn't take down others) and trivially cheap eviction (logout =
delete store) — real, but weighed against a low-probability multi-user-per-device
scenario. Store partitioning remains an app choice (§4.6 note); what changed is that
the framework no longer has a thumb on the scale. Sequencing of sessions is app
policy; the framework provides scoped sessions with per-session stats.

### 5.2 Elevated events: an ingress-policy seam dual to the SyncGate

**The threat.** The gate authorizes egress by querying events
(`FieldResearcherDesignatedOnProject` exists → sync allowed). If any peer can author
that event, authorization is self-serve: root the phone, bypass the command layer,
insert a forged designation directly into the local SQLite store, sync it up, and the
gate's own query grants you the project.

**Why "where was it created" is unanswerable.** Content addressing makes identity pure
content, deliberately location-free — that is the feature, not a gap. There is no
minting; the closest honest term is *first-append site*, and no store can observe
another store's append history. `occurredAt` is attacker-chosen content, so timestamps
prove nothing. Until the signature layer, legitimacy cannot be **intrinsic** to the
event; it must be a **policy about acceptance at a boundary you control**. On a rooted
phone the attacker controls the write path and the local store; the only boundary the
defender controls is their own store's ingress. Enforcement lands there.

**The seam.** Dual to the existing egress seam:

- `SyncGate<P>` — egress: what may leave my store toward principal P (exists).
- `IngressPolicy<P>` — ingress: what I accept into my store from principal P (new).
  Declaratively: a set of **elevated tags** + a trusted-principal predicate.

```ts
interface IngressPolicy<P> {
  // called per received Data event before staging
  readonly accept: (principal: P, tag: EventTag) => boolean
}
// declarative form the framework can offer:
// elevated: { tags: ["FieldResearcherDesignatedOnProject", ...permissionTags],
//             acceptFrom: (p) => p.isHub }
```

**No new protocol machinery — and quarantine falls out of closure-completeness.** The
forged designation has a fresh hash (its content differs from any legitimate
designation). The hub receives its `Data`, sees an elevated tag from a non-trusted
principal → reject, don't stage. Every attacker event built on it references that id
as an ancestor: they stage but can never settle — the forgery *and everything
downstream of it* is held automatically, zero special-casing. Receiver-side the rule
is even simpler: issue `Want` for elevated ids **only over sessions with the trusted
peer**; staged events waiting on an elevated ancestor wait for the hub session to
supply it — exactly the existing missing-parent machinery.

**The composed security argument.** Gate queries only ever consult the *local* store;
ingress policy controls what enters the local store; therefore forged authority never
reaches the judge. The gate that matters runs on the hub, over the hub's events, and
the forgery cannot get into the hub's store.

**Symmetry, honestly.** The six wire messages stay symmetric; the *policy* is
asymmetric — same as the gate. The framework's job is a symmetric mechanism with
asymmetry pushed into policy seams. No deployed system on this spectrum is pure p2p;
elevated tags are the honest declaration of where a deployment sits (a trusted
perimeter / trusted peer exists, and some facts are only accepted from it).

**The ladder to signatures.** Ingress policy is **trust-by-route**; the deferred
signature layer is **trust-by-proof** ("designation events carry a signature
verifiable against the hub's key" — legitimacy becomes intrinsic and
path-independent, and hub-only ingress relaxes to verify-anywhere). Consistent with
the earlier rejection of accumulated hop-paths: unsigned paths are assertions, so
trust-by-route only works when the route is *one direct edge to the trusted peer* —
which is precisely what the rule requires.

**Write-path constraint stays, as hygiene not defense.** Server-only commands
(RouteLab's current practice: designations/assignments minted via server commands
only; profile edits local) discipline honest deployments but are unenforceable
against a tampered store — remote peers cannot observe where an event was appended.
First line, not a defense. Defense-in-depth ordering: command placement (hygiene) →
ingress policy (enforceable today) → signatures (intrinsic, deferred).

### 5.3 Elevated events bind their origin IN-HASH — a `mintedBy` backlink

**The idea.** For elevated tags only, include the minting store's identity in the hash
preimage. Every other event keeps pure content addressing.

**Why the cost is zero exactly here.** Content-address convergence is valuable because
independent honest replicas creating the same fact merge into one event. An elevated
fact is *defined* as a fact only one party may legitimately create — there is no
legitimate independent co-creation to converge. Origin-stamping breaks convergence
precisely for the class where convergence was never legitimate. The partition
(elevated = origin-bound, everything else = location-free) is drawn exactly where the
trade-off flips sign.

**Mechanism: no new hashing machinery.** The sanctioned way to put store identity in a
hash already exists — a backlink, and backlinks are already in the preimage. An
elevated tag is a tag whose registry declaration requires:

```
FieldResearcherDesignatedOnProject
  backlinks: {
    project:              "ProjectCreated",
    fr:                   "UserAccountCreated",
    actorAccountCreation: "UserAccountCreated",   // who DECIDED (human) — already in-hash
    mintedBy:             "$StoreAnnounced",      // where MINTED (machine) — new
  }
```

This completes a **tag-class ladder** — each class pins more context into identity as
the fact becomes more authority-laden, every rung expressed as a registry backlink
declaration:

| Tag class                  | In-hash identity recipe                       | Convergence scope                       |
| -------------------------- | --------------------------------------------- | --------------------------------------- |
| System (`$StoreAnnounced`) | tag + payload (occurredAt pinned, no backlinks) | maximal — deterministic id, co-witnessing |
| Observation                | + occurredAt + domain backlinks               | any store observing the same fact       |
| Actor                      | + `actorAccountCreation`                      | same human actor                        |
| Elevated                   | + `mintedBy: $StoreAnnounced`                 | same minting store — none across stores |

**Runtime auto-fill is CORRECT here — unlike the binding event.** Append-time
injection was rejected for the provisioning binding because the hub appends it but the
*phone's* key must be bound. `mintedBy` means "the store appending this," so the
framework stamping it from `store.identity` at append is exactly right. Consequence: a
misconfigured honest deployment authoring a designation locally stamps its own store,
and ingress rejects on *content* ("claimed minter ≠ authorized minter for this tag") —
deterministic, at any depth, even after relays. Two complementary checks: route check
(§5.2) stops adversaries at the trusted boundary; claim check is a checksum against
misconfiguration anywhere.

**What it buys before signatures — be clear-eyed.** A hash is a binding, not a proof.
The store identity is a *public* key; a hand-crafted SQLite row can stamp
`mintedBy: hub` and hash correctly. In-hash makes the claim tamper-evident and
unstrippable, not true. Pre-signatures, trust-by-route ingress remains the
enforcement.

**What it buys after signatures — the verification anchor.** Detached signature over
the hash, verified against the key *derivable from the in-hash backlink* (deterministic
id → public key: the event names its own verification key; the verifier needs nothing
external). The signature proves POSSESSION (minter holds that key). Whether the key is
AUTHORIZED to mint this tag stays policy — config today, event-borne grants (self-
lineage-floor vocabulary) later. Layering: claim in-hash (unstrippable) → proof as
sidecar (detached sig) → authority as policy (events).

**Caveats.**

- _Classes stay disjoint._ System events and elevated events are opposite corners:
  `$StoreAnnounced` is authorless/timeless SO THAT co-witnessing converges; elevated
  events are origin-bound SO THAT nothing converges. An "elevated system event" is a
  contradiction in terms.
- _Hub re-keying._ Historical designations pin the old announcement forever (fine —
  history). But "authorized minter" policy must be temporal: old events validate
  against keys that WERE authoritative — itself event material (the key-rotation
  links already contemplated in §4.8's self-lineage floor).
- _Scope discipline._ Never stamp observations — store identity on ordinary events
  would break core convergence and leak infrastructure into domain identity. An
  elevated ACTOR event carries both backlinks: `actorAccountCreation` (who decided)
  and `mintedBy` (where minted) — complementary, not redundant.

**Propagation decouples from trust.** The in-hash claim splits "may these bytes
travel" from "is this authority believed." The claim gives a ONE-SIDED check available
offline at every hop: `mintedBy ≠ authorized minter` → definitively untrusted,
rejectable anywhere (the hash guarantees the claim is unaltered, so a failing claim is
conclusive). A PASSING claim is necessary but not sufficient until signatures — the
preimage names a public key anyone can copy. Consequence for topology: strict
trust-by-route (§5.2, one direct edge) would force every phone to fetch designations
from the cloud hub directly, breaking the field-laptop relay. Pre-signatures the fix
is to include the field hub in the trusted-peer set (a transitive trusted perimeter);
post-signatures relays become trustless — elevated events store-and-forward through
any peer, and each receiver verifies the detached signature against the key named in
the hash. Propagate freely, trust on proof.

**The synthesis framing.** Elevated tags become **single-writer sub-logs inside a
multi-writer DAG** — Hypercore's property (every entry origin-bound to one keypair)
applied selectively to the events where origin is part of the meaning, while
everything else keeps the multi-writer convergent semantics Hypercore cannot express.
Each architecture governs the data class it is right for. Retroactively, "minting"
becomes an honest word: for elevated events, first-append site is now part of
identity — they genuinely are minted.

### 5.4 Revision: universal detached signing SUPERSEDES the in-hash `mintedBy` anchor

Asked: can the model homogenize — every store signs every event? Answer: yes, and the
homogenization dissolves §5.3's in-hash mechanism. (Same move as the arc's prior
dissolutions: a special case at the mechanism layer collapses into uniform mechanism +
asymmetric policy.)

**The attestation (sidecar shape).** A detached record, never hashed, stored and
transmitted as a SET:

```
Attestation { event: <id>, signer: <storeId = multibase(publicKey)>,
              sig: sign(sk, DST ‖ digest(id)) }        DST = "graph-eventstore/attest/v1"
-- storage: attestations(event_id, signer, sig) PK (event_id, signer)
-- wire:    Data { event: WireEvent, attestations: [...] }
```

Signed message = the id (hash collapses content transitively; verifiers need no
body). Signer named IN the sidecar; the claim self-authenticates — verification runs
against the claimed key, so attributing to the hub requires the hub's private key.

**Two homogenizations — one dies, one wins.** (a) Universal IN-HASH origin: two
stores recording the same fact get different ids → convergence destroyed,
co-witnessing bootstrap dies. FATAL. (b) Universal DETACHED signing: ids unchanged;
each origin's attestation joins the set — co-witnessing becomes CRYPTOGRAPHIC.

**Why the in-hash anchor was never needed.** Under policy "elevated tags REQUIRE a
valid attestation from an authorized-minter key": forged sig fails the curve check;
own-key sig fails authorization; missing sig = required-but-missing → quarantine;
replayed sig fails (signed over a different id); content-identical forgery CONVERGES
with the legit event (harmless — grants nothing new; if the authority later mints
identical content, its attestation legitimizes the converged id). Same security as
in-hash `mintedBy` + sig, without touching identity. By the arc's noun principle the
in-hash claim should go: the minting STORE is infrastructure (the domain-meaningful
issuer is already the in-hash `actorAccountCreation`); authenticity was always the
sidecar cell of the four-concerns table — now filled uniformly. Elevated tags regain
convergence; the §5.3 tag-class ladder loses its fourth id-recipe rung (elevated
becomes a POLICY class, not an id-recipe class); the "single-writer sub-log" framing
becomes "attestation-gated events".

**The homogenized model.** Mechanism, uniform: every store signs each event it
ORIGINATES at append (~20µs Ed25519); origin attestation travels with the event
forever; received events not re-signed (optional witness-signing where co-witnessing
is wanted). Policy, partitioned: ordinary tags → attestation stored, verified lazily
or never — upgrades `receivedFrom`'s claimed origin to PROVEN origin on every event
(closes §4.6's "storeId provenance claimed-not-proven" gap); elevated tags →
attestation required + verified BEFORE settling. **Authority is a dependency**: an
unattested elevated event is INCOMPLETE, exactly like an event missing a parent — it
stages, and the attestation's arrival flips staged→settled, out of order, relayed
through untrusted peers, zero special-case code. Trust-by-route ingress (§5.2)
becomes the pre-signature interim only.

**Costs.** ~100 B/event wire+disk; signing negligible; verify-on-ingest ~50–200µs/event
mobile (≈10s single-core per 100k events if verifying ALL) — handled by the policy
split: eager verify only where required, lazy/batch (Ed25519 batch-verify ~2×)
elsewhere.

**Where elevated-ness is expressed: registry declares WHICH, policy decides WHO,
settlement enforces.** The distinction splits on the compile-time/runtime line:

- _Registry (`elevated: true` on the tag)_ — WHICH tags require attestation. This is a
  domain-semantic fact ("this fact's validity depends on its issuer" — the same kind
  of structural fact as backlinks) and MUST be fleet-uniform: were it deployment
  config, a store configured without it would settle a forged designation locally,
  and since gate queries consult the local settled DAG it would over-grant when
  SERVING peers — ids converging while settlement semantics diverge.
- _Policy layer (`AttestationPolicy.authorizedFor(tag, signer)`)_ — WHO may attest.
  Deployment/trust material: configured minter keys today, temporal key sets after
  rotation ("keys that WERE authoritative"), event-borne grants (self-lineage-floor
  vocabulary) later. Runtime, temporal, uncompilable into the domain definition.
- _Enforcement = SETTLEMENT, in each store, not the sync session_: settle ⇔ closure
  complete ∧ (registry-marked → valid attestation from a policy-authorized key).
  Deliberately transport-independent — holds regardless of which session (or tampered
  local write) delivered the bytes. The sync layer keeps two roles only: the
  pre-signature interim (trust-by-route ingress, §5.2) and an optimization (skip
  Want-ing the deep closure of an elevated event whose attestation already failed).

Third instance of the registry seam pattern: `backlinks` declare a structural
dependency the DAG satisfies; `PII(schema)` marks fields the KeyAuthority layer keys;
`elevated: true` marks tags the AttestationPolicy layer judges. Registry marks the
seam, a layer fills it.

### 5.5 Dissolution: no elevated tags — WITNESSES + DISCERNING QUERIES

(Dissolution #5, same move as StoreEnrolled / payload-field binding / symbol
machinery / in-hash mintedBy: special mechanism collapses into uniform mechanism +
policy at the right locus.)

**The registry marker protected the wrong side.** `elevated: true` marked the
PRODUCER so settlement could demand attestations — but the only parties that need the
demand are CONSUMERS making trust decisions (the gate deciding scopes; authority
resolution). The gate already declares its read-scope (`T_identity` is defined over
it). Authority-dependence is a property of the QUESTION, not the event type: "is this
FR designated?" asked by a dashboard is display; asked by the gate it is a trust
decision. Same tag, different demand. So: **there are no elevated tags; there are
discerning queries.**

**Naming: attestation → WITNESS** (the design already owns the word — the hub
"co-witnesses" announcements in §4.8; now literal):

```
Witness { event: <id>, by: StoreId, sig }   — "a store witnesses what it originates"
witnesses accumulate (plural is native); co-witnessing = multiple Witness rows

const grants = store.query({
  tag: "FieldResearcherDesignatedOnProject",
  tracesTo: { project },
  witnessedBy: hubKeys,   // WHICH and WHO together, at the point of trust
})
```

`witnessedBy` filters to events bearing a VERIFIED witness from the given keys.
Temporal authority composes instead of needing a seam: the key set itself comes from a
query over key-rotation events. The §5.4 three-way split (registry WHICH / policy
WHO / settlement WHERE) collapses into one predicate in the consumer's query;
mechanism (uniform sign-at-origin) unchanged.

**Settlement gating DROPPED — and it was a latent bug.** Two classes of settled-ness
meant a LEGITIMATE subtree whose closure passes through a designation with a
delayed/lost witness would stage too (honest data hostage to one sidecar's delivery;
grief-able). Now: everything settles on closure-completeness exactly as today; a
forged designation settles as INERT SPAM — in the DAG, invisible to every query that
demands witnesses. Attack matrix still closes: hub's gate asks witnessedBy(hubKeys),
forgery carries only the attacker's witness, no grant issues. Each judge defends
itself BY CONSTRUCTION (demand travels inside the judge's query) — which also
dissolves the fleet-uniformity requirement: uniformity was only needed because the
demand was separated from the judge.

**Honest residue: trust burden moves to the reader.** A gate author who forgets
`witnessedBy` on an authority query has a vulnerability; projections DISPLAYING
permissions show forged ones unless they filter too. Accepted: security decisions
concentrate in the small reviewable code that makes them (the gate was always the
critical locus) instead of producer markers implying protection everywhere and
enforcing it nowhere in particular. §5.2 trust-by-route ingress remains available as
belt-and-suspenders (keep forgeries out of the STORE, not just out of the verdicts).

**Wire consequence.** Witnesses can arrive AFTER their event (authority attests
later; identical-content convergence). Sessions must sync witness sets for
already-held events — append-only set keyed (event, by), trivially convergent — via
witness-only updates in `Data` or a lightweight seventh message.

**SyncGate survives unchanged; witnesses are a PLANE, not a seam.** Witness
cardinality: the ORIGINATING store signs at append (most events carry one witness
forever); multiple witnesses = independent origination of identical content
(convergence merges the sets — co-witnessing) or optional witness-on-receipt. A
witness attests "this store originated this event" — possession-based vouching for
the append, NOT truth of the payload; whether a store's vouching matters is the
reader's question. The stack now separates four orthogonal planes + one hardening:

```
PeerAuthenticator<P>   WHO is at the door           identity
SyncGate<P>            WHAT may they receive        disclosure      (unchanged seam)
PayloadCipher          WHO can understand it        intelligibility
witnessedBy(…)         WHAT testimony counts        credibility     (predicate, not seam)
IngressPolicy<P>       WHAT enters my store at all  hygiene         (optional, §5.2)
```

Extends "gate vs keys = disclosure vs intelligibility" (§4 of the identity doc) with
the third leg: CREDIBILITY. Non-substitutable in both directions: a rival org's store
receives nothing however well-witnessed the data (disclosure); a designation doesn't
count because it replicated in (credibility). The gate becomes the paradigmatic
discerning reader — `witnessedBy` lives inside the gate's own lineage query,
invisible in the seam signature.

**Supersession note.** §5.3 remains correct in its analysis of what hashes can and
cannot prove (one-sided check; possession-vs-authority split; propagation decouples
from trust — all carried forward) but its MECHANISM (`mintedBy` in-hash backlink,
runtime auto-fill, ladder rung 4) is superseded by attestation-required policy over
uniform signing. Temporal-authority caveat (hub re-keying → "keys that WERE
authoritative" = event material) carries forward unchanged, now scoped to the
authorized-minter key set.

---

## 6. Prior-art ledger: imported, parallel, novel, rejected (2026-08-06)

Asked directly: are we synthesizing something novel or reinventing existing
protocols? Honest answer: mostly disciplined reassembly of named parts; novelty
concentrated at ONE composition point plus two small mechanisms; and a third
category — conscious non-reinvention — doing equal work.

### Imported (arrives de-risked by others' production years)

| Our component                                    | Source                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Content-addressed DAG, collision = convergence   | Merkle-CRDTs (Sanjuan/Psaras), Git object model, OrbitDB — our substrate IS a Merkle-CRDT; the convergence theorem is theirs |
| Heads/Want/Data negotiation, offered-set rule    | Git smart protocol (have/want; reachability-in-want), Bitswap want-lists, Matrix backfill  |
| Store identity = keypair, self-certifying id     | Hypercore / SSB / libp2p peer IDs                                                          |
| Crypto-shredding commitments                     | Verraes forgettable payloads, AxonIQ GDPR module (adapted: commitment in hash preimage)    |
| Central issuance + portable TTL'd verification   | Ditto / Signal / atproto — "hybrid by declaration" IS the industry convergence             |

### Parallel inventions (we arrived independently; shipped relatives exist)

| Our component                                         | Nearest relative                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Witnesses: detached sigs accumulating per entry; reader demands "signed by keys I trust" | Certificate Transparency / Sigsum witness cosigning — same trust geometry at log-head granularity; "witness" is their vocabulary too |
| Authz-as-events; gate judges against DAG state        | Matrix (`m.room.member`, power levels, `auth_events`) — closest shipped relative of "the store is the IAM" |
| Entity-less ES, per-command consistency               | Pellegrini's Dynamic Consistency Boundaries (separate track, predates this work)       |

### Defensible novelty (= where the un-de-risked bugs live)

1. **The composition point — one graph, four roles.** Git's DAG carries files;
   Matrix's carries chat with a FROZEN authorization schema; Ditto syncs schema-less
   documents; CT's witnessed log sits beside the application. Here the same graph is
   simultaneously domain model (typed backlinks = semantic relations), replication
   structure (closure = sync unit), authorization database (gate queries), and
   credibility substrate (witnesses) — because the edges the domain declares are the
   edges everything else traverses. **The unit of sync is the unit of meaning** — a
   sentence not found in prior art. Matrix is closest via auth_events, but its
   authority schema is protocol-frozen; ours is whatever lineage query the deployment
   writes over whatever DAG the domain declared.
2. **Deterministic epoch-pinned `$StoreAnnounced`** — identity event as a pure
   function of the key; bootstrap dissolves into co-witnessed convergence instead of
   an ordering protocol. No known direct precedent (small enough that unpublished
   parallels likely exist).
3. **Lineage-closure filters as the grant currency** — filtered replication is
   everywhere (CouchDB filters, Ditto queries, Willow range capabilities), but
   scoping by causal-semantic ANCESTRY rather than field predicates or path ranges
   appears to be a genuine variation.

### Consciously rejected (reinvention avoided by shape-tests, homes named)

@effect/rpc (request/response, not duplex sessions) · X.509 distribution (no trusted
replicated substrate needed — we have one) · OAuth M2M (bearer/fixed-roles/online —
cloud control plane only) · version vectors + LWW (the loss model we exist to avoid) ·
live multihop mesh (store-and-forward transitive convergence fits field rhythm) ·
accumulated hop-paths (unsigned assertions) · threshold KMS (legal problem, not
crypto problem, at our trust boundary).

### Risk framing

Novelty is SPEND, not a badge. Imported parts are de-risked; unknown bugs concentrate
at the composition seams — hence the property-based convergence suite as Tier 1 (§3).
Standing smell test: any deviation from a shipped system must have a one-sentence
nameable reason; so far every deviation has its sentence. The open question novelty
actually poses: does four-subsystems-collapsed-into-one-structure-plus-queries
survive production contact? Nobody has answered that for us — which is what novelty
means.

---

## 7. Adversarial pass on "one graph, four roles" — cons, and where they actually land (2026-08-07)

Devil's-advocate review of the §6 composition claim, corrected by pushback. The frame:
coupling is BOTH the mechanism of the innovation and the source of every con — one
representation is load-bearing for four masters. The objections are the bill. But three
of five overclaimed; the corrected forms are narrower, and one inverts in the design's
favor. Net verdict at the end.

### 7.1 Evolution / invisible-coupling — CORRECTED, con shrinks to its core

Original claim: a "pure domain refactor" is silently four migrations (domain, authz
reachability, closure bandwidth, id churn), and "nothing in the type system tells you
the refactor was load-bearing for security."

Pushback (correct): the type system DOES propagate a registry change to every
downstream consumer — re-parented backlinks break gate queries, projector handlers, and
call sites at COMPILE time. "Invisible at the site of the change" is wrong for the
structural class; the breakage is loud and total.

Corrected residual (the real, much smaller gap): the compiler checks the query still
TYPECHECKS against the new shape, not that the new shape PRESERVES THE OLD SECURITY
SEMANTICS. `tracesTo(project)` with a newly inserted intermediary on the project→survey
path keeps compiling and keeps meaning something — but its REACHABLE SET may now differ.
Types guarantee well-formedness, not authorization-invariance. Also softened by
event-sourcing discipline: events are immutable, so settled events are not re-parented —
new event TYPES/VERSIONS are the refactor unit, old closures freeze rather than churn;
the "churn every id" nightmare is mostly ruled out by the same immutability that makes
convergence work (bites pre-production hardest — where §1's UserAccountCreated PII change
already lives). So the con is precisely: **semantics-preserving-vs-not under a
still-well-typed change** — the exact target of the §7.6 differential test, and nothing
larger.

### 7.2 Fine-grained authz — INVERTED: the objection is in the design's favor

Original claim: reachability grants are transitive+monotonic; subtree exclusion,
deny-rules, time-boxing, cell-redaction are trivial in relational `WHERE` and
awkward-to-impossible as lineage filters — so this is a good COARSE capability system and
a poor fine-grained one.

Pushback (decisive reclassification): this authz is for SYNCHRONIZATION, and fine-grained
DISCLOSURE control is categorically impossible under replication FOR EVERYONE. Once bytes
land on the device, time-boxing and cell-redaction are unenforceable by anyone — a remote
relational API with the best `WHERE` clause ALSO cannot expire or claw back what it
already served (the client cached it). The relational "advantage" exists only in the
FETCH-PER-REQUEST model and evaporates on replication. The false comparison was
API-authz (fresh policy check every fetch) vs replication-authz (one-time disclosure).

Corrected axis — not coarse-vs-fine but DISCLOSURE vs INTELLIGIBILITY (the gate-vs-keys
distinction the design already drew):

- Disclosure (did bytes reach the device) is inherently coarse for EVERY replicating
  system; reachability/scope is the right and only honest primitive; exclusion sub-rules
  are a reasonable enhancement (grammar CAN grow deny/subtract — this is a real roadmap
  item, not an impossibility).
- Fine-grained control is recoverable ONLY via intelligibility — the `PayloadCipher`
  layer. Time-boxing becomes KEY-time-boxing (revoke the key → replicated ciphertext goes
  dark), which actually works offline, unlike an app-layer `if (now < shiftEnd)` any
  rooted device bypasses.

So the design MODELS the real seam (coarse disclosure by lineage + fine control by keys)
instead of pretending the `WHERE` clause survives sync. Point in favor, not against.

### 7.3 Witness sidecar partly indicts the composition — STANDS (honest tell)

Content-addressed integrity does NOT give authenticity — the graph proves WHAT an event
is, never WHO legitimately made it. So credibility (role 4) is bolted BESIDE the graph as
a detached witness, not carried BY it. Honest correction to §6's slogan: one graph plays
THREE roles; the fourth needed a parallel structure because a Merkle DAG structurally
cannot attest origin. This is a real limit of the composition, stated plainly (§7.5
records why merging it back in is worse, not better).

### 7.4 Read-side impedance — STANDS, but it is the CQRS price, not new

All four roles read via lineage traversal; real domain queries are overwhelmingly
relational/aggregate ("all surveys in this region this month by status") — an index scan
the DAG cannot serve, which is why projectors exist. So "domain model" and "authz
database" are honest only for reachability-shaped questions; everything else is served by
DERIVED structures, with projector lag / checkpoint bookkeeping / an eventual-consistency
window between "event settled" and "gate sees its consequence" (some of this session's own
bugs — the analytics dirty-trigger needing reference events — are this tax). BUT: this is
the price of CQRS, paid deliberately for write-heavy offline collection; inherited, not
introduced by the composition. Blast-radius corollary (§ was objection 5): shared graph =
no bulkhead; a backlink-shape modeling error is simultaneously a security and a
replication bug — "elegance" and "single point of failure" are one sentence in two tones.

### 7.5 The two-part id (content ⊕ store) — rejected for the §5.4 reason; reconverges on witnesses

Asked: can `id = H(content) ‖ storeId` (or `H(storeId ‖ content)`) bind origin into
identity? Cryptographically trivial; ARCHITECTURALLY FATAL for the same reason
in-hash `mintedBy` died in §5.4: it destroys convergence — the same fact on phone A and
phone B gets two ids, no dedup, "identical events are the same event" gone, co-witnessing
bootstrap collapsed. Buys origin-binding by spending the property that makes the DAG a
CRDT. Followed honestly: a "verifiable commitment" `H(storeId ‖ contentId)` that keeps the
content id canonical is just a witness phrased as a hash — and a bare hash of a PUBLIC
storeId proves nothing (anyone computes it); a signature with the private key proves
possession and is strictly better. So the two-part-id intuition RECONVERGES on the witness
(independent path arriving at the same design = evidence it was right). Origin belongs in a
DETACHED binding, never in identity. The one unique thing a two-part id offers —
origin visible for routing/indexing ("all ids minted by K") — has a convergence-preserving
home: a local `storeId → [contentId]` index maintained from the witness set, prefix-scan
ergonomics at zero cost to identity.

### 7.6 The one action that resolves §7.1: a lineage-authz differential check

The invisible-coupling residual (§7.1) is theoretical until measured. Proposed hardening
item: a **lineage-authz differential** — given a registry change, compute whether the
REACHABLE SET of any existing gate query changed, and flag it. Turns "did my domain
refactor silently widen a grant?" from an unassisted judgment into a mechanical check.
Fits beside the Tier-1 property-based convergence suite (§3): both are static/generative
guards over the composition seams where §6 says the un-de-risked bugs live.

### Net verdict

Concede to the adversary: **"one graph, four roles" is imprecise — it is one graph as the
coarse, auditable, reachability-shaped backbone for THREE roles, plus a witness sidecar
for the fourth, with all fine-grained and aggregate questions offloaded to derived
structures (keys for fine disclosure, projectors for aggregates).** Concede to the design:
that narrower claim is still novel and valuable, because coarse auditable reachability is
EXACTLY the shape of org-scale data-collection permissions and offline-convergent sync —
and unifying those onto the domain graph is real leverage no neighbor spends. Two of the
five objections (fine-grained authz, evolution) shrank or inverted under scrutiny; two
stand as honest inherited costs (read impedance, blast radius); one stands as a real
structural limit (witness sidecar). The innovation survives; the slogan does not.

---

## 8. Convergence, honestly restated (2026-08-07) — and the final origin-in-id verdict

Interrogated the foundational assumption: is co-witnessing (independent identical
authorship → same id) realistic beyond the cases already engineered? The answer
DOWNGRADES part of our own story and sharpens the origin-in-id rejection.

### 8.1 Three convergence modes, very different realism

The preimage includes `occurredAt` to the millisecond — for OBSERVATION events that is a
DE FACTO NONCE. Split accordingly:

- **Mode 1 — spontaneous co-witnessing of observation events: essentially NEVER fires,
  in any domain.** Two observers of the same fact differ in millis and actor backlinks,
  always. The poetic story ("independent minds agree and merge") describes a
  probability-zero event; do not sell the design on it.
- **Mode 2 — ENGINEERED convergence: real and valuable.** Fires when the preimage is
  disciplined into determinism (pinned/source-derived `occurredAt`, authorless payload,
  content = pure function of inputs). Git's two regimes are the lens: COMMITS
  (timestamped, authored) almost never converge; BLOBS/TREES (timeless, authorless)
  converge constantly and that dedup is load-bearing. Event-regime examples: Nix/Bazel
  derivation caching; period-close aggregates; redundant shared-source ingestion
  (EDI/sensor/email — reliability pattern with dedup structurally free); IN THIS REPO:
  `legacy-import-tool` (two runs converge, not duplicate) and the trip→route migration
  (independent replica backfills produce IDENTICAL v2 events instead of a fork).
  `$StoreAnnounced` co-witnessing is the most engineered corner of this mode.
- **Mode 3 — duplication idempotence: fires CONSTANTLY, the actual workhorse.** One
  origin, many roads: retries, at-least-once delivery, multi-path replication, replay,
  restore. Same bytes → same id → merge is a no-op.

**Corrected doctrine:** convergence is not a claim about independent minds; it is a
claim that DETERMINISM DEDUPS (Mode 2) and DUPLICATION IS HARMLESS (Mode 3).

**Design principle made explicit (the knob existed unnamed):** a tag CHOOSES its
convergence regime through preimage discipline — pin/derive `occurredAt` + drop actor
backlinks to enter the value regime; keep millisecond timestamps + authorship to stay in
the event regime.

### 8.2 Origin-in-id, final form: `id = H(content ‖ σ)` — rejected, sharper reason

The improved framing (signature in the preimage, not a copyable store id) fixes the
old `mintedBy` flaw: Ed25519 is deterministic (RFC 8032), so the id is a pure function
of (store, content). Walk the modes through it: Mode 3 SURVIVES (same store, same
content, same σ — retries/multi-path/replay still dedup; better than §5.4 credited);
Mode 1 dies but never fired; **Mode 2 dies — the kill shot**: import runs fork, replica
backfills fork, redundant ingestion duplicates, co-witnessing (and the bootstrap
dissolution) collapses.

> **Origin-in-id spares only the convergence that never happens and kills the
> convergence that does.**

Gain side is thin: unstrippability of origin proof — universally carried, almost never
read (nothing consumes origin on ordinary events; authorship = actor backlink,
authority = required witnesses). Additional costs: crypto-agility loss (hash/sig
migration re-mints every id; witnesses re-sign without touching identity), key-rotation
coupling (same content, new key, new id), plane fusion (§7.5 — fact-equality becomes
(fact, author)-equality at the id layer).

**The complete answer — three tools, already separated, each right for one sentence:**

| If origin is… | It belongs in… | Because |
| --- | --- | --- |
| part of the fact's MEANING | a domain backlink to `$StoreAnnounced` (per-tag, opt-in — the door stays open) | meaning goes in the preimage |
| something to PROVE | a witness | proof is strippable-by-design, rotatable, read only where policy demands |
| something to ROUTE/INDEX by | a local index built from witnesses | ergonomics never justify poisoning identity |

Fusing them into the id is strictly worse than every row.

### 8.3 Where the `$StoreAnnounced` backlink is MEANINGFUL — worked examples (2026-08-07)

Elaborates row 1 of §8.2's three-tool table. The test: **"if the same bytes had been
authored from a different store, would it be a DIFFERENT FACT?"** Yes → the store is
part of the meaning, backlink it in the preimage. No → proof (witness) or routing
(index), never identity.

Six domains, each passing the test for a different reason:

1. **Weather station — origin is the physics.** `TemperatureRecorded { station:
   $StoreAnnounced }`: a reading is DEFINED by its siting (WMO station ids exist for
   this); two stations reading 25.1° at the same second are TWO facts. Cross-store
   convergence would be a modeling error — the backlink enforces the doctrine, not
   fights it. "All observations from station X" = one descendant scope.
2. **Lab analyzer — origin is the recall unit** (ISO 17025 / FDA UDI). Miscalibration
   remediation = "every result tracing to instrument-7's announcement between
   calibrations C4 and C5" — a lineage query producing correction events.
3. **Cash register — origin is the accountability boundary.** Z-reports are per-till;
   the till's fiscal day IS the descendant subtree of its announcement; fiscal-printer
   laws make the device the accounting subject.
4. **Voting machine — origin is the audit unit.** Risk-limiting audits are per-machine;
   identical counts from two machines are INDEPENDENT EVIDENCE and must NOT converge —
   collapsing them destroys the audit's sample structure. Preventing convergence is the
   entire point.
5. **Seismometer — origin is the signal.** Triangulation lives in the DIFFERENCES
   between stations' recordings; deduplicating cross-sensor records deletes the
   earthquake's location.
6. **Notary branch — origin is jurisdiction.** `DeedAttested { office: $StoreAnnounced,
   notary: UserAccountCreated }` — who vs where-as-legal-fact; the same deed at an
   unlicensed office is a legally void DIFFERENT fact.

**Counterexample (discipline):** RouteLab's own `StopObserved` — a loaner phone yields
the SAME observation; the store is incidental, authorship is the actor backlink;
preimage store identity here would be exactly the leakage the noun principle forbids.
Hence RouteLab's registry has no store backlinks while the door stays open.

**Near-miss boundary:** fleet telematics — a truck has a RICHER domain identity
(`VehicleRegistered`), so model a domain-entity backlink + one binding event
(`TelematicsUnitInstalled`, the front-desk pattern). The direct `$StoreAnnounced`
backlink is for when the data plane IS the instrument — no richer domain noun than
"this sealed unit."

**The unifying pattern:** the store backlink is meaningful exactly where CROSS-ORIGIN
CONVERGENCE WOULD BE SEMANTICALLY WRONG (measurement, accountability, evidence,
jurisdiction). It is not a workaround for lost convergence — it is the declaration that
convergence was never true for this tag.

### 8.4 The binding event was already in the registry (2026-08-07, user observation)

`FieldWorkspaceProvisioned` (§4.8's RouteLab binding example) was an INVENTED noun. The
domain already owns the binding event — `UserLoggedInOnDevice` — missing only one
backlink:

```
UserLoggedInOnDevice
  payload:   { platform, osVersion, deviceModel, deviceId }   -- device stays DIAGNOSTICS
  backlinks: { accountCreation: "UserAccountCreated",
               store: "$StoreAnnounced" }                      -- the binding (NEW)
```

Sixth instance of the dissolution rule: no new noun; existing domain vocabulary absorbs
the store identity. Four pins:

1. **More ordinary than §8.3's instruments** — the store here is the SUBJECT of the fact
   ("Layla began a session on THIS workspace"), not the site of authorship; an entity
   backlink that happens to target a `$StoreAnnounced`. Event-regime, no convergence
   subtleties. Preserves the original intent: DEVICE stays payload diagnostics
   ("in projectors, not in the DAG"); STORE — the real data-plane identity per the
   device→store grain correction — enters the DAG.
2. **Runtime auto-fill is CORRECT here** — authored by the phone INSIDE the store it
   references (appending store = referenced store, the `mintedBy`-style self-reference),
   in contrast to the hub-authored binding where injection bound the wrong key.
3. **Buys the missing `userFor(peer)`** — rung-3 gate (`P = VerifiedKey`) maps key→user
   by lineage query: logins whose `store` traces to `$StoreAnnounced(K)`, take
   `accountCreation`. Per-(device,user) partitioning makes every login on K name the
   same user. Repeated logins give temporal richness free (latest-login = active
   binding; logout = unbinding).
4. **Credibility caveat** — the login is SELF-ASSERTED by the phone; a malicious store
   could claim "Alice logged in on me." Existing machinery handles it: the gate's
   decision query demands the login be WITNESSED BY THE HUB, which witnesses only after
   verifying the rung-1 JWT for that session. The backlink makes the binding
   EXPRESSIBLE; the witness makes it CREDIBLE; planes stay separate.

Actionable registry change (pre-production cheapest), joining the `UserAccountCreated`
PII strip: add one backlink to one existing event. Supersedes `FieldWorkspaceProvisioned`
as the RouteLab example wherever §4.8 is read.

### 8.5 Explicit identity sync and quorum trust — expressible, not negated (2026-08-07)

Pushback accepted: closure-carriage (§8.4 discussion) is the identity-distribution
DEFAULT, not a prohibition. Both explicit identity replication and quorum trust are
expressible in existing vocabulary — evidence the substrate is right.

**Explicit identity sync = a named scope.** The "identity plane" in grammar terms:
`Seed($StoreAnnounced) ∪ ⇈_binding-labels(Seed($StoreAnnounced))`, κ-completed,
witnesses riding along. A DIRECTORY deployment = standing live pull of that scope on
every peer (`conn.pull({ scope: identityPlane, mode: "live" })`). Generalizes the
lobby: lobby = MINIMAL identity scope (own lineage only); directory = MAXIMAL;
deployments pick per topology (p2p-heavy field teams want the directory; hub-and-spoke
stays lazy). Zero new mechanism.

**Quorum trust = one predicate generalization (the design delta):** `witnessedBy(keys)`
→ `witnessedBy(policy)` with threshold expressions — `atLeast(2, {hubA, hubB,
regionalCoord})`. Witness sets already accumulate keyed (event, signer); k-of-n is a
counting query over existing rows. This is Sigsum/CT witness COSIGNING policy — the
part of the already-catalogued parallel invention (§6) not yet imported. Buys: trust
root widens from A KEY to A POLICY OVER KEYS (hub-key compromise no longer collapses
trust; multi-org federation under mutual semi-distrust); endgame = the witness set
governs its own succession (`WitnessSetRotated` witnessed by a quorum of the OLD set,
verification walks the chain — consortium-grade key governance as ordinary events, no
chain, no consensus protocol).

**Boundaries:** (1) quorum does not create authority from nothing — the INITIAL witness
set is still configuration; the trust root moved from one key to set-plus-threshold,
it did not dissolve. (2) Quorum trades against OFFLINE ENROLLMENT LATENCY — k-of-n on a
binding means a new store waits for k reachable witnesses; the field topology (one
reachable hub) wants k=1. RouteLab default stays 1; the mechanism should exist.

**Doctrine:** closure-carriage is the identity-distribution FLOOR, the directory scope
its explicit CEILING, and trust policies are threshold expressions over witness sets —
three deployment choices over ONE mechanism, not three mechanisms.

### 8.6 Quorum trust belongs to the DOMAIN — the read surface is the bridge (2026-08-07)

User refinement completing §5.5's dissolution: "there are no elevated events, there are
discerning queries" — and the gate was merely the FIRST discerning reader we met. The
PRIMARY discerning reader is the domain: mission-critical software wants the data now
with corroboration state VISIBLE (graduated trust), not a binary admit/reject at the
sync boundary. Every sentence containing "enough" belongs to the domain.

**Three strata; the public eventstore interface is the bridge:**

```
INFRA (framework, invisible):   keypairs · sign-at-origin · witness storage/propagation
                                · signatures verified ONCE at ingest, cached as flag
QUERY SURFACE (the bridge):     witnessesOf(eventId) → Set<{by, verifiedAt}>
                                · witnessedBy(policy) predicate for ANY consumer
                                · witness-ARRIVAL notifications
DOMAIN (owns trust semantics):  thresholds PER QUESTION ("show at k=0, evacuate at k=1,
                                dispatch at k=2" — escalation = domain policy)
                                · graduated UI states (unverified → corroborated 2/3 →
                                confirmed) · the gate = ONE consumer among many
```

**Two API consequences:**

1. Witnesses are FIRST-CLASS QUERYABLE DATA, not gate internals — `witnessesOf()` +
   the predicate exposed publicly so projectors materialize corroboration columns and
   dashboards render "2/3 hubs confirm."
2. **Witness arrival must DIRTY projections** — a trust-level projection is stale when a
   witness (not an event) arrives for an already-projected row; projector subscriptions
   need witness-arrival as a trigger alongside event-arrival. Same bug class as
   "analytics dirty-triggers must include reference events or outputs stay empty."

**Third consequence (in the design's spirit):** human trust decisions become DOMAIN
EVENTS — `OperatorAcceptedUnverifiedReport { report, actorAccountCreation }` when
someone acts on single-witness data. The override is auditable in the same DAG as the
fact it overrode: postmortems get "who decided to act on how little," not just "what
was known."

Framework-side remainder is deliberately thin and mechanical: keys exist, origins sign,
witness sets replicate, signatures verify once, the query surface answers. §8.5's
witnessedBy(policy) in the gate stands — as one consumer's use of a shared predicate.

### 8.7 Worked example: quorum, override, postmortem — the flood night (2026-08-07)

Provincial flood authority. Witness set {opsHub, provincialHub, nationalAuthority}.
Domain escalation (thresholds per question): dashboard k=0 (UNVERIFIED) · advisory k=1 ·
evacuation ORDER + dispatch k=2 OR recorded override. Hub witness = "authenticated
enrolled store, valid binding, plausibility checks passed, custody accepted" —
authenticity + acceptance, NOT truth.

**02:10** Samir (spotter, offline) appends `LeveeSeepageObserved {photo, gps}`
(backlinks: levee, actor; witnesses: own store → UNVERIFIED). **02:14** cell pocket;
ops hub verifies binding, WITNESSES → dashboard "⚠ CORROBORATED 1/2." **02:18** both
second-witness paths dead: gauge G-14 silent since 01:40; provincial hub dark (fiber
cut) — §8.5's quorum-vs-reachability boundary at the worst moment. **02:22** Mona
(duty officer) appends `TrustOverrideRecorded {justification, policyRequired:
atLeast(2), witnessesHeld: 1}` (backlinks: report, actor) + `EvacuationOrdered
{basis: override}`; hub witnesses both — unbackdatable (alteration changes id, orphans
signature). **03:05** fiber restored; provincial hub validates + adds its witness to
the 02:10 report → dashboard flips "✓ CONFIRMED 2/2" WITH NO NEW EVENT — the
witness-arrival-dirties-projections requirement (§8.6) live. **04:40** levee breaches;
village empty 90 minutes.

**Postmortem (every answer a QUERY, not testimony):**

- *What was known at 02:22?* The override's closure freezes the epistemic state:
  report + one witness + binding lineage + queryable ABSENCE of G-14 readings and of a
  provincial witness. Who-knew-what-when is data.
- *Who decided, on how little?* One row: Mona, 1-of-2, justification verbatim. Cuts
  both ways: the accountability record had she been wrong, her PROTECTION being right —
  hindsight's "you evacuated 3,800 on one photograph?" is answered by an immutable
  witnessed event backlinking exactly the evidence she held.
- *Was the policy wrong?* The defect was structural: atLeast(2) with the second witness
  behind ONE fiber line = trust coupled to link availability. Fixes and their TYPES:
  add nationalAuthority as third witness (witness-set/config change, §8.5) + count
  instrument silence during flood stage as corroborating signal (domain-rule change).
  Neither touches the framework — §8.6's layering predicted the postmortem's outputs
  would be a policy edit and a query edit.
- *Could the record be gamed?* Id commits photo/gps/time; hub witness pins custody
  minutes after capture; override ordering fixed by backlink + signature; gauge silence
  is ABSENCE of content-addressed readings, not an assertable claim.

**Coda (the design's own caveat, dramatized):** had the photo been moonlight on wet
clay, the same records document a DEFENSIBLE WRONG CALL. The DAG doesn't make decisions
right; it makes them INSPECTABLE. Witnesses attested custody, never truth; the domain
owned "enough"; the record sides with whoever had to decide at 02:22.

### 8.8 Correction (2026-08-07, user): witness quorum is NOT corroboration — sources vs signatures

§8.7 violated the design's own maxim ("witnesses attest custody, never truth") by
letting action thresholds COUNT WITNESSES ("corroborated 1/2 → 2/2") and by having the
provincial hub "validate against its gauges, then witness" — domain validation wearing
a witness costume. The correct decomposition:

- **Fact-corroboration = agreement among independent SOURCES = separate EVENTS**
  (second spotter, gauge reading, gauge-silence signal), combined by domain queries.
  The independence that matters is SOURCE independence, not store independence.
  "Evacuate at 2" counts events, never signatures.
- **Witness quorum = BFT of the attestation layer, full stop.** If you trust hub 1,
  hub 2's signature adds nothing about the levee and everything about the probability
  that hub 1 is compromised. Witness quorum defends against LYING INFRASTRUCTURE;
  source corroboration defends against a MISREAD WORLD. No k of the former buys a gram
  of the latter. (Dynamo analogy: W=2 write-acks make a value durable, not true.)

**Taxonomy of what a witness count can legitimately mean:**

| Reading | Layer | Consumer |
| --- | --- | --- |
| BFT vs authority compromise (`atLeast(k)`) | security config, sized by THREAT MODEL | deployment operator; largely invisible to domain |
| Durability/propagation receipt ("accepted by N authorities") | replication ops | **EVICTION SAFETY: the hub's witness IS the Tier-1 "hub-acknowledged" precondition** — new honest job for the witness plane |
| Custody as a domain fact (evidence chains, notarial acts) | domain, legitimately | the narrow class where witness counts surface in domain vocabulary |
| ~~Fact corroboration~~ | NEVER | — |

**Corrections cascade:** §8.5 SURVIVES intact (its motivation was precisely
hub-compromise resilience — the legitimate use). §8.6's strata survive (domain owns
"enough") — but the domain counts SOURCES, not signatures; witness policy is
threat-model config. §8.7's dashboard was wrong — two orthogonal indicators, read
separately: `sources: 1 (spotter only; gauge DARK) · authenticity: ✓`. Mona's dilemma
restated: acting on a SINGLE SOURCE (authenticity was never in doubt after the first
witness); the 03:05 upgrade came from the provincial hub's gauge DATA (domain events);
its signature contributed only durability receipt + BFT margin. The override payload
should say `sourcesHeld: 1`, not `witnessesHeld: 1`.

### 8.9 When the threat model pays for quorum — and whether this is BFT (2026-08-07)

**The discriminating test:** quorum on attestation pays only when the verifier's trust
in any SINGLE authority is lower than the assurance needed — i.e., the authority is
NOT SINGULAR (consortium), NOT YOURS (cross-org verification), or NOT SAFE (key-theft
economics: value(forgery) ≫ cost(stealing one key)).

Domains: interbank trade finance (no bank accepts another's unilateral say-so —
Hyperledger Fabric endorsement policies `OutOf(2, orgs)` ARE `witnessedBy(atLeast(2))`,
shipped prior art); cross-border health credentials (EU DCC single national keys were
stolen and forgeries sold — quorum moves the bar from one key to two institutions);
legal evidence chain-of-custody (insider tampering is THE threat; also §8.8's narrow
class where custody IS the domain fact); election results attestation (the authority
being partisan is IN the threat model — quorum purchases legitimacy); binary
transparency (BOTH mechanisms, cleanly split: reproducible-build rebuilders re-derive =
SOURCE corroboration via Mode-2 convergence; Sigsum log cosigners = attestation quorum
— one domain, both §8.8 columns, never confused). Contrast: RouteLab stays k=1 — the
test fails all three conditions (singular authority, internal verifier, unlucrative
key); quorum would buy latency and nothing else.

**Is it BFT? NO — threshold attestation, and the difference is illuminating.**
Classical BFT solves CONSENSUS (single value + total order despite f traitors, 3f+1
nodes, view changes, safety AND liveness). **Content addressing dissolved the problem
BFT exists to solve** — no "which value wins," no ordering; events coexist and converge
by identity. What k-of-n witnessing actually is: threshold attestation — multisig-grade
FORGERY resistance at k = f+1 (not 3f+1; the only property purchased is "a forged
custody claim requires k compromises"). Liveness: quorum doesn't provide it, it COSTS
it (§8.5 boundary; the flood night's 02:18).

**The honest gap: WITHHOLDING is not covered.** A compromised hub that forges nothing
but selectively OMITS (different subsets to different peers) defeats witness counting —
absent events carry no witnesses to count. Split-view/equivocation; the known answer is
CT's other half: GOSSIP — peers comparing frontiers across independent paths. Our
protocol has the raw material (heads exchange, per-peer frontier bookkeeping) but no
cross-peer comparison discipline. Hardening-roadmap item: **quorum guards what was
said; gossip guards what was silenced.**

**Precise claim:** Byzantine forgery-resistance of the attestation layer at k=f+1; no
consensus obligations (content addressing eliminated them); liveness spent, not
provided; withholding deferred to frontier gossip.

### 8.10 Gossip = topology policy over existing streams (2026-08-07, user framing confirmed)

"Same mechanics, every peer seeks many peers" decomposes into a three-level ladder:

- **Level 0 — MULTI-HOMING: zero protocol change.** The same scoped pull against ≥2
  sources. Delivers HEALING (whatever one source silences arrives via another;
  transitive convergence makes merges safe) + SUSPICION (local diff of what each source
  announced; persistent one-sided absence = signal). The detector is nearly built: the
  Tier-1 `sync_peer_frontier` table IS per-peer frontier tracking — the withholding
  monitor is a query over it (alarm on persistent asymmetric staleness).
- **Level 1 — SIGNED HEADS: the one real protocol addition, only if PROOF is needed.**
  Level 0 can't accuse (Heads are session-ephemeral). Store-signed frontier
  announcements per scope (CT's signed tree heads); the witness plane closes the trap:
  H's WITNESS on event e (durability receipt) + H's SIGNED FRONTIER omitting e's
  lineage = self-contradiction — portable equivocation evidence. Withholding becomes an
  exhibit, not a suspicion.
- **Level 2 — dedicated epidemic protocol: probably never** (SWIM-style layers solve
  discovery/membership in open networks; a known fleet with standing streams doesn't
  have that problem — shape-test fails).

**Structural facts:**

1. **Selectivity is priced by the same grammar.** Multi-home only the
   `witnessedBy`-demanding subgraphs — grants/bindings/announcements, the tiny
   authority plane; bulk data stays single-homed. Chattiness = Σ(multi-homed scopes ×
   fanout × id-sized heads). Gossip the authority plane for pennies.
2. **Detection strength = graph connectivity, with symmetry:** f colluding SILENCERS
   need f+1 independent homes — the mirror of f+1 witnesses vs f colluding FORGERS.
   Hard boundary: a suspect that is a CUT VERTEX (pure star) is undetectable — no
   second path exists. Field-laptop/regional-hub topology is what makes withholding
   detectable at all, not a bandwidth convenience.
3. **Lag and malice are indistinguishable at an instant** — detection is STATISTICAL
   (persistent asymmetric divergence beyond expected propagation delay), which is why
   the detector lives in observability (frontier-lag thresholds), not the protocol
   (instant verdicts). Protocol carries facts; monitor accumulates pattern; deployment
   sets the alarm.

**Doctrine (completing §8.9):** quorum guards what was said; gossip guards what was
silenced — and gossip is a TOPOLOGY POLICY over existing streams (L0), optionally
hardened into provability by signed frontiers (L1), priced per-scope by the same
grammar that scopes everything else.

---

## 9. Security-plane comparison: Ditto vs hypercore vs us (2026-08-10)

Companion to the replication doc's hypercore-security appendix. The memorable
inversion: **hypercore verifies the DATA and barely knows who peers are; Ditto verifies
the PEERS and barely secures the data; we verify both, in separated planes.**

**Ditto's identity plane (strongest suit — the part we imported):** Big Peer issues
X.509 certs after app-level authN; offline validity window; mutual cert authentication
per mesh session over every transport; **permissions EMBEDDED IN THE CERT** (query
patterns per collection, verifiable offline). Their permission change = reissue + wait
out TTL; ours = sync one grant event. Their revocation IS the TTL; ours = T_identity +
events.

**Ditto's data plane — perimeter security, thin inside:** no content addressing, no
data signatures, no history. Field-LWW CRDTs ordered by device-supplied HLCs.
Structural consequences: (1) a malicious AUTHORIZED relay can tamper in transit
undetectably (multi-hop re-trusts per hop; hypercore relays cannot alter a byte);
(2) a compromised device can silently rewrite the past (win LWW by asserting a later
clock; no retained history → no residue to audit; forensics = cloud CDC export only);
(3) no equivocation concept (nothing signed, nothing to compare).

**Ditto's mesh plane — the perimeter IS the defense:** no DHT → no DHT attack surface;
local-radio + known-cloud discovery; anyone can ANNOUNCE but sync sessions are
cert-gated → Sybil/eclipse mostly dissolve. Residue: presence leakage (radio observers
see who is here, when) and radio-layer DoS (physics). Flood-fill multihop + transport
racing = availability engineering, not adversarial engineering.

| | Verifies data? | Verifies peers? | Authz | Audit |
| --- | --- | --- | --- | --- |
| Hypercore | absolutely (signed roots; relays can't tamper) | barely (key knowledge = access) | none — key is everything | fork proofs |
| Ditto | no (session trust; authorized relays can tamper) | strongly (certs, mutual, offline) | in the cert (reissue to change) | none in-mesh (cloud CDC) |
| Ours | per-event (hashes + witnesses) | strongly (challenge-response / JWT rungs) | grant events + discerning queries | the DAG is the audit |

**Positioning takeaway:** Ditto proves the mission-critical market accepts
central-issuance identity with offline verification (kept); its data plane shows what
we refused to trade: without content addressing, security STOPS AT THE PERIMETER — one
compromised credential inside a Ditto mesh rewrites reality without trace; in ours it
can at most author new, attributable, witnessed facts.

---

## 10. Build-vs-bolt retrospective (2026-08-10) — was the custom DAG worth it?

Asked objectively: could the semantic event-sourcing layer have been bolted onto an
existing p2p substrate (hypercore/autobase, Ditto, CRDT repos, server sync engines)?
Verdict: **qualified yes to custom — the qualification carries real weight.**

**The steelman, honestly:** substrates buy years of hardened transport + operational
soak (our §2 verdict named operational maturity as THE gap). And if
RouteLab-the-product (hub-and-spoke, single-org) were the entire goal forever, an
ElectricSQL-class server sync engine with events-as-rows would have shipped faster and
been RIGHT. The custom store is justified by the premises beyond it: audit-as-product,
field relay topologies, framework-beyond-one-org. If those premises die, this was a
cathedral for a chapel. That is the bet, named.

**Why bolt-on fails structurally (traced on hypercore):** replication unit is
POSITIONAL (index ranges per writer log), authorization unit is THE KEY (= read whole
core); our scope is a lineage subset crossing all writers → a permanent
meaning→positions TRANSLATION INDEX must be built, replicated, and TRUSTED — the
security boundary moves onto the translation, and every index-truth gap is a
§4.2-style leak. "We don't need an index" is the deep point: **the data IS the index**
(flat_ids = materialized meaning; scope = grant = closure = one containment probe).
Bolt-on's tax is not one-time — it grows with every scope shape, forever. Per-event
properties (witnesses, disclosure, erasure, provenance) die at log/doc granularity;
Mode-2 convergence is impossible where position is identity; and the five dissolutions
were only AVAILABLE because the substrate speaks domain — on an opaque substrate there
is nothing to collapse a mechanism INTO.

**External validation:** atproto is the experiment already run — SSB alumni with
hypercore available built a custom per-record Merkle structure because record-level
semantics don't fit log substrates; SSB partly died of feed granularity; OrbitDB is
the decade-long cautionary tale of semantics grafted onto IPFS.

**Cost accounting:** unique-to-custom = wire protocol + session machinery (weeks;
boring parts bought: Ed25519, stock storage engines). Unique-to-bolt-on = the
translation index (permanent, growing, security-critical). One-time cost vs
forever-tax. **The cost neither path escapes: the SOAK BILL** — Ditto's real advantage
was never design (its data plane is weaker, §9) but years of radio-level chaos
survived; our grammar de-risks none of that; only Tier 1 + field mileage pay it.

**The hedge is already built in:** transports are pluggable Sockets (hyperswarm
DHT/iroh can be the dumb pipe under our streams if hole punching is ever needed),
crypto is libsodium, storage is stock, the local plane is replaceable by replay. **We
declined to outsource exactly the one layer that cannot be bought — the semantic
core — and left buyable everything that can be.**

**The real risk, named:** not "should have used hypercore" — it is designing a further
year while the convergence suite stays unwritten. The only currency the project lacks
is soak.

**Addendum (2026-08-10): the Effect-TS factor.** A standing goal is everything in
Effect; hypercore/protomux are untyped CommonJS all the way down (event-emitters,
callbacks, b4a/compact-encoding/streamx — confirmed in `.repos/`). Three consequences:
(1) the wrapper is an FFI boundary where guarantees DIE — typed errors, Scope-managed
resources, structured interruption stop at the seam; below it live event-emitter error
swallowing and teardown leaks, plus permanent binding drift against a moving untyped
target (hypercore 9→10 was a breaking rewrite). (2) Our types are LOAD-BEARING
security mechanisms (registry-typed backlinks, EventIdBrand, DraftEventChain phantoms,
Scope<"Sound">, AuthStack<P> pairing) — in the bolt-on world those invariants
terminate exactly at the meaning→positions translation index, making the LEAST-typed
component the MOST security-critical: an inverted assurance gradient. (3) The Tier A/B
testing strategy (pure transitions, deterministic scheduling, the property-based
convergence suite) is tractable because the whole stack shares one runtime model;
chaos-testing through an untyped emitter substrate turns Tier 1 into archaeology.
Honest counterweight: untyped ≠ incorrect — hypercore's correctness is a decade of
soak, a currency types don't mint; ours must come from types + property tests UNTIL
soak accumulates. The hedge stays coherent: pure-JS is fine BEHIND the Socket
interface (thin, stable, byte-shaped) — JS at the pipe, Effect everywhere meaning
lives.

**Addendum 2 (2026-08-10): the goals-first retrospective — the frame §10 should have used.**
Substrate-first ("could hypercore host it?") was the wrong frame. The right one: three
goals — (1) event sourcing as the DOMAIN-DISCOVERY instrument, (2) Effect end-to-end,
(3) ISOMORPHIC LOGIC (same commands run against phone store or server store). **Any two
were buyable; the conjunction was not:** ES+Effect without isomorphism = Kurrent/Axon +
cache-and-spoke mobile (offline-resilient, not offline-first); Effect+isomorphism
without ES = ElectricSQL/PowerSync over entities; ES+isomorphism without Effect =
Ditto-with-events and tape. Goal 3 is load-bearing: same-logic-everywhere forces sync
to the event layer, forces the store replication-native — and explains
aggregate-lessness structurally: Kurrent/Axon are aggregate-centric BECAUSE
server-centric (one authoritative store makes aggregates workable); plural mobile
stores leave the aggregate boundary nowhere to live — DCB was REQUIRED, not preferred.

Honest credits recorded: **ElectricSQL was the closest counterfactual** (shapes ≈
scopes; events-as-rows in SQLite works) — breaks on SQL-string filters (no typed
grammar tiers), no Effect, and decisively NO closure-completeness (out-of-shape
ancestors → client-side staging rebuild = the translation tax, milder) + baked
single-authority; under a slightly different goal set it would have been RIGHT.
**Not all of RouteLab warrants ES** — the split-domain alternative (entities for CRUD
corners) relocates cost rather than removing it (two data models, two sync stories, a
seam through the domain); we chose CEREMONY over SEAM; the liveness-spectrum read side
absorbs most of the mismatch, leaving a write-side annoyance.

**Bus factor — the strongest downside, sharpened two ways:** (1) the risk is
CONCENTRATED IN THE UNBUILT PART — what exists degrades gracefully to "a typed event
store on Postgres/SQLite with server-authority sync," maintainable by any Effect team;
the bespoke bus-sensitive artifact is the replication protocol, NOT YET BUILT — so the
argument is really about how much roadmap to build, and it bites at the Tier-0
decision point (build-and-carry-successor-risk vs freeze-at-hub-authority; both still
open). (2) The counterfactual carries the same risk in another currency —
single-maintainer vs single-vendor (Electric pivots, hypercore 9→10, Ditto closed);
the doc estate (index, ledger, reasoning incl. rejected alternatives) converts bespoke
from tribal knowledge to inheritable system; the property suite, when built, is the
executable succession document.

**ES scorecard for RouteLab, concrete:** domain truth-finding (the multi-pass
vocabulary shake-off IS the mechanism working), schema evolution without migrations,
audit-as-product, the liveness spectrum on reads. Four returns, not "semantics" in the
abstract. **The passion note, honestly:** exploration was an asset while it changed
decisions; recent exchanges mostly CONFIRM decisions — the inflection point; from here
only soak decides cathedral vs folly.

**Addendum 3 (2026-08-10): the options NOT on the table — completeness sweep.**
Families the retrospective missed, judged against the three-goal conjunction:

1. **Replicache/Zero (mutator-rebase)** — THE mainstream answer to goal 3: mutators run
   optimistically on client + authoritatively on server (isomorphic command logic,
   shipped). Breaks: mutations are transient, server rebase DISCARDS history — state is
   truth, not events. Full goal 3, partial goal 2, zero goal 1. If ES had been
   negotiable, this was the architecture to beat.
2. **LiveStore** — the closest shipped relative: TS event-sourcing local-first
   (eventlog + materializers + reactive SQLite + pluggable sync). Breaks: linear
   per-store log with git-style client REBASE, coarse scoping, no content addressing,
   no DAG, not Effect. Placement: our design ≈ LiveStore + semantic DAG + convergence +
   Effect + topology-generality. Recent — a team starting today evaluates it first.
3. **CouchDB/PouchDB** — the boring 2010s approximation: events as immutable docs
   (revision-tree conflict machinery goes unused), PouchDB on the phone, FILTERED
   REPLICATION = scope-shaped sync from shelf tech. Breaks: JS filter functions (the
   anti-grammar), no closure semantics, no types, stagnant.
4. **ODK/KoboToolbox (the DOMAIN-NATIVE counterfactual)** — transport/development
   surveys run on ODK; submissions are append-only, reference data flows down
   read-only, no sync framework needed because the workflow is unidirectional. Would
   have shipped fastest for RouteLab's submission-shaped workflows. Breaks on exactly
   the workflows that justified goal 3: assignments, live coordination, quota
   tracking — bidirectional stateful loops where field devices react to server state
   that reacts to them. Naming WHICH workflows forced past ODK-shape strengthens the
   retrospective.
5. One-liners: Datomic/XTDB (closest PHILOSOPHICAL ancestor — immutable value +
   queryable history; absent from TS/mobile, hence never an option, but proof of
   production pedigree) · TerminusDB/Dolt (git-for-data; whole-branch sync, no scopes)
   · Jazz/Fireproof (modern TS local-first; each holds one pillar, neither the
   conjunction) · Effect Cluster entities/Durable Objects (server-centric actors;
   projector-substrate relevant, never offline-first) · per-writer outbox + server
   merge (the minimal in-house path: SyncRpc + outboxes + filtered down-sync; the
   implicit rejection made explicit — forfeits convergence and every topology beyond
   the star).

**The synthesis the sweep reveals — one axis splits everything: how concurrent offline
work is resolved.** Replicache, LiveStore, git, every mainstream engine =
REBASE-FAMILY: optimistic speculation, an authority, a reconciliation step that
rewrites or discards. Ours = CONVERGENCE-FAMILY (small cohort: Merkle-CRDTs, OrbitDB,
Fireproof): content addressing makes facts non-conflicting by construction — **there
is no reconciliation step to design, run, or trust; everyone else's architecture
contains a rebase engine and its authority; ours deleted the concept.** The market's
weight on the rebase side is simultaneously the warning (they ship, we haven't) and
the confirmation of §6's novelty claim (the convergence side is nearly empty of
production systems WITH domain semantics).

**Addendum 4 (2026-08-10): is "events-only, no entities" dogmatic? — the observation/construction split.**
Asked directly, answered honestly: for RouteLab's domain class the ideal was CORRECT;
as a universal claim ("entity-centric modeling is inferior") it fails on identifiable
classes. Counterexamples: (1) CONSTRUCTION domains — the current artifact IS the
deliverable (Figma/CAD/contract drafts; concurrent edits are contributions that must
MERGE into one value, not competing claims that should both persist; Jazz/Fireproof
thrive BECAUSE their domains are this class — events-only would store the story and
derive the artifact when the artifact is the point); (2) semantically EPHEMERAL state
(presence, cursors — "current value with TTL"; event-sourcing it durably stores
garbage); (3) REFERENCE/CONFIG data (the experts' language has no event vocabulary at
all — the entity is the CORRECT model, not a tolerable compromise); (4) the DDD-dogma
inversion: dogma, precisely, is applying the pattern against the domain's own
language — event vocabulary forced onto entity-verb domains is DDD's founding sin one
level up.

**The evidence from inside our own framework:** we did not eliminate entities — we
eliminated entity STATE from the write model; entity IDENTITY survived everywhere as
irreducible (entity id = creation event id IS an entity; backlinks name entity roles;
invariants enforce per-entity rules; every projection rebuilds entity views; the whole
identity arc kept resolving to entities-as-event-ids). Evicted from storage,
correctly re-emerged in the type, query, and read layers.

**The discriminator — WHO IS THE AUTHOR OF TRUTH:** when THE WORLD writes
(observations of external reality; concurrent records are two witnessings that never
truly conflict — reality is the reconciler) → events are the source of truth,
histories are of the essence, convergence-family machinery is correct. When USERS
WRITE TOGETHER (joint construction of one artifact; edits must merge) → the entity is
the source of truth, CRDT/rebase machinery is correct. RouteLab ≈ pure observation
domain (why the ideal felt universal from inside it); Jazz/Fireproof ≈ pure
construction domains (why they thrive on the "inferior" model).

**The claim actually proved (defensible, falsifiable):** in OBSERVATION domains,
entity state as the write-model's source of truth is inferior — events are the
domain, entities correctly reduce to identities + queries. The universal version is
dogma not committed but TEMPTED BY — the temptation sourced in years spent inside the
half of the world where it is true.

**Addendum 5 (2026-08-10): the Jazz-2026 reassessment — and the IVM insight that pays on every branch.**
Jazz evolved (per fresh doc reading; verify details live): CRDT primitives → schema +
relations + dynamic permission queries (ReBAC-ish, group/ownership-based, ~one-hop; no
reachability queries) + tiered memory/local/edge/server with per-query priorities +
bidirectional lenses for schema evolution + WIP DBSP incremental views. Three changes
since the §10 verdict, one non-change:

- CHANGED (1): goal 3 (isomorphic logic + local-first + TS) now has a market answer —
  the conjunction argument weakened at its strongest leg.
- CHANGED (2): **IVM matured — adoptable REGARDLESS of Jazz.** DBSP/Feldera/pg_ivm can
  replace most of the 18 JS projectors with synthesized incremental programs over the
  events table (the principled form of "reactive rematerialization"); JS-worker
  serialization tax + checkpoint bookkeeping dissolve for the relational subset;
  non-SQL analytics (map-matching, IPF, regime fitting) stay workers. **Biggest
  immediate simplification available; orthogonal to the write-model decision.** Jazz's
  DBSP is a roadmap bet; pg_ivm/Feldera over our Postgres is available now.
- CHANGED (3): Jazz became database-shaped — AND rewrote its API completely within one
  year: the single-vendor-churn datum of Addendum 2, live.
- NOT CHANGED: **RouteLab is an observation domain with retroactive reinterpretation
  at its analytical core** — the no-event-ordering constraint (canonical stops/patterns
  defined AFTER surveys; analytics re-read history under new reference data) is a
  history-query workflow native to an event store, alien to current-value stores;
  supporting it in Jazz = append-only CoLists + own ordering/lineage = rebuilding the
  event log inside Jazz. Honest concession recorded: Jazz group permissions likely DO
  suffice for RouteLab authz (per-project groups; the grammar's extra expressiveness
  was framework-generality work; k=1 single-org needs no witnessedBy/exclusion) — but
  permissions were never the hard part; the data's MEANING being historical is.

**The real question named:** not Jazz-vs-DAG but the §10 PRODUCT-VS-FRAMEWORK fork
reasserting with a concrete instance on the product side. Jazz will never cover the
framework premises (construction-family by design — its identity, not a defect).

**Decision protocol (pre-registered, not doc-vibes):** (1) adopt IVM now
unconditionally — prototype one CRUD-ish projector as pg_ivm/Feldera view; pays on
every branch. (2) Time-boxed spike: one full vertical slice on Jazz (frequency survey
capture → offline → sync → dashboard) chosen to INCLUDE the hard cases: a correction
flow, a retroactive reinterpretation query, one "what was known when" audit question.
(3) **The tripwire:** if the slice lives in Jazz's native idiom (entities, groups,
lenses) → the product path is real, price it seriously. If you find yourself building
an append-only CoList of typed happenings with your own ordering and lineage → you
have rebuilt the event store inside Jazz minus the grammar, types, and convergence —
the answer was no. Reversibility note: events-are-truth makes even full migration an
EXPORT problem, not archaeology — cheap experiment, not conviction battle.

**Addendum 5 update (2026-08-10): Jazz per-row append-only history — changelog vs chronicle.**
Jazz now auto-maintains append-only history per row (reportedly signed per account;
verify). Precise treatment: **row history = CHANGELOG (mechanical); ES history =
CHRONICLE (semantic).** For the entity-focused half (network model — the
construction-shaped corner), the changelog covers MOST audit needs honestly: field
diffs + attribution ARE the audit trail for genuine CRUD edits (intent visible in the
diff). Three residual gaps, ascending: (1) ACTION GROUPING — one domain action = N row
edits ("merge terminal A into B"); reconstructing the action from per-row fragments is
archaeology; the Jazz fix is an explicit actions list = a mini event log (the tripwire
in miniature). (2) AUDIT QUERYABILITY — "all changes by U across the model last month"
needs history as an indexable dataset, not per-row retrieval (spike question). (3)
**CONSISTENT AS-OF READS — the heavyweight**: the network model is versioned REFERENCE
INPUT to retroactive-reinterpretation analytics; reproducing a run needs "model as of
D" = cross-row consistent snapshot; per-row CRDT histories have causal not global
order → as-of is fuzzy under concurrency; the event store's hub sequencing gives
consistent as-of free. Strongest remaining ES argument for the network model
specifically.

**The domain-native third option (better than both):** reference data in transit has a
natural versioning model — PUBLISHED SNAPSHOTS (GTFS feeds are versioned publications;
planners think in "the March network"). Edit freely (changelog audits the editing),
PUBLISH a version (domain event / immutable snapshot), analytics pin to published
versions. Resolves as-of exactly where it matters, works in EITHER architecture,
weakens both "ES everywhere" and "row history suffices." Model the domain's lifecycle
(draft → published), not the storage layer's capabilities.

**Spike additions:** the merge-action reconstruction, the cross-model
who-changed-what query, the as-of-D snapshot.

**Addendum 5 update 2 (2026-08-10): the command layer under Jazz — the write quadrant.**
From the actual permissions docs (row-level policies, TS-authored, server-enforced +
locally enforced once the compiled bundle loads): the policy language covers MORE of
the command layer than the earlier one-hop impression — `whereOld/whereNew` = per-row
STATE-MACHINE guards (real preconditions); `exists.where` cross-table checks (the
workspace recipe IS the project/FR-designation shape); JWT claims (BearerSubject rung
integrated); a bootstrap-admin branch (the lobby pattern in RLS clothing);
`allowedTo.read("parent", {maxDepth})` = a BOUNDED FRAGMENT of our grammar
(label-restricted ancestor traversal, depth-capped — non-recursive Datalog converging
on the shape §9-of-grammar predicted). Single-row lifecycle invariants map to policies
directly.

What policies structurally CANNOT express is exactly two things — no NOT-EXISTS
(uniqueness) and no COUNTING (cardinality) — and not by accident: GLOBAL-STATE
invariants cannot be locally enforced under offline concurrency by ANY mechanism (two
offline devices each satisfy "unique so far"); they need an authority MOMENT =
serialized context = the API-command tier (`context.forRequest` is its runtime shape).

**The write quadrant:** row/relation-shaped × online → policy; row-shaped × offline →
policy (optimistic, sync-enforced); global-state × online → API command; **global-state
× offline → REDESIGN THE DOMAIN (advisory quotas, reservations, reconcile-later) — hard
in BOTH architectures** (our ES also cannot check global invariants against an unsynced
store; sampling-target progress is already soft/advisory). CAP at the domain level; a
point of EQUIVALENCE, not against Jazz. Symmetry: RouteLab's commands are ALREADY split
server-only vs local — the API tier is the existing write-path constraint, named. Plus
one addition to the API tier from the changelog-vs-chronicle gap: SEMANTIC ACTION
GROUPING (multi-row domain actions like "merge terminal" route through a command so the
action record writes atomically).

**Spike-step-zero (cheaper than the spike): classify the ~111 commands in commands.ts
by quadrant.** A spreadsheet pass; the distribution IS the feasibility measurement —
~90 policy-sufficient → the product path is concrete; ~half API-tier → the "simpler
architecture" claim mostly evaporates (rebuilding the command registry behind an API,
minus the chronicle).

**Addendum 5 update 3 (2026-08-10): the read side — R1–R4 taxonomy, and two findings.**
Projector classes under Jazz: **R1 CRUD projections → Jazz-native queries** (replaces
projector AND Postgraphile layer; reactivity + offline reads free). **R2 per-entity
aggregations → fan-out moves from write-time to read-time**: one event stream feeding N
projectors becomes one shared table read by N queries (UserLocationCaptured → survey
trace + live tracking). Refinements: live location should be RE-MODELED as
current-value-with-TTL (a liveLocations row per FR, updated in place — MORE natural in
Jazz; a construction-side win); the DETAIL-VS-LIST caution (query-time linestring
assembly fine for one survey's detail view, wrong for 100-survey lists → summary
column or mirror); some analytics become trivial client-side once rows are local
(per-FR sampling progress = local count, offline — local-first deletes a projector).
**R3 analytical crunchers → the dedicated worker**, IVM-shaped per addendum 5
(Feldera/pg_ivm over a mirror), since Jazz's query language has NO aggregation
operators. **R4 spatial tiles (Martin/PostGIS) → forces the mirror to exist
regardless** — required infrastructure, not optimization.

**Finding 1 — the observation chronicle SURVIVES in Jazz (major honest narrowing of
the anti-Jazz case):** observations modeled as append-only rows never mutate —
append-only observation tables ARE the event log for the observation half, minus the
registry formalism. Reinterpretation = re-run the worker over stable rows against a
reference version. Genuinely lost: the unified event formalism (backlinks, typed DAG,
commands-emitting-events) — NOT the data or replayability. The chronicle requirement
collapses onto: consistent as-of for the reference model (solved by published
snapshots) + action-grouped audit (the thin API tier).

**Finding 2 — the mirror worker is the projectors-runner's successor; its feed is the
#1 read-side spike unknown.** Architecture: Jazz (system of record + sync + R1/R2) →
mechanical mirror worker → Postgres mirror → pg_ivm/Feldera views (R3) + PostGIS/
Martin (R4), with EXISTING GraphQL/mesh contracts preserved on the mirror — the
read-side stack survives nearly intact; only the feeder changes (18 semantic JS
projectors → one mechanical mirror + declarative IVM views; strictly simpler:
schema-driven vs per-event handlers). Rests on ONE unverified capability: a
server-side CDC-like change feed with cursor/checkpoint + backfill (the per-row
history suggests the substrate exists; consumability as a stream is unverified). If it
exists, the read architecture is complete; if not, R3/R4 wobbles.

Projector mapping (~18): ~7 dissolve into R1, ~5 become R2 (one re-modeled
current-value), ~5 to the R3/R4 mirror+IVM — the same ~two-thirds-dissolves shape as
the command sweep (ccf98730).

**Addendum 5 update 4 (2026-08-10): CDC verdict — NEGATIVE. The #1 unknown resolved
against the product path's money half.** Jazz exposes only live query subscriptions
(`subscribeAll` → recompute result sets on change) — no cursors, no backfill, no
arrival ordering. The mirror worker must be scaffolded by hand, and its central
hazard is structural: **`$createdAt` watermarks silently miss late arrivals** —
offline-first means arrival order ≠ creation order (a phone offline ten days syncs
old rows today; a watermark from Tuesday never sees them; no error, silently
incomplete analytics). This is exactly what the event store's server-side
`sequence_number` + gap-filler solve natively. Boundary principle: **Jazz's world
ends at the app; the moment data must leave it (analytics, tiles, GraphQL
contracts), you build your own bridge on weaker ordering than today's.**

Honest worker design under the constraint: append-only observations → `$createdAt`
watermark MINUS lookback window W (re-scan last W each catch-up; W ≥ max plausible
offline duration — field reality says weeks); mutable entity tables → periodic
full-set diff (small tables, acceptable); deletes → full-diff/tombstones; safety
net → scheduled full reconciliation (per-table counts/checksums) for beyond-W. Works
ONLY because of append-only observation discipline (the same modeling that preserved
the chronicle makes the bridge tractable). But it is a hand-rebuilt projector
runtime — checkpoints, windows, limit/offset paging (slow/racy at millions of rows),
at-least-once upserts, reconciliation — with WORSE correctness at the window boundary
than sequence numbers give free today, and a SILENT failure mode where today's is
loud.

**Rebalanced scorecard:** writes stay Jazz-favorable (87.5%, ccf98730); R1/R2 reads
favorable; but the less-bespoke-code claim now carries a carve-out exactly where it
hurts — **R3/R4 is the MONEY PATH** (RouteLab's deliverable IS the analytical output:
tiles, headway, OD). Product path: savings concentrated in the app-facing half,
risks concentrated in the value-producing half. This is also the SECOND roadmap bet
on the Jazz side (DBSP-IVM first; proper CDC would be the third feature request) —
the addendum-2 vendor-churn caution, applied to the money path.

**Decision shape after this update:** not flipped — sharpened to near-quantitative:
**Jazz wins the app; the event store wins the pipeline; RouteLab's center of gravity
is the pipeline.** If the spike proceeds, its read-side half must prototype THE
BRIDGE ITSELF (watermark+window worker feeding one IVM view), not assume it.

**Addendum 5 update 5 (2026-08-10): spatial checks in permissions — no, structurally,
and symmetrically.** Jazz policy functions are declarative condition BUILDERS compiled
to a bundle (must be evaluable by the sync server, locally, and as a read filter +
$canEdit introspection) — an analyzable DSL, not runtime hooks; turf/arbitrary
computation cannot compile into it (same reason Postgres RLS is expressions, not
procedures). NOT a point against Jazz specifically: our gate grammar's
payloadPredicate (TypedRulesLogic/JSON-logic) has no spatial operators either, and the
domain-modeling principles already codified the split — "continuous/infinite
authorization (geofence, time window) MUST be command preconditions." Both
architectures: declarative authz = discrete/relational; spatial = the
arbitrary-code tier (our Effect invariants / Jazz's API tier). Classification
unaffected: ZERO of the 34 invariants are spatial; geofencing lives in the mobile
capture flow, which bypasses the command registry in BOTH architectures — 87.5%
stands. Enforcement tiers (either world): client app-layer turf (offline, advisory,
trusted-fleet-adequate, exists today) · API-tier command (online admin,
authoritative) · **post-hoc QA validation (the observation-domain answer: never block
the field write — record the observation WITH its GPS, flag out-of-zone later via the
existing accept/reject vocabulary; blocking offline capture trades a recoverable QA
problem for unrecoverable data loss).**

**Addendum 5 update 6 (2026-08-10): custody, backups, and the exit strategy.**
Topology: clients hold local copies; sync servers relay AND persist. Custody options:
Jazz Cloud (vendor infrastructure, opaque backups — and for TfC's government transit
data, data-residency/GDPR-processor questions) vs SELF-HOSTED sync server (shipped;
historically Node+SQLite) — which DOES receive+persist all replicated data; its storage
is yours to snapshot. **The nuance to verify — PERSISTENCE ≠ READABILITY:** original
Jazz encrypted CoValues E2E (self-hosted server = perfect backup you cannot QUERY
without group keys); the new permissions docs ("server-scoped reads are filtered
before data is sent", backend contexts) imply server-readable plaintext. Which governs
is THE fact to verify: it decides whether export is trivial or requires a SERVICE
ACCOUNT ENROLLED IN EVERY GROUP FROM DAY ONE (retrofitting read-access onto
group-encrypted data ranges from painful to impossible). **Convergence: the mirror
worker (mandatory for R3/R4 anyway) IS the continuous export pipeline / vendor-exit
insurance** — with two policies: mirror ALL tables (completeness is cheap, stranded
data is not) + run under the universal-read service identity. Then leaving Jazz = a
migration from your own Postgres, not an extraction negotiation. Quiet accounting: the
"simpler architecture" now operates a sync server + bridge worker + Postgres mirror +
IVM layer — the two paths' operational footprints keep narrowing from both sides.

**Addendum 5 update 7 (2026-08-10): the bridge as a GENERIC scope-configured
replication worker — the ReplicationStream reborn.** User proposal confirmed and
named: a generic Jazz→Postgres worker configured by DECLARING THE SCOPE TO SYNC is the
§11 ReplicationStream re-derived (scope=query set ↔ LineageEventFilter; backfill/live ↔
once/live; watermark+window ↔ frontier checkpoint; per-scope lag ↔ frontier lag) —
building it = building ~half of Tier 0 against a weaker feed; strong validation of the
framework's abstraction. Design: schema-driven genericity (Jazz TS schemas → derived
Postgres DDL + mapping; refs→FKs; magic columns mirrored as audit), per-table TEMPORAL
CLASS declaration (append-only → watermark+window W; mutable → periodic full-diff —
the registry-class pattern's third appearance), per-table refinements (spatial casts),
default scope = EVERYTHING (mirror = exit insurance). Three upgrades: (1) packages the
update-4 hazard ONCE where it can be hardened once — first code written = property
tests injecting late offline syncs, assert mirror convergence; (2) the one place the
Effect goal survives fully on the Jazz path — the money path stays in the trusted
runtime; (3) strategic play: open-source `jazz-postgres-mirror` (ecosystem gap) → 
community hardening of the riskiest component + upstream pressure for proper CDC,
which would dissolve the watermark hazard entirely. NOT fixed: genericity is
packaging, not ordering — subscribeAll+timestamps physics unchanged; window +
reconciliation remain load-bearing. Meta: when the escape hatch from the framework
needs the framework's own abstractions to be built well, the assessment has validated
the design about as strongly as it can.

---

## 11. The generalization claim (2026-08-10) — Jazz as a point in our design space

Asked: is the DAG event framework + its sync a GENERALIZATION of Jazz (relational DB,
partial sync, native distributed state)? **Yes in the semantic sense, by
construction; bounded by an honest implementation caveat.**

**The mapping:** row = creation-event id (addendum 4: entities survive as identities);
field update = FieldSet op-event backlinking creation + prior op heads (causal
context); current value = per-field LWW FOLD (a projection); per-row history = our
substrate exposed per-lineage; group/ownership = root event + backlinks; their partial
sync = a FRAGMENT of the scope grammar (single-seed ⇈ along ownership edges + κ; no
exclusion/intersection/lineage predicates); allowedTo(maxDepth) = bounded ⇊_L;
deletion = tombstone event + projection + eviction; merge = Mode-3 convergence +
causal delivery. Theory anchor (imported, not ours): op-based CRDTs are folds over
causally-ordered histories and a content-addressed DAG IS a causal delivery layer
(Merkle-CRDTs); plus Kleppmann's log-is-the-database, generalized from total order to
PARTIAL ORDER with content-addressed identity. **The framework is the space; products
are points**: Jazz = (entity op-events, LWW projections, ownership scopes, group
auth); RouteLab = (domain fact-events, analytical projections, lineage scopes,
event-borne auth); the §8.1 convergence-regime knob is the parameterization. This
retroactively explains the assessment's strangest pattern — fragments of our design
kept appearing inside Jazz (bounded ⇊_L, whereOld guards, per-row histories, the
bridge re-deriving ReplicationStream): a specialized instance exposes fragments of the
general structure everywhere you cut it.

**The honest boundary — semantics generalized, implementation NOT dominated:**
high-frequency field edits with per-op causal backlinks are CHAINS — our storage
design's named worst case (O(n²) closure, a hash per op). Jazz's engine specializes
for exactly that regime (compact per-CoValue op logs, cheap current-value reads); ours
for the opposite (coarse immutable facts, history reads, lineage queries). Each
emulates the other at asymptotic penalty. Analogy: relational algebra generalizes
key-value stores, and Redis is not thereby obsolete. Generality says what is
EXPRESSIBLE; specialization decides what SHIPS.

**Corollaries:** (1) Positioning thesis: *the general substrate whose special cases
include Jazz-shaped entity sync and RouteLab-shaped observation sync* — generality
earns its cost only where the specializations have no point (mixed domains,
audit-first, event-borne authority, per-tag convergence regimes). (2) Existence
proof: an "entity layer" library atop the framework (RowCreated/FieldSet + LWW
projection + ownership-scope sugar) would BE a Jazz-alike at an efficiency cost for
hot editing — addendum 4's construction-domain concession was about ENGINES, never
about semantics.

### 11.1 The auth model as a configuration (2026-08-10)

Jazz's auth (anonymous / local-first / external JWT; `$createdBy` on every write;
policies over the stamp) expressed in the general form: universal-infrastructural
actor stamping (ours: SELECTIVE, domain-declared ACTOR vs OBSERVATION); session =
principal AND author collapsed (ours: store key = machine principal, user = domain
noun, separate planes); their `local-first` device secret IS a store keypair unnamed;
their upgrade-keeping-identity IS our binding event — handled as identity MIGRATION
(rupture-prone) rather than standing RELATION (accumulating witnessed bindings);
anonymous mode = a gate preset for unbound keys (lobby/self-lineage floor); backend
impersonation = the write-authority trust root (shared residue). Their auth is the
CONSTRUCTION-REGIME configuration — correct in their regime, where every write has a
human author.

**The load-bearing difference: universal authorship is origin-in-id in author's
clothing (§8.2 applies).** Stamping $createdBy into every row's identity means two
ingesters of the same CSV / two replicas of the same backfill produce DIFFERENT
records — duplicates where we converge. Jazz doesn't feel it (random row ids, no
content convergence) but it makes universal authorship FORBIDDEN by the convergence
doctrine, not declined by taste. ACTOR/OBSERVATION selectivity = the authorship-plane
instance of the one test ("is X part of this fact?") that governs $StoreAnnounced
(authorless → converges) and §8.3 instruments (origin-bound → doesn't).

**Their docs argue for our split:** (1) the `sub`-stability warnings ("if sub changes,
different user, unintended consequences") = the cost of infrastructural identity;
ours: identity = UserAccountCreated event id, provider-independent; authSystemId is a
payload fact corrected by events — their identity rupture is our routine domain
occurrence (and "don't use email, it changes" is EXACTLY the §1 email-stripping
reasoning — fragments of the general structure again). (2) The local-first→external
upgrade flow tacitly admits both identities exist; they weld the seam, we keep it.

**Can we do better? Ergonomically YES, architecturally NO:** (1) registry sugar —
`actor: true` auto-declares actorAccountCreation + auto-fills from command userData
(selectivity kept, ceremony deleted); (2) document the enrollment ladder (anonymous
key → lobby → witnessed binding → grants) as the first-class try-before-signup
pattern — identity never migrates; (3) the §11 entity-layer preset defaults to
universal stamping (correct in construction domains). Verdict on the user's framing:
ours IS the more-general-hence-less-intuitive decision — the intuition gap is
recoverable as sugar and presets; the generality gap runs the other way and is not
recoverable at all (you cannot retrofit selective authorship onto identities with the
author baked in).

### 11.2 Topology: the one axis Jazz FORECLOSES rather than defers (2026-08-10)

User observation pinned: Jazz's backend is special IN THE API SURFACE, not just
deployment — client SDK vs server CLI dialects, `asBackend()`/`forRequest()` wrapper
contexts, `X-Jazz-Backend-Secret` at priority one of session resolution,
server-as-designated-policy-authority. Ours: ONE store abstraction, one connection
API; "hub" appears nowhere in the framework — reconstructed entirely as enumerable
external policy (trust-root key = config; witness authority = policy; standing pulls =
policy; always-on = deployment).

**The honest cost of generality:** a blessed node provides for free what we had to
BUILD — the authority moment (their server-enforced policies vs our designed API
tier), a trust anchor (no witness machinery — the server is simply believed), a
universal choke point. The §8 arc was the bill for refusing to bless a node.

**The irony that repays it:** Jazz HAS the perfect CDC choke point (every write flows
through the special server) and doesn't expose it — which is why the bridge problem
exists. We have NO universal choke point — which is why arrival ordering
(sequence_number + gap-filler) had to be built into every store's foundation.
**Specialization makes hard things trivial-and-deferrable — and deferred things
unshipped. Generalization makes them structural-and-unavoidable — and unavoidable
things EXIST.** The absence that wounded the Jazz path's money half exists BECAUSE
their architecture allowed postponement; the presence that saved ours exists BECAUSE
ours allowed no skipping.

**Goal-3 refinement:** Jazz's isomorphism is client-universal with the backend as a
DIALECT (forRequest/impersonation = a second way of writing); ours is
topology-transparent (observer runs commands on SQLite with the same API the server
uses on Postgres). Goal 3 as originally stated is fully realized only in the general
form.

**Fork corollary, unhedged:** every other Jazz gap was buildable-with-effort (bridge,
API tier, mirror); topology is a difference IN KIND — field-laptop relays, desert
hubs, store-and-forward, multi-org federation are not missing features but
CONTRADICTIONS of an API that knows which side is the client. Choosing Jazz does not
postpone the topology ambitions; it ends them, short of a fork.

### 11.3 Correction (2026-08-10, user challenge): the efficiency caveat decomposed — no inherent tax

§11's "semantic generalization, not implementation domination" was TOO COARSE. Cost by
cost: **(1) History-keeping: PARITY** — Jazz's per-row git-like history means both
systems are append-only delta logs paying the archivist's bill; the question is whose
deltas are smaller. **(2) Fan-out: OURS STRICTLY LIGHTER for action-shaped writes**
(the user's multi-entity point, decisive): MergeVehicleType = ONE event here vs N+1
row-ops there (each with metadata, history entry, policy eval, subscription fire);
domain events are SEMANTIC COMPRESSION — intent stored once, expansion derived only
if read; and to match our semantics Jazz would need an actions table BESIDE row
histories — paying both the expansion AND the compression; we derive one from the
other. **(3) Fine-grained edits: theirs lighter — but shrunk to true size**: even Jazz
routes text through specialized CRDT types, not row ops; TEXT IS SPECIAL IN EVERY
SYSTEM; the irreducible advantage is "interactive editing needs specialized
encodings" — a plugin concern, not an architectural verdict. **(4) Identity/closure
overhead: heavier TODAY — but that is the flat_ids strategy, not the model**; the §13
ideal schema (interned int seqs; CHAIN class unmaterialized, gen-pruned traversal)
converges per-event overhead to constant factors (a 32B hash once ≈ 1μs — noise at
domain-fact rates; Jazz hashes+signs session logs too).

**Corrected verdict: the generalization pays an IMPLEMENTATION-MATURITY tax (current
schema), not an inherent one — retired on paper by §13.** At the model level, per-row
op history is NOT lighter than event sourcing and is strictly heavier for
multi-entity actions (fan-out multiplication + write-time expansion + the second log
needed to recover intent). The Redis analogy was too generous to the specialization:
Redis wins its workload forever by design; Jazz's engine wins ONE workload
(fine-grained ops) that both architectures specialize anyway, and loses action-shaped
writes — the general case of domain software. With §13 built, the space approaches
the point operationally, not just semantically.

### 11.4 The forest and the connected DAG (2026-08-10) — their storage docs settle it

Jazz's Local-First Data Model page documents row storage as a VERSION DAG PER ROW:
versions record "which earlier version(s) they came from," concurrent edits branch,
merge versions reconcile (v1→v2→{a3,b3}→m4), losers retained. **That is an event DAG
with backlinks — they rebuilt our substrate one row at a time.** Version = event,
came-from = backlink, branches = coexisting facts, merge = merge event, LWW visible
state = a built-in projection. §11's mapping is no longer interpretive; it is their
documentation.

**The comparison compressed to one graph property: Jazz is a FOREST of row-local
version DAGs; ours is one CONNECTED DAG.** No version can record "I exist because of
that other row's version." That absence is simultaneously why their engine is cheap
(no closure/flat_ids/reachability machinery — a forest never needs them) and why
their model cannot be a chronicle (action grouping is STRUCTURALLY inexpressible in
a graph with no cross-row edges). The cost and the power are the same edge set.

**Final efficiency correction (upgrades §11.3, in the general form's favor):** the
docs state each row version is "one flat stored row" — FULL-ROW SNAPSHOT PER WRITE,
not a delta. Per-write: theirs O(row width), ours O(changed fact). The user's
original challenge ("theoretically just as heavy, if not heavier") is now DOCUMENTED,
not argued (one unknown: git-packfile-style at-rest compression of snapshot chains —
plausible with their binary format, unverified). With §11.3's fan-out point, settled:
the general form is LIGHTER for domain-shaped writes; the weight advantage never
existed at the model level. Also noted from their own warn-callout ("Alice renames
while Bob completes — both preserved even if the meaning changes; you still need
application-level judgment"): structural merge ≠ semantic merge — the docs conceding
that domain semantics must live above LWW, i.e., the observation-domain argument in
their own voice.

**Rust/encoding/edge (user's second point):** real, compounding constant factors —
but PURCHASABLE, none model properties: interned ints already in §13; binary wire =
codec swap from Ndjson; the local-plane doctrine makes even the store kernel
(hashing/closure/bitmaps) droppable to native without touching semantics. Effect
trades kernel speed for correctness tooling — revisitable per-component because the
architecture quarantines it. Full decomposition of "Jazz is faster": **model weight —
ours lighter (documented); engineering maturity — theirs ahead (Rust, binary, edge,
soak); the second is a budget item, the first is a law.**

### 11.5 Jazz v2's own account: a documented migration toward the general form (2026-08-10)

Their "What we learned from classic Jazz" post converts §11's resemblances from
parallel evolution into DOCUMENTED CONVERGENT MIGRATION — three retreats, each landing
on a conclusion this design reached from the opposite direction:

1. **CRDTs → snapshot DAG, deliberately**: "CRDTs rely on substantial history replay
   to materialize current values"; the git-like DAG "preserves the same fidelity of
   history while making current-state and historical reads much more efficient" — the
   materialization doctrine verbatim (history = source; current state = derived cache;
   expensive work at rare points). §11.4's forest-vs-connected distinction remains the
   whole difference; the SUBSTRATE argument is settled by their own retreat.
2. **Cryptographic permissions → sync-time authority — they ran the experiment we
   declined**: "permissions applied at sync time" = the SyncGate, named as their "key
   unlock"; "local previews of likely fate" = advisory local checks; "a semi-trusted
   authority somewhere" = org-first + hub trust root; "permission mistakes hard to
   evolve once baked in" = why our disclosure plane is a QUERY and crypto is reserved
   for intelligibility (the cert-rigidity argument from the Ditto comparison); v2's
   "especially sensitive fields via encrypted columns + device-shared keys" = the
   PayloadCipher selective-field design, to the granularity. Classic Jazz was the
   fully-cryptographic endpoint we examined and didn't build ("hybrid by
   declaration"); they built it, hosted it for years, and walked back to our
   three-plane layering minus witnesses. **Production evidence for gate/keys
   separation that analysis alone could not purchase.**
3. **Local-JSON → relational — their brittleness is what closure-soundness prevents
   structurally**: "a brittle model of partially available data" is partial
   replication without semantics; our scopes are consistent cuts — "partially
   available" has a DEFINITION (never hold a fact missing its ancestors) instead of
   caveats.

**Fork datum, fullest form:** "a fairly radical departure," v0.x → "classic,"
maintained-until-migrated — the addendum-2/update-4 churn risk with a blog post
attached; the API evaluated a year ago no longer exists. **The positive reading,
recorded with the caution: the point is moving toward the space** — every v2 change
(DAG substrate, sync-time gate, selective-field crypto, explicit relational scopes)
shrinks the distance to the general framework, strengthening the §11 entity-layer
thesis and any future interop; when the best-funded local-first team iterated under
production pressure for years, they walked — retreat by retreat — into this
architecture.

---

## 12. Event sourcing in production — the evidence, for the decision (2026-08-10)

From-knowledge synthesis (cutoff Jan 2026; conference-tier items marked for
verification). **Bedrock cases, each proving a different benefit:** double-entry
bookkeeping (the 500-year production run — append-only journals, balances as
projections, corrections as entries; the converged design of civilization where audit
meets law); Nubank on Datomic (~100M-customer banking on accumulate-only facts with
native AS-OF queries — the retroactive-reinterpretation requirement at systemic
scale; high confidence); LMAX (journal + replay at exchange scale — deterministic
bug reproduction, fearless rebuilds = the drop-and-replay doctrine; canonical);
LinkedIn/Kreps "the log" (industry data infrastructure converged on log-first;
tables are caches of the log — ours is this doctrine at the domain layer with a
partial order); TigerBeetle/Mojaloop (append-only interbank ledgers in
infrastructure-poor environments — institutionally closest to TfC's world);
git/GitHub (content-addressed immutable-change DAG as a planetary product — history
IS the deliverable). Conference-tier (verify before quoting): Jet.com order
management, Rabobank on Axon, Kurrent insurance/healthcare deployments, Uber
ledger-style money movement. Regulatory tailwind: MiFID II / GoBD / medical-records
law MANDATE append-only amendment-not-edit semantics — where records are evidence,
law requires the chronicle.

**The failure literature, equally weighted** (Kiehl "ES is Hard", Rocha, Kafka-as-
event-store anti-pattern, CQRS Journey): projection infra eating months, versioning
hell, eventual-consistency UX pain, aggregate paralysis, CRUD-forcing for fashion;
Greg Young's own "not a top-level architecture, apply selectively."
**Read against this design's decisions: each failure mode is already addressed** —
aggregates deleted (DCB), versioned tags + migration-free evolution founding
features, projections shrunk by IVM direction, CRUD-forcing fenced by the
observation/construction split, eventual-consistency UX largely neutralized by
local-first reads. The separating pattern in one sentence: **ES succeeds where the
domain's own language is events and history has business value; fails where imposed
on current-state domains as fashion.** Field observation is the first clause by
definition.

**Verdict mapping:** audit-as-product ← ledgers + records-law; retroactive
reinterpretation ← Datomic as-of + LMAX replay; offline convergence ← git;
data-as-deliverable ← GitHub. **Structural closer: the industry has stopped debating
whether to keep the log** — Jazz v2 itself migrated to per-row history DAGs
(§11.4-11.5); the live question is only what VOCABULARY the log speaks — field ops
(changelog) or domain facts (chronicle) — and for a business selling defensible
knowledge of what was observed, the chronicle is strictly more informative and
(§11.3-11.4) not heavier.

---

## 13. The bilingual registry — CRUD compiled to events (2026-08-10, the synthesis)

User vision: a data fabric where each domain region is defined in its right language —
entities/relations OR events — with entities INTERNALLY EXPRESSED AS EVENTS. This is
§11's entity-layer existence proof taken seriously: build the Jazz-point inside the
space, as a library.

**The compilation:** `registry.entity("Terminal", { fields, relations })` generates:
`TerminalCreated` (entity id = creation event id — existing doctrine), `TerminalUpdated`
(payload = CHANGED FIELDS ONLY — deltas, not Jazz's full-row snapshots; backlinks:
{ entity, prev: [version heads], **cause?: AnyDomainEvent** }), `TerminalDeleted`
(tombstone); plus generated Create/Update/Delete commands (whereOld-style preconditions
as invariants) and a built-in LWW-per-field projection into an IVM-maintained
current-value table. Merge-on-next-write: an update seeing two heads backlinks both
(Jazz's m4 node, free). Determinism free from content addressing: field-wise latest
occurredAt, ties by event id — identical on every replica.

**Five wins, each resolving a prior concession:** (1) the §10 ceremony-over-seam trade
DISSOLVES — no second store (entities are events → sync/scopes/witnesses/gate/erasure
apply with zero new machinery) AND no hand ceremony (generated); RouteLab already
hand-writes this compile target (AddOrCorrect*/Invalidate* = manual entity-CRUD-as-
events — the entity layer is their generator). (2) The `cause` backlink unifies
changelog and chronicle — §11.4's forest gap solved with one optional edge: MergeTerminals
exists as one semantic event; the N row-updates cite it; action-grouped audit becomes
graph structure. (3) Deltas beat their snapshots; snapshots live in the local plane as
projection caches (rebuildable, evictable, never hashed) — lighter than the emulated
system per §11.3. (4) The convergence-regime ladder covers the third vocabulary:
entity updates are event-regime (authored intentions — correct per addendum 4);
observations observation-regime; system events value-regime. (5) Costs pre-priced:
update chains = CHAIN class (unmaterialized, gen-numbers, §13.4-of-grammar-doc); hot
text = dedicated payload type wrapping a text CRDT (text is special in EVERY system);
honest remaining cost = a real library (generator, LWW fold, query surface) — months,
AFTER Tier 0.

**The thesis completed:** one connected graph, two vocabularies; the observation/
construction split demoted from architecture fork to per-definition choice. The Jazz
assessment ends not with them-or-us but with the general form containing the
alternative as a feature.

## 14. Certificate-borne vs store-resident authority — the Ditto trade revisited (2026-08-12)

User framing: Ditto trades trust granularity for performance by baking trust + sync
grants into a portable cert from a central authority — and mission-critical software
uses it, so it's "good enough on that spectrum." Sharpened: the axis is not
performance-vs-trust but **PRE-COMPUTED VERDICT vs SHIPPED EVIDENCE**. The cert is a
judgment run ONCE at issuance and frozen into an artifact; ours ships the evidence
(bindings/grants/witnesses/revocations as events) and each reader judges at decision
time. Everything else is corollary.

**What the pre-computed verdict buys (respect):** (1) tiny certifiable TCB — trust
decision = one sig check; procurement/auditors understand PKI (DO-178C/FedRAMP
advantage; partly explains DoD traction) vs certifying a query engine over a
replicated DAG; (2) zero-state cold contact (two never-synced peers authorize from
certs alone; §10.4 self-carried binding closes MOST of this, heavier); (3) plane
decoupling — authority infra separate from data plane (our composition-point novelty
has the coupled blast radius as its cost).

**What it forecloses (= §11.10 Tier A conditions):** (1) MULTI-AUTHORITY
INEXPRESSIBLE — cert chains terminate at one CA; "2 of 3 agencies" cannot live in an
artifact one of them issued; consortium-via-certs = the bridge-CA graveyard; their
customer list confirms by absence (airlines, single-command units — all
singular-authority); (2) STALENESS INVISIBLE — binary-valid until expiry;
"revoked-but-unexpired" indistinguishable from "authority stands"; our guarded
negation prices staleness visibly (the §8.6 doctrine: Ditto cannot FORMULATE
"acting on 1 of 2 sources, witness pending"); (3) TTL ON THE WRONG SIDE —
credential-TTL = one global dial per deployment; verifier-policy T_identity =
per-verifier per-question (§10.6: cloud strict, field laptop lenient/push-only —
the DIL graceful-degradation dial); (4) ISSUANCE NEEDS CONNECTIVITY — authority
changes require reaching the CA; our grants are events (field authority can grant
offline, quorum-witnessed, propagates at sync speed — attach-a-unit-without-reachback).

**Containment (the §11 pattern):** the hub-witnessed binding IS a portable cert
(§10.3); rung-1 casting + self-carried bindings ≈ their model artifact-for-artifact;
verdict caches (judgments memoized into cert-shaped artifacts, invalidated by
witness-arrival triggers) recover their session-establishment speed. The framework
degenerates to Ditto's point exactly when the trust conditions are Ditto's.
**Standing humility at full force:** their point is SHIPPED and hardened (plus the
transports disregarded here); our space is paper. Single-authority customer today:
"good enough + operational maturity" beats a superior unshipped generalization.
The plural/contested/offline-authority domains are where NOBODY — including Ditto —
has shipped.

## 15. The store is an unfolding: importing Winskel formally (2026-08-12, user's convergence)

User finding: the registry API has independently converged on event-structure grammar
(events + causal backlink sets; partial order over total order). The un-adopted piece:
CONFLICT (#) — deferred to invariants despite "naturally falling into the domain
description." Verdict: import the mathematics surgically, not a terminology redesign —
and the import SOLVES the O-cell.

**The exact mapping:** backlinks = ≤ (finite causes by construction — closures
finite); closure-sound scopes = CONFIGURATIONS (downward-closed conflict-free sets;
§11.1 of the identity doc); staging = ENABLING. We are a PRIME, STABLE event
structure (causes fixed at creation, no OR-enablement — the tame corner of van
Glabbeek's zoo). **Master key: THE REGISTRY IS THE NET; THE STORE IS ITS UNFOLDING**
(event structures arise as Petri-net unfoldings; the registry = finite schema of
possibilities, the store = the run that happened).

**Why # was deferred — and why that was the honest distributed answer:** enforcing
"no conflicting sibling" is an ABSENCE claim — non-monotone, CALM's
coordination-requiring class. Convergent multi-writer stores can append conflicting
events offline; content-addressing has no authority to pick a loser at merge. The
invariant layer IS the coordination. The command quadrants = the conflict-enforcement
topology: G = conflicts preventable at the hub; O = conflicts that can materialize.

**The import: EXCLUSIVITY ANCHORS (places/tokens), not pairwise #.** Every G-quadrant
invariant + the O-cell are k-token places: "per survey, at most one of
{Validated, Rejected}"; "per user, one active survey."
```ts
registry.exclusive("survey-verdict", {
  anchor: "OnboardSurveyStarted_v1",   // the place; creation event mints the token
  among: ["OnboardSurveyValidated_v1", "OnboardSurveyRejected_v1"],
  via: "survey",
})
```
Buys, in increasing novelty: (1) domain description (exclusive paths visible in
registry/docs/viz instead of hidden in invariant closures); (2) enforcement UNCHANGED
(commands at authority moments still prevent; declaration names what they enforce);
(3) **MERGE-TIME DETECTION** — offline bypass (the O-cell) surfaces as a detected
conflict pair instead of silently inconsistent projections; (4) **CONFLICT HEREDITY
FREE** — e#e' ∧ e'≤e'' → e#e'' is closure-taint, same propagation as missing-parent
staging; (5) **RESOLUTION AS JUDGMENT** — reads select maximal conflict-free
sub-configurations (literally Winskel's state semantics); tiebreak policy or human
resolution EVENT. The O-cell upgrades from "advisory app-level check" to
declared/detected/quarantined/judged.

**Guard rail (elevated-events lesson applied PREEMPTIVELY):** conflict status NEVER
touches identity or settlement — both events settle and replicate; "conflicted" is a
reader-side classification like credibility. Registry declares; authority moments
prevent; readers discern. Conflict-blocks-settlement would re-import the grief-able
availability coupling that killed settlement gating.

**Terminology: adopt the math wholesale, the words sparingly.** Take "configuration"
and "enabling" (connect docs to 40 years of theory); keep closure-soundness/staging/
scopes (they encode distinctions the textbook words don't). Correspondence table,
not rewrite.

**Horizon:** registry-as-net ⇒ UNFOLDING-BASED MODEL CHECKING (McMillan;
Esparza-Heljanko "Unfoldings") over the DOMAIN at design time — "can any interleaving
reach validated∧rejected?", deadlock/reachability over the finite schema before any
event exists. A static-analysis tier essentially absent from the event-sourcing
world. Reading: Winskel 1986 notes; Nielsen-Plotkin-Winskel 1981; van Glabbeek
(ES variants); Esparza-Heljanko (model checking).

### 15.1 Computed conflict keys — the anchor generalized (2026-08-12, external specimen, corrected)

An external ES-structures explanation (user-supplied) independently confirms §15's
mapping and forces one upgrade, exposes one bug, and offers two keepers/two rejects.

**Upgrade (user's catch): CONFLICT KEY = DECLARED PURE FUNCTION over labelled ancestry
+ payload** — `key = f(backlink-paths, payload fields)`. §15's anchor-only exclusive()
cannot express NAME UNIQUENESS (key = (project-id, payload.name)) — the majority of
the G-quadrant. Covers: verdict exclusivity (key = anchor id), one-active-survey
(key = user id), uniqueness (key = (scope, name)), resource claims (key = (sku, unit)).
Implementation falls out of existing infra: backlink_paths supplies key derivation;
detection = same-key candidates + flat_ids CAUSAL-COMPARABILITY test. No new indexes.

**Reject the specimen's encoding: conflictKeys as event envelope fields** — producer-
written keys make conflict participation ATTACKER-OPTIONAL (omit the key, never
conflict). Elevated-events lesson, third application: keys are READER-DERIVED from
the registry function; recomputable, tamper-proof (inputs in the hash preimage),
zero wire change.

**The specimen's bug (instructive):** its validator marks ANY same-key pair as
conflicting — but # for resource claims is `same key ∧ e₁ ∥ e₂` (concurrency test!).
Sequential same-key reuse (reserve→release→re-reserve) is legal. Also no k-token
counting. Our detection engine's core IS the concurrency test = one flat_ids
containment check.

**Keepers:** (1) resolution/compensation event BACKLINKS BOTH branches — the
reconciliation enters the causal record (union-backlink event over the conflict
pair); automatic tiebreak must be deterministic-in-content (lowest id) to converge
coordination-free, else human resolution event; (2) projections need causal closure,
not global sequence → PARALLEL PROJECTION WORKERS with frontier-shaped (antichain)
checkpoints — projector-architecture horizon item.

**Rejects beyond the envelope:** vector clocks (parents ARE the causal encoding —
surrendering O(0) causal metadata would forfeit a documented advantage over Ditto);
stringly-typed global key namespace (typed (declaration-id, derived-tuple) instead).

**New pointer:** asymmetric conflict (Baldan–Corradini–Montanari asymmetric event
structures) = the formal home of DISABLING/revocation ("e₂ disables e₁ henceforth").
We keep disabling in the judgment layer (revocation events + guarded latest/absent) —
importing it into structure would re-couple validity to settlement — but the §11
temporal sort gains a second formal grounding in the ES literature.

### 15.2 Worked RouteLab example: conflicts end to end (2026-08-12)

Three declarations, three key shapes: (1) `onboard-survey-verdict` — anchor-id key
(path("survey")), among {Validated, Rejected}, resolve-by-event; (2)
`user-active-survey` — the O-CELL: per-user claim/release place
(key = path("actorAccountCreation"); releasedBy Completed/Abandoned),
resolve-by-policy; (3) `campaign-name-in-project` — payload-tuple key
[path("project"), normalize(payload.name)], tiebreak-lowest-id. All keys
reader-derived from backlink_paths + payload.

**Deep timeline (verdict conflict):** survey S synced to laptop L + hub H →
partition → R1 validates on L (downstream: stop-linking, analytics fold-in); R2
rejects on H (downstream: redo assignment). Both commands passed invariants LOCALLY
— the bypass is the invariant's honest scope (authority moment serializes per-store,
not per-world). Merge: BOTH VERDICTS SETTLE (guard rail); detection = local-plane
derivation on each store (same-key claims + flat_ids incomparability) → identical
conflict pair everywhere, no wire message. Unresolved window: heredity taints both
cones FOR VERDICT-CONSUMING QUESTIONS; status projects as
CONFLICTED(validated@L/rejected@HQ) — surface, don't pick (the credibility-plane
pattern). Resolution: OnboardSurveyVerdictConflictResolved{kept} BACKLINKING BOTH
branches + survey + actor, emitted in ONE DraftEventChain WITH its compensations
(kept=validated would cancel the redo assignment atomically). Resolution is
downstream of both branches → closure guarantees any holder has the whole story;
losing verdict stays as history (audit = lineage query).

**Compressed timeline (O-cell):** dead phone → borrowed tablet → two
OnboardSurveyStarted, same user-key, incomparable, no release in the second's cone →
detected. Policy checks claimed times: release at 10:00, second start 10:30 → the
WALL-CLOCK invariant was never violated (tablet hadn't SEEN the release) → BENIGN,
no event. Genuine overlap → SurveyAutoClosed backlinking both starts. **Observation
domains: detected conflicts usually resolve "both happened — fix the bookkeeping,"
not "one must die"** (contrast warehouse unit-42); the machinery is shared, the
resolution policies encode the domain kind. Honesty: the benign check consults
claimed occurredAt (phone-authored) — acceptable for this fraud-cold invariant; a
caring domain demands hub-witnessed times via a §11 judgment inside the policy.

**Unchanged:** hub commands remain the prevention layer wherever serialization
exists; declaration 3 documents + defends-in-depth for multi-authority topologies.
**Teaser:** "can a survey be both validated and rejected?" — the registry-as-net
unfolding answers YES (field-laptop interleaving) by enumeration; we found it by
narrative. That is what §15's model-checking horizon buys.

### 15.3 Conflict dissolves into the reader (2026-08-12, user's call — supersedes §15's mechanism, ledger #20)

User: leaning back to what we already do — detection, surfacing, resolution in
PROJECTORS; "conflict definition in event structures seems futile in an immutable
store where both conflicting events stay anyway." **Correct, and sharpenable into the
design's own strongest precedent: conflict is a property of the QUESTION.** The
status projector wants one verdict (Validated # Rejected); the AUDIT projector wants
both branches forever (no conflict at all — just history). A registry-global
`exclusive()` forces one conflict semantics on every reader — verbatim the §5.5
objection that killed elevated events. Seventh dissolution; same move as ledger #9.

**The theory survives, better located:** Winskel's E CONTAINS all conflicting events —
`#` never excludes from the structure, only from CONFIGURATIONS, which are READINGS.
The immutable store keeping both branches is the mathematically faithful part. Store =
the event structure (with its materialized conflicts); **projector = configuration
selector** (computes a downward-closed, conflict-free-by-its-own-lights reading and
folds it). "Conflicts in projectors" is where the math says configurations live.
§15's registry=net / store=unfolding mapping STANDS; what dies is central
definition/enforcement of `#`.

**Dead:** registry.exclusive(), the exclusivity_claims engine, onConflict policies,
heredity-as-mechanism. **Carries forward:** (1) the CONCURRENCY TEST as adoptable
projector hygiene TODAY — arrival order shows Started(B) before Completed(A) →
transient false conflict; one flat_ids containment check ("causally incomparable?")
separates real concurrency from arrival artifacts; (2) resolution event backlinking
BOTH branches + compensations in one chain — domain pattern, no framework; (3) the
key-function as the SHAPE of any detection query (including release-check and k-token
counting) wherever a projector writes one; (4) bookkeeping-vs-physics resolution
guidance (§15.2); (5) model checking demoted to ANALYSIS-ONLY artifacts feeding an
unfolding checker — no runtime, no engine, if ever wanted.

### 15.4 Conflict specs on the projector builder (2026-08-12, user's synthesis)

Ledger #20 made productive: the PER-PROJECTOR declaration is scoped exactly right —
the projector IS the question, so each reader declares its own `#` (audit declares
none). Specs are module-level VALUES (`conflictSpec({among, key, releasedBy?,
capacity?})`) — importable, shared by choice between consumers, forced on no one.

Builder additions: `.conflicts(spec)` (framework supplies a claims table in the
projector's OWN schema — checkpointed, replay-rebuilt, ordinary derived data — plus
detection on claim arrival: key derivation, CAUSAL INCOMPARABILITY via flat_ids,
release-check, capacity counting); `.onConflict(spec, handler)` (surface — mark
CONFLICTED, both ids); `.onResolved(spec, {by, handle})` (apply the kept branch when
the resolution event — which backlinks both branches — arrives).

**Why the engine beats hand-rolled logic:** naive "two active rows" flags the
transient case (Started(B) arrives before Completed(A), B causally downstream); the
causal test never does. The subtle predicate is written correctly ONCE.

**Two properties:** (1) DETECTION IS MONOTONE — causal incomparability never changes
→ detected pairs are FINAL (no retraction, no flapping, coordination-free, identical
on every replica); only resolution status evolves, itself monotone, absence-reads
guarded per §11 — the conflict lifecycle decomposes into the judgment grammar's
sorts. (2) PROJECTORS SURFACE AND SELECT, NEVER ACT: read-side hooks mark/display;
emitting SurveyAutoClosed is a domain fact → a REACTOR imports the same spec,
subscribes to the same detection, issues a COMMAND; the resolution event flows back
through sync into every projector's .onResolved. Same spec value, two consumers, two
jobs (dashboard-meanwhile vs domain-response). Collapsing them would smuggle write
authority into the read side.

Final shape of the Winskel arc: specs as values, detection as framework engine
inside each reader, surfacing as projector convention, correction as reactor-issued
commands, resolution as events backlinking both branches — no global anything.

### 15.5 Scope-down: imperative handlers + one helper (2026-08-12, user's call — supersedes §15.4's API)

The §13.7-grammar precedent applied ("automation designed before the manual loop ran
once"): RouteLab's real conflict-site count today is 0–2 (verdict conflict requires
field-laptop QA which doesn't exist yet; O-cell has its advisory mitigation; name
uniqueness is hub-prevented). Four new API concepts + a framework claims table to
serve ≤2 sites is abstraction ahead of recurrence — and the hooks handed back to
imperative SQL anyway (what CONFLICTED means for a table is that projector's
business); the spec only ever abstracted detection bookkeeping.

**Residue at the right size:** ONE library helper — `Lineage.concurrent(sql, a, b)`
(the flat_ids causal-incomparability test) — importable inside any handler; kills
the arrival-artifact false positive with zero new projector concepts.
**Conventions, not API:** resolution events backlink both branches; projectors
surface/select, reactors act. **§15.4 = recorded future option with an explicit
trigger:** adopt when ≥3 projectors independently hand-roll claims/concurrency
logic, or a reactor and projector need to share one detection definition —
whichever first.

### 15.6 Coda: exclusivity as registry DOCUMENTATION (2026-08-12, user's suggestion)

The one §15 benefit lost in the dissolution ("domain description") returns as a
docs-grade annotation — legal under ledger #20 because nothing at runtime reads it:

```ts
docs: {
  exclusiveWith: ["OnboardSurveyRejected_v1"],
  per: "survey",
  enforcedBy: "command invariant at the authority moment; offline bypass surfaced by onboard_surveys projector",
}
```

**Honesty guard:** `enforcedBy` is REQUIRED — documentation must state where the
exclusivity is actually enforced, or it becomes the §5.5 trap re-entering as
expectation. Pays three times, zero runtime: domain-docs app (stakeholder-visible
exclusive paths), graphviz/mermaid exports (dashed # edges beside causal arrows —
the event structure literally rendered), and it IS the input format for the
analysis-only model checker if that horizon is built. Final resting places of the
conflict arc: enforcement in commands, detection in handlers + Lineage.concurrent
(answers "were these created in causal ignorance of each other?" — ¬(a≤b) ∧ ¬(b≤a),
two flat_ids containment checks; sequences vs races), resolution as events
backlinking both branches, DESCRIPTION in the registry as words not machinery.

### 15.7 Morphisms: categorical vindication of #20, bounded to vocabulary (2026-08-12, external contribution)

An external note frames the conflict resolution in category ES: store = total history
of possibilities; projections = MORPHISMS f: E1→E2 (preserve OR collapse a conflict per
the question); configurations = poset L(E); "receptivity" = strategy accepts all
concurrent Opponent moves. **Verdict: corroboration, not new mechanism.** The core claim
IS ledger #20 in categorical language — "conflict is a property of the question" is the
position ES takes by construction; L(E)-as-poset is exactly §15.3's projector =
configuration selector. Real vindication, strengthens the docs.

**Two points are traps already refused:**
- **Asymmetric conflict (e₁ ◃ e₂) = the revocation temptation, third refusal.** Bakes
  DISABLING into structure — precisely what §5.4 dissolved and §15.1 flagged (BCM
  asymmetric ES). Their own gloss ("projection determines validity by causal order") IS
  the §11 judgment grammar; asymmetric conflict correctly DESCRIBES what our guarded
  latest/absent queries compute — it is NOT an argument to move that into the store
  (would re-couple validity to a global order the multi-writer store lacks). Vocabulary
  yes, mechanism no.
- **Game semantics = ornamental here.** "Receptivity" (accept any concurrent write, never
  reject) IS our property — a nice name for closure-completeness + total handlers. But
  the Player/Opponent apparatus models INTERACTIVE systems where outputs feed the
  environment's next moves; our projectors are pure observers (feedback is the reactor,
  which issues COMMANDS, not co-players). Keep the one word, drop the game.

**"Projectors as morphisms in TypeScript?" — no abstraction, steal two words + one law:**
a projector is already a structure-preserving map DAG→target. Only one law has cash
value: CAUSAL-ORDER PRESERVATION (a ≤ b ⟹ apply a before b) — the correctness condition
for parallel projection workers — and we get it FREE from closure-completeness (handler
for b waits for b's ancestors). The useful reframe (projector = select ∘ fold: separate
configuration-selection from state-fold) is just §15.4's .onConflict, correctly deferred
in §15.5. A typed Morphism<E,S> would be TYPE-THEATER (describes unchecked structure).
Same verdict category theory earned in the grammar doc (§13 "don't build on it"):
thinking tool + documentation frame, not API surface. Adopt "configuration" and
"receptivity" as doc vocabulary; keep causal-preservation explicit in projector docs.

**One genuine extraction:** the poset picture sharpens the REACTOR — a reconciliation
reactor is a projection whose TARGET IS THE CONFLICT PAIR {e₁,e₂} itself (reads the fork
directly, renders "pending resolution", commits to no branch). Clean articulation: most
readers commit to a branch; the reconciliation reader's whole purpose is to NOT commit
and surface the fork to a human.

### 15.8 Registry conflicts DO earn their place — for COMMANDS (2026-08-12, user's idea)

The registry-conflict idea REVIVES here for a different consumer, and the revival is
principled: **#20 killed registry conflicts because a global `#` forces one SEMANTICS
on every READER (projector/audit/dashboard each want a different answer). But a command
PRECONDITION is not a reader — it is the write boundary, which genuinely wants ONE
answer (reject/accept).** The declaration that was over-committed for projectors is
correctly-committed for commands. The one consumer for whom a single shared conflict
definition is right.

**The exact relationship (sharper than "declarative version of the precondition"):**
a conflict is `∃ concurrent e' with f(e')=f(e)` (existence claim over causally
incomparable events). A hub precondition is the SERIALIZED SPECIAL CASE — "no such e'
in MY VIEW" — where single-writer-for-the-key makes "my view" = "all history", so the
precondition IS the conflict evaluated where serialization makes the existence claim
DECIDABLE. The G-quadrant = "conflicts the hub can decide"; this makes that structural,
not coincidental.

**API — genuinely more concise:**
```ts
conflicts: { name: "CampaignNameUniqueInProject",
  among: ["QuestionnaireCampaignCreated_v1"],
  key: (e) => [e.path("project"), normalize(e.payload.name)],
  enforceable: "hub" }          // honesty marker — see guard rail

.defineCommand("CreateQuestionnaireCampaign", ...)
  .respects("CampaignNameUniqueInProject")   // GENERATES check + typed error variant
```
`.respects(name)` replaces `.require(label, Invariant, selector)` — selector IS the key
function (already in the registry); the write-API failure variant is NAMED by the
conflict, not invented per command. Removes 6 hand-written invariants + 6 bespoke error
types (the 6 G-quadrant commands; +1 O-cell). Uniqueness is a recurring uniform shape →
clears the §15.5 recurrence threshold (unlike §15.4's 0–2 sites). ADOPTABLE.

**Two load-bearing guard rails:**
1. **`enforceable` REQUIRED** (same honesty guard as §15.6's `enforcedBy`): "hub" =
   sound only at a serializing authority (G-quadrant); "local" = user-scoped/app-checkable
   (O-cell's advisory reality); a conflict with NO enforceable moment is
   documentation-only and `.respects()` on it is a TYPE ERROR — you cannot claim to
   respect a conflict no boundary can decide. Registry states the aspiration;
   `enforceable` states the reachable truth; `.respects()` binds only the latter.
2. **Projectors UNTOUCHED (user's containment, verbatim-correct):** because enforcement
   is only at "hub" and offline writers bypass any non-global authority, the projector
   STILL HANDLES ALL POSSIBLE STORES — including two concurrent same-name campaigns from
   a partition. Registry conflicts enriching commands do NOT license a projector to
   assume uniqueness. The CALM boundary drawn clean: precondition = best-effort-at-a-
   boundary; convergence guarantees nothing; reader stays total.

**Shape:** ONE declaration, THREE consumers with DIFFERENT relationships — docs read it
as description (enforceable tells the honest story), commands derive preconditions +
typed errors WHERE enforceable, projectors ignore it and stay total. None forced into
another's semantics — the property §15 violated and this respects, because commands
(boundary) and readers (view) occupy genuinely different positions where
projectors-among-themselves did not.

### 15.9 Worked refactor: CampaignNameUniqueInProject (2026-08-12, grounded in real code)

Applied §15.8 to the ACTUAL command (commands.ts:4405-4450 precondition + 4574-4581
wiring). **Discovery that strengthens the idea: the ARCHIVAL DANCE.** The real
uniqueness is not `∃ concurrent e' same key` but `∃ concurrent NON-ARCHIVED e' same
key` — the precondition hand-codes a second `archivals` filter, collects archived ids
into a Set, filters conflicts against it, counts. So live-ness (created-and-not-archived)
is PART of the conflict; a faithful abstraction MUST express "conflict only among live
entities" (not a toy). Zone uniqueness (4477-4481) has the identical dance → generalizes,
not a one-off.

**Declaration (packages/events):**
```ts
conflicts: { name: "CampaignNameUniqueInProject",
  among: ["QuestionnaireCampaignCreated"],
  key: (e) => [e.tracesTo("ProjectCreated"), normalize(e.payload.name)],
  liveWhile: { absent: "QuestionnaireCampaignArchived", backlink: "campaignCreation" },
  enforceable: "hub",
  error: { name: "CampaignNameNotUniqueError", message: "A campaign with this name already exists in this project." } }
```
**Command (packages/commands):** `.require("nameUnique", CampaignNameUniqueInProject,
selector)` → `.respects("CampaignNameUniqueInProject")`.

**`.respects()` generates from the declaration:** the `conflicting` filter (among + key's
tracesTo) AND the `archivals` filter (liveWhile) — both derived; the validation (count
live conflicts, require 0) = ONE generic engine impl for all enforceable:"hub" conflicts,
not re-coded per precondition; the selector (binds key inputs from command input by name);
the typed error into the write-API failure union.

**Three consumers on this example:** docs render "(project,name) mutually exclusive while
live, enforceable:hub" (today buried in a .validate() closure); commands — every emitter
of QuestionnaireCampaignCreated .respects() the same decl, and RenameQuestionnaireCampaign
deliberately does NOT (matching the codebase's intentional rename-skips-uniqueness — now
a VISIBLE omission not a silent one); projector reads it for NOTHING, still renders two
same-name live campaigns from a partition (enforceable:hub guarantees nothing offline).

**Ledger:** ~46 lines + wiring → ~8-line decl + one line; ×6 G-quadrant = 6 preconditions
+ 6 error types retired. `liveWhile` = the one real design piece the abstraction must
carry to be faithful. Nothing promised away offline; no projector touched.

### 15.10 Scope-down of §15.8: no `.respects()`, no `enforceable` (2026-08-12, user's call — ledger #22)

**`.respects()` inverted the right default.** A declared conflict is domain LAW —
opt-in enforcement makes skipping it a silent authorship mistake (the
forgot-witnessedBy vulnerability class). Enforcement binds AUTOMATICALLY BY EMISSION,
and relocates: from precondition-over-command-input to **ADMISSION CHECK OVER EMITTED
DRAFT EVENTS** — any draft whose tag ∈ among gets its key computed FROM THE DRAFT
(payload+backlinks = exactly the key function's inputs); boundary queries live
causally-concurrent same-key events before append. The selector dies with it. Two free
bonuses: INTRA-BATCH coverage (bulk command emitting two same-name drafts caught
pairwise — input-level invariants could miss it); the O-CELL'S ADVISORY CHECK DERIVED
(StartSurvey on-device runs the same check against local view — the classification's
hand-coded mitigation, now generated). §15.9 correction: Rename never needed a
"visible omission" — it emits Renamed ∉ among; **rename-skips-uniqueness is expressed
by the declaration's SCOPE, not an opt-out** (rename-uniqueness would be a different,
harder declaration — "current name" is a latest-judgment, non-monotone). Loud opt-OUT
escape hatch deferred until a real case exists (§15.5 precedent).

**`enforceable: "hub"` was a deployment fact mislabeled as a conflict property.** The
check is identical everywhere ("live concurrent same-key in THIS store?"); its
STRENGTH (decisive at a serializing store / advisory on-device) is determined by WHERE
THE COMMAND EXECUTES — already known from command placement. Honesty guard survives
STRONGER: **derived, not declared** — docs compute "decisive at hub (all emitters
server-executed)" / "advisory (StartSurvey on-device)" from placement; can't drift.
Residue → a LINT: conflict declared among tags NO command emits (field-capture
bypasses CommandRegistry) = zero boundary coverage, surfaced in docs/analysis instead
of silently reading as enforced.

**Final surface: the declaration alone.** Commands' text unchanged; emission triggers
the check; typed error joins every emitting command's write-API union automatically;
strength + coverage derived and documented; projectors still total. The pattern:
derive, don't declare, when derivable.
