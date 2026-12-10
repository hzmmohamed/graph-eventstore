> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-17-entity-identity-regimes.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Entity identity regimes — nominal, content, and none (the assertion-solved third)

**Date:** 2026-08-17
**Status:** done — domain synthesis doc, delivered and informs model
**Grounding:** the traffic-count/coverage assertion model — `OnboardCoverageAsserted` /
`FrequencyCoverageAsserted` ("a pure temporal fact — no references between assertions;
the projector reconciles all live assertions into solved timelines"),
`CoverageAssertionRetracted` (EMPTY payload, union backlink to the assertion), and the
deprecated `SamplingTarget*` events they superseded.
**Companions:** hardening doc §13 (bilingual registry = regime A compiled to events);
convergence doctrine (regime B); domain-modeling principle 11 (observation/construction).

## The three regimes, by the identity-evolution diagnostic

Ask the domain expert: **"if the content changed, is it the same one?"**

| Regime | Answer | Identity lives in | Anchor | In our store |
| --- | --- | --- | --- | --- |
| **A — nominal** | **yes** (survives any change) | a baptism | Kripke rigid designation | creation event id = entity id; corrections backlink it (NATIVE regime) |
| **B — content** | **no** (change = different one) | the data itself | DDD value object | engineered-determinism convergence (content-addressed preimage; collision = convergence) |
| **C — none** | **"huh?"** (question malformed) | nowhere — dissolves | extensional/assertional (Datalog, mereology) | assertion + retraction events + solver projector; entities = views |

Legal documents: two bit-identical documents are two documents (A). Coverage slots:
"is it the same slot after extending it?" is not a question anyone can answer, because
slots are solver outputs, not things anyone said (C).

## Regime C mechanics — identity migrates from the entity to the speech act

The slot has no id, but the ASSERTION is an event with a content-addressed id — and
that is all retraction needs. `CoverageAssertionRetracted`'s empty payload + assertion
backlink = you retract THE SAYING, never the thing said about. Consequences:

1. **Observed-remove OR-set semantics FREE from the DAG:** retraction targets a
   specific assertion id → a concurrent re-assertion (new event, new id) is untouched
   by an old retraction — add-wins for unseen asserts, remove only what was observed.
   The correct merge semantics for this shape, from backlink discipline alone (no
   vector clocks, no tombstone tags — the proof-carrying happens-before does what
   Datomic does with txn time and Riak with dotted version vectors).
2. **Best possible offline multi-writer regime — better than A or B:** assertions
   from different writers never structurally conflict; the solver's merge (interval
   union, specificity-wins) is commutative/associative/idempotent — a SEMILATTICE.
   The whole §15 conflict machinery applies to A and B; C domains don't HAVE write
   conflicts (nobody claims exclusive authorship of a thing). Where the domain
   permits it, A→C migration is a CONFLICT-ELIMINATION move.

## The linguistic test: count noun vs mass noun

Regime A nouns are COUNT nouns ("how many, which one"): documents, surveys,
campaigns, terminals. Regime C nouns are MASS nouns (measured, not counted; merged
by union): coverage, counting effort — you have MORE coverage, coverage OVER Tuesday,
ENOUGH coverage; never "three coverages." Giving slots IDs was forcing count-noun
grammar onto a mass noun; the domain pushed back until the model matched the
language. (Mereology: coverage composes like water — sums — not like chairs.)

## Not CDC — the arrow of derivation is reversed

CDC derives a log FROM a stateful thing (state primary, log = shadow). Regime C: the
log is primary, the state is its shadow — nothing exists between the assertions and
the solved view. Prior art: **Datomic = regime C at the field grain** (assert/retract
datoms; entity = view over current facts); Prolog assert/retract + truth-maintenance
systems in logic programming. Traffic-counts operates at the INTERVAL/REGION grain
with a domain solver (union, specificity-wins) instead of generic per-field LWW —
"reconciled timeline," a richer fold over the same log discipline.

## Placement — the trilingual registry, deferred

§13's bilingual registry covered A (entities compiled to events); the convergence
doctrine covered B; traffic-counts has run the manual loop for C. Conceptually the
registry is TRILINGUAL — entity dialect / event dialect / assertion dialect
(assert+retract pair + solver-view declaration as a recognized pattern). Per the
scope-down discipline (no abstraction before the manual loop recurs): C stays a
documented pattern, NOT registry sugar, until a second sub-domain wants it.
Candidates by the mass-noun test: sampling targets already migrated
(SamplingTarget* → *CoverageAsserted + solver — the A→C move happened once);
geofence/zone-quota shapes are likely next callers.

---

# Part II — the third axis: audience of history (2026-08-18)

User observation from modeling many RouteLab subdomains: some parts fit MUTABLE
ENTITIES + CDC (audit-shadow history), some fit EXPLICITLY VERSIONED entities
(user-facing versions, Joist-style query-rewriting versioning), some fit EVENT
SOURCING (observations, location change events, assertion-solved coverage).

**The trilogy of axes** (correlated, NOT identical):
- P11: WHO AUTHORS TRUTH (world vs users-together)
- P12: WHERE IDENTITY LIVES (baptism / content / nowhere)
- P13 (this): **WHO IS THE AUDIENCE OF HISTORY**

| Strategy | History's audience | Vocabulary | RouteLab examples |
| --- | --- | --- | --- |
| Mutable + CDC | NOBODY in the domain (ops/compliance shadow) | changelog | settings, memberships, TC categories/tags |
| Versioned | THE USER, at CHOSEN moments (curated, punctuated, named) | published snapshots | questionnaire schemas (Publish* commands — already alive), GTFS-pattern reference data |
| Event sourced | THE DOMAIN ITSELF (solvers, reinterpretation, analytics) | chronicle | observations, GPS, coverage assertions |

Decision procedure: does anyone downstream care about history? NO → CDC. User cares
about chosen moments → versioned. System cares about everything → ES.

**Versioned = composite of the identity regimes:** entity keeps nominal identity
(regime A — "the schema", surviving edits); each version = an immutable
content-frozen VALUE (regime B) minted by an intentional PUBLISH act. In our store
the version id = the publish event id — a BAPTISM OF A VALUE, both regimes at once.

**The publish event is the BORDER CROSSING — proof the axes are separable:** schema
DRAFTING is construction-authored, entity-shaped (the part of RouteLab that least
wants events), yet the VERSION is a first-class chronicle noun. The seam between
mutable and immutable regions is itself an ACTOR event (PublishX: who froze what,
when). Borders between dialect regions are events — why the pattern already works
in the registry with zero special machinery.

**The practical payoff — EVENT-VOCABULARY EFFORT SHOULD TRACK HISTORY-AUDIENCE:**
chronicle-grade subdomains earn rich, semantically precise vocabularies (every
distinction pays forever; readers keep coming). Changelog-grade subdomains do NOT:
coarse AddOrCorrect*/Corrected events are the CORRECT design there, not a
compromise (retroactively justifies the network model's coarse correction style).
Allocation rule: classify a new subdomain's history-audience FIRST, spend
event-design effort proportionally. Uniform effort across subdomains =
misallocation in both directions.

**One substrate, three dialects (the §13 data-fabric thesis concrete):** chronicle
native; changelog = the bilingual registry's entity dialect (coarse events + LWW
projection — history retained but unconsulted; strictly MORE than CDC since the
audit is chronicle-grade even when consumption is changelog-grade); versioned =
publish events pinning value snapshots (shipped). A STORAGE choice only in a
polyglot future; today a MODELING AND EFFORT-ALLOCATION choice, declared per
subdomain.
