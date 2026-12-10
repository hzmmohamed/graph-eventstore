> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-05-schema-graph-design-revision/2026-07-02-formal-foundations-graph-sketch.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Formal Foundations — The Schema Graph as a Graph Sketch

**Status:** done — informed revisePayload/upcast landed

> Connecting the EventRegistry's schema graph operations to established mathematics. For further investigation and potential alignment of naming and API with the formal frameworks.

---

## 1. What We Built (Informally)

The EventRegistry defines a **schema graph** — a graph whose nodes are event types and edges are backlink types. The live event store is a **typed graph** (in the sense of Rocha's typed graph theory, ref 13) whose nodes are actual events and edges are actual backlinks, each typed by the schema graph. The schema graph is the **reduced normal form** `ℜ_G` of this typed graph — all same-type vertices contracted into one representative per type.

Operations on the schema graph:
- `.add()` — add a node (event type) with typed edges (backlink types)
- `.reviseStructure()` — modify edges on an existing node
- `.revisePayload()` — modify the data schema at a node
- `.deprecate()` + `.resolve()` — remove a node with forced redirection of edges
- `.addBacklinkToAll()` — add an edge from every node to a target node
- `commutes` — declare that certain paths through the graph must converge

The live event store is a **model** of this schema — every event maps to an event type, every backlink maps to a backlink type, and every commutativity rule is satisfied.

---

## 2. The Formal Framework: Sketch Theory

### What is a sketch?

A **sketch** (introduced by Charles Ehresmann, 1968) is a presentation of a mathematical theory as a graph with additional structure. Formally:

> A sketch S = (G, D, L, C) consists of:
> - G: an underlying graph (nodes and edges)
> - D: a set of designated **commutative diagrams** (paths that must converge)
> - L: a set of designated **limit cones** (universal products/pullbacks)
> - C: a set of designated **colimit cocones** (universal coproducts/pushouts)

A **model** of a sketch is a graph morphism from the sketch to the category Set (or any other category) that:
- Maps nodes to sets (of instances)
- Maps edges to functions (between instance sets)
- Sends designated commutative diagrams to actually commutative diagrams
- Sends designated limit cones to actual limits
- Sends designated colimit cocones to actual colimits

### Our schema graph IS a sketch

| Sketch component | Our implementation |
|---|---|
| G (underlying graph) | Event types as nodes, backlink types as edges |
| D (commutative diagrams) | `commutes` rules on `.add()` — `{ pathA, pathB }` declarations |
| L (limit cones) | Not explicitly used — but structural commutativity (two paths converging to the same ancestor) is a **pullback**, which is a limit |
| C (colimit cocones) | Union backlinks (`["SurveyAccepted", "SurveyRejected"]`) — a coproduct |

A model of our sketch is a live event store: a typed DAG where every event maps to an event type, every backlink maps to a backlink type, and every `commutes` rule is satisfied (paths that should converge do converge to the same event).

### Why this matters

Sketch theory provides:
1. **Formal guarantees** about what operations are "safe" — a sketch morphism (transformation of the schema) that preserves commutativity diagrams is guaranteed to not break existing models
2. **A vocabulary** for discussing schema evolution — adding a commutative diagram is "enriching the sketch," removing one is "weakening" it
3. **Completeness results** — any algebraic theory (finite products, equalizers, etc.) can be presented as a sketch. This means our schema graph + commutativity rules can express any constraint that's algebraically definable

---

## 3. Schema Operations as Graph Transformations

### Algebraic Graph Transformation (AGT)

Our schema operations (`.add()`, `.reviseStructure()`, `.deprecate()`) are formalized in the framework of **algebraic graph transformation** as **graph rewriting rules**.

Each operation is a **span** of graph morphisms:

```
    L ← K → R
```

Where:
- L (left-hand side): the pattern to match in the current schema
- K (gluing graph): what is preserved
- R (right-hand side): what the schema becomes after the operation

| Operation | L (match) | K (preserve) | R (result) |
|---|---|---|---|
| `.add("X", { backlinks: { a: "Y" } })` | empty graph | empty graph | node X + edge X→Y |
| `.reviseStructure("X", { backlinks: { a: "Y", b: "Z" } })` | node X + edge X→Y | node X | node X + edge X→Y + edge X→Z |
| `.deprecate("X", { replacedBy: ["A", "B"] })` | node X + all edges to X | edges to X (preserved until resolved) | nodes A, B + redirected edges |

### The Double-Pushout (DPO) Approach

The `.deprecate()` + `.resolve()` API is a textbook **DPO rewrite** with the **dangling condition**:

> A node can only be deleted from a graph if no edges would be left "dangling" (pointing to a non-existent node).

In our API:
- `.deprecate("SurveyValidated", { replacedBy: [...] })` declares intent to remove the node
- The type system tracks which edges (backlinks from other events) still point to it
- Each `.resolve()` call redirects one edge
- The chain only compiles when no edges remain dangling

This is precisely the DPO dangling condition enforced at compile time via the type system.

---

## 4. Commutativity as Pullbacks

### The categorical view

When we declare:
```typescript
commutes: [
  { pathA: ["terminalAdditionA", "networkModelCreation"],
    pathB: ["terminalAdditionB", "networkModelCreation"] }
]
```

We are declaring a **pullback diagram**:

```
                    TerminalsMerged
                   /               \
          terminalAdditionA    terminalAdditionB
                 /                     \
        TerminalAdded(A)        TerminalAdded(B)
                 \                     /
          networkModelCreation  networkModelCreation
                   \               /
                    NetworkModelCreated  ← must be the SAME instance
```

This is a **pullback**: `TerminalsMerged` is the pullback of `TerminalAdded(A)` and `TerminalAdded(B)` over `NetworkModelCreated`. The commutativity requirement says the diagram must commute — both paths from `TerminalsMerged` to `NetworkModelCreated` must land on the same event.

### Conditional commutativity as partial pullbacks

Our `{ key, narrow }` mechanism — where commutativity rules apply only for specific union variants — is a **partial pullback**. The diagram commutes only when the coproduct (union) resolves to a specific variant. This is formalized as a **conditional equation** in sketch theory: the commutativity holds subject to a condition on the coproduct injection.

---

## 5. Union Backlinks as Coproducts

A union backlink `survey: ["OnboardSurveyStarted", "FrequencySurveyStarted"]` is a **coproduct** (disjoint union) in the schema graph. The edge from `VehicleEnteredQueue` to the survey event factors through the coproduct:

```
VehicleEnteredQueue → (OnboardSurveyStarted + FrequencySurveyStarted)
```

The `{ key, narrow }` mechanism in commutativity rules is the **injection function** of the coproduct — `{ key: "survey", narrow: "OnboardSurveyStarted" }` selects the specific injection, allowing rules to be defined per-variant.

---

## 6. The Instance Graph as a Model

The live event store is a **model** of the sketch in the category of directed acyclic graphs (DAGs). Formally:

> A model M: S → DAG assigns:
> - To each event type node in S, a set of event instances (with the same tag)
> - To each backlink type edge in S, a function mapping each event instance to its backlink target instance
> - Such that every commutative diagram in S commutes in M (paths converge to the same instance)

The append operation is a **model extension** — adding a new element to the model (a new event instance) that is consistent with the sketch (backlink targets exist, tags match, commutativity holds).

The immutability constraint (append-only) means models only grow — elements are never removed. In formal terms, the model is a **filtered colimit** of its append history.

---

## 7. Schema Evolution as Sketch Morphisms

When we `.reviseStructure()` or `.deprecate()`, we're transforming the sketch. A **sketch morphism** f: S₁ → S₂ maps:
- Nodes of S₁ to nodes of S₂
- Edges of S₁ to edges of S₂
- Commutative diagrams of S₁ to commutative diagrams of S₂

Not every schema change is a sketch morphism:
- `.add()` (adding a node) is always safe — it extends the sketch without breaking existing models
- `.reviseStructure()` (adding an edge) is safe — existing models trivially satisfy new edges (old events get the missing backlink via `migrate`)
- `.reviseStructure()` (removing an edge) weakens the sketch — existing models over-satisfy (they have extra edges the sketch no longer requires)
- `.deprecate()` (removing a node) is only safe if the dangling condition is met — `.resolve()` ensures this

This connects to the **covariance/contravariance** of schema evolution:
- Adding structure (new nodes, edges, commutativity rules) is **covariant** — new models must satisfy more, old models may need migration
- Removing structure (deprecated nodes, removed edges, dropped rules) is **contravariant** — old models over-satisfy, no migration needed for the removed parts

---

## 8. Naming Alignment with Mathematics

| Our term | Mathematical term | Notes |
|---|---|---|
| Schema graph | **Type graph** or **sketch** | "Sketch" if commutativity rules are included |
| Event type | **Node** of the sketch | — |
| Backlink type | **Edge** (morphism) of the sketch | Directed, from child to parent |
| `commutes` rule | **Commutative diagram** in the sketch | Or **pullback diagram** specifically |
| Union backlink | **Coproduct** | Disjoint union of target types |
| `{ key, narrow }` | **Coproduct injection** | Selects a specific variant |
| `convergesTo` | **Pullback** | Two paths share a common limit |
| Live event store | **Model** of the sketch | A structure-preserving functor S → DAG |
| Single event | **Element** of the model | An instance of a node type |
| Append | **Model extension** | Adding an element consistent with the sketch |
| `.add()` | **Sketch extension** (add node + edges) | — |
| `.reviseStructure()` | **Sketch morphism** (modify edges) | With DPO-style application |
| `.deprecate()` + `.resolve()` | **DPO rewrite** with **dangling condition** | Node deletion with edge redirection |
| `.seal()` | **Sketch completion** | No further modifications; ready for models |
| `.addBacklinkToAll()` | **Universal edge** (from every node to target) | A natural transformation component |

### Potential API alignment

Some potential renamings to align with the mathematics (for consideration, not recommendation):

| Current | Mathematical alternative | Assessment |
|---|---|---|
| `commutes` | `pullback` or `diagram` | "commutes" is more readable; keep it |
| `convergesTo` | `pullbackOver` | More precise but less intuitive; keep `convergesTo` |
| `seal` | `complete` | "Seal" is more evocative of the irreversibility; keep it |
| `schema graph` | `sketch` | "Sketch" is the precise term; consider adopting in technical docs |
| `backlink` | `morphism` or `edge` | "Backlink" is domain-specific and intuitive; keep it |

Assessment: **The current naming is good.** It prioritizes developer readability over mathematical precision. The formal terms are useful for documentation, academic references, and reasoning about properties — but the API should stay developer-friendly. The only term worth adopting is **"sketch"** in technical documentation when referring to the schema graph with its commutativity rules.

---

## 9. Academic References

### Primary — Sketch Theory

1. **Barr, M. & Wells, C. (1990, 1999).** *Category Theory for Computing Science.* Prentice Hall / Les Publications CRM. — Chapter 4 covers sketches, models, and the relationship between sketches and algebraic theories. The most accessible introduction for computer scientists. Available online.

2. **Ehresmann, C. (1968).** "Esquisses et types des structures algébriques." *Bul. Inst. Polit. Iaşi.* — The original introduction of sketches. Historical reference; the modern treatment in Barr & Wells is more practical.

3. **Makkai, M. & Paré, R. (1989).** *Accessible Categories: The Foundations of Categorical Model Theory.* AMS. — Develops the theory of accessible categories and locally presentable categories, which generalizes sketch theory. Heavy but foundational.

4. **Adámek, J. & Rosický, J. (1994).** *Locally Presentable and Accessible Categories.* Cambridge University Press. — The standard reference for the connection between sketches and locally presentable categories. Proves that every sketch has a category of models that is accessible.

### Primary — Algebraic Graph Transformation

5. **Ehrig, H., Ehrig, K., Prange, U., & Taentzer, G. (2006).** *Fundamentals of Algebraic Graph Transformation.* Springer EATCS Monographs. — The comprehensive reference for DPO graph rewriting, typed graph grammars, and the categorical foundations. Directly applicable to our schema operations.

6. **Corradini, A., Montanari, U., Rossi, F., Ehrig, H., Heckel, R., & Löwe, M. (1997).** "Algebraic Approaches to Graph Transformation, Part I: Basic Concepts and Double Pushout Approach." In *Handbook of Graph Grammars and Computing by Graph Transformation.* — Detailed treatment of DPO rewriting with the dangling condition. Directly applicable to `.deprecate()` + `.resolve()`.

### Secondary — Type Graphs and Schema Evolution

7. **Heckel, R. (2006).** "Graph Transformation in a Nutshell." *Electronic Notes in Theoretical Computer Science* 148(1). — A concise tutorial on typed graph transformation. Good starting point for understanding how our schema graph operations formalize.

8. **Roddick, J.F. (1995).** "A Survey of Schema Versioning Issues for Database Systems." *Information and Software Technology* 37(7). — Comprehensive survey of schema evolution problems in temporal databases. The migration strategies (our `migrate` effect) are classified here.

9. **Diskin, Z. & Kadish, B. (1997).** "Variable Set Semantics for Keyed Generalized Sketches." *Data Knowledge Engineering* 23(3). — Extends sketch theory with variable sets, relevant to our union backlinks (coproducts with variable membership).

### Tertiary — Category Theory Background

10. **Mac Lane, S. (1971).** *Categories for the Working Mathematician.* Springer GTM. — The standard reference for pullbacks, pushouts, limits, colimits. Chapter V (Limits) is directly relevant to our commutativity constraints.

11. **Awodey, S. (2010).** *Category Theory.* Oxford University Press. — More accessible than Mac Lane. Good for understanding the categorical concepts (pullbacks, coproducts) that our API implements.

12. **Leinster, T. (2014).** *Basic Category Theory.* Cambridge University Press. — The most accessible introduction. Freely available on arXiv.

### Applied — Typed Graphs and Graph Databases

13. **Rocha, R.C.O.** "Typed Graph Theory: Extending Graphs with Type Systems." Preprint, University of Edinburgh. — Formalizes typed graphs where every vertex `v:τ` has a type from a type set T and operations are restricted by type. The **reduced normal form** (contract all edges between same-type vertices) is exactly our schema graph — the type-level view of the event store. Key results: (a) the reduced normal form is unique (Theorem 2.11 + Corollary 2.12), proving the schema graph is a faithful summary; (b) **type-induced subgraphs** (`G[T']`) correspond to our `LineageEventFilter` — selecting events of specific types within a subgraph; (c) the **vertex substitution rule** (Def 3.1) formalizes entity interchangeability — all instances of a type are structurally equivalent at the schema level, which is the formal basis of "entity IDs are creation event IDs"; (d) **type-restrictive chromatic number** for reduced forms equals `|T|` (Theorem 4.4), relevant to authorization partitioning by scope. Limitation: the paper treats undirected graphs; our DAG is directed. Also does not address commutativity constraints — sketch theory (refs 1-4) is better suited there.

14. **Angles, R. & Gutierrez, C. (2008).** "Survey of Graph Database Models." *ACM Computing Surveys* 40(1). — Survey of graph data models. The "typed graph" model section is relevant to our schema graph / instance graph distinction.

15. **Hartig, O. (2014).** "Reconciliation of RDF* and Property Graphs." — Discusses typed property graphs with schema constraints, similar to our schema graph with commutativity rules.

### To Explore — Typed Directed Graphs and DAG Algebra

16. **Ehrig, H., Ehrig, K., de Lara, J., Taentzer, G., Varró, D., & Varró-Gyapay, S. (2005).** "Fundamental Theory for Typed Attributed Graph Transformation." In *ICGT 2004*, LNCS 3256. Springer. — Extends Ehrig's algebraic graph transformation to **typed attributed directed graphs**: a typed graph is a directed graph G with a graph morphism `type: G → TG` to a type graph TG, plus attribute mappings from nodes to data values. This is the closest formal match to our event store — the type morphism is the event tag, the attribute is the payload, the type graph is our schema graph. Proves all fundamental results (Local Church-Rosser, Parallelism, Concurrency, Critical Pair Lemma) hold for this setting via adhesive HLR categories. Worth exploring because it fills the gap left by Rocha (undirected only) and provides the categorical machinery for our `.reviseStructure()` and `.deprecate()` operations.

17. **Ehrig, H., Ehrig, K., Prange, U., & Taentzer, G. (2006).** "Fundamental Theory for Typed Attributed Graphs and Graph Transformation based on Adhesive HLR Categories." *Fundamenta Informaticae* 74(1). — Journal version of the above. Shows that the category of typed attributed graphs is an instance of adhesive HLR categories, which means all graph transformation results apply. The adhesive HLR framework is the most general setting that covers our schema operations.

18. **Fiore, M. & Campos, M.D. (2013).** "The Algebra of Directed Acyclic Graphs." In *Computation, Logic, Games, and Quantum Foundations*, LNCS 7860. Springer. ([arXiv:1303.0376](https://arxiv.org/pdf/1303.0376)) — Develops the algebraic theory of DAGs as a free algebra, with operations for composition and substitution. Less directly applicable to our typed schema than Ehrig, but provides algebraic foundations for the append operation on our event DAG. The free algebra characterization could formalize what it means for our event store to be "append-only" — the DAG grows monotonically under the free algebra's operations.

19. **Corradini, A., Ehrig, H., Löwe, M., Montanari, U., & Padberg, J. (1996).** "The Category of Typed Graph Grammars and its Adjunctions with Categories of Derivations." In *TAGT 1994*, LNCS 1073. Springer. ([PDF](https://link.springer.com/content/pdf/10.1007/3-540-61228-9_79.pdf)) — Defines typed graph grammars categorically and shows the three categories (typed graphs, typed graph grammars, derivations) are related by left-adjoint functors. Worth exploring because our CommandRegistry (grammar) producing events (derivations) in a typed event store (typed graph) mirrors this three-category structure.

---

## 10. Further Investigation

### Open questions for the formal framework

1. **Is our sketch finitely presentable?** If so, the category of models (event stores satisfying our schema) is locally finitely presentable, which gives us strong completeness and compactness results. Given that our schema graph is finite (finite events, finite backlinks), the answer is likely yes.

2. **Can conditional commutativity (`{ key, narrow }`) be expressed in standard sketch theory?** Sketches with conditional equations exist (Johnstone, "Sketches of an Elephant") but are less well-studied. Our `narrow` mechanism may require a non-standard extension.

3. **What is the precise relationship between our `convergesTo` shorthand and pullbacks?** `convergesTo` says "both paths reach the same ancestor of type X" — this is a pullback over the terminal object (the ancestor type). But the paths are not fixed — any path will do. This is closer to a **connected component** constraint than a standard pullback.

4. **Can the DPO dangling condition for `.deprecate()` be verified at the type level in TypeScript?** We claim the type system tracks unresolved dependents. Verifying this formally would require showing that the type parameter encoding is a faithful representation of the graph's edge structure.

5. **Are there sketch operations we haven't considered?** Sketch theory defines operations like **sketch sum** (disjoint union of sketches — relevant to subdomain composition?) and **sketch product** (shared structure — relevant to cross-cutting concerns?). These might inform future API design.
