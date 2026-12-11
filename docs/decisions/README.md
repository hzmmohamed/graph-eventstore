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

## Open

Status is **recommended** when the design documents already follow the recommendation and only the owner's
confirmation is missing, and **open** when nothing is assumed.

### Before or during 0.1

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-01 | Does `Filter.not` ship in the first cut? | No. Absence is a query answer (`Fold.count` is 0), which every store can evaluate; `not` waits for a store that needs it | recommended | T22 |
| DR-02 | Predicate semantics for null, a missing field, numeric strings and dates | A missing field equals `null`; comparisons with `null` do not match (SQL's unknown collapses to "no match" in all three engines); no numeric-string coercion; dates compare as their encoded ISO strings | recommended | T25 |
| DR-03 | The typed-store form | `EventStore.for(registry)`, chosen against T04's numbers | open until T04 | T30 |
| DR-04 | The id format: JCS canonical form (RFC 8785), NFC strings, NUL and lone surrogates refused, whole-millisecond time, personal fields as commitments, identity modes | As written in `docs/spec/event-id.md` | recommended | ID01, ID02, ID03, every store |
| DR-05 | Identity mode per tag: `content` or `occurrence` | `content` for tags with an actor backlink; `occurrence` (a nonce in the preimage) required by lint for tags with neither an actor backlink nor a declared natural key | recommended | ID03 |
| DR-06 | Role paths in lineage: `tracesTo(x, { via: "courier" })`, path-free lineage written `anyRole` | Adopt; a leaf must name a path when its target tag is reachable from the leaf's tag by more than one backlink path, and conflict keys become `(tag, role path, anchor)` | **decided 2026-12-11: adopt** | T22, T23, Q04, P02 |
| DR-07 | Accept the query design (`docs/architecture/queries.md`), which also settles positions (todo T26 folded in) | Accept | recommended | Q02 onward, T27 |
| DR-08 | Accept the personal-data design (`docs/architecture/personal-data.md`) | Accept | recommended | ID02, PD02 onward |
| DR-09 | The deployment boundary: ports and a manifest, never Alchemy in the core (todo L01) | Accept as written in `docs/architecture/alchemy-integration.md` §4.1 | recommended | L02 onward |
| DR-10 | What the surfaces expose by default, and how refusals map onto HTTP status codes | Nothing is exposed by default; status codes come from the error catalogue (`docs/architecture/operations.md` §3) | recommended | U01 |
| DR-11 | Release policy: 0.x semantics, changesets, npm provenance, supported runtimes, peer ranges (`docs/architecture/release.md`) | Accept | recommended | REL01–REL03 |
| DR-12 | The LICENSE holder, and reserving the package names on npm | MIT, copyright held by Hazem Fahmi (the owner, personally); npm names reserved by the owner from their account | **decided 2026-12-11** (names still to reserve) | T47, REL02 |
| DR-13 | How RouteLab consumes the library until 0.1 is on npm | A git dependency pinned to a tag; the canary fixture in this repository (RL01) | recommended | RL01 |
| DR-14 | Accept the error catalogue's shape (`operations.md` §3) | Accept | recommended | ER01, U01 |

### 0.2 (sync and phones)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-20 | Evolution and skew rules (`docs/architecture/evolution.md` §2): the hub's registry is a superset of every device's; devices keep unknown tags encoded; a deprecated tag from a device whose registry predates the deprecation is accepted | Accept | recommended | EV02, EV03 |
| DR-21 | Sync protocol versioning: the hub supports the current and the previous protocol version | Accept (`evolution.md` §3) | recommended | SP01 |
| DR-22 | The threat model and admission budgets (`docs/architecture/threat-model.md`) | Accept, with the budgets as options whose defaults are stated there | recommended | SEC02 |
| DR-23 | Time policy: claimed versus recorded time; maximum future skew accepted at the hub | Accept, with a default of 5 minutes ahead of hub time (`threat-model.md` §5) | recommended | TM01, TM02 |
| DR-24 | History rewrites keep old ids resolvable as aliases (`evolution.md` §5) | Accept | recommended | RW02 |
| DR-25 | Field names of sync wire changes: `deviceId` → `origin`, push selectors as data, neutral header names | As written in T44 | recommended | T44b |

### 0.3 (materialisation and serverless)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-30 | The stored tombstone shape for declared projections | A nullable `__deleted` stamp column hidden by a view | recommended | T36b |
| DR-31 | Keep or drop `effect-wide-event` | Drop it for spans if its licence is not MIT-compatible; check first | open | T45 |
| DR-32 | The first object-host path (deployment decision DS-8) | SQLite in Durable Objects (C02–C06, L09); the host-neutral `ObjectHost` path (L10) waits for placement | recommended | C02 onward, L09 |
| DR-33 | Reactions: what is offered (`queries.md` §8) | Reactions by content idempotence and time-bucket schedules; no sagas with compensation | recommended | RX02 |

### 0.4 (identity, access and personal data)

| Id | Question | Recommendation | Status | Blocks |
|---|---|---|---|---|
| DR-40 | Authentication names: `Authentication`, `Principals`, `CredentialStore`, `Identity`; "account" for the default principal (authentication OQ1) | Accept | recommended | I02 |
| DR-41 | Computed principal ids use the keyed digest by default (`HMAC(deploymentKey, issuer ‖ subject)`), with `PrincipalAliased` to link a later provider (authentication OQ4, finding B-22) | Accept | recommended | I04 |
| DR-42 | Sessions as events by default: yes for device sessions, a choice for browser sessions (OQ5) | Accept | recommended | I16 |
| DR-43 | Redisplaying an invitation link, or always reissue (OQ8) | Always reissue | recommended | I09 |
| DR-44 | Where the digest key lives when several units compute digests (OQ9) | In the deployment's secret store, read by every unit; rotating it is a rewrite of identifier claims | open | I08 |
| DR-45 | Authorization names (`Access`, "standing"); relation index in the store (OQ1, OQ2) | `Access`; "standing"; the index lives in the store | recommended | A03 |
| DR-46 | Masking a refused target as not found (OQ3, finding B-23) | `NotFound` whenever the actor cannot read the target, checked before existence; `Forbidden` only when they can read it but not act | recommended | A05, A09 |
| DR-47 | Pinned authorization: unpinned by default (OQ5) | Accept, with `maxContextAge` as the bound (identity-and-access item 8) | recommended | A05 |
| DR-48 | When the Yielded adapter is built. Identity decision 3 says "now"; review-round decision 3 puts identity in 0.4 | First todo of 0.4, pinned to the beta current then | **decided 2026-12-11: first in 0.4** | I14 |

### Later, on evidence

| Id | Question | Recorded in | Blocks |
|---|---|---|---|
| DR-60 | Placement: the decision and vocabulary (`dynamic-placement.md` §12.1, O1, O3, O5, O12, O15; O4 is answered by rule 1′) | todo P01 | P02 onward |
| DR-61 | The storage-class contract (`storage-classes.md` §4.2 and SC02's list) | todo SC02 | SC03 onward |
| DR-62 | Blob rules and BQ1–BQ6 (`blob-storage.md` §11.1) | todo BL01 | every BL todo |
| DR-63 | Nested groups, standing tokens, roles as events (boxed notes A16–A18) | those todos | — |

## RouteLab's own decisions

Not the library's, listed so the migration plan (`docs/plans/routelab-migration.md`) can cite them.

| Id | Question | Where |
|---|---|---|
| DR-R1 | How `DataCollection` is modelled (domains decision, last paragraph) | RouteLab's domain map |
| DR-R2 | Per tag: keep or drop actor backlinks on observations (identity decision 4), before more production data exists | RouteLab; informed by the production audit RL02 |
| DR-R3 | Which plain personal fields RouteLab rewrites into personal fields, and when (needs RW02 and PD02) | `routelab-migration.md` |
