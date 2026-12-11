# Review round 2: ledger

Every finding of the three reports in this folder (`A-fixes-and-consistency.md`, `B-soundness.md`,
`C-executability.md`), what was done with it and where. Verdicts: **applied** (the documents now say what the
finding asked, or the option chosen is named), **partly** (applied with a stated exception), **rejected** (with a
reason). The owner's round-2 decisions (`../../decisions/2026-12-review-round-2.md`) override the reports: where they
resolved a finding differently from the reviewer's proposal, the row says so and the documents follow the owner.
Paths are relative to `docs/`.

| Reviewer | Findings | Applied | Partly | Rejected |
|---|---|---|---|---|
| A | 33 | 32 | 1 | 0 |
| B | 16 | 16 | 0 | 0 |
| C | 28 | 27 | 1 | 0 |

No finding was rejected. Proposals inside findings that were not taken, with reasons in their rows: R2A-04's
subject-key HMAC for salts (the per-command seed of R2B-03 was chosen: it needs no key at draft time, which a
device does not have); R2A-14's renames (the rule gained named exceptions); the RouteLab edges of R2C-11 and the
private packages of R2C-05 (overridden by the owner's round-2 items 1 and 2); R05's move out of 0.1 in R2C-20.

**Also changed, not asked by a finding:** RL10 (the migration tool) added to the RouteLab milestone; DR-34 and DR-64
registered for tooling installs the old bodies left as "the owner's agreement"; the plan regenerated with its
graph re-checked (no dangling id, no cycle, no dependency on a later milestone, every index table in dependency
order; 82 / 30 / 43 / 30 / 56 / 10 todos per milestone).

| Id | Severity | Verdict | Where it changed | Note |
|---|---|---|---|---|
| R2A-01 | major | applied | decisions/2026-12-identity-and-access.md items 5, 11; decisions/README.md DR-26; architecture/threat-model.md §3, row 4; architecture/authorization.md AC32, §5.7, §5.8, law:access-9, OQ6 | Owner decided option (b) with quarantine (round-2 item 4); AC32 now holds |
| R2A-02 | major | applied | plans/2026-12-11-rebuild-plan.md SEC04 (new, 0.2), SEC02; architecture/threat-model.md §2 boundary 3; architecture/target-api.md §6 | Receive gate, standing and write relations as application functions until A06 |
| R2A-03 | major | applied | decisions/README.md DR-27; architecture/release.md §1 (`-auth-oidc` in 0.2); architecture/authentication.md §9; plans/routelab-migration.md §4 | I02, I03, I05, I06 stay in 0.2 under DR-27 (recommended); RouteLab checkpoints are now migration steps |
| R2A-04 | major | applied | spec/event-id.md §4, §4.1, §5; architecture/personal-data.md §3–4 | Salts derived from a per-command seed (R2B-03's form, not the subject-key HMAC); `content-per-run` acknowledgement for tags with personal fields |
| R2A-05 | major | applied | spec/event-id.md §4.1, §5; architecture/queries.md §8; decisions/README.md DR-33; plan RX02 | Reaction seeds from the trigger; time buckets declare `identity: { key: ["bucket"] }` |
| R2A-06 | major | applied | decisions/2026-12-contract-rules.md §1′ amendment; decisions/2026-12-domains-and-vocabulary.md (stub); architecture/dynamic-placement.md §6.2; decisions/README.md DR-28 | Amendment applied in the documents; owner confirmation tracked as DR-28 (recommended) |
| R2A-07 | major | applied | architecture/target-api.md §1; spec/event-id.md §5; decisions/README.md DR-05 | The ping is `occurrence`; one slot syntax everywhere |
| R2A-08 | major | applied | architecture/personal-data.md §3; architecture/target-api.md §1 | Personal fields allowed on horizon tags |
| R2A-09 | major | applied | architecture/authorization.md §5.2, §5.7 |  |
| R2A-10 | major | applied | architecture/threat-model.md §3, §5; decisions/README.md DR-23; plan TM02 | `ClockAhead` quarantines |
| R2A-11 | major | applied | decisions/README.md (DR-40 in the 0.2 table); plans/2026-12-11-rebuild-plan.md 0.2 decisions line |  |
| R2A-12 | minor | applied | architecture/blob-storage.md §6.5 (admission branch, photo example); architecture/threat-model.md §3, row 6 |  |
| R2A-13 | minor | applied | spec/event-id.md §2 |  |
| R2A-14 | minor | applied | decisions/2026-12-domains-and-vocabulary.md ("Ids for numbered things") | Rule amended with named exceptions (AC, DR-, O1–O15, PR rows) rather than renaming |
| R2A-15 | minor | applied | architecture/storage-classes.md §1 item 4, comparison row, example, §4 note, §7 table; architecture/blob-storage.md (`retain`) |  |
| R2A-16 | minor | applied | architecture/deployment-design-space.md; architecture/authentication.md; architecture/authorization.md; plans/2026-12-11-rebuild-plan.md T10, P05, P14; architecture/dynamic-placement.md summary, P01; architecture/alchemy-integration.md header and open points; architecture/blob-storage.md BL03; architecture/evolution.md §4; architecture/queries.md §1; architecture/operations.md §2; architecture/release.md §5 | Every listed replacement made |
| R2A-17 | minor | applied | plans/2026-12-11-rebuild-plan.md C11, C16; architecture/alchemy-integration.md §5 |  |
| R2A-18 | minor | applied | plans/2026-12-10-rebuild-todos.md T28; plans/2026-12-11-rebuild-plan.md T03, T11, T29, T32–T35, V06, I06; architecture/authentication.md I06 |  |
| R2A-19 | minor | applied | architecture/operations.md §3; architecture/authentication.md I05; architecture/target-api.md §4 | `ConflictRetryExhausted` public, wrapping the internal `OptimisticLockError`; admission's own error tags including `AuthorMismatch` |
| R2A-20 | minor | applied | architecture/release.md §1; architecture/target-api.md §4, closing note | `Actor` and `Access` exported by the core |
| R2A-21 | minor | applied | architecture/target-api.md §1; architecture/authorization.md §5.3 | Comment reworded to what the agreement checks |
| R2A-22 | minor | applied | plans/2026-12-11-rebuild-plan.md C07a, C07b; plans/2026-12-10-rebuild-todos.md C07 |  |
| R2A-23 | minor | applied | plans/routelab-migration.md (rewritten) | Moot after round-2 item 1: no library todo depends on the audit; one list |
| R2A-24 | minor | applied | architecture/operations.md §1; plans/2026-12-11-rebuild-plan.md T51, BK01 |  |
| R2A-25 | minor | applied | plans/2026-12-11-rebuild-plan.md T11, R06; architecture/evolution.md §2 |  |
| R2A-26 | minor | applied | architecture/release.md §5 |  |
| R2A-27 | minor | applied | plans/2026-12-11-rebuild-plan.md P03 |  |
| R2A-28 | minor | applied | decisions/README.md (DR-06, DR-12, DR-48 in Decided); plans/2026-12-11-rebuild-plan.md I14; architecture/authentication.md §9, I14 | Spike gate dropped; I14 first after I04 and I07 |
| R2A-29 | minor | applied | plans/2026-12-10-rebuild-todos.md "For every todo" (superseded banner) |  |
| R2A-30 | minor | partly | plans/2026-12-10-rebuild-todos.md C07 (rewritten), T28 (banner and corrected done-when) | C07 and T28 rewritten; other bodies keep the original under the plan's "plan wins" rule and their "Done when (0.1)" lines in the plan |
| R2A-31 | minor | applied | plans/2026-12-11-rebuild-plan.md T13; architecture/threat-model.md §3 (quarantine) |  |
| R2A-32 | minor | applied | architecture/evolution.md §3; plans/2026-12-11-rebuild-plan.md SP01, PD04 |  |
| R2A-33 | minor | applied | architecture/personal-data.md §6, §9 |  |
| R2B-01 | blocker | applied | decisions/2026-12-identity-and-access.md item 11; architecture/threat-model.md §3; architecture/authorization.md §5.7, law:access-9; architecture/target-api.md §1, §6 | Declared write relation per device tag, every backlink in standing, observations by episode; evaluated as of the last acknowledged sync (owner item 4) |
| R2B-02 | blocker | applied | architecture/personal-data.md §5–7, §9; architecture/threat-model.md row 18; architecture/operations.md §1 | Erasure ledger replicated to a third place; admission refuses keys and sidecars of erased subjects; key store a separate database, refused in the event store's in production profiles |
| R2B-03 | major | applied | spec/event-id.md §4, §4.1, §5; architecture/evolution.md §5; architecture/target-api.md §4 | Seed per command run, the client's idempotency key; reactions and rewrites derive theirs |
| R2B-04 | major | applied | architecture/personal-data.md §4–5; architecture/threat-model.md §3, row 20; architecture/blob-storage.md §6.5 | Writers encrypt to the hub; admission's sidecar row; one key model with sealed blobs |
| R2B-05 | major | applied | architecture/personal-data.md §4; architecture/queries.md §1 | Opaque `Personal<A>`; `Requirement.unique` on the blind index, hub only |
| R2B-06 | major | applied | architecture/personal-data.md §6; architecture/blob-storage.md HTTP row |  |
| R2B-07 | major | applied | decisions/2026-12-identity-and-access.md item 11; architecture/threat-model.md §3; architecture/authorization.md §5.8 | Owner's round-2 item 4 is this fix: as of the acknowledged position, per-event verdicts, quarantine; shared phones by attestation |
| R2B-08 | major | applied | spec/event-id.md §2, §8; architecture/evolution.md §2; plans/2026-12-11-rebuild-plan.md ID02, EV02 | `rev` outside the preimage; reserved members declared; `onExcessProperty: "error"` |
| R2B-09 | major | applied | decisions/2026-12-contract-rules.md §1′ amendment; architecture/dynamic-placement.md §6.2, law:placement-6; architecture/queries.md §1 |  |
| R2B-10 | major | applied | architecture/target-api.md §2–4; architecture/queries.md §1; plans/2026-12-11-rebuild-plan.md T04, Q02, T35, MD01 | Fold kit, registry-bound definitions (`Model.kit`), `PathRef`; T04 measures the curried alternative |
| R2B-11 | major | applied | architecture/personal-data.md §5–6, §9 |  |
| R2B-12 | minor | applied | architecture/queries.md §4; plans/2026-12-11-rebuild-plan.md T12 |  |
| R2B-13 | minor | applied | architecture/evolution.md §2; architecture/threat-model.md §3 |  |
| R2B-14 | minor | applied | architecture/threat-model.md §3; architecture/target-api.md §1 |  |
| R2B-15 | minor | applied | architecture/personal-data.md §3–4; spec/event-id.md §4, §8 | Presence leak stated, not hidden |
| R2B-16 | minor | applied | spec/event-id.md §3 rule 6, §6, §8; plans/2026-12-11-rebuild-plan.md ID01, ID02 |  |
| R2C-01 | blocker | applied | plans/2026-12-11-rebuild-plan.md RD01, "For every todo", PR01 |  |
| R2C-02 | blocker | applied | decisions/README.md OA-5; plan "For every todo" and RD01 |  |
| R2C-03 | blocker | applied | plans/2026-12-11-rebuild-plan.md (RouteLab migration milestone); plans/routelab-migration.md | Resolved by the owner (round-2 item 1): RL02 gates nothing; its queries live in RouteLab's repository |
| R2C-04 | blocker | applied | plans/2026-12-11-rebuild-plan.md KV00, T22, T27a, T27c, "For every todo" (parts rule); decisions/README.md DR-15 | Key-value store leaves 0.1 on its merits and is rebuilt in 0.2 (T31); T27c depends on T27b |
| R2C-05 | blocker | applied | decisions/README.md DR-15; plans/2026-12-11-rebuild-plan.md T43, T44a, T44b, T45; architecture/release.md §1 | Owner's form: no private packages; legacy code stays unpublished until 0.2 and 0.3 replace it |
| R2C-06 | blocker | applied | plans/2026-12-11-rebuild-plan.md DEP01, L05a, L13, L05b; architecture/alchemy-integration.md §3.4, L04, L05, L13, DEP01; architecture/release.md §1, §6; decisions/README.md DR-18, DR-19, OA-4 | Retargeted to a Cloudflare Worker over Neon (owner item 3) |
| R2C-07 | major | applied | plans/2026-12-11-rebuild-plan.md RD01 |  |
| R2C-08 | major | applied | plans/2026-12-11-rebuild-plan.md RD01, "For every todo" |  |
| R2C-09 | major | applied | plans/2026-12-11-rebuild-plan.md RD01, REL01 |  |
| R2C-10 | major | applied | plans/2026-12-11-rebuild-plan.md MD01; V06, V08, L02 depend on it |  |
| R2C-11 | major | applied | plans/2026-12-11-rebuild-plan.md T09, T27c, Q02 (stated stand-in), Q04, V04, V06, L02, L07, V08, T47, REL03, first threads | T04→RL01 and T24→RL02 dropped by the owner's items 1–2 (synthetic model instead) |
| R2C-12 | major | applied | plans/2026-12-11-rebuild-plan.md "Done when (0.1)" lines (RD01, KV00, MD01, DEP01, U01, L02, L05a, L13, V03, T43, T44a) and notes (T03, V04, L04, PF01, T28) |  |
| R2C-13 | major | applied | plans/2026-12-11-rebuild-plan.md "0.1 PR sequence" | Every L split at a green seam; 99 PRs |
| R2C-14 | major | applied | decisions/README.md DR-15–DR-18 (decided), DR-34, DR-64, OA-1–OA-5 | DR-17 decided the other way from RL01: RouteLab's registry is never published here |
| R2C-15 | major | applied | decisions/README.md DR-29; plans/2026-12-11-rebuild-plan.md T33 |  |
| R2C-16 | major | applied | plans/2026-12-11-rebuild-plan.md T32, Q02, T28; architecture/queries.md §2; decisions/README.md DR-07 |  |
| R2C-17 | major | applied | plans/2026-12-11-rebuild-plan.md U01, U02 |  |
| R2C-18 | major | applied | plans/2026-12-11-rebuild-plan.md Q03 (trimmed), U03; architecture/queries.md §3 |  |
| R2C-19 | major | applied | plans/2026-12-11-rebuild-plan.md PF01, PF02; architecture/operations.md §4 |  |
| R2C-20 | major | partly | plans/2026-12-11-rebuild-plan.md T28, L04, Q05, V03, DOC01, DOC03; architecture/queries.md §10 | R05 stays in 0.1 (cheap, lands in T04's PR); everything else moved or trimmed |
| R2C-21 | major | applied | plans/2026-12-11-rebuild-plan.md Milestones ("Gates"), Q01, PD01, REL02 |  |
| R2C-22 | minor | applied | plans/2026-12-11-rebuild-plan.md "For every todo" (sizes) | One PR per row of the PR sequence |
| R2C-23 | minor | applied | plans/2026-12-10-rebuild-todos.md "For every todo" |  |
| R2C-24 | minor | applied | plans/2026-12-11-rebuild-plan.md RD01; Done table M00 |  |
| R2C-25 | minor | applied | plans/2026-12-11-rebuild-plan.md T22 (M) |  |
| R2C-26 | minor | applied | plans/2026-12-11-rebuild-plan.md T29, DOC01, T48a, DOC03; architecture/release.md §5 |  |
| R2C-27 | minor | applied | architecture/release.md §4; plans/2026-12-11-rebuild-plan.md REL02, T25, T47 |  |
| R2C-28 | minor | applied | plans/2026-12-11-rebuild-plan.md "For every todo", L05a |  |
