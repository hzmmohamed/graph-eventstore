> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-authorization-as-path-queries.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Authorization as path queries over the event DAG

**Status:** exploration, 2026-10-28, part four. Follows
[part three](2026-10-28-graph-storage-for-folds-and-reachability.md), which described authorization checks in terms
of a principal's "grant set". The owner objected: an authorization check is a reachability query, nothing else. This
document takes that formulation apart and puts it back together precisely, with the current event model as the
example.

**The owner's formulation.** "Can FR X see assignment Y" is: there is a path between `AssignmentCreated(Y)` and
`UserAccountCreated(X)` that passes through the project Y belongs to, and there is no other path between a revocation
event and that same project and account.

**Sources:** `packages/events/src/events.ts` (`FieldResearcherDesignatedOnProject`, `FieldResearcherPlannedOnProject`,
`FieldResearcherRemovedFromProject`, `OrganizationMemberJoined`, the assignment events), the Postgres store's
`flat_ids` closure and `buildSingleFilterCondition`, `CommandBuilder`'s `captureContext`, the graph authorization
design (memory, 2026-10-10) and [identity, authz and PII seams](2026-08-06-identity-authz-pii-seams.md).

---

## 0. Summary

1. **The formulation is right, with one word made precise: "path" means a labelled path with a direction at each hop,
   not connectivity.** In this DAG every two events are connected if you ignore direction and labels: both trace to
   the organisation, both have actors. "A path from Y to X through P" only means something as
   `Y ↑project P ↓project M ↑account X`, where M is a designation event. Direction and labels are the policy; without
   them reachability says yes to everyone.
2. **Every "up, then down, then up" path is one containment probe.** The join node M, where the path turns, is a
   common descendant of P and X, so `flat_ids @> [P, X] AND tag = Designation` finds every candidate in one index
   probe. No traversal. The labels are then checked on M's own `backlinks` (one row), which is essential: the admin
   who designated someone is *also* in that designation's closure, as its actor.
3. **Revocation is a path from the revocation to the designation, and the model already has it that way.**
   `FieldResearcherRemovedFromProject` backlinks the designation it removes, not the (project, account) pair. So "not
   revoked" is `NOT EXISTS (flat_ids @> [M] AND tag = Removed)`: one more probe, exact, with re-designation after a
   removal handled structurally (a new M, with no removal in its cone). The pair-based form the owner described would
   need time ordering to tell a removal from a later re-designation; the designation-anchored form doesn't.
4. **A check is therefore three probes and two row reads, with no recursion.** Deeper policies (roles, groups,
   assignment to an individual FR) add a V per relation, each a probe; recursion appears only for unbounded chains
   (nested groups), which no current policy has.
5. **"Grants" was the name of an evaluation plan, not a stored thing, and the name was wrong.** The same path query
   can be evaluated from the resource end (per check) or from the principal end (once per request, reused across the
   hundreds of checks a list screen makes, and cached at a frontier). The principal-end prefix,
   `X ↓account M unless M ↓ Removed`, is what part three called the grant set. Nothing is stored; it is a memo of a
   path query's partial result, which is exactly what a projection is. It is the only tractable way to answer *list*
   questions ("every assignment X may see"), and the natural unit for sync (what to replicate to X's phone).
6. **Write-side authorization is a precondition like any other.** A command's `.require()` already takes lineage
   filters and a fold, and `captureContext` pins what the fold read, so a removal that lands between the check and
   the append makes the append conflict. Authorization needs no new machinery on the write side; it needs policies
   compiled to filters.
7. **Negation is the only subtle part, and the graph makes it tractable.** The positive half (a designation exists) is
   monotone: more events never make it false. The negative half (no removal) is not. Any answer is therefore "as of
   frontier F", and the removal, being a descendant of the designation, is in the designation's cone, so a reader who
   holds M's cone up to F can decide. For reads, F is the consistency token; for commands, F is "now" under the
   append lock; on a phone, F is its sync frontier and the server stays the authority.

---

## 1. What a "path" has to mean here

Take the owner's example literally, on the current model:

```
AssignmentCreated(Y) ──projectCreation──▶ NetworkSurveyProjectCreated(P)
                                                   ▲
FieldResearcherDesignatedOnProject(M) ──projectCreation──┘
             │ userAccountCreation ──▶ UserAccountCreated(X)
             │ designatedBy ───────▶ UserAccountCreated(A)        A: the admin who designated X
FieldResearcherRemovedFromProject(R) ──fieldResearcherDesignation──▶ M
             │ actorAccountCreation ──▶ UserAccountCreated(A')
```

Backlinks point to the past. Y and X are not connected by any directed path: neither is an ancestor of the other.
They *are* connected through M, which descends from both: the path is Y ↑ P ↓ M ↑ X, up-down-up. The downward hop is
what makes it a path query and not a closure lookup.

Now drop labels and direction. Y traces to P, P traces to the organisation O, X traces to... the organisation too
(`OrganizationMemberJoined`), and so does every account that ever did anything in O. Y and X are connected through O.
So are Y and every member of every other project in O. Undirected, unlabelled connectivity in this DAG is a constant
`true` for anything in the same organisation, and nearly so platform-wide. The policy is entirely in the constraints:

| Constraint | Why it's load-bearing |
|---|---|
| Hop 1 goes **up** from Y along `projectCreation` | Y's project, not any project Y's actors also work on |
| Hop 2 goes **down** from P to an event of tag `FieldResearcherDesignatedOnProject` | A designation, not a survey, not an assignment, not another member's removal |
| Hop 3 goes **up** from M along `userAccountCreation` specifically | M also has `designatedBy → A`. "X is in M's closure" would make the designating admin a designated FR |
| `unless` M has a `FieldResearcherRemovedFromProject` descendant | The negative half |

So: authorization is a **regular path query with inverse and negation** over labelled edges, evaluated at a frontier.
That is the path-algebra IR of the 2026-10-10 design (↑/↓ labelled hops, seq, alt, bounded repeat, `unless`, `where`),
and it is why the design rejected Zanzibar's stored tuples: the tuple `member(P, X)` is M, already in the log.

## 2. Why the turn in the path is one index probe

The path turns at M. M is a common descendant of P and X, so `closure(M) ⊇ {P, X}`. The store indexes exactly that:

```sql
-- every candidate designation of X on P, one GIN probe
SELECT id, backlinks FROM events
WHERE tag = 'FieldResearcherDesignatedOnProject'
  AND flat_ids @> '["P", "X"]'
```

Then the label check on each candidate's row: `backlinks->>'userAccountCreation' = 'X'`. (The probe over-approximates
by including designations where X is only the actor; the row check removes them. With one or two candidates it
doesn't matter; for a principal-anchored list it does, see §4.)

The general fact: **an up*-down-up* path between two events is a common descendant of the two, constrained by tag and
by the labels of its immediate backlinks.** Every V in a policy is one probe. A policy with k relation hops (roles,
groups) is k probes chained through row reads. The closure index turns regular path queries of this shape into joins
with no recursion. Recursion is needed only when a relation can nest unboundedly (groups in groups); then it is a
`WITH RECURSIVE` bounded by the DAG's actual depth, or an unrolled `repeat{1,k}`.

This is the content of part three's claim that no graph database is needed: a graph engine would BFS from P over its
thousands of descendants to find the one that also has X above it; the closure index asks for both at once.

## 3. Revocation, precisely

The owner's phrasing: "no other path between a revocation event and the same project and the user account". Two ways
to model that, and the model has already chosen the better one.

**(a) The removal backlinks the designation.** `FieldResearcherRemovedFromProject.fieldResearcherDesignation → M`.
Then revocation is a path R ↑ M, and "not revoked" is:

```sql
NOT EXISTS (SELECT 1 FROM events WHERE tag = 'FieldResearcherRemovedFromProject' AND flat_ids @> '["M"]')
```

A re-designation after a removal is a new designation M₂ with its own cone; R is in M₁'s cone, not M₂'s. Correct by
structure, with no reference to time.

**(b) The removal backlinks the pair** (`project → P`, `account → X`). Then "revoked" is itself a V: a common
descendant of P and X of tag Removed, one probe. But designate, remove, designate again leaves P and X with one
removal and two designations, and nothing structural says which designation the removal cancels. You'd compare
`occurredAt`, which two devices can disagree on, or `sequence_number`, which has no causal meaning across devices.

So (a) is right, and it is what the registry does. The rule it illustrates for every relation we add: **a revoking
act backlinks the act it revokes.** That is also the "acts, one command one event, retract backlinks its subject"
discipline from the network domain, applied to access.

One consequence for the fold view (§4): the designation M and its removal R are both in M's cone, so a fold keyed by
designation (`added`, then `removed`) is the per-key fold of a lazy query, and the cone is tiny.

## 4. Anchoring: the same query, two plans

A path query is symmetric in principle; the evaluation isn't. For the check "may X see Y":

| Plan | Steps | Cost | Good for |
|---|---|---|---|
| **Resource-anchored** | read Y's row → P; probe designations with `[P, X]`; label-check; probe removals for each M | 1 row + 2 probes | one check |
| **Principal-anchored** | probe designations with `[X]` → all of X's designations (tens); label-check; probe removals; collect their projects S; then for each Y: `P(Y) ∈ S` from Y's row | 2 probes once, then 1 row read per Y | many checks for one X; **lists**; sync |
| **Meet in the middle** | `closure(Y) ∩ up(project)(designations of X)` | the same as principal-anchored | the same |

The principal-anchored prefix, `X ↓userAccountCreation [Designation] unless ↓[Removed]`, evaluated to the set S of
projects, is what part three called "grants". The word was wrong because it suggests a stored relation. It is a
**memo of a path query's prefix at a frontier**, held because:

- a list screen makes hundreds of checks for one X per request (X is a unary value, in Grafast's sense: compute its
  prefix once);
- the *list* question ("which assignments may X see") can only be answered from X's end: it's
  `tag = AssignmentCreated AND flat_ids && S`, the overlap probe part three §6 asks for;
- the sync question ("which events go to X's phone") is the same list over every tag, the SyncGate's down-set;
- it changes rarely (a designation a week), so caching it at a frontier and advancing it through X's cone is cheap,
  and it is exactly a lazy per-key query (part two §4, kind 3).

None of that changes what authorization *is*. The policy stays a path expression; the plan chooses the anchor; the
compiler emits probes. Zanzibar's "userset expansion" is this plan over stored tuples; ours is over the log.

## 5. The write side: authorization is a precondition

A command already declares preconditions as lineage filters plus a fold, and `captureContext` pins the events those
filters matched, so the append fails if a matching event arrives in between. "X may create an assignment on P" is:

```
filters:  designation: { tag: Designation, tracesTo: { project: [P], account: [X] } }
          removal:     { tag: Removed,     tracesTo: { designation: <ids from the fold above> } }   (chained, one fetch)
fold:     some designation with backlinks.userAccountCreation = X and no removal in its cone
```

If an admin removes X while X's command is in flight, the removal matches the `removal` filter above the pinned
sequence, and the append conflicts. That is serializable authorization with no lock and no separate store, and it
needs nothing the command builder doesn't already have. What's missing is the compiler from policy IR to these filter
sets, so policies aren't hand-written per command.

The chained filter (the second depends on ids from the first) is the one shape the current single-fetch
`captureContext` doesn't express directly; it's the "chain hops, fetch once" pattern, and `flat_ids @> [P, X]` makes
the second filter unnecessary for this policy: the removal probe can be `tag = Removed AND flat_ids @> [P, X]`
(a removal of any of X's designations on P), which the fold then pairs with its designation by `backlinks`.

## 6. Negation, frontiers and partial knowledge

The positive half of a policy is **monotone**: once a designation exists, more events never make the path disappear.
The negative half is **anti-monotone**: a removal can arrive at any time. Three consequences:

1. **Every answer carries a frontier.** "X may see Y as of F." On the server, F is the consistency token the read
   carries (read-your-writes: the designation's own id, so a freshly designated FR sees the project at once) or the
   append lock (commands). Freshness classes bound how stale a *positive* answer may be; a removal is visible within
   the class's window.
2. **The removal lives in the designation's cone.** A reader that has M's cone complete up to F can decide "not
   removed as of F" soundly. That is the memory note's point that negated clauses need the event's causal cone, not
   a global sequence: a phone that received M but not its cone's tail cannot say "not removed", only "not removed as
   far as I know, as of my sync frontier". The sync protocol already ships cones (ancestor closures); for negation it
   must ship *descendant* tails of the relation events a principal depends on, which is the principal-anchored list
   again.
3. **The server is the authority; the client is a predictor.** A phone evaluates the same path query over its local
   events to decide what to show and what to let the FR start; the server re-evaluates on every command and every
   read. A removal the phone hasn't seen produces a rejected command, not a security hole. This is the same split as
   optimistic updates (part one §7).

Historical questions fall out for free: "could X see Y on date D" is the same path query with `occurredAt < D` on
every filter. The access history is the log.

## 7. What this changes in parts two and three

- Part three §3 and §6.4: replace "grant set" with "the principal-anchored prefix of the policy's path expression,
  memoised at a frontier". Same mechanism, honest name. (Left as written; this document is the correction.)
- The `reach(pathExpr)` store method (part three §6.3) is the right primitive, and its compiler should recognise the
  V shape and emit a two-id containment probe instead of two probes joined.
- The overlap index (part three §6.2) is required for lists and for sync, not optional.
- Part two's lazy query layer gets its first mandatory query: the per-principal prefix, keyed by account, advanced
  through the account's cone.

## 8. Open points

1. **Policies as data.** Write the three policies in play now (FR sees project; FR sees own assignment, which is a
   two-hop path `Y ↑assignee X` with no project at all; org admin sees everything in the organisation, `Y ↑* O ↓ Join
   ↑ X` with a role predicate) in the path-algebra IR and compile them by hand to SQL, as the conformance fixtures for
   the compiler.
2. **Group and role relations** don't exist in the model yet. When they do, follow §3's rule: a revoking act
   backlinks the act it revokes.
3. **Label-aware closure.** If label checks on candidate rows ever dominate (large organisations, many actors), a
   second closure keyed by `(label-path, ancestor)` would make the probe exact. Not needed at our sizes; noted so
   the option isn't lost.
