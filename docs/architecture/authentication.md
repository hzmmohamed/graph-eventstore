# Authentication: who is acting, in a store where identity is events

**Status:** design study, 2026-12-11, revised after review rounds 1 and 2 (round 2: R2A-03, R2A-16, R2A-18,
R2A-19, R2A-28). Nothing here is built. It defines the `Actor`
service of the target API ([`target-api.md`](target-api.md) §4), which the authorization study consumes
([`authorization.md`](authorization.md) §5.2); its §2.2 is the canonical actor shape
(`../decisions/2026-12-identity-and-access.md` item 6). It answers whether the library should ship an
authentication framework and ends with todos (milestones 0.2 and 0.4 of
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which governs ids, order and
dependencies).

**Read with:** the target API sketch; the contract rules (`../decisions/2026-12-contract-rules.md`); domains and
vocabulary (`../decisions/2026-12-domains-and-vocabulary.md`); dynamic placement ([`dynamic-placement.md`](dynamic-placement.md),
§6 closure horizons); the authorization study; the threat model ([`threat-model.md`](threat-model.md)); personal
data ([`personal-data.md`](personal-data.md)). The library's own history of the subject:
`packages/graph-eventstore/docs/history/2026-08-06-identity-authz-pii-seams.md` (called "the seams note" below) and
`history/2026-08-06-ditto-comparison-and-hardening-roadmap.md` §4 ("the Ditto note").

**Evidence.** RouteLab (private; references are to its `origin/staging` branch, written `RL:<path>:<lines>`).
Yielded Auth, vendored at commit `f492c78` of 2026-10-10 (`YA:<path>:<lines>`) and its current `main` and npm
release, read on 2026-12-11. Library line references are to `packages/graph-eventstore/src/` at `main` (`042faca`).
External facts carry a URL and **(checked)**: read on 2026-12-11, or **(memory)**: not verified today.
API names (`Authentication`, `Principals`, `CredentialStore`, `Identity`) are placeholders, like the target API's.

---

## 1. Summary

1. **Authentication answers one question and hands over one value.** The question: which principal is behind this
   request, device or process, and how was that proved. The value: an `Actor`. Authorization (may this actor do
   or see this) starts where that value ends and never looks at credentials. The line between them is drawn in
   types: the authenticator cannot read grants, the policy cannot read tokens.
2. **The actor is one event id plus what was proved at the door; everything else is a query.** A principal is the
   id of a root event (an account, a device key, a service). The `Actor` carries that id, the **authentication
   context** (method, strength, when, which session, which device key) and the digests of anything the caller
   presented (a link token). **Identity facts** (an address was verified, a device was paired, onboarding was
   completed) are events that trace to the principal; they are folded by a query at the position of the check,
   never copied into a token. So "is the actor one event or a set" has a precise answer: one event names it, a set
   of events describes it, and the set is read fresh each time.
3. **"Unverified accounts may do X but not Y" is an authorization rule over an identity fact.** Authentication
   has no "half signed in" state. An account whose address is not verified is fully authenticated; the permission
   on Y has a condition, `actor.identity.verified`, evaluated like any other condition.
4. **Facts are events; secrets never are.** Account opened, identifier claimed or verified, credential added or
   removed, device paired, session started or ended, link token issued, redeemed or revoked: events. Password
   hashes, one-time codes, raw tokens, token digests that can be brute-forced, attempt counters, signing keys,
   addresses in plain text: never. Content addressing, sync to phones and immutability make a secret in a payload
   permanent and widely copied. They live behind one small port, the **credential store**, which commits in the
   same transaction as the append where the two share a database.
5. **Double bookkeeping disappears with one trick the library already has.** RouteLab mirrors better-auth's rows
   into events with after-hooks, an auto-provisioner and a five-minute sweep. A root event whose payload is
   `{ issuer, subject }`, with no backlinks and a pinned time, has an id that is a pure function of the
   provider's user id. The hub computes it; nobody looks it up; appending it twice is a no-op. Organisations,
   memberships and invitations stop being the provider's rows at all: they are commands and events of the domain.
6. **Two different things were both called "the actor", and they need different carriers.** *Who performed this
   act* is part of the fact and belongs in the content address: a backlink, declared per tag where authorship
   matters, not a blanket convention. *Which device recorded these bytes* is custody: a detached signature over
   the event id, outside the hash, added later without changing a single id.
7. **Recommendation: a port in the core, a facts package beside it, ceremonies from someone else.** The core gets
   `Actor`, the `Authentication` port and deterministic principal roots. A package, `graph-eventstore-identity`,
   ships identity facts as a domain module with commands (accounts, identifiers, link tokens and invitations,
   devices, sessions) and the credential-store port: this is where the owner's complaints about better-auth
   live, and it carries little cryptographic risk. The ceremonies that are easy to get wrong (passwords, passkeys,
   TOTP, OAuth) come from a provider behind the port: Yielded Auth as the Effect-native first choice once its
   compatibility promise exists, better-auth or any OIDC issuer otherwise. The library writes only the two
   ceremonies no provider has and the event store needs: device-key pairing and link tokens. Seventeen todos,
   I01 to I17, in section 9.

---

## 2. The actor model

### 2.1 The pipeline

```
 transport credential            Authenticated                     Actor                       decision
 (cookie, bearer token,   ──▶    { subject, method,        ──▶     { principal ids,     ──▶    authorization
  device signature,              strength, session,                authentication,             (policy over the DAG)
  service key, link token)       claims, presented }               presented, identity }
        │                              │                                 │
   Authentication port           Principals.resolve                 ambient service
   (a provider: the library's    (pure id computation, then         read by handlers, queries,
    own, Yielded, better-auth,    queries over identity events      the sync hub and every
    an OIDC issuer)               at the request's position)        generated surface
```

Three stages, three owners. The provider knows credentials and nothing about the DAG. `Principals` knows the
identity events and nothing about credentials. Authorization knows the `Actor` and the policy.

### 2.2 The value

```ts
import { Actor, Id } from "graph-eventstore"

export class CompanyActor extends Actor.Class<CompanyActor>()("CompanyActor", {
  // Principals: ids of root events. All optional; none present is the anonymous actor.
  account: S.optional(Id("AccountOpened")),
  person:  S.optional(Id("PersonHired")),       // resolved from the account by a declared relation (section 8)
  device:  S.optional(Id("DevicePaired")),      // the pairing the session's device key proved
  service: S.optional(Id("ServiceRegistered")),

  // Attributes the provider vouches for and the store does not hold.
  emails:  S.Array(Access.Digest),              // verified addresses, as keyed digests (section 3.3)
  regions: S.Array(S.String),
}) {}
```

`Actor.Class` adds four fields to every actor, and these are the interface to authorization:

| Field | Meaning | Set by | Used by authorization for |
|---|---|---|---|
| principal ids (declared above) | *Who*: ids the holder legs of relations end at | `Principals.resolve` | every relation check and the standing (authorization §5.3, §5.4) |
| `authentication` | *How it was proved*: `{ method, strength, at, session?, key? }` | the provider | step-up conditions ("a passkey within five minutes") |
| `presented` | Digests of bearer tokens sent with this request | the transport | link shares and invitations (its AC07) |
| `identity` | Identity facts about the principal, as a lazily evaluated query result | `Principals`, at the check's position | conditions such as `actor.identity.verified` |
| `actingFor` | A second set of principal ids, when one principal acts as another | `Principals`, from a session that says so | impersonation (its AC24) |

This is the one actor shape: the authorization study's sketch follows it (identity-and-access item 6), and todo
A02 is merged into I02. One difference is proposed: `emails` stays on the actor only for providers that keep
addresses outside the store. With the library's own identity facts, "verified address" is an event and is read
through `identity`.

### 2.3 Authentication strength is not an identity fact

Two axes that are easy to blur and must not be.

| | Authentication context | Identity facts |
|---|---|---|
| Is about | this session, this request | the principal, across sessions |
| Examples | password, one-time code, magic link, passkey, device key, service key, link-token bearer, none | address verified, phone verified, onboarding completed, device paired, account suspended |
| Lives in | the session record and the `Actor` value | events tracing to the principal |
| Changes when | the person signs in again or steps up | a command appends an event |
| Proved by | the provider, now | the store, as of a position |
| Offline | the device proves possession of its key; nothing else | folded from the device's copy of its own identity cone |

Strength is an ordered enum, not a list of methods, so policies do not name mechanisms:

```ts
Actor.Strength = "NONE" | "BEARER" | "SINGLE" | "MULTI" | "HARDWARE"
//  NONE      anonymous
//  BEARER    whoever holds a link token: no account was proved
//  SINGLE    one factor: password, emailed code or link, device key unlocked without a local check
//  MULTI     two factors, or a device key unlocked by PIN or biometrics
//  HARDWARE  a passkey or key held in secure hardware with user verification
```

This is the shape of NIST's authenticator assurance levels (<https://pages.nist.gov/800-63-4/sp800-63b.html>,
memory) without the compliance claim. Yielded Auth has the same notion as session assurance and step-up
(`YA:packages/auth/src/sessions/assurance.ts`, `SessionStepUpPersistence.ts`).

A step-up rule is then a condition on the actor, with no new mechanism:

```ts
Permission.of(depotLead).where((_, actor) =>
  Actor.atLeast(actor, "MULTI") && Actor.within(actor, "5 minutes"))
```

### 2.4 How the actor is provided

| Surface | Credential | Who builds the actor |
|---|---|---|
| `Api.http`, `Api.client` over HTTP | session cookie or bearer token | middleware generated from `Api.make(..., { authenticate, actor })` |
| `Api.mcp` | an OAuth access token or a service key | the same middleware |
| `Sync.hub` | a signed challenge from the device key (stage 3); a bearer token until then | `Sync.hub({ authenticate, actor, admit, receive })` |
| `Api.cli` | a stored session or a service key | the same middleware as HTTP |
| A phone running a command offline | the unlocked device key | `Actor.local`: resolved from the local store's own identity cone |
| A job, a projector, a migration | none | `Actor.system("name")`, provided in process |
| A test | none | `Actor.provide(actor)` |

```ts
export const CompanyApi = Api.make(Company, {
  expose: { commands: [ScanPackage, OpenCase], queries: [PackageTimeline] },
  authenticate: Authentication.oneOf(          // first one that recognises the credential
    Session.cookie(), Session.bearer(), DeviceKey.signedRequest(), ServiceKey.header("x-service-key"),
  ),
  presented: LinkToken.fromQuery("t"),         // digests only; a link token alone is strength BEARER
  actor: CompanyActor.resolve,                 // section 2.5
  access: policy,                              // authorization: its own stage, at command time
})

const hub = Sync.hub({
  authenticate: DeviceKey.challenge(),
  actor: CompanyActor.resolve,
  admit: Admission.byAuthoringClass(registry),   // class, author, standing, budgets (threat-model.md §3)
  receive: Access.receiveGate(policy),           // what this device may hold
})

// In process:
yield* Commands.run(OpenCase, input).pipe(Actor.provide(actor))
yield* nightlyArchive.pipe(Actor.asSystem("archive-job"))
```

Rules that keep the two concerns apart:

- **`Actor.system` cannot be built from a transport.** It is a constructor only in-process code can call; the
  generated middleware has no path to it. The authorization study's "declared system actor" (its §5.5) names the
  ones a policy accepts.
- **A missing actor is a compile error, not a default.** `Commands.run` requires the `Actor` service (todo T33
  already says so: "fails to compile when it is not provided"). There is no implicit anonymous.
- **Requirements never see the actor** (authorization §5.5). Authentication therefore never appears in domain
  rules: "the reviewer is not the author" compares two ids in the input.
- **The provider never sees the policy.** RouteLab's 15-day token froze a role inside it, and the role went stale
  (the seams note, lines 751-760). Nothing that authorization decides is ever put in a credential.

Today's code has the seam in two places with RouteLab's shape in it: the sync middleware provides a
`CurrentUser { sub, email }` (`SyncRpcMiddleware.ts:7-14`, `:33-39`), the gatekeeper takes `{ sub, email }`
(`SyncServer.ts:82-90`), and commands take a positional `userData` (`CommandBuilder.ts:324`, `CmdRegistry.ts:70-123`).
All three become "an `Actor`".

### 2.5 Resolving principals

```ts
export const resolve = Principals.make(CompanyActor, {
  // 1. The provider's subject to a root event id: a computation, not a lookup (section 4.2).
  account: (authenticated) => Principals.accountOf(authenticated.subject),
  // 2. Other principals by declared relations, read at the request's position.
  person:  (ids) => Access.holderAnchor(accountOfPerson, ids.account),
  device:  (ids, authenticated) => Principals.pairingOf(authenticated.key, ids.account),
  // 3. Provider claims, mapped and digested.
  emails:  (_, authenticated) => authenticated.claims.verifiedEmails.map(Access.digest),
  // 4. Identity facts: a query, run only if a permission reads it.
  identity: (ids) => Queries.run(IdentityFacts, { account: ids.account }),
})
```

Resolution runs at one position, the same one the authorization stage uses (its §5.5, "one context"), so "the
address was verified" and "the grant exists" are true of the same snapshot. For "as of an occurrence time" (an
event recorded offline and synced later), `IdentityFacts` takes the time as a parameter, exactly as the
authorization study's RQ11 does for grants.

### 2.6 Offline devices

The seams note and the Ditto note worked this out in August; this section restates their result in the target
API's terms and marks what is new.

- **A device is a key pair, made on the device at install, never exported.** Its public key is announced as a
  timeless root event (`DeviceKeyAnnounced { publicKey }`, the note's `$StoreAnnounced`, Ditto note lines 396-433):
  no backlinks, pinned time, so the id is a function of the key and the phone and the hub each append the same
  event without a handshake.
- **Pairing is the witness moment.** At an authenticated moment (sign-in, or redeeming an invitation) the hub
  appends `DevicePaired { key, account }` in the same chain (the seams note §10, lines 713-727). The hub writes
  it, so the hub's clock stamps it and the binding exists only for a credential that was checked.
- **Sync authenticates by possession.** The device signs a nonce with its key; the hub finds the pairing by
  computing the announcement's id and following one lineage hop; no bearer token is stored on the phone (the
  seams note §10.1). The authentication context is `{ method: "DEVICE_KEY", key, strength: SINGLE or MULTI }`.
- **Signing in offline is a local unlock, not a credential check.** A DAG cannot check a password, and the phone
  must never hold a password hash. Offline, the app unlocks the device key with a PIN or biometrics set while
  online; a session started that way is recorded by the device and is self-asserted (the seams note, lines
  847-855). What a self-asserted session may do is a policy condition on `authentication`, not a special state.
- **Who recorded these events.** Content addressing gives integrity, not authenticity (the seams note, lines
  226-230). The id proves the bytes; it does not prove who wrote them. Three stages, each additive:
  1. *Binding by the hub (works today).* The session's actor must equal each submitted act's actor backlink.
     RouteLab's sync server added this by hand after its write-authorization gap; **admission** generalises it
     (`threat-model.md` §3), together with the tag's authoring class and the author's standing.
  2. *Attestation.* The device signs a **digest over every event id in the submission** (not the chain head: a
     head's id commits only to its ancestors, so siblings such as a run of pings would be unsigned; finding
     B-12). The signature is detached: stored beside each event (several attestations per event are allowed, since
     two devices can record the same content), sent on the wire, **not** in the hash preimage. The hub verifies it
     against the pairing as the hub knows it **at receipt**, never at the claimed `occurredAt`, which the device
     chooses (finding B-11). After an unpairing, the hub accepts from that key only events at or below the last
     head it acknowledged from the device before the unpairing. Now a stolen session cannot submit events as
     another device, and an auditor can check who recorded what without trusting the relay.
  3. *Witness.* The hub signs the ids of pairings and grants it authored. A laptop in the field can then verify a
     phone's pairing offline against the hub's public key (the seams note §10.3). Deferred until a verifier
     exists that is not the hub.
- **Staleness is a policy of the verifier.** A verifier that has not synced the identity events recently refuses
  to judge, or accepts uploads and defers serving (`T_identity`, the seams note lines 807-812 and 868-874). The
  identity events are few and are the one part worth replicating everywhere.

New here: the attestation is specified as **not part of the content address** and as the carrier of "who
recorded", distinct from the actor backlink (section 3.4). Effect 4 ships Ed25519 signatures in `effect/crypto`
(memory; verify the module's API before I11).

### 2.7 Services, impersonation, delegation

- **A service is a principal with its own root event**, `ServiceRegistered { name }`, and credentials of its own
  (`ServiceKeyIssued`, a public key or a keyed digest in the credential store). It authenticates with strength
  `SINGLE` and method `SERVICE_KEY`. It gets access the same way a person does: grant events whose holder leg
  ends at the service. It is not `Actor.system`, which is in-process and has no credential at all.
- **Impersonation is identity; whether it is allowed is permission.** A support agent signs in as themselves,
  then starts a session *as* another account: `SessionStarted { method: "IMPERSONATION" }` with backlinks
  `account` (the agent) and `as` (the target). The actor carries both (`account`, `actingFor`), every appended
  actor backlink names the agent, and the events record the pair. Whether the agent may do so is the
  authorization study's support relation (its AC24 and §5.8). Authentication's only job is to never let the two
  identities collapse into one.
- **Delegation to a machine** (an MCP client acting for a user) is the same shape: the OAuth token names the
  client and the user; the actor is the client's service principal `actingFor` the user's account.
- **Anonymous and link-token bearers** are actors with no principal. A link token gives `presented: [digest]` and
  strength `BEARER`; a relation whose holder is a digest does the rest (authorization §4.4, "holders that are
  not ids").

---

## 3. Identity as events

### 3.1 What is an event

| Fact | Event (illustrative tag) | Backlinks | Notes |
|---|---|---|---|
| A principal exists | `AccountOpened { issuer, subject }` | none | Timeless root; exclusive horizon (dynamic placement §6.3 names `UserAccountCreated` as the case for one) |
| An address or phone number was claimed | `IdentifierClaimed { kind, handle }` | `account` | `handle` is random, from the credential store; the address is not in the payload |
| It was verified | `IdentifierVerified { method }` | `claim` | The fact "unverified accounts" rules read |
| It was given up | `IdentifierReleased {}` | `claim` | A revoking act backlinks the act it revokes (authorization §2) |
| A way to sign in was added | `CredentialAdded { kind, handle, publicKey? }` | `account` | Passkey and device public keys may be in the payload; nothing secret |
| It was removed or replaced | `CredentialRemoved { reason }` | `credential` | Rotation is remove plus add in one chain |
| A device key exists | `DeviceKeyAnnounced { publicKey }` | none | Timeless root |
| A device was paired | `DevicePaired {}` | `key`, `account` | Written by the hub at an authenticated moment |
| It was unpaired | `DeviceUnpaired { reason }` | `pairing` | |
| A session started | `SessionStarted { method, strength }` | `account`, `pairing?`, `as?` | Optional per deployment (section 3.5) |
| A session ended | `SessionEnded { reason }` | `session` | `SIGNED_OUT`, `REVOKED`, `EXPIRED_BY_POLICY` |
| A link token was issued | `LinkTokenIssued { digest, purpose, expiresAt? }` | the issuing actor | The digest of a 256-bit random secret is safe to publish (section 3.2) |
| It was redeemed | `LinkTokenRedeemed {}` | `token`, `account` | |
| It was revoked | `LinkTokenRevoked {}` | `token` | |
| Two accounts are one person | `AccountsLinked {}` | `primary`, `alias` | Resolution follows alias to primary |
| A service exists | `ServiceRegistered { name }` | the registering actor | |

**Invitations are not in this table on purpose.** An invitation is a domain act ("HR invited this person to be a
courier") that *uses* a link token. The application owns the tag and its backlinks; the library supplies the
token and, as a convenience, a factory that generates the usual tags and commands (section 4.6). The same holds
for organisations, memberships and roles: they are grant events of the domain (authorization §2), never the
identity package's.

### 3.2 What must never be an event

An event is content-addressed (its id is a hash of its payload, `EventHash.ts:143-168`), append-only, copied to
every replica and phone whose selection covers it, and kept. Anything in a payload should be assumed public
within its cone and permanent.

| Never in a payload | Why | Where instead |
|---|---|---|
| Password hashes | Offline cracking by anyone who syncs the event; no rotation possible | credential store |
| One-time codes, magic-link secrets, reset tokens, raw session tokens | Live credentials; a replica could redeem them | not stored at all; only a digest, in the credential store |
| **Digests of low-entropy secrets** (a 6-digit code, an address) | A plain hash of a guessable value is the value | credential store; if a digest must be in an event, it is keyed with a secret the server holds (`Access.digest`) |
| Attempt counters, lockouts, rate-limit buckets | Mutable, high churn, and useful to an attacker | credential store or a key-value store |
| TOTP seeds, OAuth refresh tokens | Long-lived secrets | credential store, encrypted |
| Signing keys | — | a key service; not a database row |
| Addresses, phone numbers, names in plain text | Personal data that cannot be erased from an immutable log | credential store, keyed by handle; later, shreddable fields (the seams note §2) |
| IP addresses and user agents of sessions | Personal data with no domain meaning | the provider's own audit log |
| The id of an event used as a capability | Ids are known to everyone in the cone | a separate random secret; the event holds its digest |

RouteLab met each of these. `UserAccountCreated` still carries `email` and `name`
(`RL:packages/events/src/events.ts:920-956`), against the August decision to shed them (the seams note §0.1).
`ProjectJoinLinkCreated` stored its token in plain text until a revision replaced it with a digest, and the old
events still hold the token because events are immutable (`RL:events.ts:3586-3612`). better-auth's invitation
link is `?token=<invitation row id>` (`RL:packages/auth/src/server.ts:572`): the row id is the capability, which
better-auth's own documentation now warns about ("Treat those IDs as action-capable invitation links",
<https://github.com/better-auth/better-auth/blob/main/docs/content/docs/plugins/organization.mdx>, line 1047,
checked).

**A guard in the registry.** A schema brand, `Secret`, that the registry refuses in any payload at `Domain.add`,
and a lint that flags payload fields named `token`, `password`, `secret`, `code` or `otp` without a
`Digest` type. Cheap, and it would have caught the join-link token.

### 3.3 The credential store

One port, small on purpose. It is the only mutable thing in the design.

```ts
export class CredentialStore extends Context.Service<CredentialStore, {
  // Identifiers: unique claims on an address, behind an opaque handle.
  readonly claimIdentifier:   (input: { kind: IdentifierKind; value: Redacted<string>; account: Id<"AccountOpened"> })
                                => Effect<{ handle: Handle }, IdentifierTaken>
  readonly findByIdentifier:  (kind: IdentifierKind, value: Redacted<string>) => Effect<Option<{ handle: Handle; account: Id<"AccountOpened"> }>>
  readonly releaseIdentifier: (handle: Handle) => Effect<void>

  // Proofs: one-time, expiring, attempt-limited. Consuming is a compare-and-set.
  readonly issueProof:   (input: { purpose: string; subject: string; ttl: Duration; entropy: "CODE" | "LINK" })
                           => Effect<{ secret: Redacted<string>; digest: Access.Digest }, RateLimited>
  readonly consumeProof: (input: { purpose: string; subject: string; secret: Redacted<string> })
                           => Effect<void, ProofInvalid | ProofExpired | TooManyAttempts>

  // Secrets a provider needs to keep: password verifiers, TOTP seeds, session token digests.
  readonly put:    (handle: Handle, material: Redacted<Uint8Array>) => Effect<void>
  readonly verify: (handle: Handle, candidate: Redacted<Uint8Array>) => Effect<boolean>
  readonly remove: (handle: Handle) => Effect<void>

  // Erasure: everything held for one account.
  readonly eraseAccount: (account: Id<"AccountOpened">) => Effect<void>
}>()("graph-eventstore-identity/CredentialStore") {}
```

- **Atomic with the append where it can be.** On Postgres and SQLite the store's tables sit in the same database
  as the events, and a command that touches both runs in one transaction (the Postgres store already appends
  inside `sql.withTransaction`; RouteLab's evaluation flags the shared-transaction path as unverified end to end,
  `RL:docs/plans/2026-11-01-yielded-auth-evaluation.md` §5.3). Where they cannot share a transaction (a provider
  with its own database), the order is fixed: **consume the secret first, append second, and make the append
  idempotent**. A consumed proof with no event is repaired by replaying the command with the same request id; an
  event with no consumed proof cannot happen. This is Yielded Auth's rule stated for its persistence owners:
  "Storage services describe workflow commits, not just CRUD ... An uncertain commit requires reconciliation, not
  another credential issuance" (its `docs/src/content/docs/guide/storage.mdx`, lines 126-133 on `main`, checked).
- **Drivers:** memory (tests), SQL (Postgres, SQLite), Durable Object storage. A phone has no credential store:
  it holds one device key in the platform's secure storage and nothing else.
- **It never replicates.** It is per deployment, held by the unit that runs the identity commands.
- **Erasure.** `eraseAccount` deletes addresses, verifiers and sessions. What remains in the log is an
  `AccountOpened` with a provider id, and handles that now point at nothing. That is pseudonymous, not
  anonymous: the application's own events may still describe the person. Full erasure of payload fields is the
  shredding design of the seams note §2 (commitments in the hash, keys destroyed), which stays a separate,
  later feature.

`Access.digest` is HMAC-SHA-256 with a key the deployment holds, so a digest in an event cannot be brute-forced
by someone who holds a copy of the event. A link token's secret is 256 random bits, so its plain SHA-256 is safe
and lets a phone check a token it was handed without the key.

### 3.4 How identity events relate to the rest of the DAG: backlink or metadata?

RouteLab's convention is a backlink named `actorAccountCreation` on nearly every tag: the string appears 273
times in a registry of 330 tags (`RL:packages/events/src/events.ts`, counted on `origin/staging`). The question
is whether the library should make that the design, or carry the actor as metadata outside the content address.

| | Actor as a backlink (in the hash) | Actor as envelope metadata (outside the hash) |
|---|---|---|
| The id | Different people recording the same fact get different ids | The same fact converges to one id whoever records it |
| Integrity | Authorship cannot be altered without changing the id | Any relay can rewrite it, unless it is signed |
| Lineage | `tracesTo(account)` finds everything a person did; the DAG enforces that the account exists | No lineage; a separate index |
| Ancestor closure | The account is in the closure of everything it touched. Authorization's probe over-approximates because of it: "an administrator who added a thousand members is in a thousand closures as `addedBy`" (authorization §4.2) | Closures hold only domain ancestry |
| Placement | "Every event touches `(T, actor's user)`" (dynamic placement, line 495) | No effect |
| Personal data | Every event is tied to a person for good; the account root must be an exclusive horizon stub | The tie can be dropped |
| Offline | Works with no extra machinery | Needs signatures to mean anything |

Neither column is right for everything, because the word "actor" covers two different statements:

1. **"This person performed this act."** Opening a case, assigning a package, inviting a courier. Authorship is
   part of the fact: two people opening the same case are two facts. This belongs in the hash, as a backlink.
2. **"This device recorded these bytes."** A location reading, a scan. The fact is about the world; who typed
   it is custody. This belongs outside the hash, as a detached signature (section 2.6, stage 2).

**Recommendation.**

- Keep the actor backlink for acts, but as a **declaration, not a convention**: a backlink is marked as the
  actor's (`backlinks: { openedBy: actor("AccountOpened") }`), it is named for its role (`openedBy`, `invitedBy`),
  the command pipeline fills it from the `Actor` and the sync gate checks it equals the caller. The
  authorization study's `policy.actorBacklinks([...])` (its §5.2) is then derived from the registry instead of
  listed by hand.
- **Do not put an actor backlink on observations.** A `CourierLocationCaptured` backlinks its `ShiftStarted`,
  which names the courier and the device; the actor is reached by path. A scan is "theirs" because
  `scan.shift.courier` leads to the actor's person, which is one upward leg (authorization's ingredient U), not
  an extra edge on a million events.
- **Do not carry the actor as unsigned metadata.** It would be the one field of an event that a relay can change.
- **Record custody as an attestation** when devices sign (stage 3 of the path): outside the hash, so ids do not
  change and two honest witnesses of the same fact still converge.
- The account root is an **exclusive horizon** and holds no personal data, so the tie from an event to a person
  is a tie to an opaque id whose meaning can be erased in the credential store.

Effect on content addresses: none for existing designs that use actor backlinks; adopting attestations later
changes no id. Dropping a blanket actor backlink from observation tags in an existing registry does change
those tags' ids, so it is a decision to take before data exists, per tag.

### 3.5 Sessions: facts are events, state is not

A session has a fact ("this account signed in on this device at this time, by this method") and state (a token
digest, an expiry clock, a last-seen time). The fact is an event when it has domain meaning; the state never is.

- **Device sessions are events.** They are rare (one per sign-in on a phone), they anchor pairing, and the
  domain reads them (RouteLab's `UserLoggedInOnDevice`, `RL:events.ts:4465-4490`, already keyed by the session's
  record id so that re-deriving it appends nothing).
- **Browser sessions are events by choice.** A dashboard with tens of users can record them; a consumer site
  with millions should not flood the log. `Identity.domain({ sessions: "EVENTS" | "STORE_ONLY" })`.
- **Revocation is both.** Deleting the token digest ends the session at once for online checks. `SessionEnded`
  (backlinking the session) and `DeviceUnpaired` (backlinking the pairing) carry the revocation to verifiers
  that decide from their own copy. The price is stated in the seams note: for those verifiers, revocation
  latency is replication lag.

---

## 4. Flows as commands and events

Each flow is ordinary commands of the identity package. A user can add a requirement, wrap the handler, or
replace the command. `CS` marks what touches the credential store. "Hub" means the unit that holds the
credential store; none of these run offline except where noted.

### 4.1 Sign-up, and why there is no "pending account"

```ts
export const OpenAccount = Command.make("OpenAccount", {
  input: S.Struct({ email: Email }),
  requires: { open: SignUpIsOpen.with(() => ({})) },          // a requirement of the deployment, replaceable
  emits: ["AccountOpened", "IdentifierClaimed"],
  handle: ({ email }, chain) => Effect.gen(function* () {
    const credentials = yield* CredentialStore
    const subject = yield* Principals.newLocalSubject                        // random; issuer "local"
    const account = Principals.accountOf(subject)                            // the id, computed
    const { handle } = yield* credentials.claimIdentifier({ kind: "EMAIL", value: email, account })   // CS: unique claim
    const proof = yield* credentials.issueProof({ purpose: "verify", subject: handle, ttl: "10 minutes", entropy: "CODE" })  // CS
    yield* Delivery.send(Messages.verificationCode(email, proof.secret))     // after commit, through an outbox
    return chain
      .addWithRef("account", Principals.rootOf(subject))
      .addWithRef("claim", (c) => ({ tag: "IdentifierClaimed", payload: { kind: "EMAIL", handle }, backlinks: { account: c.refs.account } }))
  }),
})
```

The account exists from this moment and can be authenticated. It is unverified, which is a fact about it, not a
state of the sign-in. Enumeration: `IdentifierTaken` must not be reported to an anonymous caller; the command's
reply is the same either way and the email says "you already have an account" (a rule of the surface, section 6).

### 4.2 External providers: the account id is computed

```ts
Principals.rootOf = (subject: { issuer: string; id: string }) => ({
  tag: "AccountOpened",
  payload: { issuer: subject.issuer, subject: subject.id },
  backlinks: {},
  occurredAt: Timeless,                          // pinned, as for the device key announcement
})
Principals.accountOf = (subject) => Registry.idOf(Principals.rootOf(subject))    // a hash, no store read
```

The middleware calls `Principals.ensure(subject)` on an authenticated request: it appends the root if the store
does not hold it, which is idempotent on every store because the id is the content. There is nothing to
reconcile and nothing to look up. Compare RouteLab: a payload scan for `authSystemId` to find the account
(`RL:packages/auth/src/auth-eventstore-integration.ts:17-35`), three after-hooks
(`RL:packages/auth/src/server.ts:366-420`), an auto-provisioner on resolution
(`RL:docs/plans/2026-07-12-auth-resolution-auto-provision.md`), and a sweep every five minutes because the hooks
are best effort (`RL:docs/plans/2026-03-24-auth-reconciliation-worker-design.md`).

What the pinned time costs: the root does not say when the account was opened. The first `IdentifierClaimed` or
`SessionStarted` does. What the payload reveals: by default nothing linkable. The subject in the payload is the
keyed digest `Access.digest(issuer, id)` = `HMAC(deploymentKey, issuer ‖ id)`, so nobody outside the hub can
compute an account id from a known provider subject and match it across exports or after erasure (finding B-22;
decision register DR-41). The raw subject is an option for deployments that want ids computable elsewhere.
**Changing provider** (an issuer renamed, a move to another identity provider) would give a new root; instead the
new subject is linked to the existing account by `PrincipalAliased { account, issuer, subjectDigest }`, appended by
a hub command after the person proves both, and `Principals.resolve` follows aliases.

### 4.3 Verifying an address

`VerifyIdentifier { handle, code }` → CS: `consumeProof` (compare-and-set; attempts counted) → emits
`IdentifierVerified { method: "CODE" }` backlinking the claim. A magic link is the same command with
`entropy: "LINK"`; the link carries the secret in the URL fragment so it is not logged (Yielded Auth does the
same, `RL:docs/plans/2026-11-01-yielded-auth-evaluation.md` §3).

### 4.4 Signing in

| Method | Ceremony (provider) | Events |
|---|---|---|
| Emailed code or link | CS: `findByIdentifier`, `issueProof`, then `consumeProof` | `SessionStarted { method: "CODE", strength: "SINGLE" }`; also `IdentifierVerified` if the claim had none, since the code proved the address |
| Password | CS: `verify` on the password handle, with rate limits | `SessionStarted { method: "PASSWORD", strength: "SINGLE" }` |
| Passkey | WebAuthn assertion checked against the public key in `CredentialAdded`; the signature counter is CS state | `SessionStarted { method: "PASSKEY", strength: "HARDWARE" }` |
| OAuth / OIDC | The provider's token is verified against its key set | `Principals.ensure`, then `SessionStarted` if sessions are events |
| Device key | A signed challenge, checked against `DeviceKeyAnnounced` and a live `DevicePaired` | none per request; the pairing is the standing fact |

Signing in is not a command a user exposes; it is what a provider does, ending in `Authenticated`. The session
event is appended by the provider adapter, with the hub as the writer.

### 4.5 Passkeys

`BeginPasskeyRegistration` (CS: a challenge as a proof) → `CompletePasskeyRegistration` (verifies the attestation,
CS: consume) → `CredentialAdded { kind: "PASSKEY", handle, publicKey }`. The public key is in the event so that
another unit can verify an assertion without the credential store; the counter and the credential id lookup stay
in the store. Removing one is `CredentialRemoved`, with a requirement that it is not the account's last way in.

### 4.6 Invitation without sending anything

The owner's case: issue the invitation, copy the link, share it on any channel. With better-auth, issuing is
welded to delivering (`sendInvitationEmail` is required: "For member invitation to work we first need to provide
`sendInvitationEmail`", organization.mdx line 866, checked) and to an address (accepting "requires ... a
logged-in session whose email matches the invitation", line 953, checked). RouteLab works around it with a
request header that makes the callback return early and a hand-added `emailed` column that the callback's own
types do not know about (`RL:packages/auth/src/server.ts:548-583`, `RL:packages/auth/drizzle/0002_invitation_emailed.sql`).

Here issuing is a command and delivering is a separate, optional one:

```ts
// The application's domain: an invitation is its own act, using the library's link token.
export const hr = Domain.make("HR", { … }, use(identity, ["AccountOpened", "LinkTokenIssued", "LinkTokenRedeemed"]))
  .add("CourierInvited", { payload: S.Struct({}),
        backlinks: { person: "PersonHired", link: "LinkTokenIssued", invitedBy: actor("AccountOpened") } })
  .add("CourierJoined",  { payload: S.Struct({}),
        backlinks: { invitation: "CourierInvited", redemption: "LinkTokenRedeemed" } })

export const InviteCourier = Command.make("InviteCourier", {
  input: S.Struct({ person: Id("PersonHired") }),
  requires: { notJoined: PersonHasNoAccount.with(({ person }) => ({ person })) },
  emits: ["LinkTokenIssued", "CourierInvited"],
  reply: S.Struct({ url: S.Redacted(S.String) }),               // the only place the secret ever appears
  handle: ({ person }, chain) => Effect.gen(function* () {
    const token = yield* LinkToken.mint({ purpose: "courier-invitation", ttl: "7 days" })    // 256 random bits
    return chain
      .addWithRef("link", { tag: "LinkTokenIssued", payload: { digest: token.digest, purpose: token.purpose, expiresAt: token.expiresAt }, backlinks: {} })
      .addWithRef("invitation", (c) => ({ tag: "CourierInvited", payload: {}, backlinks: { person, link: c.refs.link } }))
      .reply({ url: token.url("https://app.example.com/join") })
  }),
})
```

- **Nothing is sent.** The reply holds the URL; the dashboard shows a copy button. The event holds the digest.
- **With email:** a second command, `SendInvitation { invitation, to }`, whose handler calls the `Delivery` port.
  It can append `InvitationSent { channel }` if the domain wants the fact, with the address behind a handle.
- **Showing the link again.** Only the digest is kept, so by default "copy again" issues a new token and revokes
  the old one (RouteLab's join links do this). A deployment that wants to redisplay keeps the secret sealed in
  the credential store until redemption (`LinkToken.mint({ redisplay: true })`).
- **Bound to an address or not** is a requirement the application adds to the accepting command, not a property
  of invitations.
- **The convenience layer:** `Identity.invitation({ for: "PersonHired", joined: "CourierJoined" })` generates the
  two tags and three commands above for the common case. It returns ordinary domain and command values.

Accepting: `RedeemInvitation { token }`, run by an anonymous actor who presents the token (section 8).

### 4.7 Linking accounts

A person who signed in once with a code and once through an OIDC provider has two accounts. `LinkAccounts`
needs both proved in one flow: the actor is account A with a fresh authentication, and the input carries a proof
for account B (a second ceremony, CS-consumed). It emits `AccountsLinked { primary, alias }`. `Principals.resolve`
follows alias to primary, so grants on either reach the same actor. Unlinking is an event that backlinks the
link. Automatic linking by matching address is refused unless both addresses are verified; that is a
requirement, and the well-known takeover (an attacker pre-registers the victim's address unverified) is the
reason.

### 4.8 Password reset

`RequestPasswordReset { email }` → CS: `findByIdentifier`, `issueProof` → delivery; the reply is identical
whether or not the address exists. `CompletePasswordReset { secret, newPassword }` → CS: `consumeProof`, `put`
the new verifier → emits `CredentialRemoved` and `CredentialAdded` in one chain, and `SessionEnded { reason:
"REVOKED" }` for every other live session of the account (a fold over its sessions, pinned in the command's
context).

### 4.9 Revoking a session or a device

`EndSession { session }` → CS: remove the token digest → `SessionEnded`. `UnpairDevice { pairing }` →
`DeviceUnpaired`. The permission on both is "the account itself, or whoever the policy says" (authorization);
the identity package ships the commands and no opinion on who may run them beyond the account's own.

### 4.10 Pairing a device and signing in offline

Online, once: the phone creates its key, sends the public key with its sign-in or its invitation redemption; the
hub appends `DeviceKeyAnnounced` and `DevicePaired` in the same chain as the session. The phone syncs its own
identity cone (the account root as a stub, its claims, its pairing, its grants).

Offline, afterwards: the app unlocks the key locally; `Actor.local` resolves the account from the pairing in the
local store and the identity facts from the local cone; commands run against the local store with that actor as
a **predictor** (authorization §5.8: the hub stays the authority and re-checks at sync). The device may append a
self-asserted `SessionStarted { method: "LOCAL_UNLOCK" }` so that its events have a session to refer to.

### 4.11 Unverified accounts may do X but not Y

```ts
export const IdentityFacts = Query.make("IdentityFacts", {
  params: S.Struct({ account: Id("AccountOpened") }),
  sources: ({ account }) =>
    Filter.tag("IdentifierClaimed", "IdentifierVerified", "IdentifierReleased", "AccountSuspended", "AccountReinstated")
      .tracesTo(account),
  fold: Identity.factsFold,        // { verified: boolean, identifiers: [...], suspended: boolean }
})

export const policy = Access.policy(registry, { actor: CompanyActor })
  .tags({
    CourierLocationCaptured: { append: Permission.of(courierOfShift) },
    PackageScanned:          { append: Permission.of(courierOfShift).where((_, actor) => actor.identity.verified) },
  })
  .forbid((_, actor) => actor.identity.suspended)       // a forbid overrides every allow (authorization §3, Cedar)
```

Nothing in authentication changed between the two tags. The courier is the same actor with the same strength;
one permission has a condition on a fact. Because the fact is an event in the courier's own cone, the phone can
evaluate the same condition offline and refuse the scan in the interface instead of at sync.

---

## 5. Pluggability: the `Authentication` port

### 5.1 What a provider must deliver

```ts
export class Authentication extends Context.Service<Authentication, {
  readonly authenticate: (credential: Credential) => Effect<Authenticated, Unauthenticated | AuthenticationUnavailable>
}>()("graph-eventstore/Authentication") {}

export type Credential =
  | { _tag: "Cookie"; value: Redacted<string> }
  | { _tag: "Bearer"; token: Redacted<string> }
  | { _tag: "SignedChallenge"; publicKey: PublicKey; nonce: Uint8Array; signature: Uint8Array }
  | { _tag: "ServiceKey"; id: string; secret: Redacted<string> }

export interface Authenticated<Claims = {}> {
  readonly subject: { readonly issuer: string; readonly id: string }   // stable, opaque, never an address
  readonly method: Actor.Method
  readonly strength: Actor.Strength
  readonly at: DateTime.Utc                      // when the ceremony happened, not when the token was checked
  readonly session?: string                      // the provider's session record id, not the token
  readonly key?: PublicKey                       // set when possession of a key was proved
  readonly expiresAt?: DateTime.Utc
  readonly actingFor?: { readonly issuer: string; readonly id: string }
  readonly claims: Claims                        // typed by the provider's schema: verified addresses, groups
}
```

Two errors, kept apart on purpose: `Unauthenticated` (the credential is bad; a 401, act on it) and
`AuthenticationUnavailable` (the key set or the provider could not be reached; a 5xx, wait). The library's sync
middleware already learned this the hard way (`SyncRpcMiddleware.ts:18-31`), and RouteLab's Lambda note makes it
a rule ("a key-fetch failure is a 5xx, never a 401").

What the port deliberately lacks: roles, permissions, organisations, an "is admin" flag. A provider that offers
them puts them in `claims`, and the application decides in `Principals.make` whether a claim becomes an actor
attribute. No claim becomes a grant without an event.

### 5.2 Providers behind it

| Provider | What sits behind the port | Mapping users to identity events | Gained | Lost or owed |
|---|---|---|---|---|
| **The library's own** (`graph-eventstore-identity` with basic ceremonies) | Codes, links, device keys, link tokens, on the credential store | Native: the commands append the events | One system, one transaction, offline-verifiable facts, every flow an ordinary command | The library carries the security burden of what it ships; no passwords, passkeys or OAuth of its own |
| **Yielded Auth** | Its strategies and sessions; its persistence on the same SQL database or Durable Object | `SubjectProvisioner.provision` computes and appends the root, in the registration commit (`YA:packages/auth/src/identity/SubjectProvisioner.ts:20-41`: synchronous, idempotent by `requestId`); `AuthenticationAuthority` can read identity facts before issuing a session | Effect-native: services, Layers, typed errors; passwords, passkeys, TOTP, OAuth, an OIDC server; D1 and Durable Object SQLite adapters; application-owned subjects | Beta; no stored-data compatibility promise; its session tokens are HMAC, so a verifier can mint (section 6.3) |
| **better-auth** | Its instance; a session or its JWT verified against its JWKS | `subject = { issuer: baseURL, id: user.id }`; the root is computed at first request. **Do not enable its organization plugin**: memberships and invitations are domain events | Mature, popular, many plugins | Promise-based hooks; its tables are a second source of truth for anything beyond sign-in; Postgres, MySQL or SQLite only |
| **An OIDC issuer** (Auth0, Clerk, Cognito, Keycloak, WorkOS) | A JWT verified against the issuer's key set | `subject = { issuer: iss, id: sub }`; claims from the token | No credential handling at all; enterprise SSO | Online issuer; identity facts live at the issuer, so they are not in the DAG, not evaluable offline, and not "as of" a time; the user directory is someone else's |
| **Device keys** (the library's) | Challenge and signature | The pairing event | Works offline between enrolled peers; no bearer secret on the phone | Needs a first online moment |

### 5.3 Without double bookkeeping

RouteLab's duplication has four causes, and each has a specific remedy:

| Cause in RouteLab | Remedy |
|---|---|
| The account's event id is found by searching payloads for `authSystemId`, so the event must be written by a hook and repaired by a sweep | The id is computed from `{ issuer, subject }` (section 4.2). `Principals.ensure` on the request path is the only writer |
| Organisations and memberships live in better-auth's tables and are mirrored one way, creation only; role changes and removals never reach the store, so commands and row-level security read `auth.member` directly (`RL:docs/plans/2026-11-01-yielded-auth-evaluation.md` §5.1) | They are never the provider's. They are grant events written by commands (authorization §2); the provider knows only who signed in |
| Profile data (name, address) is copied into `UserAccountCreated` and goes stale | It is not copied. Claims arrive with each authentication; a display name the domain wants is the domain's own event |
| Two databases, no shared transaction, best-effort hooks | The credential store is in the event database; or the fixed order "consume, then append, idempotently" (section 3.3) |

When an external provider *is* the source of truth for something the policy reads (groups from an enterprise
directory), the honest design is a one-way import with a named owner: the provider's webhook or the token's
claims drive a command (`RecordDirectoryGroups`) whose events are deterministic in the claim's content, so
replays converge. The fact is then in the DAG with its provenance, and the policy reads only the DAG.

---

## 6. Should the library ship its own framework?

### 6.1 The options

| | (a) Port only | (b) A convenience package on events and a credential store | (c) Adopt or wrap Yielded Auth |
|---|---|---|---|
| What ships | `Actor`, `Authentication`, `Principals` | (a) plus identity facts as a domain module, commands for every flow, the credential store, basic ceremonies | (a) plus an adapter; Yielded Auth does ceremonies and sessions |
| Extensibility (the owner's complaint) | Whatever the chosen provider allows; with better-auth, the same wall | Flows are commands: add a requirement, replace a handler, skip delivery. Nothing is a recipe to copy | Good for ceremonies (every service is replaceable); it has no invitations or organisations at all, so those are still ours |
| Double bookkeeping | Solved for accounts by computed ids; each application still models devices, invitations, link tokens alone | Solved | Solved for accounts; the rest still ours |
| Security burden on this library | Token verification only | Depends on how many ceremonies it implements: hashing, rate limits, enumeration, token handling, WebAuthn, OAuth are each a place to be wrong | Small: the adapter. The burden is Yielded's, and so is the trust |
| Maintenance | Small | Large if it grows into a full auth library; bounded if it stops at facts | An adapter that tracks a beta |
| Postgres | yes | yes; one transaction | yes (Effect SQL) |
| Single-node SQLite | yes | yes; one file | yes |
| Durable Objects via Alchemy | yes | the credential store needs a driver on object storage and a home unit | it has one (`@yielded/auth-persistence-drizzle/SqliteDo`, and D1; its `docs/src/content/docs/reference/adapters.md` lines 208 and 323 on `main`, checked) |
| Phones | yes (bearer) | device keys, offline actor | nothing offline: it is a server library with a React Native client (iOS passkeys, browser login) |
| What it cannot do | Offline verification, device identity, invitations by link, "as of" identity facts | Passwords and passkeys, unless it re-implements them | Anything the DAG must see |

### 6.2 What the evidence says

- **The owner's complaints are about facts and flows, not ceremonies.** Invitations that insist on sending mail,
  an organisation model that is a fixed set of tables, hooks that swallow errors, features that had to be built
  beside the library and reconciled into it. None of that is password hashing. All of it is "the identity facts
  were rows in someone else's schema".
- **The dangerous parts are ceremonies.** Password storage, one-time code brute force, account enumeration,
  session fixation, OAuth callback validation, WebAuthn verification. Lucia, a well-regarded TypeScript auth
  library, was deprecated in March 2025; its repository now reads "See code/auth_session.ts for a complete,
  single-file replacement" and points to a book on implementing auth
  (<https://github.com/lucia-auth/lucia>, README, checked; the announcement is at
  <https://pilcrowonpaper.com/blog/18>, not read today). The lesson its author drew, as I recall it (memory):
  the session layer is small enough to own, and a library that abstracts the database gets in the way. Both
  halves apply here. The part worth owning is small; the part that needs a database abstraction is exactly the
  part this library already is.
- **Yielded Auth fits the architecture and is not ready to be a dependency of a library.** It is Effect 4,
  services and Layers, with application-owned subjects and a provisioning seam that is exactly where a computed
  root is appended. It is also at `0.1.0-beta.50` (npm dist-tag `beta`, published 2026-12-01; the `latest` tag
  still points at `0.1.0-beta.1`; checked), 273 stars, last pushed 2026-12-10 (checked), and its security policy
  still says "Prerelease versions do not promise compatibility of stored data or keyrings between betas"
  (`SECURITY.md` line 127 on `main`, checked) with internal reviews only (line 131). Since the vendored commit
  it has added provider modules (Apple, Microsoft, Auth0, Cognito, Keycloak, Okta, Zitadel and others), a
  `auth-platform-workerd` package, and the `crypto` and `jose` packages are no longer in its `packages/`
  directory (checked by listing; where they went is unverified). RouteLab's evaluation reached the same verdict
  for the application: adopt in slices, gate the sign-in slice on maturity
  (`RL:docs/plans/2026-11-01-yielded-auth-evaluation.md` §0, §8).
- **A generic event store cannot be an auth system, and should not pretend.** But three pieces of
  authentication exist only because of what this store is, and no provider will ever ship them: a principal
  whose id is a content address, a device key bound by an event and verified from a replica, and a bearer link
  whose digest is an event. If the library does not ship those, every application rebuilds them, as RouteLab
  did, three times.

### 6.3 Recommendation

**(a) in the core, the facts half of (b) as a package, and (c) as the first provider adapter. Do not write a
general-purpose auth library.**

| Layer | Package | Contains | Security burden |
|---|---|---|---|
| 1. The seam | `graph-eventstore` (core) | `Actor`, `Authentication`, `Authenticated`, `Principals` with computed roots, actor-marked backlinks, the `Secret` guard | Low: no secrets handled |
| 2. Identity facts | `graph-eventstore-identity` | The domain module of section 3.1; `IdentityFacts`; commands for claiming, verifying, linking, revoking; link tokens and the invitation factory; `CredentialStore` with memory and SQL drivers; the `Delivery` port | Moderate and bounded: random tokens, digests, compare-and-set consumption, attempt limits |
| 3. Device identity | the same package, a later stage | Device keys, pairing, challenge-response for sync, attestations | Moderate: signatures with `effect/crypto`, no key management beyond one key per device |
| 4. Basic ceremonies | the same package, optional entry point | Emailed code and magic-link sign-in on proofs; a `RateLimit` port that fails closed | The first real one. Ship only with enumeration and brute-force tests, and only these two |
| 5. Everything else | provider adapters: `graph-eventstore-auth-yielded`, `-better-auth`, `-oidc` | Passwords, passkeys, TOTP, OAuth, enterprise SSO | Theirs |

Why this split and not all of (b): it gives the owner every extension point that was missing (invitations,
links, devices, verification as a fact, organisations as domain events) while keeping the library out of the
business of storing passwords. Why not only (a): the three store-native pieces would be rebuilt by every user.
Why wrap Yielded and not depend on it: a published library cannot pin a beta with no data-compatibility promise
into its core; an optional adapter can.

One caution about Yielded's sessions for whoever writes the adapter: its stateless session tokens are HMAC-signed
(`RL:docs/plans/2026-11-01-yielded-auth-evaluation.md` §1 and §4.2, verified there against `f492c78`), so any
unit that can verify one can mint one. With several units (dynamic placement), use its stateful sessions checked
by the identity unit, or an asymmetric access token issued by it.

### 6.4 Where identity lives under each deployment profile

| Profile | Identity events | Credential store | Notes |
|---|---|---|---|
| One Postgres | In the one store | Tables in the same database; one transaction | RouteLab's shape, without the mirror |
| Single-node SQLite | In the file | Tables in the same file | Self-hosting gets sign-in with no second service if stage 4 ships |
| Actor host (Durable Objects, Rivet) | Grant, pairing and revocation feeds replicated to every unit that enforces (authorization §4.5); `AccountOpened` an exclusive horizon | One **identity unit** owns it; ceremonies route there | Device-key authentication needs no round trip to it: the pairing is in the serving unit's replica |
| Phone | Its own identity cone | None: one key in secure storage | Predictor only |

---

## 7. Prior art

| System | Its model | What it means here | Borrow | Leave |
|---|---|---|---|---|
| **better-auth** <https://www.better-auth.com/docs> (organization plugin docs checked via the repository; version `1.7.30` on npm, checked; RouteLab runs 1.7.6) | One instance from a config object; plugins add tables and endpoints; hooks on database operations | The mirror problem of section 5.3. Its invitation model is delivery-bound and address-bound (section 4.6) | The breadth of flows as a checklist; the bearer and JWT plugin shapes for the adapter | The organization plugin as the home of memberships; hooks as the integration point |
| **Yielded Auth** <https://github.com/yielded-dev/auth>, <https://yielded.dev/auth/> (repository and npm checked; site not read today) | Services and Layers; subjects owned by the application; persistence as workflow commits with a named owner; receipts for exact replay (`YA:GLOSSARY.md`) | The best fit as a ceremonies provider | "Persistence owner" and "receipt" as the vocabulary for credential-store commits; `SubjectProvisioner` as the seam; proofs as a first-class thing | Its sessions as the cross-unit credential |
| **Lucia** <https://github.com/lucia-auth/lucia> (README checked) | Was a session library with database adapters; deprecated March 2025 in favour of a single file and a guide | A warning about abstraction level | Keep the owned part small enough to read in one sitting | A general auth library |
| **Auth.js** <https://authjs.dev> (memory) | OAuth-first; adapters persist users, accounts, sessions; a JWT session mode | An OIDC-style provider behind the port | The separation of "account" (a provider login) from "user", which is `AccountsLinked` here | Callback-configured behaviour |
| **Ory Kratos** <https://www.ory.sh/docs/kratos/ory-kratos-intro> (memory) | Identity server; identities have a JSON-schema of traits; **self-service flows** are explicit state machines (registration, login, recovery, verification, settings); credentials are typed and separate from traits | The closest design to "flows as first-class things" | Flows named and enumerable; credentials separate from identity traits; verification and recovery as their own flows, not flags on login | A separate server and database as the only shape |
| **Keycloak** <https://www.keycloak.org/documentation> (memory) | Realms, users, clients; authentication flows built from pluggable executions; required actions (verify email, update password) that gate a session | "Required actions" are the anti-pattern section 4.11 avoids: a half-authenticated state | The service-account model for machine actors | Required actions; roles in tokens |
| **Supabase Auth** (GoTrue) <https://supabase.com/docs/guides/auth> (memory) | `auth.users` in the same Postgres; the JWT's `sub` feeds row-level security through `auth.uid()` | RouteLab's row-level security works the same way; the actor arrives in the database as a setting | Identity next to the data, one database | Trigger-based mirroring of `auth.users` into application tables, which is RouteLab's hook problem again |
| **Clerk, WorkOS** <https://clerk.com/docs>, <https://workos.com/docs> (memory) | Hosted identity with organisations, invitations, SSO, directory sync by webhook | An OIDC provider plus a directory import (section 5.3) | Directory sync as a one-way, replayable import | Their organisations as the application's tenancy model |
| **Event-sourced identity** (Greg Young's and others' advice on "don't event-source credentials"; Axon's data-protection module for shredding, <https://docs.axoniq.io>; memory) | Facts as events, credentials outside; personal data encrypted per subject and shredded by key deletion | Section 3.2 and the seams note §2 | The boundary itself | — |
| **Datomic** <https://docs.datomic.com> (memory) | The transaction is an entity; who did it is an attribute on the transaction, not on each datom | The "metadata" option of section 3.4, done properly: metadata on the unit of commit | Authorship per chain, not per event, for attestations (sign the chain's head) | Unsigned transaction metadata in a multi-writer system |
| **Jazz** <https://jazz.tools/docs> (memory) | An account is a key pair and a CoValue; a passphrase or passkey recovers the key; groups hold roles | A principal that *is* a key | The account root as a deterministic function of a key (`DeviceKeyAnnounced`) | Keys as the only way in: an organisation needs to recover access without the user's device |
| **Keyhive / Beehive** (Ink & Switch) <https://www.inkandswitch.com/keyhive/notebook/> (memory) | Individuals are key pairs; devices are delegated to by the individual; groups and documents form a delegation graph; revocation without coordination | Device-to-account delegation as events | A person as a group of device keys | Group key agreement until an untrusted relay exists (authorization §3 says the same) |
| **UCAN** <https://github.com/ucan-wg/spec> (memory) | Signed delegation chains rooted in a key; verified offline | A signed grant event is one (the seams note §3.2) | The attestation format could be a UCAN invocation if interoperability is ever wanted | Tokens as the store of record |
| **Ditto** <https://docs.ditto.live/key-concepts/authentication-and-authorization> (checked by the authorization study today) | A webhook authenticates and returns an identity with permissions; certificates for offline peers | The Ditto note's conclusion: "cert binds identity only", grants are events (its comparison table) | Online-with-authentication and offline-with-shared-trust as two named modes | Permissions fixed in the credential until it expires |
| **Matrix** <https://spec.matrix.org/latest/> (memory) | Device keys are cross-signed by the user's key; events are signed by the origin server | Custody by signature, separate from membership events | Signing at the unit of transmission | — |
| **Key Transparency** (the seams note, lines 814-819) | Identity-to-key bindings in an auditable append-only log | The pairing events are such a log, with a query engine | The audit property as a selling point | A parallel infrastructure |
| **WebAuthn**, **DPoP** (RFC 9449), **RFC 7800** `cnf` (memory) | Possession of a key proved per request; a token bound to a key | The device-key credential and, for HTTP, a signed request | DPoP's shape for `DeviceKey.signedRequest()` | — |

**What the comparison says.** Hosted and library auth systems agree on the ceremonies and disagree on where
identity *facts* live; every one that keeps them in its own tables forces a mirror on an application that needs
them elsewhere. Kratos shows flows can be first-class without being a recipe. The local-first systems show a
principal can be a key and a device a delegation, and that an organisation still needs a centre for recovery
and revocation, which is the hybrid the seams note chose in August.

---

## 8. End to end: the shipping company

The story: HR invites a courier by a copied link; the courier signs in on a phone; an unverified courier may
record location but not scan packages; a scan is authorised as theirs.

**Domains.** The identity module, and four tags added to the target API's example.

```ts
// identity.ts
import { Identity } from "graph-eventstore-identity"
export const identity = Identity.domain({ sessions: "EVENTS" })

// hr.ts (adds to the target API's hr module)
export const hr = Domain.make("HR", { description: "People and their employment" },
    use(identity, ["AccountOpened", "LinkTokenIssued", "LinkTokenRedeemed"]))
  .add("PersonHired",    { payload: S.Struct({ name: S.NonEmptyTrimmedString }), backlinks: {}, horizon: true })
  .add("CourierOnboarded", { payload: S.Struct({ region: S.String }), backlinks: { person: "PersonHired" } })
  .add("CourierInvited", { payload: S.Struct({}),
        backlinks: { person: "PersonHired", link: "LinkTokenIssued", invitedBy: actor("AccountOpened") } })
  .add("CourierJoined",  { payload: S.Struct({}),
        backlinks: { invitation: "CourierInvited", redemption: "LinkTokenRedeemed" } })
```

**The actor and its resolution.**

```ts
// "This account is this person": the grant is CourierJoined; anchor = the person, holder = the account.
const accountOfPerson = Relation.make("accountOfPerson", {
  grant: "CourierJoined", object: "invitation.person", holder: "redemption.account",
})
// "This person is the courier of this shift".
const courierOfShift = Relation.make("courierOfShift", {
  grant: "ShiftStarted", object: "$self", holder: "courier.person",
})

export class CompanyActor extends Actor.Class<CompanyActor>()("CompanyActor", {
  account: S.optional(Id("AccountOpened")),
  person:  S.optional(Id("PersonHired")),
  device:  S.optional(Id("DevicePaired")),
}) {
  static resolve = Principals.make(CompanyActor, {
    account:  (authenticated) => Principals.accountOf(authenticated.subject),
    person:   (ids) => Access.holderAnchor(accountOfPerson, ids.account),
    device:   (ids, authenticated) => Principals.pairingOf(authenticated.key, ids.account),
    identity: (ids) => Queries.run(IdentityFacts, { account: ids.account }),
  })
}
```

**1. HR invites, and copies the link.** An HR officer, signed in on the dashboard with a passkey
(`authentication: { method: "PASSKEY", strength: "HARDWARE" }`), runs `InviteCourier { person }` (section 4.6).
Events: `LinkTokenIssued { digest }`, `CourierInvited { person, link, invitedBy: <the officer's account> }`.
Reply: `{ url: "https://app.example.com/join#t=…" }`. Nothing is sent; the officer pastes the link into a
message. The credential store is not touched: the secret existed only in the reply.

**2. The courier opens the link on the phone.** The app makes its device key and calls the hub:

```ts
export const JoinAsCourier = Command.make("JoinAsCourier", {
  input: S.Struct({ invitation: Id("CourierInvited"), deviceKey: PublicKey }),
  requires: { live: LinkTokenIsLive.with(({ invitation }, path) => ({ token: path(invitation).link })) },
  emits: ["AccountOpened", "DeviceKeyAnnounced", "DevicePaired", "LinkTokenRedeemed", "CourierJoined", "SessionStarted"],
  handle: ({ invitation, deviceKey }, chain) => Effect.gen(function* () {
    const subject = yield* Principals.newLocalSubject
    return chain
      .addWithRef("account", Principals.rootOf(subject))
      .addWithRef("key",     DeviceKey.announcement(deviceKey))
      .addWithRef("pairing", (c) => ({ tag: "DevicePaired", payload: {}, backlinks: { key: c.refs.key, account: c.refs.account } }))
      .addWithRef("redemption", (c, path) => ({ tag: "LinkTokenRedeemed", payload: {}, backlinks: { token: path(invitation).link, account: c.refs.account } }))
      .addWithRef("joined",  (c) => ({ tag: "CourierJoined", payload: {}, backlinks: { invitation, redemption: c.refs.redemption } }))
      .addWithRef("session", (c) => ({ tag: "SessionStarted", payload: { method: "LINK_TOKEN", strength: "SINGLE" }, backlinks: { account: c.refs.account, pairing: c.refs.pairing } }))
  }),
})
```

The caller is anonymous with `presented: [digest of t]`. The permission on `JoinAsCourier` is "the actor
presents the invitation's token" (a relation whose holder is a digest). `LinkTokenIsLive` is a requirement: not
redeemed, not revoked, not expired, whoever asks. The two are separate checks and fail differently: a wrong
token is `Forbidden`, a used one is `LinkTokenAlreadyRedeemed`. The token is pinned in the command's context, so
two phones racing for one link produce one account and one conflict.

The phone now syncs its own cone and holds: its account root (as a stub), its pairing, `CourierJoined`, and
through it the person. From here it authenticates by signing a challenge; it stores no token.

**3. The courier starts a shift and the phone records location, offline.** HR has onboarded the courier and
assets issued the phone (`CourierOnboarded`, `DeviceIssued`, as in the target API). The app unlocks the device
key; `Actor.local` gives `{ account, person, device, authentication: { method: "DEVICE_KEY", strength: "MULTI" },
identity: { verified: false } }`. `StartShift` and the stream of `CourierLocationCaptured` are appended locally.
The permission on location is `Permission.of(courierOfShift)` with no condition on identity facts: allowed.

**4. The courier tries to scan a package.** `ScanPackage { assignment, shift, at }` (the target API's command,
unchanged). The permission on `PackageScanned` is `courierOfShift` **and** `actor.identity.verified`. The phone
evaluates it from its own cone: refused, with a message that names the missing fact. No event is appended.
The domain requirement `DeviceStillHeld` was never reached and never saw the actor.

**5. The courier verifies an address.** Online: `ClaimIdentifier { email }` (CS: unique claim, proof issued,
delivered), then `VerifyIdentifier { handle, code }` (CS: consumed) → `IdentifierVerified`. The event syncs to
the phone as part of its identity cone.

**6. The scan goes through, and is theirs.** The phone runs `ScanPackage` again, in a tunnel:
`PackageScanned { at }` with backlinks `assignment` and `shift`. Later, at sync:

1. The hub challenges; the phone signs with its device key. `Authenticated { subject, method: "DEVICE_KEY", key }`.
2. `Principals.resolve`: the key's announcement id is computed, the live `DevicePaired` is found by one lineage
   probe, the account follows, the person follows by `accountOfPerson`.
3. The hub verifies the attestation, a signature over the digest of every id in the submission, against the same
   key as the hub knows it now (stage 2 of the path).
4. **Admission** (`threat-model.md` §3), not re-authorization: `PackageScanned` is of authoring class `device`;
   its actor backlink `scannedBy` (an act, decision 4) is the authenticated account; the package's assignment lies
   in the courier's standing. The `append` permission (`courierOfShift` and `verified`) is **not** evaluated again:
   the phone evaluated it at command time in step 6's tunnel, and the event is a fact (identity-and-access item 1).
5. The domain's path agreement is checked on append, as for any chain, and is not about the actor at all: the
   package's courier and the shift's courier are the same (target API §1).
6. The chain is appended. A scan submitted by another phone with the same session token, were there one, would
   fail step 3; a scan naming someone else's assignment would fail step 4's standing check; a grant in the same
   chain would fail step 4's class check.

What each concern did: **authentication** proved possession of a key and named an account; **identity facts**
said the account's address was verified; **authorization** ran on the phone at command time and applied the
condition; **admission** on the hub checked the class, the author and the standing; **requirements** checked the
device was still held. None read another's inputs.

---

## 9. Recommendation, staged path and todos

### 9.1 The path

| Stage | What exists at the end | Todos | Needs |
|---|---|---|---|
| 0. Decide | Vocabulary and the boundary, written down | (folded into `decisions/2026-12-identity-and-access.md`; I01 withdrawn) | The owner: DR-40 (0.2), DR-41–DR-44, DR-48 |
| 1. The seam (0.2, DR-27; I04 is 0.4) | A typed `Actor` with authentication context on every surface; the `Authentication` port; computed principal roots; actor-marked backlinks. RouteLab can drop its sweep and hooks for accounts | I02, I03, I04, I05, I06 | T33 (request context); I02 absorbs A02; admission (SEC02) uses I05 |
| 2. Identity facts | The identity package: facts, the credential store, link tokens, invitations by copied link, verification as a fact, the `Secret` guard | I07, I08, I09, I10 | Stage 1; domain modules (R06) for the final form, a plain registry fragment before |
| 3. Devices | Device keys, pairing, challenge-response on the sync hub, the offline actor, attestations | I11, I12, I13 | Stage 2; the sync protocol todos; `effect/crypto` |
| 4. Providers and ceremonies | The Yielded adapter (pinned to one beta, DR-48), emailed code and link sign-in, sessions and revocation | I14, I15, I16 | Stage 2 |
| 5. Proof | Laws for identity in Verify; the shipping example end to end | I17 | V01 (history generator) |

Stages 1 and 2 are worth doing whatever is decided about ceremonies. Stage 3 is the part only this library can
provide. Stage 4 is where the "ship a framework" question is actually spent, and it is deliberately last and
small.

### 9.2 Todos

The bodies below are the detail; ids, milestones, dependencies and sizes are governed by
[`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md), which wins where they differ. Its
"For every todo" block applies. New package: `packages/graph-eventstore-identity`. Sizes: S under a day, M one to
three days, L three to five, XL more. After review round 1: **I01 is folded into the identity-and-access record**;
**I02 absorbs A02** and, with I03, I05 and I06, moves to milestone 0.2 because sync needs an authenticated author
(decision register DR-27, recommended; DR-40 moves to 0.2 with them); the rest is milestone 0.4.

#### I01. Record the authentication decisions (folded into `2026-12-identity-and-access.md`)

- **Goal:** the vocabulary and the boundary, citable by every later todo.
- **Files:** new `docs/decisions/2026-12-authentication.md`.
- **In scope:** principal, actor, authentication context, strength, identity fact, credential store, provider;
  the rules of section 2.4 (no implicit anonymous, system actors in process only, nothing authorization decides
  goes in a credential); facts are events and secrets never are; actor as a declared backlink for acts, custody
  as an attestation; the layer split of section 6.3; the open questions of section 10 answered.
- **Out of scope:** any code.
- **Depends on:** the authorization decision (A01), so the two documents use one `Actor`.
- **Done when:** the owner has accepted or changed each item.
- **Review round 1:** no separate file; the decided items are in `../decisions/2026-12-identity-and-access.md`
  (items 1–10), the open ones in the decision register (DR-40 to DR-44, DR-48).
- **Size:** S. **Risk:** low.

#### I02. `Actor` value: authentication context, presented digests, identity (absorbs A02)

- **Goal:** the value of section 2.2, shared with authorization.
- **Files:** `src/Actor.ts` (new; the same file as A02, so do them as one change or in sequence),
  `src/index.ts`, `src/test/Actor.test.ts`, a type test.
- **In scope:** `Actor.Class` with the four standard fields; `Actor.Method`, `Actor.Strength`, `Actor.atLeast`,
  `Actor.within`; `Actor.provide`, `Actor.asSystem`, `Actor.anonymous`; `identity` as a lazy effect, evaluated at
  most once per request; `Actor.system` not constructible from a decoded value.
- **Out of scope:** the policy (A-todos); providers.
- **Also (from A02):** the interface the policy is typed by (`src/access/Subject.ts`), the actor kinds (person,
  system, break-glass, anonymous), `Access.allowAll` and a test actor for fixtures.
- **Depends on:** T33 for the service to be ambient in commands.
- **Done when:** a command reads `actor.authentication.strength`; a type test shows `Commands.run` without an
  actor does not compile; decoding a system actor from JSON fails.
- **Size:** S. **Risk:** low.

#### I03. The `Authentication` port and its composition

- **Goal:** one interface every provider implements.
- **Files:** new `src/Authentication.ts`; `src/SyncRpcMiddleware.ts:7-39` (replace `CurrentUser { sub, email }`
  with `Authenticated`; keep `SyncAuthDenied`, add the unavailable error); `src/SyncServer.ts:82-90`
  (`SyncGatekeeper.forCaller` takes an `Actor`); tests.
- **In scope:** `Credential`, `Authenticated`, `Unauthenticated`, `AuthenticationUnavailable`;
  `Authentication.oneOf`; `Authentication.test` (a provider driven by a table, for tests); the HTTP and RPC
  middleware that turns a request into `Authenticated`.
- **Out of scope:** any real provider; `Api.make` wiring beyond the middleware (surfaces wave).
- **Depends on:** I02.
- **Done when:** the sync server's tests run with the test provider; a bad credential and an unreachable
  provider produce the two distinct errors through RPC.
- **Size:** M. **Risk:** medium (changes the sync server's public seam; RouteLab needs a migration note).

#### I04. Timeless roots and computed principal ids

- **Goal:** an account's event id is a function of `{ issuer, subject }`.
- **Files:** `src/EventRegistry.ts` (a `timeless` trait: pinned `occurredAt`, no backlinks allowed),
  `src/EventHash.ts:143-168` (no change to the preimage; a helper `idOf(draft)`), the append path of the four
  stores (an already-stored timeless root is success, not `AlreadyExists` as an error), new `src/Principals.ts`,
  contract tests.
- **In scope:** `Principals.rootOf`, `accountOf`, `ensure`, `newLocalSubject`; `Principals.make` (the resolver of
  section 2.5); the keyed digest as the **default** subject encoding (`HMAC(deploymentKey, issuer ‖ subject)`), raw
  subjects as an option; `PrincipalAliased` and alias resolution for a change of provider (finding B-22).
- **Out of scope:** device keys (I11); identity facts.
- **Depends on:** I02; T17 (the registry is pure, so `idOf` needs no store).
- **Done when:** on each store, `ensure` called twice concurrently yields one event and the same id; two stores
  that each ran `ensure` converge on sync with no conflict.
- **Size:** M. **Risk:** medium (a new trait in the registry; all four stores).

#### I05. Actor-marked backlinks

- **Goal:** authorship is declared in the registry, filled by the pipeline, checked at the gate.
- **Files:** `src/EventRegistry.ts` (`actor("Tag")` in a backlink declaration; `authoring: "device" | "hub"`
  per tag, default `hub`), `src/CommandBuilder.ts` (fill from the `Actor`; a handler that sets it to anything else
  is a defect), `src/DraftEventChain.ts` (the slot is pre-filled), `src/SyncServer.ts` (the author check, an
  **authentication** check: "who recorded it", which decision 1 allows; admission as a whole is SEC02), tests.
- **In scope:** at most one actor backlink per tag per principal kind; `Registry.actorBacklinks(registry)`
  exported for the policy; a lint that warns when an observation (a terminal tag, or one of authoring class `device` with no act semantics) declares one.
- **Out of scope:** attestations (I13).
- **Depends on:** I02; T33.
- **Done when:** the example's `OpenCase` no longer mentions the actor in its handler; a sync submission whose
  actor backlink is not the caller is refused with `AuthorMismatch` (an admission error, not authorization's
  `Forbidden`); a `hub`-class tag in a device's chain is refused with `AuthoringClassRefused`.
- **Size:** M. **Risk:** medium.

#### I06. OIDC and bearer-token provider adapter

- **Goal:** any issuer with a key set works behind the port, with no bookkeeping.
- **Files:** new package `packages/graph-eventstore-auth-oidc`: `Oidc.ts`, tests with a local key set.
- **In scope:** JWT verification against a remote or local JWKS (cached, coalesced refresh, a fetch failure is
  `AuthenticationUnavailable`); `iss`, `aud`, `exp` checks; mapping to `Authenticated` with a claims schema; a
  better-auth preset (its JWT plugin's token and JWKS path) and a note for Auth0, Clerk, Cognito, Keycloak.
- **Out of scope:** sessions, cookies, any ceremony.
- **Depends on:** I03 (I04's keyed digest arrives in 0.4; until then the adapter takes the subject as given).
- **Done when:** a request with a token from a test issuer runs a command as the subject given by the token;
  rotating the key set works. (RouteLab's hooks and account sweep are removed at its migration milestone.)
- **Size:** M. **Risk:** low.

#### I07. The identity domain: facts and their fold

- **Goal:** the events of section 3.1 as a module, with the query that folds them.
- **Files:** new package `packages/graph-eventstore-identity`: `Identity.ts` (the domain), `IdentityFacts.ts`,
  tests.
- **In scope:** the tags of section 3.1 except devices and sessions; `IdentityFacts` with an "as of" parameter;
  `AccountSuspended` / `AccountReinstated`; the rule "a revoking act backlinks the act it revokes" on every
  pair; `AccountOpened` as an exclusive horizon.
- **Out of scope:** commands (I09), devices (I11), sessions (I16).
- **Depends on:** I04; R06 for `Domain.make` (before it: a registry fragment a user merges by hand).
- **Done when:** `Verify.orderIndependent(IdentityFacts)` passes; claim, verify, release, claim again folds to
  the expected facts in every order the DAG allows.
- **Size:** M. **Risk:** low.

#### I08. The credential store

- **Goal:** the one place secrets live, with drivers.
- **Files:** `packages/graph-eventstore-identity`: `CredentialStore.ts`, `CredentialStore.memory.ts`,
  `CredentialStore.sql.ts` (Postgres and SQLite), a conformance suite.
- **In scope:** the port of section 3.3; proofs with digests, expiry, attempt limits and compare-and-set
  consumption; unique identifier claims; `eraseAccount`; `Access.digest` with a configured key
  (`Config.redacted`); running inside the event store's transaction on Postgres and SQLite, proved by a test
  that fails the append and finds no consumed proof.
- **Out of scope:** password hashing (a provider's); a Durable Object driver (after C-todos); rate-limit storage
  beyond per-proof attempts.
- **Depends on:** I07 for handle types only.
- **Done when:** the conformance suite passes on the three drivers, including two concurrent consumptions of one
  proof (exactly one succeeds).
- **Size:** L. **Risk:** high (the first security-relevant code; needs review by someone other than its author).

#### I09. Link tokens, identifier commands, invitations by copied link

- **Goal:** the flows of sections 4.1, 4.3 and 4.6 as commands.
- **Files:** `packages/graph-eventstore-identity`: `LinkToken.ts`, `Commands.ts`, `Invitation.ts`, `Delivery.ts`
  (a port with a logging implementation), tests.
- **In scope:** `LinkToken.mint`, `LinkTokenIsLive`, issue, redeem, revoke; the `presented` extractor for HTTP;
  `OpenAccount`, `ClaimIdentifier`, `VerifyIdentifier`, `ReleaseIdentifier`, `LinkAccounts`;
  `Identity.invitation(...)`; the secret only in a command reply (T32's `.reply`); identical replies for known
  and unknown addresses.
- **Out of scope:** sending real email; sign-in.
- **Depends on:** I07, I08; T32.
- **Done when:** a test issues an invitation, reads the URL from the reply, redeems it as an anonymous actor,
  and finds no payload in the store containing the secret; a second redemption fails with the typed error; the
  enumeration test passes.
- **Size:** L. **Risk:** medium.

#### I10. The `Secret` guard

- **Goal:** a secret in a payload fails at build time.
- **Files:** `src/EventRegistry.ts` (reject a schema branded `Secret` or `Redacted` in a payload), the domain
  lint (R02) for suspicious field names, tests.
- **In scope:** the brand; the registry check; the lint rule with an allowlist.
- **Out of scope:** personal fields (PD02; the `Secret` guard and the personal-field lint share the allowlist).
- **Depends on:** nothing; the lint half needs R02.
- **Done when:** a registry with `payload: S.Struct({ token: Secret })` does not build; RouteLab's registry
  reports the legacy join-link token field.
- **Size:** S. **Risk:** low.

#### I11. Device keys and pairing

- **Goal:** a device is a principal, bound to an account by an event.
- **Files:** `packages/graph-eventstore-identity`: `DeviceKey.ts`, the tags `DeviceKeyAnnounced`, `DevicePaired`,
  `DeviceUnpaired`, `Principals.pairingOf`; the phone side: a `DeviceKeyStorage` port (secure storage is the
  application's); tests with two memory stores.
- **In scope:** Ed25519 through `effect/crypto` (verify the module's API first); the announcement as a timeless
  root; pairing appended by the hub in the chain of an authenticated command; "as of" lookup of the live pairing.
- **Out of scope:** the sync handshake (I12); attestations (I13).
- **Depends on:** I04, I07.
- **Done when:** phone and hub each append the announcement and converge; an unpaired key resolves to no account;
  after an unpairing the hub accepts from that key only events at or below the head it last acknowledged before
  the unpairing, whatever `occurredAt` they claim (finding B-11).
- **Size:** M. **Risk:** medium.

#### I12. Device-key authentication on the sync hub, and the offline actor

- **Goal:** sync without a bearer token; commands on the phone with a real actor.
- **Files:** `src/SyncProtocol.ts`, `src/SyncRpc.ts:71-109` (a challenge in the handshake), `src/SyncClient.ts`,
  `packages/graph-eventstore-identity/DeviceKey.ts` (`DeviceKey.challenge()` as an `Authentication` provider;
  `Actor.local`), tests.
- **In scope:** nonce challenge and signature; replay protection; `Selection.identity(account)` so a device
  always holds its own identity cone; the staleness policy (`T_identity`) as an option on the verifier.
- **Out of scope:** verifying against a hub witness offline (deferred, section 2.6 stage 3 of custody).
- **Depends on:** I03, I11; the sync protocol todos of wave 3 if they move the handshake.
- **Done when:** a device syncs with no token configured; a replayed challenge is refused; a command run on the
  device's store reads `actor.person` resolved from local events.
- **Size:** L. **Risk:** high (wire protocol change; all sync clients).

#### I13. Attestations: who recorded this

- **Goal:** a detached signature per submitted chain, stored and verified, outside the content address.
- **Files:** new `src/Attestation.ts`; the four stores (a sidecar keyed by `(event id, key)`, several per event,
  local, recomputed never, carried on the wire); `src/SyncServer.ts` (verify before admission); tests.
- **In scope:** signing a digest over every event id in the submission (finding B-12; the columnar batch's digest
  of ids when storage classes exist); verification against the pairing as the hub knows it at receipt (finding
  B-11); a reader that returns `{ key, pairing }` for an event; rejecting a submission whose attestation fails.
- **Out of scope:** hub witnesses; per-event signatures; signature schemes other than Ed25519.
- **Depends on:** I11, I12.
- **Done when:** the id of every event is unchanged with and without attestations (a test compares); a chain
  submitted over an authenticated session but signed by another key is refused; an event added to a signed
  submission of sibling pings is refused.
- **Size:** L. **Risk:** high.

#### I14. Yielded Auth adapter (pinned beta, the first identity-provider todo of 0.4, DR-48)

- **Goal:** passwords, passkeys, TOTP and OAuth through a provider, with identity facts in this store.
- **Files:** new package `packages/graph-eventstore-auth-yielded`.
- **In scope:** first, tests that answer the three points RouteLab's evaluation left unverified (provisioning in
  the event store's transaction; code sign-in on a provisioned, unverified subject; mounting its routes beside
  the generated `Api`), each recorded in the PR; then: `SubjectProvisioner` → `Principals.ensure`; `AuthenticationAuthority` reading
  `IdentityFacts` (suspension); its lifecycle hooks appending `CredentialAdded`, `IdentifierVerified`,
  `SessionStarted`; its session → `Authenticated` with strength from its assurance.
- **Out of scope:** its organisations (it has none); its OAuth server.
- **Depends on:** I03, I04, I07. No gate: the owner decided to pin one beta and upgrade by hand
  (`decisions/2026-12-identity-and-access.md` item 3, DR-48).
- **Done when:** the example signs in with a password and a passkey through Yielded and runs a command as the
  computed account, on Postgres and SQLite.
- **Size:** L. **Risk:** high (a beta dependency).

#### I15. Emailed code and magic-link sign-in

- **Goal:** a deployment can sign people in with no provider at all.
- **Files:** `packages/graph-eventstore-identity/basic`: `CodeSignIn.ts`, `RateLimit.ts` (a port that fails
  closed, with memory and SQL drivers), `Session.ts` (opaque token, digest in the credential store,
  `Session.cookie()`, `Session.bearer()`), tests.
- **In scope:** request and complete, for codes and links; per-identifier and per-network limits; identical
  replies; cookie flags and a CSRF header; session rotation on sign-in.
- **Out of scope:** passwords, passkeys, TOTP, OAuth (I14 or another provider).
- **Depends on:** I08, I09. **Gate:** the owner's decision that the library carries this (open question 2).
- **Done when:** tests for brute force (attempt limit), enumeration (timing and reply), replay (a consumed
  code), fixation (the token changes at sign-in) pass, and an external review has read the package.
- **Size:** L. **Risk:** high.

#### I16. Sessions as events, and revocation

- **Goal:** the fact of a session in the log where wanted; ending one reaches offline verifiers.
- **Files:** `packages/graph-eventstore-identity`: `SessionStarted`, `SessionEnded`, `EndSession`, `UnpairDevice`,
  the `sessions: "EVENTS" | "STORE_ONLY"` option, tests.
- **In scope:** session events appended by provider adapters; impersonation sessions with `as`; ending every
  other session on password reset; `actingFor` on the resolved actor.
- **Out of scope:** the policy for who may impersonate (authorization, its AC24).
- **Depends on:** I07; I14 or I15 for something that starts sessions.
- **Done when:** an ended session is refused online at once and, on a second store, after the event syncs; an
  impersonated command's actor backlinks name the agent.
- **Size:** M. **Risk:** medium.

#### I17. Laws for identity, and the example

- **Goal:** the properties of this document, checked.
- **Files:** the testing package: `Verify/identity.ts`; `examples/shipping-company/` (section 8).
- **In scope:** N1: no payload in any generated history contains a value minted as a secret (taint the
  generator's secrets and search the stores); N2: `Principals.ensure` converges across replicas; N3: every
  appended actor backlink equals the actor of the command or the session; N4: `IdentityFacts` is
  order-independent and its "as of" answers are monotone except across declared revocations; N5: after
  `eraseAccount`, no store holds an address or a verifier for the account; the example running on the memory
  and SQLite stores.
- **Out of scope:** erasure of application payloads (PD03's law).
- **Depends on:** V01; I09, I11; the authorization laws (A11) for shared generators.
- **Done when:** the five laws run in CI and the example's test tells the story of section 8, including the
  refused scan.
- **Size:** L. **Risk:** medium.

---

## 10. Open questions

> **Decided 2026-12-11** (questions 2, 3, 6 and 7): see
> [`../decisions/2026-12-identity-and-access.md`](../decisions/2026-12-identity-and-access.md). In particular, sync never
> re-authorizes stored events: authorization is at command time, and offline acts needing approval are recorded as
> request events. Step 6 of the example (section 8) is superseded on that point.

1. **Recommended, decision register DR-40.** **Names.** `Authentication`, `Principals`, `CredentialStore`, `Identity`; "principal" for the root event,
   "actor" for the request's value. Is "account" the right word for the default principal, or "subject"
   (Yielded's term)?
2. **Decided (identity-and-access item 2).** **Does the library ship stage 4's basic sign-in (I15)?** It makes single-node self-hosting complete with no
   second service, and it is the first code here that can be wrong in a way that matters. The recommendation is
   yes, limited to codes and links, with an outside review; the alternative is to require a provider always.
3. **Decided (identity-and-access item 3); timing is DR-48.** **The Yielded gate (I14).** Wait for a compatibility promise, or pin a beta in an optional adapter now?
4. **Recommended: the keyed digest by default (DR-41, finding B-22).** **Is the provider's subject id acceptable in a payload**, or should the default be the keyed digest (not
   computable outside the hub, at the cost of a configured key that can never change)?
5. **Recommended (DR-42).** **Sessions as events by default?** Proposed: yes for device sessions, a choice for browser sessions.
6. **Decided (identity-and-access items 1 and 5): no "as of" at the hub; admission instead.** **Identity facts "as of" what, for events recorded offline?** Receipt or occurrence. This is the
   authorization study's open question 6; the answer should be one answer for grants and identity facts. For
   "verified", receipt is the friendlier default (section 8, step 4 would otherwise strand a scan made before
   verification), but the example avoids the case by refusing on the phone.
7. **Decided (identity-and-access item 4); RouteLab's per-tag answer is DR-R2.** **Dropping blanket actor backlinks from observation tags** changes those tags' ids. For RouteLab this is a
   modelling decision per tag, to take before more production data exists.
8. **Recommended: always reissue (DR-43).** **Redisplaying a link** (a sealed secret kept until redemption) or always reissue?
9. **Open (DR-44).** **Where does `Access.digest`'s key live on an actor host**, where several units must compute the same digest?

## 11. Sources and what was not verified

- **Read today in this repository:** the target API sketch, the contract rules, the vocabulary decision, the
  dynamic placement study (lines 495, 632-647, 985), the authorization study as it stood at 1,129 lines, the
  seams note (§0 to §4, §9, §10), the Ditto note (§4.7, §4.8), the rebuild todos (T32 to T35), and
  `SyncRpcMiddleware.ts`, `SyncServer.ts:55-90`, `EventHash.ts:143-168`.
- **Read today in RouteLab (`origin/staging`):** `packages/events/src/events.ts` (the lines cited),
  `packages/auth/src/server.ts:330-600`, `auth-eventstore-integration.ts` (outline), `auth-reconciliation-worker.ts:1-60`,
  and the plans cited, of which `2026-11-01-yielded-auth-evaluation.md` in full and the others by their
  summaries and decisions.
- **Yielded Auth:** the vendored `README.md`, `GLOSSARY.md`, `identity/SubjectProvisioner.ts`, the source layout;
  on `main` today the package list, `SECURITY.md`, `guide/storage.mdx`, `reference/adapters.md` (headings and
  the lines cited); npm dist-tags. Everything else about it is taken from RouteLab's evaluation of 2026-11-01,
  which verified against the vendored commit.
- **better-auth:** `docs/content/docs/plugins/organization.mdx` on `main` (the lines cited); the npm version.
- **Not verified today (memory):** NIST SP 800-63B's levels; Kratos, Keycloak, Auth.js, Supabase, Clerk and
  WorkOS details; Jazz, Keyhive, UCAN, Matrix, Datomic; Lucia's announcement post (only the README was read);
  the API of `effect/crypto`; that Yielded's persistence and the event store can share one Postgres transaction
  (RouteLab's evaluation lists it as unverified too); the count of 273 is of the string `actorAccountCreation`
  in the file, which includes a few comments.
