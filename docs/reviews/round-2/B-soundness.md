# Round 2, reviewer B: technical soundness (adversarial)

**Scope.** Branch `plan/integration` at `281ab75`. The only later change up to `0d39dde` is to the decision
register, which no finding cites. Lens B: try to break the mechanisms, mainly the ones round 1
wrote or changed: the id spec with salted commitments, erasure, authoring classes at admission, contract rule 1′,
read-your-writes by position, phone/hub skew, and the type-level API. Owner decisions are taken as fixed. A finding
challenges one only with a concrete failing scenario, and its fix stays inside the decision. Round 1 findings are
not repeated unless the fix applied for them is wrong.

**Method.** I read the four decision records, `spec/event-id.md`, `personal-data.md`, `threat-model.md`,
`evolution.md`, `operations.md`, `queries.md`, `target-api.md`, and the relevant sections of `authorization.md`
(§5.7, §5.8), `dynamic-placement.md` (§4.5, §5.2, §6, P18–P20) and `blob-storage.md` (§4, §6.5). I tested three
claims against today's code with throwaway scripts outside the repository, using Effect 4.2.1, `tsgo`
7.0.0-dev.20260707 and `tsc` 5.9.3 from the workspace (scripts and output are summarised where they are used).
Line numbers are those of the files at `281ab75`.

**Counts.** 2 blockers, 9 majors, 5 minors.

| # | Finding | Severity |
|---|---|---|
| R2B-01 | Admission checks *read* standing, so anyone who can read an object can author acts on it; requests and observations are not checked at all | blocker |
| R2B-02 | Erasure is undone by a late sync, by an ordinary restore, and by the default key-store driver's backups | blocker |
| R2B-03 | Random salts break content identity: retries, reactions, two devices and history rewrites all make duplicates | major |
| R2B-04 | Admission does not check sidecars, and a device cannot encrypt for a subject whose key it does not hold | major |
| R2B-05 | Folds, filters, keys and requirements over personal fields answer differently by key possession and after erasure | major |
| R2B-06 | Erasure does not reach derived plaintext: undeclared columns, fold caches, as-of reads, live watches, HTTP caches, blind indexes | major |
| R2B-07 | Standing "as the hub knows it at receipt" refuses honest offline work, and an all-or-nothing chain loses the observations with it | major |
| R2B-08 | No payload revision is recorded, so skew rules 2 and 3 cannot be implemented; decoding strips `$nonce` | major |
| R2B-09 | Rule 1′ promises "never an empty result", but nothing covers filters that select a stubbed tag; stub claims and body arrival are underspecified | major |
| R2B-10 | The target API as sketched does not type-check: inline folds infer `unknown`, and standalone `Command.make` has no registry | major |
| R2B-11 | `SubjectErased` is not guaranteed to reach the devices that hold the key | major |
| R2B-12 | Read-your-writes tokens: device-written tokens cannot be waited on at the hub, and a forged token holds a server wait | minor |
| R2B-13 | Skew rules trust the fingerprint a device claims | minor |
| R2B-14 | Path agreements (`agree`) are not on the admission list | minor |
| R2B-15 | Commitments leak length and presence; arrays of people and data-keyed records have no subject | minor |
| R2B-16 | Canonical form: receivers do not check that new events are canonical, and schema encodings are delegated to Effect's version | minor |

---

## Blockers

### R2B-01. Admission checks *read* standing, so anyone who can read an object can author acts on it; requests and observations are not checked at all — blocker

**Mechanism.** Authoring class `device` at admission: "each act's object lies inside the author's standing (the
same computation as the receive gate)".

**Where.** `decisions/2026-12-identity-and-access.md:45` (the `device` row); `architecture/authorization.md:774`
("the same computation as `canRead`"); `architecture/threat-model.md:50` ("computed as the receive gate computes
it") and `:54` ("no permission condition, relation chain or requirement runs");
`decisions/2026-12-identity-and-access.md:15` (a request "needs no authorization because it only states that
someone asked").

**Scenario 1: read access becomes write access.**
1. A dispatcher, or an auditor, holds `read` on depot D, so the receive gate sends their phone every package cone
   in D. They hold no "assigned courier" relation on any package.
2. Their phone (a modified client, or `SubmitBatch` called by hand) submits `PackageScanned { assignment: <a
   package in D assigned to courier C>, shift: <the auditor's own ShiftStarted>, scannedBy: <the auditor> }`.
3. Admission: the class is `device` ✓. The actor backlink is the authenticated actor ✓. The object is the
   assignment, which lies in the auditor's standing, because standing is computed by `canRead` ✓. Admitted.

The hub now holds a scan that the command-time permission `ScanPackage: Permission.of(assignedCourier)`
(`target-api.md:251`) would have refused. Read standing is not write standing. In RouteLab the gap is wide: field
researchers can read a whole project's network model, so any of them can author any device-class act on any route
in it. That is the exact hole B-01 named, narrowed only from "any act" to "any `device` act on anything readable".

**Scenario 2: "the object" is undefined.** `PackageScanned` has three backlinks: `assignment`, `shift` and
`scannedBy`. `CaseOpened.about` is a union. Nothing says which backlink is "the object". If the check reads one
backlink, the others are unconstrained. For example, a `PackageScanned` whose `assignment` is inside the author's
standing and whose `shift` is another courier's `ShiftStarted` passes. It also breaks the `agree` rule (R2B-14).

**Scenario 3: requests and observations are not checked.** Standing is checked only for "acts". A request event
(`VerificationRequested`, `…Requested`) or an observation (`CourierLocationCaptured`, which has no actor backlink
by decision 4) can backlink anything whose id the device knows:
- A request backlinked to tenant B's project becomes a descendant in B's lineage. B's queries ("pending requests
  on my project") show it, so this is injection across tenants, and law SEC03 (`threat-model.md` row 12) fails. It
  also makes B's event undeletable (`HAS_DESCENDANTS`). It is an existence oracle too, because admission answers
  `MissingCausalParent` for an id that is not there.
- An observation backlinked to another courier's `ShiftStarted` forges that courier's track. No actor backlink
  ties it to the device, only the submission's signature, and nothing checks that the signer may write under that
  shift.

**Fix.** Keep the owner's form: admission, not policy. Make it check write authority, not read authority, and
check it on every backlink:
1. A `device` tag declares the one relation that lets a device author it, at a named anchor:
   `authoring: { device: { relation: assignedCourier, at: (p) => p.assignment } }`. Admission evaluates that one
   relation check, an indexed lookup in the relation index (RQ1 in authorization §4), not the permission and its
   conditions. Request tags declare one too, usually "may read the target".
2. Every backlink of every `device`-class event (acts, requests and observations) must point inside the author's
   read standing, or into the same chain. This is a cheap closure check against the standing already cached per
   actor.
3. Observations with no actor backlink are checked against the device's binding: the observation's anchor
   (`shift`) must trace to an episode authored by the same device or actor.
4. Correct `threat-model.md:54`. A relation lookup does run; what does not run is the permission's conditions and
   the requirements.
5. Add to law:access-9: "a device whose actor holds only `read` at an anchor cannot get any act under that anchor
   admitted".

### R2B-02. Erasure is undone by a late sync, by an ordinary restore, and by the default key-store driver's backups — blocker

**Mechanism.** Erasure destroys the subject's key, and every holder purges on `SubjectErased`
(`personal-data.md` §6, §7).

**Where.** `personal-data.md:78` ("a device that captures a new subject offline creates the key … and sends it
wrapped for the hub with the chain"); `:75` (the key store: "a Postgres table in a separate schema (or
database)"); `:76` ("never in the event store's backups"); `:101` ("Restoring the key store from a backup taken
before an erasure re-applies the `SubjectErased` events found in the event store"); `operations.md` §1 ("On
Postgres the platform's point-in-time recovery stays the first line").

**Scenario 1: a late sync brings the key back.**
1. Phone P enrols respondent R offline and records `QuestionnaireAnswered` with `answers` personal for R. P holds
   `K_R` and the sidecar.
2. P syncs: chain, sidecar, `K_R` wrapped for the hub. Later R asks for erasure, and the hub destroys `K_R` and
   appends `SubjectErased(R)`.
3. Phone Q, offline since before step 2, also holds `K_R` (it received the key while R was being followed up) and
   captured another answer for R yesterday. Q syncs, and by §5 it sends the answer, its sidecar and `K_R` wrapped
   for the hub. Nothing in admission (`threat-model.md` §3) or in §6 says that a key or sidecar for an erased
   subject is refused. The hub stores `K_R` again, and every old sidecar of R, which is still in the event store
   and its backups (§7), decrypts again.

**Scenario 2: restore both stores.** Postgres point-in-time recovery restores the event store to just before
`SubjectErased(R)`. The deployment also restores the key store to the same time, which is the natural thing to do
after an incident. The §7 rule ("re-applies the `SubjectErased` events found in the event store") finds no such
event, because the event store was rolled back too. `K_R` is live again.

**Scenario 3: the default driver.** "A Postgres table in a separate schema" in the same database is in the same
snapshots and the same point-in-time window (35 days on RDS) as the event store. That contradicts "never in the
event store's backups" one line later. Restoring the database to any point within the window resurrects every key
erased in it.

**Fix.**
1. An **erasure ledger**: the set of erased subject ids, append-only, stored in the key store and replicated to a
   third place (an object-store file with object lock, or the deployment's secret store). A restore of either store
   replays it before serving.
2. Admission refuses, and does not store, any wrapped key or sidecar for a subject in the ledger. It answers the
   device with `SubjectErased(R)`, so the device purges (see R2B-11).
3. The default `SubjectKeys` driver is a separate database or a KMS-wrapped store with its own backup policy. Make
   "same database" impossible to configure, or a refusal at `Model.make` in production profiles.
4. State the window that remains, honestly: an unmodified device purges at its next sync. A modified one keeps
   what it decrypted. The key expiry of §6 is enforced by the device's own clock, so it binds only honest devices.
5. Law PD03 gains two generated cases: a late sync of an erased subject, and a joint restore to before an erasure.

---

## Majors

### R2B-03. Random salts break content identity: retries, reactions, two devices and history rewrites all make duplicates — major

**Mechanism.** "`salt` is 16 bytes from a cryptographic random source, generated once when the event is created"
(`spec/event-id.md:71`); "The append step generates a salt per personal value" (`personal-data.md:59`).

**Where it breaks other claims.**
- `spec/event-id.md:101–104`: `content` mode is the default for every act, on the grounds that "a person hired with
  a given name by a given act" is one fact. With a fresh salt, the same act gives a new id every time it is
  drafted.
- `queries.md:146`: reactions get "exactly-once append … from content addressing, with no outbox table". A reaction
  whose emitted tag has a personal field (`ReminderSent { phone: Personal.field(…) }`) gets a new salt on each
  delivery and on each replica, so it appends duplicates.
- Command retries: `ConflictRetryExhausted` (`target-api.md:305`) implies that the library re-runs the handler on
  a conflict, and an HTTP client retries after a timeout. Both re-draft, so the salt is new, and a write that
  actually committed before the timeout is appended a second time. Today the same retry is idempotent.
- `evolution.md:101`: a device "applies the same map (it is deterministic given the transform)" when a rewrite
  turns plain fields into commitments (`personal-data.md` §8, DR-R3). Random salts make that map
  non-deterministic. The hub and each device compute different ids for the same rewritten event, and the alias
  table does not match what the device computed.
- The same applies to `occurrence` nonces "generated where the event is created" (`event-id.md:102`) when the
  handler is re-run. For occurrence tags this is intended. For the retry cases above it is not.

**Scenario.** `HirePerson` times out at the client after the hub has committed. The client retries, the handler
runs again, the append step draws a new salt, and the id differs. There are now two `PersonHired` events for one
hiring, and every requirement folded over "people hired" double-counts.

**Fix.** The id format does not need to change: receivers verify `H(salt ‖ value)` whatever produced the salt. The
salt's *derivation* needs to be specified:
1. `salt = HMAC(draftSeed, tag ‖ fieldPath ‖ indexInChain)[0..16]`. `draftSeed` is 32 random bytes generated once
   per command invocation, carried by the client as its idempotency key (the generated client already has a
   request id to reuse), and kept by the library's conflict retry. A reaction's `draftSeed` is
   `HMAC(reactionKey, triggeringEventId ‖ reactionName)`. Use the same derivation for `$nonce`.
2. Rewrites derive the salt as `HMAC(rewriteKey, oldEventId ‖ fieldPath)`. `rewriteKey` is distributed to the
   devices that must apply the map, or the devices receive the rewritten events and never compute the map.
3. State in `event-id.md` §5 that across *independent* writers, content identity does not hold for tags with
   personal fields: two devices recording the same hire make two events. Make the `seal()` lint require
   `identity: { key: [...] }` over non-personal fields, or an explicit acknowledgement, for such tags.

### R2B-04. Admission does not check sidecars, and a device cannot encrypt for a subject whose key it does not hold — major

**Where.** `threat-model.md` §3 (the admission table has no sidecar row); `personal-data.md:63` ("Sidecar records
travel in their own section"), `:58–59`, `:76–78`; `blob-storage.md:590` (sealed blobs use "a per-blob key
wrapped to the hub's public key").

**Scenarios.**
1. **A missing sidecar loses the value.** The chain's section is admitted and the sidecar section is dropped: by a
   bug, by a size budget, or because the device deleted it after the events were acknowledged. The commitment
   stays, and nobody can ever recover the value or the salt. The event is permanently `Redacted` for everyone.
2. **A poisoned sidecar fails forever.** A modified device sends a sidecar whose value does not match the
   commitment. The decode check refuses it on read (`personal-data.md:61`), but only on read. The event is
   admitted, and its field fails to decode on every store, permanently. No act can repair it, because there is no
   edit.
3. **A sidecar under the wrong key escapes erasure.** The sidecar names its own key id (`:73`). The device encrypts
   R's answers under a key of its own (or another subject's key) and wraps that key for the hub. Erasing R
   destroys `K_R` and leaves this sidecar readable.
4. **The write side cannot encrypt.** An enumerator records an answer about respondent R, who was enrolled by
   someone else. The receive gate did not give this phone `K_R`, because it may not *read* R's earlier answers.
   §4 says the append step encrypts "under the subject's key", which this phone does not have. Its options are to
   create a second key for R (then R has several keys, and erasure must find them all) or to fail offline.

**Fix.**
1. Writers never need the subject key. A device encrypts each sidecar with a fresh data key, wrapped to the hub's
   public key (the sealed-blob design at `blob-storage.md:590`, which `personal-data.md` §5 should adopt). The hub
   re-encrypts under `K_subject` on admission.
2. Admission gains a row: every personal commitment in the chain has its sidecar in the same submission, it opens,
   it matches the commitment, and its subject is the field's declared subject. Otherwise the chain is refused
   (`SidecarMissing`, `SidecarMismatch`).
3. A device deletes a sidecar only after the hub has acknowledged *the sidecar*, not just the event.
4. Make sealed blobs and personal fields use one key model. §6.5 says "the same per-subject key", and line 590
   says "a per-blob key". Pick the wrapped data key, re-encrypted under the subject key at the hub.

### R2B-05. Folds, filters, keys and requirements over personal fields answer differently by key possession and after erasure — major

**Where.** `personal-data.md:62` (folds must handle `Redacted` and `Erased`), `:64` (requirements over personal
values run at the hub); `contract-rules.md` rule 3 (one reference matcher, and the SQL compilers must agree);
`evolution.md:46–48` (keys and indexes read decoded payloads); `queries.md` §5 (requirements are queries);
`spec/event-id.md:86–87`.

**Scenarios.**
1. **Filters disagree across stores.** `Filter.tag("PersonHired").where((p) => p.name === "Ahmed Ali")`. The
   reference matcher on the hub decodes, has the key and matches. The Postgres compiler compares `payload->>'name'`
   with the commitment object and never matches. The phone lacks the key, sees `Redacted` and never matches. The
   differential test T23 fails, or passes only because no generator produces personal fields.
2. **A conflict key or natural key over a personal field.** `identity: { key: ["email"] }`, a storage-class column
   on `phone`, or a key from an equality predicate (`dynamic-placement.md` §3.5) on `name`. Every one of these needs
   the plaintext, on every unit and device that computes it, and a key that differs by salt does not deduplicate.
3. **Requirements flip silently.** A requirement folds over `name` (say, "a person with this name is not already
   hired in this region"), and a command decided against it passes. After `SubjectErased`, a replay or `Verify`
   sees `Erased`, and the requirement's answer changes, although no event in its pinned sources changed.
   `SubjectErased` is not in those sources, so a command pinned at a position before the erasure is not
   conflicted by it. On a device the same fold sees `Redacted` and decides differently from the hub. That breaks
   the premise that a device decides "against its own copy" with the hub's answer (`authorization.md:91`).
4. **Offline uniqueness.** "One account per email" through the hub's blind index cannot run on a phone. Two phones
   offline both enrol `a@x`, both chains are admitted (class `device`), and the index now holds a duplicate it
   was meant to prevent.

**Fix.**
1. Folds receive personal values as an opaque `Personal<A>`. The only way to unwrap one is a materialised output
   column declared personal (R2B-06), or the decode of a read for display. Requirements, `where` predicates,
   conflict keys, identity keys, storage-class columns and indexes cannot read through `Personal<A>`. That is a
   type error, backed by a `seal()` lint over the AST paths.
2. Equality over a personal value exists only as a dedicated requirement kind,
   `Requirement.unique(field, { scope })`, evaluated against the blind index and therefore only on the hub. A
   command that pins one cannot emit `device`-class tags. The lint lists such commands in a device's registry.
3. State in `queries.md` §1 that a fold's answer is independent of key possession and of erasure. With rule 1 in
   place this holds by construction.

### R2B-06. Erasure does not reach derived plaintext: undeclared columns, fold caches, as-of reads, live watches, HTTP caches, blind indexes — major

**Where.** `personal-data.md:88–91` ("a projection declares which columns are personal, and the runtime nulls
them"), `:118–120` (law PD03: "no store, cache, projection … returns a plaintext personal value"); `queries.md:65`
(`upTo: frontier`), §11 (fold-state caches, Q06); `blob-storage.md:366` (`Cache-Control: private, immutable,
max-age=31536000`); `spec/event-id.md:86–87` (the blind index).

**Scenarios.**
1. A materialised `CourierDirectory` stores `display = name + " (" + region + ")"` and a `tsvector` for search. The
   author declares `name` as personal but not `display` or `search`. On erasure the runtime nulls `name`, and the
   name survives in two columns. The declaration is the only guard, and nothing checks it.
2. A fold-state cache (Q06) at frontier F holds a `reduce` state containing names. Erasure happens at F+1. A
   `Queries.run(q, p, { upTo: F })` from a reproducible report or from `Verify` reads the cached state, or refolds
   at F, and returns the plaintext. "As of F" is read as "as the data stood at F".
3. `Queries.watch` subscribers and `graph-eventstore-atom` values hold decoded names in memory, or in browser
   storage if a client persists them. Nothing re-emits them on `SubjectErased`.
4. A sealed blob served "through the hub" with `private, immutable, max-age=31536000` sits decrypted in every
   browser cache that loaded it, for a year.
5. The blind index keeps `HMAC(deploymentKey, "a@x")` after R's erasure. Every unit holds `deploymentKey` (DR-44),
   so anyone with hub access can still test "was a@x ever registered".

**Fix.**
1. With R2B-05's `Personal<A>`, a materialised column is personal if any `Personal` flowed into it. Make it a type
   (the row type marks it), not a declaration, so `display` and `search` are personal by construction.
2. Erasure is not relative to a frontier: `upTo` reads decode personal fields against the key store *now*. Fold
   caches never hold unwrapped values (rule 1 of R2B-05 gives this for free).
3. `watch` re-emits for every subscription whose answer contains a `Personal` of the erased subject.
4. Personal blobs are served with `Cache-Control: no-store`, or through short-lived URLs that are never
   `immutable`.
5. Erasure deletes the subject's blind-index entries. The blind index is not rebuildable from the log
   (`operations.md` §1 says everything but the log is). Say so: it is rebuilt from sidecars and keys, so it is in
   the key store's backup scope.

### R2B-07. Standing "as the hub knows it at receipt" refuses honest offline work, and an all-or-nothing chain loses the observations with it — major

**Where.** `authorization.md:795` ("its standing as the hub knows it at receipt"), `:811` ("its acts inside a
revoked standing are refused at admission once the hub has stored the revocation"); `threat-model.md:65` (row 4:
judged at receipt); `target-api.md:351` ("persists each chain in one transaction"); identity decision 1 (synced
events are facts).

**Scenarios.**
1. **A reassignment races the courier.** On Monday, package P is assigned to courier C. C goes offline on Tuesday
   and scans P at 10:00. At 11:00 dispatch reassigns P to courier E, which removes C's relation. C syncs at 18:00.
   At receipt, P is outside C's standing, so the scan that really happened is refused. Under decision 1 it is a
   fact, but the device cannot convert it into a request after the fact, because it is already hashed and other
   events backlink it.
2. **The whole chain goes with it.** C's chain for the day has 1,500 `CourierLocationCaptured` readings under
   `ShiftStarted` and one refused scan. A per-chain transaction refuses everything, so the day's track is lost or
   stuck.
3. **The device cannot let go.** The refused event has descendants on the phone (later scans, a `CaseOpened` about
   it), so `deleteEvents` refuses it (`HAS_DESCENDANTS`). The phone re-offers it at every sync until the parked
   budget (10,000) fills and then blocks sync entirely.
4. **The opposite race.** Judging "as of occurrence" instead is forgeable (B-11). Neither clock gives the right
   answer.

**Fix.**
1. Judge standing as of the hub position the device last *acknowledged*. The device's context `at`, from its last
   sync frontier, is a position the hub issued, so the device cannot forge it. Bound it by the permission's
   `maxContextAge`, measured against receipt. The relation index already has the occurrence columns needed for an
   as-of check (`authorization.md` §5.8, "History"). A revocation that happened after that acknowledged position
   does not refuse acts the device decided before it heard of it, within the bound.
2. Admission verdicts are per event, with descendants following their parent. An admitted prefix commits, and a
   refused event and its descendants are **quarantined** on the hub as visible, non-folded records. A hub command
   can accept or reject them later, the same path a request event takes. The device marks them `refused` locally
   (a store-level status, not a deletion) and stops re-offering them.
3. Shared phones: the actor-equals-authenticated-actor check reads the actor bound by the event's attestation
   (I13), not the current session. Otherwise a phone handed over at shift change gets the first courier's events
   refused as "acting as someone else".

### R2B-08. No payload revision is recorded, so skew rules 2 and 3 cannot be implemented; decoding strips `$nonce` — major

**Where.** `evolution.md:34–39` (rule 2: unknown revisions stored as `NEWER_REVISION`; rule 3: "Old readers never
decode new shapes … there is no 'ignore unknown fields' mode"); `spec/event-id.md:31` ("encoded … at its latest
revision"), `:102` (`$nonce` "kept in the stored payload"); `EventRegistry.ts:745–762` (the revision is detected by
which union member decodes; a pure type change "has no such guard").

**Tested** (Effect 4.2.1, `Schema.Struct` defaults):
- `decodeUnknownSync(S.Struct({ durationMinutes: S.Number }))({ durationMinutes: 5, note: "hi" })` returns
  `{ durationMinutes: 5 }`. A phone on revision n decodes a revision-n+1 row and silently drops `note`. Rule 3's
  "no ignore-unknown-fields mode" is the default behaviour, and rule 2's `NEWER_REVISION` is never detected,
  because nothing in the row says which revision wrote it.
- `decodeUnknownSync(S.Struct({ name: S.String }))({ name: "a", $nonce: "x" })` returns `{ name: "a" }`. Any path
  that decodes and re-encodes (a rewrite's transform, `Rewrite.plan`, a store that re-encodes revised rows, which
  `EventRegistry.ts:767–770` warns about) loses the nonce and changes the id.
- A revision that only changes meaning (minutes become seconds, with the same field name) decodes old rows through
  the first union member, and the upcast never runs.

**Spec text.** "At its latest revision" is wrong for a writer on an older registry. A phone on revision n encodes
at n, and the hub on n+1 must hash those bytes as given (which §6 says it does). As written, two conforming
implementations could disagree about what to hash.

**Fix.**
1. The stored form carries the payload revision index, `rev`, outside the preimage like `persistedAt`, written by
   the encoder and carried on the wire. Decoders select the revision by `rev`, not by shape. A reader whose
   registry is older than `rev` stores the event undecoded (rule 2). Rows without `rev` are read as today, by
   shape.
2. Spec §2 should read "encoded through the schema of the revision the writer used, recorded as `rev`".
3. `$nonce` and the `$personal` commitment are modelled in the payload schema that the registry builds, not added
   beside it. `Struct` gains them as declared members, so decode→encode keeps them. Add a test vector that
   round-trips an `occurrence` event through decode and encode and checks the id.
4. In `evolution.md` §2, set `onExcessProperty: "error"` for payload decoding, or say that rule 3 depends on point
   1 and is not met until it lands.

### R2B-09. Rule 1′ promises "never an empty result", but nothing covers filters that select a stubbed tag; stub claims and body arrival are underspecified — major

**Where.** `decisions/2026-12-contract-rules.md:24–45`; `dynamic-placement.md:626` ("never 'not found' and never
an empty result"), `:503–507` (stubs cannot be re-hashed), §6.2 (stubs and known ids are "asserted by the
source"), P18's done-when (lineage filters only); `contract-rules.md:26` ("Rule 1 holds for authoring stores")
versus `:52` (the phone "gains command contexts", so it authors).

**Scenarios.**
1. **A silent empty answer.** `UserAccountCreated` is an exclusive horizon (`dynamic-placement.md:656`). On a
   phone, `Query.make("TeamMembers", { sources: () => Filter.tag("UserAccountCreated").tracesTo(team) })` with
   `Fold.count()` returns 0, because the phone holds only stubs of that tag. That is not `BeyondHorizon`.
   law:placement-6 and P18 cover lineage filters and conflict checks, not a filter whose *selected* tag is
   stubbed. A requirement built on `Fold.exists()` over such a tag passes wrongly offline.
2. **Unverifiable tags.** For a union backlink (`CaseOpened.about: PackageRegistered | PackageScanned`) the
   registry cannot tell a stub's tag. The tag is a claim the receiver cannot check. If a feed is relayed by a
   replica unit (P17: devices on the feed protocol), trust in "an authenticated server source" becomes transitive
   across hops. One buggy or compromised edge unit can mislabel a stub or add a known id to a closure, and every
   downstream `tracesTo` on that copy changes.
3. **Body after stub.** A copy holds X as a stub, and later its selection widens and X's body arrives. Nothing
   says the copy must check that the body's backlinks and tag equal what the stub claimed. If they differ (the
   source lied, or a bug), the lineage rows already written for X's descendants rest on the claim. The body's
   arrival must also advance the copy's position, or a fold cache at an earlier frontier never sees it.
4. **The phone is both kinds of store.** Is a stub "stored" for rule 1's check when a phone appends a child under
   it? Decision 1′ splits stores into authoring stores and copies, and the phone is both. The text should say so.

**Fix.**
1. A query compiled against a copy's selection fails with `BeyondHorizon` when any leaf can select a tag that this
   copy holds only as stubs. The selection and the horizons are known statically, so this can be a `Model.make`
   warning plus a run-time refusal. Extend law:placement-6 to "every query answers as on the full store, or fails
   with `BeyondHorizon`".
2. **Verifiable stubs, at no cost to the id format.** Personal fields are now commitments, so an event's stored
   payload carries no personal plaintext. A stub may therefore carry the stored payload (commitments included,
   sidecar excluded), and the receiver re-hashes it like any event. Only exclusive horizons kept for
   *non-personal* confidentiality need the trusted claim. That removes the main reason `dynamic-placement.md:503`
   gave for trusting stubs.
3. Body arrival: the body must re-hash to the stub's id, and its tag and backlink paths must equal the stub's.
   Otherwise the copy refuses it and reports the source. Arrival gets a position like any insert.
4. Rule 1′ text: "A store that both authors and copies (a device) treats a stub as stored for rule 1."

### R2B-10. The target API as sketched does not type-check: inline folds infer `unknown`, and standalone `Command.make` has no registry — major

**Where.** `target-api.md:207–218` (`fold: Fold.reduce(Timeline.empty, (timeline, event) => Match.value(event)…)`),
`:268–276` (`Command.make` with no registry argument; `chain.addWithRef` with a typed payload), `:271`
(`path(shift).deviceIssue`), `:176–188` (free `Filter.tag(...)` helpers and `Id<"…">`).

**Tested.** I modelled `Query.make<P, T, A>(name, { params: P; sources: (p) => Filter<T>; fold: Fold<Event<T>, A> })`
with a three-tag registry and wrote the fold as the sketch writes it. With both `tsgo` 7.0.0-dev and `tsc` 5.9.3
the lambda's `e` is `unknown` (TS18046 three times). Intra-expression inference does not carry `T` from `sources`
into a context-sensitive lambda nested inside a separate generic call (`Fold.reduce`). The variant
`fold: (f) => f.reduce(0, (n, e) => …)`, where `f: FoldKit<Event<T>>`, checks cleanly on both compilers.
`Match.exhaustive` therefore cannot work in the sketch's form.

**Other places where the types cannot be what the sketch shows:**
- `Command.make("ScanPackage", { input: S.Struct({ assignment: Id("PackageAssigned") … }), emits:
  ["PackageScanned"], handle: (…, chain) => chain.addWithRef(…) })` names no registry. `Id("PackageAssigned")`,
  `emits` and the type of `chain` can only be checked against one if a global registry is declared by module
  augmentation. That contradicts the per-domain type cost of `target-api.md:161–162` and R05. Without it, `chain`
  is untyped and the handler is unchecked until `Commands.of(shipping.registry, [ScanPackage])`, which reports
  every error at the merge site. The same holds for `Query.make`, `Filter.tag` and `Id` used standalone.
- `path(shift).deviceIssue` is typed as `Id<"DeviceIssued">` but must be a lazy path expression. At the time
  `with` runs, nothing has read `ShiftStarted` from the store yet. Because it is typed as an `Id`, `"" + issue`
  and `issue === other` compile and do the wrong thing at run time (confirmed: the concatenation compiles).

**Fix.**
1. Folds take a kit typed by the sources: `fold: (f) => f.reduce(init, step)`. Or `Query.make` is curried:
   `Query.make(name, { params, sources }).fold(Fold.reduce(…))`. Measure both in T04.
2. Definitions hang off the registry or module that types them: `shipping.command("ScanPackage", …)`,
   `shipping.query(…)`, `shipping.filter.tag(…)`, or a kit `const { Command, Query, Filter, Id } =
   Model.kit(shipping)`. Show that form in `target-api.md`.
3. Path expressions get their own type, `PathRef<"DeviceIssued">`. A requirement's params accept `Id | PathRef`,
   and nothing else can consume a `PathRef`.
4. Add these three shapes to the T04 harness (B-16's fix), since they decide the API's form, not just its cost.

### R2B-11. `SubjectErased` is not guaranteed to reach the devices that hold the key — major

**Where.** `personal-data.md:88–91` ("every holder purges on that event"); `authorization.md` §5.7 (what a device
receives is its selection intersected with read permissions); `target-api.md:344`
(`Selection.cone(courier).upTo(Horizons.of(registry))`).

**Scenario.** `SubjectErased(R)` is a `hub` tag that backlinks R's creating event. Phone P holds `K_R` and R's
sidecars because it followed up R's questionnaire. P's selection is the cone of its assignment. That cone contains
`QuestionnaireAnswered` events *about* R, but not necessarily R's descendants, such as `SubjectErased`. The
receive gate also serves only tags the actor may read, and no rule makes `SubjectErased` readable. P never learns
of the erasure and keeps decrypting.

**Fix.** The hub keeps, per device, the set of subject keys it has wrapped for that device (it already wraps them,
§5). Erasure produces a purge instruction for each such device, delivered at the next sync regardless of
selection or permission, and acknowledged. Until it is acknowledged the device appears in `syncProgress` as
"holds an erased subject's key". Add to PD03: an erased subject's key is unwrapped by no device that has synced
since the erasure.

---

## Minors

### R2B-12. Read-your-writes tokens: device-written tokens cannot be waited on at the hub, and a forged token holds a server wait — minor

**Where.** `queries.md:80`, `:93–98`; `dynamic-placement.md` §4.5.

**Scenarios.**
1. A phone runs a command offline. Its token's frontier is `{ phoneStore: <vector position> }`. After sync, the
   user opens the dashboard with that token (the generated client passes `after`). The hub has no applied position
   for the phone's store instance, so it either waits until the timeout or refuses with
   `PositionFromAnotherInstance`. Neither is read-your-writes.
2. A caller sends `after: { hub: <position 10^12> }`. On one store the engine "reads at or past it"
   (`queries.md:97`). A reader that waits (a replica, or gql-api's `ReadFreshness` path) holds a connection until
   the timeout, once per request.

**Fix.** A sync acknowledgement returns a hub token for the events it admitted, and the client swaps its local
token for it. A token naming a position beyond the issuing source's known head is refused at once
(`PositionAhead`), and a wait on a source the server does not know fails fast instead of timing out.

### R2B-13. Skew rules trust the fingerprint a device claims — minor

**Where.** `evolution.md:40–41` (rule 4: a deprecated tag is accepted "from a device whose registry fingerprint
predates the deprecation"), `:31` (`Graph.gate` compares against "the fingerprints of devices seen").

**Scenario.** A modified client claims an old fingerprint in the handshake and authors a tag deprecated because
its semantics were wrong. Or it claims a fingerprint the hub has never seen, and every later deploy fails the gate
("a device revision would become unreadable").

**Fix.** Rule 4 uses the fingerprint the hub recorded for that device at pairing or at its last *acknowledged*
sync, and a device may only move forward. The gate ignores fingerprints that match no published registry build
(the manifest, L02, lists them). Authoring classes are always read from the hub's current registry, never from
the device's.

### R2B-14. Path agreements (`agree`) are not on the admission list — minor

**Where.** `target-api.md:109–111` (`agree: … same(path.assignment.courier, path.shift.courier)`, "checked on
append"); `threat-model.md:44–52` (admission checks).

**Scenario.** A device submits `PackageScanned` with `assignment` for courier C and `shift` for courier E. The
agreement is checked when a command appends, and a synced event is not a command. Admission's list has no
agreement row, so the event is admitted.

**Fix.** Agreements are structural (backlink paths only) and cheap, so they belong to admission and to
`insertReplicatedEvent` on every store, as the commutativity checks already are. List them in the admission table.

### R2B-15. Commitments leak length and presence; arrays of people and data-keyed records have no subject — minor

**Where.** `personal-data.md:63` (sidecars travel "still encrypted" to receivers without the key), `:55` ("One
subject per field"); `spec/event-id.md` §4.

**Scenarios.**
1. An AEAD ciphertext is the plaintext length plus a constant, so a receiver without the key learns the length of
   every name and free-text answer. An optional personal field that is absent has no commitment, so presence leaks
   as well ("has a phone number on file").
2. `HouseholdRostered { members: S.Array(S.Struct({ name: Personal.field(…) })) }`: each member is a different
   person, but `subject` is one per field. Erasing one member erases nobody, or everybody. A
   `S.Record(PhoneNumber, Answer)` keyed by a personal value cannot be committed at all, because commitments
   replace values, not keys.

**Fix.** Do not send sidecars to receivers that will not get the key. Pad ciphertext to 32-byte buckets. Add
`subject: (element) => element.person` for array elements, giving the sidecar path with an index. The lint refuses
`Personal.field` as a record key and refuses personal fields nested inside personal fields. Add a test vector for a
personal array element and for an absent optional.

### R2B-16. Canonical form: receivers do not check that new events are canonical, and schema encodings are delegated to Effect's version — minor

**Where.** `spec/event-id.md:48–56` (NFC on encode; NUL refused; dates are "whatever the schema encodes them
to"), `:109–110` (a receiver re-hashes "as given").

**Scenarios.**
1. A phone whose engine lacks or mis-implements `String.prototype.normalize` (Hermes builds have differed here)
   writes an NFD name. The hub re-hashes it as given, and the id matches, so the event is admitted, violating the
   NFC rule. A hub-authored copy of the same fact gets a different id. A device that sends U+0000 passes the
   re-hash and then fails at the `jsonb` insert as a storage error, not as `PayloadNotCanonical`.
2. `S.DateTimeUtc` encodes as `"2026-01-01T00:00:00.000Z"` in Effect 4.2.1 (tested). If a later Effect version
   drops the `.000`, two writers on different Effect versions give the same fact different ids.

**Fix.** Admission and `insertReplicatedEvent` check the §3 rules on events newer than the store's id-format
activation (NFC, no NUL, no lone surrogate, integral `occurredAt`) and refuse with `PayloadNotCanonical`. The test
vectors pin the encoded form of each built-in schema the library recommends for payloads (dates, BigDecimal,
`Geo` types). The library wraps them, so an Effect upgrade that changes an encoding fails the vectors instead of
forking ids. The vector suite runs under Hermes as well (`operations.md` §5 already has a Hermes job).

---

## Checked and found sound (not findings)

- **Erasure keeps ids and lineage.** A commitment verifies without the value. Stubs and known ids carry no
  personal plaintext. Rehashing needs only the stored form. As designed, this holds.
- **The dictionary attack on commitments** is closed by a 128-bit secret salt. R2B-03's derived salt keeps that
  property as long as `draftSeed` and the derivation keys stay secret.
- **`hub` tags in a device chain** are refused by class whatever the backlinks say, so B-01's original grant
  escalation is closed. R2B-01 concerns `device` tags only.
- **Read-your-writes by position across a filtering feed** (B-08's fix): watermarks past dropped events make the
  wait terminate. R2B-12 concerns sources the waiter does not know.
- **Effect 4.2 provides the building blocks the sketches assume**: `Schema.TaggedError`, `Effect.serviceOption`,
  and `Context.omit` for running requirements without `Actor`. Checked in `effect@4.2.1`'s declarations.
- **Number canonicalisation:** `-0` and `1e21` serialise as JCS expects in V8 (`0`, `1e+21`).
