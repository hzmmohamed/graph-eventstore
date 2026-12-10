> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-28-graph-storage-for-folds-and-reachability.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Graph storage for folds and reachability

**Status:** exploration, 2026-10-28, part three. Follows
[part one](2026-10-28-lean-read-side-grafast-exploration.md) and
[part two](2026-10-28-read-side-without-postgres-and-plan-algebra.md). Nothing decided or built.

**The question (owner).** The event store's query API takes a `tracesTo` filter (events that descend from a given
event). We have no general way to query the inverse, or reachability in general, which authorisation needs. Looking at
`.repos/code-mix-graph` and its query language: is there a graph database, an LSM-tree store or a key-value store that
would serve folds and reachability over the DAG better than Postgres?

**Sources:** `packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (the table, `flat_ids`, the lineage
index, `buildSingleFilterCondition`), `LineageEventFilter.ts`, the memory and SQLite stores' `childrenOf` walks;
`.repos/code-mix-graph/packages/graph/src` (`GraphStorage.ts`, `Steps.ts` `RepeatStep`, `Traversals.ts`); the graph
authorisation design (memory `project_graph_authz_design`, 2026-10-10: a path-algebra policy IR with ↑/↓ labelled hops,
seq, alt, bounded repeat, `unless`, payload predicates) and
[the write authorisation gap](2026-10-11-write-authorization-gap.md).

---

## 0. Summary

1. **We already have the inverse.** Every row stores `flat_ids`, its full ancestor closure, under a GIN
   `jsonb_path_ops` index. "Ancestors of X" is one row read; "descendants of X" is `flat_ids @> [X]`, one index probe.
   That is reachability in both directions. What we lack is **labelled** reachability: which backlink was followed at
   each hop, and path patterns over labels (the path algebra).
2. **An append-only DAG whose edges point only to the past is the best case for materialised closure, and the worst
   case for a graph database's advantage.** Closure is computed once at insert (`closure(e) = parents ∪ ⋃
   closure(parent)`), never maintained, never invalidated. Graph databases don't keep a closure index; they do a BFS
   per query. For reachability on this graph, a row that carries its closure beats pointer-chasing, in any store.
3. **Authorisation checks decompose into a fold and a containment, not a traversal.** "Can principal P act on
   resource R?" is "does R's closure contain any scope that P holds a live grant on?" P's grant set is a fold over the
   relation events that trace to P (a lazy, cached query keyed by P, part two §4), and R's closure is on its row. The
   Zanzibar *check* is an intersection; the Zanzibar *list* is a union of containment probes over P's grants.
4. **The path algebra should be a compiler with two targets, not a database.** To SQL: a single hop by label is a
   `backlinks` lookup, a transitive hop is closure containment, an unbounded labelled chain (rare) is `WITH RECURSIVE`.
   To memory: a BFS over a loaded scope's adjacency, for the client, a Durable Object and tests. The in-memory target is
   what `@codemix/graph` could serve, which is also its limit.
5. **No graph database is worth adopting as the store.** Neptune, Neo4j, Memgraph and FalkorDB are servers with
   nothing to offer an append-only closure-carrying DAG that a key-value store with two keyspaces (log by scope,
   inverted closure by ancestor) doesn't. Two embedded engines are worth knowing as *tools*: **Oxigraph** (SPARQL
   property paths are the path algebra, with `^` for ↑ and `+` for repeat, and it runs as WASM) and **Cozo**
   (embedded Datalog with recursion). **KùzuDB** is the one to reach for if we ever want analytical graph queries over
   an exported subgraph in the browser.
6. **For folds, the store that wins is the one with a range scan by `(scope, position)`.** That's log-shaped access,
   and every LSM/KV store does it natively; Postgres does it with a B-tree. Reachability wants index-shaped access
   (closure containment). A store for this graph has both keyspaces, and whether it's Postgres, DynamoDB, DO-SQLite or
   RocksDB is a deployment profile (part two §1), not a capability question.
7. **Three cheap gaps to close in the current store, whatever comes later:** descendants constrained by the label of
   the hop (`flat_ids @> [X] AND backlinks @> {label: X}` for the immediate hop, a label-path check for deeper ones);
   overlap queries (`flat_ids && grants`) for list-style authorisation, which `jsonb_path_ops` can't serve (an array
   column with an `array_ops` GIN, or a second `jsonb_ops` index); and a `reach(from, pathExpr)` method on the store
   interface, backed by the compiler, so the four stores stay conformant.

---

## 1. What the graph is, and what that implies

| Property | Fact | Consequence |
|---|---|---|
| Nodes | events, content-addressed by `(tag, payload, occurredAt, backlinks)` | A node's identity includes its out-edges |
| Edges | backlinks: labelled, from an event to older events only | The graph is a DAG by construction; no cycles are possible, ever |
| Mutation | append only; no edge or node is ever deleted or rewired (revisions add backlinks to *new* events) | Closure is monotone: computed once per node, never recomputed |
| Depth | bounded by the registry's backlink chains, roughly 5–15 hops from a ping to the organisation | Closures are small (tens of ids), and every path query is bounded |
| Labels | fixed per tag by the registry (`projectCreation`, `actorAccountCreation`, …) | The set of label paths between two tags is finite and known at build time |
| Scope | an event's closure *is* its scope membership | "In project P" = `P ∈ closure(e)`; no join |

The last row is the one that makes authorisation cheap. In Zanzibar, "object X is in folder F" is a tuple that must be
stored and maintained; here it's a consequence of X's ancestry and cannot be false. The "no separate source of truth"
decision in the authorisation design follows from this.

## 2. What the store answers today

| Query | How | Cost |
|---|---|---|
| Ancestors of X (unlabelled) | `flat_ids` on X's row | one row |
| Parent of X by label | `backlinks->>'label'` on X's row | one row |
| Descendants of X (unlabelled), by tag, in a time window | `tag = T AND flat_ids @> [X]` on the `jsonb_path_ops` GIN | one index probe |
| Descendants of several ancestors (AND) | `flat_ids @> [X, Y]` | one probe |
| Descendants of any of several (OR) | `OR` of probes | n probes |
| Children of X by label | `flat_ids @> [X] AND backlinks @> {label: X}` | one probe, then a filter |
| Labelled path X ↑a ↑b Y | not expressed | would be two row reads |
| Labelled path pattern with repeat, alternation, `unless` | not expressed | the path algebra |
| Events in scope S after position F | `flat_ids @> [S] AND sequence_number > F` | one probe, intersected with the sequence index |
| Overlap: events in any of P's grant scopes (`&&`) | not supported by `jsonb_path_ops` (`?|` seq-scans) | needs a second index |

The memory and SQLite stores walk `childrenOf` adjacency built per query, which is fine for a device's few thousand
events and not a general facility.

So "the inverse" exists: `tracesTo` *is* the inverse of ancestry. What's absent is **labels on transitive hops**, and
the small gaps in the last three rows.

## 3. What authorisation actually needs

The path algebra (↑/↓ labelled hops, sequence, alternation, bounded repeat, `ref(relation)`, `unless`, `where`) can
express anything over the graph. The checks that policies will actually compile to are narrower, and they split by
the direction of the transitive part:

| Shape | Example | Compiles to |
|---|---|---|
| **Up a fixed label path** | the project of this survey: `survey ↑assignment ↑projectCreation` | 1–2 row reads of `backlinks`; or `closure(survey)` filtered by tag, if the path is unique for the tag pair (it usually is) |
| **Down, transitive, any label** | everything in project P | `flat_ids @> [P]` |
| **Down, transitive, through a required label path** | events in P that reached it *through* a network model | `flat_ids @> [P, N]` for some N whose `backlinks` names P; the registry knows which tags sit between, so this is closure containment on the intermediate tag's ids |
| **Relation events** | memberships, roles, grants: events with two or more backlinks, one to the principal and one to the scope | a fold over `tag = Membership AND flat_ids @> [P]`, minus revocations: **P's grant set**, keyed by P, cached at a frontier |
| **Check(P, R)** | may P act on R | `closure(R) ∩ grants(P) ≠ ∅` after filtering grants by the relation the policy names |
| **List(P, tag)** | what of tag T may P see | `tag = T AND (flat_ids @> [g₁] OR … OR flat_ids @> [gₙ])` for P's grants, or `flat_ids && grants` with an overlap index |
| **`unless`** | not revoked, not archived | a negated fold (the grant set is already "added minus revoked"); for resource state, a precondition fold from `lineage.ts` |
| **Unbounded labelled chain** | delegation chains, nested groups | the only case needing `WITH RECURSIVE`; bounded by the registry's depth, so `repeat{1,k}` unrolls to k self-joins |

Two things follow:

- **The expensive part of a check is the principal's grant set, and it's a fold.** It's a query of exactly the kind
  part two describes: keyed by principal, scoped by `tracesTo: P`, advanced per read, cached at a frontier. Consistency
  modes (`Latest`, `AtLeast(seq)`, `CausalPast(event)`) are frontier choices on that cache.
- **The resource side is free.** Its closure is on its row; no traversal happens at check time. The RLS reconciler
  compiles a policy to `flat_ids && current_setting('routelab.grants')::text[]` (or an `OR` of containments), with no
  recursion in the database.

The path algebra is still the right IR: it's what policies are written in, it's what the two compilers (§5) consume,
and its analyses (monotone or negated, time-dependent, impact map) are over the IR. It just doesn't need a graph
engine to run.

## 4. The store candidates

### 4.1 What "better than Postgres" would have to mean

For **folds**: fetch a scope's events after a frontier, in order, cheaply. That's a range scan on `(scope, position)`.
Postgres does it as index intersection (closure GIN ∩ sequence B-tree). An LSM store does it as one key range if the
key is `scope || position`, which is strictly better and also what a per-scope log on object storage gives (part two
§1.4).

For **reachability**: closure containment and overlap, plus labelled single hops. Postgres does containment on one
GIN. A KV store does it with an inverted keyspace `anc/<ancestor>/<tag>/<position> → id`, one entry per ancestor per
event (the same write amplification as `flat_ids`, as rows), which gives descendants-by-ancestor as a range scan and
"after position F" for free.

Neither needs a graph engine. What a graph engine adds is a general **pattern matcher over labelled paths** at query
time, which §3 shows we need only for the unbounded chain.

### 4.2 The candidates

| Family | Candidates | Reachability | Folds | Serverless / embedded | Verdict |
|---|---|---|---|---|---|
| **Postgres (today)** | CNPG, RDS, Neon | closure GIN; `WITH RECURSIVE` for the rare chain; no `&&` on pathops | B-tree range + GIN intersection | managed, not scale-to-zero (part one) | **Sufficient.** Close the three gaps (§6) |
| **Per-scope SQLite** | Cloudflare DO-SQLite, D1, libSQL/Turso, `better-sqlite3` | a closure table `(ancestor, descendant)` with two indexes; recursive CTEs | `(scope, position)` primary key: a range scan | DO: one writer per scope, scale to zero; libSQL: embedded replicas | **The Postgres-free profile's store** (W7). Our SQLite store exists; it needs the closure table and the two keyspaces |
| **Serverless KV** | DynamoDB; Cloudflare KV (eventually consistent, no range queries by design, so no) | DynamoDB adjacency-list pattern: `PK=ancestor, SK=tag#position` items; conditional writes on a frontier item for serialisation | `PK=scope, SK=position` range query | fully serverless, pay per request | **Viable** for AWS without Postgres; write amplification = closure size (tens of items per event; transactions cap at 100 items, so a ping batch spans several) |
| **Embedded LSM** | RocksDB, LevelDB, LMDB, Fjall | keyspaces as above, by hand | native | embedded in a long-lived process or a DO, not in Lambda (no shared disk) | A substrate, not a product; only matters for a self-hosted single-node profile |
| **Distributed KV** | FoundationDB, TiKV | as above, transactional across keys | native | servers to run; not serverless | Overkill at our size |
| **Server graph DBs** | Neo4j (Aura), Memgraph, Dgraph, FalkorDB, ArangoDB | BFS per query, no closure index; Cypher/Gremlin patterns | poor: no log-shaped access, events as nodes with properties | servers; Aura has a free/pro tier | **No.** Their advantage (arbitrary patterns, mutable edges) is exactly what this graph doesn't need |
| **AWS Neptune (Serverless)** | openCypher, Gremlin, SPARQL | property paths (SPARQL) | poor | "serverless" but min 1 NCU ≈ $70–100/month | **No**: costs more than the Postgres it would replace |
| **Embedded graph / Datalog** | **KùzuDB** (columnar, Cypher, WASM), **Cozo** (Datalog with recursion, RocksDB/SQLite backends, Node bindings; one-maintainer project), **Oxigraph** (RDF/SPARQL, property paths, WASM), TypeDB | KùzuDB: fast BFS, no closure; Cozo and Oxigraph: recursive rules / property paths, which *are* the path algebra | KùzuDB: columnar scans, good for analytics; the others: not log-shaped | all embeddable; KùzuDB and Oxigraph run in the browser | **Tools, not the store.** Oxigraph or Cozo as a reference executor for the path algebra in tests; KùzuDB for graph analytics over an exported subgraph |
| **Immutable-fact databases** | Datomic, XTDB v2 | Datalog over immutable datoms; time travel | append-only facts; closest philosophy to ours | JVM; Datomic is commercial | Right ideas, wrong runtime. We already have the immutable log; they'd duplicate it |
| **Incremental Datalog / SQL** | Materialize, Feldera, differential dataflow | maintains recursive views incrementally | this is "eager projections with recursion" | Materialize is cloud-only and pricey; Feldera is open source | Only if an authorisation *list* over the whole platform must be kept live; a per-principal cached fold covers our case |
| **`@codemix/graph`** | in-memory property graph, Cypher subset, Gremlin-style steps, Yjs adapter | `repeat`/`shortestPath` by BFS over `getIncomingEdges`/`getOutgoingEdges`, filtering labels after fetching all edges; sync generators | none (not a log) | browser and Node, in memory | **The in-memory target's engine, if we want Cypher syntax there.** Load a scope's subgraph (a few thousand events) and run policy patterns against it on the client or in tests. Its storage adapter interface (`GraphStorage`: `getIncomingEdges`, `getOutgoingEdges`, by id) could be backed by our memory store directly. Not a server store |

### 4.3 The property that decides it

Every store in the table either (a) carries closure on the row and answers reachability by containment, or (b) walks
adjacency per query. For an append-only DAG of bounded depth, (a) is never worse and is usually one index probe
against a BFS. Graph databases are (b) because they're built for mutable graphs, where closure maintenance is the
hard problem. We don't have that problem. So the store should be whatever does (a) plus log-shaped scans in the
deployment profile we want, and today that's Postgres; without Postgres it's per-scope SQLite or DynamoDB.

## 5. The path algebra as a compiler

The authorisation design already proposes `graph-authz/sql` (compiled `WITH RECURSIVE`, index sinks, the RLS
reconciler). The refinement from §3: most of the algebra compiles to no recursion at all.

```
PathExpr ::= up(label) | down(label) | seq(a, b) | alt(a, b) | repeat(a, min, max) | ref(relation) | unless(a) | where(pred)

compileSql(expr, from):
  up(label)                → backlinks ->> label of the current rows                       (row read)
  seq(up(l₁), up(l₂), …)  → chained row reads; or closure(from) ∩ tag(lₙ's target)        (one probe when the label path is unique for the tag pair: the registry says)
  down(any)*               → flat_ids @> [from]                                            (one probe)
  down through tag T       → flat_ids @> [from] joined on T's ids                           (two probes)
  ref(relation)            → the relation's grant fold, keyed by the principal              (a cached query)
  repeat(a, 1, k), k small → k unrolled self-joins
  repeat(a, 1, ∞)          → WITH RECURSIVE (bounded by DAG depth in practice)
  unless(a)                → NOT EXISTS (a)
  where(pred)              → the payload predicate (jsonLogic → SQL, as lineage filters do today)

compileMemory(expr, from): the same, over a loaded scope's adjacency maps (parents by label, children by label, closure sets)
```

Two targets, one IR, one conformance suite: every policy pattern runs on both compilers over the same events and must
agree. That's also what lets a client decide locally whether a button is allowed (the memory target over its cached
scope) while the server decides for real (the SQL target, or the memory target inside a Durable Object).

What `@codemix/graph` offers here is a parser and AST for a Cypher subset, if policies should be *written* in Cypher.
The design decided on its own path-algebra IR; Cypher would be a surface syntax for it, nothing more, and SPARQL's
property-path syntax (`^project/member+`) is closer to the algebra than Cypher's.

## 6. What to do in the current store, independent of everything else

1. **Labelled descendants.** Add a filter option: `tracesTo` with a label on the immediate hop
   (`backlinks @> {label: X}`), and, for deeper hops, a `through: [tagOrId]` that becomes an extra containment.
   Costs nothing at write time.
2. **Overlap for lists.** Add `flat_ids_arr text[]` (or keep jsonb and add a `jsonb_ops` GIN beside the pathops one)
   so `flat_ids && $grants` is indexed. This is what list-style authorisation and RLS need, and `jsonb_path_ops`
   can't do it. Decide which after measuring the index sizes; the pathops index was chosen for size.
3. **A `reach` method on the store interface**, taking the path algebra's IR and returning ids (or a lineage filter),
   implemented by `compileSql` in Postgres and SQLite and by `compileMemory` in the memory and KV stores. The four
   stores stay conformant through one suite.
4. **The grant-set fold** as the first lazy query of part two's kind, keyed by principal, since every check needs it.

None of these needs a new store, and all of them carry over to a per-scope SQLite or DynamoDB store later: the
closure-on-row design is the same there.

## 7. Open questions

1. **Closure size on pings.** A ping's closure (user, device, assignment, survey, project, network, organisation,
   plus their actors) is the write amplification of any inverted-index design. Measure the p99 `flat_ids` length in
   production before choosing DynamoDB-style item-per-ancestor over jsonb-on-row.
2. **Is any policy really unbounded?** If no policy needs `repeat(…, ∞)`, the SQL target has no recursion at all and
   the RLS policies are pure containment. Worth confirming against the policy list before building the recursive
   case.
3. **Where does the grant fold live for RLS?** RLS runs inside Postgres with no access to a TypeScript fold. Either the
   reconciler materialises each principal's grant set into a table the policies read (an eager projection of one small
   fold), or sessions carry it in a setting (`SET LOCAL routelab.grants = …`) computed by gql-api from the cached fold.
   The second keeps one source; the first survives direct database access.
