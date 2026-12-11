# Review round 2, lens A: did round 1's fixes land, and is the design consistent?

Checkout: `~/work/oss/graph-eventstore`, branch `plan/integration`, commit `281ab75`, re-checked at `0d39dde`, whose
only documentation change is three register rows (`3374fde`, see R2A-28). Read only; nothing else was modified.
Paths are relative to `docs/`. Line numbers are those of `0d39dde`. Shorthand: **plan** =
`plans/2026-12-11-rebuild-plan.md`; **todos** = `plans/2026-12-10-rebuild-todos.md`; **ledger** =
`reviews/round-1/ledger.md`; **dec-r1** = `decisions/2026-12-review-round-1.md`; **dec-ia** =
`decisions/2026-12-identity-and-access.md`; **dec-contract** = `decisions/2026-12-contract-rules.md`; **dec-vocab**
= `decisions/2026-12-domains-and-vocabulary.md`; **register** = `decisions/README.md`; **spec** =
`spec/event-id.md`; **pd** = `architecture/personal-data.md`; **tm** = `architecture/threat-model.md`; **authz**,
**authn**, **target**, **queries**, **storage**, **placement**, **blob**, **alchemy**, **release**, **ops**,
**evol** = the files of the same names in `architecture/`; **rl-mig** = `plans/routelab-migration.md`.

**Counts: 0 blockers, 11 major, 22 minor** (33 findings).

**Short verdict.** Round 1 broadly landed. All 87 ledger rows were checked at the places they cite. The plan's
graph is sound: every id in a dependency column exists, no todo depends on a later milestone, each milestone's
table is in dependency order, and the counts per milestone (84 / 29 / 44 / 31 / 55) match the header. Fifteen rows
claimed "applied" are only partly applied (section 1). What matters more are the new contradictions. The fixes
introduced them in four places: the identity rules of the new id spec against the personal-data and reactions
designs; admission's standing check against the owner's text and catalogue item AC32; the milestone of the actor
and authentication todos; and the definition of a stub in rule 1′.

---

## 1. Ledger check (all 87 rows)

Every row was checked at the place it cites. The rows below are claimed **applied** but are partial or wrong. The
other 72 rows (and the four rows already marked **partly**: A-26, A-36, C-01, C-05) say what the ledger says. For
C-01, the dangling-id, cycle and order checks the missing `scripts/plan-graph.ts` would run were run by hand for
this review and pass. C07 being XL is the one exception (R2A-22).

| Row | Ledger says | What is there | Finding |
|---|---|---|---|
| A-08 | `Sync.hub({ authenticate, admit, receive })`, `Api.make(…, { access })` | target is fixed; authz §5.2 still shows `authorize: policy` for both | R2A-09 |
| A-09 | rule 1′ in placement O4, P18 | placement §6.2 still "proposed restatement", with stub levels that differ from the decided rule | R2A-06 |
| A-10 | no domain default in storage | storage:492 still declares `group: "Tracking"` in a design example | R2A-15 |
| A-11 | terminal and free are derived; `traits` dropped | storage:53 "both declared as traits in the registry"; :283, :607 likewise | R2A-15 |
| A-12 | SC11 is a measurement | storage:962 "Build the lane (SC11)" | R2A-15 |
| A-14 / A-15 | ids renamed in all studies | deployment-design-space:111 "spike S1"; authn:112 "its AC06, C07"; authn:227 "the authorization study's Q11"; authz:990 "aligns with T34" | R2A-16 |
| A-16 | amendments folded | plan:1113 (C11) "split by home unit"; plan:1133 (C16) "moved to C18", a withdrawn todo | R2A-17 |
| A-17 | "study pending" replaced by the blob link | alchemy:39-40 and :975 still say the blob study "was not available"; blob:1001 "Alchemy bindings (BL14)" | R2A-16 |
| A-21 | `retain` everywhere | blob:456 `keep: "by-field-policy"`; blob:985 "a keep policy" | R2A-15 |
| A-25 | `concatAllScoped` → `concatAllIndexed` | the plan's T10 title and index row (plan:72, :365) still say `concatAllScoped` | R2A-16 |
| A-28 / A-29 | T28 note folded; no `Frontier` | todos:566-585 (T28 body) still lists `Frontier`, and its done-when tests it | R2A-18 |
| A-30 | P01 drops the vocabulary item | placement P01 is still titled "Record the decision and the vocabulary" | R2A-16 |
| A-32 | migration-cache bound moved to E01 | plan:590 (T29) still has "bound the backlink-migration cache with `Cache.make`" next to the note that it moved | R2A-18 |
| B-10 | role paths in keys | placement:26-28 (summary) still defines a key as `(tag, ancestor id)` | R2A-16 |
| B-13 | restore test with T51 | T51 (0.2) owns a test that needs BK01's `Export`/`Import` (0.3); there is no dependency | R2A-24 |
| B-15 | identity modes | the target sketch declares `identity: "content"` on the exact tag kind B-15 warned about | R2A-07 |
| C-03 | T06, T07, T18, T36b depend on RL02 | rl-mig gives two other lists, neither matching the plan | R2A-23 |
| C-04 | every buried decision has a DR | new decisions were made without one: standing at receipt (R2A-01), actor and authentication todos moved to 0.2 (R2A-03), the AEAD cipher (pd:72-73) | R2A-01, R2A-03 |
| C-19 | splits done | C07 is still XL, against plan:32-33 "no XL remains" | R2A-22 |

B-01 and C-14 were applied as the ledger says, but each now contradicts another new section (R2A-01, R2A-05).

---

## 2. Major

### R2A-01 (major). Admission judges standing at receipt, which refuses offline acts recorded before a revocation. The owner's text does not say this, and catalogue item AC32 says the opposite

- **Owner, dec-r1:7-15:** *"Observations, request events and acts within the device actor's own standing sync
  freely … The hub checks the tag's authoring class and the authenticated author, never the full policy."* The
  hub's check is named as class and author.
- **Fix as written, dec-ia:45:** the `device` class row says the hub checks that *"each act's object lies inside
  the author's standing (the same computation as the receive gate)"*. authz:795: *"admitted if it stayed within the
  device's authoring class and its standing **as the hub knows it at receipt**"*. authz:811: *"its acts inside a
  revoked standing are refused at admission once the hub has stored the revocation"*. tm:50 is the same.
- **Other side, authz:175 (AC32):** *"survey events collected before a removal must still be accepted"*; courier
  form: *"A scan made before the device was returned stays valid"*. authz:1228-1230 (OQ6, marked decided) still
  asks whether the hub should *"accept only what was recorded causally before the device learned of the
  revocation"*. Nothing answers that.
- **Failure:** a field researcher records surveys offline on Monday and is removed from the project on Tuesday.
  The phone syncs on Wednesday, admission refuses every survey act, and the data is lost as a fact. That is
  re-authorization by standing at receipt, which decision 1 ("events are facts") was meant to exclude. It also
  breaks a requirement RouteLab states.
- **Fix:** register a decision (DR-26, 0.2): *"As of when is a device act's standing judged at admission?"* Options:
  (a) at receipt, as written now; (b) at the device's last acknowledged sync before the revocation. (b) is B-11's
  own rule for unpairing, extended to grants: the hub records the last head it acknowledged, and acts at or below
  the device's acknowledged frontier at revocation time are admitted. Recommend (b), plus: an act outside standing
  under (b) is stored as a quarantined request event, not refused, so nothing is lost. Then cite the decision from
  dec-ia item 5, authz §5.8, tm §3 row "standing" and law:access-9 (authz:839), and align AC32.

### R2A-02 (major). Milestone 0.2 ships sync with no receive gate and no source of standing

- **Decision 1, dec-ia:7-14:** sync *"checks what the device may *receive*"*.
- **Plan:** A06 "The receive gate" is milestone 0.4 (plan:1214, depends on A04, A07, SEC02). A03 (relations) and
  A04 (policy) are 0.4. SEC02 (0.2) says (plan:895): *"Standing comes from a function the application supplies
  until A06 derives it from the policy."* No 0.2 todo owns the receive side at all: not SEC02, not T12.
- **target:347-351** shows `receive: Access.receiveGate(policy)`, an `Access` that does not exist before 0.4.
  plan:709 promises *"no sync package ships without admission (SEC02) and a versioned protocol (SP01)"* and says
  nothing about what a device is sent.
- **Fix:** add to SEC02, or as a 0.2 todo "SEC04: interim receive and standing ports", the two hub options as
  application functions: `Sync.hub({ receive: (actor, selection) => …, standing: (actor) => … })`. Keep today's
  `SyncCallerGate.canRead` behind `receive`. Make A06 the 0.4 implementation of both from the policy. Add a row to
  tm §2 boundary 3 ("0.2: application-supplied") and give law:access-9's 0.2 form a fixture.

### R2A-03 (major). The actor, the `Authentication` port and the OIDC adapter are in 0.2 in the plan but in 0.4 in the release table and the RouteLab checkpoints

- **Plan:** plan:41 lists 0.2 as *"… the actor and its authentication port …"*; I02, I03, I05 and I06 are in the 0.2
  index (plan:725-728). authn:983: *"I02 absorbs A02 and, with I03, I05 and I06, moves to milestone 0.2 because sync
  needs an authenticated author"*. RL07 (checkpoint E, 0.2) depends on I06.
- **release:14:** 0.4 is *"actors, authentication port and providers"*, with packages *"`-identity`, `-auth-oidc`,
  `-auth-yielded`"*. I06 creates `packages/graph-eventstore-auth-oidc` (authn:1064-1066) but publishes nothing in
  0.2. rl-mig, checkpoint G (0.4): *"the actor from the `Authentication` port with the OIDC adapter for better-auth
  (I06)"*.
- **Owner, dec-r1:21-27:** *"0.4 identity, access and personal data"*. Pulling the seam into 0.2 is defensible, but
  it is a change to the owner's milestone list and has no decision id.
- **Fix:** add a register entry (or a dated note under DR-G) recording that I02, I03, I05 and I06 move to 0.2.
  Update release:12 (0.2 publishes `-auth-oidc`, or the adapter ships inside `-sync`), release:14 (0.4 is identity
  facts, credentials, devices, sign-in, policy, personal data), and rl-mig checkpoints E/G (I06 belongs to E).

### R2A-04 (major). Personal-field salts break content identity and idempotent append, and the spec's own example of a content fact is a personal field

- **spec:96-97:** content mode is right for *"a fact whose identity is its content (a person hired with a given
  name by a given act)"*. spec:101: `content` is the default for tags with an actor backlink. target:59-60 declares
  that very field `Personal.field`.
- **spec:71-72:** *"`salt` is 16 bytes from a cryptographic random source, generated once when the event is
  created"*. **pd:59:** *"The append step generates a salt per personal value, computes the commitment …"*.
- **Failure:** two recordings of the same person hired by the same act get different salts, so different ids: the
  content example does not hold. Worse, by pd:59 the salt is made at append. A chain retried after a transient
  failure, or re-run by `.retryOnConflict(n)` (todos T34), gets a new salt and a new id, so the retry is a second
  event. spec:104-105 makes exactly this guarantee for nonces ("a retry of the same chain carries the same nonce"),
  but not for salts.
- **Fix (spec §4 and pd §4, before ID01 freezes the vectors):** the salt is part of the drafted event, made when
  the draft is built and reused on every retry, as the nonce is. pd:59 then reads "the draft step". State in spec §5
  that a tag with a personal field has content identity per draft only, so two drafts of the same content are two
  events. Alternatively, derive the salt as `HMAC(subjectKey, tag ‖ fieldPath ‖ occurredAt ‖ backlinks ‖ value)`.
  That keeps content identity, is unreadable once the key is erased, and needs no random source; it also fixes
  R2A-06. Pick one and record it under DR-04.

### R2A-05 (major). Reactions and schedules rely on content addressing for exactly-once, which occurrence nonces and personal salts defeat

- **queries:145-147:** *"The emitted events backlink the triggering event and take its `occurredAt`, so a retry, a
  duplicate delivery or a second replica running the same reaction produces the same ids: exactly-once append comes
  from content addressing, with no outbox table."* **queries:148:** *"Schedules are reactions to time-bucket events
  appended by a `Schedule` port."*
- **spec:102:** `occurrence` mode is *"required, by a `seal()` lint, for tags with neither an actor backlink nor a
  declared natural key"*, with a random nonce. A time-bucket event has no actor backlink, so it is `occurrence`.
  Every replica's `Schedule` port then appends a distinct bucket event, and each fires the reaction. An emitted
  event with a personal field gets a fresh random salt (R2A-04).
- **Fix:** spec §5 gains a rule for derived events: the nonce of an event emitted by a reaction is
  `H(trigger id ‖ reaction name ‖ index)`, and so is the salt if salts stay random. Time-bucket tags declare a
  natural key (`identity: { key: ["bucket"] }`, content mode). queries §8 cites both. DR-33's text should say
  exactly-once holds only under these rules.

### R2A-06 (major). Rule 1′ says a stub is "id and tag"; placement says a stub carries the closure and backlink paths, and still calls rule 1′ "proposed"

- **Decided, dec-contract:30-33:** *"a direct parent of a held event is either present or a known stub (its id and
  tag); any other ancestor is at least a known id (it appears in a held event's ancestor closure)"*. dec-vocab:61
  agrees.
- **placement:619-620 (§6.2):** *"Stub | `id`, `tag`, closure ids, backlink paths: `ParentMeta` plus the id |
  Appending or inserting a child under it …"*; *"Known id | `id`, `tag`"*. **placement:622:** *"Rule 1′ (proposed
  restatement)"*.
- **Why it matters:** appending a child under a parent needs the parent's closure, to derive the child's, and its
  backlink paths, for path agreement and role-path keys. With only "id and tag", a copy cannot accept the child
  that rule 1′ exists to allow. P18 will implement one of the two definitions.
- **Fix:** the owner amends dec-contract §1′ (dated) to placement's three levels: stub = id, tag, closure ids,
  backlink paths; known id = id and tag. Update dec-vocab:61, drop "proposed" at placement:622, and change
  "commutativity" at placement:619 to "path agreement".

### R2A-07 (major). The target sketch declares the location ping `identity: "content"`, which the spec's lint refuses and which is the bug B-15 found

- **target:113-119:** `CourierLocationCaptured` with `backlinks: { shift: "ShiftStarted" }` and no actor backlink
  (*"an observation"*); `identity: "content", // one reading per shift per millisecond is one fact`.
- **spec:102:** `occurrence` is *"required, by a `seal()` lint, for tags with neither an actor backlink nor a
  declared natural key (`identity: { key: [...] }`)"*. register DR-05 is the same. B-15 (round 1): *"A ping stream
  with a stationary phone … produces collisions."*
- The slot's syntax differs too: target uses a string, `identity: "content"`; spec uses `identity: { key: [...] }`
  for a natural key.
- **Fix:** in target §1 write `identity: "occurrence"`, or a natural key if one exists (for example
  `identity: { key: ["shift", "occurredAt"] }` with the collision accepted and documented). Give the slot one
  syntax in spec §5, target §1 (target:46-47) and DR-05: `identity: "content" | "occurrence" | { key: [...] }`.

### R2A-08 (major). A personal field on a horizon tag is forbidden in one document and the example in another

- **pd:52-53:** *"A tag with a personal field cannot be a **horizon** whose body copies need (`dynamic-placement.md`
  §6): copies past a horizon hold ids only, which is what makes them safe."*
- **target:57-61:** `PersonHired` with `name: Personal.field(…)` **and** `horizon: true`.
- pd's own reason (copies past a horizon hold ids only) argues that a horizon is the safest place for a personal
  field, not a forbidden one. The rule as worded cannot be checked.
- **Fix:** decide the rule and state it once. Recommended: personal fields are allowed on horizon tags, because
  stubs and known ids carry no payload (spec:84-85 already says so). Delete pd:52-53, or replace it with the actual
  constraint, if there is one (for example "a horizon's stub carries no commitment").

### R2A-09 (major). The authorization study's API sketch still wires `authorize: policy` into the hub and the `Api`

- **authz:622-624:** *"Where it plugs into the target API, replacing `Authz.byCone(registry)`:"*
  `Api.make(Company, { expose: { … }, authorize: policy })` and `const hub = Sync.hub({ authorize: policy })`.
- **Same file, authz:762:** `Sync.hub({ authenticate, admit, receive: Access.receiveGate(policy) })`; authz:779
  `Api.make(Model, { access: policy })`. target:347-351 and :418 agree with §5.7. dec-vocab:39 retires "sync
  authorize".
- A-08 is marked applied, but the first code an implementer of A04 or A05 reads is §5.2.
- **Fix:** replace authz:623-624 with the §5.7 forms.

### R2A-10 (major). The hub refuses events more than 5 minutes ahead of its clock, which strands them forever

- **tm:89-91:** *"The hub refuses an event whose claimed time is more than 5 minutes ahead of its own recorded time
  (`ClockAhead`, an option)"*; register DR-23 recommends it.
- `occurredAt` is in the id (spec:32). An event refused for `ClockAhead` can never be re-sent with a corrected time
  without becoming another event, and its descendants on the device are stuck behind it. authz:809-810 promises
  *"Nothing is dropped silently: a refused chain is reported to the device"*, but a report does not recover the
  data. A phone with a 6-minute fast clock loses a day of pings and every act chained to them.
- **Fix:** quarantine instead of refusing. Store the chain, flag it `ClockAhead` in `syncProgress`, exclude it from
  folds and last-writer-wins stamps until the hub's clock passes its claimed time, or until a hub command accepts
  it. Restate DR-23's recommendation and tm §5 accordingly; TM02's skewed-clock law covers the quarantine.

### R2A-11 (major). The 0.2 decision session does not clear DR-40, which blocks the 0.2 todo I02

- **register:73:** DR-40 (authentication names) blocks I02, and is filed under **0.4** (register:69).
- **plan:709:** 0.2 *"Decisions: DR-20 to DR-25"*. plan:725: `I02 | … | T33; DR-40 | S`, in milestone 0.2.
- The register's rule (register:8-9) is that each milestone starts with an owner session that clears the
  decisions listed for it, so I02, and with it I03, I05, I06, SEC02 and RL07, waits on a session that is scheduled
  two milestones later.
- **Fix:** move DR-40 to the 0.2 table and name it at plan:709. Same consequence as R2A-03.

---

## 3. Minor

### R2A-12. The blob rules make admission evaluate a read permission, and the field example contradicts B-04

- **blob:696-700:** a blob reference is accepted *"in a synced event at admission, only if the actor or device
  staged that hash … or can read an existing event that references it"*. **tm:54:** *"Admission is not the policy:
  no permission condition, relation chain or requirement runs."*
- **blob:689-690:** *"A reviewer who may read an answer but not its photo field cannot read the photo"*: a
  field-level read rule on a plain field. **authz §5.6** (B-04): *"the policy lint refuses a field-level read rule
  on a plain field"*.
- **Fix:** at admission, accept only "staged by this device" (the readable-event branch is command time only);
  make the photo field a personal or sealed field in the example (BL15), or drop the sentence.

### R2A-13. The spec's "latest revision" can be read as the receiver's registry

- **spec:31:** the payload is *"encoded through the tag's declared schema at its latest revision"*. Under
  evolution's skew rules (evol:30-36), device and hub have different latest revisions; spec:109-110 says the
  receiver uses the stored encoding as given.
- **Fix:** spec:31: "encoded by the author's registry at the revision it writes; receivers hash the stored
  encoding as sent and never re-encode (section 6)".

### R2A-14. The vocabulary's id rule is broken by the renames it decided

- **dec-vocab:80:** *"Only todos carry an uppercase prefix and two digits … Everything else numbered gets a
  namespace word or a different shape"*. Yet dec-vocab:90 decides `AC01–AC34` for the authorization catalogue, and
  placement keeps `O10`–`O15` (placement:1008-1018).
- **Fix:** either rename to `ac-1…34` and `oq-…`, or amend the rule: "except `AC` and `DR-`, which no todo family
  uses".

### R2A-15. Storage classes still declare what the banner says is derived, and still use retired words

- storage:53-54: *"both declared as traits in the registry and checked when it is sealed"*; storage:283
  *"declared: `contexts: "never"` makes pinning a type error"*; storage:607 *"the todos ship the traits before the
  classes"*. The banner says the opposite (storage:6-11).
- storage:492: `group: "Tracking",` in the design example (A-10). storage:962: *"Build the lane (SC11)"*, against
  storage:634-640 (§4.11, lanes are not a concept). blob:456 `keep: "by-field-policy"` and blob:985 (A-21).
- **Fix:** reword §1 item 2 and the comparison row to "required by the class, derived from the registry and the
  footprints"; delete `group` from the example; change :962 to "Revisit P14 with SC11's measurement"; use
  `retain` in blob.

### R2A-16. Leftover old ids and retired terms

- deployment-design-space:111 *"(spike S1)"* → spike-1. authn:112 *"(its AC06, C07)"* → AC07. authn:227 *"the
  authorization study's Q11"* → RQ11. authz:990 *"aligns with T34"* → T33.
- plan:72 and plan:365, T10 *"`concatAllScoped`"*, while plan:368 renames it.
- plan:1374, P05 *"under a safe-frontier fence"* (dec-vocab:65 retires "safe frontier"); plan:1415, P14 *"Free
  appends outside the root"* ("root" retired with scope roots).
- placement:26-28 (summary): a key is *"`(tag, ancestor id)`"*, against placement:85 and dec-vocab:56 `(tag, role
  path, anchor)`.
- placement P01 still titled *"Record the decision and the vocabulary"*.
- alchemy:39-40 *"The blob-storage study … was not committed … align the names once that study lands"* and
  alchemy:975 (A-17); blob:1001 *"Alchemy bindings (BL14)"* → L11.
- Split ids cited whole: evol:76 "T36" (T36b), queries:36 "T36" (T36a), ops:142 "T44", release:78 "T44's pull
  request" (T44a), release:74 "T48's 'Deploying'".
- authn:966 *"0. Decide | … | I01 | The owner"*: I01 is withdrawn.
- **Fix:** one sweep with these replacements.

### R2A-17. Two folded Alchemy amendments contradict their own todo

- plan:1112-1113, C11: *"One unit: no split by home scope."* then *"the Worker's split by home unit uses the
  placement router"*.
- plan:1133, C16: *"the Alchemy half moved to C18"*; C18 is withdrawn into L09 (plan:1685).
- **Fix:** C11's amendment: "the hub's route is mounted by `GraphCloudflare.serve`" (drop the split). C16's:
  "moved to L09". Same edits in alchemy §5 (alchemy:667, :672).

### R2A-18. Todo bodies and plan notes that disagree, where the done-when follows the wrong one

- todos:571-584 (T28 body) lists `queryStream`, `queryEncodedStream`, `queryCount` and `Frontier`, and its
  done-when is *"a type test asserts that requiring `Frontier` from the memory layer does not compile"*; plan:582
  says *"no `Frontier` capability"*. Plan wins, but the test named is for a capability that will not exist.
- plan:313 (T03): capability names include *"`contexts`"*; contract rule 2 makes command contexts core on every
  store (dec-contract:52-53), and T28 has no such capability.
- plan:589-590 (T29): *"The migration-cache bound moved to E01"* and, on the next line, *"bound the backlink-migration
  cache with `Cache.make`"*.
- plan:375 (T11): *"`group` becomes an optional label"*, under a title that renames it to `domain`.
- plan:403, :409, :416, :422 (T32–T35 notes): *"`.read` and `.require` only"*, while T33 (todos:663) adds `.uses(Tag)`.
- authn:1072 (I06): *"Depends on: I03, I04"*, and done-when *"runs a command as the computed account"*, while
  plan:728 drops I04 and the I06 note says the subject is taken as given until 0.4.
- todos:1363 (V06) depends on Q02; plan V06 omits it.
- **Fix:** rewrite T28's done-when ("requiring `Sequenced` from the memory layer does not compile"); remove
  `contexts` from T03's list; delete the T29 and T11 note fragments; append "plus `.uses(Tag)` for services" to the
  T32–T35 note; I06 done-when "runs a command as the subject given by the token"; add Q02 to V06.

### R2A-19. Two names for one refusal, and admission answering with authorization's error

- ops:51, :56: `OptimisticLockError` (retryable, 409); target:305 `ConflictRetryExhausted`; T34 (todos:679, :683) uses
  `OptimisticLockError`.
- authn:1059-1060 (I05 done-when): *"a sync submission whose actor backlink is not the caller is refused with
  `Forbidden`"*; tm:54 says admission is not authorization, and names `AuthoringClassRefused` for its sibling check.
- **Fix:** one name per error in ER01's catalogue (for example `ConflictRetryExhausted` wrapping the last
  `OptimisticLockError`); an admission refusal type, `AuthorMismatch`, not `Forbidden`.

### R2A-20. `Access` lives in two packages

- target:248 `import { Access } from "graph-eventstore-identity"`; authz:448 `import { Access, Actor, Relation,
  Permission } from "graph-eventstore"`; release:14 puts `-identity` in 0.4.
- **Fix:** state once (release §1) which package exports `Access` and `Actor`. `Actor` is needed in 0.1 (T33), so
  it belongs in the core.

### R2A-21. The path-agreement example says one thing and checks another

- target:109-111: *"the phone that scanned was issued to the courier the package is assigned to"* with
  `agree: (path, same) => [same(path.assignment.courier, path.shift.courier)]`. The code compares two couriers and
  never touches the device issue. authz:724-725 repeats the sentence.
- **Fix:** comment: "the scan's shift belongs to the courier the package is assigned to", or add
  `same(path.shift.deviceIssue.holder, path.assignment.courier.person)` if the device is meant.

### R2A-22. C07 is still XL, though the plan says no XL remains

- plan:32-33: *"XL = more than a week, which this plan splits (no XL remains)"*. plan:1419: `C07 | … | XL`; plan:1667
  says "Split into router and outbox", but there is no C07a/C07b.
- **Fix:** split it now (C07a router under P11, C07b outbox and `FeedTransport` sink), or change the sentence.

### R2A-23. The RouteLab audit's dependents are listed three ways

- rl-mig:21: run *"before T06, T07, T18, T24 and T36 land"*; rl-mig:37: *"T06, T07, T18, T36 and T40 depend on
  it"*. Plan: RL02 is a dependency of T06, T07, T18, ID02 and T36b, not of T24 or T40. rl-mig:4 cites *"Todos
  RL01–RL03"*, though the file defines RL01–RL09.
- **Fix:** rl-mig §3 gives the plan's list; rl-mig:4 cites RL01–RL09.

### R2A-24. The restore test needs a 0.3 todo but is owned by a 0.2 one

- ops:26-27: *"A restore test (export, wipe, import, devices reconnect, every event present) runs in the
  conformance suite. T51, milestone 0.2."* Export and import are BK01, milestone 0.3 (plan:958); T51 depends on T13
  and T27d only (plan:736).
- **Fix:** T51's test restores by the platform's own backup (or a store-level snapshot in memory); the export-based
  drill moves to BK01.

### R2A-25. Who defines the registry fingerprint

- evol:24: *"`Registry.fingerprint` (order-independent over modules, L02)"*; plan:1431 (R06, later): *"`Registry.merge`
  yields the fingerprint … define it here"*. L02 (0.1) and EV02 (0.2) need it first.
- **Fix:** T11 or L02 defines `Registry.fingerprint` in 0.1; R06's amendment says "keep it order-independent over
  modules".

### R2A-26. A 0.1 doc depends on a later spike

- release:70 (DOC02, 0.1): *"V10 already writes half of it"*. V10 is milestone later (plan, Later index) and is a
  spike about Alchemy's prover.
- **Fix:** drop the sentence, or make DOC02 cite V08's report.

### R2A-27. P03 is in 0.1 but its vocabulary and law come from later todos

- placement P03: *"`Footprint.shapes(registry)` … law:placement-12 as a static check"*; watch shapes and keys are
  defined by P02 (later) and the decision P01 (later, DR-60).
- **Fix:** P03 defines the watch-shape type it needs itself; P02 extends it with role paths and refinements.

### R2A-28. DR-48 is now decided "first in 0.4", but I14 depends on three other 0.4 todos and the study still gates it on a spike

- Commit `3374fde` (after `281ab75`) marks DR-48 *"decided 2026-12-11: first in 0.4"* and DR-06 and DR-12 decided,
  but leaves all three rows in the register's **Open** tables (register:39, :45, :81), against register:4-6 ("A
  decision moves to **decided** with a date and a link").
- plan, 0.4 index: `I14 | Yielded Auth adapter (pinned beta) | I03, I04, I07; DR-48 | L`, so I14 cannot be first.
  authn:1179 *"I14. Yielded Auth adapter (after a spike)"*, authn:1189 *"Gate: a stated stored-data compatibility
  promise"*, against dec-ia:24-26 (*"built now, pinned to one beta … upgraded by hand"*).
- **Fix:** move DR-06, DR-12 and DR-48 to the Decided table with their record. In the plan, either make I14
  first in 0.4 (put I04 and I07 ahead of it as its only predecessors, and say "first after I07") or reword DR-48 to
  "first identity-provider todo of 0.4". Drop authn's gate and the "(after a spike)" heading, or record them in
  DR-48.

### R2A-29. The old todo file's "For every todo" names the wrong todo

- todos:26: *"Until T01 lands, six test files fail without a Postgres"*. T02 makes tests self-contained; T01 is the
  contract rules. plan:20 has it right.
- **Fix:** T01 → T02, or mark the block superseded by plan "For every todo".

### R2A-30. "Plan wins" hides bodies that a thread will read first

- plan:6-8: *"Where this plan and a todo's detailed body differ, this plan wins"*. The bodies of R2A-18 and C07
  (todos:1137-1150: *"Goal: commands reach the right object; ancestors from other scopes are copied in"*;
  *"Router.ts (home scope from the registry declaration …)"*) still describe the rejected design under a banner.
- **Fix:** for withdrawn or reworded todos (C07 at least), replace the body with the plan's wording instead of
  keeping the original under a banner; T44a or M00's upkeep can do the rest.

### R2A-31. The future-skew and backdating rules need an owner on the device side

- tm:89-91 (hub refuses or flags) and tm row 4 (unpairing by acknowledged head) are hub rules. Nothing in the 0.2
  plan tells a device what to do with a refused chain beyond "reported". T13's device todo does not mention it.
- **Fix:** T13 done-when: "a chain refused at admission or quarantined is shown in `syncProgress` with its reason
  and is never retried forever".

### R2A-32. The salt and key material a device creates offline has no place in the sync protocol

- pd:78-79: *"A device that captures a new subject offline creates the key, uses it, and sends it wrapped for the
  hub with the chain."* evol §3 lists the families that change the wire (T12, SC07, P08, BL09, I12); PD04 is not
  among them, and SP01's version-1 spec describes today's wire.
- **Fix:** add PD04 to evol:57's list and to the plan's SP01 note (plan:803).

### R2A-33. The blind index outlives erasure

- spec:86-87 and pd:64: uniqueness uses `HMAC(deploymentKey, NFC(value))`, kept in the hub's index. pd:83-92
  (erasure) purges sidecars, keys and derived columns, but not the blind index. Anyone holding the deployment key
  can still confirm a guessed value of an erased subject, which pd §9's first law does not test.
- **Fix:** pd §6 step 3 deletes the subject's blind-index rows; pd §9 adds "no blind-index row for an erased
  subject remains".

---

## 4. Owner decisions, checked everywhere

| Decision | Honoured? | Where it is not |
|---|---|---|
| Synced events are facts; never re-authorized | Mostly | Admission's standing check at receipt refuses legitimately recorded acts (R2A-01); the blob possession rule evaluates a read permission at admission (R2A-12); the future-skew refusal discards facts (R2A-10) |
| Per-tag authoring classes checked at hub admission | Yes | Declared in dec-ia item 5, target §1 (`authoring:`), tm §3, authz §5.7, I05, SEC02. The 0.2 standing source is unowned (R2A-02) |
| Salted commitments for personal fields; id spec fixed before 0.1 | Yes in structure (spec §4, ID01–ID02 in 0.1, PD01 acceptance in 0.1) | Salt generation breaks content identity and retries (R2A-04); reactions' exactly-once (R2A-05); the horizon rule (R2A-08). Fix these before ID01 publishes the vectors |
| 0.1 = "the case, on one machine" | Yes | The plan's 0.1 is exactly: store contract on memory, SQLite and Postgres (T27a–c); queries without materialisation (Q01–Q05); `Verify` with rules under merge (V01–V09, V07 in-memory replicas); RPC, HTTP and MCP (U01–U02); the side-by-side (DOC02); AWS Postgres and a function via Alchemy (L01, L02, L04, L05a, L07, L13). Additions are justified in place (P03 for V06; T33 for commands; ID01–ID03 and PD01 by owner decision 2) |
| Milestone order 0.2 sync and phones, 0.3 materialisation and serverless, 0.4 identity, access and personal data | Yes, with one unrecorded move | I02, I03, I05 and I06 moved to 0.2 without a decision id, and release.md and the RouteLab checkpoints still say 0.4 (R2A-03); DR-40 filed under 0.4 (R2A-11) |
| Contract rule 1′ | Yes in dec-contract, target §5, storage K2, spec §6, tm §2, placement O4 and P18 | The definition of a stub differs from placement §6.2, which still says "proposed" (R2A-06) |

## 5. How this was checked

- All files under `docs/decisions/`, `docs/spec/`, the round-1 reports and ledger, the plan, `rl-mig`, and the new
  architecture sections (personal-data, threat-model, evolution, operations, queries, release) were read in full;
  target, authz §5 and §8–9, authn §2, §8 and §9, storage's banner and §4, placement's §1–2, §6.2 and P-todos, and
  the cited todo bodies were read at the ledger's citations.
- A script parsed the plan's five index tables. It expanded ranges (`T05–T08`, `T36a–T40`, `U01–U03`) and checked
  that every dependency exists, that none points to a later milestone, that each table is in dependency order, the
  per-milestone counts, and that no XL remains: one XL remains (C07). A second script listed every
  letter-plus-two-digit token in `docs/` (outside the round-1 reports) that is not a plan id. Bug ids `B10`–`B37`,
  RouteLab's `D11`, placement's `O10`–`O15`, the vocabulary table's "before" column and the module map's Mermaid
  node names are the only hits, apart from the leftovers in R2A-16.
- Retired words were searched for across all of `docs/`: scope, invariant, precondition, group, sync gate, safe
  frontier, commutativity, lane, home, traits, keep, `Frontier`, `authorizeChain`, RECEIPT/OCCURRED,
  `Authz.byCone`, `CurrentActor`. The hits outside record sections are in R2A-09 and R2A-15 to R2A-18.
