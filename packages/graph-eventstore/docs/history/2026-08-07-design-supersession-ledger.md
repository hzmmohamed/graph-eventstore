> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-07-design-supersession-ledger.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Design supersession ledger — what is CURRENT across the sync/identity/grammar docs

**Date:** 2026-08-07
**Status:** done — index

Index. The four design docs record their evolution as dated revisions; this
ledger is the cross-doc answer to "what is the current design?" — every superseded idea,
what replaced it, and what survives of it. Companion:
[sync-design-index](./2026-08-07-sync-design-index.md) organizes the same docs by BIG
IDEA (entry point for new readers).
**Docs indexed:**
[replication](./2026-08-03-p2p-replication-streams-design.md) ·
[implementation plan](./2026-08-04-replication-memory-demo-implementation.md) ·
[identity/PII](./2026-08-06-identity-authz-pii-seams.md) ·
[Ditto/hardening](./2026-08-06-ditto-comparison-and-hardening-roadmap.md) ·
[gate grammar](./2026-08-07-syncgate-grammar.md)

## The ledger

| # | Superseded idea | Superseded by | What survives | Recorded |
| --- | --- | --- | --- | --- |
| 1 | `EventChain` (persisted chainId, dedup) | replication unit = event; atomicity = command; consistency = closure | `DraftEventChain` builder | repl §4.1 |
| 2 | `SyncRpc`/`Sender`/`Fetcher` split | `ReplicationStream`s over `Socket` | wire schemas reused verbatim | repl §1–3 |
| 3 | Symmetric `ReplicationSession` — braided fibers, two-phase `Bye(DRAINED)`, `Hello` scope/mode intersection, one-socket-one-scope | UNIDIRECTIONAL streams over a multiplexed connection; "push" dissolved into standing pulls | all §4.1–4.2 adversarial findings, applied per-stream | repl §11 |
| 4 | Device-cert/TTL sketch | enrollment-as-events + `T_identity` verifier staleness | issuance/verification split (Ditto-validated) | hard §4 |
| 5 | DEVICE as sync grain | STORE grain (keypair at creation; partitioning is an app choice) | device as domain diagnostics (`UserLoggedInOnDevice`) | hard §4 |
| 6 | `StoreEnrolled` framework event | store.identity + domain binding event + gate query | — (the dissolution IS the design) | hard §4.7 |
| 7 | Store-key payload weaving / symbol annotations | `$StoreAnnounced` system event + backlink; deterministic epoch-pinned id | schema-mechanics verification (path-not-taken record) | hard §4.8 |
| 8 | In-hash `mintedBy` (elevated tag id-recipe, ladder rung 4) | universal detached signing → WITNESSES | one-sided-proof analysis; possession-vs-authority split; propagation-decouples-from-trust | hard §5.3→5.4 |
| 9 | Settlement gating + `elevated: true` registry marker + `AttestationPolicy` layer | discerning queries — `witnessedBy` predicate at the point of trust | staging machinery unchanged (parents only — see reconciliation law below) | hard §5.4→5.5 |
| 10 | Trust-by-route ingress as THE enforcement | demoted: pre-signature interim / optional hygiene | it IS Tier-0 reality until signatures ship | hard §5.2, 5.5 |
| 11 | **Crypto-shredding as a STANDALONE mechanism** | `PayloadCipher` (ciphertext sidecar = the intelligibility layer) + unified `KeyAuthority` key-event lifecycle — ONE event-borne key vocabulary for store identity, minter authority, payload epochs; erasure = an OPERATION of the cipher layer (destroy the epoch key) | commitments-in-hash (identity stability — integrity machinery, not key machinery); `piiSubject` backlink; "erasure = eventual consistency with a deadline" (key-cache TTL < statutory deadline) | identity §2 + this ledger |
| 12 | `flat_ids`/`backlink_paths` as the grammar's compilation TARGET | closure/edges/generation-numbers schema (two-layer engine) | as the CURRENT implementation until a migration is scheduled | gram §5 vs §13 |
| 13 | Adaptive three-tier self-tuning engine | stats-first, manual registry pins | stats collection (append-time counters); tier 2 as recorded future option | gram §13.6→13.7 |
| 14 | Closure-soundness as OUR novel law | imported: CONSISTENT CUTS (Chandy-Lamport/Mattern) | the new APPLICATION — cuts as capability grants | gram §9 |
| 15 | "One graph, four roles" slogan | three roles + witness sidecar + derived structures (keys, projectors) | the narrowed composition claim | hard §7 |
| 16 | Rejected-by-shape-test (never adopted): accumulated hop-paths, Logto/OAuth M2M, @effect/rpc for sync, X.509 distribution, version vectors + LWW, live mesh, threshold KMS, dedicated epidemic-gossip protocol | — | each has its named legitimate home elsewhere | hard §4.5, §6, §8.10; repl §5.1, appendix |
| 17 | `FieldWorkspaceProvisioned` (invented binding event, §4.8's RouteLab example) | `store: "$StoreAnnounced"` backlink on the EXISTING `UserLoggedInOnDevice` — the domain already owned the binding noun | the binding-event pattern itself (front-desk `ReceptionWorkstationBound` stays valid for domains lacking a login noun) | hard §8.4 |
| 18 | Witness counts as CORROBORATION (§8.6's escalation sketch, §8.7's "corroborated 1/2" dashboard) | sources-vs-signatures decomposition: domain counts SOURCES (independent events); witness quorum = threshold attestation (k=f+1 vs forging authorities, threat-model config; NOT BFT — content addressing dissolved the consensus problem); two orthogonal dashboard indicators | §8.5's quorum machinery intact (hub-compromise resilience was its legitimate motivation); NEW job found: hub witness = the Tier-1 eviction "hub-acknowledged" durability receipt | hard §8.8–8.9 |
| 19 | "Independent minds agree" as the convergence story | three-mode doctrine: spontaneous co-witnessing ~never fires (ms `occurredAt` = de facto nonce); ENGINEERED convergence (deterministic preimages) + duplication idempotence are the real modes | the convergence theorem itself, honestly scoped; preimage discipline named as the per-tag regime knob; origin-in-id finally rejected ("spares only the convergence that never happens, kills the one that does") | hard §8.1–8.2 |
| 20 | `registry.exclusive()` conflict declarations + `exclusivity_claims` engine + `onConflict` policies (hard §15–15.2) | conflict handling stays in PROJECTORS/readers (user's call): conflict is a property of the QUESTION (audit reader wants both branches; status reader wants one) — a registry-global `#` forces one answer on all askers, the #9 objection verbatim; Winskel correctly LOCATED: the store IS the event structure (contains all branches — `#` never excludes from E, only from configurations); a projector IS a configuration selector | the ≤/configurations correspondence (store = unfolding); the CONCURRENCY TEST as the correct detection predicate (flat_ids incomparability — kills arrival-order transient false positives in today's projectors); resolution-event-backlinks-both-branches pattern; key-function as the SHAPE of detection queries; bookkeeping-vs-physics resolution guidance; model checking demoted to analysis-only artifact (no runtime) | hard §15.3 |
| 21 | Conflict-spec projector API (`conflictSpec` + `.conflicts`/`.onConflict`/`.onResolved` + framework claims table, hard §15.4) | imperative logic in each handler + ONE library helper `Lineage.concurrent(a,b)` (the flat_ids causal test — the only subtle reusable piece); §13.7-grammar precedent: automation before the manual loop ran once (0–2 real sites today) | resolution-backlinks-both + projector-surfaces/reactor-acts as CONVENTIONS; §15.4 API = recorded future option, trigger = ≥3 projectors hand-rolling claims logic or shared projector/reactor detection | hard §15.5 |
| 22 | `.respects()` opt-in + `enforceable:"hub"` marker (hard §15.8–15.9) | enforcement AUTO-BINDS BY EMISSION as an admission check over emitted DRAFT events (key computed from the draft; selector dies; intra-batch pairwise; O-cell advisory check derived free); strength (decisive/advisory) DERIVED from command placement, not declared — honesty guard survives as computation (can't drift) + a lint for zero-boundary-coverage conflicts | the conflict declaration itself (§15.8's core stands: one decl — docs describe / boundary enforces / projectors total); rename-skips-uniqueness re-explained as declaration SCOPE not opt-out; loud opt-out deferred until a real case | hard §15.10 |

## The eviction boundary (refinement of #11 — do NOT conflate)

Eviction does NOT supersede crypto-shredding; they are orthogonal and both needed:

- **Eviction** = LOCAL: this store drops bytes it holds. Cannot reach an offline phone
  that already replicated the data.
- **Erasure** = GLOBAL: all copies everywhere become unreadable — key destruction makes
  ciphertext already sitting on unreachable devices permanently dark.
- Relationship: **erasure = key destruction (global unreadability) + eviction (local
  hygiene, optional)**.

Also noted for the eviction design when it happens: eviction is the ORDER-DUAL of
granting — local closure-soundness permits evicting only UP-SETS (a subtree and
everything below, never an ancestor of something kept). The grammar doc is ~80% of the
eviction design already.

## Reconciliation law (surfaced by the recap, stated here so it is not lost)

**`witnessedBy` never appears in a SERVED scope.** Witnessed sets are not down-sets (a
witness on an event implies nothing about its ancestors), so `scope ∩ witnessed` violates
closure-soundness (gram §3). `witnessedBy` lives exclusively inside DECISION queries (the
gate deciding which grants exist, hardening §5.5). Adding `WitnessedBy` as a scope
operator would break replication — the separation is a law, not a style choice.

## The pattern behind the ledger

Nearly every row is the same move, in one of three forms:

1. **Special mechanism → uniform mechanism + query/policy at the consumer** (#1, 3, 6, 7,
   8, 9, 11, 13).
2. **Framework noun → domain noun + framework vocabulary (keys, event-ids)** (#4, 5, 6, 7).
3. **Claimed-novel → imported-with-new-application** (#14, and the hardening §6 ledger
   generally).

The design's stable core after all supersessions: *stores have keys, events have ids,
witnesses bind keys to ids, scopes are consistent cuts, and every judgment is a query.*
