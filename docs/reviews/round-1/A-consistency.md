<!-- Saved verbatim from the review thread "Review R1-A: consistency and contradictions across the design" (T3 delegate task 9aee88d8-d0a1-4588-bec6-7a361584aa8d). The thread's final message summarised and pointed to this file; the file's full text follows unchanged. -->

# Review round 1, reviewer A: consistency and contradictions across documents

Checkout: `/home/hfahmi/work/oss/graph-eventstore`, branch `plan/integration`, commit `3a27a08` (read only; nothing
modified). Paths below are relative to `docs/`. Shorthand: **todos** = `plans/2026-12-10-rebuild-todos.md`;
**storage** = `architecture/storage-classes.md`; **placement** = `architecture/dynamic-placement.md`; **registries** =
`architecture/composable-registries.md`; **authz** = `architecture/authorization.md`; **authn** =
`architecture/authentication.md`; **alchemy** = `architecture/alchemy-integration.md`; **blob** =
`architecture/blob-storage.md`; **space** = `architecture/deployment-design-space.md`; **cf** =
`architecture/cloudflare.md`; **target** = `architecture/target-api.md`; **cmp** =
`evaluation/2026-12-10-alchemy-domain-comparison.md`; **eval** = `evaluation/2026-12-10-interface-evaluation.md`;
**dec-contract / dec-vocab / dec-identity** = the three files in `decisions/`.

Every finding quotes the lines it rests on. Counts: **2 blockers, 18 major, 16 minor** (36 findings).

---

## Blockers

### A-01 (blocker). The Cloudflare and verification todos still build declared scope roots and the home rule

- **Todo side.** todos:1051-1062 (C01): *"registry additions (`scopeRoot: true` on a tag; `home: "<backlink key>"` on
  the others)"*. todos:1109-1131 (C06 "the scope store", C07 "Router.ts (home scope from the registry declaration
  …)"). todos:1406-1420 (C17 "Scope object", "Depends on: C01"). todos:1445-1453 (C20 "Add to C01: the cross-scope
  protocol and the home-rule law"). todos:1339 (V06): *"the home-rule check (every tag has exactly one home path)
  once C01 lands"*.
- **Owner side.** placement:5-10: *"no scope or home rule declared in the registry … The earlier map … still leaned
  on declared scope roots. This document is the alternative without them."* target:386: *"Nothing about placement
  is declared in the domain beyond horizon tags."*
- **What was meant to fix it and did not.** placement:1023-1024 (P01): *"edit `docs/plans/2026-12-10-rebuild-todos.md`
  (mark C01, C06, C07, C17, C20 as superseded or reworded)"*. The todo file has no such mark (`grep -i supersed`
  finds none in wave 6). Three documents name three different successors for C01: P01 (placement:1021; alchemy:668
  *"when C01's successor (P01) lands"*), P16 (alchemy:656 *"Superseded in substance by P16 (units, not scopes)"*;
  placement:1194 P16 *"replaces the scope-object todos of wave 6"*).
- **Why blocker.** An implementer taking wave 6 in order builds the up-front partition declaration the owner
  rejected as "aggregates by another name".
- **Resolution.** In todos: mark C01 and C20 **withdrawn** (record only), with one line pointing at P01 (the decision)
  and P02/P03 (keys and footprints). Rename C06 "the unit store", C07 "unit router" re-pointed at P11
  (placement map and router); delete the home-scope routing and the "copy on `MissingCausalParent` and retry" path
  in favour of P11/P18. C17/C18 depend on P16 instead of C01. Drop the home-rule check from V06. One successor
  statement everywhere: *"C01 → P01 (decision); C06–C07, C17–C18 → P16 bindings"*.

### A-02 (blocker). The sync gate still re-authorizes synced events, against decision 1

- **Owner side.** dec-identity:94-107: *"An event that reaches the hub by sync is a fact … sync authenticates who
  recorded it … and checks what the device may *receive*, but never re-authorizes stored events … The authorization
  study's sync-acceptance part of todo A06 and step 6 of the authentication example change accordingly."*
- **Text that did not change.** authz:1001-1013 (A06): *"`authorizeChain` from `append` permissions and actor binding;
  `asOf: "RECEIPT" | "OCCURRED"` with a maximum lateness … Done when: … a device with a revoked grant is refused new
  events under RECEIPT, has earlier-occurred events accepted under OCCURRED"*. authz:773-778 (§5.8): *"The `append`
  permission declares the rule: `asOf: "RECEIPT"` (refuse …)"*. authz:695: *"The authority re-checks on receipt with
  an "as of" rule"*. authz:879: *"The sync gatekeeper | `Sync.hub({ authorize: policy })`"*. authz:1182-1184 (open
  question 6) still open. authn:928-930 (step 6.4): *"`authorizeChain`: the tag's `append` permission is evaluated
  against the event's parents."* authn:1021-1030 (I05): *"`src/SyncServer.ts` (chain check; shared with A06)"*.
- Only banners say otherwise (authz:32-36 *"narrows todo A06 to the receive side"*; authn:1207-1211). An implementer
  reads the todo body.
- **Resolution.** Rewrite A06 as **"the receive gate"**: `canRead` and `Selection.standing(policy)` only; delete
  `authorizeChain`, `asOf`, and the RECEIPT/OCCURRED done-when; add "a device-recorded approval-needing act is a
  request event (`…Requested`)" to its fixture. Strike §5.8 "Offline acceptance (C33)" and table row 695; close OQ6
  as decided. In authn §8 step 6, replace 6.4 with "authentication of the recording device and of the actor
  backlink (I05)". Keep I05's actor-backlink-equals-caller check but move it out of "shared with A06" into an
  **authentication** check on the hub (it is "who recorded it", which the decision allows).

---

## Major

### A-03. The design-space study, Cloudflare study and both evaluations still recommend declared scopes, with no banner

- space:53-55: *"make scope a *logical* concept in the library first (declared in the registry …)"*; space:651-652:
  *"Make scope logical and declared before making it physical (D1a). Add the home rule and scope roots to the
  registry"*; space:669 (13.3 item 8): *"commands carry their scope"* (D4a; table row space:628).
- cf:187-198: *"The registry declares scope roots and, per tag, which backlink leads home"*.
- cmp:66-68: *"Scope decision C01 maps cleanly: their object per aggregate instance is our object per scope root"*.
- eval:290, 505-510: *"pulls declared scopes"*, *"ours would host scopes per root"*.
- Conflicts with placement:5-10 and the owner direction. target:425-427 acknowledges *"The design-space study (PR
  #3) recommends starting from logical, declared units; the owner has rejected fixed scopes"*, but the studies
  themselves do not say so.
- **Resolution.** Add a "Superseded on placement (2026-12-11)" banner at the top of space, cf and cmp (like eval:5-7
  does for Alchemy), pointing at placement and P01. Keep the map (sections 2-12) as analysis; mark 13.3 items 1 and
  8 and D1/D3/D4 as superseded.

### A-04. "Requirement" was decided; T35 and the module analysis rename to "precondition"

- dec-vocab:82-84: *"Command "invariants" are called "requirements". The builder already says `.require` and
  `requirements`."*
- todos:682-692 (T35): *"`DomainPrecondition.ts` → `Precondition.ts` … "Precondition" replaces "invariant" in every
  identifier, comment and README line"*. module-analysis:443: *""Precondition" everywhere; "invariant" is reserved
  for the law of section 5.3"*. todos:664-671 (T34), registries:713-724 (R04 "`.require` accepts a precondition of
  another registry"), todos:898-899 (T48 README "preconditions").
- **Resolution.** T35: `DomainPrecondition.ts` → `Requirement.ts`; "Requirement" replaces both "invariant" and
  "precondition" in identifiers (`PreconditionViolationError` → `RequirementFailed`, `definePrecondition` →
  `Requirement.make`). Same word in T34, T48, R04's title, module-analysis:443 (add a "superseded by dec-vocab
  item 4" note).

### A-05. `requires` names two different things

- todos:653 (T33): *"`.requires(Tag)` adds a service to the command's requirement channel"*.
- dec-vocab:83: the builder's `.require` is the **requirement** (domain rule). target:234: `requires: { held:
  DeviceStillHeld.with(…) }` (requirements).
- So `.require(x)` (a domain rule), `.requires(Tag)` (an Effect service) and `requires: {}` (domain rules) coexist.
  The Effect term "requirements" (the `R` channel) adds a fourth sense.
- **Resolution.** Commands declare services with `.uses(Tag)` (or `.provides`-free: read the ambient `Actor` from
  `R` with no builder call, as target:248 already does). Reserve `require`/`requires`/"requirement" for domain rules;
  say "services" or "the environment" for the `R` channel in every document.

### A-06. Three incompatible `Actor` shapes

- authz:436-442: `person: Id("PersonHired")`, `device: S.optional(Id("DeviceIssued"))`, `presented`, `regions`,
  `strength: Actor.Strength // 4: methods, level, authenticatedAt`; used as `actor.strength.level >= 2 &&
  DateTime.distance(actor.strength.authenticatedAt, now)` (authz:461-462).
- authn:90-101: `account: Id("AccountOpened")`, `person`, `device: S.optional(Id("DevicePaired"))`, `service`,
  `emails`, `regions`; plus `authentication: { method, strength, at, … }` (authn:108), with `Actor.Strength =
  "NONE" | "BEARER" | "SINGLE" | "MULTI" | "HARDWARE"` (an enum, authn:134), and `identity`, `actingFor`.
  authn:113-114 claims *"the rest is the same value"*, which is not true (device tag, strength shape, `account`).
- target:248-250 reads `actor.account`; todos:657 (T33) names the service `CurrentActor`; target and authn name it
  `Actor`.
- **Resolution.** authn §2.2 is canonical (it owns the actor; authz:430-431 says *"the real one belongs to the
  authentication study"*). Update authz §5.2 code to `actor.authentication.strength` with `Actor.atLeast("MULTI")`
  and `actor.authentication.at`; `device: Id("DevicePaired")`; add `account`. T33's test service is `Actor`. Merge
  A02 and I02 into one todo (they already share `src/Actor.ts`, authn:977-978).

### A-07. The target API's `OpenCase` contradicts decision 4 and its own registry

- target:124-127: `CaseOpened` declares `backlinks: { about: [...] }` only. target:249-251 then appends `backlinks:
  { about, openedBy: actor.account }`, which the registry does not declare.
- dec-identity:114-119: *"Actor backlinks are role-named and only on acts. "This person did this" is a declared
  actor backlink on act events."* authn:415-419: *"`backlinks: { openedBy: actor("AccountOpened") }` … the command
  pipeline fills it from the `Actor`"*. authn:1029 (I05 done-when): *"the example's `OpenCase` no longer mentions the
  actor in its handler"*. The example's `hr` domain has no `AccountOpened` tag.
- **Resolution.** In target §1 declare `CaseOpened.backlinks.openedBy: actor("AccountOpened")` (and an identity
  domain owning `AccountOpened`, or `actor("PersonHired")`); delete the `yield* Actor` line from `OpenCase.handle`.

### A-08. The target API still uses `Authz.byCone` and a hub "authorize" option

- target:308 `Sync.hub({ authorize: Authz.byCone(registry) })`; target:375 `authorize: Authz.byCone(registry)`.
- authz:3-4: *"It replaces the `Authz.byCone(registry)` placeholder of the target API … with a design"*; authz:931
  (A01 done-when): *"the target API sketch names `Access` in place of `Authz.byCone`"*.
- With A-02, the hub option is a receive gate, not "authorize".
- **Resolution.** target §6: `Sync.hub({ receive: Access.receiveGate(policy), authenticate: … })`; §8:
  `Api.make(Company, { expose, access: policy })`; add a short §4 line showing `Access.policy` as the separate
  authorization stage (owner: authorization ≠ requirement ≠ authentication).

### A-09. Contract rule 1 and rule 1′ are both stated as current

- dec-contract:9-15: *"No store accepts it and stores a shortened lineage, because every lineage query … relies on
  the ancestor closure being complete."* Unchanged.
- target:294-295: *"Contract rule 1, restated for copies (P18): a direct parent is present or a known stub …"*, written
  as settled. placement:1214-1226 (P18) *"Depends on: … the owner's answer to O4"* (not given).
- storage:367 (K2) and blob:391 lean on rule 1 as written; cf:195-198 and C07 (todos:1126-1129) use
  `MissingCausalParent` as the trigger to copy ancestors in, which rule 1′ (stubs) changes.
- **Resolution.** Owner answers O4. Until then target §5 says "proposed (P18)". When accepted, P18 edits dec-contract §1
  with a dated amendment ("1′"), and K2 cites the amended rule; C07's copy-on-refusal path is dropped (A-01).

### A-10. Storage classes are declared through `group`, which must not reach run time

- storage:419-428: *"On the tag, with a group default"* … `.group("DataCollection", { storage: StorageClass.default
  })`; storage:768 (S02 decision 3: *"with a group default"*); storage:794 (S04 *"`.group` default"*).
- dec-vocab:68-70: `group` → `domain`, *"a plain label"*. registries:621-624: *"The domain is never in … a column, a key
  or a wire message … No run-time code path may branch on the domain. Stores, sync, placement … read tags and
  backlinks."* target:39: *"There is no domain at run time: storage, sync, placement and authorisation never read it."*
- **Resolution.** Remove the group default from S02/S04 and storage §4.4. If a shared default is wanted, it is a
  plain value spread into each `.add` (`storage: pingStorage`) or a deployment-side per-tag map (the existing store
  override), never keyed by domain.

### A-11. Free tags are both derived (placement) and declared (storage traits)

- placement:31-34: *"A tag with no watch shape needs no authority … The map's "two write classes" are a
  consequence, not a declaration."* placement:1046-1059 (P03): `Footprint.freeTags(registry)` derived.
- storage:791-800 (S04): *"`leaf` and `contexts: "never"` are declared and enforced … a command whose context or
  filters name a `contexts: "never"` tag is refused at registration"*; target:106 `traits: { leaf: true, contexts:
  "never" }`.
- Owner direction: horizon tags are the one accepted up-front declaration.
- **Resolution.** Derive both: `leaf` = no tag backlinks it (from the registry); "free" = no watch shape (P03). A
  storage class may *require* them (`StorageClass.series` refuses a non-free, non-leaf tag at `seal()`), so the
  check stays but the declaration goes. Drop `traits` from target §1 and S04; S02's decision (2) becomes "a class
  states the derived properties it needs".

### A-12. The observation write path is designed three times

- storage:621-625 (§4.11) and storage:908-916 (S11): *"a `contexts: "never"` class may have its own position
  sequence and skip the append lock"*.
- placement:1171-1179 (P14 *"Free appends outside the root … ingest units"*) and placement:1085-1094 (P06 key-vector
  positions).
- space:318-337 (T6 *"A lane per write class"*), space:629 (D5).
- Owner: optimisations are per-tag layers, never a parallel subsystem. Three todos (S11, P14, P06) decide overlapping
  position models for the same pings.
- **Resolution.** Fold S11 into P06/P14: a "lane" is not a concept; free tags get no authority (P14), and positions
  are whatever T26 decides (A-13). Delete S11, or keep it only as a measurement that P14 cites.

### A-13. Positions: T26 is single and scalar, P06 makes them vectors, K5 forbids a second space

- todos:531-539 (T26): one opaque `Position`, *"captureContext returns `{ at: Position, … }`"*.
- placement:1085-1094 (P06): *"`Position` encodes `(unit, epoch, position)` per key"*; placement:88: *"A cursor is
  `(unit, epoch, position)`"*.
- storage:370 (K5): *"One position space per store (rule 2). A class does not get its own unless it declares a lane"*.
- **Resolution.** T26 is the place to decide the shape; add P06's key-vector and the epoch as an explicit option
  in T26's "Content to settle", with K5 citing T26. P06 then depends on T26's decision, not on its own.

### A-14. Todo-id collisions: S (storage) vs S (surfaces) vs S (spikes)

- Storage S00–S11 (storage:729-916) vs surfaces S01–S03 (todos:1457-1482). Spikes S1–S8 (space:639-646).
- Same id, different todo, in one document: target:30 *"S01–S03 (surfaces)"* vs target:308 *"persists each chain in
  one transaction (S01)"* (storage S01). alchemy:755 *"the storage-class `Layout` (S03)"* vs alchemy:894-897 (L13)
  *"uses S01–S03 … Depends on: S01, S02, T33"* (surfaces). target:427 *"Spike S1"*; placement:65, 691 (S1 subsumed by
  P19, no todo id).
- **Resolution.** See the renaming table: storage → **`SC00–SC11`** (`K` is taken by storage rules K1–K8);
  surfaces → **`U01–U03`**; spikes → **`X1–X8`** (X1 closed by P19).

### A-15. Other id spaces collide with todo prefixes

| Collision | Evidence |
|---|---|
| authz check catalogue C01–C34 vs Cloudflare todos C01–C20 | authz:138-145 (`C01 Ownership by a direct backlink` …); blob:683 *"its catalogue item C26, todo A13"*; authn:109-111 *"its C06, C07"*, *"its C24"* |
| authz laws A1–A9 vs authz todos A01–A18 | authz:997 *"(law A7)"* inside A05; authz:1012 *"(law A9)"* inside A06 |
| placement laws L1–L15 vs Alchemy todos L01–L17 | placement:840-844 (`L1 Key soundness` …); placement:1034 *"law L1"* |
| placement experiments E1–E10 vs todos E01–E03 | placement:1066 *"experiments E1 to E3"*, :1083 *"run E4 first"*, :1235 *"experiment E10"* |
| design-space topologies T1–T8 (and T1b) vs todos T01–T49 | space:174-358; placement:313 *"T1b"* |
| rule kinds R1–R7 vs registries todos R01–R07 | cmp:297-305; todos:1336 (V06 *"checking R1 … R2 … R3"*); placement:703 *"wave 7's R4"* |
| decisions D1–D8 vs RouteLab's D11 | space:623-632; authz:1091 *"(RouteLab D11)"* |
| open questions Q1–Q6 (blob), O1–O15 (placement), Q5/Q11 (authz) | blob:861-866; placement:1028; authz:302, :771 |

- **Resolution.** Only todos carry a letter+two-digit id. Catalogue and law ids get a namespace word: `authz-check-C01`
  → **`AC01`**, laws **`law:access-1`**, **`law:placement-1`**, experiments **`exp-1`**, topologies **`topo-1`**, rule
  kinds by name (`Rule.invariant/stable/sometimes`, "under merge") not R-numbers, decisions **`DS-1`**.

### A-16. Wave-6 todo bodies were not amended for the Alchemy corrections; three todos build one unit host

- todos:1406-1420 (C17): *"`ObjectStorageKv.ts` (an adapter from `ObjectStorage` to `ListenableKeyValueStore`)"*,
  *"`exclusive` around the commit"*, goal *"one scope-object implementation that runs on Cloudflare, Rivet, Effect
  Cluster and memory"*. cmp:60-63 agrees (*"A scope object written against it runs on all four"*).
- alchemy:68-76: *"C17 assumes a thin adapter … The adapter is a write-through mirror with its own commit rule, not a
  cast"*; alchemy:586 *"C17 stays behind C18 in priority; the neutral host is a second declaration, not the
  foundation"*; alchemy:664-665 (amendments: `storage.transaction`, `declareHostClass`).
- todos:1422-1433 (C18) says *"declared through `@alchemy.run/cloudflare`"*, alchemy:665 *"Declare the class with
  `declareHostClass`"*.
- Overlap: C17/C18 (todos), L09/L10 (alchemy:848-870, *"Makes C18 concrete"*, *"Makes C17 concrete"*), P16
  (placement:1192-1200, *"replaces the scope-object todos of wave 6"*).
- **Resolution.** One owner per layer: P16 = the `UnitHost` port; L09 = Cloudflare SQL binding (absorbs C18); L10 =
  `ObjectHost` binding with the write-through mirror (absorbs C17). Delete C17/C18, leaving a pointer. Apply the 75
  amendment rows of alchemy §5 into the todo bodies (or link each todo to its row); a table in another file is
  not read by whoever picks up the todo.

### A-17. C19 was split, B14 duplicates L11

- alchemy:667: *"C19 | Split into L05 … and L06"*; alchemy:801, 815 (*"Takes over the first half / second half of
  C19"*). todos:1435-1443 still has C19 whole; target:31 cites *"C17–C19"*; blob:889 (B14) *"After B07, C17–C19"*.
- B14 (blob:1084-1092: *"`BlobStore.r2(bucket)`, `BlobStore.s3(bucket)` … the presign bindings; lifecycle"*) and L11
  (alchemy:871-878: *"`SegmentArchive` and `BlobStore` over R2 and S3 … presigned upload and download; lifecycle
  from `retain`"*) are the same deliverable. alchemy:238 still says *"Blobs (study pending)"*.
- **Resolution.** Delete C19 (pointer to L05/L06). Merge B14 into L11 (L11 owns the bindings, B14 becomes "the
  `blobs` option of `GraphEventStore`" or is dropped); B14 depends on L04/L11, not C17–C19. Update alchemy:238 to cite
  blob.

### A-18. Sync frames: one word, two protocols, and S07 targets a protocol P17 replaces

- storage:637-640: a *frame* is *"A run of events of one tag with a class wire … No ids"*. placement:1112 (P08):
  *"frames `Data`, `Have`, `Seal`, `Digest`, `Watermark`"* (protocol messages). blob:1016 (B09): *"the blob section of a frame"*.
- storage:845-858 (S07) extends `SyncProtocol.ts`/`SyncClient.ts`; placement:1202-1212 (P17) moves devices onto the
  feed protocol (P08). blob:1016 (B09) already writes *"or their successors after P08 and P17"*; S07 does not.
- **Resolution.** Rename the storage-class unit to **"columnar batch"** (or "block"); "frame" = a feed-protocol
  message. S07 becomes "columnar batches in the feed protocol" and depends on P08 (with an interim path on today's
  protocol only if P08 is later than needed).

### A-19. Wrong todo ids for the command surface

- target:23 *"named ids plus a commit token | T35"* — returns are T32 (todos:632 *"A command returns what it
  created"*); commit tokens are P09.
- target:24 *"an ambient `Actor` service | T34"*; authz:906 *"T34 (ambient actor)"*; authz:940 *"an adapter from
  `withUserData` until T34"*; authz:995 (A05) *"T34 for the final form"*. The ambient context is T33 (todos:646
  *"Request context replaces `userData`"*); authn:984, 1027 cite T33 correctly.
- **Resolution.** Replace with T32 (+P09) and T33.

### A-20. Two owners for command footprints; V06 also carries the obsolete home rule

- todos:1334-1339 (V06): files `laws/Footprint.ts`, *"`Footprint.of(command)` (source tags, emitted tags,
  pinned-filter tags)"*.
- placement:1046-1052 (P03): new `src/Footprint.ts`, *"folds in V06's planned `laws/Footprint.ts`"*.
- **Resolution.** P03 owns `Footprint` (core, key-level); V06 consumes it and drops its own; drop the home-rule check
  (A-01).

---

## Minor

### A-21. Retention words differ between storage classes and blobs

- target:113-114 and storage:442-443: `retain: { hot: "90 days", then: "archive" }`, `device: { keepSynced: "14 days" }`.
- blob:200-201: `keep: { hot: "1 year", then: "cold" }, // server retention, in the storage classes' vocabulary`,
  `device: { keep: "until-held-upstream" }`; blob:542 *"The field's `keep` uses the storage classes' words"*.
- **Resolution.** One key and one value set for both: `retain: { hot, then: "archive" | "cold" | "delete" }`,
  `device: { retain: "14 days" | "until-held-upstream" | "pinned" }`.

### A-22. K2 says a class never leaves the transactional store; the archive tier does

- storage:367 (K2): *"So a class lives inside one transactional store, never in another backend."* blob:391-393 uses
  this to keep blobs out of classes.
- storage:879-884 (S09): *"sealed windows of a class leave the hot store as segments"* into a `SegmentArchive` (R2/S3,
  alchemy:236).
- **Resolution.** Restate K2: "a class's **append** commits in one transactional store; sealed windows may move to
  an archive port with the same read contract (`ColdRangeUnavailable`)". blob §4.7 then argues from the append side.

### A-23. "Leaf" means two things

- dec-contract:38-39: *"leaf filters (tag, window, ids, payload predicate, `tracesTo` lineage)"*; placement:80.
- storage:791 / target:106 `traits: { leaf: true }` (nothing backlinks the tag); authn:1026 (I05) *"a tag with the
  `leaf` trait"*.
- **Resolution.** Keep "leaf" for filters (decided). The tag property becomes **"terminal tag"** (and is derived, A-11).

### A-24. "Anchor" means three things

- placement:81-83: an ancestor id in a conflict key; *"Family | All keys with the same anchor id"*.
- storage:433: `anchor: "userLogin", // rows cluster and index by this backlink` (a backlink key).
- authz:447, :473-489: a relation's `anchor: (g) => g.person` (the object a grant is about).
- **Resolution.** placement: "anchor" (an id); storage: **`clusterBy`** (a backlink key); authz: **"object"** or
  **"resource"** leg (`on`/`holder`), avoiding the clash.

### A-25. One concept, four names: scope / cone / family / selection

- target:299 *"A device subscribes to the cones it needs"*, `Selection.cone(courier)`; space:34 *"(T4) a unit per scope
  (cone)"*; placement:83 *"Family: all keys with the same anchor id"*; eval:290 *"declared scopes"*; todos:932
  `scopeProgress`; todos:224 `concatAllScoped`.
- **Resolution.** **cone** = the events tracing to an id (a read/sync set; no authority); **family** = placement's
  unit of ownership (keys of one anchor); "scope" is retired outside "in scope / out of scope". Rename
  `scopeProgress` → `syncProgress` (already in T28's note) and `concatAllScoped`.

### A-26. `commutes` is called a "rule", and the owner's example differs between documents

- registries:151-155: *"it is a commutativity rule, not a precondition"*; authn:929 *"The domain's own rule still
  applies … `commutes` checks"*; space:702 *"`src/Commutativity.ts` (enforces that two backlink paths reach the same
  event; it is not operation commutativity …)"*. dec-vocab:83-84 reserves "rule" for verified statements.
- registries:145 `rule(path.assignment.courier.person, path.deviceIssue.holder)` vs target:99
  `rule(path.assignment.courier, path.shift.courier)` for the same owner example.
- **Resolution.** Call it a **path agreement** (`agree: (path, same) => [same(a, b)]`), a structural requirement
  checked on append; one form of the example in both documents.

### A-27. `Rule.invariant` versus T35's grep

- todos:692 (T35 done-when): *"`grep -ri invariant src README.md` finds only the sentence that distinguishes the two
  words"*. todos:1333-1335 (V06): new `Rule.ts` in the core package with `Rule.invariant`; target:320.
- placement:701-703 sanctions *""Invariant" then names only a kind of rule"*.
- **Resolution.** Either rename the kind `Rule.always` (pairs with `Rule.sometimes`), or loosen T35's done-when to
  "only as a rule kind".

### A-28. Capability names disagree

- target:279 `Sequenced`, `Prunable`, `SyncDevice`. todos:564-565 (T28): `Sequenced`, `Frontier`, `Prunable`; sync
  ports `SyncQueue`, `SyncInbox`, `SyncStatus`. todos:932 (T28 note): *"one `head { current, changes }` on
  `Sequenced` (the safe head) replaces … `safeFrontier`, `safeFrontierChanges`"* — which removes the reason for
  `Frontier`, yet T28's done-when (todos:577) still tests `Frontier`. placement:1085-1094 (P06) uses "frontier" for per-key rows.
  todos:1113 (C06) *"`Frontier` (frontier = head)"*.
- **Resolution.** Fold the T28 note into the body: capabilities `Sequenced` (with `head`), `Prunable`; sync ports as
  listed; no `Frontier` capability; "frontier" reserved for P06's per-key positions. target §5 lists those names.

### A-29. T28's body and its own scope note disagree on members

- todos:563-564: members `queryStream`, `queryEncodedStream`, `queryCount`; todos:932: *"`query(filters, …)` replaces
  `queryStream` and `queryEncodedStream`; `count`"*.
- **Resolution.** Merge every "scope note" row into the todo body it amends (todos:921-958); a reader of T28 sees one
  list.

### A-30. Decision records multiply and some re-decide what is decided

- authz:922-933 (A01 → new `2026-12-authorization.md`), authn:962-973 (I01 → new `2026-12-authentication.md`, *"the
  open questions of section 10 answered"*), placement:1021-1031 (P01 → new `2026-12-dynamic-placement.md`, including
  *""requirement" in place of "invariant" for commands"*), storage:763-772 (S02), blob B01, alchemy L01.
- dec-identity already answers authn OQ 2, 3, 6, 7; dec-vocab already decides "requirement".
- authz:1179-1181 (OQ4 *"Does a requirement ever legitimately need the actor?"*) is still open, while A01 (authz:927)
  lists *"requirements never see the actor"* and the owner direction says authorization and requirements are
  separate.
- **Resolution.** A01 and I01 become amendments to `2026-12-identity-and-access.md` (one identity-and-access record);
  P01 drops the vocabulary item; close authz OQ4 as decided by the owner direction.

### A-31. A02/I02 ordering

- authz:948 (A02) *"Depends on: the authentication study's actor shape (agree the list first)"*; authn:984 (I02)
  *"Depends on: T33 …; A02"*; authn:977-978 *"the same file as A02"*; authn:971 (I01) *"Depends on: the authorization decision (A01)"*.
- Not a hard cycle, but two todos write one file and each waits for the other's shape.
- **Resolution.** One todo "Actor value" (I02 absorbing A02's typing of the policy), after A-06's shape is fixed.

### A-32. Overlapping Postgres read-path work: T08, E01, T29

- todos:924 (T08 note): *"Replace the hand-written event-cache resolver (PG:173-329) with `SqlResolver.findById`"*.
- todos:1010-1026 (E01): side-table `load` as `SqlResolver.grouped`; *"rebase over T08"*.
- todos:933 (T29 note): *"bound the backlink-migration cache with `Cache.make`"* (the same migration path as E01).
- **Resolution.** E01 also owns the migration cache bound (move it from T29); T08's resolver change lands first and
  is named as E01's base explicitly ("Depends on: T08").

### A-33. Replicated-closure trust stated two ways

- eval:292-293: *"a replicated event's closure is derived locally and never accepted from the peer"*.
- placement:615-617: *"Devices already trust the hub this way: `fetchByFilter` returns `ancestorIds` the device does
  not re-derive"*; placement:1219 (P18) *"`insertReplicatedEvent` accepting a trusted source's closure"*;
  placement:1247 (P20) *"closure sent as `(id, tag)` pairs"*. target:300 *"ids are recomputed by the receiver, never
  sent"*.
- **Resolution.** One sentence in P01/P18 and target §6: "event ids are recomputed by the receiver; ancestor closure
  ids are accepted only from an authenticated server source, never from a device"; correct eval:292.

### A-34. Domain modules presented as decided

- target:37-38: *"Modules form an acyclic graph (decided). They hide nothing; a lint rule watches the surface instead
  (decided)."* dec-vocab:71: *"If domain modules land (R06)"*; registries:610-611 puts R06 at stage 5, after T04 and
  T11.
- **Resolution.** target §1: "if modules land (R06), they form an acyclic graph and hide nothing (decided)"; show the
  annotation-only form (`domain: "HR"` on `.add`) as the first cut.

### A-35. Per-tag declarations have no single slot

- target:50 `horizon: true` (top level); placement:1247 (P20) *"`horizon` and `exclusive` per tag, outside event
  revisions"*; target:106 `traits: { … }`; storage:794 (S04) `traits`, `storage`; authn:1007 (I04) *"a `timeless`
  trait"*. target:50 also cites *"dynamic-placement §7"* for horizons, which are §6 (placement:564, P20 *"section
  6.4"*).
- **Resolution.** One documented list of per-tag options (`domain`, `horizon`, `exclusive`, `timeless`, `storage`,
  actor backlinks), with A-11 removing `traits`; fix the citation to §6.

### A-36. Stale branch citations after the merge

- authz:7-13, authn:3-11, blob:9-12, cmp, target cite `origin/docs/<branch>` and PR numbers (*"on the authentication
  branch (#9)"*, authz:36). All are on `plan/integration` now. alchemy:238 *"(study pending)"*.
- **Resolution.** Replace branch citations with relative paths in one sweep before merging to `main`.

---

## Proposed canonical vocabulary

| Term | Meaning | Use instead of / retire |
|---|---|---|
| **domain** | the registry label for a tag (was `group`); definition-time only, never read at run time | `group` (dec-vocab 1) |
| **requirement** | a domain rule a command checks when it decides, regardless of actor (`.require`, `Requirement.make`) | invariant (for commands), precondition |
| **permission / policy** | authorization: who may act or read; `Access.policy` checked as its own stage at command time | `Authz.byCone`, "sync authorize" |
| **relation** | an authorization relation (grant tag + object leg + holder leg) | "anchor" for its object leg |
| **authentication** | who is acting (`Authenticated` → `Actor`) | — |
| **actor** | the request's value, shape of authn §2.2 (`authentication.strength` enum) | `CurrentActor`, `actor.strength.level` |
| **rule** | a statement over all reachable histories, verified (`Rule.always/stable/sometimes`, "under merge") | R1–R7 numbers; "commutativity rule" |
| **law** | a property the library guarantees and tests (store, placement, access laws) | — |
| **path agreement** | the append-time check that two backlink paths reach the same event (today `commutes`) | "commutativity rule" |
| **filter / leaf** | a filter expression; a leaf is one tag-set + narrowing (dec-contract 3) | "leaf" for tags |
| **terminal tag** | a tag nothing backlinks (derived) | `traits.leaf` |
| **free tag** | a tag no command pins (derived by P03) | `contexts: "never"`, "write class", "lane" |
| **conflict key / anchor** | `(tag, ancestor id)`; the anchor is the id | — |
| **family** | all keys of one anchor; the unit of ownership | scope |
| **cone** | the events tracing to an id; a read or sync selection, no authority | scope, scope root |
| **unit** | one store instance (DB, file, object, phone) | scope object, scope store |
| **horizon** | a tag where a copy's ancestor bodies stop; the one up-front declaration | — |
| **footprint** | keys and reach of a command (P03 + P19) | V06's tag-level footprint |
| **position** | opaque, store-issued; shape decided in T26 (scalar or key vector) | sequence number in the core |
| **frontier** | a per-key position (P06) | `Frontier` capability, "safe frontier" (→ `head`) |
| **storage class** | a per-tag physical layout policy inside a store | — |
| **columnar batch** | a storage class's wire unit (no ids) | "frame" |
| **frame** | a feed-protocol message (`Data`, `Have`, …) | — |
| **retain** | retention policy words for classes and blobs (`hot`, `then`) | `keep`, `keepSynced` |
| **clusterBy** | the backlink a storage class clusters rows by | storage "anchor" |
| **request event** | an offline act needing approval, decided later by an authorized command | sync-time re-authorization |

## Todo-id renaming and merge table

| Current | New / action | Reason |
|---|---|---|
| storage S00–S11 | **SC00–SC11** | collides with surfaces S01–S03 (A-14) |
| surfaces S01–S03 | **U01–U03** | as above |
| space spikes S1–S8 | **X1–X8**; X1 closed by P19, X2 by P04 | as above |
| authz catalogue C01–C34 | **AC01–AC34** | collides with Cloudflare C-todos (A-15) |
| authz laws A1–A9 | **law:access-1…9** | collides with A01–A18 |
| placement laws L1–L15 | **law:placement-1…15** | collides with L01–L17 |
| placement experiments E1–E10 | **exp-1…10** | collides with E01–E03 |
| space topologies T1–T8, T1b | **topo-1…8, topo-1b** | collides with T01–T49 |
| rule kinds R1–R7 | names (`always`, `stable`, `sometimes`, under merge, order-independence, convergence, contract) | collides with R01–R07 |
| C01, C20 | **withdrawn**; successor P01 | declared scopes rejected (A-01) |
| C06, C07 | reword as unit store / router under P11, P16 | A-01 |
| C17 | merge into **L10** | A-16 |
| C18 | merge into **L09** | A-16 |
| C19 | delete; **L05 + L06** | A-17 |
| B14 | merge into **L11** | A-17 |
| S11 (storage) | delete or reduce to a measurement cited by P14 | A-12 |
| A02 + I02 | one todo **I02 "Actor value"** | A-06, A-31 |
| A01 + I01 | one amendment to `decisions/2026-12-identity-and-access.md` | A-30 |
| A06 | retitle **"the receive gate"**; delete `authorizeChain`/`asOf` | A-02 |
| V06 footprint part | moved to **P03** | A-20 |
| T29's migration-cache bound | moved to **E01** | A-32 |
| T35 "Precondition" rename | "Requirement" | A-04 |
| T33 `.requires(Tag)` | `.uses(Tag)` or ambient only | A-05 |
| P06 position shape | decided inside **T26** | A-13 |
| S07 (storage) | on the feed protocol; after P08 | A-18 |
| every "scope note" row (todos:921-958) and alchemy §5 amendment | folded into the body of the todo it amends | A-16, A-29 |
