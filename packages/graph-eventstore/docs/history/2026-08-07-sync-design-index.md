> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-07-sync-design-index.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Sync & identity design — index by big idea

**Date:** 2026-08-07
**Status:** done — index

Index. Entry point to the replication/identity/authz/PII design arc
(2026-08-03 → 2026-08-07). Read this first, then the
[supersession ledger](./2026-08-07-design-supersession-ledger.md) (what is CURRENT —
the docs record their evolution as dated revisions, so individual sections may be
superseded), then the docs themselves.

**The stack in one sentence:** *stores have keys, events have ids, witnesses bind keys
to ids, scopes are consistent cuts, and every judgment is a query.*

## The documents

| Doc | Role |
| --- | --- |
| [p2p-replication-streams-design](./2026-08-03-p2p-replication-streams-design.md) | The replication protocol (§11 = current stream model) |
| [replication-memory-demo-implementation](./2026-08-04-replication-memory-demo-implementation.md) | Tier-0 implementation plan (**predates §11/witnesses/grammar — needs a reconciliation pass before execution**) |
| [identity-authz-pii-seams](./2026-08-06-identity-authz-pii-seams.md) | Identity, the auth seams, PII/erasure (§8 = the walkthrough that hardened §2) |
| [ditto-comparison-and-hardening-roadmap](./2026-08-06-ditto-comparison-and-hardening-roadmap.md) | Positioning, hardening tiers, store identity (§4), witnesses (§5), prior-art ledger (§6), adversarial self-review (§7), convergence doctrine + trust decomposition (§8.1–8.10) |
| [syncgate-grammar](./2026-08-07-syncgate-grammar.md) | The scope algebra + the storage it compiles to (§13 = ideal schema) |
| [design-supersession-ledger](./2026-08-07-design-supersession-ledger.md) | Cross-doc "what is current" — 19 superseded ideas, survivors, patterns |
| [replication-streams-over-rpc](./2026-09-14-replication-streams-over-rpc-design.md) | **Partial re-entry (2026-09-14)** — §11's declarative streams landed on the EXISTING RPC transport; see [the note below](#partial-re-entry-streams-over-rpc-2026-09-14) |

## The ten big ideas, and where each lives

### 1. Content-addressed convergence *(the foundation — doctrine RESTATED 2026-08-07)*

Event id = hash of content; identical facts ARE the same event; the DAG is a
Merkle-CRDT. No version vectors, no conflict resolution, no minting authority.
**Three convergence modes** (hardening §8.1): spontaneous co-witnessing of observation
events essentially NEVER fires (millisecond `occurredAt` = de facto nonce); ENGINEERED
convergence is real (deterministic preimages — imports, replica backfills,
`$StoreAnnounced`); duplication idempotence is the constant workhorse. Corrected
doctrine: *determinism dedups, duplication is harmless.* A tag CHOOSES its regime via
preimage discipline (git blobs-vs-commits).

- Root: `event-sourcing-distilled.md` (repo root); replication doc §2 (linear log vs
  DAG), §4 ("why no bitfield")
- Doctrine restatement: hardening §8.1; origin-in-id FINAL verdict §8.2 ("spares only
  the convergence that never happens, kills the one that does"); where a store
  backlink IS meaningful: §8.3 (six instrument domains — the test: "same bytes from a
  different store = a different fact?")
- Prior art: hardening §6 (Merkle-CRDTs — imported)
- Amendment: PII salts are a SANCTIONED nonce exception — identity doc §8, law 4

### 2. Closure = unit of meaning = unit of sync

An event's ancestor-closure makes it semantically complete → it is also the transfer
unit, the scope unit, the authz unit. One graph as domain model + replication structure
+ authz database (+ witness sidecar for the fourth role it structurally cannot play).

- Replication doc §4.1 (staging/closure-completeness)
- Hardening §6 (the composition claim: "unit of sync is unit of meaning"), §7 (the
  adversarial pass that NARROWED the claim — read both)

### 3. Everything is a pull

Unidirectional `ReplicationStream`s over a multiplexed connection; "push" dissolved
into the peer's standing policy to pull; per-scope streams with own stats, priority,
lifecycle; termination locally observable.

- Replication doc §11 (CURRENT — supersedes §3's symmetric session; §4's messages
  carry over per-stream), §4.2/§4.3 (adversarial findings + diagrams, still valid)

### 4. The store is the principal — and its identity is an event

Keypair-bearing STORES sync (not devices, not users; partitioning is an app choice).
`$StoreAnnounced` with deterministic epoch-pinned id makes identity replicable,
co-witnessable, bootstrap-free. Enrollment = domain events + gate queries; "the store
is the IAM for stores."

- Hardening §4 (whole arc: cert/TTL revisit → store grain → §4.7 StoreEnrolled
  dissolution → §4.8 `$StoreAnnounced` + lobby scope + self-lineage floor + IAM
  absorption)
- **§8.4: the binding event was already in the registry** — add
  `store: "$StoreAnnounced"` to `UserLoggedInOnDevice` (supersedes the invented
  `FieldWorkspaceProvisioned`; buys the rung-3 `userFor(peer)` lineage query)
- §8.5: identity distribution is a dial — closure-carriage (floor) → lobby (minimal
  scope) → directory (maximal scope), one pull mechanism
- Identity doc §3 (seams keyed by event ids), §6 (store identity & provenance)

### 5. Witnesses — credibility as a plane, not a class

Every store signs what it originates (detached `Witness {event, by, sig}`, sets
accumulate). No elevated tags; authority-dependence is a property of the QUESTION →
discerning queries. LAW: `witnessedBy` lives in DECISION queries only, never served
scopes (witnessed sets are not down-sets).

- Hardening §5 (5.1 granular sessions; 5.2 ingress interim; 5.3→5.4→5.5 the
  supersession chain ending at witnesses + discerning queries)
- The law: supersession ledger, "Reconciliation law"
- **Read with §8.8**: witnesses attest CUSTODY, never truth — witness counts are never
  fact-corroboration (that's sources — idea 10)

### 6. The scope grammar — scopes are consistent cuts

Down-set algebra: `Seed / Descend⇈_L / Ascend⇊_L / ∪ ∩ \ / κ`. One law
(closure-soundness = the consistent-cut condition, Chandy-Lamport). Heyting exclusion —
"everything except X" is inexpressible by construction. Label restriction is a security
primitive.

- Grammar doc §1–4 (algebra + law), §8 (worked examples on real registry vocabulary),
  §9 (formal antecedents), §10 (TypeScript tiers), plain-language intro for
  non-mathematical readers

### 7. The three orthogonal control planes

DISCLOSURE (gate: what leaves) · INTELLIGIBILITY (keys: who can read what already
left) · CREDIBILITY (witnesses: what testimony counts). Non-substitutable. Since
disclosure is ONE-TIME under replication, all fine-grained/retroactive control lives in
the key plane.

- Identity doc §4 (gate-vs-keys, scenarios, `AuthStack<P>`)
- Hardening §5.5 addendum (the full plane table incl. witnesses), §7.2 (the inversion:
  fine-grained authz-at-a-distance is a category error under replication — for
  everyone)
- Grammar doc §11 (Exclude = forward disclosure only)

### 8. PII & erasure

Commitments in-hash; values + salts in a shreddable sidecar; erasure = key destruction
(reaches offline replicas) — "eventual consistency with a deadline." Now an OPERATION
of the PayloadCipher/KeyAuthority layers, not standalone machinery.

- Identity doc §2 (the mechanism — read WITH ledger #11), §8 (the respondent-erasure
  walkthrough: five laws — subject anchor, wrapped-key sidecar, salts-die-with-
  ciphertext, sanctioned nonce, PII-out-of-predicates — two operational requirements,
  the honest boundary)

### 9. Replicated plane vs local plane

Everything not in the hash preimage (closure/`flat_ids`, bitmaps, stats, seqs,
provenance, projections, wrapped keys, witnesses' storage) is a PROJECTION OF THE LOG:
rebuildable by replay, freely redesignable, zero wire impact. One resolution serves
storage migration, self-tuning, AND GDPR-erasure of derived data: drop, replay, done.

- Grammar doc §13 (ideal schema, design space, bitmaps, stats-first — §13.7 scope-down)
- Identity doc §6 (`receivedFrom` local-only), §8 (projections = plaintext zone,
  drop+replay)

### 10. Trust decomposed — sources, signatures, silence *(the §8 arc, 2026-08-07)*

Three attacks, three mechanisms, one owner of every threshold:
**sources corroborate facts** (independent EVENTS combined by domain queries — "evacuate
at 2" counts events, never signatures); **witnesses attest custody** (threshold
attestation at k=f+1 vs forging authorities — NOT BFT: content addressing dissolved the
consensus problem; quorum pays only when the authority is not-singular / not-yours /
not-safe — RouteLab stays k=1); **gossip detects silencing** (multi-homing = topology
policy over existing streams, f+1 independent homes vs f silencers; signed Heads only
for provability; cut-vertex topologies undetectable by construction). The domain owns
every sentence containing "enough" (graduated trust, escalation rules, recorded
overrides as domain events); the read surface (`witnessesOf`, `witnessedBy(policy)`,
witness-arrival notifications) is the bridge.

- Hardening §8.6 (domain owns trust; three strata; witness-arrival dirties projections),
  §8.7 (the flood night — worked example incl. postmortem-as-queries), §8.8 (the
  CORRECTION: witness quorum is not corroboration — read 8.7 only with 8.8), §8.9
  (threat-model test + threshold-attestation-not-BFT + the withholding gap), §8.10
  (gossip ladder L0/L1/L2)
- Witness-count taxonomy (§8.8): BFT config / durability receipt (= the Tier-1 eviction
  "hub-acknowledged" precondition) / custody-as-domain-fact / fact-corroboration NEVER

### 11. The method *(what produced 1–10)*

Mechanism uniform and small; every decision pushed to a query written by whoever bears
it; framework nouns dissolved into domain nouns; every invention shape-tested against
a shipped system before keeping — and seven design-generation corrections driven by
user pushback at each drift point (see the §8.7→8.8 sources-vs-signatures catch for the
canonical example).

- Hardening §6 (prior-art ledger: imported / parallel / novel / rejected)
- Supersession ledger (the rows + the three-form pattern)

## Reading orders

- **New to the arc:** this index → supersession ledger → grammar doc plain intro →
  replication §11 → hardening §5.5 → hardening §8.1 (convergence, honestly) → identity
  §8.
- **About to implement Tier 0:** implementation plan + its needed reconciliation pass
  (split Task 5 per replication §11; witness table + `received_from` columns; witness
  wire slot decision; gate scoped to `Seed`+`tracesTo` only).
- **Auditing security posture:** identity §4 → hardening §5.2/§5.5 → grammar §3/§8
  examples 4–5 → identity §8 honest boundary → hardening §8.8–8.10 (sources vs
  signatures; threshold attestation not BFT; the withholding gap and its gossip
  answer).
- **Evaluating trust/quorum for a new domain:** hardening §8.9's discriminating test
  (authority not-singular / not-yours / not-safe) → §8.6 strata → §8.7+8.8 together.

## Open items (as of 2026-08-07, post-§8)

Design: eviction (order-dual of granting — grammar is ~80% of it; the hub WITNESS is
the "hub-acknowledged" durability precondition, §8.8) · blob sidecar · key rotation
events · PayloadCipher/KeyAuthority concrete protocol (identity §8 laws 1–2 are the
start) · witness wire slot · `witnessedBy(policy)` threshold generalization (§8.5) ·
withholding/frontier-gossip monitor (L0 = observability query over `sync_peer_frontier`;
L1 signed Heads deferred until provability is needed, §8.10). Execution:
implementation-plan reconciliation pass → Tier 0 → hardening Tier 1 (property-based
convergence suite first). Domain (both one-line, cheapest pre-production): strip
email/name from `UserAccountCreated` (identity §1) · add `store: "$StoreAnnounced"`
backlink to `UserLoggedInOnDevice` (hardening §8.4).

---

## STATUS: DEFERRED IN FAVOR OF PRODUCT WORK (2026-08-12)

Decision: return to RouteLab features/fixes. The sync/identity/trust arc pauses with
content-addressed event ids landed (c666533e, 82bc3759, a2547981) — the one change
whose cost grew daily. Everything else is ADDITIVE (witnesses = sidecar; streams =
transport swap; grammar = compiles to existing indexes; provenance = local column):
nothing deferred poisons data collected meanwhile. Old SyncRpc stack remains in
service (superseded on paper, functional in practice).

**Carve-out — ride the next natural migration window (cost grows with data volume):**
1. strip email/name from UserAccountCreated (hash preimage)
2. store backlink on UserLoggedInOnDevice (hash preimage)
3. keypair-derived storeId at store creation (every UUID store minted today = an
   identity cutover later)

**Re-entry triggers:** a feature needing what the old stack can't do (field-laptop
hub, device↔device, per-store revocation) · field sync-reliability pain · the
Jazz/fork decision resurfacing. First move on re-entry: Tier 0 of the
[implementation plan](./2026-08-04-replication-memory-demo-implementation.md),
definition of done = the two-store property-based convergence test.

---

## PARTIAL RE-ENTRY: STREAMS OVER RPC (2026-09-14)

[2026-09-14-replication-streams-over-rpc-design.md](./2026-09-14-replication-streams-over-rpc-design.md)
takes **idea 3 ("everything is a pull") and idea 2 (closure = unit of sync)** and lands them on the
**existing RPC transport**, without the protocol. The re-entry trigger was product-side rather than
one of the three listed above: the observer's imperative fetch/replicate sequencing had become the
obstacle — network work welded into event-store *construction*, survey entry hand-ordering a
replication prologue, and no declarative or live inbound path at all.

**Taken:** declarative parameterized unidirectional scopes; `filterKey` as the canonical scope hash
(same derivation); the Level-1 frontier, scaled to a per-stream watermark; closure as the
correctness condition — **in both directions** (pull closes over ancestors *you* lack, push over
ancestors *the hub* lacks); a `RemoteSource` port as the seam a connection-based implementation
slots into without touching a descriptor.

**Not taken:** the six-message wire protocol, the connection/mux layer, peer symmetry, store
identity, witnesses, the full grammar. Crucially, **hub→device pull is impossible on this
substrate** — no inbound path to a phone behind NAT — so outbound stays push. §11's "everything is a
pull" does not survive the transport; that asymmetry is what keeps this a stepping stone.

**Deviation worth noting:** push became *intentional* (ODK-like — user-directed sync, per-tier
settings, an age-deadline floor) rather than the standing hub-side pull §11 imagines. That is a
product decision about field bandwidth and FR agency, not a protocol compromise, and it survives a
later transport swap.

**Carve-outs (§7 of that doc) still hold**, and one of them moved: `UserLoggedInOnDevice` gets
`occurredAt` pinned to the auth session's issue time, making it converge under content addressing —
which is the cheap half of carve-out 2 and fixes GPS tracking-session fragmentation independently.

---

## REFRAME: THIS CORPUS IS "PROBLEM A" ONLY (2026-08-19)

[2026-08-19-read-fabric-sync-engines.md](./2026-08-19-read-fabric-sync-engines.md)
splits synchronization into two problems this index had carried under one word:
**Problem A — chronicle ingestion** (mobile → hub; multi-writer, causal,
trust-laden — everything in this index) and **Problem B — state fan-out**
(hub → client; single-writer, commodity — PowerSync/Electric + pg_trickle
stream tables). The deferral above concerns Problem A only; Problem B proceeds
independently on commodity engines and does not touch this corpus. Consequence
for re-entry: ReplicationStreams' scope narrows to the write/authoring path
(the cone a device needs to author events) — read-side scoping moved to
shapes/buckets, which are the same declarative-scope concept minus causal
closure.
