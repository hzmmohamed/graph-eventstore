> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-08-07-syncgate-grammar.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# SyncGate scope grammar — a down-set algebra over the event DAG

**Date:** 2026-08-07
**Status:** proposed — design only, not implemented; sync arc deferred
**Builds on:** [2026-08-03-p2p-replication-streams-design.md](./2026-08-03-p2p-replication-streams-design.md)
(§8/§10 authz, offered-set rule), [2026-08-06-identity-authz-pii-seams.md](./2026-08-06-identity-authz-pii-seams.md)
(gate-vs-keys, `witnessedBy`), [2026-08-06-ditto-comparison-and-hardening-roadmap.md](./2026-08-06-ditto-comparison-and-hardening-roadmap.md)
§7 (disclosure-is-coarse, the lineage-authz differential).

The SyncGate decides which events may leave a store toward a principal. Today that is an
array of `LineageEventFilter` (§8). This doc generalizes the "which subset" question into a
small, decidable, composable **algebra** — so exclusion composes with grants, so every
operator pushes down to the store's existing index machinery, and so one soundness law
rules out the scopes that would silently break replication.

---

## 1. The two directions (fix this first — it is the crux)

A scope is a set of events. "The project's surveys" and "everything a survey depends on"
are **opposite directions** along backlinks, and conflating them is the classic bug.

- **Ancestor / `⇊e`** — `e` and everything reachable by FOLLOWING backlinks (its parents,
  their parents, …). This is the **closure** — what a `Data` transfer drags in
  (closure-completeness, replication design §4.1). An event cannot be held without it.
- **Descendant / `⇈e`** — `e` and everything that backlinks TO it, transitively (all
  surveys under a project). This is the **subtree** — the natural shape of a grant.

The structural tension the whole grammar is built around:

> **Grants are descendant-shaped (`⇈`); replication safety is ancestor-shaped (`⇊`).**
> You want to grant a subtree, but what must actually transfer is ancestor-closed.

The existing `LineageEventFilter` is already an **ancestor** filter: `tracesTo` selects
events *whose ancestry passes through* named events (`flat_ids @> [ancestors]`). So the
existing seed is `Seed` composed with a `⇊`-style containment; the descendant operator
`⇈` is the genuinely new direction this grammar adds.

---

## 2. The algebra

Backlinks are **typed edges**, so reachability is naturally *label-restricted* — "reachable
via these edge types," a regular-path flavor over the label alphabet. Four operator
families generate every scope:

```
seed       S(tag, pred)        events of `tag` whose payload matches `pred`
traverse   ⇈_L(X) / ⇊_L(X)     descendant / ancestor reachability from X,
                                restricted to backlink-label set L
combine    X ∪ Y   X ∩ Y   X \ Y     union, intersection, relative difference
close      κ(X)                 ancestor-closure completion (implicit on every served scope)
```

**Label restriction is not optional polish — it is a security primitive.** A project grant
must traverse *membership/containment* edges, NOT every edge type. Unrestricted traversal
would follow `actorAccountCreation` out of the project and into the actor's entire history
— which is precisely the §4.2 deadlock/leak (out-of-scope ancestors) in algebraic dress.
`⇈_L` with `L = {membership edges}` is how you say "the subtree, along the edges that mean
containment."

---

## 3. Exclusion, composed — and the one law that makes it sound

Difference `\` is the exclusion primitive and it reads exactly as intended:

```
grant = ⇈_membership(project) \ ⇈_membership(budgetRoot)
        -- the project subtree, minus the budget sub-subtree
```

But a raw set-difference scope is **not ancestor-closed**, and an unclosed scope is a
*replication bug*, not merely an authz choice. If an excluded event is an ancestor of a
KEPT event (a survey references a budget line), removing it strands the survey in
permanent staging (§4.1). Hence the load-bearing law:

> **Closure-soundness.** A scope `G` is replication-valid iff `κ(G) = G` — it already
> contains all ancestors of its members. `∪` and `⇈_L`/`⇊_L` preserve this; `\` does
> **not**, so `A \ B` must be validated (or auto-repaired to `A \ (B \ ancestors(A\B))`,
> i.e. "cut only the part of B that nothing kept depends on") before it can serve.

### 3.1 Why this is a known structure — down-sets, and Heyting not Boolean

The ancestor-closed scopes are exactly the **down-sets (order ideals)** of the event DAG
viewed as a poset (`a ≤ b` iff `a` is an ancestor of `b`). This gives the clean theory:

- Down-sets are closed under `∪` and `∩` → the **replication-safe scopes form a lattice**.
- Down-sets are **not** closed under Boolean complement / arbitrary difference → naive `\`
  escapes the safe sub-lattice.
- The difference that STAYS inside the lattice is **relative pseudo-complement** — the
  Heyting `\`/`→` of the lattice of down-sets, which is a Heyting algebra (a Heyting
  algebra, not a Boolean one, because there is no total complement).

The practical cash value of that sentence: the **implementable** exclusion is "prune this
subtree from that grant" (bounded, relative). "Everything EXCEPT X" (unbounded Boolean
complement) is forbidden by construction — it is an unbounded closure, unbounded cost, and
almost certainly a leak. The algebra refuses to express the dangerous thing.

---

## 4. The grammar (AST)

```
Scope ::= Seed(tag, predicate)          -- LineageEventFilter today (a seeded set)
        | Descend(Scope, labels)        -- ⇈_L : grant a subtree along typed edges (NEW)
        | Ascend(Scope, labels)         -- ⇊_L : "provenance of"; rarely a grant, useful for reads
        | Union(Scope, Scope)           -- safe (down-set preserving)
        | Intersect(Scope, Scope)       -- safe (down-set preserving)
        | Exclude(Scope, Scope)         -- Heyting \ ; MUST pass closure-soundness
        -- κ (ancestor-closure) is implicit: every SERVED scope is κ-completed before transfer
```

Two properties on record:

- **Decidable.** Every operator is finite reachability over a finite **acyclic** graph.
  Acyclicity is what removes the fixpoint: `⇈`/`⇊` terminate with no `μ`/no
  cycle-detection. No operator can diverge.
- **Pushdown-complete.** Every operator compiles to machinery already in the store
  (§5); nothing forces a full table scan EXCEPT an unbounded complement — which the
  grammar does not have.

---

## 5. Compilation — it lands on `flat_ids` containment, mostly WITHOUT recursion

The store precomputes, per event, `flat_ids`: the **materialized transitive-ancestor set**
(JSONB array, `GIN (flat_ids)` index — `GraphEventStoreClientPostgres.ts:317,339`). This
is the fact that makes the algebra cheap and the "recursive CTE" instinct wrong:

| Operator | Compiles to | Recursion? |
|---|---|---|
| `Seed(tag, pred)` | `WHERE tag = $ AND <pred>` (existing `LineageEventFilter`) | no |
| `Seed` with `tracesTo` (`⇊` seeded) | `AND flat_ids @> $ancestors::jsonb` (existing, GIN) | no |
| `⇈_L(seedSet)` (descendants) | `WHERE flat_ids @> $seedIds::jsonb` — the **inverse** containment: every event whose ancestor-set contains the seed | no (single GIN probe) |
| `∪` / `∩` | `OR` / `AND` (or set ops on id lists) | no |
| `\` (validated) | `AND NOT (flat_ids @> $excludedRoots)` after the soundness check | no |
| `κ(G)` completion | union each member's `flat_ids` (already materialized on the row) | no |

The key realization: **both traversal directions are flat `@>` containment queries**, not
graph walks, because `flat_ids` has pre-walked the DAG at append time. Ancestor-seeded
selection is `flat_ids @> [ancestors]` (does my ancestry include these?); descendant
selection is `flat_ids @> [seed]` evaluated across rows (does this row's ancestry include
the seed? → then it is under the seed). Label restriction `_L` narrows via `backlink_paths`
(the store already stores per-edge path info — `:1266`) rather than raw `flat_ids`, so
`⇈_membership` is `⇈` filtered to rows reachable along membership-typed edges.

`κ` is nearly free because every served event already carries its own `flat_ids`; closure
completion is a union of columns you have, not a re-traversal.

---

## 6. Soundness enforcement = §7.6's lineage-authz differential

Closure-soundness (§3) and the §7 (hardening doc) "does a domain-shape change silently
widen a gate?" concern are the **same check** viewed twice:

- At **scope-authoring** time: reject/repair any `Exclude` whose removed set intersects
  `ancestors(kept)`. (Local, static, per-scope.)
- At **registry-change** time: recompute the reachable set of each existing gate scope and
  flag deltas — the lineage-authz differential. (Generative, catches §7.1's
  "still-well-typed but semantics-changed" residual.)

Both are one function — `reachable(scope)` over the DAG/registry — run at two moments. Build
it once.

---

## 7. What NOT to reach for

- **Full relational algebra** — too expressive; projection/join over the DAG has no clean
  down-set semantics and no pushdown guarantee. The gate is reachability, not SQL.
- **Category theory framing** (scopes as sieves on the DAG category; gate composition as a
  functor) — *true and elegant, buys nothing implementable* the down-set lattice does not
  already give. Note it, do not build on it.
- **Regular path queries with Kleene star over arbitrary label words** — the DAG is
  acyclic and grants are "subtree along a label SET," so plain label-restricted transitive
  closure suffices; a full RPQ engine is machinery the domain will not use.

---

## 8. Worked examples (real registry vocabulary)

The DAG fragment these examples read against. Arrows point child → parent (a child names
its parents via typed backlinks; the label on the arrow IS the backlink name from
`events.ts`):

```
                        [ProjectCreated: "Cairo BRT"]
        ├──────────────────────┬───────────────────────┬─────────────────────┤
        │ projectCreation      │ projectCreation       │ projectCreation     │ projectCreation
 [FRDesignated: Layla]  [FRDesignated: Sara]   [TrafficCountZone]    [QuestionnaireCampaign]
        │                                              │                     │
        │ (…assignments, coverage schedules, slots trace up through projectCreation…)
        │                                              │                     │
 [OnboardSurveyStarted]                        [CoverageSlot…]        [QuestionnaireResponse]
        │
   [StopObserved], [GpsReading], …   ← each traces up to the survey, thence to the project

   Every event ALSO has:  ──actorAccountCreation / userAccountCreation──►  [UserAccountCreated]
                          (the "who did it" edge — a DIFFERENT label than projectCreation)
```

### Example 1 — the simplest grant: "everything in the Cairo BRT project"

Intent: a project coordinator syncs the whole project.

```
Descend(
  Seed("ProjectCreated", id = "cairo-brt"),
  labels = { projectCreation, scheduleCreation, fieldResearcherDesignation, … }
)                                                    -- ⇈ along all "belongs-to" edges
```

Picture — grab the project node, sweep everything BELOW it:

```
        [ProjectCreated: Cairo BRT]   ◄── seed
        ╱         │          ╲
   everything under it, following belongs-to arrows, is IN scope ✅
```

Compiles to: `WHERE flat_ids @> '["cairo-brt"]'` — one GIN containment probe ("every event
whose ancestry includes the project"). Already ancestor-closed (every descendant's parents
are themselves descendants or the root), so `κ` is a no-op. **This is the 90% case** and it
is a single indexed query.

### Example 2 — label restriction is load-bearing: don't leak the researcher

Intent: same project grant — but naively following EVERY edge also walks the
`actorAccountCreation` arrow up to each `UserAccountCreated`, and from there down into
everything that user ever did in OTHER projects.

```
   ❌ unrestricted ⇈:                          ✅ ⇈_{belongs-to labels}:
   [Cairo BRT]                                  [Cairo BRT]
      │                                            │
   [FRDesignated: Layla] ──actorAccount──►[Layla]  └─ stays inside the project;
                                            ╱  ╲       never crosses the
                              [her surveys in OTHER projects] ❌   actorAccount edge
```

The fix is not a post-filter — it is choosing the label set `L`:
`labels = { projectCreation, fieldResearcherDesignation, scheduleCreation }` and NOT
`actorAccountCreation`. Compiles via `backlink_paths` (the labelled ancestry object,
`GraphEventStoreClientPostgres.ts:172`): keep only rows whose path to the seed runs through
permitted labels. **This is the §4.2 deadlock/leak, prevented at the grammar level.**

### Example 3 — a field researcher's own view (intersection)

Intent: Layla's phone should sync the Cairo BRT project **but only the parts relevant to
her** — her designation and the work hanging off it, not Sara's.

```
Intersect(
  Descend(Seed("ProjectCreated", "cairo-brt"), belongsTo),      -- the whole project
  Descend(Seed("FieldResearcherDesignatedOnProject", "layla-brt"), belongsTo)  -- Layla's subtree
)
```

Picture — the overlap of two subtrees:

```
   whole project  ∩  Layla's-designation-subtree   =   just Layla's slice
        [Cairo BRT]                                        [FRDesignated: Layla]
        ╱    │    ╲              ∩                                │
  [Layla][Sara][Zone]                                     [her surveys, stops]
```

Compiles to: `WHERE flat_ids @> '["cairo-brt"]' AND flat_ids @> '["layla-brt"]'` — two
containment predicates AND-ed. Both operands are down-sets, intersection of down-sets is a
down-set → **automatically closure-sound, no check needed.**

### Example 4 — exclusion done safely (the interesting one)

Intent: grant the Cairo BRT project to an external analyst, **but not the questionnaire
campaign** (it holds respondent PII).

```
Exclude(
  Descend(Seed("ProjectCreated", "cairo-brt"), belongsTo),          -- keep: whole project
  Descend(Seed("QuestionnaireCampaignCreated", "brt-survey"), belongsTo)  -- cut: campaign subtree
)
```

Picture — prune one branch:

```
        [Cairo BRT]
        ╱    │      ╲
  [Onboard][Zone] [QuestionnaireCampaign]  ◄── CUT this whole branch
     │                    │
  [Stops]            [Responses w/ PII]   ✂  removed

   Result: project minus the campaign branch. ✅
```

**Closure-soundness check runs here.** Is any KEPT event dependent on (an ancestor-of-the-
cut)? The campaign subtree only has the project itself as an outside ancestor, and the
project is kept — so cutting the campaign strands nothing. `κ(G) = G` holds → **valid.**

Compiles to: `WHERE flat_ids @> '["cairo-brt"]' AND NOT (flat_ids @> '["brt-survey"]')`.

### Example 5 — exclusion that the grammar REJECTS (the guardrail firing)

Intent (naive): grant the project but exclude `UserAccountCreated` events "to keep identity
data out."

```
Exclude(
  Descend(Seed("ProjectCreated", "cairo-brt"), belongsTo),
  Seed("UserAccountCreated", *)                          -- cut ALL user-account events
)
```

Why it's rejected — every `FieldResearcherDesignatedOnProject` in the kept set has a
`userAccountCreation` backlink pointing UP at a `UserAccountCreated`. That account event is
an **ancestor of a kept event**:

```
        [Cairo BRT]  (kept)
            │
   [FRDesignated: Layla]  (kept) ──userAccountCreation──► [UserAccountCreated: Layla] ✂ cut?
                                                                    ▲
                                        a KEPT event depends on the thing you're cutting ❌
```

Cutting it orphans Layla's designation → it jams in staging forever (§4.1). The check
`excluded ∩ ancestors(kept) ≠ ∅` fires; the scope is **rejected (or auto-repaired** to
`Exclude(project, UserAccounts \ ancestors(kept))`, i.e. "cut only user accounts nothing
kept needs" — which in practice cuts nothing). This is the algebra **refusing to express a
scope that would silently break replication** — the guardrail from §3, on real events.

The lesson of 4-vs-5: **cutting a leaf-ward subtree (a campaign) is safe; cutting a
root-ward shared ancestor (identity) is not.** Exclusion is for pruning branches, never for
removing foundations.

---

## 9. Formal antecedents (2026-08-07 — asked: is there an existing formalism?)

Yes — five, each backing a different pillar; one is an EXACT hit that amends the
prior-art ledger (hardening doc §6).

**The exact hit: closure-soundness IS the consistent-cut condition** (Chandy-Lamport
snapshots; Mattern 1989 "Virtual Time and Global States"). A consistent cut: if `e` is
in the cut and `e' → e` (happens-before), then `e'` is in the cut — downward closure
under causal order. Backlink reachability IS this store's happens-before, so
**replication-valid scope = consistent cut of the event DAG**, verbatim. `κ(G)=G` is
not our law; it is the classical definition of a globally-consistent state, applied to
a new job (authz scoping instead of snapshotting). Ledger note: moves the law from
"novel" to "imported with new application" — de-risked by four decades.

| Formalism | Pillar it backs |
| --- | --- |
| Order theory (Birkhoff duality; Alexandrov topology) | Down-sets of a poset form a distributive lattice whose difference is Heyting, not Boolean — "everything except X" being inexpressible is a THEOREM, not a design taste |
| Kripke semantics of intuitionistic logic | A scope is an intuitionistic proposition over the event poset (truth persists along the order, up to orientation); `Exclude` = intuitionistic "and not" — exactly the weaker-than-classical negation §3 needed |
| Stratified monadic Datalog / regular path queries | `Seed`/`Descend`/`∪`/`∩` = positive monadic Datalog recursing through backlinks; `Exclude` = stratified negation; `⇈_L` = the simple RPQ fragment. Source of §4's decidability + polynomial cost — a fragment DB theory has fully mapped |
| Object-capabilities / UCAN attenuation | "Grant = reachability" is ocap's connectivity-begets-connectivity; narrow-only lattice ops are UCAN's attenuation-only delegation (shipped: Fission/IPFS ecosystem) |

The composition — consistent cuts as capability grants, compiled to GIN containment —
is the part that is ours; every pillar individually is a known result.

## 10. TypeScript expressibility — three tiers, honestly divided

**Tier 1 — vocabulary soundness: fully type-level, precedent in-repo.** Tags and
backlink labels checked against the registry (`Seed("ProjectCreatd")` = compile
error). `GetLineageTags` (`LineageEventFilter.ts:70`) already walks the registry's
backlink graph recursively at the type level — the machinery exists.

**Tier 2 — safety classification: partially type-level via a phantom brand** (the
`DraftEventChain.execute(true)` trick — same package):

```ts
type Soundness = "Sound" | "Unchecked"
interface Scope<S extends Soundness> { readonly ast: ScopeAst; readonly _s: S }

// Union/Intersect/Descend of Sound scopes → Sound (down-set-preserving, §3)
// Exclude → conservative TYPE-LEVEL check over TAGS (AncestorTags via GetLineageTags):
//   cut tags ∩ AncestorTags<kept tags> ≠ ∅ → compile REJECT (unsound for ALL instances)
//   cut tags never ancestors of any kept   → Scope<"Sound"> (proof for all instances)
//   otherwise (instance-id-seeded)         → Scope<"Unchecked">
declare const validate: (s: Scope<"Unchecked">) => Effect.Effect<Scope<"Sound">, UnsoundScope>
declare const serve: (s: Scope<"Sound">) => ReadonlyArray<WireScopeFilter>  // gate accepts ONLY Sound
```

§8's examples split exactly on this boundary — a confirmation, not a coincidence:
**Example 5** (cut all `UserAccountCreated`) is compile-rejectable: the registry proves
`UserAccountCreated ∈ AncestorTags<FieldResearcherDesignatedOnProject>`, unsound for
every possible instance, no data needed. **Example 4** (cut THIS campaign by id) is
distinguished by seed ids — runtime values the type system cannot see → `Unchecked` →
flows through `validate`.

**Tier 3 — instance-dependent residue: runtime only, irreducibly.** Whether this
particular cut strands this particular kept event depends on which events exist —
data, not schema. That is the single `reachable(scope)` function (§6). TypeScript's
job is to make it UNSKIPPABLE, not to dissolve it: `serve` rejects `Unchecked` at the
type level, so the only path from an id-seeded exclusion to the wire runs through the
validator.

---

## 11. The honest caveat (so the grammar does not oversell)

`Exclude` protects **disclosure**, and disclosure is **coarse and one-time under
replication** (§7.2 result). The excluded subtree is not *sent henceforth* — but if it was
*ever* sent under a prior grant, it is already on the device and cannot be recalled. So:

> `Exclude` is a **forward** guarantee ("won't transmit from now on"), NOT retroactive
> redaction. Retroactive control is the `PayloadCipher` layer (key revocation → replicated
> ciphertext goes dark), not the gate.

Sell the grammar as exactly that: a precise, composable, decidable language for **what
crosses the wire next**, pushed down to the index you already built — and nothing about
what already crossed it.

---

## 12. Summary

- Scope = a **down-set (order ideal)** of the event DAG. Safe scopes form a **lattice**;
  exclusion is **Heyting relative pseudo-complement**, not Boolean complement.
- Operators: `Seed`, `Descend` (`⇈_L`, new), `Ascend` (`⇊_L`), `∪`, `∩`, `\` (validated),
  implicit `κ`. Label restriction is a security primitive, not sugar.
- One law — **closure-soundness `κ(G)=G`** — is what makes exclusion composable without
  breaking replication; `∪`/`∩`/`⇈` preserve it, `\` must be checked.
- Compiles to `flat_ids @> …` GIN containment in **both** directions, essentially without
  recursion, because ancestry is materialized at append.
- Enforcement reuses **one** `reachable(scope)` function, run at scope-authoring and at
  registry-change (the §7.6 differential).
- Guarantees are **forward disclosure only**; fine/retroactive control belongs to keys.

---

## 13. Addendum (2026-08-07): the storage schema the grammar WANTS

§5 compiled the grammar to the schema we HAVE (`flat_ids`/`backlink_paths`). Asked: if the
schema were free to change, what is ideal? Framing fact first: **everything the grammar
needs is derived, local, and rebuildable** — none of it is in the hash preimage or on the
wire. The store's indexes are a projection of the log; the ideal schema is a free choice
with zero protocol impact, and the ultimate migration fallback is "drop the local plane
and replay."

### 13.1 What `flat_ids` gets right, and its three real limits

Right: materialized transitive ancestry computed once at append (closure of new event =
union of parents' closures), never patched — correct for an append-only DAG; survives.
Limits: (1) **label-blind** — `@>` answers "is x an ancestor" but not "via which edges";
`⇈_L`, the security primitive, falls back to JS-side `backlink_paths` walking; (2)
**denormalized text** — full ancestor list as ~50-char hashes in JSONB per row: O(depth)
duplication, fat lossy GIN, planner-opaque selectivity; (3) **no first-class edges** —
descendant direction and frontier/heads (the protocol `Heads` message) have no natural
relational form.

### 13.2 The ideal schema (replicated plane untouched; local plane redesigned)

```sql
nodes    (seq bigint IDENTITY PK, id text UNIQUE)        -- content hash ↔ dense local int
events   (seq PK→nodes, tag_id smallint→tags, payload jsonb, occurred_at,
          persisted_at, received_from smallint)           -- local-only cols stay local
labels   (label_id smallint PK, name text, class smallint)  -- registry-declared CLASS
edges    (child_seq, label_id, parent_seq, PK (child_seq, label_id))
          -- INDEX (parent_seq, label_id)  ← descendant direction, first-class
closure  (desc_seq, anc_seq, via_mask smallint, PK (desc_seq, anc_seq, via_mask))
          -- INDEX (anc_seq, via_mask); minimal-antichain of masks per pair
-- beside: witnesses(event_seq, signer, sig); staged_events (staging guarantees
-- parents-before-children insert order — which is exactly what makes closure append-only:
-- the protocol invariant and the schema invariant lock together)
```

Two carrying ideas: **(a) labelled closure** — `via_mask` records which label CLASSES
appear on some path; reachability-under-labels becomes an indexed predicate. **(b) label
classes are REGISTRY declarations** (STRUCTURAL / ACTOR / REFERENCE / CHAIN — echoing the
actor-vs-structural distinction): solves the 2^labels mask explosion, and doubles as the
storage-policy switch (§13.4).

Compilation: `⇈_L(x)` = `SELECT desc_seq FROM closure WHERE anc_seq=x AND via_mask & ~L = 0`
(was JS-side; now one indexed scan). `⇊_L`/κ = PK-prefix. `∪∩\` = native set ops over seq
(or roaring bitmaps over dense append-ordered seqs — run-heavy, compress superbly; scope
evaluation becomes literal bitmap algebra). Soundness = ONE join (`closure ⋈ kept WHERE
anc_seq IN cut`) — and that query IS the `reachable()` function. Heads/frontier = anti-join
on `edges` via the `(parent_seq)` index — big protocol win.

Costs: closure holds the same information as all `flat_ids` combined (large constant-factor
shrink to int pairs; same asymptotics); the asymptotics bite on LINEAR CHAINS (O(n²)) —
mitigated by §13.4; write amplification O(|ancestors|)/insert is work the store already
does for `flat_ids`, landing in rows instead of an array.

### 13.3 The btree-only design space (asked: what else looks like this?)

Reachability indexing is a mapped field; five shapes, judged against OUR workload
(append-only; read-hot on scope/frontier; needs LABELS; diamond-dense — nearly every event
has a structural parent AND an actor parent):

| # | Shape | Query | Verdict for us |
| --- | --- | --- | --- |
| 1 | Adjacency + recursive CTE only | `WITH RECURSIVE` per query; labels = a filter in the recursion (trivial) | O(reachable) work EVERY query — correct fallback layer, too slow as the only engine for gate/heads hot paths |
| 2 | + generation numbers (Git commit-graph) | `gen = 1+max(parent gens)`, append-computed; ancestors have strictly lower gen → prune every branch below target's gen | FREE WIN, one int, take regardless; turns CTEs from "walk everything" into "walk a thin cone"; label-friendly; Git serves multi-million-commit repos on this |
| 3 | Materialized path (prefix `LIKE`) | btree `text_pattern_ops` prefix match | DISQUALIFIED: DAG needs one row per distinct root-path; diamonds multiply paths combinatorially and we are diamond-dense BY DESIGN. Instructive: `backlink_paths` is our existing quasi-version — its unindexability started this |
| 4 | Interval labeling (nested sets; GRAIL/FERRARI for DAGs) | `x.lo BETWEEN t.lo AND t.hi` — one range check | WRONG MAINTENANCE PROFILE: numbering assigned by whole-graph DFS; frontier appends (our only write pattern) are the worst case → periodic renumbering; DAGs need interval SETS + fallback for false positives; label-blind. For static batch-loaded hierarchies, not append streams |
| 5 | Closure table | one probe | Our immutability DELETES closure's classic weakness (no update/delete cascades — maintenance is pure batched insert); the ONLY shape with native labelled reachability (`via_mask`); weakness = O(n²) chains |

### 13.4 Recommendation: a TWO-LAYER engine, switched by registry class

Nobody serious picks one point on the spectrum (Git runs adjacency + gen numbers + packed
reachability bitmaps). Ours:

```
registry class            materialization         engine
STRUCTURAL (shallow,      closure w/ via_mask     one btree probe — gate scopes,
 diamond-y, gate-hot)                             frontier, soundness joins
CHAIN / ACTOR / cold      none                    recursive CTE pruned by gen numbers
(+ gen number on every node regardless — one int, universal pruner)
```

The SAME registry declaration gives `⇈_L` its semantics AND assigns each edge class to a
storage layer. Echo worth naming: this is the PROJECTOR pattern applied to the store's own
internals — materialize the hotly-served queries, derive the rest on demand, everything
rebuildable from the log.

**Portability:** every layer is btree + joins + `WITH RECURSIVE` — identical semantics in
Postgres and SQLite (vs today's Postgres-only GIN/JSONB strategy, with SQLite on a weaker
different plan); memory store = the same three structures as data (`Map<seq, edges[]>`, an
int per node, `Map<seq, bitset>`). One grammar, one query semantics, three engines.

**Migration is a non-event:** `backlinks` JSONB → `edges` and `flat_ids` → `closure` are
mechanical explosions of existing columns; identity/hashing/wire unchanged; fallback =
replay.

### 13.5 Roaring bitmaps — where they earn their keep (2026-08-07)

Precondition: `nodes(seq, id)` makes every HELD event a small dense int; sets of events
become compressed bitmaps (array/bitmap/run containers), ops vectorized.

| Site | Set | Why it fits |
| --- | --- | --- |
| Scope evaluation | a materialized scope | `∪∩\` = `OR/AND/ANDNOT` — the down-set lattice EXECUTES as bitmap ops |
| Per-seed descendant cache | `desc(project-X)` | the hot gate question as one cached bitmap |
| Projector checkpoints / gap-filler | processed-so-far | prefix+stragglers = run containers → bytes |
| Replication sessions | revealed/offered, announced-to-P (echo suppression), staged-waiting | O(1) membership, ~100× less memory than HashSet of 50-char hashes |
| Witness filtering | witnessed-by-trusted-keys | discerning query = `scope AND witnessed` |
| §7.6 differential | reachable(scope) before/after registry change | the delta IS `XOR` |
| Level-1 frontier bookkeeping | per-peer known-set | announce = `local ANDNOT known` |
| Stats | any of the above | cardinality ≈ free → selectivity estimates |

Boundaries (honest): bitmaps are STRICTLY LOCAL-PLANE (seqs differ per store; wire stays
content hashes — same replicated/local seam as everything else); only HELD events have
seqs → session state is hybrid (bitmap for held, hash-set for in-flight ids). Portable
home = the application layer (seq is just an int); `pg_roaringbitmap` optional for
in-database ops; SQLite/memory do it in-process.

### 13.6 Stats-driven adaptive materialization (2026-08-07 — user observation)

The materialize-vs-recurse trade-off depends on BOTH the registry schema shape (static
prior: which classes CAN be deep / gate-relevant) and the accumulated data shape
(posterior). Named prior art: automatic materialized-view/index selection; ADAPTIVE
INDEXING / database cracking (Idreos — indexes as a side effect of queries); Git's
`git maintenance` (commit-graph/bloom rebuilt by a background optimizer).

Append-only makes the posterior cheap: **no ANALYZE scans — every statistic is
incrementally maintainable at append** (rows never mutate). Collect:

```
at append (O(1) counters): per-tag count/rate; per-class fan-in/out distribution;
  ancestor-set-size histogram (Σ|anc_C| = closure-cost predictor);
  chain metric (fraction of 1-parent/1-child nodes per class = O(n²) risk indicator)
at query: per-seed hit counters; observed CTE cone sizes (what gen-pruning walked)
```

Refines §13.4's two layers into THREE TIERS:

```
tier 1  closure table       classes PINNED by registry declaration (static floor + override)
tier 2  per-seed bitmaps    built LAZILY on first gate query (cracking-style); kept while
                            hit-counters warm, evicted cold; promote ≈ freq × observed-cone
                            > threshold AND predicted Σ|anc| < budget
tier 3  gen-pruned CTE      universal base — always correct; its observed cone sizes FEED
                            tier-2 promotion decisions
```

Honesty notes: HYSTERESIS not oscillation (separated promote/demote thresholds, rate
limits — the adaptive-planner classic failure is plan-flipping); the registry declaration
SURVIVES as pin/floor (stats refine, never silently overrule — behavior stays
explainable); stats table + cached bitmaps are LOCAL-PLANE, rebuildable by replay — **the
store's index advisor is itself a projection of the log**, inheriting the same recovery
story as everything else (drop, replay, re-learn).

### 13.7 Revision (2026-08-07): stats first, tuning later

Scope-down on review: the three-tier ADAPTIVE engine (§13.6 tier 2 — lazy per-seed
bitmaps, promotion/eviction, hysteresis) is automation designed before the manual loop
has run once. V1 is:

- **Collect** the §13.6 stats (nearly free at append; valuable regardless of consumer).
- **Decide manually**: registry pins remain the ONLY materialization mechanism; a human
  reads stats and adjusts pins. Stats output is a RECOMMENDATION, not an action
  ("desc(project-X): 40k walks, avg cone 12k — consider pinning").
- **Defer** the self-tuning tier until the manual loop shows stable rules worth
  automating — if pin adjustments prove rare and obvious, the automation was never
  needed.

Precedent agrees: Postgres ANALYZE collects while DBAs create indexes; Git maintenance
is invoked, not self-triggered. The engine remains two layers (pinned closure +
gen-pruned CTE); §13.6's tier 2 is recorded as the future option it is.
