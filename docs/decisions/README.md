# Decision register

Every decision the design needs from the owner, in one place (review round 1, finding C-04). A todo that needs a
decision names its id here instead of saying "decide", "choose" or "owner". Ids are `DR-<n>` and are never
reused. A decision moves to **decided** with a date and a link to where it is recorded; the record files in this
folder hold the text.

Each milestone of `docs/plans/2026-12-11-rebuild-plan.md` starts with one owner session that clears the open
decisions listed for it.

## Decided

| Id | Decision | Recorded in | Date |
|---|---|---|---|
| DR-A | The four store contract rules (missing parent refused; opaque positions; explicit filter combinators; SQLite decodes) | `2026-12-contract-rules.md` | 2026-12-10 |
| DR-B | `Filter.tag("A", "B")` means any of the tags with the same narrowing | `2026-12-contract-rules.md` rule 3 | 2026-12-11 |
| DR-C | `group` → `domain`; modules hide nothing; acyclic module graph; command invariants are "requirements" | `2026-12-domains-and-vocabulary.md` | 2026-12-11 |
| DR-D | Authorization at command time, events are facts; basic sign-in limited to codes and links; Yielded adapter pinned to one beta; actor backlinks role-named and only on acts | `2026-12-identity-and-access.md` items 1–4 | 2026-12-11 |
| DR-E | Authoring classes per tag | `2026-12-review-round-1.md` item 1; `2026-12-identity-and-access.md` item 5 | 2026-12-11 |
| DR-F | Erasure by salted commitments; the id spec and the design before 0.1 | `2026-12-review-round-1.md` item 2; `docs/spec/event-id.md`; `docs/architecture/personal-data.md` | 2026-12-11 |
| DR-G | Release 0.1 is "the case, on one machine"; milestones 0.2 sync and phones, 0.3 materialisation and serverless, 0.4 identity, access and personal data, then the rest on evidence | `2026-12-review-round-1.md` item 3 | 2026-12-11 |
| DR-H | Contract rule 1′: copies may hold stubs and known ids; `BeyondHorizon` | `2026-12-review-round-1.md` item 4; `2026-12-contract-rules.md` §1′ | 2026-12-11 |
| DR-I | One vocabulary; the id rule for numbered things | `2026-12-domains-and-vocabulary.md` | 2026-12-11 |
| DR-06 | Role paths in lineage: `tracesTo(x, { via })`, path-free lineage written `anyRole`; a leaf names a path when its target is reachable by more than one; conflict keys are `(tag, role path, anchor)` | this register (owner, adopted as recommended); `docs/architecture/queries.md` §1 | 2026-12-11 |
| DR-12 | MIT licence, copyright held by Hazem Fahmi personally; npm names reserved by the owner from their account (the reservation itself is owner action OA-2) | this register | 2026-12-11 |
| DR-13 | **Withdrawn.** RouteLab keeps its own copy of the package in its monorepo until the migration milestone; it takes no git dependency on this repository and this repository holds no canary of it | `2026-12-review-round-2.md` item 1 | 2026-12-11 |
| DR-15 | Today's code with a later successor. The **key-value store** leaves the build in 0.1 (todo KV00) and is rebuilt on the 0.1 contract in 0.2 (T31): carrying it through every 0.1 store change would cost a fourth store in each of T18–T29 for code 0.2 reshapes, and no 0.1 promise needs it. **Sync, the replicator, the push scheduler, leases and the relational and in-memory projectors** stay in the source tree through 0.1, compiled and tested but outside every published entry point (T43); a 0.1 change moves or re-types them only as far as compiling needs, never redesigns them (no sync-port redesign in T28); 0.2 replaces sync (T12–T14, T44b) and 0.3 the projector runtime (T36a–T45), deleting what has no successor. No compatibility is kept and nothing goes into private packages | `2026-12-review-round-2.md` item 1 (owner); the key-value part decided on its merits as the owner asked | 2026-12-11 |
| DR-16 | `alchemy` (and `@alchemy.run/domain` for DOC02) is a dev dependency of the Alchemy integration package and the example; a peer of the Alchemy package only | `2026-12-review-round-2.md` item 3 | 2026-12-11 |
| DR-17 | RouteLab's domain stays out of this repository: tests use the synthetic shipping-company model (`docs/architecture/target-api.md`); any canary against RouteLab runs in RouteLab's repository | `2026-12-review-round-2.md` item 2 | 2026-12-11 |
| DR-18 | The 0.1 deploy runs on the owner's personal Cloudflare and Neon accounts; credentials come from the owner through a secret prompt into GitHub secrets, never into the repository or a chat | `2026-12-review-round-2.md` item 3 | 2026-12-11 |
| DR-26 | Admission judges an act's standing as of the device's last acknowledged sync; events outside it are quarantined, never dropped, until an authorized hub command accepts or rejects them (catalogue item AC32 holds) | `2026-12-review-round-2.md` item 4; `2026-12-identity-and-access.md` item 11 | 2026-12-11 |
| DR-48 | The Yielded adapter is the first identity-provider todo of 0.4 (I14 after I04 and I07, its only predecessors), pinned to the beta current then; no spike gate | this register; `2026-12-review-round-2.md` | 2026-12-11 |
| DR-65 | The registry is one literal grouped by domain (`Registry.define`); no `.add` chain, no `.seal()`; evolution and path agreements are methods on its result | `2026-12-api-ergonomics.md` study §2 | 2026-12-12 |
| DR-66 | The identity slot is `oneFactPer`, required on every tag and checked in the type; the `seal()` lint goes; "identity mode" stays the spec's term | `2026-12-api-ergonomics.md` study §2.4 | 2026-12-12 |
| DR-67 | `Command.record(tag, …)`: a command derived from a fact, named by the event's tag, under `/commands` and an ordinary MCP tool | `2026-12-api-ergonomics.md` study §3 | 2026-12-12 |
| DR-68 | One definition object (`Command.make(name, { … })`) replaces the command builder chain before 0.1; no second way | `2026-12-api-ergonomics.md` study §1.2 | 2026-12-12 |
| DR-69 | Requirements bound by `requires: (input) => [R.for({ … })]`, the list read once with a stand-in input | `2026-12-api-ergonomics.md` study §1.3 | 2026-12-12 |
| DR-70 | Renames in 0.1: `underMerge: "holds" \| "needsCoordination"`, `agree` for `commutes`, `events:` for `registry:` in `Model.make`, `Memory.layer` and its siblings | `2026-12-api-ergonomics.md` study §1.5, §1.6, §6 | 2026-12-12 |
| DR-71 | The root entry point holds what a model author uses (about 40 names); the store contract moves to `graph-eventstore/store` | `2026-12-api-ergonomics.md` study §5.5 | 2026-12-12 |
| DR-72 | The batch AE02–AE11 lands before the getting-started guide and the template (PR98, PR99); AE01 first | `2026-12-api-ergonomics.md` study §7 | 2026-12-12 |
| DR-73 | Zooming in has two levels; `{ answers }` after 0.1 (AE12); a design note for backlinks required of new events in 0.2 (AE13) | `2026-12-api-ergonomics.md` study §4 | 2026-12-12 |

## Owner actions

Not decisions, but nothing can proceed past them without the owner.

| Id | Action | Gates |
|---|---|---|
| OA-1 | Branch protection on `main`: pull requests only, required checks from the readiness todo's CI, linear history | the first implementation PR after RD01 |
| OA-2 | Reserve the npm names of `docs/architecture/release.md` §4, including `create-graph-eventstore` (DR-12) | REL02, REL03 |
| OA-3 | npm trusted publishing (or a token) for provenance | REL03 |
| OA-4 | Cloudflare account id and API token, and the Neon API key, through a secret prompt into GitHub secrets (DR-18) | DEP01 |
| OA-5 | Merge `plan/integration` into `main` after review round 2, before the first implementation thread (R2C-02) | RD01 |

## Open

Status is **recommended** when the design documents already follow the recommendation and only the owner's
confirmation is missing, and **open** when nothing is assumed.

### Before or during 0.1

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-01 | Does `Filter.not` ship in the first cut? | No. Absence is a query answer (`Fold.count` is 0), which every store can evaluate; `not` waits for a store that needs it | **decided 2026-12-11** (owner accepted) | T22 |
| DR-02 | Predicate semantics for null, a missing field, numeric strings and dates | A missing field equals `null`; comparisons with `null` do not match (SQL's unknown collapses to "no match" in all three engines); no numeric-string coercion; dates compare as their encoded ISO strings | **decided 2026-12-11** (owner accepted) | T25 |
| DR-03 | The typed-store form | `EventStore.for(registry)`, chosen against T04's numbers | **decided 2026-12-11** (owner accepted; T04's numbers confirm) | T30 |
| DR-04 | The id format: JCS canonical form (RFC 8785), NFC strings, NUL and lone surrogates refused, whole-millisecond time, personal fields as commitments, identity modes; **amended in round 2**: salts and occurrence nonces derived from a per-command seed (`spec/event-id.md` §4.1), the payload revision recorded as `rev` outside the preimage (§2), receivers check canonical form (§6), the encodings of recommended schemas pinned by vectors | As written in `docs/spec/event-id.md` | **decided 2026-12-11** (owner accepted) | ID01, ID02, ID03, every store |
| DR-05 | Identity mode per tag: one slot, `identity: "content" \| "content-per-run" \| "occurrence" \| { key: [...] }` | `content` for tags with an actor backlink; `occurrence` required by lint for tags with neither an actor backlink nor a natural key; a tag with a personal field declares a key over non-personal fields or acknowledges per-run identity (`content-per-run`); events emitted by reactions derive their nonce from the trigger (spec §5) | **decided 2026-12-11** (owner accepted) | ID03 |
| DR-07 | Accept the query design (`docs/architecture/queries.md`), which also settles positions (todo T26 folded in); until positions land (T27a), `Answer.frontier` and the commit token carry the store head as a `Sequenced` value | Accept | **decided 2026-12-11** (owner accepted) | Q02 onward, T27a |
| DR-08 | Accept the personal-data design (`docs/architecture/personal-data.md`, as amended in round 2: erasure ledger, separate key-store database, writer data keys wrapped to the hub, opaque `Personal<A>`) | Accept | **decided 2026-12-11** (owner accepted) | ID02, PD02 onward |
| DR-09 | The deployment boundary: ports and a manifest, never Alchemy in the core (todo L01) | Accept as written in `docs/architecture/alchemy-integration.md` §4.1 | **decided 2026-12-11** (owner accepted); recorded in [`2026-12-deployment-boundary.md`](2026-12-deployment-boundary.md) | L02 onward |
| DR-10 | What the surfaces expose by default, and how refusals map onto HTTP status codes | Nothing is exposed by default; status codes come from the error catalogue (`docs/architecture/operations.md` §3) | **decided 2026-12-11** (owner accepted) | U01 |
| DR-11 | Release policy: 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges (`docs/architecture/release.md`) | Accept | **decided 2026-12-11** (owner accepted) | REL01–REL03 |
| DR-14 | Accept the error catalogue's shape (`operations.md` §3) | Accept | **decided 2026-12-11** (owner accepted) | ER01, U01 |
| DR-19 | The Workers ↔ Postgres driver for the 0.1 deploy: Neon's serverless driver or Hyperdrive. Decided inside the deploy todo DEP01, with round trips measured | Hyperdrive: `@effect/sql-pg` runs unchanged over the Workers TCP socket, C13 already plans it, and Neon's driver would need a shim under `SqlClient` | **decided 2026-12-11** (owner accepted) | L05a, DEP01 |
| DR-29 | What `Actor` is in 0.1 (finding R2C-15) | A `Context.Service` whose value type the application declares (`Actor.Service<A>()`); the pipeline only provides and removes it. I02 (0.2) gives the library's own value, and the application type becomes a field of it | **decided 2026-12-11** (owner accepted) | T33 |

### 0.2 (sync and phones)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-20 | Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; devices keep unknown tags and newer revisions encoded (by the recorded `rev`); a deprecated tag from a device whose hub-recorded fingerprint predates the deprecation is accepted | Accept | recommended | EV02, EV03 |
| DR-21 | Sync protocol versioning: the hub supports the current and the previous protocol version | Accept (`evolution.md` §3) | recommended | SP01 |
| DR-22 | The threat model and admission budgets (`docs/architecture/threat-model.md`, as amended in round 2) | Accept, with the budgets as options whose defaults are stated there | recommended | SEC02 |
| DR-23 | Time policy: claimed versus recorded time; an event more than 5 minutes ahead of hub time is **quarantined** (`ClockAhead`) until the hub's clock passes it or a hub command accepts it, never refused | Accept (`threat-model.md` §5) | recommended | TM01, TM02 |
| DR-24 | History rewrites keep old ids resolvable as aliases (`evolution.md` §5); rewrites derive salts deterministically from a rewrite key | Accept | recommended | RW02 |
| DR-25 | Field names of sync wire changes: `deviceId` → `origin`, push selectors as data, neutral header names | As written in T44 | recommended | T44b |
| DR-27 | The actor value, the `Authentication` port, actor-marked backlinks and the bearer-token adapter (I02, I03, I05, I06) move from 0.4 to 0.2, because admission needs an authenticated author (finding R2A-03). 0.2 publishes `-auth-oidc` | Accept | **decided 2026-12-11** (owner accepted) | I02, I03, I05, I06 |
| DR-40 | Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1). Moved from 0.4 (R2A-11) | Accept | recommended | I02 |

### 0.3 (materialisation and serverless)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-30 | The stored tombstone shape for declared projections | A nullable `__deleted` stamp column hidden by a view | recommended | T36b |
| DR-31 | Keep or drop `effect-wide-event` | Drop it for spans if its licence is not MIT-compatible; check first | open | T45 |
| DR-32 | The first object-host path (deployment decision DS-8) | SQLite in Durable Objects (C02–C06, L09); the host-neutral `ObjectHost` path (L10) waits for placement | recommended | C02 onward, L09 |
| DR-33 | Reactions: what is offered (`queries.md` §8) | Reactions by content idempotence and time-bucket schedules; no sagas with compensation. Exactly-once holds only under the derived-nonce and derived-salt rules (`spec/event-id.md` §4.1, §5) and with time buckets declared by natural key | recommended | RX02 |
| DR-34 | Installing Cloudflare's test tooling (`wrangler`, Miniflare, `@cloudflare/vitest-pool-workers`) as dev dependencies (R2C-14) | Accept, pinned, dev only | recommended | C12 |

### 0.4 (identity, access and personal data)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-41 | Computed principal ids use the keyed digest by default (`HMAC(deploymentKey, issuer ‖ subject)`), with `PrincipalAliased` to link a later provider (authentication OQ4, finding B-22) | Accept | recommended | I04 |
| DR-42 | Sessions as events by default: yes for device sessions, a choice for browser sessions (OQ5) | Accept | recommended | I16 |
| DR-43 | Redisplaying an invitation link, or always reissue (OQ8) | Always reissue | recommended | I09 |
| DR-44 | Where the digest key lives when several units compute digests (OQ9) | In the deployment's secret store, read by every unit; rotating it is a rewrite of identifier claims | open | I08 |
| DR-45 | Authorization names (`Access`, "standing"); relation index in the store (OQ1, OQ2) | `Access`; "standing"; the index lives in the store | recommended | A03 |
| DR-46 | Masking a refused target as not found (OQ3, finding B-23) | `NotFound` whenever the actor cannot read the target, checked before existence; `Forbidden` only when they can read it but not act | recommended | A05, A09 |
| DR-47 | Pinned authorization: unpinned by default (OQ5) | Accept, with `maxContextAge` as the bound (identity-and-access item 8) | recommended | A05 |
| DR-49 | The AEAD cipher for sidecars (`personal-data.md` §5) | XChaCha20-Poly1305 if `effect/crypto` offers it on every supported host, else AES-256-GCM; PD02 checks before choosing | recommended | PD02 |

### Later, on evidence

| Id | Question | Recorded in | Blocks |
|---|---|---|---|
| DR-28 | Confirm the round-2 amendment of rule 1′: three levels (body, stub with closure and paths, known id), re-hashable stubs, body-after-stub checks, `BeyondHorizon` for queries selecting a stubbed tag | `2026-12-contract-rules.md` §1′ amendment | **decided 2026-12-11** (owner accepted) · P18 |
| DR-64 | `z3-solver` as a dev dependency for the prover spike (R2C-14) | Accept for the spike's branch only; dropped if V10 finds the prover cannot read a fold | todo V10 | V10 |
| DR-60 | Placement: the decision and vocabulary (`dynamic-placement.md` §12.1, O1, O3, O5, O12, O15; O4 is answered by rule 1′) | todo P01 | P02 onward |
| DR-61 | The storage-class contract (`storage-classes.md` §4.2 and SC02's list) | todo SC02 | SC03 onward |
| DR-62 | Blob rules and BQ1–BQ6 (`blob-storage.md` §11.1) | todo BL01 | every BL todo |
| DR-63 | Nested groups, standing tokens, roles as events (boxed notes A16–A18) | those todos | — |

## RouteLab's own decisions

Not the library's, listed so the migration plan (`docs/plans/routelab-migration.md`, the plan of the final "RouteLab migration" milestone) can cite them. None of them gates a library milestone (`2026-12-review-round-2.md` item 1).

| Id | Question | Where |
|---|---|---|
| DR-R1 | How `DataCollection` is modelled (domains decision, last paragraph) | RouteLab's domain map |
| DR-R2 | Per tag: keep or drop actor backlinks on observations (identity decision 4), before more production data exists | RouteLab; informed by the production audit RL02, run in the migration milestone |
| DR-R3 | Which plain personal fields RouteLab rewrites into personal fields, and when (needs RW02 and PD02) | `routelab-migration.md` |
