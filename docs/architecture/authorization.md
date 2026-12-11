# Authorization over the event DAG

**Status:** design study, 2026-12-11. Nothing here is built. It replaces the `Authz.byCone(registry)` placeholder
of the target API (`docs/architecture/target-api.md` §6 and §8, branch `docs/target-api`) with a design, and ends
with todos in the rebuild-todo format.

**Read with:** the target API sketch (branch `docs/target-api`); the contract rules
(`docs/decisions/2026-12-contract-rules.md`); dynamic placement (branch `docs/dynamic-placement`: conflict keys §2,
closure horizons §6, command reach §7); storage classes (branch `docs/storage-classes`); domains and vocabulary
(branch `docs/composable-registries`, `docs/decisions/2026-12-domains-and-vocabulary.md`); rules and Verify (branch
`docs/alchemy-comparison`, `docs/plans/2026-12-10-rebuild-todos.md` wave 7). The library's own history of the
subject: `packages/graph-eventstore/docs/concepts/02-authorization.md` (superseded concept note),
`docs/history/2026-08-06-identity-authz-pii-seams.md` (seams, the sync gate, keys as a later layer) and
`docs/history/2026-10-28-authorization-as-path-queries.md` (the V-shaped probe; called "part four" below).

**Evidence from RouteLab** (private repository; every reference is to its `origin/staging` branch and written
`RL:<path>:<lines>`): read authorization as projected row-level security (`RL:packages/projections/src/access/`),
the command stopgap (`RL:packages/commands/src/command-authorization.ts`), and the designs in its `docs/`.

**Conventions.** Library line references are to `packages/graph-eventstore/src/` at commit `042faca` (`main`), with
the short names of the rebuild todos: PG = `GraphEventStoreClientPostgres.ts`, SQ = `GraphEventStoreClientSqlite.ts`,
KV = `GraphEventStoreClientKV.ts`, Mem = `GraphEventStoreClientMemory.ts`. External facts carry a URL and one of
**(checked)**: the page was read on 2026-12-11, or **(memory)**: written from memory, not verified today.
Names in the API (`Access`, `Relation`, `Permission`, `Standing`) are placeholders, like the target API's.

---

## 1. Summary

1. **An authorization check is a query between two fixed ends, and almost every one has the same shape.** One end
   is the resource (an event, or an anchor above it), the other is the actor (an account event, a device event, or
   a credential the actor presents). Between them sits one event that *establishes* the relationship: an
   assignment, a membership, a share. Call it the **grant event**. It descends from both ends, so it is found with
   one lookup in the index the Postgres store already has (`(tag, ancestor)`, PG:368, PG:863), and the labels are
   checked on that one row. Part four proved this for RouteLab's designation; this study shows the catalogue of 34
   checks (section 2) reduces to five ingredients: an upward leg, a grant event with two legs, a condition on a
   payload or on the actor, a clock, and "unless a later event backlinks the grant".
2. **"Inverse reachability" does not need a general downward index.** "Is this person part of this organisation,
   when the membership backlinks a team that backlinks the organisation" is still one grant event with a
   two-hop leg on one side. The ancestor closure is transitive, so the probe is the same; the leg is verified on
   the grant's stored backlink paths (`backlink_paths`, PG:605-615; KV:125; Mem:90). A tag-free "everything that
   references Y" index is not needed for authorization (section 4.2).
3. **What is missing is exactness and reach on every store, not a graph engine.** The closure probe
   over-approximates (the admin who created a designation is in its closure too), SQLite and the phone's store scan
   a tag to answer it (SQ:481-485, KV:377-379), and list questions ("everything I may read") need the actor's end
   evaluated first. The recommendation is one small, derived, insert-only **relation index** per store: for each
   declared relation, rows `(relation, anchor, holder, grant id, attributes)` and `(grant id, revoking event id)`,
   written in the append transaction. It is Zanzibar's tuple store with one difference that matters: nobody
   writes tuples; they are a function of events already in the log (section 4.3).
4. **The API has three nouns.** A **relation** names a grant event and its two legs, typed against the registry
   like the ghost graph. A **permission** says which relations, reached along which upward path from a resource,
   allow which action, with conditions. A **policy** binds permissions to tags, queries, commands and fields, and
   is fail-closed. It is deliberately not a path language: no variables, no joins beyond the declared legs, no
   recursion except a bounded "member of a group that is a member of a group" (section 5.1).
5. **A relation compiles to a `Query`** (sources and a fold), in three parameterisations: *check* (anchor and
   actor), *holders* (anchor) and **standing** (actor: every anchor where the actor currently holds the relation).
   Everything else is a use of those: a command pins or reads the check; a read is restricted to the actor's
   standing; a device is sent the cones its standing covers; a Postgres projection gets row-level security
   generated from the same declaration, which is RouteLab's mechanism as one compile target among several
   (sections 5.3 to 5.7).
6. **Authorization is a separate stage from requirements, with a separate type.** A requirement is a predicate
   over a query that never sees the actor; the type system can enforce that, because requirements are evaluated
   without the `Actor` service in their environment. Authorization is evaluated first, in the same snapshot, fails
   with one uniform `Forbidden` (or a masked `NotFound`), applies to reads and sync as well as commands, can be
   bypassed only by a declared system actor or an audited break-glass, and is verified by its own laws
   (sections 5.5 and 5.9).
7. **Consistency follows the store's existing rules.** A positive answer is monotone; revocation is the only
   non-monotone part, and it always lives in the grant's own cone. So every decision is "as of a position": the
   commit token for reads (read-your-grants), the command's context for writes, the sync frontier on a device,
   where the hub stays the authority and re-checks (section 5.8).
8. **RouteLab's projected row-level security is the right idea in a Postgres-only form.** Good: one enforcement
   point under every read path, policy facts projected from the same events as the data, fail-closed
   reconciliation, a flag with a shadow mode, an oracle harness. Bound to Postgres: roles, `security_invoker`
   views, definer functions, `InitPlan` behaviour, catalogue reconciliation. Not derived from the DAG: 13
   hand-written classes, a scope column denormalised into every table, and two more hand-written mechanisms for
   commands and sync that can drift from it (section 6).
9. **Recommended path** (section 7): decide the vocabulary; build relations and a reference evaluator over the
   memory store with the Verify laws; put the command stage and the sync gate on it (this closes the write side
   uniformly); add the relation index and read restriction; then the row-level-security target, with RouteLab's
   13 classes re-expressed and tested against its existing oracle. Field redaction, time rules, audit and
   capability tokens come after. Eighteen todos, A01 to A18, in section 8.

---

## 2. A catalogue of authorization checks

Two running examples. **RouteLab** uses its real tags (`RL:packages/events/src/events.ts`: `UserAccountCreated`
:920, `OrganizationCreated` :957, `NetworkShareLinkCreated` :2421, `ProjectJoinLinkCreated` :3586,
`FieldResearcherDesignatedOnProject` :3623, `FieldResearcherRemovedFromProject` :3642, `OrganizationMemberJoined`
:4379, `InstanceAdminGranted` :4558, `ExportLinkIssued` :7079). **The shipping company** is the target API's,
with five tags added for this study (they are illustrations, not proposals for the sketch):

```ts
// org.ts — added for this study
export const org = Domain.make("Org", { description: "Depots and who works at them" }, use(hr, ["PersonHired"]))
  .add("DepotOpened",       { payload: S.Struct({ region: S.String }), backlinks: {}, horizon: true })
  .add("TeamFormed",        { payload: S.Struct({ name: S.String }), backlinks: { depot: "DepotOpened" } })
  .add("TeamMemberAdded",   { payload: S.Struct({ role: S.Literal("DISPATCHER", "LEAD") }),
                              backlinks: { team: "TeamFormed", person: "PersonHired", addedBy: "PersonHired" } })
  .add("TeamMemberRemoved", { payload: S.Struct({}), backlinks: { membership: "TeamMemberAdded" } })
// cases.ts — added
  .add("CaseShared",        { payload: S.Struct({ until: S.optional(S.DateTimeUtc) }),
                              backlinks: { case: "CaseOpened", with: ["PersonHired", "TeamFormed"], sharedBy: "PersonHired" } })
  .add("CaseShareRevoked",  { payload: S.Struct({}), backlinks: { share: "CaseShared" } })
```

**Ingredients** (the marks used in the table):

| Mark | Ingredient | Cost with what exists today |
|---|---|---|
| **U** | Upward leg: the resource reaches an ancestor along named backlinks | Closure containment on the resource's own row, then a label check on its backlink paths. No read of any other event |
| **D** | Downward hop: an event of a given tag that descends from an anchor (the "inverse" direction) | One `(tag, ancestor)` probe on Postgres (PG:368); a tag scan on SQLite, KV and memory |
| **P** | A condition on a payload field of the resource or of the grant | A row read |
| **I** | A condition on ids: equality with the actor's id, membership in a set | Free |
| **T** | A clock: `occurredAt`, an expiry field, "now", or "as of" a position | Free once the rows are read; needs a trusted clock |
| **A** | An attribute of the actor that is not in the store: a verified email, a presented token, the device of the session | Supplied by the authenticator |
| **N** | Negation: no later event backlinks the grant | One more `(tag, ancestor)` probe, anchored at the grant |
| **X** | The answer is about the *shape* of the result (fields, aggregates), not which events | Decided per query, not per event |

| # | Check | RouteLab example | Shipping example | Marks |
|---|---|---|---|---|
| C01 | **Ownership by a direct backlink** | The account that issued an export link may revoke it (`ExportLinkIssued.actorAccountCreation`) | The person who opened a case may read it (`CaseOpened.openedBy`) | U I |
| C02 | **Ownership inherited from an ancestor** | Whoever may read a network may read its terminals (`TerminalDocumented → NetworkModelCreated`) | Whoever may read a package may read its scans (`PackageScanned.assignment.package`) | U |
| C03 | **Membership by inverse reachability, one hop** | A field researcher (FR) designated on the project: project ↓ `FieldResearcherDesignatedOnProject` ↑ account | The courier a package is assigned to: package ↓ `PackageAssigned` ↑ courier ↑ person | D U N |
| C04 | **Membership by inverse reachability, several hops on one side** (the owner's case: the membership backlinks something that backlinks the organisation) | A member of an organisation reads a project: project ↑ organisation ↓ `OrganizationMemberJoined` ↑ account | A dispatcher of the depot: depot ↓ team ↓ `TeamMemberAdded` ↑ person | D D U N |
| C05 | **Share with a registered account** | Not modelled yet (design: reviewer grant on one project, `RL:docs/plans/2026-11-25-read-authorization-design.md` §3.9) | `CaseShared.with → PersonHired` | D U N |
| C06 | **Share with an email not yet registered** | A project invitation by email, matched to an account when it appears (`project_invitations.matched_user_id`, same design §2.4) | A case shared with an outside insurer's address | D P A N |
| C07 | **Share by link token** (whoever holds the link) | `ProjectJoinLinkCreated`, `NetworkShareLinkCreated`: the request carries the token, the store its hash (`RL:packages/projections/src/access/policy-sql.ts:233-245`) | A tracking link for the recipient of a package | D P A N T |
| C08 | **Share with a group** | Not modelled | `CaseShared.with → TeamFormed`: every live member of the team | D U D U N |
| C09 | **Role on a membership** | Owner, admin, member of an organisation; only owners and admins publish (`RL:packages/commands/src/command-authorization.ts:105-200`) | `TeamMemberAdded.role`: only a LEAD closes a case | D U P N |
| C10 | **Role hierarchy** (an admin can do what a member can) | owner ≥ admin ≥ member; the retired `fr` org role counts as none (same design, D4) | LEAD ≥ DISPATCHER | P |
| C11 | **Role changed by a later event** | Design D11: `OrganizationMemberRoleChanged` (not an event today; `auth.member` is the truth) | A promotion event that backlinks the membership | D U N P |
| C12 | **Nested groups** (a team inside a region inside the company) | None today | Teams of teams | D U, repeated |
| C13 | **A check on an event id** | "May I fetch this event?" on the sync server (`SyncServer.ts:649`) | `Queries.get(id)` on a case id from a URL | I, then the tag's own check |
| C14 | **A check on the tag** | An FR's phone is sent setup tags but not other people's survey tags (classes `PROJECT_SETUP` and `PROJECT_DATA`, `RL:packages/projections/src/access/classes.ts:38-52`) | A courier reads `PackageAssigned` but not `CaseOpened` | tag |
| C15 | **A payload classification** | Personal tier: raw questionnaire answers, only admins (class `PERSONAL`) | `CaseOpened.reason = "LOST"` only for compliance | P |
| C16 | **A payload value against an actor attribute** (region, amount) | None today | A dispatcher handles depots where `DepotOpened.region` is in their regions; refunds up to an amount | P A |
| C17 | **Attribute-based conditions with no relationship at all** | Instance admin: a role on the installation, not on a resource (`InstanceAdminGranted`) | "Any employee during working hours" | A T |
| C18 | **A grant that expires** | Export links (`ExportLinkIssued`, with `ExportLinkRevoked`) | `CaseShared.until` | P T |
| C19 | **A grant that is valid only inside a window** | Live location only during the project's survey windows and scheduled shifts (class `LOCATION`, decision D6, `policy-sql.ts:193-200`) | A courier's track is visible to dispatch only during the shift | U P T |
| C20 | **Revocation** (a later event cancels the grant) | `FieldResearcherRemovedFromProject` backlinks the designation it removes | `TeamMemberRemoved.membership`, `CaseShareRevoked.share`, `DeviceReturned.issue` | N |
| C21 | **Re-grant after revocation** | Designate, remove, designate again: a new designation with nothing in its cone (part four §3) | The same person re-added to a team | N, structural |
| C22 | **Delegation** (you may grant only what you hold) | Only an owner or admin creates a share link | Only someone who can read a case may share it | command-time check on the granting command |
| C23 | **Cascading revocation** (a share dies with its issuer's access) | None today | A share made by a contractor ends when the contract does | N, repeated along the issuing chain |
| C24 | **Impersonation and support access** | The operator has no ambient access; a client-approved support grant is planned (same design §7) | A support agent acts for a courier for one hour | D U N T, two principals |
| C25 | **Device-bound checks** | A device enrolled for an account syncs that account's projects (`history/2026-08-06-identity-authz-pii-seams.md` §4) | The session's device is the one issued to the signed-in courier and not returned | A D U N |
| C26 | **Field-level visibility and redaction** | Emails: admins and the person; names and images for teammates (decision D9); personal columns declared per relation | A customer's address on `PackageRegistered` hidden from other depots | X P |
| C27 | **Aggregate-only access** | Org members see survey counts and progress, not raw answers (class split `PROJECT_DATA` / `PERSONAL`) | A regional manager sees open cases per depot, not the cases | X |
| C28 | **The actor is the subject of the data** | An FR reads their own pings and their own survey rows ("or the subject is me", `policy-sql.ts:254-277`) | A courier reads their own `CourierLocationCaptured` | U I |
| C29 | **Public or published data** | `NetworkPublished` until `NetworkPublicationRetracted`; the open-data views | A package's public tracking status | D N, no actor |
| C30 | **Tenancy isolation** | No account of organisation B reads anything under organisation A (the harness's canary check) | Two customers of the same carrier | the absence of any grant |
| C31 | **A command check that depends on the target** | Removing a researcher from a project is for the organisation's owners and admins | "Approve only cases about packages of my depot's region" | U D U P |
| C32 | **A check that depends on history** (member at the time, not now) | A removed FR still sees the projects they once worked on, the row only (`project_ids('HISTORY')`, `RL:packages/projections/src/access/functions-sql.ts:66-70`); survey events collected before a removal must still be accepted | A scan made before the device was returned stays valid | D U T, "as of" |
| C33 | **An offline device deciding with stale grants** | A phone lets an FR start a survey with the designation it last synced; the server re-checks (part four §6) | A courier scans in a tunnel | the same check at the device's frontier |
| C34 | **Break-glass and audit** | Database access by runbook with notification; every read of a personal column writes `audit.personal_reads` (same design §5.4, §7) | An incident responder reads everything for one hour, and it is recorded | a declared bypass plus a decision log |

**How they group.**

| Kind | Checks | Count |
|---|---|---|
| Reachability up only | C01, C02, C28 | 3 |
| Reachability down then up (a grant event), with revocation | C03, C04, C05, C08, C12, C20, C21, C23, C29, C30, C31 | 11 |
| Payload or actor-attribute conditions on top of a path | C06, C07, C09, C10, C11, C15, C16, C17, C25 | 9 |
| Ids and tags | C13, C14 | 2 |
| Time | C18, C19, C24, C32, C33 | 5 |
| Shape of the answer | C26, C27 | 2 |
| Meta (who may grant; bypass) | C22, C34 | 2 |

Three observations decide the design.

- **Every relationship check has at most one "turn" per relation.** C03, C04 and C05 are one grant event; C08 and
  C12 are a chain of grant events (a share to a team, then a membership of the team). Nothing in the catalogue
  needs a path that wanders: it goes up from the resource to an anchor, down to a grant, up to a holder, and
  repeats only when the holder is itself a group.
- **Revocation is always anchored at the grant** when the model follows part four's rule: *a revoking act
  backlinks the act it revokes*. Then "not revoked" needs no clock and no pair matching, and re-granting is a new
  event with an empty cone (C21). The library should say this rule out loud and lint for it.
- **Four checks are not about events at all** (C06, C07, C17, C25): they compare stored facts with something the
  actor proves at the door (an email, a token, a device key). The design needs a typed place for those: the
  `Actor`.

---

## 3. Prior art

What each system would look like over this store, and what to take from it.

| System | Its model in one line | Over this event store | Borrow | Leave |
|---|---|---|---|---|
| **Zanzibar** (Google) <https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/> (abstract checked; details from memory) | Relation tuples `object#relation@user-or-userset`; namespace configs with userset rewrites (union, intersection, exclusion, tuple-to-userset); "zookies" so a check is at least as fresh as a known write; the Leopard index flattens deeply nested groups | A grant event *is* a tuple: `package#courier@person` is `PackageAssigned`. Userset rewrites are the permission expressions of section 5.2. A zookie is the commit token | Usersets (a holder can be "the holders of another relation"); zookies; Check, Expand and the reverse lookups as the three shapes of one definition; Leopard only if nesting gets deep | A separate tuple store written by the application: here the tuples are derived, so they cannot drift from the domain |
| **SpiceDB** <https://authzed.com/docs/spicedb/concepts/caveats>, <https://authzed.com/docs/spicedb/concepts/consistency> (both checked) | Zanzibar plus a schema language; **caveats**: boolean expressions (CEL) attached to relationships, evaluated at check time with request context, with a "conditional" answer when context is missing; four consistency modes (`minimize_latency`, `at_least_as_fresh`, `at_exact_snapshot`, `fully_consistent`); ZedTokens | Caveats are conditions on the grant's payload and the actor's attributes (C16, C18). The consistency modes map onto `Queries.run(…, { after: token })` and freshness classes | The three-valued answer (allowed, denied, **needs context**), which is exactly what a device needs when it lacks a revocation tail; consistency as a per-call choice | CEL: conditions are TypeScript predicates over typed payloads, as in `Filter.where` |
| **OpenFGA** <https://openfga.dev/docs/concepts> (checked) | Authorization model of types and relations; tuples `(user, relation, object)`; **contextual tuples** sent with a request and not persisted; `Check`, `ListObjects`, `ListUsers` | Contextual tuples are the actor's presented facts (a link token, a verified email): relations that hold for this request only | Contextual tuples as the model for C06, C07 and C25; `ListObjects` as a first-class question, not an afterthought | — |
| **Ory Keto** <https://www.ory.sh/docs/keto> (memory) | An open implementation of Zanzibar with the Ory Permission Language | Same as Zanzibar | Nothing further | — |
| **Oso / Polar** <https://www.osohq.com/docs> (memory) | A logic language for policies; "data filtering" turns a policy into a filter for list queries instead of checking rows one by one | The compile step from a permission to a restriction on a query's sources (section 5.6) | Policy → list filter by partial evaluation, not post-filtering | A general logic language |
| **Cedar** (AWS) <https://docs.cedarpolicy.com/policies/syntax-policy.html> (checked) | `permit` / `forbid` over principal, action, resource with `when` / `unless`; an explicit forbid overrides any permit; default deny; entities form a hierarchy (`in`); policies are analysable (memory) | The hierarchy `in` is the ancestor closure. Policies are the permission expressions | Default deny; `forbid` as a separate, overriding layer (section 5.2 uses it for suspension and tenancy guards); analysability as a design constraint | Entities supplied by the caller on every request: here they are in the store |
| **OPA / Rego** <https://www.openpolicyagent.org/docs/latest/> (memory) | General-purpose Datalog-like policy over JSON documents; partial evaluation | A policy document evaluated over events fetched for the request | Decision logs as a product feature | Generality: Rego has no notion of this DAG, so every policy would re-implement lineage |
| **Postgres row-level security** <https://www.postgresql.org/docs/current/ddl-rowsecurity.html> (checked) | Per-table policies added to every query; permissive policies are OR-ed, restrictive AND-ed; default deny when enabled with no policy; owners bypass unless forced | RouteLab's mechanism (section 6) | Enforcement under every read path, including aggregates and joins; restrictive policies as the place for tenancy guards | As the *source* of truth: it exists on one store only |
| **Macaroons** <https://research.google/pubs/macaroons-cookies-with-contextual-caveats-for-decentralized-authorization-in-the-cloud/> (memory) | Bearer tokens that anyone can narrow by appending caveats, verified by the issuer | A link token with conditions (C07, C18) | Attenuation: a share may only narrow what its issuer holds (C22) | Shared-secret verification |
| **UCAN** <https://github.com/ucan-wg/spec> (memory) | Signed capability chains: each delegation names its proof; verifiable offline with public keys | A grant event that backlinks the grant it was delegated from *is* a capability chain; signing the hash makes it verifiable without the hub (history 2026-08-06 §3.2 says so already) | The chain shape for C22 and C23, and the export of a standing as a token for offline or peer-to-peer use | Revocation by lists outside the data |
| **Biscuit** <https://www.biscuitsec.org/> (memory; the reference page did not load today) | Tokens carrying Datalog facts, rules and checks; attenuation by appended blocks; public-key verification | A serialised standing plus conditions, checkable on a device | The idea that an offline credential is "facts plus checks", which a compiled permission also is | Datalog at run time |
| **Datomic** <https://docs.datomic.com/> (memory) | The database is a value; a filtered database (`d/filter`) hides datoms by predicate; as-of views | A filtered store: `EventStoreReader` narrowed by the actor's standing before any query runs | **Authorization as a narrowed reader**: the same trick the reach guard uses (dynamic placement §7.3 c); as-of for C32 | Row predicates that run per datom |
| **XTDB** <https://docs.xtdb.com/> (memory) | Bitemporal records; no relationship model of its own that I can confirm | — | Valid time vs transaction time as the two "as of" questions (occurred vs recorded) | — |
| **Graph database access control** (Neo4j) <https://neo4j.com/docs/operations-manual/current/authentication-authorization/> (memory) | Privileges on labels, relationship types and properties: traverse, read, match | Privileges on tags and payload fields (C14, C26) | "Traverse without read": a copy may pass through an ancestor it cannot read, which is a stub or a known id (dynamic placement §6.2) | Role-to-label grants with no relationship to the data |
| **Ditto** <https://docs.ditto.live/key-concepts/authentication-and-authorization> (checked) | An authentication webhook returns identity and permissions; permissions are read and write **queries per collection** | The sync gate returning filters per actor (history 2026-08-06 §4, `SyncGate.grant`) | Permissions expressed in the same query language as subscriptions, so the gate is an intersection of filters | Permissions fixed at login until the credential expires |
| **Jazz** <https://jazz.tools/docs> (memory; the groups page did not load) | Every value is owned by a group; roles reader, writer, admin; groups can extend groups; enforced with keys | Group = a horizon-tagged anchor with membership events | Ownership as a mandatory property of every value: here, every tag must resolve to an anchor or be declared public (fail closed) | Key management as the only enforcement |
| **Keyhive** (Ink & Switch) <https://www.inkandswitch.com/keyhive/notebook/> (checked in part) | "Convergent capabilities": a delegation graph kept as a CRDT, coordination-free revocation, BeeKEM for group keys | Membership and revocation events in the DAG, merged like any other events; keys as the later layer (history 2026-08-06 §4) | The honest statement of concurrent revoke-versus-act: both happened, a rule decides, nothing is rolled back silently (section 5.8) | Group key agreement, until an untrusted relay exists |
| **Matrix** <https://spec.matrix.org/latest/> (memory) | Membership and power levels are events in the room DAG; every server evaluates them; state resolution orders conflicts | The closest existing system to "policy as events in the same DAG" | Proof that it works at scale | State resolution: grant-exists-and-not-revoked needs none of it |
| **DCB** <https://dcb.events/specification/> (cited as checked by dynamic placement §2.2) | Append conditions as queries over tagged events | A pinned authorization check is an append condition | Reuse the command context for "check and act in one snapshot" | — |

**What the comparison says.** The Zanzibar family is right about the data model (relations, usersets, three
question shapes, consistency tokens) and wrong for us only in storing tuples separately. The policy-language family
(Cedar, Rego, Polar) is right about default deny, forbid-overrides and compiling policies into list filters, and
too general about data. The capability family describes what a grant event becomes once it is signed. The
local-first family confirms the division already written down in 2026-08: a gate decides who may *receive*, keys
decide who may *understand*, and the gate comes first.

---

## 4. Reachability over this DAG

### 4.1 The questions

| # | Question | Example | Needed by |
|---|---|---|---|
| Q1 | **Up, existence**: is Y an ancestor of X? | Is this scan under that package? | C02; every inherited permission |
| Q2 | **Up, along named backlinks**: does X reach Y by the path `assignment.package`? | Y is the scan's package, not some other package in its closure | Exactness of Q1 where a tag can be reached two ways (a person as courier and as `addedBy`) |
| Q3 | **Down, by tag, existence**: is there an event of tag T below Y? | Has this device issue been returned? | Revocation (C20) |
| Q4 | **The V**: is there an event of tag G below both A and P, whose named legs end at A and at P? | Is P a member of a team of depot A? | C03 to C09: the core check |
| Q5 | **A chain of Vs** | Shared with a team, P is in the team | C08, C12 |
| Q6 | **Down, enumeration from the anchor**: all holders of a relation on A | Who can see this case? | Share dialogs, audits, "who has access" |
| Q7 | **Down, enumeration from the actor**: all anchors where P holds a relation (the **standing**) | Which depots is P staff of? | Lists, sync, row-level security |
| Q8 | **Resources under a set of anchors** | Every case under any of my depots | List queries (C30 by construction) |
| Q9 | **Negation at a grant**: no event of tag R backlinks G | Not removed | C20, C21 |
| Q10 | **As of a position**: the same questions against the store as it was at a token | Read-your-grants; a command's snapshot | Consistency (section 5.8) |
| Q11 | **As of an occurrence time**: was the grant live when the event happened? | A scan made before the device was returned | C32, offline acceptance |
| Q12 | **Down, tag-free**: everything that references Y | — | Not needed for authorization. Deletion and erasure need it (`EventDeletion.ts`), which is a separate concern |

### 4.2 Why inverse reachability is one probe, whatever the number of hops

The owner's case: is this person part of this organisation, when the membership backlinks a team and the team
backlinks the organisation?

```
            DepotOpened (A)                    PersonHired (P)        PersonHired (Q, a lead)
                 ▲                                  ▲                        ▲
                 │ depot                            │ person                 │ addedBy
            TeamFormed (T) ◀──── team ──── TeamMemberAdded (G) ──────────────┘
                                                    ▲
                                                    │ membership
                                           TeamMemberRemoved (R)
```

Read from the depot, the path is down (`depot`), down (`team`), up (`person`): two inverse hops. Read from the
grant G, it is two upward legs: `G.team.depot = A` and `G.person = P`. The ancestor closure is transitive, so
`closure(G) ⊇ {A, P}` already, and one `(tag, ancestor)` probe with both ids finds every candidate G. The legs are
then verified on G's own row, from its backlinks and its stored backlink paths, which is what tells P from Q: Q is
in `closure(G)` too.

So the general statement, extending part four §2: **a relation is a grant tag with two upward legs. However many
inverse hops the path has when read from the resource, the check is one probe for the grant and one row check for
the legs.** Downward hops never have to be walked one at a time, and no event other than the candidates is read.
Negation (Q9) is one more probe anchored at G.

What the probe cannot do alone:

- **Be exact.** It returns grants where A or P sits in the closure for another reason. With one or two candidates
  per pair this is a row filter. From the actor's end (Q7) it is not small: an administrator who added a thousand
  members is in a thousand closures as `addedBy`.
- **Run fast outside Postgres.** SQLite has an index on `tag` only and tests the closure with `json_each` per row
  (SQ:364, SQ:481-485). The key-value store keeps an in-memory map by tag and scans the bucket (KV:377-379). The
  memory store scans. All three are linear in the number of events of the grant tag.
- **Answer Q8 for a set of anchors** in one leaf. Contract rule 3 gives `tracesTo` "all of these ids"; a list
  restricted to a standing needs "any of these ids".

### 4.3 Index structures

| Structure | Answers | Write cost | Storage | Postgres | SQLite | KV (phone) | Memory | Verdict |
|---|---|---|---|---|---|---|---|---|
| **Ancestor closure on each event** (`flat_ids`) | Q1 in O(1) on the resource's row | Union of the parents' closures at append (PG:2705-2726 per dynamic placement §6.1) | Mean 2.26 ids, maximum 20 on RouteLab's development data (dynamic placement §2.2) | exists (PG:131) | exists (SQ:79) | exists (KV:124) | exists | Keep. It is the reason nothing here needs a traversal |
| **Backlink paths on each event** | Q2 on the resource's row; the leg check of Q4 | Derived from the parents' paths at append | Same order as the closure | exists (PG:605-615) | **absent** (`Commutativity.ts:1-11` says SQLite keeps none) | exists (KV:125) | exists (Mem:90) | Keep; add to SQLite, or have SQLite walk the leg by id (at most leg-length reads) |
| **(tag, ancestor) lineage index** | Q3, Q4 candidates, Q6, Q9 | One GIN entry per closure id | Proportional to the closure | exists (`TAG_LINEAGE`, PG:368, PG:863) | absent | in-memory by tag only | absent | Keep on Postgres. Not worth building generally on the others: the relation index below covers the grant tags, which are the tags that need it |
| **Relation index** (new) | Q4, Q5, Q6, Q7, Q9 exactly, by `(relation, anchor)` and by `(relation, holder)` | One row per grant event per relation it serves, one row per revoking event; computed from fields the append already has in hand | Rows only for grant tags: thousands for a RouteLab-sized deployment, where events are millions | a table, two B-tree indexes | the same table | two maps rebuilt from the grant tags' buckets when the read index is built | two maps | **Build.** Section 4.4 |
| **"Any of" lineage leaf** (`tracesToAny`) | Q8 | none | none | an OR of `(tag, ancestor)` probes (a bitmap OR); beyond about a thousand anchors, a join against the relation index | a join against the relation index, or `json_each` with `IN` | filter over the tag bucket with a set | the same | **Build** as a filter leaf (it is `Filter.or` over leaves, so rule 3 already defines its meaning) |
| **Standing, materialised per actor** | Q7 in O(1), row-level security arrays | Changes only when a grant or revocation touches the actor | One small set per actor per relation | RouteLab's `access.*` functions compute it per statement from fact tables (section 6) | a query over the relation index | the same | the same | Not a structure of its own: it is the relation index read by holder, memoised per request. Materialise only where an enforcement point cannot call back (row-level security) |
| **Child index** (parent, backlink key → child), tag-free | Q12; one-hop inverse adjacency | One row per backlink | About one row per backlink | absent | absent | absent | absent | Not for authorization. Build it when deletion or erasure needs it |
| **Flattened group closure** (Zanzibar's Leopard; memory) | Q5 when groups nest deeply | Incremental maintenance on every membership change; a removal can touch many rows | Up to groups × members | — | — | — | — | **Defer** until a model has groups inside groups more than two or three deep. A bounded repeat over the relation index covers the rest |
| **Reachability labelling** (interval or tree-cover labels, 2-hop labels, GRAIL; memory of the literature) | Q1 with labels smaller than the closure | Labels depend on the whole graph; an append-only, content-addressed, multi-writer DAG would have to relabel or keep labels outside the id | Small | — | — | — | — | **Reject.** The stored closure is the simplest labelling there is, closures are small, and horizons already bound what a copy carries (dynamic placement §6) |
| **A graph engine** (Apache AGE, recursive CTEs per check) | Everything | A second copy of the DAG | Large | — | — | — | — | **Reject**, as the 2026-10 note on the concept document already did. A graph engine walks from one end; the closure asks for both ends at once (part four §2) |

### 4.4 The relation index

For each relation in the policy, every store keeps:

```
relation_edges        (relation, anchor, holder, grant_id, attributes, occurred_at, position)   -- one per grant event
relation_revocations  (grant_id, revoker_id, occurred_at, position)                              -- one per revoking event
```

with two access paths on the first, `(relation, anchor, holder)` and `(relation, holder, anchor)`.

- **It is derived, never written by the application.** A row is a function of one event and its parents' stored
  paths: `anchor` and `holder` are the ends of the declared legs. The append pipeline already reads each direct
  parent's tag, closure and paths (`ParentMeta`, PG:332-336 per dynamic placement §6.1), so the row costs no extra
  read. It is written in the append transaction, so a check sees a grant as soon as it is committed, with no
  projector lag.
- **It is insert-only and order-insensitive.** Liveness is not a column; it is an anti-join with
  `relation_revocations` at read time. Rule 1 guarantees the grant is stored before anything that backlinks it.
  This is the shape RouteLab arrived at for the same reason: `access.designations` and
  `access.designation_removals` are "insert-once fact rows keyed by event id"
  (`RL:docs/plans/2026-11-25-read-authorization-design.md` §3.2).
- **Holders that are not ids.** For a link token or an email (C06, C07) the `holder` column holds the digest the
  actor must present, with a kind marker. For a group holder (C08) it holds the group's anchor id, and the check
  joins once more through the group's relation.
- **It follows the events.** Like ids, the rows are recomputed by the receiver of a copy and never sent. A device
  holds the rows for the grants it holds.
- **Changing the policy rebuilds it.** The index carries a hash of the relation declarations (the trick of
  RouteLab's hash-named policies, `RL:packages/projections/src/access/policy-sql.ts:15-17`). A changed relation is
  rebuilt from the grant tag's events, an index build over thousands of rows.
- **Positions.** `position` lets a check run "as of" a token (Q10); `occurred_at` on both tables answers Q11
  without reading events.

**Cost.** Writes: for a tag that is not a grant or a revoker, nothing. For a grant: one row per relation it
serves (a `TeamMemberAdded` serves `teamMember` and `depotStaff`: two rows). Reads: a check is one index lookup
and one anti-join; a standing is one range scan by holder. Upper bound: the index grows with grant events, not
with data. A deployment with 10,000 people, each with 20 live grants, is 200,000 rows. A relation whose grant tag
is high-volume (someone declares every scan to be a grant) would defeat this, so the policy lint warns when a
grant tag has the `leaf` trait or a `series` storage class.

**Is it just a projection?** Yes: it is the always-warm materialisation of the relation's query (section 5.3),
with one property that lets it live inside the store: each row comes from one event, so there is no fold state
and no ordering to get wrong. A store without it falls back to the filter plan, which is slower and has the same
meaning. That fallback is the reference the index is tested against (law A1).

### 4.5 Placement, horizons, copies and storage classes

| Concept (dynamic placement, storage classes) | What authorization needs from it | Consequence |
|---|---|---|
| **Closure ids are complete on every copy** (rule 1′, §6.2) | Q1 anywhere | An upward check never fails with `BeyondHorizon`: it reads ids, not bodies |
| **Stubs carry tag, closure and backlink paths** (§6.2) | The leg check on a grant whose parent is past a horizon | Holds: a leg ends at an id, and an exclusive horizon on the principal tag (`UserAccountCreated`, `PersonHired`) still leaves the id. A condition that reads the *anchor's payload* (C16: the depot's region) is a walk and counts in the reach of whatever evaluates it |
| **Conflict keys** `(tag, anchor)` (§2.2) | A *pinned* check watches `(grant tag, anchor)` and `(revoker tag, grant id)` | Pinning authorization on a command adds watch shapes. A command with no requirement is a free append today (`OpenCase`, target API §9); pinning its check would make it need an authority. So the default is **read, not pinned**, and pinning is chosen per permission (section 5.5) |
| **Key feeds and completeness** (§5.1) | Negation: "no revocation" is sound only if the unit holds the complete feed of `(revoker tag, grant id)` | The hard problem of dynamic placement §1 item 8, inherited as is. A unit that enforces a relation must hold that relation's grant and revoker feeds for the anchors it serves, with the key digest (P07) as proof. A device cannot prove it and is therefore a predictor, not an authority |
| **Replicas placed by query** (§4) | Every unit that serves reads needs the actors' standings | Grant and revoker tags are small, change rarely and are read everywhere: place their feeds on every read unit, as Zanzibar replicates relationship data everywhere (memory) |
| **Horizon tags** (§6.3) | Anchors of relations are the entities people are granted access *to* | Relation anchors are good horizon candidates, and the lint can say so ("`DepotOpened` anchors 3 relations and is not a horizon") |
| **Storage classes: `leaf` and `series` tags** (storage classes §4) | A per-event check on a million pings is the wrong grain | A leaf tag is authorised through its anchor and a time window only (C19, C28), so the `series` driver's anchor-and-time index answers the restricted read directly. The policy lint refuses a payload condition on a `series` tag unless the field is an indexed column |
| **Wire formats and frames** (storage classes §5) | The gate decides per event today (`canRead`, `SyncServer.ts:789`) | For a `series` tag the gate decides per anchor and window, and a frame is served or not as a whole |
| **Commit tokens and read-your-writes by id** (§4.5) | Read-your-grants | A grant command's token names the grant event; a read "after" it waits for the unit to hold that event, and the relation index row is written with it |

