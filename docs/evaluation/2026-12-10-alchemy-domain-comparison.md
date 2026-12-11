# graph-eventstore and Alchemy's domain package (beta.88): comparison and direction

**Date:** 2026-12-10. **Status:** research for the owner. Documents only; no library code was changed.

> **Superseded in part (2026-12-11).** Point 8 below and section 4.1 map Alchemy's object per aggregate onto "our
> object per scope root" (todo C01): the owner rejected declared scopes, C01 is withdrawn, and placement is derived
> ([`../architecture/dynamic-placement.md`](../architecture/dynamic-placement.md)). The todos of section 5 are
> consolidated, with their ids, milestones and dependencies, in
> [`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md): the surface todos S01–S03 are now
> U01–U03, C17–C19 are merged into L10, L09, L05 and L06, and C20 is withdrawn. Rule kinds are named, not numbered
> (R1 "invariant" is now `Rule.always`).

**Read for this.**

- Alchemy `@alchemy.run/domain` **2.0.0-beta.88** (npm `latest`, published 2026-12-03; tag `v2.0.0-beta.88` of
  `github.com/alchemy-run/alchemy`, directory `packages/domain`). Files were fetched one at a time from the tag.
  `alchemy.run` did not answer from this machine, so the release posts were read from their sources in the same
  repository (`website/src/content/docs/blog/2026-12-01-beta-88.md`, `2026-11-12-beta-87.md`,
  `2026-11-01-beta-85.mdx`) and the manual from `website/src/content/docs/domain/*.mdx`.
- The older copy vendored in RouteLab (`.repos/alchemy`, commit `bb8eaa23`, 2.0.0-beta.84), for the difference.
- This repository at `ad8d210`: `docs/evaluation/2026-12-10-interface-evaluation.md`, the module map and analysis,
  `docs/architecture/cloudflare.md`, `effect-features.md`, the rebuild todos and the contract rules, and the
  source files named below.

**How deep the reading went.** Read in full: the manual pages *Verifying a model* and *Cloudflare Durable Objects*,
the three release posts' Domain sections, `alchemy/src/Workers/ObjectHost.ts`. Read in part (header comments,
option types, exports): `Verify.ts`, `Verify/internal/Histories.ts`, `Explore.ts`, `Explore/internal/Search.ts`,
`Prove.ts`, `Prove/internal/Induction.ts`, `Platform.ts`, `Rivet/index.ts`, the manual pages *Decision*, *Query*,
*MCP*, *Offline and local first*. Not read: the prover's internals (`Prove/internal/*`, about 1.5 MB of
TypeScript), `Explore/internal/ModelSearch.ts` beyond its types, `Kernel.ts`, `DurableObjects.ts`, and the
180 KB page *What can be verified*. Section 7 lists what is unverified.

---

## Summary

1. **Alchemy's domain package grew about fivefold in six weeks.** 27 source files at beta.84; 129 at
   beta.88. New since the vendored copy: `Verify`, `Prove` and `Explore`; `Decision` (one command across several
   aggregates, committed in two phases); `Query`; generated HTTP, MCP, AI-tool, CLI, Foldkit and Effect UI
   surfaces; rewrites, compaction and crypto-shredding; deploy-time backfill and layout upgrades; and three hosts
   besides memory (Cloudflare Durable Objects, Rivet, Effect Cluster) behind one host-neutral object contract.
2. **"Verify" is not a property test over permutations of events.** It is three engines behind one call. `Prove`
   reads the TypeScript source of `decide`, `evolve` and the rules, executes it symbolically and asks the Z3
   solver whether any state and any input break a rule: an inductive proof, unbounded in the number of commands.
   `Explore` runs every sequence of up to two caller commands through the Apis, with the solver picking the
   values, and with delivery faults (each event delivered twice, concurrent reactions reordered, saga steps run
   twice, schedules late). Then 200 seeded random walks of up to 12 commands. Every sequence found is run again on
   the real model, and a broken rule is printed as the shortest sequence and as a pasteable story.
3. **What it cannot see is exactly what this library is about.** A rule across instances is only searched, never
   proved. Queries, projections' tables and streams are "left out". Local copies and device-decides sync are
   declared out of scope in their manual. A cross-instance command needed a new construct with a two-phase commit.
   Their own example still models username uniqueness as a claim aggregate.
4. **The same idea carries over to a DAG, and in four places the DAG makes it better.** (a) Legal orders are the
   linear extensions of the backlink DAG, so "every order" is defined and enumerable for small histories.
   (b) Independence comes for free twice: backlinks say which events cannot be swapped, and a command's pinned
   filters say exactly which commands conflict (`filterMatcher` computes it). (c) Content addressing gives
   canonical state fingerprints and shrinking that leaves every remaining id unchanged. (d) For folds written in
   the intent algebra, order-independence holds by construction once T36 lands, so it needs no search at all.
5. **In three places it is harder.** There is no state object, so a rule needs a fold or query to speak about
   (the query registry comes first). The space is larger: orders times stale snapshots times replicas. And
   without a solver, values are sampled, so a boundary a precondition tests can be missed. Matching `Prove`
   itself is not a realistic goal; a spike to reuse it is proposed instead.
6. **One rule class has no Alchemy counterpart and should be the headline: rules under merge.** A precondition
   is checked where the command runs. The sync hub inserts replicated events without re-deciding them
   (`SyncServer.ts:363-366`). So a rule can hold on every single store and break when two devices decide offline.
   The harness can classify every rule as *holds under merge* or *needs coordination*, with the two-branch
   counterexample. Aggregates cannot ask this question.
7. **Deployment: Alchemy is four small files and `alchemy deploy`.** The integration point for this library is
   not their `Platform` port (it is aggregate-shaped) but the layer under it, `alchemy/Workers/ObjectHost`: an
   object with transactional key-value storage, alarms and sockets, provided by Cloudflare, Rivet, Effect Cluster
   and memory. A scope object written against it runs on all four. The SQLite route of `cloudflare.md` stays the
   fast path on Cloudflare. RouteLab's own stack already deploys with Alchemy (beta.85) on Lambda and Postgres,
   a target Alchemy's domain package does not host.
8. **(Superseded: declared scopes were rejected.)** **Scope decision C01 maps cleanly:** their object per aggregate instance is our object per scope root; their
   `Decision` is our cross-scope command, and its shipped protocol (a primary, prepare, one committing write,
   recovery by re-running, no timeouts) is the reference for C01's "two-step protocol" option.
9. **Proposal:** a new wave 7 "Rules" (V01–V10) whose first four todos need no query registry; four additions to
   wave 6 (C17–C20) for the Alchemy host and the deploy experience; a wave 8 "Surfaces" (S01–S03, now U01–U03). Ranked list
   in section 5.

---

## 1. What Alchemy's domain package is now

### 1.1 Size and shape

| | beta.84 (vendored, 2026-10-27) | beta.88 (2026-12-03) |
|---|---|---|
| Source files in `src/` | 27 | 129 |
| npm package | not checked | 651 files, 10.2 MB unpacked |
| Dependencies | none of note | `z3-solver` 5.3.3, `oxc-parser` 0.141.0 (loaded only when a verification runs) |
| Peers | `effect`, `alchemy` | `effect ~4.2.0`, `alchemy` (exact), optional `@alchemy.run/{cloudflare,rivet,effect-cluster,aws,gcp}`, `foldkit`, `@effect/sql-pg` |
| Entry points | `.` | `.`, `./Verify`, `./Prove`, `./Explore`, `./Cloudflare`, `./Rivet`, `./EffectCluster`, `./AWS`, `./GCP`, `./Ai`, `./Http`, `./Cli`, `./Foldkit`, `./EffectUI`, `./Story` |

Largest files: `Prove/internal/Models/Fibers.ts` (263 KB), `DurableObjects.ts` (185 KB), `Explore/internal/
ModelSearch.ts` (160 KB), `Prove/internal/Interpreter.ts` (158 KB), `Kernel.ts` (108 KB), `InMemory.ts` (98 KB),
`Story.ts` (96 KB), `Model.ts` (93 KB).

### 1.2 The model

Still aggregates. A `Domain.Aggregate` has an id schema, a state schema, `initial`, `decide` per command (pure,
returns events or a declared rejection), `evolve` per event, and now `invariants` and `transitions`. A
`Domain.Model` lists aggregates, decisions, views, projections, streams, policies, sagas, rewrites and
compactions, and now `invariants`, `relations`, `eventually` and `sometimes`. Declarations are plain data; code
that reads services lives on a Layer made with `X.toLayer(...)` (beta.87, PR #3078).

New building blocks since the vendored copy:

| Block | What it is | Where |
|---|---|---|
| `Domain.Decision` | One command decided against several aggregate instances; every event commits or none. In memory it holds the instances; on object hosts it is a two-phase commit driven by the first instance read, with no timeout deciding an outcome | `Decision.ts`, `TwoPhase.ts`; manual *Decision*, "How it commits" |
| `Domain.Relation` | A rule over one instance each of a fixed few aggregates, provable where a model invariant is only searchable | `Relation.ts` (79 lines) |
| `Domain.Query` | A typed read across keys, answered by a handler from a store a projection writes; paged; `atLeast: receipt` waits for the caller's write. It has no key and runs in the Worker | `Query.ts`; manual *Query* |
| `Domain.Rewrite`, `Domain.Compaction` | Change or roll up an instance's recorded events; views and projections follow | `Rewrite.ts`, `Compaction.ts` |
| `Domain.Sealed`, `Domain.Vault` | Per-subject encryption of personal fields; deleting the key erases the data | `Vault.ts`, `KeyStore.ts`, `AWS/`, `GCP/`, `Cloudflare/D1KeyStore.ts` |
| Signed receipts, `consistency: "strong"` | A command can answer only after every view its events reach has applied them (measured 55 ms eventual, 89 ms strong with one view, 370 ms with four) | `ReceiptKey.ts`; beta-88 post |
| `import` | Append already-decided events with their original times; `evolve` runs, `decide` and policies do not | beta-88 post |

Cross-instance rules are still worked around rather than modelled: the manual's *Unique values* page makes the
username an aggregate (`UsernameClaim`) and decides the claim with a `Decision`.

### 1.3 Verify

**How rules are stated** (manual *Verifying a model*). All are plain predicates on the declarations; none runs
when a command arrives.

| Rule | Declared on | Given | Standing it can reach |
|---|---|---|---|
| `invariants` (ours: `Rule.always`) | an aggregate | the state | Proved |
| `transitions` | an aggregate | `{ before, after, command, events }`, and it may read the request context | Proved |
| `transitions` | a decision | every state it read, before and after | Proved |
| `relations` | a model | one instance each of the aggregates named in `over` | Proved (all relations are assumed before the step and re-proved together) |
| `invariants` (ours: `Rule.always`) | a model | every instance of every aggregate, each view's keys, and what each projection was given | Checked only |
| `eventually` | a model | as above, at the end of sequences that ran their course | Checked only |
| `sometimes` | a model | as above | Reached, with the shortest sequence |

**The call.** `Verify.model(Bank, { apis, story, lock, depth, instances, budget, faults, walks, require, allow,
histories })` in one test (`Verify.ts:40-104`). `Verify.aggregate`, `Prove.decision`, `Prove.compaction`,
`Prove.rewrite` and `Explore.report` are the parts on their own.

**Three engines.**

1. **Prove** (`Prove.ts`, `Prove/internal/Induction.ts`). The source file is parsed with `oxc-parser` and
   interpreted over symbolic values; each path through each command becomes a query to Z3. The proof obligation
   is inductive: from *any* state that satisfies every invariant and the state schema, along *every* path of
   every command, each invariant and transition still holds (`Induction.rows`, "Take each command from any state
   that satisfies every invariant, along every path through its code"). So a proved rule holds after any number
   of commands. Verdicts are ranked `Proved`, `Bounded`, `Unknown`, `NotTranslated`, `Unconfirmed`, `Misread`,
   `Violated`. Limits are explicit: at most 4,096 paths per command; a list from the state or a command is tried
   up to two items longer than its schema asks, and the rule then drops to `Bounded`; non-integer arithmetic is
   refused; unsupported code is reported with file, line and reason "and never proved as if it were read". The
   release post claims over 900 supported library functions, including fibers, races and sleeps on virtual time.
2. **Explore** (`Explore.ts`, `Explore/internal/ModelSearch.ts`). Bounded search: every sequence of up to `depth`
   caller commands (default 2; what policies and sagas send in reaction does not count), addressing up to
   `instances` instances per aggregate (default 2), up to `budget` sequences (default 100,000). Command fields
   stay symbolic along the whole sequence and the solver picks all values at once, one sequence per code path
   (`Search.ts`: "A command's fields stay unknown along a whole sequence"). External systems answer anything
   their schema allows. Faults, on by default: `redeliver` (each event to each policy twice), `reorder` (each
   reaction that shares an aggregate with another is also tried behind the others), `rerun` (each saga step
   twice), and late schedules. The example bank: 20,138 sequences, 9,725 states, about 45 seconds.
3. **Walks.** 200 random sequences of up to 12 commands, seeded, to reach past the depth bound.

**Agreement with the real code.** For each path the prover read, it picks concrete inputs and runs the real
`decide` and `evolve`; a path it misread fails the check ("Agreed with the real code: inputs picked for each of
141 paths"). With a `story` runner, every sequence found and every walk is run on the real model in memory.

**Shrinking.** There is none in the property-testing sense. The bounded search is by increasing length, so the
first counterexample is the shortest; a walk's counterexample "isn't the shortest one".

**What is proved and what is sampled** is the report's structure: *Proved* ("for every state and every input,
after any number of commands"), *Checked* ("in every sequence of up to 2 commands through …, with each event
delivered twice, …"), *Reached*, *Sampled*, *Agreed*, *Left out, and no rule depends on it* (it names each view,
projection, stream and query no rule reads), and *Assumed* (exact whole numbers, middleware lets every caller
in, a decision commits atomically, projections' writes unchecked, and so on).

**Failures.** The shortest sequence, step by step, with reactions and external answers indented under the
command that caused them; then the same sequence as a `story(...)` script to paste into a test when a story can
run it. Three refinements are worth copying outright:

- **The missing-rule suggestion** (PR #3560). An inductive proof can fail from a state no sequence reaches. The
  report then proposes a simple integer invariant every command keeps and that makes the rule provable
  (`ReservedWithinBalance: (hold) => hold.reserved <= hold.balance`).
- **`require: { proved: [...] }`**, so a rule that silently drops from *Proved* to *Checked* fails the test.
- **The lock file.** Each rule's source is kept in `Bank.lock.json`. A rule deleted or weakened fails the test;
  for an aggregate invariant the solver searches for a state the new rule allows and the locked one refused.
  `UPDATE_VERIFY_LOCK=1` relocks on purpose and never under `CI`.

**What a pass does not say** (their words, condensed): a rule across instances is checked only to `depth` and in
the sampled walks; `eventually` is never proved; what a projection writes and what a stream or query gives is not
checked; middleware is not run; imported events are not looked at; a decision's atomic commit is assumed.

### 1.4 Generated surfaces

`Domain.Api(name, { model, commands, views, ... })` names what a client may reach (beta.85, PR #2820). From one
Api:

| Surface | Call | Notes |
|---|---|---|
| Typed client | `Api.clientHttp(url)`, `clientWebSocket(url)`, `clientInProcess` | Live reads are pushed over a WebSocket per `watch` on every host (beta.87) |
| HTTP + OpenAPI | `DomainHttp.toHttpApi(Api, { expose })` | Effect `HttpApi`; live reads as Server-Sent Events; queries as `QUERY /Name` |
| MCP server | `DomainAi.toMcp(Api, { expose })` | On Effect's `McpServer` (`effect/ai`); `Ai.ts` is 236 lines |
| AI tools | `DomainAi.toToolkit(Api)` | An Effect AI `Toolkit`; `AI.Process` prose that mentions a command or view turns the mention into a tool (beta.88) |
| CLI | `toCli` | `bank deposit-money --target a-1 --amount 1000`; a rejection is exit code 1 with the tagged JSON |
| Front ends | `./Foldkit`, `./EffectUI` | Commands, queries, subscriptions |

`expose` is a typed list and nothing is published by default; a `description` annotation becomes the MCP tool
text, the CLI help and the OpenAPI description. Stated limits of the MCP surface: `watch` is not a tool;
`tools/list` shows every tool to every client; nothing asks a person before a dangerous write.

### 1.5 Deployment

**Hosts.** `Domain.InMemory`; `DomainCloudflare.layerDurableObjects()`; `DomainRivet.layerDurableObjects({...})`;
`DomainCluster.layerEntities({...})` (beta.87). "One Domain conformance suite runs on all three platforms." The
`./AWS` and `./GCP` entries hold key stores and KMS receipt keys only: **there is no Lambda or Cloud Run host for
a model.** A Lambda or container can *serve* an Api whose model is hosted on Rivet or Effect Cluster.

**Underneath** is `alchemy/src/Workers/ObjectHost.ts` (248 lines): "An object with storage, an alarm and methods
of its own, on any platform that has one." Its contract is small: `ObjectHost.declare(name, impl)` returns a
`Namespace` with `getByName(name)`; an instance gets `ObjectState` with `storage` (get, put, delete, ordered
`list` with prefix, and `transaction(effect)`), `exclusive(effect)`, `waitUntil`, and optional `sockets`. Domain's
models and Alchemy AI's sessions are both built on it.

**What runs where on Cloudflare** (manual *Cloudflare Durable Objects*): one Durable Object class per model
(`Bank.Domain`, since beta.87, to stay under 100 classes per Worker); one object per aggregate instance, per view
key, per policy key, per projection key, per stream key, per saga run. A decision has no object; the first
instance it reads drives it. A query runs in the Worker against a bound store such as D1.

**The developer's steps from zero to deployed:**

1. Declare the model (aggregates, commands, events, views) and an Api.
2. `BankLive = Bank.layer(BankHandlers).pipe(Layer.provide(DomainCloudflare.layerDurableObjects()))`.
3. A `Cloudflare.Worker` class whose `fetch` is `api.fetch`, provided with `BankLive`. No bindings, classes or
   `wrangler` file are written.
4. `alchemy.run.ts`: an `Alchemy.Stack` with `Cloudflare.providers()` and `DomainCloudflare.providers()`.
5. `alchemy deploy`. `alchemy dev` runs the same Worker and objects locally.

**What the deploy does for the model** (beta.85, beta.87): adds a view and it is filled from history before the
deploy finishes (a fan-out of relay objects; 1,000,000 accounts and 10,000,000 events in 8 minutes); a `version`
bump recomputes a view; `lazy` views fill per key on first read; a new policy acts on new events only; the
stored layout is versioned and upgraded in place by the deploy (`alchemy:domain:v0`), and a Worker deployed by a
newer Alchemy is never moved back.

---

## 2. Side by side

Symbols are in `packages/graph-eventstore/src/` unless a path says otherwise. "Todo" names the rebuild todo that
already covers a gap.

| Concept | Alchemy beta.88 | graph-eventstore today | Missing here |
|---|---|---|---|
| Unit of consistency | Aggregate instance; `Decision` for several, by two-phase commit | The filters one command read: `captureContext`, `append(chain, { validatedAgainst })` (`GraphEventStoreClient.ts:618`), `FineGrainedContext.ts` | Nothing in the model. Memory's lock check is outside the write (`B3`, T21) |
| Cross-entity rule | `UsernameClaim` aggregate + `Decision` + `Relation` | A precondition whose filter spans whatever it needs (`DomainPrecondition.ts`, `PreconditionBuilder`) | Nothing; this is the advantage |
| State a rule can speak about | Aggregate state; all instances; view keys | None. Folds are written inside each precondition; `InMemoryProjector.ts` is an unnamed fold | The query registry (evaluation stage 2). Until then, rules can use `InMemoryProjector` folds |
| Rules that are *claims*, not guards | `invariants`, `transitions`, `relations`, `eventually`, `sometimes` | Preconditions only (guards). Structural commutativity rules checked at append (`Commutativity.ts`, `CommutativityRule` in `EventRegistry.ts:334`): two backlink paths must reach the same event | Wave 7 below |
| Proof | Z3 over symbolically executed source | None | Not to be matched; spike V10 |
| Bounded search | `Explore`: sequences ≤ 2 commands, 2 instances, faults | None | V05–V07 |
| Random sampling | 200 seeded walks | fast-check on the intent combiner only (`test/projector/Combine.test.ts:139`), on the feed and on the emitter against Postgres | V01–V04 |
| Order-independence of reads | Not a rule: a view is fed "in order for each source"; reaction reorder is a fault | The design's standing rule for projectors; intents are meant to commute (`projector/Intent.ts`, `Combine.ts`); `B12` breaks it for deletes | T36 closes the algebra; V04 makes it a user-facing law |
| Convergence of replicas | Out of scope (*Offline and local first*: "`@alchemy.run/domain` doesn't include one") | Content-addressed ids (`EventHash.ts`, `hashEvent`), idempotent append, `insertReplicatedEvent`, `Replicator.ts`; `DistributedSync.test.ts` | A law over generated histories (V03, V07) |
| Store conformance | One suite on three hosts | Nine contract files under `test/` run per store with flags; T03 unifies them | T03, T46 |
| Stories | `Story` (96 KB): given, when, then, rejected, replied, clock, advance, stubs, `provideWith`, fails on unasserted events, prints every step | The memory store and `DraftEventChain`; no helper | V08 includes the minimum |
| Counterexample output | Shortest sequence, then a pasteable story | None | V08 |
| Rule lock | `lock` file, solver-compared | None | V09 (text and footprint compared) |
| Commands | Class with `input`, `events`, `rejects`, `reply`, `middleware` | `CommandBuilder.ts`, `CmdRegistry.ts`; returns a sequence number; `.emits` unchecked | T32–T35 |
| Typed registry of commands | `Api` over a `Model` | Mutable `CommandRegistry` | T35 |
| Generated HTTP, MCP, tools, CLI, client | From `Api`, with `expose` | GraphQL mutations in RouteLab's server only | Wave 8 (U01–U03) |
| Read-your-writes | Receipt + `atLeast`; `consistency: "strong"` | Sequence-number wait in RouteLab's server; `projector/ReadFreshness.ts` | Positions (T26, T27), then per-query frontiers |
| Schema evolution | `Rewrite`, `Compaction`, view `version` | `revisePayload`, `addBacklink`, `deprecate` (`EventRegistry.ts`, `BacklinkMigration.ts`) | Laws for them (V03, rule 7 below) |
| Erasure | Crypto-shredding per subject | `EventDeletion.ts`, `deleteEvents` | Out of scope here |
| Hosts | Memory, Cloudflare DO, Rivet, Effect Cluster | Postgres, SQLite, key-value (`GraphEventStoreClientKV.ts` over `ListenableKeyValueStore.ts`), memory; Lambda drain (`projector/Drain.ts`) | A scope object and a deploy story: wave 6 and C17–C20 |
| Deploy | Four files and `alchemy deploy`; backfill and layout upgrade in the deploy | None in the library; RouteLab's `infra/stack` is an Alchemy stack (beta.85) | C17–C20 |
| Processes | `Policy`, `Saga`, `ExternalSystem`, schedules | None | Still out of scope; say so |

**Correction to the earlier evaluation.** Its section 4 found no laws and no MCP generation in beta.84. Both now
exist: MCP, tools, HTTP and CLI arrived in beta.85; Verify in beta.88. Its sentence "property testing over
orderings is something this library can do and Alchemy structurally cannot" still holds in the narrow sense:
Alchemy's reorder fault permutes concurrent *reactions*, not the arrival order of events at a reader, and it has
no replicas.

---

## 3. Verified rules over a DAG

### 3.1 What changes when histories are DAGs

In Alchemy a history is a set of per-instance streams, each totally ordered, and a state is one value per
instance. Here:

- A **history** is a set of events closed under parents (contract rule 1 refuses anything else). It is a DAG.
- A **state of the past** is any downward-closed subset of a history: a set that contains every parent of its
  members. Every prefix a store could have held is one of these, and nothing else is.
- An **arrival order** at one store is a linear extension of the DAG: any order with parents before children.
- A **replica** holds one downward-closed subset. Sync moves events between replicas, parents first.
- A **command** reads a context (filters at a position), decides, and appends a chain; the append is refused if
  an event matching a pinned filter arrived after the position.

So "after any sequence of commands" becomes "for every reachable history, for every downward-closed subset of
it, in every linear extension, on every replica".

### 3.2 What a rule is here

Seven kinds. The first four are the user's; the last three are the library's own and ship with the harness.

| # | Kind | Statement | Alchemy analogue |
|---|---|---|---|
| always | **Invariant** | A predicate over a query's answer (a fold over declared sources), for every value of its parameters, in every reachable history | `invariants` (ours: `Rule.always`) |
| stable | **Stable** | A relation between a query's answer at a downward-closed subset and at any larger one: "a returned loan stays returned". This is `transitions` without a privileged "one step": any extension of the past | `transitions` |
| sometimes | **Sometimes** | Some reachable history satisfies the predicate; the shortest is reported | `sometimes` |
| under merge | **Under merge** | An always or stable rule also holds for the union of two reachable histories that share a past. Each rule is classified *holds under merge* or *needs coordination* | none |
| order-independence | **Order-independence** | A fold (a query, an `InMemoryProjector`, a declared projector) gives the same answer for every linear extension and every batching | none (`reorder` fault is narrower) |
| convergence | **Convergence and conformance** | Replicas that exchange events in any legal order end with the same event set and the same answers; every store agrees with the memory store; a materialised table equals its in-memory fold | host conformance suite |
| contract | **Contract and evolution laws** | The four contract rules; filter combinators form the expected algebra and the SQL compilers agree with `filterMatcher`; `revisePayload` upcasts are total; a migrated backlink points into the event's causal past; structural commutativity rules hold after migration | `Prove.rewrite`, `Prove.compaction` |

Two remarks.

**Under merge is the rule this design must own.** A precondition is a guard at the place of decision. `SyncServer.ts:363`
inserts a device's events with `insertReplicatedEvent`; it does not re-run the command. So "a book has at most
one open loan" can be true of every history any single store produces and false after two phones sync. This is
invariant confluence (Bailis and others, *Coordination Avoidance in Database Systems*, 2014): some invariants
survive merge and some need coordination. RouteLab already lives by the distinction (its guide says
"observations pass no preconditions"). The harness should compute it per rule and print it, because the answer
decides whether a command may run offline.

**"Always" also tests the pinning itself.** If a precondition forgets to pin a filter its rule depends on, two
commands against the same snapshot both pass on one store. Alchemy gets this guarantee from the aggregate and
never has to test it. Here it is the commonest modelling bug, and section 3.6 shows it can be caught statically
in many cases.

### 3.3 Generating legal histories

Two generators, because the order-independence, convergence and contract rules need only well-formed histories and the always, stable, sometimes and under-merge rules need reachable ones.

**G1. Schema-driven (well-formed).** From the registry alone:

- Tags are already topologically ordered: a backlink target must be registered first (`EventRegistry.add`), and
  `backlinkTargets(definition)` (`EventRegistry.ts:127`) gives each backlink's target tags, `isOptionalBacklink`
  and `isUnionBacklink` its shape.
- Build a history node by node: pick a tag; for each backlink pick a parent among existing events of a target
  tag (or first create one); draw the payload from the event's schema with Effect's `Arbitrary.schema`
  (`effect-features.md` already recommends it for T18 and T46); assign `occurredAt` from a logical clock.
- Bias toward **sharing**: few roots, many siblings, so lineage filters overlap. A history where every event has
  its own root exercises nothing.
- **Structural commutativity rules are constraints on the generator.** A `CommutativityRule` says two paths
  must meet. Pick the meeting ancestor first and choose parents that reach it; fall back to rejection through
  the memory store's own `append` (`CommutativityViolationError` discards the candidate). This is the one place
  where generating a DAG is harder than generating streams: parents cannot be chosen independently.
- Old shapes for evolution laws: generate under an earlier registry revision, read under the current one
  (`test/registryEvolutionFixtures.ts` does this by hand today).

**G2. Command-driven (reachable).** Like `Explore`: run commands from the command registry against the memory
store.

- An input field that is an event id (`registry.eventId(tag)`) is drawn from the ids of that tag already in the
  store; other fields from the input schema's arbitrary.
- **Concurrency is a stale snapshot, not a thread.** Each command captures its context at a position chosen up
  to `staleness` commands back, then appends with `validatedAgainst`. That is exactly what two concurrent
  writers do, and it needs no scheduler. An `OptimisticLockError` is a legal outcome, not a failure.
- **Replicas.** `k` memory stores. A command runs on one. A sync step moves a downward-closed set of events from
  one replica to another. A partition is a stretch with no sync steps; a late arrival is a sync step long after.
  Children delivered before parents are refused with `MissingCausalParent` and parked by the sync layer, as rule
  1 says; the harness asserts that too.
- **Time belongs to the command, not the schedule.** `occurredAt` is part of the id. The harness gives each
  command a fixed logical time, so two schedules of the same commands produce the same ids and the same history.
  Without this, no two runs are comparable and state fingerprints (3.4) do not work.

**Linear extensions.** For a history from either generator, arrival orders are produced by Kahn's algorithm with
a choice among the ready events: all choices (exhaustive, by backtracking), or a seeded random choice, plus three
adversarial orders that find most bugs cheaply: oldest `occurredAt` first, newest first, and one replica's events
entirely before the other's. Uniform sampling of linear extensions is hard in general and not needed.

For fast-check to shrink, generate **plans, not ids**: a command plan is `{ command, input seed, parent picks as
indices into the pool, snapshot lag, replica }`, interpreted at run time. fast-check's own shrinking of arrays
and integers then yields valid smaller plans.

### 3.4 The size of the space, and how to cut it

A history of `n` events has between 1 linear extension (a chain) and `n!` (no backlinks at all). Command
sequences multiply by commands, inputs, staleness and replica placement. Four reductions, three of which the
graph supplies.

1. **Causality prunes for free.** An ancestor and its descendant are never swapped. The more a domain uses
   backlinks, the fewer orders exist. Per-aggregate streams get this only inside one stream.
2. **Independence from intents (partial-order reduction for order-independence).** A declared handler returns intents, and an
   intent is data naming its table, key and stamped group (`projector/Intent.ts`: `Upsert`, `Delta`, `Delete`).
   Two unrelated events whose intents touch disjoint `(table, key, group)` cells commute. So the explorer needs
   one order per equivalence class (a Mazurkiewicz trace), computed dynamically from the intents themselves, with
   no annotation. Alchemy has to approximate ("each reaction that shares an aggregate with another").
3. **Independence from pinned filters (for always and under merge).** Two commands are independent exactly when neither's
   emitted events match the other's pinned filters. `filterMatcher` (`FilterMatch.ts:61`) decides that; it is the
   same test the optimistic lock runs. Only dependent pairs need both orders and the stale-snapshot variant.
4. **Canonical states for free.** The state of a store is its set of event ids, and ids are content hashes. With
   command-fixed time (3.3), two schedules that reach the same events reach the *same set*, so a visited-state
   table is a hash of the sorted ids. No state canonicalisation is needed. Symmetry between roots still exists
   (two books are interchangeable); bound it as Alchemy does, with at most two roots per root tag by default.

A fifth reduction is static (3.6): a command can affect a rule only if a tag it emits is among the rule's
source tags, which the registry and the query's sources state. Everything else is skipped before running.

**Default bounds** (the small-scope hypothesis, same spirit as Alchemy's `depth: 2`, `instances: 2`): three
commands, two roots per root tag, staleness one, two replicas with one partition, all linear extensions up to
eight events and 200 sampled beyond; then 200 seeded walks of twelve commands.

### 3.5 Shrinking and reporting

**Shrinking is where content addressing pays most.** Removing an event together with its descendants leaves a
legal history, and *every remaining event keeps its id*, because an id depends only on the event and its
ancestors. In a stream store, removing an event renumbers the stream. So a shrunk counterexample is literally a
sub-DAG of the original. Order of shrinking: drop a replica; drop a command with everything that depended on
its events; reduce staleness toward sequential; reduce the linear extension toward the canonical one; shrink
payloads by their schema.

**For an order-dependence failure, reduce to one swap.** Any two linear extensions of the same DAG are
connected by swaps of adjacent, causally unrelated events. Walk from the order that gives answer A to the one
that gives B and stop at the single swap where the answer changes. The report then names two events and one
row, not two long orders.

**Exhaustive runs need no shrinking:** searched by increasing size, the first counterexample is minimal, as in
`Explore`.

**The report** should copy Alchemy's structure, because it is honest about strength:

```
Library: 4 commands, 3 queries, 5 rules; memory, sqlite

By construction
  ✓ OpenLoans, MemberCard        order-independent: pure intents (algebra law T36)
  ✓ event sets converge          ids are content hashes; append is idempotent

Checked: every history of up to 3 commands over 2 books and 2 members, every snapshot up to 1 command
stale, every linear extension (1,912 histories, 20,440 orders, 6,031 distinct states)
  ✓ OneOpenLoanPerBook           on one store
  ✓ AReturnedLoanStaysReturned   on one store, and under merge
  ✓ sqlite agrees with memory

Under merge: two replicas, one partition
  ✗ OneOpenLoanPerBook needs coordination
      common past   BookAdded b1 · MemberRegistered m1 · MemberRegistered m2
      replica A     LoanBook { book: b1, member: m1 }  → BookLoaned l1     read OpenLoans(b1) = []
      replica B     LoanBook { book: b1, member: m2 }  → BookLoaned l2     read OpenLoans(b1) = []
      sync A ⇄ B    both hold { l1, l2 };  OpenLoans(b1) = [l1, l2]
      On one store the second LoanBook is refused: BookLoaned l1 matches its pinned filter.

Reached
  ✓ ABookCanBeLoaned             AddBook → RegisterMember → LoanBook

Sampled: 200 walks of up to 12 commands, 200 linear extensions each (seed 1)
  ✓ none breaks a rule

Left out, and no rule depends on it
  - query MemberDirectory: no rule reads it
Assumed
  - payload values are sampled from their schemas, not solved for: a boundary no sample hits is not tried
  - a command's time is fixed per command; clock skew between replicas is not explored
```

A rule that "needs coordination" is not a failure by default. The test fails only if the rule is declared
`merge: "required"`, or if a command that can break it is marked as allowed offline. A counterexample is also
written as a story script, as Alchemy does.

### 3.6 Type-level and static versus runtime

| Guarantee | Level | Basis |
|---|---|---|
| A chain is satisfied; backlinks have the right tags | Type | `DraftEventChain.ts` (`Defined`, `Required`, `ChainTypeError`) |
| A command emits only what it declares | Type, after T32 | handler returns typed events |
| Parents exist; ids are their content | Runtime, every append | rule 1; `hashEvent` |
| Order-independence of a pure-intent fold | **By construction** | A handler that receives only the event (and its immutable ancestors) and returns intents cannot observe order; the algebra's permutation law is tested once in the library (T36). Only `Restate`, `Raw`, lookups of other rows (`projector/Lookup.ts`) and reducer-style folds need order-independence to be searched |
| Event sets converge | By construction | set union of content-addressed events; the *stores* are still tested (convergence) |
| A command cannot affect a rule | **Static** | emitted tags ∩ the rule's source tags = ∅, from the registry |
| A command that can affect a rule pins nothing over it | **Static lint** | the command emits a tag in the rule's sources and none of its pinned filters has a tag in those sources: "LoanBook can break OneOpenLoanPerBook and pins no filter over BookLoaned" |
| Always, stable, sometimes and under merge, for small bounds | Runtime, exhaustive | 3.4 |
| The same beyond the bounds; all payload values | Runtime, sampled | walks; arbitraries |
| Unbounded proof ("after any number of commands") | Not available | see below |

**On proof.** Alchemy's `Prove` works because an aggregate's state has a fixed shape and each command is one
step. A query's fold state has a fixed shape too, and a command's precondition is a predicate over such states.
So the same inductive obligation exists here: *for every fold state that satisfies the rule, every event an
accepted command can append keeps it*. Building a symbolic executor for TypeScript is far out of scope (theirs is
about 1.5 MB of source). Two cheaper routes:

- **Use their prover.** Present one query plus the commands that pin it as a `Domain.Aggregate` (state = fold
  state, `evolve` = the fold's handlers, `decide` = precondition and handler) and call `Verify.aggregate`. The
  prover reads source files, so the facade must be real source in the subset it reads. This is a spike (V10),
  not a plan.
- **Boundary values without a solver.** JSONLogic predicates in filters are data; their constants give the
  boundary values to add to the payload arbitraries. This covers filters, not precondition code.

### 3.7 The API a user would write

A sketch in the style of the evaluation's target surface; names are illustrative. Until the query registry
exists, `over` accepts an `InMemoryProjector` fold.

```ts
// rules.ts — next to the definitions
export const OneOpenLoanPerBook = Rule.invariant("OneOpenLoanPerBook", {
  over: OpenLoans,                 // a query: its sources are the rule's footprint
  forEach: BookAdded,              // one check per book: the query's parameter
  holds: (loans) => loans.length <= 1,
  merge: "coordinated",            // documented choice: LoanBook is online-only
})

export const AReturnedLoanStaysReturned = Rule.stable("AReturnedLoanStaysReturned", {
  over: LoanStatus, forEach: BookLoaned,
  holds: ({ before, after }) => before !== "Returned" || after === "Returned",
  merge: "required",               // must survive offline decisions
})

export const ABookCanBeLoaned = Rule.sometimes("ABookCanBeLoaned", {
  over: OpenLoans, forEach: BookAdded, holds: (loans) => loans.length === 1,
})

export const Library = Model("Library", { registry, commands, queries, rules: [
  OneOpenLoanPerBook, AReturnedLoanStaysReturned, ABookCanBeLoaned,
] })
```

```ts
// Library.verify.test.ts
import * as Verify from "graph-eventstore-testing/Verify"

it.effect("the library keeps its rules", () =>
  Verify.model(Library, {
    commands: { depth: 3, roots: 2, staleness: 1 },
    replicas: { count: 2, partitions: 1 },
    orders: { exhaustiveUpTo: 8, sample: 200 },
    walks: { count: 200, length: 12, seed: 1 },
    stores: [Memory.layer, Sqlite.layerTest],     // conformance in the same run
    lock: "./Library.lock.json",
  }),
)
```

The laws that need no rules at all are one line each, and they are what can ship first:

```ts
Verify.orderIndependent(OpenLoans, { registry })            // order-independence, from generated histories (G1)
Verify.converges({ registry, stores: [Memory.layer, Kv.layerTest] })   // convergence
Verify.conforms(Sqlite.layerTest, { registry })             // convergence: against the memory store
Verify.contract(Postgres.layerTest, { registry })           // contract: the four rules and the filter algebra
Verify.evolves({ from: registryV1, to: registryV2 })        // contract
```

### 3.8 Harder, different, better

| | Per-aggregate streams (Alchemy) | Backlink DAG (here) |
|---|---|---|
| What a rule speaks about | A state object that already exists | A fold that must be declared: **harder**, and blocked on the query registry for user rules |
| Legal histories | Any interleaving of per-instance sequences | Linear extensions of a generated DAG, under structural commutativity constraints: **harder to generate** |
| Values | Solved for by Z3 per path | Sampled: **weaker** |
| Unbounded proof | Yes, per instance, per decision step, per relation | No: **weaker**; spike V10 |
| Cross-entity rules | Only searched, unless written as a `Relation` over a fixed few with a `Decision` to keep it | The normal case; a precondition spans what it needs: **better** |
| Independence | Approximated by shared aggregates | Exact: backlinks, intent footprints, pinned filters: **better** |
| State deduplication | Encoded states compared | A set of content hashes: **better** |
| Shrinking | Shortest by search order only | Sub-DAGs with stable ids; one-swap reduction: **better** |
| Reads | Queries, projection tables and streams "left out" | A query is a fold with declared sources, so it is inside the checked model; conformance against SQL is a law: **better** |
| Offline, replicas | Out of scope | First-class (under merge, convergence): **better, and different** |
| Reactions, sagas, redelivery faults | Explored | Nothing to explore: the library has no processes: **different** |
| Cost | 45 s for the example bank | Unknown; the space is larger. Budget and truncation must be reported the same way |

---

## 4. Serverless deployment and Alchemy integration

### 4.1 Where the two designs meet

| Alchemy on object hosts | graph-eventstore, topology A of `cloudflare.md` |
|---|---|
| One object per aggregate instance | One object per scope (the cone of events under a scope root) |
| One object per view key, per policy key, per projection key | Fold states and projection tables live in the scope's own object; they advance inside or right after the commit |
| `consistency: "strong"` waits for each view's object (89 ms with one view, 370 ms with four) | Read-your-writes is free inside a scope: the reader is the writer |
| `Decision`: two-phase commit, driven by the first instance read | A command whose pinned filters span two scopes (open in C01) |
| `Query`: a handler in the Worker over a store a projection writes | A cross-scope read model fed by scope outboxes (D1), or a parent scope |
| Backfill: a directory tree of instances and a fan-out of relay objects, run by the deploy | Root events live in a parent scope, so the parent *is* the directory; a new cross-scope projection replays scope by scope |
| One Durable Object class per model | One class per registry: `Library.Scope` |
| Layout version tag, upgraded by the deploy | Needed: a layout version in each scope's meta table, migrated on first touch |

**What C01 can take from `Decision`.** Alchemy shipped the "two-step protocol" option and documented its price:
a few calls per instance; while an instance holds a decision's events its own commands wait (milliseconds, or
about two seconds after a crash); a command to a held instance fails after about 13 seconds if the primary is
unreachable; a decision that keeps losing the race fails after about 20 seconds. Its three good ideas transfer
directly: the outcome is one write in one place; every other step is idempotent, so recovery is "run the steps
again"; no timeout decides an outcome. One thing is better here: their prepared instance blocks *all* its
commands, while a prepared scope would refuse only appends that match the pinned filters, which is the lock the
store already has. Recommendation for C01: first cut, a command's *pinned* filters must lie in one scope (others
are advisory reads), with the parent scope as the writer for anything wider; write the two-phase protocol into
the note as the planned second cut, citing theirs.

**The home rule needs its own law.** "Every event has exactly one home, known at append time, and it never
changes under `addBacklink`" is checkable from the registry (a static check in V06) and over generated histories.

### 4.2 Three ways to integrate with Alchemy

**I1. Host-neutral: a scope object on `alchemy/Workers/ObjectHost`.** `ObjectStorage` is transactional key-value
storage with ordered prefix listing. That is the port the key-value store already runs on
(`ListenableKeyValueStore.ts`; `GraphEventStoreClientKV.ts`). An adapter plus a `layerScopes()` that calls
`ObjectHost.declare("Library.Scope", impl)` would run the library on Cloudflare, Rivet, Effect Cluster and in
memory with one implementation, and Alchemy would deploy the class, the pool and the gateway. Costs: the
key-value store's known weaknesses apply per scope (`B18` chains written event by event until T31; no command
contexts until T27; it indexes every key in memory at start, which `cloudflare.md` 1.4 rules out for a hub but
may be acceptable for a bounded scope). `ObjectStorage.transaction` takes an Effect, so the synchronous-commit
constraint of C04 does not arise on this route; how each host makes that atomic is theirs. Not verified: whether
Cloudflare's `ObjectState` also exposes SQL through this contract (Rivet's host shows `storage.sql.exec`
internally).

**I2. Cloudflare-specific: the SQLite scope store (C02–C12), packaged as an Alchemy layer.** The fast path:
indexed lineage queries, bound parameters, hibernating sockets. Declared with `@alchemy.run/cloudflare`'s Worker
and Durable Object classes so no `wrangler` file exists. This is C16's "the same as an Alchemy resource" made
concrete.

**I3. Function plus Postgres: what RouteLab already runs.** `infra/stack` in RouteLab is an Alchemy stack
(`alchemy` 2.0.0-beta.85) with the store on RDS, gql-api and the sync server as Lambdas, and the drain woken by
SQS. Alchemy's domain package has no such host. Extracting the generic part (`EventStore` on Postgres,
`projector/Drain.ts` behind a queue, `live: false`) as a small construct set gives a second one-command target
and is the honest path for existing data. Hyperdrive (C13) is the same shape on Cloudflare.

**Not recommended: implementing Alchemy's `Platform` port.** `Platform.model(model)` returns stores keyed by
aggregate name and id with per-stream sequence numbers (`AggregateStore`, `DecisionStore`, view snapshots,
deliveries, receipts). It is the aggregate model in interface form. A graph store could only pretend.

**Interop rather than hosting.** Three small bridges make the two usable together: a `Domain.Projection` that
appends a model's events into a graph store (each event backlinking its predecessor and its stream's first
event), for teams that want lineage queries over an Alchemy model; a graph-eventstore command set exposed as a
`Domain.ExternalSystem`; and, most useful, the generated surfaces targeting the same Effect modules Alchemy
uses (`HttpApi`, `effect/ai` `McpServer` and `Toolkit`), so an Alchemy AI process can be given this library's
commands and queries as tools. Not verified: that `AI.Process` accepts a plain Effect `Toolkit`; the post shows
it for Domain declarations.

**Versioning risk.** `@alchemy.run/domain` pins `alchemy` to the exact beta and `effect` to `~4.2.0`; betas ship
about every two weeks and beta.85 and beta.87 both changed the deployed layout. Keep everything Alchemy-specific
in one package (`graph-eventstore-alchemy`) with a peer range, outside the core.

### 4.3 The developer experience to aim for

Four files and one command, the same count as Alchemy's:

```ts
// library.ts            definitions: registry, commands, queries, rules (pure)
// LibraryLive.ts
export default Library.layer(LibraryHandlers).pipe(
  Layer.provide(GraphCloudflare.layerScopes()),   // or Graph.InMemory, GraphObjects.layerScopes() (Rivet, Cluster),
)                                                  // or GraphPostgres.layer + GraphAws.drain
// LibraryWorker.ts
export default class LibraryWorker extends Cloudflare.Worker<LibraryWorker>()(
  "LibraryWorker", { main: import.meta.url },
  Effect.gen(function* () {
    const api = yield* LibraryApi                  // generated: RPC, HTTP, MCP (wave 8)
    return { fetch: api.fetch }
  }).pipe(Effect.provide(LibraryLive)),
) {}
// alchemy.run.ts
export default Alchemy.Stack("Library",
  { providers: Layer.mergeAll(Cloudflare.providers(), GraphCloudflare.providers()) },
  Effect.gen(function* () { const w = yield* LibraryWorker; return { url: w.url } }))
```

`alchemy deploy`; `alchemy dev` locally; the same model on the memory store in tests and under `Verify`. What
`GraphCloudflare.providers()` must do at deploy, to match theirs: declare the scope class; stamp and upgrade the
store layout; when a query's policy becomes "materialised" or a projection is added, replay the affected scopes
before the deploy finishes and report progress; refuse to deploy over a newer layout.

What it takes, in order: the wave 2–3 store work `cloudflare.md` 5.1 lists; C01; either I1 (adapter, small) or
C02–C08 (large); a typed command registry and at least one generated surface (T35, U01), since without an Api
there is nothing to serve; then C17–C20.

---

## 5. Gaps and proposal

### 5.1 Ranked

| # | Gap | Why this rank | Closed by |
|---|---|---|---|
| 1 | No user-facing laws at all, while the library's central claims (order-independence, convergence, interchangeable stores) are exactly law-shaped and need no new concept | Cheapest proof of the design; finds real bugs now (`B2`, `B3`, `B8`, `B12` are all law violations); no query registry needed | V01–V04 |
| 2 | Rules under merge are unexamined; the hub does not re-decide | The differentiator, and a real hazard for any offline user | V05, V07 |
| 3 | No typed command registry, so nothing can be generated or explored through it | Blocks surfaces, the explorer and the deploy story | T32–T35 (exist) |
| 4 | No query concept, so user rules have nothing to speak about | Blocks the always, stable and sometimes rules in their final form | evaluation stage 2 (no todos yet) |
| 5 | No generated surface (RPC, HTTP, MCP) | The most visible gap to a newcomer; Alchemy's generators are small once an Api exists (`Ai.ts` is 236 lines) | S01–S03 |
| 6 | No one-command deploy | Needed for adoption; large | wave 6, C17–C20 |
| 7 | No proof | Alchemy's strongest claim; not matchable; worth one spike | V10 |
| 8 | No stories, no counterexample-as-test, no rule lock | Developer experience around the harness | V08, V09 |
| 9 | No processes (policy, saga, schedule) | Alchemy explores them; deliberately out of scope here | — |

### 5.2 New todos

Same format as `docs/plans/2026-12-10-rebuild-todos.md`. The "For every todo" block there applies. New package
for wave 7: `packages/graph-eventstore-testing/` (created by T46); a todo that lands before T46 puts its files
under `packages/graph-eventstore/src/test/laws/` and T46 moves them.

#### Wave 7: rules

V01–V04 depend only on waves 0–2 and can run alongside waves 3–5. V05–V09 follow wave 4. In the dependency
picture: `T03 → V01 → V02 → V03`, `T36 → V04`, `V02 → V04`, `T21 → V05`, `T35 → V05`, `V05 → V06 → V07 → V08 →
V09`, `V06 → V10`.

##### V01. History generator from the registry

- **Goal:** random well-formed histories from any registry, shrinkable, as the input to every law.
- **Read first:** this document, 3.3 (G1); module-map `01`; `effect-features.md` (the `Arbitrary.schema` row).
- **Files:** new `laws/History.ts`, `laws/History.test.ts`. Reads `EventRegistry.ts` (`backlinkTargets:127`,
  `isOptionalBacklink:117`, `isUnionBacklink:136`, `CommutativityRule:334`, `deprecationOf:1333`).
- **In scope:** `History.arbitrary(registry, { maxEvents, maxRootsPerTag, sharing })` producing a *plan* (tags,
  parent picks as indices, payload seeds, logical times) and `History.realise(plan)` producing a satisfied
  `DraftEventChain` list; payloads from `Arbitrary.schema`; optional and union backlinks; structural
  commutativity rules satisfied by choosing the meeting ancestor first, with rejection through the memory store
  as the fallback and a reported discard rate; deprecated tags never generated.
- **Out of scope:** commands (V05); old registry revisions (V03).
- **Depends on:** T03 (the neutral library fixture), T11 (the registry refuses bad definitions).
- **Done when:** every realised history appends to the memory store without error for the library fixture and
  for `unionCommutativityContract.ts`'s registry; the discard rate is under 20% on both; a shrunk plan is still
  valid (property test).
- **Size:** L. **Risk:** medium (commutativity constraints; the type cost of a registry-generic signature).

##### V02. Linear extensions: enumerate, sample, reduce to one swap

- **Goal:** "every legal arrival order" as a library function.
- **Files:** new `laws/Orders.ts`, `laws/Orders.test.ts`.
- **In scope:** `Orders.all(history)` (backtracking, lazy, with a count cap); `Orders.sample(history, n, seed)`;
  the three adversarial orders of 3.3; `Orders.batchings(order)`; `Orders.singleSwap(orderA, orderB, differs)`
  returning the adjacent pair of causally unrelated events at which `differs` flips; `Orders.downSets(history)`
  (downward-closed subsets, capped).
- **Out of scope:** uniform sampling.
- **Depends on:** V01.
- **Done when:** on DAGs of up to 7 events `all` returns exactly the linear extensions (checked against a naive
  permutation filter); `singleSwap` is exercised by a deliberately order-dependent fold.
- **Size:** M. **Risk:** low.

##### V03. Store laws: convergence, conformance, contract, evolution

- **Goal:** the convergence and contract rules over generated histories, on all four stores.
- **Read first:** `docs/decisions/2026-12-contract-rules.md`; module-map `11`; analysis 3.17.
- **Files:** new `laws/StoreLaws.ts`; the four store test files call it; reads `FilterMatch.ts`,
  `EventHash.ts`, `test/registryEvolutionFixtures.ts`.
- **In scope:** *idempotence* (appending a history twice changes nothing); *order* (every linear extension
  yields the same event set, ids and ancestor closures); *missing parent* (any non-extension order fails with
  `MissingCausalParent` and stores nothing); *convergence* (two stores given two halves and then each other's
  half, in any legal order, are equal, through `insertReplicatedEvent` and through the sync path); *conformance*
  (reads, counts and subscriptions for generated filter expressions equal the memory store's); *filter algebra*
  (`or`/`and` commutative, associative, idempotent; each SQL compiler agrees with `filterMatcher`); *positions*
  (a subscription resumed from any position has no gap and no repeat); *evolution* (a history written under
  registry revision n reads under n+1 with every payload decoding and every migrated backlink inside the
  event's ancestor closure).
- **Out of scope:** fixing what it finds (mark with the bug id, as T03 does).
- **Depends on:** V02, T03; the filter laws on T22; the position law on T27. Land in parts as those land.
- **Done when:** each law runs at 200 histories per store in `pnpm test`; every known divergence it reproduces
  carries its bug id; removing a marker fails.
- **Size:** L. **Risk:** medium (it will find more divergences).

##### V04. Order-independence as a user-facing law

- **Goal:** `Verify.orderIndependent(fold)` for `InMemoryProjector` folds and declared projectors, with the
  one-swap report; and the by-construction class stated in types.
- **Files:** new `laws/OrderIndependence.ts`; reads `InMemoryProjector.ts`, `projector/Intent.ts`,
  `projector/Combine.ts`, `projector/ModelTable.ts` (after T36), `projector/Lookup.ts`.
- **In scope:** run a fold over sampled and (to 8 events) all linear extensions and batchings of generated
  histories; compare answers; on a difference, `Orders.singleSwap` and print the two events and the row;
  footprint-based reduction (3.4, item 2) so independent swaps are skipped; a classification function
  `orderClass(projector)` returning `"by-construction"` (handlers return only `Upsert`, `Delta`, stamped
  `Delete`, read no lookup) or `"searched"` (anything using `Restate`, `Raw`, `Undo`, a lookup, or a reducer).
- **Out of scope:** the query registry's folds (they get the same function when they exist).
- **Depends on:** V02, T36 (without stamped deletes the law fails on `B12` by design; ship with that case marked).
- **Done when:** a deliberately order-dependent fold is caught and reduced to one swap; the fixture's folds pass;
  the reduction's saving is printed (orders run versus orders possible).
- **Size:** M. **Risk:** low.

##### V05. Command explorer with stale snapshots

- **Goal:** every sequence of up to `depth` commands, each decided against a snapshot up to `staleness` back, on
  the memory store; the reachable histories for the always, stable and sometimes rules.
- **Read first:** this document 3.3 (G2), 3.4; module-map `02`.
- **Files:** new `laws/Explore.ts`; reads `CommandBuilder.ts` (execution pipeline), `ContextReads.ts`,
  `FineGrainedContext.ts`, `GraphEventStoreClientMemory.ts`, `FilterMatch.ts`.
- **In scope:** command plans (3.3); event-id inputs drawn from the store by tag; command-fixed logical time;
  staleness by capturing the context at an earlier position and appending with `validatedAgainst`; outcomes
  `Accepted`, `Refused` (with all violations), `Conflict`; visited states keyed by the hash of the sorted ids;
  independence of two commands via `filterMatcher` to skip redundant orders; `budget`, `truncated`, and an
  *outcomes* table (each command's events and each declared refusal with the shortest sequence that reaches it,
  as `Explore.report` prints) so an unreachable refusal is visible; seeded walks.
- **Out of scope:** replicas (V07); rules (V06).
- **Depends on:** T21 (`B3`: the memory store's lock check must be inside the write, or every stale-snapshot run
  is meaningless), T32 (a command returns its ids), T34 (all violations), T35 (typed registry to enumerate).
- **Done when:** on the library fixture, two `LoanBook` commands for one book against the same snapshot yield
  one `Accepted` and one `Conflict`; removing the pinned filter from the precondition yields two `Accepted`.
- **Size:** L. **Risk:** medium.

##### V06. Rules: invariant, stable, sometimes; the static checks

- **Goal:** the declarations of 3.7 and their checking over V05's histories; the static cone of influence and
  the unpinned-filter lint.
- **Files:** new `Rule.ts` in the core package (declarations are pure data), `laws/Rules.ts`,
  `laws/Footprint.ts`.
- **In scope:** `Rule.invariant`, `Rule.stable`, `Rule.sometimes` over a fold (`InMemoryProjector` now, a query
  later) with `forEach: <tag>`; checking always at every reachable history, stable across `Orders.downSets` pairs, sometimes by
  first hit; `Footprint.of(rule)` and `Footprint.of(command)` (source tags, emitted tags, pinned-filter tags)
  from the registries; skip commands that cannot affect a rule; lint "command C can break rule R and pins no
  filter over R's sources"; the home-rule check (every tag has exactly one home path) once C01 lands.
- **Out of scope:** merge (V07); reporting (V08).
- **Depends on:** V05. The query form depends on the query registry.
- **Done when:** the fixture's three rules are checked; the lint fires on the fixture with the pin removed,
  before any history is generated.
- **Size:** L. **Risk:** medium (the footprint is tag-level and therefore conservative; say so in the report).

##### V07. Replicas and rules under merge

- **Goal:** The under-merge rule and the replica half of convergence: classify each rule as *holds under merge* or *needs coordination*.
- **Files:** new `laws/Replicas.ts`; reads `SyncServer.ts` (`insertReplicatedEvent` path near 363),
  `Replicator.ts`, `PendingChains.ts`.
- **In scope:** `k` memory stores; commands placed on replicas; sync steps moving downward-closed sets; one
  partition by default; children-before-parents delivery asserted to park and later apply; after quiescence all
  replicas equal (convergence) and each rule re-checked (under merge); `merge: "required" | "coordinated"` on a rule and
  `offline: true | false` on a command, with the test failing only on a contradiction (a `required` rule
  broken, or a `coordinated` rule breakable by commands that are all `offline: true`); the two-branch
  counterexample.
- **Out of scope:** clock skew; more than one partition by default; the real transport.
- **Depends on:** V06, T12 (hub result order and duplicates, or the sync path cannot be trusted), T19.
- **Done when:** on the fixture, `OneOpenLoanPerBook` is reported as needing coordination with the counterexample
  of 3.5, and `AReturnedLoanStaysReturned` as holding under merge.
- **Size:** L. **Risk:** medium.

##### V08. `Verify.model`: one call, the report, shrinking, stories

- **Goal:** the single test of 3.7 and the report of 3.5.
- **Files:** new `Verify.ts`, `laws/Report.ts`, `laws/Shrink.ts`, `Story.ts` in the testing package.
- **In scope:** `Verify.model(model, options)` composing V03–V07; the report sections *By construction*,
  *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed*, *Not done*; a pass means the whole
  check was done, with `allow: { truncated }`; shrinking by descendant-closed removal and the order of 3.5; a
  minimal `Story` (given a chain, when a command, then events or a refusal, strict about unasserted events) and
  every counterexample rendered as one; a Mermaid rendering of the counterexample DAG.
- **Out of scope:** clocks, stubs and the rest of Alchemy's `Story`.
- **Depends on:** V07.
- **Done when:** the fixture's run prints the report of 3.5; a counterexample's story, pasted into a test, fails
  the same way.
- **Size:** L. **Risk:** low.

##### V09. Rule lock and `require`

- **Goal:** a rule cannot be deleted, weakened or silently downgraded.
- **Files:** `laws/Lock.ts`.
- **In scope:** a lock file per model holding each rule's name, kind, footprint, `merge` class and source text;
  failure on a missing rule, a narrower footprint, a changed class or changed text; `UPDATE_VERIFY_LOCK=1`
  outside `CI` only; `require: { byConstruction: [...], underMerge: [...] }`.
- **Out of scope:** semantic comparison of predicates (Alchemy uses the solver for it).
- **Depends on:** V08.
- **Done when:** weakening a fixture rule fails the test with the rule named.
- **Size:** S. **Risk:** low.

##### V10. Spike: can Alchemy's prover read a fold?

- **Goal:** find out, in a time box, whether `Verify.aggregate` can prove a rule of this library unbounded.
- **Files:** `docs/evaluation/` note only; a throwaway example outside the workspace packages.
- **In scope:** write the library fixture's `OpenLoans` fold and `LoanBook`/`ReturnBook` by hand as a
  `Domain.Aggregate` (state = fold state, `evolve` = handlers, `decide` = precondition and handler), with
  `OneOpenLoanPerBook` as an invariant; run `Verify.aggregate`; record what was proved, what the prover refused
  to read, and whether such a facade could be generated from a query definition.
- **Out of scope:** any dependency on Alchemy in the library.
- **Depends on:** V06 (for the rule to compare with). Needs the owner's agreement to install
  `@alchemy.run/domain` and `z3-solver` (network).
- **Done when:** the note says yes, no, or under which restrictions, with the report output.
- **Size:** S (two days, boxed). **Risk:** high that the answer is no; low cost.

#### Wave 6 additions: the Alchemy host and the deploy experience

##### C17. Scope object on `alchemy/Workers/ObjectHost`

- **Goal:** one scope-object implementation that runs on Cloudflare, Rivet, Effect Cluster and memory.
- **Read first:** this document 4.2 (I1); `alchemy/src/Workers/ObjectHost.ts` at the pinned tag; module-map `03`.
- **Files:** new `packages/graph-eventstore-alchemy/`: `ObjectStorageKv.ts` (an adapter from `ObjectStorage` to
  `ListenableKeyValueStore`), `Scopes.ts` (`layerScopes()` calling `ObjectHost.declare`), tests on Alchemy's
  in-memory host.
- **In scope:** methods `execute`, `read`, `append`, `pull`, `push`, and `fetch` for live reads over
  `ObjectState.sockets`; `exclusive` around the commit; per-scope layout version in storage.
- **Out of scope:** SQL storage (C02–C10); cross-scope commands.
- **Depends on:** C01, T27 (contexts on the key-value store), T31 (atomic chains), T28. Needs the owner's
  agreement to add `alchemy` as a dev dependency.
- **Done when:** the conformance suite passes against a scope object on the in-memory host; the memory index at
  start is measured for a 10,000-event scope and recorded.
- **Size:** L. **Risk:** medium (Alchemy's contract is a fortnightly beta; the key-value store's start-up index).

##### C18. `GraphCloudflare.layerScopes()` and `providers()`

- **Goal:** the SQLite scope store of C06–C08 declared through `@alchemy.run/cloudflare`, with no `wrangler` file.
- **Files:** `packages/graph-eventstore-alchemy/Cloudflare.ts`; `examples/cloudflare/alchemy.run.ts`.
- **In scope:** the Durable Object class declared in code; `providers()` that stamps the layout version, refuses
  a newer one, and on a new or changed projection replays the affected scopes before the deploy finishes, with
  progress.
- **Out of scope:** Rivet and Cluster (C17 covers them).
- **Depends on:** C07, C08, C10. **Replaces** the "same as an Alchemy resource" half of C16.
- **Done when:** `alchemy deploy` deploys the example from four files; adding a projection and deploying again
  fills it from history.
- **Size:** L. **Risk:** medium.

##### C19. Function and Postgres constructs, extracted from RouteLab's stack

- **Goal:** a second one-command target: a stateless function, a Postgres store with `live: false`, the drain
  behind a queue.
- **Files:** `packages/graph-eventstore-alchemy/Aws.ts` (or `Function.ts`); `examples/aws/`. Source of the
  pattern: RouteLab `infra/stack` (not copied wholesale; RouteLab names removed).
- **Depends on:** T15 (the drain reports what happened), T39, C13 for the Cloudflare variant.
- **Done when:** the example deploys to an AWS account and to the local emulator with one command.
- **Size:** M. **Risk:** low.

##### C20. Add to C01: the cross-scope protocol and the home-rule law

- **Goal:** C01's note takes a position on cross-scope commands and states the checks.
- **Files:** `docs/decisions/2026-12-scopes.md` (C01's file).
- **Content to add:** first cut: pinned filters in one scope, others advisory, parent scope as writer; second
  cut: prepare (hold appends matching the pinned filters), one committing write at the home scope, idempotent
  tell, recovery by re-running, no timeouts, with Alchemy's measured costs as the expectation; the home-rule
  check of V06; the mapping table of 4.1.
- **Depends on:** C01. **Size:** S. **Risk:** low; needs the owner.

#### Wave 8: surfaces (after T35; queries join when the query registry exists)

##### S01. `Api`: a typed, exposed subset, and an RPC group with a typed client

- **Goal:** one declaration that names which commands (and later queries) a client may reach, and serves them.
- **Files:** new `packages/graph-eventstore-api/`: `Api.ts`, `Rpc.ts`.
- **In scope:** `Api(name, { commands, expose })`, nothing exposed by default; an Effect `RpcGroup` (a procedure
  per command, with its declared refusals as typed errors); `clientHttp`, `clientInProcess`; request context
  through middleware (T33).
- **Depends on:** T32–T35.
- **Done when:** the example's web page calls `LoanBook` through the generated client with typed refusals.
- **Size:** L. **Risk:** medium (type cost; measure with T04's benchmark).

##### S02. HTTP with OpenAPI, and MCP tools

- **Goal:** the same Api for scripts and agents.
- **Files:** `packages/graph-eventstore-api/Http.ts`, `Ai.ts`.
- **In scope:** `toHttpApi(api)` on Effect `HttpApi`; `toToolkit(api)` and `toMcp(api)` on `effect/ai`; a
  `description` annotation feeding all three; a refusal as a tagged JSON result. State the same limits Alchemy
  states (no per-caller tool listing, no approval prompt).
- **Depends on:** S01.
- **Done when:** an MCP client lists and calls `LoanBook`; `/openapi.json` validates.
- **Size:** M. **Risk:** low.

##### S03. Live reads and the CLI

- **Goal:** `watch` over a WebSocket or Server-Sent Events; a command-line tool from the Api.
- **Depends on:** S01; the query registry for `watch`; C08 for sockets on Cloudflare.
- **Size:** M. **Risk:** low.

### 5.3 Suggested order

1. Now, alongside waves 1–2: **V01, V02**, then **V03** in parts. They harden the rebuild itself.
2. With T36: **V04**. This is the first publishable claim ("your projector is order-independent, or here is the
   swap").
3. After wave 4: **V05, V06, V07**, then **V08**. This is the answer to "Verify", and under merge is what Alchemy cannot
   say.
4. In parallel after T35: **S01, S02**.
5. Wave 6 as planned, with **C20** folded into C01 at once, **C17** as the cheap first host, **C18** and
   **C19** for the deploy experience.
6. **V09** and the **V10** spike when V08 exists.

---

## 6. What to say publicly, when it is true

- "Rules are checked over every legal order of events, not only every sequence of commands, because a DAG says
  which orders are legal."
- "For every rule, the harness says whether it survives two devices deciding offline, and shows the two
  branches when it does not."
- "A projection written with intents is order-independent by construction."
- And what not to say: that rules are *proved*. Alchemy proves; this checks small scopes exhaustively and
  samples beyond. The report must keep those words apart, as theirs does.

---

## 7. Not verified

- **The prover's and explorer's internals.** Described from header comments, option types, the manual and the
  release post. In particular the claim of "over 900 library functions" and the fiber model are the post's.
  Whether `Explore` deduplicates states (the report prints "9,725 states") was not confirmed in the code.
- **`alchemy.run` itself** was unreachable; the posts and manual were read from the repository at the tag, which
  may differ slightly from the rendered site.
- **`ObjectHost` on Cloudflare**: whether SQL storage is reachable through the neutral contract; how
  `transaction(effect)` is made atomic on each host.
- **`AI.Process` and plain Effect toolkits** (4.2).
- **Cloudflare platform facts** repeated from `cloudflare.md` keep its caveat: from memory, to be checked.
- **fast-check features.** Model-based commands and a scheduler exist in fast-check as far as I remember; the
  design above does not rely on them (plans plus stale snapshots replace both).
- **Costs.** No run time for any proposed check was measured. The space here is larger than Alchemy's; the
  default bounds in 3.4 are a starting point to be tuned on the fixture.
- **RouteLab's stack** was confirmed only to depend on `alchemy` 2.0.0-beta.85; how much of it is generic was
  not assessed.
- **Nothing was installed or run.** No test of this repository was executed for this document.
