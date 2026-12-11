<!-- Saved verbatim from the review thread "Review R1-B: technical soundness (adversarial)" (T3 delegate task ca55fcca-826f-48e8-9696-b784ebf9c8e6). The thread's final message summarised and pointed to this file; the file's full text follows unchanged. -->

# Round 1, reviewer B: technical soundness (adversarial)

Checkout: `/home/hfahmi/work/oss/graph-eventstore`, branch `plan/integration` at `3a27a08`. Read only.
Code references are to `packages/graph-eventstore/src/`. "CONFIRMED" means traced in the text or the code;
"PLAUSIBLE" means reasoned but not traced end to end.

Counts: 3 blockers, 13 majors, 7 minors (23 findings). The list runs from most to least severe.

---

## Blockers

### B-01. "Events are facts" makes write authorization enforced only on the client — blocker — CONFIRMED

- **Mechanism:** authorization at command time, sync never re-authorizes (decision 1).
- **Where:** `docs/decisions/2026-12-identity-and-access.md` item 1 ("never re-authorizes stored events as if they
  were commands"); `docs/architecture/authorization.md:34` (the decided banner), `:357` ("A device cannot prove it
  and is therefore a predictor, not an authority"), `:695` ("The authority re-checks on receipt with an 'as of'
  rule"), `:742` (`authorizeChain`: "the tag's `append` permission against its parents"), `:774` (`asOf:
  "RECEIPT"`); `docs/architecture/authentication.md` I05 ("a sync submission whose actor backlink is not the caller
  is refused").
- **Failure:** the decision keeps only authentication (device key, actor equals caller) on the hub. A field
  researcher with a valid device key runs a modified client, or simply calls `SubmitBatch` by hand, and submits
  `ProjectArchived { actor: self }`, `MembershipGranted { holder: self, role: ADMIN }` or any other act, backlinked
  to real parents. The hub checks that the actor is the caller, re-hashes, finds the parents and inserts. No
  permission is evaluated anywhere the attacker does not control. The documents disagree with each other on
  this: authorization §4.5 and §5.5 call the device a predictor and the hub the authority that re-checks, while
  the decision and the banner say the opposite. The "request event" escape hatch only helps honest clients.
- **Fix:** keep the decision for *observations and request events*, and say that only those are "facts".
  For every tag with an `append` permission, the hub evaluates that permission on receipt against its own
  relation index, as of a declared rule (`OCCURRED` with a lateness bound measured against the hub's receipt
  time, or `RECEIPT`). An act that fails is refused or turned into a quarantined request, never inserted as a
  fact. Rewrite authorization §5.5, §5.7 and §5.8 and the decision record so they say the same thing.

### B-02. A revocation pruned from a device brings the grant back to life — blocker (with B-01) — CONFIRMED

- **Mechanism:** the relation index is insert-only, liveness is an anti-join, and synced leaf events can be
  deleted.
- **Where:** `authorization.md:322` ("Liveness is not a column; it is an anti-join with
  `relation_revocations`"), `:640` (the `NOT EXISTS` check); `EventDeletion.ts:6-15` ("A replicated event may go
  (the hub holds it), and so may a synced one"; the only refusal is `HAS_DESCENDANTS`);
  `dynamic-placement.md` §4.3 (a replica evicts "leaves first"); storage-classes `device: { keepSynced }`.
- **Failure:** `MembershipRemoved` backlinks the grant, and nothing backlinks it, so it is a leaf. The phone's
  retention job deletes synced leaves older than 14 days. After that, the phone's relation index has the edge and
  no revocation row, so the anti-join reports the grant as live. Under decision 1 the phone's command-time check
  *is* the authorization, so the removed member acts again and the hub accepts the result as a fact. The same
  thing happens to any requirement phrased as "unless a later event backlinks X" (DeviceReturned, CaseResolved),
  on a device or on an evicted replica.
- **Fix:** add a trait, `negates` (or `revoker`), derived from the relation declarations and from any requirement
  that contains a `not`/"no later event" leaf. Events with it are never pruned or evicted while their target is
  held. Alternatively, record revocation in the relation index as a tombstone that outlives deletion of the
  event. Add a law: deleting any deletable set never turns a refused check into an allowed one.

### B-03. Personal data in ordinary payloads can never be erased, and the id format freezes at publication — blocker for a public rebuild — CONFIRMED

- **Mechanism:** erasure versus immutability.
- **Where:** `EventHash.ts:143-168` (preimage: tag, payload, `occurredAt`, backlinks; no salt);
  `EventDeletion.ts:6-10` (no deletion while there are descendants); `authentication.md:324` ("cannot be erased
  from an immutable log"), `:384` and `:1098` (shredding deferred); `blob-storage.md:1107` ("shredding of
  ordinary payload fields" out of scope); `dynamic-placement.md:482` (a two-level hash is "a one-way door, not
  worth opening").
- **Failure:** two separate holes.
  1. *Deletion is impossible where it matters.* `UserAccountCreated` and every event that holds a name has
     descendants, so `deleteEvents` refuses with `HAS_DESCENDANTS`.
  2. *Deleting a body does not erase it.* Suppose the payload is dropped and the id is kept as a stub or known id.
     The id is an unsalted SHA-256 of low-entropy content: the tag, a JSON payload such as `{"name":"Ahmed
     Ali"}`, a millisecond time that is usually recoverable from neighbouring events, and the backlinks, which
     are known. A dictionary over plausible names recovers the "erased" value from the id, which every copy,
     backup and descendant keeps forever.

  Retrofitting is closed too. Shredding needs per-field commitments, salted and in the preimage, and a revision
  cannot rewrite stored bytes. So every tag published with plain personal fields stays un-erasable.
- **Fix:** before the first public release, decide the personal-field type: `Personal.field` encodes as a salted
  commitment in the payload, with the value and salt in a shreddable sidecar keyed by subject. Require it, by a
  `seal()` lint, for any field annotated personal. Then the preimage needs no change, but the decision cannot
  wait for "later". Also state that stubs and known ids of erased events keep only ids whose preimages carry no
  low-entropy personal content.

---

## Majors

### B-04. Field-level visibility cannot hold on sync, because re-hashing needs the full encoded payload — major — CONFIRMED

- **Where:** `authorization.md:724` (C26 "applied where payloads are decoded"); module-map
  `06-sync.md:127` ("the exact encoded payload the id was hashed from travels as-is, so the receiver can
  re-hash it"), `:221` (`fetchEvent` serves `node.encodedPayload`).
- **Failure:** a teammate may read `PersonHired` but not its `address` field. The device's selection includes
  the event, so the hub sends the encoded payload, address included, because the device must re-hash it. The
  field is hidden in the dashboard and present on the phone. The same leak covers blob hashes in hidden fields
  (see B-05).
- **Fix:** a field hidden from some readers must be a commitment in the payload (the B-03 type), with the value
  in a sidecar the gate filters. Otherwise the policy lint refuses field-level rules on fields that travel in
  clear.

### B-05. "The event is the permission" lets anyone who knows a blob hash read the bytes — major — CONFIRMED

- **Where:** `blob-storage.md:53-54`, `:175` ("A hash is not a capability"), `:686-695` (§8.1: reading through
  any referencing event; "Writes are authorised at command time … staging bytes grants nothing; the command that
  references them is what is checked"), `:637` (send side only restricts *bytes*).
- **Failure:** tenant A uploads `contract.pdf` with hash H. An attacker in tenant B learns H: from a payload they
  could read in a shared project, from a hidden field (B-04), or by guessing a low-entropy form. The attacker runs
  any command they are allowed in B that has a blob field, passing `{hash: H, size, type}`. The command
  authorizes B's act, not possession of H. The rule "the origin holds" is satisfied because the hub holds H. The
  attacker's event now references H, so `GET /blobs/<their event>/<path>` serves A's bytes. Offline, a device
  submits the event as a "fact" (B-01) and the result is the same. Dedup "never an oracle" protects the upload
  question but not this path.
- **Fix:** a reference must carry proof of possession. Accept a blob reference in a command or a synced event
  only if the actor or device staged that hash, or could read an existing event that references it, at command
  time. Record the stager in the reference index. Alternatively, key blob addresses per tenant
  (`HMAC(tenantKey, bytes)`), which also removes cross-tenant dedup.

### B-06. Shape activation across units misses events appended before the shape was watched — major — PLAUSIBLE

- **Where:** `dynamic-placement.md:302` ("Past events need no re-registration … a new key's frontier starts at
  'now'; the history a command reads is found through the lineage index"), §3.1 (accept iff
  `frontier[k] = F_k`), §4 (history is read from a replica).
- **Failure:** "terminal name unique in network n". `TerminalDocumented{name:"Giza"}` commits at owner U while
  no shape is watched, so it is not registered and U's `frontier[k]` stays ⊥. The command's replica lags and has
  not applied it. The shape is activated. The command reads the replica (no Giza), pins
  `(TerminalDocumented, n, name=Giza)` at ⊥, and U compares ⊥ = ⊥ and accepts. The result is a duplicate. In one
  Postgres the fallback to the exclusive lock and one snapshot hide this; across units nothing does. The same
  hole opens when §3.5 refinement adds a new equality key.
- **Fix:** activating a shape at a unit sets `frontier[k]` for every key of that shape, lazily, to the unit's
  current log position, not ⊥. A context is accepted only if its replica's applied position for the source is at
  or beyond the activation position. Add the interleaving as a test for P05 and P06.

### B-07. Registration keys come from the stored payload, but requirements read the upcast payload — major — PLAUSIBLE

- **Where:** `dynamic-placement.md` §3.5 (`K(e)` gains `(T, a, name = e.payload.name)`), §5.6 ("upcasts are a
  read-time matter and safe. Watch shapes are not"); `docs/decisions/2026-12-contract-rules.md` rule 4 (reads
  decode with `revisePayload` upcasts); module-map `01-definitions.md:140`.
- **Failure:** revision 2 renames `title` to `name`, with an upcast. A phone on the old build appends
  `TerminalDocumented{title:"Giza"}` (revision 1), which is legal because it decodes. The owner derives the
  registration key from the encoded payload and finds no `name`. A command on the new build pins
  `name="Giza"`, the key differs, and the check passes: a duplicate. The requirement itself, which reads the
  upcast payload, would have seen the clash.
- **Fix:** derive refined keys from the decoded payload at the latest revision, the same value the predicate
  reads. Make a revision that touches a refined field a shape-version bump, which brings in the §3.6 barrier.

### B-08. Read-your-writes by commit token hangs when the replica's feed filters out the event — major — CONFIRMED

- **Where:** `dynamic-placement.md:325` (feeds apply "the leaf's predicate and window filter inside the feed"),
  `:391-392` (keep the token's events whose *keys* meet the query's keys; "waits until it holds the id").
- **Failure:** a command emits `CaseResolved{outcome:"DONE"}`, and its token names that id with anchors only, no
  payload. A replica serves `Filter.tag("CaseResolved").tracesTo(pkg).where(outcome !== "DUPLICATE")` and so
  on. The keys match, so the read waits for the id. If the replica's feed applies a predicate that excludes the
  event, the replica never holds it and the read blocks until the freshness timeout. The same happens when the
  token's event is pruned, erased, or not receivable under the reader's standing.
- **Fix:** define the wait by positions, not by id presence. The token carries the source position per key, and
  the replica waits until its per-key cursor for that source has passed it. Feeds send watermarks past filtered
  events, which the conflation design already requires. Keep the id check as a fast path only.

### B-09. Folds called "order-independent by construction" are not: an upsert that arrives before its row is created is lost — major — CONFIRMED

- **Where:** `projector/Intent.ts:66-69` (an upsert without `insert` "never creates a row (on a missing row it is
  a miss, counted by the emitter)"); `projector/internal/ModelTable.ts:9-10`; `Emit.ts:515` (`missed` is counted,
  not retried); rebuild todos V04 (`:1301`, `"by-construction"` = handlers return only Upsert, Delta and stamped
  Delete, and read no lookup); `dynamic-placement.md` §4.5 (replicas apply "*a* linear extension").
- **Failure:** the row is keyed by `survey`. `SurveyStarted` creates it with `insert`, and `SurveyNoteAdded`
  upserts `note` on the same key. The note's event backlinks the assignment, not `SurveyStarted`, so no causal
  order relates them. In one linear extension the note arrives first, misses and is dropped. In the other it
  lands. Two replicas disagree, while V04 classifies the fold as order-independent by construction and skips
  it. Insert-only columns have the same flaw: the first `insert` to arrive wins, not the lowest stamp.
- **Fix:** either buffer misses (park the upsert until the row exists, like a pending chain), or let an upsert
  create a shadow row that a later `insert` completes, with insert-only columns resolved by minimum stamp. Mark a
  fold "by construction" only if every non-creating intent's event has the creating event in its closure (a
  registry-level check), otherwise "searched".

### B-10. `tracesTo` ignores the backlink role, so requirements and conflict keys over-match once actor backlinks exist — major — CONFIRMED

- **Where:** `FilterMatch.ts:58-77` (lineage = "every ancestor named … must be present" in `ancestors`;
  backlink key names are discarded); PG `(tag, ancestor)` GIN; `target-api.md:153-163`
  (`.tracesTo(issue)`, role-free); decision 4 (role-named actor backlinks on every act);
  `authorization.md` §1 item 3 ("the admin who created a designation is in its closure too").
- **Failure:** the requirement "a courier has at most one open shift" is
  `Filter.tag("ShiftStarted").tracesTo(courier)`. Dispatcher D, who is also a courier, starts shifts for two
  other couriers, and D's account is in those events' closure through the actor backlink. D's own `StartShift`
  sees two open shifts and is refused. The converse: a context pins `(ShiftStarted, D)` and conflicts with every
  shift D dispatched. Decision 4 makes this worse for every act.
- **Fix:** give lineage leaves a path: `tracesTo(courier, { via: "courier" })`, matched on `backlink_paths`,
  which PG, KV and memory already store (SQLite needs it, see authorization §4.3). Make conflict keys
  `(T, path, a)`. Keep path-free `tracesTo` only as an explicit `anyRole`.

### B-11. A device can backdate `occurredAt` to beat device unpairing and grant revocation — major — CONFIRMED

- **Where:** `authentication.md:247-248` (attestation "verifies it against the pairing that was live at the
  event's occurrence time"); `authorization.md:774` (`asOf: "OCCURRED"` with a maximum lateness);
  `EventHash.ts` (`occurredAt` is chosen by the writer and is part of the id).
- **Failure:** a phone is unpaired at time T. Its holder keeps the key and writes events with
  `occurredAt = T − 1 min`. Attestation checks the pairing "live at occurrence" and passes. The lateness bound
  only limits how far back, and a revocation is usually recent, so it is inside the bound. Any rule keyed on
  occurrence time is defeated by the party it is meant to constrain.
- **Fix:** verify attestations and `OCCURRED` permissions against the pairing and grant state as of *receipt*.
  Accept late submissions only from keys that were live at their *last acknowledged sync* before revocation, and
  only up to the device's acknowledged frontier at revocation: the hub records the last head it acked from the
  device, and events not below it after revocation are refused. Treat device clocks as advisory, as
  authorization §5.8 already says for expiry.

### B-12. Attestation signs only the chain head, which does not cover sibling events — major — CONFIRMED

- **Where:** `authentication.md:245` ("The device signs the head of each chain it submits"), I13 ("signing the
  head of a chain"); `storage-classes.md` §5.4 (a frame is "one chain of independent leaf events").
- **Failure:** a head's id commits only to its *ancestors*. A ping chain or frame is N sibling leaves with no
  edges between them, so "the head" signs one ping. An attacker with a stolen session token, but not the device
  key, appends forged siblings to a genuinely signed head and they pass. Even for linear chains, any event of the
  chain that is not an ancestor of the head is unsigned.
- **Fix:** sign a digest of all ids in the submission: the frame digest of storage-classes §5.3 is exactly this.
  Store one attestation per (event, key), multi-valued, because two devices can produce the same id (B-15).

### B-13. Restoring the hub from backup while devices prune synced events loses data for good — major — PLAUSIBLE

- **Where:** `dynamic-placement.md:513` (restore: "positions rewind … instance id must change"); `EventDeletion.ts:13-14`
  (a synced event may be deleted); RouteLab retention of 14 days (storage-classes §2.1);
  `blob-storage.md` §6.2 (blobs get a PITR grace period; events on devices get none).
- **Failure:** the hub acknowledges a device's chain at 10:00 and is restored to 09:00. The device has marked the
  chain synced and its retention rule later deletes it. The cursor's instance change replays the *downward*
  stream only. Nothing makes the device re-push events the restored hub no longer holds, so they are gone
  everywhere.
- **Fix:** a device may delete a synced event only after the hub confirms the event is durably below a
  "backup-safe" watermark, at least the PITR window. On an instance change, the device re-offers its heads
  (`Heads`/`Want`) for everything not yet past that watermark. Add a restore test to the conformance suite.

### B-14. Contradictions about the consistency boundary: an unpinned authorization is "at most one context old", which has no bound — major — CONFIRMED

- **Where:** `authorization.md:708` ("lets one last command through, at most one context old"); contexts captured
  offline on a phone (contract rule 2: the KV store gains contexts); `DomainPrecondition.ts:64-77`
  (`resolvedFilters`: "the read runs before the context is captured, so it is not pinned: only for facts no
  later event can change", enforced only by comment).
- **Failure:** a phone captures a context, the user is revoked, and the phone stays offline for three days and
  runs 200 commands against that context or its successors. "One" is one *per context*, and the age of a context
  is unbounded. Separately, `resolve` gets the full `EventStoreReader`, so a resolve that queries "the current
  X" builds filters from a snapshot that no conflict check covers. Contract rule 3's "a command's consistency
  boundary is exactly what it read" is false for it.
- **Fix:** state the bound as the age of the context, and give permissions a `maxContextAge`. Narrow `resolve`'s
  reader type to `getById` and backlink walks, which are immutable, so the comment becomes a type.

### B-15. Content-address convergence silently merges distinct observations — major — CONFIRMED

- **Where:** `EventHash.ts:20-22` ("Two devices independently recording a bit-identical fact arrive at the same
  ID. That is correct"), `:176-181` (truncation to whole ms); decision 4 (observations carry no actor
  backlink); `storage-classes.md:657` (quantisation at append, before hashing); idempotent append on id.
- **Failure:** two counters on one traffic-count session (a shared backlink, an observation, so no actor)
  record `VehicleCounted{category:"MICROBUS"}` in the same millisecond. Same id: one event, a count of 1, not 2.
  A ping stream with a stationary phone, quantised to 6 decimal places, accuracy quantised and a timer firing on
  ms boundaries, produces collisions. A count is not "the same fact twice". The claim holds for facts whose
  identity *is* their content, not for occurrences.
- **Fix:** give every tag a declared identity mode in the registry: `content` (the default for acts with an
  actor backlink) or `occurrence`, which adds a device-generated nonce or a per-device sequence to the payload.
  Lint observation tags that have neither an actor backlink nor a nonce.

### B-16. The type-cost measurements leave out every feature the rebuild adds — major — PLAUSIBLE

- **Where:** `composable-registries/type-cost-harness.md:26` ("Payloads are one three-field struct. No
  `commutes`, `revisePayload`, `addBacklink` or `deprecate`, and no projectors: the cost of those is on top");
  `composable-registries.md:105` (TS2590 at 317 tags), `:290` (the union-subjects module was "not
  type-checked"); `EventRegistry.ts:657-661`; target API's typed `Filter.tag("A","B").tracesTo(...)`,
  `Query`, `Relation`, `Path.from(...).via(...)`, `GetGhostTransitive` stopping at horizons
  (`dynamic-placement.md` §7.3).
- **Failure:** RouteLab is already at 324 tags, 11.5 M instantiations, 7.5 s. The design adds multi-tag leaves
  (a union of tags, each needing a common narrowing: the intersection of payloads and of backlink keys),
  relation legs typed over paths, horizon-aware ghosts and module merges. Each is the kind of union-crossing
  type that has already hit TS2590. None was measured. The risk is finding out in wave 3 that the API in
  `target-api.md` cannot be typed at 300+ tags.
- **Fix:** extend the T04/R05 harness before freezing the API: realistic payloads (RouteLab's), revisions, a
  multi-tag leaf over 5 tags, a relation with a two-hop leg, and a `Path` of depth 4. Set a budget (for example
  under 2× the baseline per command file) and a fallback for each feature (runtime-checked rather than typed).

---

## Minors

### B-17. Linear-extension laws claim "every" order but can only run a sample — minor — CONFIRMED

- **Where:** rebuild todos V03 (`:1277`, "every linear extension yields the same event set", 200 histories per
  store, Postgres included, in `pnpm test`), V04 (`:1298`, all extensions *and batchings* up to 8 events), V02
  (exact enumeration checked to 7).
- **Failure:** an antichain of 8 events has 40,320 extensions times 128 batchings, about 5.2 M fold runs per
  history. V03 on Postgres re-appends a history once per extension. "Every" is infeasible beyond about 6 events.
  The laws as written cannot finish, or will be capped silently and reported as proofs.
- **Fix:** state per law what is exhaustive (bound n, with the count printed), what is sampled (seed, count) and
  what is reduced (footprint-based partial-order reduction). Make the report print "sampled k of N".

### B-18. "Requirements never see the Actor" cannot be enforced by the types in Effect 4 — minor — CONFIRMED

- **Where:** `authorization.md:78`, `:689`; `node_modules/.pnpm/effect@4.2.1/.../Effect.d.ts:12421`
  (`serviceOption: <I, S>(key) => Effect<Option<S>>`, with no requirement in R).
- **Failure:** `Effect.serviceOption(Actor)` inside a requirement type-checks with `R = never` and reads the
  actor at run time if the pipeline's fiber holds it. The input can also carry the actor id.
- **Fix:** enforce at run time. Evaluate requirements under a context with `Actor` removed
  (`Effect.updateContext`/`Context.omit`), and add a lint against `serviceOption(Actor)`. Keep the type
  constraint as documentation.

### B-19. Key digests (count, XOR) are linear, so an adversary can forge a match — minor — PLAUSIBLE

- **Where:** `dynamic-placement.md:464` ("Two units whose digests agree hold the same set"), P07; authorization
  §4.5 uses the digest as *proof* of revoker-feed completeness.
- **Failure:** XOR over GF(2)^256 is linear. Anyone able to create about 300 events under a key can, by Gaussian
  elimination, pick two different subsets with equal XOR and equal count. A relay that withholds one subset (for
  example a revocation, the case authorization relies on) then shows a matching digest. Random faults are not a
  concern; adversarial ones are.
- **Fix:** use a multiset hash that is not linear (LtHash over a large modulus, or ECMH) where the digest backs an
  authorization proof, or say plainly that digests detect faults, not attacks.

### B-20. The canonical form admits strings Postgres refuses, and is specified only as "what JavaScript does" — minor — CONFIRMED

- **Where:** `EventHash.ts:96-125` (`JSON.stringify` for scalars, no Unicode normalisation);
  PG `payload JSONB NOT NULL` (`GraphEventStoreClientPostgres.ts:577`).
- **Failure:** a payload string containing `\u0000` or a lone surrogate hashes, appends to the memory, KV and
  SQLite stores, and then fails on the Postgres hub (JSONB refuses both). The chain is stuck pending forever and
  the stores diverge. A name typed in NFD on one keyboard and NFC on another gives two ids and two "unique"
  names. A non-JS peer, as the public library invites, must reproduce ECMAScript's `Number::toString` exactly
  (`1e21` against `1e+21`).
- **Fix:** specify the canonical form as RFC 8785 (JCS). Refuse NUL and lone surrogates in the schema
  encoding, and NFC-normalise strings in the encode step for every `S.String` field (or per field, declared).
  Add these values to the conformance fixtures.

### B-21. The columnar layout's presence bitmap cannot represent "absent, null, value" — minor — PLAUSIBLE

- **Where:** `storage-classes.md:653` ("a presence bitmap for optionals"); `EventHash.ts:107-117` (an absent key
  and `null` hash differently).
- **Failure:** a field `S.optional(S.NullOr(S.Number))` has three hash-distinct states. One presence bit loses
  one of them. After decoding, the id no longer matches and the frame is refused (the guard holds), but the
  layout derivation accepts the tag, so the class silently falls back every time.
- **Fix:** `Layout.derive` refuses this shape, or uses two bits. Make the round-trip property test generate
  `null` as well as absent.

### B-22. Computed principal ids are deterministic, unsalted hashes of provider subjects — minor (major for erasure) — CONFIRMED

- **Where:** `authentication.md:486-500` (`Principals.rootOf` with payload `{issuer, subject}`, `Timeless`;
  `accountOf` = its hash; "A deployment that does not want the id computable outside the hub uses
  `Access.digest`"), I04.
- **Failure:**
  1. *Linkability:* anyone who knows a user's OIDC `sub` (Google's is global, not pairwise) computes their
     account id. With it they can match every event of that account in any export, backup or public open-data
     dump, including after erasure (B-03).
  2. *Provider migration:* a change of issuer (an Auth0 tenant rename, a move from one IdP to another) gives a
     new root and a new account. All actor backlinks stay on the old id and nothing links the two.
- **Fix:** make the keyed digest the default (`HMAC(deploymentKey, issuer‖sub)`), not an option. Add
  `IdentifierLinked`/`PrincipalAliased` events so that one account root resolves several subjects. The root
  becomes the first subject's, and later providers link to it.

### B-23. Deterministic ids give an existence oracle that a masked `NotFound` does not cover — minor — PLAUSIBLE

- **Where:** `authorization.md` §5.6 (read by id "answered as not found when refused"); contract rule 1
  (`MissingCausalParent` names the parent); idempotent append (I04: "an already-stored … is success").
- **Failure:** an actor who cannot read project P's events guesses a low-entropy event (for example
  `MembershipGranted{role:"ADMIN"}` under known parents, at a minute's worth of candidate milliseconds). They
  append it, or append a child that backlinks its computed id. `MissingCausalParent` against success, or
  `AlreadyExists`, reveals whether the event exists, which the masked `NotFound` was meant to hide.
- **Fix:** authorize the backlink targets *before* checking existence, and answer every unreadable target the same
  way as a missing one. Make an idempotent re-append by a different actor indistinguishable from a fresh append
  (or refuse it).

---

## Checked and found sound (not findings)

- `addBacklink` migrations point into the existing closure (`BacklinkMigration.ts:8-17`), so `K(e)`, lineage and
  ids do not change. Truncated units carry the migrated value as a derived field from trusted sources only
  (`dynamic-placement.md:681-684`, O14).
- Handover (§3.3): the CAS-decided epoch with seal and open records is sound as written; the unreachable-owner
  case is correctly limited to substrates with durable unit identity.
- The §3.7 diagnosis (the context fence at `getLatestSequenceNumber` breaks once the table lock goes) is right,
  and P05 makes the safe-frontier fence a precondition.
- Upsert last-writer-wins by `(occurredAt, id)` is order-independent *for existing rows*, and stamped deletes
  (T36) close B12. B-09 is the remaining gap.
- The round-trip law plus the frame digest (`storage-classes.md` §4.3, §5.3) prevents a codec bug from producing
  a wrong id; failures degrade to the generic path.
