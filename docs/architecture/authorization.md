# Authorization over the event DAG

**Status:** design study, 2026-12-11, revised after review rounds 1 and 2 (round 2: R2A-01, R2A-09, R2A-16,
R2B-01, R2B-07; admission follows `../decisions/2026-12-identity-and-access.md` item 11). Nothing here is built. It replaces the
`Authz.byCone(registry)` placeholder of the target API ([`target-api.md`](target-api.md) §6 and §8) with a design,
and ends with todos (milestone 0.4 in [`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md),
which overrides this document's ids, order and dependencies).

**Read with:** the target API sketch; the contract rules (`../decisions/2026-12-contract-rules.md`); dynamic
placement ([`dynamic-placement.md`](dynamic-placement.md): conflict keys §2, closure horizons §6, command reach
§7); storage classes ([`storage-classes.md`](storage-classes.md)); domains and vocabulary
(`../decisions/2026-12-domains-and-vocabulary.md`); identity and access (`../decisions/2026-12-identity-and-access.md`);
the threat model ([`threat-model.md`](threat-model.md)); rules and Verify (the plan's V todos). The library's own history of the
subject: `packages/graph-eventstore/docs/concepts/02-authorization.md` (superseded concept note),
`docs/history/2026-08-06-identity-authz-pii-seams.md` (seams, the sync gate, keys as a later layer) and
`docs/history/2026-10-28-authorization-as-path-queries.md` (the V-shaped probe; called "part four" below).

**Boundary.** Authentication (how a request or device becomes an actor, identity as events, the provider port)
is a separate study written in parallel, `docs/architecture/authentication.md`. This document covers only what is
decided once the actor is known; section 5.2 lists what it expects to receive.

**Evidence from RouteLab** (private repository; every reference is to its `origin/staging` branch and written
`RL:<path>:<lines>`): read authorization as projected row-level security (`RL:packages/projections/src/access/`),
the command stopgap (`RL:packages/commands/src/command-authorization.ts`), and the designs in its `docs/`.

**Conventions.** Library line references are to `packages/graph-eventstore/src/` at commit `042faca` (`main`), with
the short names of the rebuild todos: PG = `GraphEventStoreClientPostgres.ts`, SQ = `GraphEventStoreClientSqlite.ts`,
KV = `GraphEventStoreClientKV.ts`, Mem = `GraphEventStoreClientMemory.ts`. External facts carry a URL and one of
**(checked)**: the page was read on 2026-12-11, or **(memory)**: written from memory, not verified today.
Names in the API (`Access`, `Relation`, `Permission`, `Standing`) are placeholders, like the target API's.

---


> **Decided 2026-12-11:** authorization happens at command time and events are facts. Sync authenticates who
> recorded events and checks what a device may receive, but never re-authorizes stored events; an offline act that
> needs approval is recorded as a request event, and a later authorized command decides it. **Refined the same day
> by authoring classes:** each tag declares whether a device may author it (`device`: observations, request events,
> acts within the author's standing) or only the hub (`hub`, the default: grants, revocations, admin acts). On a
> synced chain the hub runs **admission** (class, author, standing, budgets; `threat-model.md` §3), never the full
> policy. This answers open question 6, turns todo A06 into **the receive gate**, and replaces the sync parts of
> sections 5.5, 5.7 and 5.8 below. Records: `../decisions/2026-12-identity-and-access.md` items 1 and 5–10;
> `../decisions/2026-12-review-round-1.md` item 1.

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
6. **Authorization is separate from authentication on one side and from requirements on the other.**
   Authentication (its own study, `docs/architecture/authentication.md`) establishes who is acting and reports
   identity facts; authorization receives seven things from it (section 5.2: identity event ids, identity facts
   now and as of a time, presented credentials, the strength of the authentication, acting-for, a position, the
   kind of actor) and decides what they permit. "An unverified email may do X but not Y" is an authorization rule
   over an identity fact, not an authentication state. A requirement is a predicate
   over a query that never sees the actor; the type system can enforce that, because requirements are evaluated
   without the `Actor` service in their environment. Authorization is evaluated first, in the same snapshot, fails
   with one uniform `Forbidden` (or a masked `NotFound`), applies to reads and sync as well as commands, can be
   bypassed only by a declared system actor or an audited break-glass, and is verified by its own laws
   (sections 5.5 and 5.9).
7. **Consistency follows the store's existing rules.** A positive answer is monotone; revocation is the only
   non-monotone part, and it always lives in the grant's own cone. So every decision is "as of a position": the
   commit token for reads (read-your-grants), the command's context for writes, the sync frontier on a device. A
   device decides locally against its own copy; the hub admits what it authored by authoring class and standing,
   and is the only author of grants and revocations (section 5.8).
8. **RouteLab's projected row-level security is the right idea in a Postgres-only form.** Good: one enforcement
   point under every read path, policy facts projected from the same events as the data, fail-closed
   reconciliation, a flag with a shadow mode, an oracle harness. Bound to Postgres: roles, `security_invoker`
   views, definer functions, `InitPlan` behaviour, catalogue reconciliation. Not derived from the DAG: 13
   hand-written classes, a scope column denormalised into every table, and two more hand-written mechanisms for
   commands and sync that can drift from it (section 6).
9. **Recommended path** (section 7): decide the vocabulary; build relations and a reference evaluator over the
   memory store with the Verify laws; put the command stage and the receive gate on it (admission by authoring
   class closes the device's write side, milestone 0.2); add the relation index and read restriction; then the row-level-security target, with RouteLab's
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
| AC01 | **Ownership by a direct backlink** | The account that issued an export link may revoke it (`ExportLinkIssued.actorAccountCreation`) | The person who opened a case may read it (`CaseOpened.openedBy`) | U I |
| AC02 | **Ownership inherited from an ancestor** | Whoever may read a network may read its terminals (`TerminalDocumented → NetworkModelCreated`) | Whoever may read a package may read its scans (`PackageScanned.assignment.package`) | U |
| AC03 | **Membership by inverse reachability, one hop** | A field researcher (FR) designated on the project: project ↓ `FieldResearcherDesignatedOnProject` ↑ account | The courier a package is assigned to: package ↓ `PackageAssigned` ↑ courier ↑ person | D U N |
| AC04 | **Membership by inverse reachability, several hops on one side** (the owner's case: the membership backlinks something that backlinks the organisation) | A member of an organisation reads a project: project ↑ organisation ↓ `OrganizationMemberJoined` ↑ account | A dispatcher of the depot: depot ↓ team ↓ `TeamMemberAdded` ↑ person | D D U N |
| AC05 | **Share with a registered account** | Not modelled yet (design: reviewer grant on one project, `RL:docs/plans/2026-11-25-read-authorization-design.md` §3.9) | `CaseShared.with → PersonHired` | D U N |
| AC06 | **Share with an email not yet registered** | A project invitation by email, matched to an account when it appears (`project_invitations.matched_user_id`, same design §2.4) | A case shared with an outside insurer's address | D P A N |
| AC07 | **Share by link token** (whoever holds the link) | `ProjectJoinLinkCreated`, `NetworkShareLinkCreated`: the request carries the token, the store its hash (`RL:packages/projections/src/access/policy-sql.ts:233-245`) | A tracking link for the recipient of a package | D P A N T |
| AC08 | **Share with a group** | Not modelled | `CaseShared.with → TeamFormed`: every live member of the team | D U D U N |
| AC09 | **Role on a membership** | Owner, admin, member of an organisation; only owners and admins publish (`RL:packages/commands/src/command-authorization.ts:105-200`) | `TeamMemberAdded.role`: only a LEAD closes a case | D U P N |
| AC10 | **Role hierarchy** (an admin can do what a member can) | owner ≥ admin ≥ member; the retired `fr` org role counts as none (same design, D4) | LEAD ≥ DISPATCHER | P |
| AC11 | **Role changed by a later event** | Design D11: `OrganizationMemberRoleChanged` (not an event today; `auth.member` is the truth) | A promotion event that backlinks the membership | D U N P |
| AC12 | **Nested groups** (a team inside a region inside the company) | None today | Teams of teams | D U, repeated |
| AC13 | **A check on an event id** | "May I fetch this event?" on the sync server (`SyncServer.ts:649`) | `Queries.get(id)` on a case id from a URL | I, then the tag's own check |
| AC14 | **A check on the tag** | An FR's phone is sent setup tags but not other people's survey tags (classes `PROJECT_SETUP` and `PROJECT_DATA`, `RL:packages/projections/src/access/classes.ts:38-52`) | A courier reads `PackageAssigned` but not `CaseOpened` | tag |
| AC15 | **A payload classification** | Personal tier: raw questionnaire answers, only admins (class `PERSONAL`) | `CaseOpened.reason = "LOST"` only for compliance | P |
| AC16 | **A payload value against an actor attribute** (region, amount) | None today | A dispatcher handles depots where `DepotOpened.region` is in their regions; refunds up to an amount | P A |
| AC17 | **Attribute-based conditions with no relationship at all** | Instance admin: a role on the installation, not on a resource (`InstanceAdminGranted`) | "Any employee during working hours" | A T |
| AC18 | **A grant that expires** | Export links (`ExportLinkIssued`, with `ExportLinkRevoked`) | `CaseShared.until` | P T |
| AC19 | **A grant that is valid only inside a window** | Live location only during the project's survey windows and scheduled shifts (class `LOCATION`, decision D6, `policy-sql.ts:193-200`) | A courier's track is visible to dispatch only during the shift | U P T |
| AC20 | **Revocation** (a later event cancels the grant) | `FieldResearcherRemovedFromProject` backlinks the designation it removes | `TeamMemberRemoved.membership`, `CaseShareRevoked.share`, `DeviceReturned.issue` | N |
| AC21 | **Re-grant after revocation** | Designate, remove, designate again: a new designation with nothing in its cone (part four §3) | The same person re-added to a team | N, structural |
| AC22 | **Delegation** (you may grant only what you hold) | Only an owner or admin creates a share link | Only someone who can read a case may share it | command-time check on the granting command |
| AC23 | **Cascading revocation** (a share dies with its issuer's access) | None today | A share made by a contractor ends when the contract does | N, repeated along the issuing chain |
| AC24 | **Impersonation and support access** | The operator has no ambient access; a client-approved support grant is planned (same design §7) | A support agent acts for a courier for one hour | D U N T, two principals |
| AC25 | **Device-bound checks** | A device enrolled for an account syncs that account's projects (`history/2026-08-06-identity-authz-pii-seams.md` §4) | The session's device is the one issued to the signed-in courier and not returned | A D U N |
| AC26 | **Field-level visibility and redaction** | Emails: admins and the person; names and images for teammates (decision D9); personal columns declared per relation | A customer's address on `PackageRegistered` hidden from other depots | X P |
| AC27 | **Aggregate-only access** | Org members see survey counts and progress, not raw answers (class split `PROJECT_DATA` / `PERSONAL`) | A regional manager sees open cases per depot, not the cases | X |
| AC28 | **The actor is the subject of the data** | An FR reads their own pings and their own survey rows ("or the subject is me", `policy-sql.ts:254-277`) | A courier reads their own `CourierLocationCaptured` | U I |
| AC29 | **Public or published data** | `NetworkPublished` until `NetworkPublicationRetracted`; the open-data views | A package's public tracking status | D N, no actor |
| AC30 | **Tenancy isolation** | No account of organisation B reads anything under organisation A (the harness's canary check) | Two customers of the same carrier | the absence of any grant |
| AC31 | **A command check that depends on the target** | Removing a researcher from a project is for the organisation's owners and admins | "Approve only cases about packages of my depot's region" | U D U P |
| AC32 | **A check that depends on history** (member at the time, not now) | A removed FR still sees the projects they once worked on, the row only (`project_ids('HISTORY')`, `RL:packages/projections/src/access/functions-sql.ts:66-70`); survey events collected before a removal must still be accepted | A scan made before the device was returned stays valid | D U T, "as of"; at admission, standing as of the device's last acknowledged sync, quarantine otherwise (DR-26) |
| AC33 | **An offline device deciding with stale grants** | A phone lets an FR start a survey with the designation it last synced; the server re-checks (part four §6) | A courier scans in a tunnel | the same check at the device's frontier |
| AC34 | **Break-glass and audit** | Database access by runbook with notification; every read of a personal column writes `audit.personal_reads` (same design §5.4, §7) | An incident responder reads everything for one hour, and it is recorded | a declared bypass plus a decision log |

**How they group.**

| Kind | Checks | Count |
|---|---|---|
| Reachability up only | AC01, AC02, AC28 | 3 |
| Reachability down then up (a grant event), with revocation | AC03, AC04, AC05, AC08, AC12, AC20, AC21, AC23, AC29, AC30, AC31 | 11 |
| Payload or actor-attribute conditions on top of a path | AC06, AC07, AC09, AC10, AC11, AC15, AC16, AC17, AC25 | 9 |
| Ids and tags | AC13, AC14 | 2 |
| Time | AC18, AC19, AC24, AC32, AC33 | 5 |
| Shape of the answer | AC26, AC27 | 2 |
| Meta (who may grant; bypass) | AC22, AC34 | 2 |

Three observations decide the design.

- **Every relationship check has at most one "turn" per relation.** AC03, AC04 and AC05 are one grant event; AC08 and
  AC12 are a chain of grant events (a share to a team, then a membership of the team). Nothing in the catalogue
  needs a path that wanders: it goes up from the resource to an anchor, down to a grant, up to a holder, and
  repeats only when the holder is itself a group.
- **Revocation is always anchored at the grant** when the model follows part four's rule: *a revoking act
  backlinks the act it revokes*. Then "not revoked" needs no clock and no pair matching, and re-granting is a new
  event with an empty cone (AC21). The library should say this rule out loud and lint for it.
- **Four checks are not about events at all** (AC06, AC07, AC17, AC25): they compare stored facts with something the
  actor proves at the door (an email, a token, a device key). Proving them is authentication, which is another
  study's subject; what authorization does with the proven facts is stated in section 5.2.

---

## 3. Prior art

What each system would look like over this store, and what to take from it.

| System | Its model in one line | Over this event store | Borrow | Leave |
|---|---|---|---|---|
| **Zanzibar** (Google) <https://research.google/pubs/zanzibar-googles-consistent-global-authorization-system/> (abstract checked; details from memory) | Relation tuples `object#relation@user-or-userset`; namespace configs with userset rewrites (union, intersection, exclusion, tuple-to-userset); "zookies" so a check is at least as fresh as a known write; the Leopard index flattens deeply nested groups | A grant event *is* a tuple: `package#courier@person` is `PackageAssigned`. Userset rewrites are the permission expressions of section 5.2. A zookie is the commit token | Usersets (a holder can be "the holders of another relation"); zookies; Check, Expand and the reverse lookups as the three shapes of one definition; Leopard only if nesting gets deep | A separate tuple store written by the application: here the tuples are derived, so they cannot drift from the domain |
| **SpiceDB** <https://authzed.com/docs/spicedb/concepts/caveats>, <https://authzed.com/docs/spicedb/concepts/consistency> (both checked) | Zanzibar plus a schema language; **caveats**: boolean expressions (CEL) attached to relationships, evaluated at check time with request context, with a "conditional" answer when context is missing; four consistency modes (`minimize_latency`, `at_least_as_fresh`, `at_exact_snapshot`, `fully_consistent`); ZedTokens | Caveats are conditions on the grant's payload and the actor's attributes (AC16, AC18). The consistency modes map onto `Queries.run(…, { after: token })` and freshness classes | The three-valued answer (allowed, denied, **needs context**), which is exactly what a device needs when it lacks a revocation tail; consistency as a per-call choice | CEL: conditions are TypeScript predicates over typed payloads, as in `Filter.where` |
| **OpenFGA** <https://openfga.dev/docs/concepts> (checked) | Authorization model of types and relations; tuples `(user, relation, object)`; **contextual tuples** sent with a request and not persisted; `Check`, `ListObjects`, `ListUsers` | Contextual tuples are the actor's presented facts (a link token, a verified email): relations that hold for this request only | Contextual tuples as the model for AC06, AC07 and AC25; `ListObjects` as a first-class question, not an afterthought | — |
| **Ory Keto** <https://www.ory.sh/docs/keto> (memory) | An open implementation of Zanzibar with the Ory Permission Language | Same as Zanzibar | Nothing further | — |
| **Oso / Polar** <https://www.osohq.com/docs> (memory) | A logic language for policies; "data filtering" turns a policy into a filter for list queries instead of checking rows one by one | The compile step from a permission to a restriction on a query's sources (section 5.6) | Policy → list filter by partial evaluation, not post-filtering | A general logic language |
| **Cedar** (AWS) <https://docs.cedarpolicy.com/policies/syntax-policy.html> (checked) | `permit` / `forbid` over principal, action, resource with `when` / `unless`; an explicit forbid overrides any permit; default deny; entities form a hierarchy (`in`); policies are analysable (memory) | The hierarchy `in` is the ancestor closure. Policies are the permission expressions | Default deny; `forbid` as a separate, overriding layer (section 5.2 uses it for suspension and tenancy guards); analysability as a design constraint | Entities supplied by the caller on every request: here they are in the store |
| **OPA / Rego** <https://www.openpolicyagent.org/docs/latest/> (memory) | General-purpose Datalog-like policy over JSON documents; partial evaluation | A policy document evaluated over events fetched for the request | Decision logs as a product feature | Generality: Rego has no notion of this DAG, so every policy would re-implement lineage |
| **Postgres row-level security** <https://www.postgresql.org/docs/current/ddl-rowsecurity.html> (checked) | Per-table policies added to every query; permissive policies are OR-ed, restrictive AND-ed; default deny when enabled with no policy; owners bypass unless forced | RouteLab's mechanism (section 6) | Enforcement under every read path, including aggregates and joins; restrictive policies as the place for tenancy guards | As the *source* of truth: it exists on one store only |
| **Macaroons** <https://research.google/pubs/macaroons-cookies-with-contextual-caveats-for-decentralized-authorization-in-the-cloud/> (memory) | Bearer tokens that anyone can narrow by appending caveats, verified by the issuer | A link token with conditions (AC07, AC18) | Attenuation: a share may only narrow what its issuer holds (AC22) | Shared-secret verification |
| **UCAN** <https://github.com/ucan-wg/spec> (memory) | Signed capability chains: each delegation names its proof; verifiable offline with public keys | A grant event that backlinks the grant it was delegated from *is* a capability chain; signing the hash makes it verifiable without the hub (history 2026-08-06 §3.2 says so already) | The chain shape for AC22 and AC23, and the export of a standing as a token for offline or peer-to-peer use | Revocation by lists outside the data |
| **Biscuit** <https://www.biscuitsec.org/> (memory; the reference page did not load today) | Tokens carrying Datalog facts, rules and checks; attenuation by appended blocks; public-key verification | A serialised standing plus conditions, checkable on a device | The idea that an offline credential is "facts plus checks", which a compiled permission also is | Datalog at run time |
| **Datomic** <https://docs.datomic.com/> (memory) | The database is a value; a filtered database (`d/filter`) hides datoms by predicate; as-of views | A filtered store: `EventStoreReader` narrowed by the actor's standing before any query runs | **Authorization as a narrowed reader**: the same trick the reach guard uses (dynamic placement §7.3 c); as-of for AC32 | Row predicates that run per datom |
| **XTDB** <https://docs.xtdb.com/> (memory) | Bitemporal records; no relationship model of its own that I can confirm | — | Valid time vs transaction time as the two "as of" questions (occurred vs recorded) | — |
| **Graph database access control** (Neo4j) <https://neo4j.com/docs/operations-manual/current/authentication-authorization/> (memory) | Privileges on labels, relationship types and properties: traverse, read, match | Privileges on tags and payload fields (AC14, AC26) | "Traverse without read": a copy may pass through an ancestor it cannot read, which is a stub or a known id (dynamic placement §6.2) | Role-to-label grants with no relationship to the data |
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
| RQ1 | **Up, existence**: is Y an ancestor of X? | Is this scan under that package? | AC02; every inherited permission |
| RQ2 | **Up, along named backlinks**: does X reach Y by the path `assignment.package`? | Y is the scan's package, not some other package in its closure | Exactness of RQ1 where a tag can be reached two ways (a person as courier and as `addedBy`) |
| RQ3 | **Down, by tag, existence**: is there an event of tag T below Y? | Has this device issue been returned? | Revocation (AC20) |
| RQ4 | **The V**: is there an event of tag G below both A and P, whose named legs end at A and at P? | Is P a member of a team of depot A? | AC03 to AC09: the core check |
| RQ5 | **A chain of Vs** | Shared with a team, P is in the team | AC08, AC12 |
| RQ6 | **Down, enumeration from the anchor**: all holders of a relation on A | Who can see this case? | Share dialogs, audits, "who has access" |
| RQ7 | **Down, enumeration from the actor**: all anchors where P holds a relation (the **standing**) | Which depots is P staff of? | Lists, sync, row-level security |
| RQ8 | **Resources under a set of anchors** | Every case under any of my depots | List queries (AC30 by construction) |
| RQ9 | **Negation at a grant**: no event of tag R backlinks G | Not removed | AC20, AC21 |
| RQ10 | **As of a position**: the same questions against the store as it was at a token | Read-your-grants; a command's snapshot | Consistency (section 5.8) |
| RQ11 | **As of an occurrence time**: was the grant live when the event happened? | A scan made before the device was returned | AC32, offline acceptance |
| RQ12 | **Down, tag-free**: everything that references Y | — | Not needed for authorization. Deletion and erasure need it (`EventDeletion.ts`), which is a separate concern |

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
Negation (RQ9) is one more probe anchored at G.

What the probe cannot do alone:

- **Be exact.** It returns grants where A or P sits in the closure for another reason. With one or two candidates
  per pair this is a row filter. From the actor's end (RQ7) it is not small: an administrator who added a thousand
  members is in a thousand closures as `addedBy`.
- **Run fast outside Postgres.** SQLite has an index on `tag` only and tests the closure with `json_each` per row
  (SQ:364, SQ:481-485). The key-value store keeps an in-memory map by tag and scans the bucket (KV:377-379). The
  memory store scans. All three are linear in the number of events of the grant tag.
- **Answer RQ8 for a set of anchors** in one leaf. Contract rule 3 gives `tracesTo` "all of these ids"; a list
  restricted to a standing needs "any of these ids".

### 4.3 Index structures

| Structure | Answers | Write cost | Storage | Postgres | SQLite | KV (phone) | Memory | Verdict |
|---|---|---|---|---|---|---|---|---|
| **Ancestor closure on each event** (`flat_ids`) | RQ1 in O(1) on the resource's row | Union of the parents' closures at append (PG:2705-2726 per dynamic placement §6.1) | Mean 2.26 ids, maximum 20 on RouteLab's development data (dynamic placement §2.2) | exists (PG:131) | exists (SQ:79) | exists (KV:124) | exists | Keep. It is the reason nothing here needs a traversal |
| **Backlink paths on each event** | RQ2 on the resource's row; the leg check of RQ4 | Derived from the parents' paths at append | Same order as the closure | exists (PG:605-615) | **absent** (`Commutativity.ts:1-11` says SQLite keeps none) | exists (KV:125) | exists (Mem:90) | Keep; add to SQLite, or have SQLite walk the leg by id (at most leg-length reads) |
| **(tag, ancestor) lineage index** | RQ3, RQ4 candidates, RQ6, RQ9 | One GIN entry per closure id | Proportional to the closure | exists (`TAG_LINEAGE`, PG:368, PG:863) | absent | in-memory by tag only | absent | Keep on Postgres. Not worth building generally on the others: the relation index below covers the grant tags, which are the tags that need it |
| **Relation index** (new) | RQ4, RQ5, RQ6, RQ7, RQ9 exactly, by `(relation, anchor)` and by `(relation, holder)` | One row per grant event per relation it serves, one row per revoking event; computed from fields the append already has in hand | Rows only for grant tags: thousands for a RouteLab-sized deployment, where events are millions | a table, two B-tree indexes | the same table | two maps rebuilt from the grant tags' buckets when the read index is built | two maps | **Build.** Section 4.4 |
| **"Any of" lineage leaf** (`tracesToAny`) | RQ8 | none | none | an OR of `(tag, ancestor)` probes (a bitmap OR); beyond about a thousand anchors, a join against the relation index | a join against the relation index, or `json_each` with `IN` | filter over the tag bucket with a set | the same | **Build** as a filter leaf (it is `Filter.or` over leaves, so rule 3 already defines its meaning) |
| **Standing, materialised per actor** | RQ7 in O(1), row-level security arrays | Changes only when a grant or revocation touches the actor | One small set per actor per relation | RouteLab's `access.*` functions compute it per statement from fact tables (section 6) | a query over the relation index | the same | the same | Not a structure of its own: it is the relation index read by holder, memoised per request. Materialise only where an enforcement point cannot call back (row-level security) |
| **Child index** (parent, backlink key → child), tag-free | RQ12; one-hop inverse adjacency | One row per backlink | About one row per backlink | absent | absent | absent | absent | Not for authorization. Build it when deletion or erasure needs it |
| **Flattened group closure** (Zanzibar's Leopard; memory) | RQ5 when groups nest deeply | Incremental maintenance on every membership change; a removal can touch many rows | Up to groups × members | — | — | — | — | **Defer** until a model has groups inside groups more than two or three deep. A bounded repeat over the relation index covers the rest |
| **Reachability labelling** (interval or tree-cover labels, 2-hop labels, GRAIL; memory of the literature) | RQ1 with labels smaller than the closure | Labels depend on the whole graph; an append-only, content-addressed, multi-writer DAG would have to relabel or keep labels outside the id | Small | — | — | — | — | **Reject.** The stored closure is the simplest labelling there is, closures are small, and horizons already bound what a copy carries (dynamic placement §6) |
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
- **Holders that are not ids.** For a link token or an email (AC06, AC07) the `holder` column holds the digest the
  actor must present, with a kind marker. For a group holder (AC08) it holds the group's anchor id, and the check
  joins once more through the group's relation.
- **It follows the events.** Like ids, the rows are recomputed by the receiver of a copy and never sent. A device
  holds the rows for the grants it holds.
- **Changing the policy rebuilds it.** The index carries a hash of the relation declarations (the trick of
  RouteLab's hash-named policies, `RL:packages/projections/src/access/policy-sql.ts:15-17`). A changed relation is
  rebuilt from the grant tag's events, an index build over thousands of rows.
- **Positions.** `position` lets a check run "as of" a token (RQ10); `occurred_at` on both tables answers RQ11
  without reading events.

**Cost.** Writes: for a tag that is not a grant or a revoker, nothing. For a grant: one row per relation it
serves (a `TeamMemberAdded` serves `teamMember` and `depotStaff`: two rows). Reads: a check is one index lookup
and one anti-join; a standing is one range scan by holder. Upper bound: the index grows with grant events, not
with data. A deployment with 10,000 people, each with 20 live grants, is 200,000 rows. A relation whose grant tag
is high-volume (someone declares every scan to be a grant) would defeat this, so the policy lint warns when a
grant tag is terminal (nothing backlinks it, derived) or has a `series` storage class.

**Is it just a projection?** Yes: it is the always-warm materialisation of the relation's query (section 5.3),
with one property that lets it live inside the store: each row comes from one event, so there is no fold state
and no ordering to get wrong. A store without it falls back to the filter plan, which is slower and has the same
meaning. That fallback is the reference the index is tested against (law:access-1).

**Revocations are negating events, and nothing prunes them** (review finding B-02). Liveness is an anti-join with
`relation_revocations`, so a revocation row must outlive any deletion of the revoking event. Revoking tags (every
tag named in a relation's `revokedBy`), and any tag a requirement reads through an absence ("no later event
backlinks X": a return, a resolution) are **negating**, derived from the declarations. No store prunes or evicts a
negating event while the event it negates is held, on a device (retention) or on a replica (eviction); and the
index keeps a revocation as a tombstone row even if its event is deleted on purpose. Law: deleting any deletable
set never turns a refused check into an allowed one (todo T50 for the store side, A07 for the index).

### 4.5 Placement, horizons, copies and storage classes

| Concept (dynamic placement, storage classes) | What authorization needs from it | Consequence |
|---|---|---|
| **Closure ids are complete on every copy** (rule 1′, §6.2) | RQ1 anywhere | An upward check never fails with `BeyondHorizon`: it reads ids, not bodies |
| **Stubs carry tag, closure and backlink paths** (§6.2) | The leg check on a grant whose parent is past a horizon | Holds: a leg ends at an id, and an exclusive horizon on the principal tag (`UserAccountCreated`, `PersonHired`) still leaves the id. A condition that reads the *anchor's payload* (AC16: the depot's region) is a walk and counts in the reach of whatever evaluates it |
| **Conflict keys** `(tag, anchor)` (§2.2) | A *pinned* check watches `(grant tag, anchor)` and `(revoker tag, grant id)` | Pinning authorization on a command adds watch shapes. A command with no requirement is a free append today (`OpenCase`, target API §9); pinning its check would make it need an authority. So the default is **read, not pinned**, and pinning is chosen per permission (section 5.5) |
| **Key feeds and completeness** (§5.1) | Negation: "no revocation" is sound only if the unit holds the complete feed of `(revoker tag, grant id)` | The hard problem of dynamic placement §1 item 8, inherited as is. A unit that enforces a relation must hold that relation's grant and revoker feeds for the anchors it serves. A count-and-XOR digest detects faults, not a relay that withholds on purpose (finding B-19), so where completeness backs an authorization decision the digest is a non-linear multiset hash (LtHash) or the ids are listed (P07). A device decides against its own copy (its decisions are facts once admitted); it cannot author grants or revocations, which are `hub`-class tags |
| **Replicas placed by query** (§4) | Every unit that serves reads needs the actors' standings | Grant and revoker tags are small, change rarely and are read everywhere: place their feeds on every read unit, as Zanzibar replicates relationship data everywhere (memory) |
| **Horizon tags** (§6.3) | Anchors of relations are the entities people are granted access *to* | Relation anchors are good horizon candidates, and the lint can say so ("`DepotOpened` anchors 3 relations and is not a horizon") |
| **Storage classes: terminal and `series` tags** (storage classes §4) | A per-event check on a million pings is the wrong grain | A terminal tag is authorised through its anchor and a time window only (AC19, AC28), so the `series` driver's anchor-and-time index answers the restricted read directly. The policy lint refuses a payload condition on a `series` tag unless the field is an indexed column |
| **Wire formats and frames** (storage classes §5) | The gate decides per event today (`canRead`, `SyncServer.ts:789`) | For a `series` tag the gate decides per anchor and window, and a frame is served or not as a whole |
| **Commit tokens and read-your-writes by id** (§4.5) | Read-your-grants | A grant command's token names the grant event; a read "after" it waits for the unit to hold that event, and the relation index row is written with it |


---

## 5. An API design

### 5.1 What it is, and what it refuses to be

A user declares **relations**, **permissions** and one **policy**. The declarations are data, typed by the
registry, and compile to things the library already has or plans: filters, queries, command contexts, sync
selections, an index, and SQL for one store.

The limits that keep it from becoming a graph query language:

1. **Two fixed ends.** Every expression connects a resource to the actor. There are no variables, no returned
   bindings, no joins the user writes.
2. **One shape of path.** Up from the resource to an anchor (a dot path over backlinks, as in the ghost graph);
   one grant event with two upward legs; optionally, a holder that is "whoever holds another relation" (a chain).
   There is no free alternation of directions.
3. **Negation only as revocation**: an event that backlinks the grant directly. No general `not exists`.
4. **Repetition only as a bounded chain of the same relation** (nested groups), with a declared maximum depth.
5. **Conditions are predicates on rows already read**: the resource, the grant, the anchor, the actor, the clock.
   They cannot start another search.
6. **No aggregation** ("two of three approvers" is a domain requirement over a query, not a permission).

Everything in the catalogue fits inside these. If a later check does not, the escape is deliberate and visible:
`Permission.custom(query, predicate)` takes any `Query` and is reported by the lint as unanalysed (it gets the
reference evaluator and no compiled plan).

### 5.2 Declaring it

#### The boundary with authentication: what authorization receives

Authentication answers *who*; authorization answers *may*. A separate study,
[`authentication.md`](authentication.md), owns how a request or a
device becomes an actor: the actor model, credentials, sign-in flows, identity as events, and the provider port.
This document owns none of that. It states only what the policy needs to be handed, and both documents should
agree on this list:

| # | What authorization receives | Why it needs it | Used by |
|---|---|---|---|
| 1 | **The principal's identity event ids**, each with its tag: an account or person, a device or store enrolment, a service. None at all means anonymous | The holder end of every relation leg is one of these ids | Every relation |
| 2 | **Identity facts, as they hold now and as of a time**: this address is verified (since when), this account is suspended, this device is enrolled and not returned, these attributes come from the identity provider | Conditions on permissions; the "as of" forms of section 5.8 | AC06, AC16, AC17, AC25, AC32 |
| 3 | **Presented credentials, as digests**: bearer items this request carries, such as a link token | Matching a grant whose holder is "whoever presents this" | AC07 |
| 4 | **The strength of the authentication**: the methods used, an assurance level, when the person last authenticated, whether the session is bound to a device key | Step-up rules: "resolving a case needs a second factor within the last 15 minutes" | Conditions on sensitive permissions |
| 5 | **Whom the principal acts for**, if anyone | Impersonation and support access | AC24 |
| 6 | **The position at which the identity facts were read** | So the identity facts and the grants are judged in one snapshot | Section 5.8 |
| 7 | **The kind of actor**: a person, a declared system actor, break-glass | Declared bypasses | AC34 |

Three rules keep the two concerns apart.

- **Authentication reports facts; it never decides what they permit.** "An unverified email may read its own
  drafts but may not accept an invitation" is an authorization rule over an identity fact, written as a condition
  on a permission. It is not an authentication state such as "partially signed in". The authenticator says "this
  address, verified: no"; the policy says what follows.
- **Authorization never authenticates.** It parses no token, checks no key and looks up no session.
  `Access.presents(digest)` compares digests the authenticator has already extracted and vouched for.
- **A credential is not a source of permissions on data.** Roles or scopes carried in a token are identity facts
  of kind 2 at best. What an actor may do to a resource comes from grant events.

Where identity lives in the store as events (accounts, verified addresses, device enrolments, suspensions), the
facts of kind 2 need no special channel: **an identity fact is a relation over identity events**, with the same
index, the same revocation rule and the same "as of" as any other. `emailVerified` below is one. Only what is not
in the store (the strength of this session, a token in this request) has to arrive on the actor value.

The policy is typed by the actor it expects, so a policy that reads a fact the authenticator cannot supply does
not compile. That is the shared type parameter of the 2026-08 design (history 2026-08-06 §3.3: "the gate can only
consume what the authenticator can prove"). The shape below is the authentication study's (§2.2), which is
canonical (`../decisions/2026-12-identity-and-access.md` item 6).

```ts
import { Access, Actor, Relation, Permission } from "graph-eventstore"

export class CompanyActor extends Actor.Class<CompanyActor>()("CompanyActor", {
  account: S.optional(Id("AccountOpened")),  // 1: all principals absent means anonymous
  person:  S.optional(Id("PersonHired")),    // 1: resolved from the account by a declared relation
  device:  S.optional(Id("DevicePaired")),   // 1: the pairing the session's device key proved
  regions: S.Array(S.String),                // 2: an attribute from the identity provider
}) {}
// Actor.Class adds: presented (3: digests of link tokens), authentication: { method, strength, at } (4: strength
// is the ordered enum NONE | BEARER | SINGLE | MULTI | HARDWARE), actingFor (5), identity (2, lazily).

// An identity fact as a relation over identity events (kind 2), usable "now" or "as of":
export const emailVerified = Relation.make("emailVerified", {
  grant: "EmailVerified",                    // payload: { addressDigest }; an illustrative identity tag
  object: (g) => g.person,
  holder: (g) => g.person,
  attributes: (g) => ({ address: g.payload.addressDigest }),
  revokedBy: { EmailRemoved: (r) => r.verification },
})

// "An unverified email may not accept an invitation" is a permission, not an authentication state:
export const acceptInvitation = Permission.make("invitation.accept", {
  on: "CaseSharedByEmail",                   // payload: { addressDigest }
  allow: (invitation, actor) =>
    emailVerified.at(actor.person).where(({ attributes }) => attributes.address === invitation.payload.addressDigest),
})

// A step-up rule reads the strength and nothing else about how the person signed in:
const recentSecondFactor = Access.when<CompanyActor>((actor, { now }) =>
  Actor.atLeast(actor, "MULTI") && DateTime.distance(actor.authentication.at, now) < Duration.minutes(15))
```

**Words.** A relation's two legs are its **object** (what the grant is about: the depot, the package; declared
`object:`) and its **holder**. Prose below calls the object's id the relation's *anchor*, as placement calls the id
of a conflict key; storage classes call their clustering backlink `clusterBy`, so the three no longer collide.

**Relations.** A grant tag and two legs, each a dot path from the grant, checked against the registry: the anchor
leg must end at one tag, the holder leg at the actor's principal tag, at another relation's anchor, or at a digest
the actor presents.

```ts
// AC03. One hop each side.
export const assignedCourier = Relation.make("assignedCourier", {
  grant: "PackageAssigned",
  object: (g) => g.package,                        // → PackageRegistered
  holder: (g) => g.courier.person,                 // → PersonHired
})

// AC04, the owner's inverse case. From the depot this is down, down, up; from the grant it is two legs.
export const depotStaff = Relation.make("depotStaff", {
  grant: "TeamMemberAdded",
  object: (g) => g.team.depot,                     // → DepotOpened, two hops
  holder: (g) => g.person,                         // not g.addedBy: the label is the policy
  revokedBy: { TeamMemberRemoved: (r) => r.membership },
  attributes: (g) => ({ role: g.payload.role }),   // AC09: carried into the index
  roles: ["DISPATCHER", "LEAD"],                   // AC10: ordered, later includes earlier
})

export const teamMember = Relation.make("teamMember", {
  grant: "TeamMemberAdded",
  object: (g) => g.team,
  holder: (g) => g.person,
  revokedBy: { TeamMemberRemoved: (r) => r.membership },
})

// AC05, AC08, AC18. A share with a person or with a team, optionally expiring.
export const caseShare = Relation.make("caseShare", {
  grant: "CaseShared",
  object: (g) => g.case,
  holder: (g) => g.with.match({                    // a union backlink
    PersonHired: (person) => person,
    TeamFormed: (team) => teamMember.holdersOf(team),   // a chain: one more lookup
  }),
  revokedBy: { CaseShareRevoked: (r) => r.share },
  liveWhile: (g, { now }) => g.payload.until === undefined || DateTime.lessThan(now, g.payload.until),
})

// AC07. The holder is whoever presents the matching digest; no backlink exists yet.
// (For an email, the holder is the person for whom the `emailVerified` identity fact matches the address.)
export const trackingLink = Relation.make("trackingLink", {
  grant: "TrackingLinkIssued",                     // payload: { tokenDigest, until }
  object: (g) => g.package,
  holder: (g) => Access.presents(g.payload.tokenDigest),
  revokedBy: { TrackingLinkRevoked: (r) => r.link },
})

// AC01, AC28. No grant event: the resource names its holder.
export const caseOpener = Relation.direct("caseOpener", { on: "CaseOpened", holder: (e) => e.openedBy })
export const shiftCourier = Relation.direct("shiftCourier", { on: "ShiftStarted", holder: (e) => e.courier.person })
```

`revokedBy` is checked against the registry too: the named backlink of the revoking tag must point at the grant
tag. A relation whose grant tag has events that backlink it and are not listed is reported ("`TeamMemberAdded` is
backlinked by `TeamMemberPromoted`, which `depotStaff` neither lists nor ignores"), because that is how a role
change (AC11) gets forgotten.

**Permissions.** An action on a resource tag: which relations allow it, reached from the resource by an upward
path, with conditions. `deny` overrides `allow` (Cedar's rule).

```ts
export const readPackage = Permission.make("package.read", {
  on: "PackageRegistered",
  allow: (pkg) => Permission.any(
    assignedCourier.at(pkg),
    depotStaff.at(pkg.depot),                      // this study gives PackageRegistered a `depot` backlink
    trackingLink.at(pkg),
  ),
})

export const readCase = Permission.make("case.read", {
  on: "CaseOpened",
  allow: (c) => Permission.any(caseOpener.at(c), caseShare.at(c), depotStaff.at(depotOfCase(c))),
})

// AC31, AC16. A command-time check on the target, with a role and an attribute of the actor.
export const resolveCase = Permission.make("case.resolve", {
  on: "CaseOpened",
  allow: (c, actor) =>
    depotStaff.at(depotOfCase(c)).as("LEAD")
      .where(({ anchor }) => actor.regions.includes(anchor.payload.region)),
  pin: true,                                       // section 5.5
})

// AC19. Dispatch sees a courier's track only during the shift; the courier always sees their own.
export const readTrack = Permission.make("track.read", {
  on: "ShiftStarted",
  allow: (shift) => Permission.any(
    shiftCourier.at(shift),
    depotStaff.at(shift.courier.depot).during(shift, Shifts.window),
  ),
})

const depotOfCase = Path.from("CaseOpened", (c) => c.about.match({
  PackageRegistered: (p) => p.depot,
  PackageScanned: (s) => s.assignment.package.depot,
}))
```

**The policy** binds permissions to the things that are enforced, and is fail-closed: a tag, query or command
with no entry is refused, and the lint lists it.

```ts
export const policy = Access.policy(registry, { actor: CompanyActor })
  .tags({
    PackageRegistered:       { read: readPackage },
    PackageAssigned:         { read: readPackage.via((a) => a.package) },                  // AC02: inherited upward
    PackageScanned:          { read: readPackage.via((s) => s.assignment.package),
                               append: assignedCourier.at((s) => s.assignment.package) },
    ShiftStarted:            { read: readTrack, append: Access.self((s) => s.courier.person) },
    CourierLocationCaptured: { read: readTrack.via((e) => e.shift),                         // a leaf: by anchor only
                               append: shiftCourier.at((e) => e.shift) },
    CaseOpened:              { read: readCase, append: Access.signedIn },
    CaseResolved:            { read: readCase.via((r) => r.case) },
    PersonHired:             { read: Access.fields({                                         // AC26
                                 name: Permission.any(Access.self((p) => p), sameDepot),
                                 "*":  hrOnly }) },
    DepotOpened:             { read: Access.public },                                        // AC29, with a reason
  })
  .commands({
    ScanPackage: ({ assignment }) => assignedCourier.at(Path.of(assignment).package),
    OpenCase:    () => Access.signedIn,
    ResolveCase: ({ case: c }) => resolveCase.at(c),
    ShareCase:   ({ case: c }) => readCase.at(c),          // AC22: you may share what you can read
  })
  .queries({
    OpenCasesByRegion: Access.aggregate(({ region }, actor) => actor.regions.includes(region)),   // AC27
    // PackageTimeline and CourierTrack need no entry: their sources are anchored (section 5.6).
  })
  .actorBacklinks(["openedBy", "addedBy", "sharedBy"])     // must equal the actor on every append
  .system(["projector", "placer", "import"])               // declared bypasses, each with a reason
```

Where it plugs into the target API, replacing `Authz.byCone(registry)` (the same forms as §5.7):

```ts
export const CompanyApi = Api.make(Company, { expose: { … }, access: policy })
const hub = Sync.hub({ authenticate, admit: Admission.fromPolicy(registry, policy), receive: Access.receiveGate(policy) })
const AccessLive = Access.layer(policy)          // what Commands.run and Queries.run require in-process
```

Because relations, permissions and the policy are values, **a domain module can export its own relations**
(`org.relations`) and a policy merges them, in the same way registries merge. Authorization still never reads the
domain at run time.

### 5.3 What a relation compiles to

A relation is a `Query` (target API §3) with three parameterisations of the same sources and fold:

| Query | Parameters | Sources | Result |
|---|---|---|---|
| `relation.check` | anchor, actor | `Filter.tag(grant, …revokers).tracesTo(anchor, holder)` | a decision and its witness (the grant id) |
| `relation.holders` | anchor | `Filter.tag(grant, …revokers).tracesTo(anchor)` | live holders with attributes |
| `relation.standing` | actor | `Filter.tag(grant, …revokers).tracesTo(holder)` | live anchors with attributes |

The fold pairs each grant with the revokers that backlink it, checks the legs on the grant's row, applies
`liveWhile`, and keeps the live ones. Being a query, a relation gets for free what every query gets: a footprint
a command can pin, a commit token to wait for, a replication set a device can subscribe to, and a materialisation
policy.

The planner picks one of three plans with the same meaning:

| Plan | Where | Check costs |
|---|---|---|
| **Index** | a store with the relation index (section 4.4) | one lookup, one anti-join |
| **Closure probe** | Postgres without the index | one `(tag, ancestor)` probe with both ids, leg check on the candidates, one probe per candidate for revokers |
| **Scan** (the reference) | any store | the tag's events, filtered by the reference matcher |

```sql
-- depotStaff.check(D, P), index plan
SELECT e.grant_id, e.attributes FROM relation_edges e
 WHERE e.relation = 'depotStaff' AND e.anchor = $D AND e.holder = $P
   AND NOT EXISTS (SELECT 1 FROM relation_revocations r WHERE r.grant_id = e.grant_id);

-- the same, closure-probe plan (the paths' JSON shape is illustrative)
SELECT g.id FROM events g
 WHERE jsonb_set('{}', ARRAY[g.tag], g.flat_ids) @> '{"TeamMemberAdded": ["D", "P"]}'
   AND g.backlinks ->> 'person' = 'P'
   AND g.backlink_paths #>> '{team,depot}' = 'D'
   AND NOT EXISTS (SELECT 1 FROM events r
                    WHERE jsonb_set('{}', ARRAY[r.tag], r.flat_ids) @> jsonb_build_object('TeamMemberRemoved', jsonb_build_array(g.id)));
```

A **permission** compiles to: the upward path from the resource to each anchor (ids read from the resource's own
row), then one relation check per alternative, short-circuiting, then the conditions. Its result is three-valued,
after SpiceDB's caveats: `Allowed(witness)`, `Denied`, or `NeedsContext(what)` when a condition needs something
the evaluator does not hold (an actor attribute that was not supplied, a revocation tail a device cannot prove
complete).

### 5.4 Standing: the actor's end, evaluated once

`Access.standing(actor)` evaluates every relation from the holder's side and returns, per relation, the set of
anchors (with attributes). It is what part four §4 called the principal-anchored prefix and RouteLab calls
principal sets (`access.project_ids('FIELD')`, `access.organization_ids('ADMIN')`).

- Computed at most once per request, lazily per relation, at the request's position.
- Size is bounded by the actor's live grants: tens for a field researcher, hundreds for an administrator.
  Beyond about a thousand anchors per relation, enforcement points join against the relation index and do not
  carry the set (the same bound RouteLab's design states for its arrays, §8.2).
- It is the only way to answer list questions, and the only thing sync and row-level security need.

### 5.5 Commands: a separate stage, and how it differs from requirements

`Commands.run` gains one stage, before requirements:

```
1. decode the input            ids are typed; existence is the store's job
2. read the Actor              from the environment
3. AUTHORIZE                   the command's permission, evaluated at the context's position
                               → Forbidden { permission, on }, or NotFound when the actor may not even see the target
4. requirements                predicates over queries, run in a context with the Actor service removed
5. handle                      builds the chain; actor backlinks are filled by the pipeline, not the handler
6. AUTHORIZE THE CHAIN         each event's tag has an `append` permission; actor backlinks equal the actor
7. append                      with the context: requirement sources, plus authorization sources where `pin: true`

Backlink targets named in the input are authorized at step 3 **before** their existence is checked, and a target
the actor cannot read is answered exactly as a missing one (`NotFound`), so deterministic ids are not an
existence oracle (finding B-23). An idempotent re-append of an event the actor cannot read is answered as a fresh
append.
```

Steps 3, 4 and 7 use **one context**, so the check and the action see the same snapshot.

| | Requirement | Authorization |
|---|---|---|
| The question | Is this act valid in the domain, whoever performs it? | May this actor perform it? |
| Sees the actor | Never. Requirements run in a context from which `Actor` has been removed (`Effect.serviceOption(Actor)` would type-check, so the removal is the guarantee, with a lint against reading it; finding B-18) | Always |
| Declared | On the command, by the domain | In the policy, by whoever owns access; one entry per command, missing means refused |
| Applies to | Commands only | Commands, queries, sync, fields |
| Failure | A typed domain error the user is meant to read (`DeviceWasReturned`) | One uniform `Forbidden`, or a masked `NotFound`; never reveals why beyond the permission's name |
| Order | After authorization, so a refused actor learns nothing about domain state | First |
| Consistency | Always pinned: its footprint is the command's consistency boundary | Read at the same position; pinned only when the permission says `pin: true` |
| Under merge and offline | Reported by Verify per rule (holds under merge, or needs coordination) | Decided where the command runs, against that store's copy; a device's decision is admitted by authoring class, write relation and standing as of its last acknowledged sync, never re-checked as a command (section 5.8) |
| Bypass | None | A declared system actor; audited break-glass |
| Changes when | The domain model changes | A grant event is appended (data), or the policy is redeployed |
| Verified by | Rules over histories (wave 7) | The access laws (section 5.9) |

The target API's own example shows the line. "The scan's shift belongs to the courier the package is assigned
to" (the path agreement `agree` on `PackageScanned`) is a **domain rule**: it would be false whoever sent the command.
"The device of this session is the one issued to the signed-in person, and it has not been returned" (AC25) is
**authorization**: it is about who is asking. `DeviceStillHeld` stays a requirement.

**Why not pin by default.** A pinned check adds watch shapes `(grant tag, anchor)` and `(revoker tag, grant)` to
the command. That turns a free append into one that needs an authority (section 4.5) and makes every command of
an organisation conflict with every membership change. Unpinned, a revocation that lands between the check and
the append can let commands through that were decided against a context captured before it. The bound is the
**age of that context**, not "one command": a phone offline for three days decides every command against its
copy (finding B-14). A permission may therefore declare `maxContextAge` (a context older than that is refused for
it); the default for observations and ordinary edits is no limit; `pin: true` is for acts where one stale success
is unacceptable (approving, publishing, granting), and those are `hub`-class tags anyway.

### 5.6 Reads: restricting a query

`Queries.run(query, params)` reads the actor and applies the policy in one of four ways, chosen at build time
from the query's definition:

| Case | Example | What happens |
|---|---|---|
| **Anchored sources**: every source leaf traces to an id taken from the parameters | `PackageTimeline({ pkg })`: `Filter.tag(…).tracesTo(pkg)` | One permission check on the anchor per tag in the leaf, before the query runs. If the tags of a leaf differ in permission, the leaf is split and the refused tags are dropped. Cost: constant per request |
| **Unanchored sources** | "all open cases" | Each leaf is rewritten to `tracesToAny(standing anchors)`, per alternative of the tag's read permission. The fold then runs over what the actor may read, which makes tenancy isolation (AC30) true by construction |
| **Materialised or accelerated** | `OpenCasesByRegion` kept in a Postgres table | The stored rows must be keyed by an anchor the permission is expressed on (the "scope column"). The restriction is a predicate on that key: `depot_id = ANY(standing)`. On Postgres it can be emitted as row-level security (section 6); elsewhere the library adds it to the read. A materialisation whose key does not determine access is refused at `Model.make`, unless the query is declared aggregate |
| **Declared** | `Access.aggregate(…)`, `Permission.custom(…)` | The query-level entry replaces derivation. Aggregates may fold events the actor cannot read individually (AC27), so they are explicit, listed in the policy lock file, and may carry a minimum group size |

Field-level visibility (AC26) applies only to **personal fields** (`personal-data.md`). A plain field travels in
clear to anyone who can receive the event, because a receiver needs the exact encoded payload to re-hash it
(finding B-04), so the policy lint refuses a field-level read rule on a plain field. A personal field enters the
id as a commitment; a reader without the subject's key decodes it as `Personal.Redacted`, so "may not read" and
"holds no key" are the same branch, on the hub, on a replica and on a phone. For an accelerated table the personal
columns are declared on the query (as RouteLab's `personal` columns are) and masked in the read.

A read by id (AC13) is the event's tag permission, answered as not found when refused, as the sync server already
does (`SyncServer.ts:649`).

### 5.7 Sync and the generated surfaces

`Sync.hub({ authenticate, admit: Admission.fromPolicy(registry, policy), receive: Access.receiveGate(policy) })`
replaces today's two hooks (`SyncCallerGate`, `SyncServer.ts:56-76`). In 0.2, before this policy exists, `admit`
and `receive` take application functions (SEC04, `target-api.md` §6):

- **What a device may receive** (`canRead`): the device's selection is intersected with the actor's standing. A
  cone is served if the actor holds the tag's read permission at the cone's anchor; tags inside it the actor may
  not read are left out; a terminal tag restricted to its subject (own pings) becomes a filter on its anchor.
- **What a device needs in order to decide locally**: the grant and revoker events of the relations in its own
  standing. `Selection.standing(policy)` adds them, so the phone can run the same checks as a predictor.
- **What a device may send** is **admission**, not authorization (`threat-model.md` §3): every tag in the chain
  is of authoring class `device`; every act's actor backlink equals the authenticated actor, which is the actor
  binding RouteLab's sync server added by hand after the gap was found
  (`RL:docs/plans/2026-10-11-write-authorization-gap.md`, status paragraph); the tag's declared **write relation**
  (`authoring: { device: { relation, at } }`) holds for the author at its anchor, one indexed lookup (RQ1), not
  `canRead` (read access is not write access, finding R2B-01); every backlink of every device-class event lies in
  the author's read standing; path agreements and budgets hold. The relation and standing are judged **as of the
  device's last acknowledged sync**, and what fails them is **quarantined**, never dropped (DR-26). No `append`
  permission's conditions are evaluated against a synced event. An act a device may not author is recorded as a
  request event.
- **A principal that is a device, not a person** (the 2026-08 store-grain design) is an actor with `device` and no
  `person`; relations whose holder leg ends at a device tag serve it with no change.

`Api.make(Model, { access: policy })` generates, per surface: the actor from the transport's authenticator;
`Forbidden` and `NotFound` mapped to status codes and MCP errors; the commit token returned by a grant command
passed as `after` on the next read; and a `can` endpoint (`Api.can(permission, target)`) so a user interface can
hide what would be refused, using the same evaluator. `Api.cli` gets `access explain <actor> <permission>
<target>`, which prints the witness or the first failing alternative.

### 5.8 Consistency, revocation, caching, time

- **Positions.** Every decision is made at a position: the read's token, the command's context, the device's
  frontier. Positive answers are monotone; only revocation, expiry and `deny` can turn a yes into a no.
- **Read-your-grants.** A grant command returns a commit token naming the grant event. A read "after" it waits
  until the serving unit holds the event; the index row is written with the event, so there is nothing else to
  wait for. RouteLab needs a waited `access` schema for this today because its facts are projected asynchronously
  (`RL:docs/plans/2026-11-25-read-authorization-design.md` §0.7 and correction 2).
- **Revocation latency.** On the unit that accepts the revocation: zero. On a replica: the feed's lag, which the
  query's freshness class already bounds. On a device: until the next sync. What the device authored meanwhile is
  admitted if it stayed within the device's authoring class, its write relation and its standing **as of the
  device's last acknowledged sync**, and quarantined otherwise; a permission may bound the gap with
  `maxContextAge` (beyond it, quarantine); `pin: true` means zero on the authority.
- **Caching.** A standing is cached per (actor, policy hash) with the position it was computed at, and reused
  while no grant or revoker row for that holder is newer. A cheap way to know: a per-holder counter in the
  relation index. Denials are not cached across requests.
- **Expiry and clocks.** `liveWhile` reads a clock the enforcer supplies. On the hub that is the server's clock.
  A device's clock is advisory: the hub never accepts a claimed `occurredAt` as evidence that a grant or a pairing
  was live (finding B-11; `threat-model.md` §4 row 4 and §5).
- **History (AC32, RQ11).** Two different questions, and a permission says which it means:
  `relation.at(x)` asks about now; `relation.at(x).asOf((e) => e.occurredAt)` asks whether the grant was live
  when the event occurred, from the `occurred_at` columns of the index.
- **Offline acceptance (AC32, AC33), superseded.** The earlier design let the hub re-evaluate an `append`
  permission on receipt, "as of receipt" or "as of occurrence". Decision 1, authoring classes and round-2
  decision 4 replace it: a device's events are admitted by class, author, write relation and standing, judged as
  of the hub position the device last acknowledged (which the device cannot forge, unlike `occurredAt`); an act
  that needs approval it could not get offline is a request event, which a command on the hub accepts or rejects
  later. Nothing is dropped: an event that fails the relation or standing check is quarantined until an
  authorized hub command accepts or rejects it, and a structurally refused event stays on the device, reported
  (`SyncServer.ts:596`). Keyhive's concurrent revoke-versus-act case is settled by the class (a device cannot
  author a grant) and by the position: acts decided before the device could have heard of a revocation are
  admitted; acts after it are quarantined.
- **Delegation and cascade (AC22, AC23).** "You may grant only what you hold" is the permission on the granting
  command. Cascade is opt-in on the relation (`cascade: (g) => g.sharedBy` means the share is live only while its
  issuer still passes the same permission), because it makes a check a bounded chain.
- **Impersonation (AC24).** The actor carries `person` and `actingFor`. A support relation (`SupportGranted`,
  expiring) must hold for `person` at the target's anchor, the decision uses the intersection of that grant and
  `actingFor`'s standing, and appended events record both.
- **Break-glass and audit (AC34).** `Access.breakGlass(reason)` is a declared actor kind that every enforcement
  point allows and records. `Access.decisions` is a stream of decisions (actor, permission, target, witness or
  refusal, position) that an application can append as events or ship to a log; a policy may mark permissions
  whose *allowed* decisions must be recorded (reads of personal fields, as RouteLab's `audit.personal_reads`).

### 5.9 Verification

The access laws run in `Verify` over generated histories (wave 7's generators V01 and the command explorer V05),
with generated actors. Laws law:access-1 to law:access-5 need no user rules.

| Law | Statement | How it is checked |
|---|---|---|
| **law:access-1. The plans agree** | For every history, actor, permission and target, the index plan, the closure-probe plan, the generated SQL and the reference evaluator return the same decision | Differential test per store, like T23 for filters |
| **law:access-2. Non-interference** | For every actor and exposed query, the answer does not change when events the actor may not read are added, removed or altered | Generate a history, compute the answer, mutate only unreadable events, compare. This is the precise form of "no path grants more than declared", and it catches a materialisation whose key does not determine access |
| **law:access-3. Every allow has a witness, and labels are exact** | An allowed decision names a grant chain that matches a declared relation leg by leg. The generator puts every principal in every *non-holder* backlink position (`addedBy`, `sharedBy`, `openedBy` where it is not the holder) and expects no access from it | Part four's trap (the designating admin read as a designated researcher) as a standing test |
| **law:access-4. Revocation takes effect and is exact** | After a revoker is stored at position p, every decision at or after p that relied only on that grant is `Denied`; a new grant restores access; a revoker never affects another grant | Generated grant, revoke, re-grant sequences, in every order the DAG allows |
| **law:access-5. Fail closed** | A tag, query, command or field with no policy entry is refused on every surface | Enumerate the registry and the `Api` against the policy |
| **law:access-6. Tenancy** | With two disjoint roots, no actor whose grants are all under one root receives any event, row or field derived from the other | law:access-2 with canary values, RouteLab's harness idea (`RL:docs/plans/2026-11-25-read-authorization-design.md` §8.1) |
| **law:access-7. One snapshot** | With `pin: true`, a revocation interleaved between the check and the append makes the command conflict, and the retry is `Forbidden` | The command explorer with staleness 1 |
| **law:access-8. Convergence** | Two units holding the same events make the same decision at the same clock | The relation fold is order-independent (the existing order-independence law, applied to relation queries) |
| **law:access-9. Admission is exact** | Nothing a device authored outside its authoring classes or as another actor is in the hub's store afterwards; nothing outside its write relation or standing, as of its last acknowledged sync, is in any fold (it is quarantined), and the device is told; nothing inside them is refused or quarantined. A device whose actor holds only read access at an anchor gets no act under that anchor admitted | Replica simulation with a stale, a revoked-after-recording and a modified device; in 0.2 against the application-supplied functions of SEC04 |

And one static artefact: **the policy lock file**. `Access.matrix(policy)` prints, per tag, query and command,
the permission expression in a normal form (relations, legs, conditions by name). It is committed, like the
footprint lock (P21) and the model lock (V09), so a change that widens access is a visible diff in review.

---

## 6. RouteLab's row-level security as a projection: an evaluation

**What it is.** Every relation that the GraphQL server exposes declares an access class and a scope column
(`RL:packages/projections/src/access/classes.ts:38-52`, `:61-68`). A pure function turns each declaration into
policies for one database role, `scoped_reader` (`RL:packages/projections/src/access/policy-sql.ts:254-277`,
`:321-348`). A reconciler compares them with the live catalogue and applies the difference
(`RL:packages/projections/src/access/reconcile.ts:1-41`). The policies call a handful of functions that return
the signed-in person's sets of organisations, projects, networks and people, read from a small `access` schema
that a projector keeps from the event DAG (`RL:packages/projections/src/access/functions-sql.ts:1-32`;
`RL:packages/projections/src/AccessProjector.ts`). The owner's summary: if the data is projected, the row-level
security is projected too.

**What is good, and should be kept as the design's properties.**

| Property | Evidence | In this design |
|---|---|---|
| **One enforcement point under every read path**: fields, joins, aggregates, counts, exports | Option A against plugin filters, design §3.1: "one forgotten path is a leak" | Restriction on a query's sources, before the fold (section 5.6); row-level security as the backstop where tables are exposed to a general query layer |
| **The policy's facts come from the same events as the data** | `access.designations`, `access.designation_removals`: insert-once rows keyed by event id (design §3.2) | The relation index (section 4.4) |
| **The actor's end is evaluated once per statement** | Every set wrapped as a scalar subquery so it is one `InitPlan` (`policy-sql.ts:19-24`) | The standing (section 5.4) |
| **Fail closed**: an undeclared relation is empty, a null scope is invisible | `reconcile.ts:33-36`; `policy-sql.ts:23-24` | Law law:access-5 |
| **Idempotent reconciliation by content hash** | Policy names carry a hash of what they say (`policy-sql.ts:15-17`) | The relation index's declaration hash; the policy lock file |
| **A separate role, a flag, a shadow mode, instant rollback** | Design §3.4 and §8.3: OFF, SHADOW, ON | `Access.layer(policy, { mode })` with the same three modes; shadow compares decisions and logs differences |
| **An oracle that does not share code with the thing it checks** | `RL:packages/projections/src/access/harness/oracle.ts:1-5` | The reference evaluator and law:access-1 |
| **Negation must not fail open** | Correction 8: hiding removal rows under `NOT EXISTS` would bring removed researchers back | The revocation tables are never subject to the restriction they implement; a unit must hold complete revoker feeds (section 4.5) |

**What is bound to Postgres.**

- Roles and `SET LOCAL ROLE`; owners that bypass policies; a second set of permissive policies so that every
  other reader and the read-time projector steps keep working (`policy-sql.ts:7-13`).
- Views: about 175 had to become `security_invoker`, and the reconciler has six problem kinds just for views and
  functions (`reconcile.ts:81-93`).
- `SECURITY DEFINER` functions with pinned search paths, the behaviour of scalar subqueries, the fact that a
  definer function is never inlined (`functions-sql.ts:9-24`, `:39-41`).
- Column minimisation through schema comments and a computed column, because the GraphQL layer ignores column
  privileges (design §1).
- None of it exists on SQLite, on a phone, or on an actor host, and none of it covers commands or sync.

**What is not derived from the DAG.**

- **The classes are hand-written path expressions.** Thirteen classes and six scope kinds stand for paths such
  as "me ↑ account, designation not removed, ↑ project" (design §3.9 says so). A new kind of grant is a new
  class, a new function and a new projector table.
- **Every table needs a denormalised scope column.** `stop_sequences` had none and needed a projector change and
  a replay (design §2.4). In this design the equivalent rule is checked at `Model.make` (a materialisation's key
  must determine access) instead of discovered table by table.
- **Organisation membership is read from the authentication system's table**, because removals and role changes
  are not events yet (`functions-sql.ts:26-29`; decision D11). It is the one place where policy facts are not
  projected, and the design already plans to fix it.
- **Three mechanisms.** Reads use the classes; commands use a separate check that walks each argument's closure
  to its organisation and a hand-kept map of role-gated commands
  (`RL:packages/commands/src/command-authorization.ts:9-27`, `:115-200`); the sync server has its own gate. Nothing
  makes the three agree: a field researcher's read scope is "own rows and the project's setup", while the command
  check knows only organisation membership.
- **Bounds.** Arrays in policies stop being cheap near a thousand elements (design §8.2).

**How it generalises.**

| RouteLab today | In this design |
|---|---|
| Access class (`PROJECT_DATA`, `PERSONAL`, …) | A permission |
| Principal set function (`access.project_ids('FIELD')`) | A standing of a relation |
| `access.*` fact tables kept by a projector | The relation index, kept by the store |
| Scope column and subject column | The key of an accelerated query, expressed on a relation anchor; `Relation.direct` for "the subject is me" |
| `generateReconcileSql` and the reconciler | One compile target: `Access.postgres(policy)` emits the same policies from permissions, for accelerated tables; the reconciler moves to the Postgres package nearly as it is |
| Join-link setting (`rls.join_token_hash`) | `Access.presents(digest)` on the actor |
| `command-authorization.ts` | The command stage, from the same permissions |
| The sync gatekeeper | `Sync.hub({ admit, receive: Access.receiveGate(policy) })`: admission by authoring class, and the receive gate |
| The harness oracle | The reference evaluator, and laws law:access-1, law:access-2, law:access-6 |

"The policy can change at run time" holds at two levels and both carry over. **Grants are events**, so who has
access changes with every append and no deployment. **The declarations** change with a deployment and a
reconciliation that needs no migration, because policies and index rows are derived and named by hash. A third
level, role definitions as events (an administrator invents a role and ticks what it can do), is a relation
attribute compared against a small query over those events; it needs no new mechanism and is left for later.

**Verdict.** Keep the approach, and treat row-level security as what it is in this design: the enforcement
mechanism for projections that live in Postgres and are read by a general query layer, generated from
permissions. It should not remain the place where the policy is *defined*.

---

## 7. Recommendation and staged path

**Recommendation.** Adopt relations, permissions and a policy as the authorization model; compile relations to
queries; add the relation index to every store; enforce in three places (the command stage, query restriction,
the receive gate) from one policy, with admission by authoring class on synced chains; keep Postgres row-level security as a compile target; verify with the access
laws. Do not build a path language, a graph engine, a tuple store written by the application, reachability
labelling, or group key agreement.

| Stage | What exists at the end | Todos | Needs from the rebuild |
|---|---|---|---|
| 0. Decide | The vocabulary, the separation from requirements, the revocation rule, pin-by-exception | A01 | — |
| 1. The model, in memory | Actor, relations, permissions, the policy and its lint; the reference evaluator over today's filters; the first laws | A02, A03, A04, A11 (law:access-1, law:access-3, law:access-4, law:access-5, law:access-8) | Wave 0; the history generator V01 for the laws. Nothing else: it runs on `LineageEventFilter` as it is |
| 2. Writes | The command stage and the receive gate on the policy; admission by authoring class (SEC02, 0.2) already closes the device's write side. RouteLab can replace its command stopgap and its gatekeeper | A05, A06 | T33 (ambient actor) for the final form; an interim adapter over `withUserData` works today |
| 3. Reads | The relation index on four stores; the "any of" leaf; query restriction; read-your-grants | A07, A08, A09 | T22 (filter combinators), Q02–Q05 and T27 (queries, positions) |
| 4. Postgres target and RouteLab | Row-level security generated from permissions; RouteLab's 13 classes re-expressed and proven equal to its oracle | A10, A12 | Stage 3; RouteLab's decision D11 (membership removals as events) |
| 5. Shape and time | Field visibility on personal fields, aggregates, expiry, "as of", decisions and audit, break-glass | A13, A14, A15 | The surfaces (U01, U02) for `Api.can`; PD02 for personal fields |
| Later, boxed | Nested groups with a flattened closure; capability tokens exported from a standing; keys | A16, A17, A18 | Only when a deployment needs them |

Stages 1 and 2 are worth doing before the query registry exists: they need nothing that is not in the library
today, and they remove RouteLab's largest known gap (three mechanisms that can disagree).

---

## 8. Todos

The bodies below are the detail; ids, milestones, dependencies and sizes are governed by
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which wins where the two differ. Its
"For every todo" block applies. Sizes: S under a day, M one to three days, L three to five days, XL more than a
week. After review round 1: **A01 is folded into the identity-and-access record** (items 5–10 there, the rest in
the decision register); **A02 is merged into I02** ("Actor value"); **A06 is the receive gate**.

### A01. Record the authorization decisions (folded into `2026-12-identity-and-access.md`)

- **Goal:** the owner's answers written down so every later todo can cite them.
- **Files:** new `docs/decisions/2026-12-authorization.md`.
- **In scope:** the vocabulary (actor, relation, grant event, anchor, holder, standing, permission, policy); the
  rule "a revoking act backlinks the act it revokes"; authorization is a stage separate from requirements and
  requirements never see the actor; checks are read at the command's position and pinned only by exception;
  fail-closed; the hub is the authority and devices predict; what is rejected (section 7).
- **Out of scope:** any code.
- **Depends on:** this study.
- **Done when:** the file is merged and the target API sketch names `Access` in place of `Authz.byCone`.
- **Review round 1:** no separate file. Items 5–10 of `../decisions/2026-12-identity-and-access.md` record the
  decided parts (authoring classes, actor shape, three stages, context age, negating events, fail closed); the
  rest are decision register entries DR-45 to DR-47. The target API now names `Access`.
- **Size:** S. **Risk:** low.

### A02. The authorization side of the actor contract (merged into I02)

- **Goal:** the seven things authorization receives (section 5.2) as one typed interface that the actor value
  from the authentication work satisfies.
- **Merged into I02** ("Actor value", authentication study), which owns `src/Actor.ts`; the shape is fixed by
  identity-and-access item 6. What follows is kept as the list of what I02 must also deliver for the policy.
- **Files:** new `src/access/Subject.ts` (the interface the policy is typed by); `src/CommandBuilder.ts:324-327,
  646-664` (an adapter from `withUserData` until T33); `src/SyncServer.ts:82-90` (`SyncGatekeeper.forCaller`
  receives the actor).
- **In scope:** principal ids with tags; presented digests (`Access.Digest`, `Access.presents`); attributes;
  strength; `actingFor`; the position the identity facts were read at; the actor kinds (person, system,
  break-glass, anonymous); identity facts held as events declared as relations; `Access.allowAll` and a test
  actor for fixtures.
- **Out of scope:** the actor model itself, credentials, sign-in flows, the provider port: all of that is the
  authentication study's (`docs/architecture/authentication.md`). No token is parsed here.
- **Depends on:** the authentication study's actor shape (agree the list first); aligns with T33.
- **Done when:** a policy that reads a fact the configured authenticator's actor type lacks fails to type-check;
  the fixture runs a command and a sync call with a test actor.
- **Size:** S. **Risk:** low (the risk is two documents disagreeing; settle the list in A01).

### A03. `Relation`: declarations typed by the registry, and the reference evaluator

- **Goal:** declare a grant tag with two legs and get check, holders and standing with one meaning.
- **Files:** new `src/access/Relation.ts`, `src/access/Reference.ts`; reads `src/GraphNode.ts` (ghost paths) and
  `src/LineageEventFilter.ts`; type tests beside them.
- **In scope:** `Relation.make` (grant, anchor, holder, `revokedBy`, `attributes`, `roles`, `liveWhile`),
  `Relation.direct`, union backlinks in legs, `holdersOf` chains with a declared maximum depth; compile-time
  checks (a leg ends at the right tag; a revoker's backlink points at the grant tag); the lint for unlisted
  events that backlink a grant tag; the three queries evaluated by scan over the memory store, with a witness.
- **Out of scope:** indexes; SQL; permissions.
- **Depends on:** A02. Type cost measured with the T04 harness before the API is fixed.
- **Done when:** the study's relations (sections 2 and 5.2) are fixtures; a leg ending at the wrong tag, and a
  revoker that does not backlink the grant, fail to type-check.
- **Size:** L. **Risk:** medium (type depth of leg paths over a large registry).

### A04. `Permission` and `Access.policy`, with the lint and the lock file

- **Goal:** bind relations to actions on tags, commands, queries and fields, fail-closed.
- **Files:** new `src/access/Permission.ts`, `src/access/Policy.ts`, `src/access/Matrix.ts`; the testing package
  for the lock.
- **In scope:** `Permission.make` (`on`, `allow`, `deny`, `pin`), `any`, `all`, `.at`, `.via`, `.as(role)`,
  `.where`, `.during`, `.asOf`; `Access.public`, `signedIn`, `self`, `fields`, `aggregate`, `custom`;
  `Access.policy(registry).tags().commands().queries().actorBacklinks().system()`; three-valued decisions;
  `Access.matrix` and its lock; lints (uncovered tag, command, exposed query; a payload condition on a `series`
  tag; a terminal grant tag; a relation anchor that is not a horizon); policies and relations
  exported per domain and merged.
- **Out of scope:** enforcement.
- **Depends on:** A03.
- **Done when:** the study's policy compiles; removing a tag's entry fails the lint; widening a permission changes
  the lock file.
- **Size:** L. **Risk:** medium.

### A05. The authorization stage in the command pipeline

- **Goal:** every command is authorized before its requirements, in the same context, with its own error.
- **Files:** `src/CommandBuilder.ts:622-722` (the execute pipeline), `src/DomainPrecondition.ts`; new
  `src/access/Enforcer.ts` (`Access.layer`, `Access.allowAll` for tests).
- **In scope:** stages 3 and 6 of section 5.5; `Forbidden` and masked `NotFound`, with backlink targets
  authorized before their existence is checked (finding B-23); pinned permissions add their sources to
  `captureContext`; `maxContextAge` per permission; requirements evaluated in a context with the `Actor` service
  removed, with a test that `Effect.serviceOption(Actor)` inside a requirement finds nothing and a lint that flags
  it (finding B-18); actor-backlink binding; modes OFF, SHADOW, ON; a decision record per check.
- **Out of scope:** reads; sync.
- **Depends on:** A04; T32 (`emits` enforced) and T33 for the final form.
- **Done when:** the fixture's commands are refused without a grant, allowed with one, refused after a
  revocation; with `pin: true` an interleaved revocation conflicts (law:access-7); a command not in the policy cannot be
  run.
- **Size:** M. **Risk:** medium.

### A06. The receive gate

- **Goal:** what a device may *receive*, implemented from the policy; and the standing that admission (SEC02)
  uses for device acts. Sync never re-authorizes stored events (identity-and-access items 1 and 5).
- **Files:** new `src/access/Gate.ts`; `src/SyncServer.ts:56-90, 649, 789` (call sites, unchanged in shape).
- **In scope:** `canRead` from tag read permissions and the standing; `Selection.standing(policy)` so a device
  holds its own grants and their revokers; `Access.standingOf(actor)` exported for admission's standing check;
  withholding personal-field keys the device may not read (with PD02). A fixture where a device that needs an
  approval offline records a request event (`…Requested`) and a hub command decides it.
- **Out of scope:** device-key authentication (I12); admission itself (SEC02); columnar batches for `series`
  tags (after SC07).
- **Depends on:** A04; A07 for speed on large standings; SEC02 for the shared standing computation.
- **Done when:** in the two-replica fixture a device is never sent another anchor's events; a device's request
  event is accepted at admission and decided by a hub command; law:access-9 (admission is exact) passes with
  A11.
- **Size:** M. **Risk:** medium.

### A07. The relation index in every store

- **Goal:** exact, indexed answers for check, holders and standing on Postgres, SQLite, the key-value store and
  memory.
- **Files:** PG (schema near :579-615, append near :2705), SQ (schema near :348-380, append near :1582-1720), KV
  (read index :364-421), Mem; new `src/access/RelationIndex.ts` (the pure row derivation); the contract tests.
- **In scope:** `relation_edges` and `relation_revocations` as in section 4.4, a revocation row kept as a
  tombstone if its event is deleted (finding B-02); rows derived in the append and in
  `insertReplicatedEvent`; declaration hash and rebuild; positions and `occurred_at` columns; the index plan in
  the evaluator; a capability so a store without it uses the scan plan; backlink paths on SQLite or a by-id leg
  walk there.
- **Out of scope:** a general `(tag, ancestor)` index on SQLite; the child index.
- **Depends on:** A03; T19 or whichever todo unifies the append pipeline (one place to derive rows).
- **Done when:** law:access-1 passes on all four stores with the index on and off; a check on Postgres is one index
  lookup in `EXPLAIN`.
- **Size:** L. **Risk:** medium (four stores in step).

### A08. The "any of" lineage leaf

- **Goal:** one filter leaf for "traces to any of these ids".
- **Files:** `src/LineageEventFilter.ts`; the reference matcher; the four stores' filter compilers.
- **In scope:** `tracesToAny` defined as `Filter.or` over `tracesTo` leaves (so contract rule 3 gives its
  meaning); a bitmap OR on Postgres up to a threshold, then a join against the relation index; conflict keys for
  it (one key per id).
- **Out of scope:** `not`.
- **Depends on:** T22, T23.
- **Done when:** the differential filter test covers it on every store.
- **Size:** M. **Risk:** low.

### A09. Query restriction

- **Goal:** `Queries.run` and `Queries.watch` return only what the actor may read.
- **Files:** the query module (Q02); `src/access/Restrict.ts`.
- **In scope:** the four cases of section 5.6; leaf splitting by tag permission; restriction of live queries when
  the standing changes (re-evaluate on a grant or revoker touching the actor); the build-time check that a
  materialisation's key determines access; read-your-grants through commit tokens.
- **Out of scope:** fields (A13); Postgres row-level security (A10).
- **Depends on:** A04, A07, A08; Q03, T27.
- **Done when:** laws law:access-2 and law:access-6 pass for the fixture's queries on every store; a materialised query keyed by
  something that does not determine access is refused at `Model.make`.
- **Size:** L. **Risk:** high (non-interference is the law most likely to find real leaks).

### A10. Postgres row-level security as a compile target

- **Goal:** policies for accelerated tables generated from permissions, reconciled as RouteLab does today.
- **Files:** the Postgres package: new `access/PolicySql.ts`, `access/Reconcile.ts`, ported from RouteLab's
  `packages/projections/src/access/{policy-sql,reconcile,catalog}.ts`.
- **In scope:** standing functions over the relation index (one `InitPlan` per statement); hash-named policies;
  fail-closed for undeclared relations; `security_invoker` checks for views; service-role policies; PLAN, APPLY,
  DISABLE; OFF, SHADOW, ON.
- **Out of scope:** GraphQL specifics; RouteLab's classes (A12).
- **Depends on:** A07, A09, T36 to T40 (accelerated queries).
- **Done when:** law:access-1 includes the generated SQL as a fourth plan and passes; an unchanged policy plans no
  statement.
- **Size:** L. **Risk:** medium.

### A11. The access laws in `Verify`

- **Goal:** laws law:access-1 to law:access-9 as library tests any model gets.
- **Files:** the testing package: new `Verify/access.ts`; generators for actors, grants and revocations on top
  of V01.
- **In scope:** `Verify.access(policy, { registry, stores })`; the adversarial generator of law:access-3; canaries for law:access-6;
  counterexamples that print the history, the actor and the witness.
- **Out of scope:** user-written access rules.
- **Depends on:** V01; A03 for law:access-1, law:access-3, law:access-4, law:access-5, law:access-8; A05 for law:access-7; A06 for law:access-9; A09 for law:access-2, law:access-6.
- **Done when:** each law fails on a seeded defect (a holder leg pointed at `addedBy`; a revocation table hidden
  from the check; an unkeyed materialisation) and passes on the fixture.
- **Size:** L, delivered in three parts as its dependencies land. **Risk:** medium.

### A12. Spike: RouteLab's classes as permissions

- **Goal:** evidence that the model covers a real policy, before stage 4 is committed.
- **Files:** in RouteLab, a scratch module beside `packages/projections/src/access/`; nothing shipped.
- **In scope:** the relations (designation, organisation membership, join link, invitation by email, share link)
  and the 13 classes as permissions; run RouteLab's harness oracle against the reference evaluator on its
  fixture; measure grant-tag row counts and standing sizes on the Cairo-sized copy; list what does not fit.
- **Out of scope:** replacing anything in production.
- **Depends on:** A04. Membership removals as events (RouteLab D11) or a stand-in relation read from its table.
- **Done when:** a table of the 13 classes with "expressed", "expressed with `custom`", or "not expressible", and
  the numbers.
- **Size:** M. **Risk:** low. This is the experiment most likely to change the API.

### A13. Field visibility and aggregates

- **Goal:** a field the actor may not read is absent, and aggregate access is explicit.
- **Files:** `src/access/Fields.ts`; the payload decode path of each store (one place after T24); the query
  module.
- **In scope:** `Access.fields` per tag, allowed only on personal fields (the lint refuses a plain field,
  finding B-04); masked decoding as `Personal.Redacted`; `personal` outputs on accelerated queries;
  `Access.aggregate` with an optional minimum group size; law:access-2 extended to fields.
- **Out of scope:** the commitment encoding and key store themselves (PD02).
- **Depends on:** A09, T24, PD02.
- **Done when:** a fold that reads a masked field fails to type-check or receives `Option.none`, by decision in
  the todo; the non-interference law covers a personal field.
- **Size:** M. **Risk:** medium.

### A14. Time: expiry, "as of", windows

- **Goal:** the time checks (AC18, AC19, AC24, AC32; AC33 is now admission's) have one implementation.
- **Files:** `src/access/Time.ts`; the relation index's `occurred_at` columns (A07).
- **In scope:** `liveWhile` with a supplied clock; `.asOf` for reads and hub commands; `.during(anchor,
  window)`; tests with skewed device clocks showing a backdated `occurredAt` never extends a grant (finding B-11).
  Offline acceptance by "as of" is gone (identity-and-access item 1).
- **Out of scope:** a trusted time source for devices.
- **Depends on:** A04, A07.
- **Done when:** a grant that expires between check and append is handled by the declared rule on both paths.
- **Size:** M. **Risk:** medium.

### A15. Decisions, explain, audit, break-glass

- **Goal:** every decision can be explained and recorded.
- **Files:** `src/access/Decision.ts`; the surfaces (`Api.can`, the command-line `access explain`).
- **In scope:** the decision stream; `recordAllowed` per permission; `Access.breakGlass(reason)`; spans and
  counters on each enforcement point; shadow-mode difference reports.
- **Out of scope:** where an application stores the audit.
- **Depends on:** A05; the surfaces wave for `Api.can`.
- **Done when:** a refused and an allowed decision print their witness or first failing alternative; a
  break-glass read appears in the stream.
- **Size:** M. **Risk:** low.

### A16. Design note: nested groups and a flattened closure (boxed)

- **Goal:** know when a bounded chain stops being enough, and what replaces it.
- **Files:** a note under `docs/architecture/`.
- **In scope:** measurements of chain depth against check cost on generated group hierarchies; an incremental
  flattened closure as a derived table; its maintenance cost on removal.
- **Out of scope:** building it.
- **Depends on:** A07.
- **Done when:** the note states a depth and a size at which to build it.
- **Size:** S. **Risk:** low.

### A17. Design note: a standing as a capability token (boxed)

- **Goal:** a device or a peer can prove a grant without the hub.
- **Files:** a note; relates to `docs/history/2026-08-06-identity-authz-pii-seams.md` §9 and §10.
- **In scope:** signed grant events as a chain; exporting a standing with conditions and an expiry; what
  revocation means offline; which of UCAN's or Biscuit's formats fits.
- **Out of scope:** keys for payloads.
- **Depends on:** A06.
- **Done when:** a recommendation the owner can accept or reject.
- **Size:** S. **Risk:** low.

### A18. Role definitions as events (boxed)

- **Goal:** administrators define roles at run time without a deployment.
- **Files:** a note, then `src/access/Permission.ts`.
- **In scope:** a role-definition query; `.as(role)` resolved against it; the lock file's treatment of
  data-defined roles; law:access-2 with changing definitions.
- **Out of scope:** user-defined relations.
- **Depends on:** A04, A09.
- **Done when:** decided, with one example.
- **Size:** M. **Risk:** medium.

---

## 9. Open questions

1. **Names.** `Access` or `Authz`; "standing" for the actor's end. The owner rejected "grant set" as a name for a
   stored thing; "standing" is offered as a name for a computed one.
2. **Is the relation index a store feature or a materialised query?** Section 4.4 argues for the store (written
   in the append, no lag). If the query registry gets an in-transaction materialisation policy, it can be that.
3. **Masking a refused target as not found** hides existence but makes support harder. The default proposed here:
   `NotFound` when the actor has no read permission on the target, `Forbidden` when they can read it but not act.
4. **Decided (identity-and-access item 7).** **Does a requirement ever legitimately need the actor?** "The reviewer cannot be the author" compares two
   people named in the data, and the acting person happens to be one. Proposed: it is a requirement over the
   input, with the actor's id passed into the input by the handler's caller, so the rule stays "whoever acts".
5. **Pinned authorization and free appends** (section 5.5): confirm that unpinned is the default.
6. **Decided (identity-and-access items 1, 5 and 11; round-2 decision 4).** **Offline acceptance by occurrence
   time** trusts the device's clock. Answer: neither occurrence nor receipt; standing is judged as of the hub
   position the device last acknowledged, which is "what was recorded before the device could learn of the
   revocation", and what falls outside is quarantined.
7. **Organisation membership in RouteLab** must become events (its D11) before stage 4 means anything there.
8. **Decided (identity-and-access item 6).** **The list of section 5.2** (what authorization receives) has to be
   agreed with the authentication study, which was written in parallel and not read here. The likely points of friction: whether identity facts not
   held as events carry their own "as of" time, and who owns the digest function for presented credentials.

## 10. Sources

Library (commit `042faca` unless a branch is named): `src/GraphEventStoreClientPostgres.ts` :131, :331-336, :358-383,
:579-615, :812-863; `src/GraphEventStoreClientSqlite.ts` :79, :348-380, :481-485; `src/GraphEventStoreClientKV.ts`
:120-125, :364-421; `src/GraphEventStoreClientMemory.ts` :90; `src/SyncServer.ts` :41-90, :596, :649, :789;
`src/CommandBuilder.ts` :324-327, :622-722; `src/Commutativity.ts` :1-11; `docs/decisions/2026-12-contract-rules.md`;
`packages/graph-eventstore/docs/concepts/02-authorization.md`;
`packages/graph-eventstore/docs/history/2026-08-06-identity-authz-pii-seams.md` §0, §3, §4;
`packages/graph-eventstore/docs/history/2026-10-28-authorization-as-path-queries.md`; `target-api.md`; `dynamic-placement.md` §2, §6,
§7; `storage-classes.md` §4, §5; and
`../plans/2026-12-10-rebuild-todos.md`. Line references into `src/GraphNode.ts` and the append path at PG:2705
are quoted from the dynamic placement study and were not re-read.

RouteLab (`origin/staging`, read on 2026-12-11): `packages/projections/src/access/policy-sql.ts`, `reconcile.ts`,
`classes.ts`, `functions-sql.ts`, `harness/oracle.ts`; `apps/gql-api/src/auth/access.generated.ts`;
`packages/commands/src/command-authorization.ts`; `packages/events/src/events.ts`;
`docs/architecture/authorization.md`; `docs/plans/2026-11-25-read-authorization-design.md`;
`docs/plans/2026-10-11-write-authorization-gap.md`; `docs/plans/2026-11-01-yielded-auth-evaluation.md` (§0 only).
Not read in full: `docs/plans/2026-11-29-read-authorization-plan.md`,
`apps/gql-api/src/write/schematic/access.generated.ts`, the reconciler beyond its first 110 lines, the access
tests and snapshot.

External pages are cited inline in section 3 with **(checked)** or **(memory)**.
