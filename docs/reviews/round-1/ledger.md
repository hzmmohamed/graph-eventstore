# Review round 1: ledger

Every finding of the three reports (`A-consistency.md`, `B-soundness.md`, `C-gaps.md` in this folder), what was done
with it and where. Verdicts: **applied** (the documents now say what the finding asked, or the option chosen is
named), **partly** (applied with a stated exception), **rejected** (with a reason). "Owner's form" means the
owner's round-1 decision (`../../decisions/2026-12-review-round-1.md`) resolved the finding differently from the
reviewer's proposal, and the documents follow the owner. Paths are relative to `docs/`.

| Reviewer | Applied | Partly | Rejected |
|---|---|---|---|
| A | 34 | 2 | 0 |
| B | 23 | 0 | 0 |
| C | 26 | 2 | 0 |

No finding was rejected outright. Two proposals inside findings were not taken, with reasons in their rows: C-05's
"skip T09's fixes" and A-14's spike prefix `X` (it collides with the design space's axis values).

| Id | Severity | Verdict | Where it changed | Note |
|---|---|---|---|---|
| A-01 | blocker | applied | plans/2026-12-11-rebuild-plan.md (withdrawn table, C06/C07); plans/2026-12-10-rebuild-todos.md C01, C06, C07, C17–C20, V06; architecture/alchemy-integration.md header; architecture/cloudflare.md banner | C01 and C20 withdrawn; C06 the unit store; C07 the unit router under P11/P16; C17→L10, C18→L09; home-rule check dropped from V06; one successor statement in the Alchemy study |
| A-02 | blocker | applied | architecture/authorization.md banner, §5.5, §5.7, §5.8, law:access-9, A06, OQ6; architecture/authentication.md §2.6, §8 step 6, I05, I13; decisions/2026-12-identity-and-access.md items 5–10 | A06 is the receive gate; `authorizeChain` and RECEIPT/OCCURRED removed; admission by authoring class (owner decision 1 of round 1) replaces sync-time authorization; I05's author check is an authentication check |
| A-03 | major | applied | architecture/deployment-design-space.md, architecture/cloudflare.md, evaluation/2026-12-10-alchemy-domain-comparison.md, evaluation/2026-12-10-interface-evaluation.md (banners) | DS-1, DS-3, DS-4, DS-5 and recommendation items 1 and 8 marked superseded |
| A-04 | major | applied | plans/2026-12-10-rebuild-todos.md T35; architecture/module-analysis.md §T35 note; architecture/composable-registries.md R04; plans/2026-12-11-rebuild-plan.md T35, R04 | `Requirement.ts`, `RequirementFailed`, `Requirement.make` |
| A-05 | major | applied | plans/2026-12-10-rebuild-todos.md T33; plans/2026-12-11-rebuild-plan.md T33; vocabulary table | Services declared with `.uses(Tag)`; require/requirement reserved for domain rules |
| A-06 | major | applied | architecture/authentication.md §2.2; architecture/authorization.md §5.2; decisions/2026-12-identity-and-access.md item 6; plans/2026-12-11-rebuild-plan.md T33, I02 | authn §2.2 canonical; service named `Actor`; A02 merged into I02 |
| A-07 | major | applied | architecture/target-api.md §1, §4 | `openedBy: actor("AccountOpened")` declared; an identity module owns `AccountOpened`; the handler no longer reads the actor |
| A-08 | major | applied | architecture/target-api.md §4, §6, §8 | `Access.policy` as its own stage; `Sync.hub({ authenticate, admit, receive })`; `Api.make(…, { access })` |
| A-09 | major | applied | decisions/2026-12-contract-rules.md §1′; architecture/target-api.md §5; architecture/dynamic-placement.md O4, P18; architecture/storage-classes.md K2 | Owner decided rule 1′ (round-1 decision 4); C07's copy-on-refusal dropped |
| A-10 | major | applied | architecture/storage-classes.md banner, §4.4, SC02, SC04 | No domain default; a shared class is a plain value or a per-store override |
| A-11 | major | applied | architecture/storage-classes.md §4.2, SC02, SC04; architecture/target-api.md §1 | Terminal and free are derived; a class requires them and `seal()` refuses otherwise; `traits` dropped |
| A-12 | major | applied | architecture/storage-classes.md §4.11, SC11; architecture/deployment-design-space.md banner (DS-5); plans/2026-12-11-rebuild-plan.md SC11, P14 | Lanes are not a concept; SC11 reduced to a measurement P14 cites |
| A-13 | major | applied | architecture/queries.md §4; architecture/storage-classes.md K5; architecture/dynamic-placement.md P06; plans/2026-12-11-rebuild-plan.md T26 (withdrawn), Q01, P06 | Position family decided once in queries.md (absorbs T26); P06 is a refinement depending on Q01 |
| A-14 | major | applied | decisions/2026-12-domains-and-vocabulary.md (ids section); all studies | SC00–SC11, U01–U03; spikes became `spike-N`, not X1–X8, because the design space already uses X0–X5 as axis values |
| A-15 | major | applied | decisions/2026-12-domains-and-vocabulary.md; architecture/authorization.md; architecture/dynamic-placement.md; architecture/deployment-design-space.md; evaluation/2026-12-10-alchemy-domain-comparison.md | AC01–AC34, `law:access-N`, `law:placement-N`, `exp-N`, `topo-N`, `DS-N`, rule kinds named; also RQ1–RQ12 and BQ1–BQ6 for question ids |
| A-16 | major | applied | plans/2026-12-11-rebuild-plan.md (amendments folded into each card), L09, L10, P16a; plans/2026-12-10-rebuild-todos.md C17, C18; architecture/alchemy-integration.md header, L09, L10; architecture/dynamic-placement.md P16 | Amendments are folded as "Also (Alchemy amendment)" lines under each plan entry |
| A-17 | major | applied | plans/2026-12-11-rebuild-plan.md C19, BL14, L11; architecture/blob-storage.md BL14; architecture/alchemy-integration.md §2.6, L11 | C19 → L05 + L06; BL14 merged into L11; "study pending" replaced by the blob study link |
| A-18 | major | applied | architecture/storage-classes.md ("columnar batch" throughout), SC07; plans/2026-12-11-rebuild-plan.md SC07 | "Frame" now means a feed-protocol message; SC07 depends on P08 and SP01 |
| A-19 | major | applied | architecture/target-api.md change table; architecture/authorization.md §7 table, A02, A05 | T32 (+P09) and T33 |
| A-20 | major | applied | architecture/dynamic-placement.md P03; plans/2026-12-10-rebuild-todos.md V06; plans/2026-12-11-rebuild-plan.md P03 (moved to 0.1), V06 | P03 owns `Footprint`; V06 consumes it |
| A-21 | minor | applied | architecture/target-api.md §1; architecture/storage-classes.md §4.4; architecture/blob-storage.md §4.1, §6.3; vocabulary | `retain: { hot, then }`, `device: { retain }` |
| A-22 | minor | applied | architecture/storage-classes.md K2; architecture/blob-storage.md §4.7 | K2 is about the append; archives move sealed windows later |
| A-23 | minor | applied | architecture/storage-classes.md; architecture/authorization.md; architecture/authentication.md I05; vocabulary | "Terminal tag", derived |
| A-24 | minor | applied | architecture/storage-classes.md (`clusterBy`); architecture/authorization.md §5.2 (`object:` leg); architecture/authentication.md §8 | Placement keeps "anchor" for an id |
| A-25 | minor | applied | vocabulary; plans/2026-12-11-rebuild-plan.md T10 (concatAllScoped → concatAllIndexed), T28 (`syncProgress`) | cone / family / unit; "scope" retired outside "in scope" |
| A-26 | minor | partly | vocabulary; architecture/target-api.md §1 (`agree`); architecture/composable-registries.md banner; architecture/authorization.md §5.5 | Named "path agreement" and the target API's form is canonical; the registries study keeps its measured code shape, with a banner, because it is the code that was type-checked |
| A-27 | minor | applied | plans/2026-12-10-rebuild-todos.md T35, V06; architecture/target-api.md §7; architecture/dynamic-placement.md §7.1; vocabulary | Rule kind renamed `Rule.always`, so T35's grep has no exception |
| A-28 | minor | applied | architecture/target-api.md §5; plans/2026-12-11-rebuild-plan.md T03, T28, T39, C06; plans/2026-12-10-rebuild-todos.md C06 | `Sequenced` with `head`, `Prunable`; sync ports; no `Frontier` capability |
| A-29 | minor | applied | plans/2026-12-11-rebuild-plan.md (every card); plans/2026-12-10-rebuild-todos.md scope-note tables marked folded | Rows appear under their todo as "Also (…)"; the tables stay as record |
| A-30 | minor | applied | decisions/2026-12-identity-and-access.md amendments; decisions/README.md; architecture/authorization.md A01, OQ4; architecture/authentication.md I01; architecture/dynamic-placement.md P01 | A01 and I01 folded into one record; P01 drops the vocabulary item; OQ4 closed |
| A-31 | minor | applied | architecture/authentication.md I02; architecture/authorization.md A02; plans/2026-12-11-rebuild-plan.md I02 | One todo, I02 "Actor value" |
| A-32 | minor | applied | plans/2026-12-11-rebuild-plan.md E01, T29 | E01 owns the cache bound and depends on T08 |
| A-33 | minor | applied | architecture/dynamic-placement.md §6.2, P18; architecture/target-api.md §6; decisions/2026-12-contract-rules.md §1′; evaluation/2026-12-10-interface-evaluation.md §2.9 | One sentence everywhere: ids recomputed; closures and stubs only from an authenticated server source |
| A-34 | minor | applied | architecture/target-api.md §1 | Annotation-only `domain` label is the first cut; modules if R06 lands |
| A-35 | minor | applied | architecture/target-api.md §1 | One documented per-tag slot list; horizon citation fixed to §6 |
| A-36 | minor | partly | architecture/*.md headers and sources | Branch and PR citations replaced by relative paths; the Alchemy study's "read at commit" provenance list is kept on purpose, since it records what was read |
| B-01 | blocker | applied (owner's form) | decisions/2026-12-review-round-1.md item 1; decisions/2026-12-identity-and-access.md item 5; architecture/threat-model.md §3; architecture/authorization.md; plans/2026-12-11-rebuild-plan.md SEC02, I05 | Resolved by the owner's authoring classes, not B's proposal to re-evaluate `append` permissions on receipt: `hub`-class tags (grants, admin acts) cannot come from a device; device acts are admitted by class, author and standing |
| B-02 | blocker | applied | architecture/authorization.md §4.4, A07; architecture/dynamic-placement.md §4.3; architecture/storage-classes.md §4.3, SC08; architecture/threat-model.md row 3; plans/2026-12-11-rebuild-plan.md T50 | Negating events derived and never pruned or evicted while their target is held; tombstone row in the index; the law |
| B-03 | blocker | applied (owner's form) | decisions/2026-12-review-round-1.md item 2; spec/event-id.md §4; architecture/personal-data.md; plans/2026-12-11-rebuild-plan.md ID01, ID02, PD01–PD04 | Commitments reserved in id format v1 before 0.1; implementation in 0.4 |
| B-04 | major | applied | architecture/authorization.md §5.6, A13; architecture/personal-data.md §4 | Field visibility only on personal fields; the lint refuses field rules on plain fields |
| B-05 | major | applied | architecture/blob-storage.md §8.1, BL05, BL09; architecture/threat-model.md row 6 | Proof of possession: staged by the actor or readable through an existing event; stager recorded |
| B-06 | major | applied | architecture/dynamic-placement.md §3.6, P05, P06 | Frontiers of newly watched keys start at the activation position; contexts need the replica past it |
| B-07 | major | applied | architecture/dynamic-placement.md §3.5, P02; architecture/evolution.md §2 rule 6 | Keys from the decoded payload at the latest revision; a touching revision is a shape-version bump |
| B-08 | major | applied | architecture/queries.md §4; architecture/dynamic-placement.md §4.5, P09 | Wait by position with watermarks; holding the id is a fast path |
| B-09 | major | applied | plans/2026-12-11-rebuild-plan.md T36a, V04; architecture/queries.md §1 | Checked in code (`projector/Intent.ts:66-69`); shadow rows and minimum-stamp insert-only columns; the creating-event rule decides "by construction" |
| B-10 | major | applied | architecture/queries.md §1; architecture/target-api.md §2–3; architecture/dynamic-placement.md §2; decisions/README.md DR-06; plans/2026-12-11-rebuild-plan.md T22, T23, P02 | Role paths (`via`), `anyRole`; conflict keys `(tag, role path, anchor)`; owner confirmation pending as DR-06 |
| B-11 | major | applied | architecture/authentication.md §2.6, I11, I13; architecture/authorization.md §5.8, A14; architecture/threat-model.md row 4, §5 | Pairing and grants judged at receipt; after unpairing only events at or below the last acknowledged head |
| B-12 | major | applied | architecture/authentication.md §2.6, I13; architecture/threat-model.md row 5 | Signature over a digest of every id in the submission; several attestations per event |
| B-13 | major | applied | architecture/operations.md §1; architecture/storage-classes.md §4.3, SC08; plans/2026-12-11-rebuild-plan.md T51 | Backup-safe watermark; re-offer after a restore; a restore test |
| B-14 | major | applied | architecture/authorization.md §5.5; decisions/2026-12-identity-and-access.md item 8; architecture/queries.md §5; plans/2026-12-11-rebuild-plan.md T34, A05 | Bound is the context's age; `maxContextAge`; `resolve` reader narrowed to immutable reads |
| B-15 | major | applied | spec/event-id.md §5; decisions/README.md DR-05; plans/2026-12-11-rebuild-plan.md ID03 | Identity modes `content` / `occurrence` with a nonce, lint for unmarked observations |
| B-16 | major | applied | plans/2026-12-11-rebuild-plan.md T04, R05; architecture/composable-registries.md R05 and banner | Harness extended with realistic payloads and the rebuild's type features, a budget and fallbacks |
| B-17 | minor | applied | plans/2026-12-11-rebuild-plan.md V02, V03; plans/2026-12-10-rebuild-todos.md V03 | Each law states exhaustive / sampled / reduced; the report prints "sampled k of N" |
| B-18 | minor | applied | architecture/authorization.md §5.5, A05; decisions/2026-12-identity-and-access.md item 7; architecture/threat-model.md row 13 | Run-time removal of `Actor` and a lint; the type constraint is documentation |
| B-19 | minor | applied | architecture/dynamic-placement.md P07; architecture/authorization.md §4.5; architecture/threat-model.md row 11 | Digests detect faults, not attacks; LtHash or id listing where authorization relies on completeness |
| B-20 | minor | applied | spec/event-id.md §3, §8; decisions/README.md DR-04; plans/2026-12-11-rebuild-plan.md ID02 | JCS, NFC on encode, NUL and lone surrogates refused, test vectors; existing ids unchanged (audited by RL02) |
| B-21 | minor | applied | architecture/storage-classes.md §5.2, SC03 | Two presence bits or a refusal; tests generate null and absent |
| B-22 | minor | applied | architecture/authentication.md §4.2, I04; decisions/README.md DR-41 | Keyed digest by default; `PrincipalAliased` for a change of provider |
| B-23 | minor | applied | architecture/authorization.md §5.5, A05; architecture/threat-model.md row 8; decisions/README.md DR-46 | Targets authorized before existence; unreadable answered as missing; re-append by a non-reader answered as fresh |
| C-01 | blocker | partly | plans/2026-12-11-rebuild-plan.md; plans/2026-12-10-rebuild-todos.md banner; study todo sections point to the plan | One plan with every todo, stable ids, milestones and per-milestone graphs, amendments folded. Not done here: the `scripts/plan-graph.ts` checker (this is a documents-only pass; it is part of M00's upkeep). The dangling-id and cycle check was run once by the generator: no dangling id, no cycle |
| C-02 | blocker | applied | architecture/queries.md; plans/2026-12-11-rebuild-plan.md Q01–Q09 | One position family (absorbs T26); Q01 is the acceptance of the written design |
| C-03 | blocker | applied | plans/routelab-migration.md; plans/2026-12-11-rebuild-plan.md RL01–RL09 | Canary, read-only audit, seven checkpoints; T06, T07, T18, T36b depend on RL02 |
| C-04 | blocker | applied | decisions/README.md | Every buried decision has a DR id (T22→DR-01, T25→DR-02, T30→DR-03, T36→DR-30, T44→DR-25, T45→DR-31, T47→DR-12, S01→DR-10, O4 decided) |
| C-05 | major | partly | architecture/release.md §1; plans/2026-12-11-rebuild-plan.md (milestones, T17, T20, T29, T43 notes, T41/T42 merged into T44a) | 0.1 defined by the owner; no aliases before 0.1. Rejected: marking T09's fixes "skip if C04 rewrites first", because the SQLite store ships in 0.1 and C04 is 0.3 |
| C-06 | major | applied | architecture/evolution.md §2; plans/2026-12-11-rebuild-plan.md EV01–EV03 | Superset rule, unknown-tag retention, no forward decoding, deprecated tags from old devices, command and query versions |
| C-07 | major | applied | architecture/evolution.md §3; plans/2026-12-11-rebuild-plan.md SP01 | The normative spec itself is SP01's deliverable (0.2) |
| C-08 | major | applied | architecture/evolution.md §4; plans/2026-12-11-rebuild-plan.md MG01 (0.1), MG02 (0.2) | Never drain before upgrade |
| C-09 | major | applied | architecture/evolution.md §5; plans/2026-12-11-rebuild-plan.md RW01, RW02 | Alias table; law over registered queries |
| C-10 | major | applied (owner's form) | architecture/personal-data.md; spec/event-id.md §4; plans/2026-12-11-rebuild-plan.md PD01–PD04 | As decided by the owner (round-1 decision 2) |
| C-11 | major | applied | architecture/threat-model.md; plans/2026-12-11-rebuild-plan.md SEC01–SEC03 | Admission separated from authorization; budgets; tenancy law |
| C-12 | major | applied | architecture/threat-model.md §5; plans/2026-12-11-rebuild-plan.md TM01, TM02 | Claimed vs recorded time; 5-minute future skew (DR-23) |
| C-13 | major | applied | architecture/operations.md §3; plans/2026-12-11-rebuild-plan.md ER01 | Catalogue columns and default wire mapping |
| C-14 | major | applied | architecture/queries.md §8; plans/2026-12-11-rebuild-plan.md RX01–RX03 | Milestone 0.3, not 0.2 as proposed: reactions need a durable cursor and a host, which come with the serverless work |
| C-15 | major | applied | architecture/queries.md §9; plans/2026-12-11-rebuild-plan.md UI01, UI02 | Milestone 0.2 (offline answers matter with phones), not 0.1 |
| C-16 | major | applied | architecture/release.md §5–6; plans/2026-12-11-rebuild-plan.md DOC01–DOC04, DX01 | Includes the install-to-deployed path |
| C-17 | major | applied | architecture/operations.md §4; plans/2026-12-11-rebuild-plan.md PF01 | Runs before T18 and after T27 |
| C-18 | major | applied | architecture/release.md §2–4; plans/2026-12-11-rebuild-plan.md REL01–REL03 | Name reservation needs the owner (DR-12) |
| C-19 | major | applied | plans/2026-12-11-rebuild-plan.md | T27a–d, C10a/b, P16a, T36a/b, T44a/b, T48a, L05a/b; T03 capped; V08 snapshot done-when; U01 takes queries; C07 split noted (later) |
| C-20 | major | applied | plans/routelab-migration.md §5; plans/2026-12-11-rebuild-plan.md Q08 | Byte-compatible tables; imperative projectors stay on legacy |
| C-21 | major | applied | spec/event-id.md; plans/2026-12-11-rebuild-plan.md ID01 | Before 0.1, with the erasure decision |
| C-22 | minor | applied | spec/event-id.md §5; decisions/README.md DR-05 | Same mechanism as B-15 |
| C-23 | minor | applied | architecture/queries.md §7; architecture/operations.md §2; plans/2026-12-11-rebuild-plan.md Q09 | Span and metric conventions |
| C-24 | minor | applied | architecture/operations.md §1; plans/2026-12-11-rebuild-plan.md BK01, C14 | One segment format shared with C14 |
| C-25 | minor | applied | architecture/operations.md §5; architecture/release.md §3 | One CI job per runtime row |
| C-26 | minor | applied | architecture/operations.md §6; plans/2026-12-11-rebuild-plan.md DOC04 |  |
| C-27 | minor | applied | plans/2026-12-11-rebuild-plan.md milestones; decisions/README.md DR-32 | Placement, storage classes, blobs later on evidence; one object-host path (DS-8 → DR-32) |
| C-28 | minor | applied | plans/2026-12-11-rebuild-plan.md | `module-restructure.html` linked; T44a updates it |
