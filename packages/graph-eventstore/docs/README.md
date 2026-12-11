# graph-eventstore: design documents

This folder holds the design record of the library: the concept notes, and the dated plans written while it
grew inside the RouteLab monorepo (December 2025 to December 2026). 115 documents were copied on 2026-12-10, when the
library moved to its own repository. They are history: they explain why the code is the way it is, and they do not
describe an API promise.

- `guides/`: how-to guides on today's API, current rather than history: [one file per domain](guides/registry-by-domain.md).
- `concepts/` (7): what entity-less event sourcing is, how to model with it, and where the architecture was heading.
- `history/` (108): dated plans and explorations, original file names kept. `history/2026-07-05-schema-graph-design-revision/`
  (24) is one design effort kept together.

The evaluation of the public interfaces, written at extraction, is in the repository root:
`docs/evaluation/2026-12-10-interface-evaluation.md`.

## How to read these

Every copied file starts with a note saying where it came from. Three things hold for all of them:

1. **They use RouteLab's domain.** RouteLab is a transit survey platform. Examples name its events
   (`NetworkModelCreated`, `OnboardSurveyStarted`, `UserAccountCreated`), its apps (`apps/observer` is the phone app,
   `apps/gql-api` the GraphQL server, `apps/projectors-runner` the projector host) and its packages
   (`packages/events`, `packages/commands`). None of those are in this repository.
2. **Paths, line numbers and commit hashes point at the private monorepo.** `packages/graph-eventstore/src/...`
   paths still match this repository's layout; everything else does not resolve here.
3. **Status lines were true when written.** The index below repeats each document's own status line. "done" means
   done in the monorepo at that time.

## Timeline: how the library got here

**January 2025: Command Context Consistency.** The first plans (`2025-01-13-ccc-*`, `2025-01-23-ccc-implementation-plan-final`)
follow Ralf Westphal's articles on event sourcing without aggregates: one event stream, and each command defines the
slice of history it must be consistent with. Payload predicates were JSONLogic from the second iteration on, so that a
filter is data and can be compiled to SQL. The work then stopped for about eleven months. (These files were first
committed in December 2025; their names carry the dates they were written.)

**December 2025: the first store.** `2025-12-10-eventstore-effect-design` restarts the work as
`@routelab/eventstore-effect` on Effect. The first commit of what became this package (2025-12-28) is a Postgres
journal with causal filtering: each event row stores the ids of all its ancestors, so "every event that traces to X"
is one indexed containment check. The fluent builders for invariants and commands follow within days, and GraphQL
mutations are generated from command schemas on 2026-01-03. `concepts/DAG-ARCHITECTURE.md` describes this first shape.

**January to March 2026: chains, projectors, sync.** `EventChain`, then `DraftEventChain` (2026-02-04), make a
multi-event append one typed value, and `store.append` accepts nothing else from 2026-02-09
(`2026-02-09-eventstore-append-refactor`). `RelationalProjector` and `FreeRelationalProjector` write read models to
Postgres with checkpoints; read-your-writes arrives as a wait on those checkpoints
(`2026-02-08-read-your-writes-plugin-design`). A SQLite store and a first sync protocol give the phone an offline
store (`2026-02-15-distributed-eventstore-implementation`), moved onto Effect RPC in March
(`2026-03-01-sync-rpc-migration`).

**April 2026: ideas that were not built.** `2026-04-07-graph-eventstore-future-ideas` and its three companions
propose layers over the registry, protocols (lifecycle stories), backlink semantics and an event explorer. Most of it
was set aside. The ideas that survived came back in smaller forms: commutativity rules, optional backlinks, the
path builder.

**June and July 2026: the registry redesign.** The schema-graph revision (`history/2026-07-05-schema-graph-design-revision/`,
start from `2026-06-29-design-index`) settled the registry's shape:

- No layer abstraction (`2026-06-30-layer-alternatives-and-objectives`).
- Event tags lose their version suffix. An event changes through revisions: `revisePayload` with an upcast, later
  `addBacklink` and `deprecate` (`2026-06-29-type-safe-upcast-chains-spike`, `2026-07-12-backlink-evolution-api-design`,
  `2026-10-09-registry-evolution-migrate-deprecate`).
- Structural commutativity: two backlink paths of one event must reach the same ancestor, declared on the event and
  enforced at append (`2026-07-03-commutativity-enforcement-design`). A first type-level encoding ran the compiler out
  of memory and was replaced by the typed path builder (`2026-07-08-typed-commutativity-paths-plan`).
- "Invariant" was renamed "precondition" (`2026-07-03-preconditions-vs-invariants-duality`), and both became "requirement" in 0.1 (DR-C; `Requirement.ts`, `RequirementFailed`, `Requirement.make`).
- Optional backlinks (`2026-07-08-optional-backlinks`).

In the same weeks the store interface was split into reader and writer services, ghost nodes learned to narrow union
backlinks, an in-memory store was added for tests (`2026-07-15-in-memory-graph-eventstore-design`), and command errors
were classified: a refused command is a value, a broken handler is a defect, only infrastructure fails the effect
(`2026-07-16-command-error-classification`).

**August 2026: content addressing, and a sync design that was deferred.** Event ids became the hash of the event's
tag, payload, time and backlinks (`2026-08-02-content-addressed-merkle-dag-design`). Append became idempotent: two
devices recording the same fact converge on one event. A week of sync design followed: peer-to-peer replication
streams, a comparison with Ditto, identity and PII seams, and the SyncGate scope grammar (a scope is a set of events
closed under ancestors). `2026-08-07-sync-design-index` and `2026-08-07-design-supersession-ledger` say which of those
documents is current. The whole arc was deferred on 2026-08-12 and only parts of it were built later.

**August to October 2026: the projector question.** `2026-08-01-projector-execution-models-exploration` and
`2026-08-01-projector-runtime-substrate-decision` weigh how projectors should run. `2026-08-19-read-fabric-sync-engines`
compares relational sync engines and leads to projections declared as incrementally maintained SQL views on the
pg_trickle extension (`2026-08-20-pg-trickle-ts-api-design`). pg_trickle was removed on 2026-10-16 after repeated
defects and because managed Postgres cannot run it. Its replacement is in this package: the declared projector
(`Projector.for`), whose handlers return intents (upsert, delta, delete, with last-writer-wins stamps) that a combiner
merges, so a projector is correct whatever order events arrive in (`2026-10-15-projector-runtime-implementation`,
`2026-10-15-sharded-projectors-and-projector-api-findings`). One shared feed serves every projector
(`2026-10-15-shared-feed-pubsub-implementation`) and each declares a latency requirement
(`2026-10-15-projector-freshness-sla`).

**September 2026: the phone's store and the subscribe contract.** A key-value store replaced SQLite on the phone
(`2026-09-13-kv-event-store-design`). It has no sequence numbers, which forced the next change: `subscribe` returns
an opaque cursor with each event, and only the issuing store can read it
(`2026-09-27-event-store-subscribe-and-cursors`). Replication became declarative: a `ReplicationStream` is a described
scope, a `Replicator` converges it (`2026-09-14-replication-streams-over-rpc-design`,
`2026-10-11-one-replication-api-implementation`).

**October and November 2026: the read side reconsidered.** `concepts/architecture-roadmap-2026-10.md` states the
direction: definitions are pure code, effects are layers, projections are caches of queries, and a scope (the cone of
events under a root) is the unit of authorization, sync, freshness and sharding. Five explorations dated 2026-10-28
follow it through: what a GraphQL planner gives an event-native backend, the read side without Postgres, graph storage
for folds and reachability, authorization as path queries, and how Alchemy's domain package runs on Durable Objects.
None of it was built. What was built is smaller: a projector "step" that a read can run before it waits
(`2026-11-01-inline-projections-design`, `ReadFreshness`), advisory reads and memoized context reads for commands, and
a `(tag, ancestor)` index. `2026-11-08-chained-lineage-filters` evaluates a richer filter and decides "not yet".

**December 2026: extraction.** The package was copied into its own repository on 2026-12-10.

## Paths that were abandoned

| Path | Replaced by | Where to read |
|---|---|---|
| Version-suffixed event tags (`ProjectCreated_v1`) | Revisions on one tag | `2026-06-29-type-safe-upcast-chains-spike` |
| `reviseStructure` | `addBacklink` with read-time migration, `deprecate` | `2026-07-08-optional-backlinks`, `2026-10-09-registry-evolution-migrate-deprecate` |
| Registry layers, protocols, lifecycle stories | Nothing; commutativity rules cover the structural part | `2026-04-07-*`, `2026-06-30-layer-alternatives-and-objectives` |
| Event-sequence backlinks | `narrow()` on union backlinks | `2026-06-25-event-sequence-backlinks` |
| `SubgraphSpec` | SyncGate grammar, then `ReplicationStream` | `2026-06-17-subgraph-spec`, `2026-08-07-syncgate-grammar` |
| UUIDv7 event ids | Content addresses | `2026-07-15-content-addressable-event-ids`, `2026-08-02-content-addressed-merkle-dag-design` |
| Peer-to-peer sync, certificates | Deferred; hub-and-spoke replication streams were built | `2026-08-03-p2p-replication-streams-design`, `2026-08-06-ditto-comparison-and-hardening-roadmap` |
| pg_trickle projections | Declared projectors with intents | `2026-08-20-pg-trickle-ts-api-design`, `2026-10-15-projector-runtime-implementation` |
| Effect Cluster as the projector substrate | In-process runner, then a serverless drain | `2026-08-01-projector-runtime-substrate-decision` |
| Sequence numbers as the public resume position | Opaque `CursorToken` | `2026-09-27-event-store-subscribe-and-cursors` |
| Chained lineage filters | Not built; a narrower fix | `2026-11-08-chained-lineage-filters` |

## Questions still open

- **Queries.** A projector is a coarse, eager view; nothing in the library names a query, its scope, or the events it
  depends on. Roadmap workstream W2 and the 2026-10-28 explorations describe the intended shape.
- **Store conformance.** The four stores share one interface and several contract suites, but differ in documented
  ways (roadmap W3).
- **Authorization** as paths over the event graph (`2026-10-28-authorization-as-path-queries`, roadmap W5).
- **Schema changes that are safe to deploy** (`2026-10-06-deploy-safe-schemas`, deferred) and a typed effectful
  payload decode (`2026-10-06-effectful-payload-decode-handoff`).
- **The command pipeline** (`2026-10-10-command-pipeline-open-questions`).
- **Subscription conflation** (`2026-09-26-subscription-conflation-design`) and **sharded projectors**
  (`2026-10-15-sharded-projectors-and-projector-api-findings`).

## What was removed, and what was left out

Removed from the copies (17 replacements in 9 files):

- a local checkout path (4 places) and three private links to design explainers;
- two production shell commands, and a database host name;
- a cloud region, the name of a conference, and the name of a client's city (written "City A", 5 places).

Left as they were: RouteLab's own name and its event, app and package names; illustrative people in examples; references
to the authors' working notes (`memory ...`), which point at nothing here.

Not copied:

- Two deployment documents (`2026-10-28-serverless-deployment-direction`, `2026-11-01-event-replication-to-serverless-design`):
  they describe RouteLab's cloud account, network and costs. Several copied documents link to them.
- The four articles by Ralf Westphal that the approach is distilled from: they are his, so they are linked, not copied.
  They are the origin of the library's central ideas; read them first (also credited in the package README):
  - [True Agility Requires Event Sourcing](https://ralfwestphal.substack.com/p/true-agility-requires-event-sourcing): why aggregates and a single model block incremental development, and why events don't.
  - [Command Context Consistency](https://ralfwestphal.substack.com/p/command-context-consistency): each command defines the slice of history it must be consistent with, instead of an aggregate boundary. This is the model behind the command registry and its preconditions.
  - [Slice me nice](https://ralfwestphal.substack.com/p/slice-me-nice): features as command and query slices that share only the event stream.
  - [Scoping Events](https://ralfwestphal.substack.com/p/scoping-events): hierarchical chains of events instead of domain models. Events reference the events that scope them, which became this library's backlinks and its event DAG.
- A recorded design conversation (about 9,000 lines) that the schema-graph documents index by line number.
- RouteLab domain designs, app implementation plans, the security review of 2026-10-11, the audit of RouteLab's own
  events, the Effect 4 migration plan, and the open-source logistics notes. About 100 other monorepo documents mention
  the library only in passing.

## Index

One line per document: its title, then its own status line where it has one.


### concepts/

- [`01-event-sourcing-distilled.md`](concepts/01-event-sourcing-distilled.md): Event Sourcing for True Agility
- [`02-authorization.md`](concepts/02-authorization.md): Extension: Authorization as a Reachability Problem in the Event Graph
- [`04-sampling-target-deprecation-case-study.md`](concepts/04-sampling-target-deprecation-case-study.md): Case Study: "Deprecate" Is Not an Event — Wind-Down as a Decrease
- [`DAG-ARCHITECTURE.md`](concepts/DAG-ARCHITECTURE.md): DAG-Based Event Store Architecture
- [`architecture-roadmap-2026-10.md`](concepts/architecture-roadmap-2026-10.md): Architecture Roadmap: Pure Code First, Effects as Layers. *living document*
- [`event-and-command-modelling-guide.md`](concepts/event-and-command-modelling-guide.md): Events Package — Domain Modeling Guide
- [`read-your-writes.md`](concepts/read-your-writes.md): Read-your-writes in the dashboard

### history/

- [`2025-01-12-event-graph-builder-design.md`](history/2025-01-12-event-graph-builder-design.md): Event Graph Builder Design. *done — apps/domain-docs built event graph viz (EventNode/transformer)*
- [`2025-01-13-ccc-eventstore-implementation.md`](history/2025-01-13-ccc-eventstore-implementation.md): Command Context Consistency (CCC) Event Store Implementation Plan. *superseded by 2025-12-10-eventstore-effect-design.md — early CCC draft, dormant then revived*
- [`2025-01-13-ccc-integration-plan-v2.md`](history/2025-01-13-ccc-integration-plan-v2.md): CCC Integration Plan v2: Using JSONLogic-Effect. *superseded by 2025-01-13-ccc-integration-plan-v3.md — iterated to v3*
- [`2025-01-13-ccc-integration-plan-v3-generics-refined.md`](history/2025-01-13-ccc-integration-plan-v3-generics-refined.md): CCC Integration Plan v3: Type-Safe Generics Edition. *superseded by 2025-01-23-ccc-implementation-plan-final.md — refinement folded into final plan*
- [`2025-01-13-ccc-integration-plan-v3.md`](history/2025-01-13-ccc-integration-plan-v3.md): CCC Integration Plan v3: PostgreSQL-First with Pure Effects. *superseded by 2025-01-13-ccc-integration-plan-v3-generics-refined.md — generics pass followed*
- [`2025-01-13-ccc-integration-plan.md`](history/2025-01-13-ccc-integration-plan.md): CCC Integration Plan: Building on Existing Event Store. *superseded by 2025-01-13-ccc-integration-plan-v2.md — iterated to v2*
- [`2025-01-13-ccc-policy-expander.md`](history/2025-01-13-ccc-policy-expander.md): Policy-Based Event Expansion with Recursive Effects. *superseded by 2025-01-23-ccc-implementation-plan-final.md — folded into final plan*
- [`2025-01-23-ccc-implementation-plan-final.md`](history/2025-01-23-ccc-implementation-plan-final.md): CCC Event Store Implementation Plan - Final. *superseded by 2025-12-10-eventstore-effect-design.md — dormant ~11mo, revived as eventstore-effect*
- [`2025-12-10-eventstore-effect-design.md`](history/2025-12-10-eventstore-effect-design.md): @routelab/eventstore-effect Design. *done — evolved into packages/graph-eventstore (CmdRegistry/EventRegistry)*
- [`2025-12-10-eventstore-effect-enhancements.md`](history/2025-12-10-eventstore-effect-enhancements.md): @routelab/eventstore-effect Enhancements Implementation Plan. *done — invariants/auth landed in graph-eventstore (DomainPrecondition.ts)*
- [`2025-12-10-eventstore-effect-progress.md`](history/2025-12-10-eventstore-effect-progress.md): @routelab/eventstore-effect Implementation Progress. *done — phases landed; package later renamed graph-eventstore*
- [`2025-12-24-concrete-implementation-code-elements.md`](history/2025-12-24-concrete-implementation-code-elements.md): 2025-12-24-concrete-implementation-code-elements.md. *done — catalog landed as EventRegistry/CmdRegistry API (renamed)*
- [`2026-01-18-projector-schema-support-design.md`](history/2026-01-18-projector-schema-support-design.md): Projector Schema Support Design. *done — .withSchema() documented/used in RelationalProjector builder*
- [`2026-02-08-read-your-writes-plugin-design.md`](history/2026-02-08-read-your-writes-plugin-design.md): Read-Your-Writes PostGraphile Plugin Design. *done — apps/gql-api/plugins/read-your-writes.ts exists*
- [`2026-02-09-eventstore-append-refactor.md`](history/2026-02-09-eventstore-append-refactor.md): EventStore Append Refactor: DraftEventChain Integration. *done — store.append(DraftEventChain) in GraphEventStoreClientPostgres.ts*
- [`2026-02-15-distributed-eventstore-implementation.md`](history/2026-02-15-distributed-eventstore-implementation.md): Distributed Event Store - Implementation Plan. *superseded by 2026-08-03-p2p-replication-streams-design.md — replication approach redesigned later*
- [`2026-03-01-graph-event-store-sync-rpc-evolution.md`](history/2026-03-01-graph-event-store-sync-rpc-evolution.md): Plan: Migrate Sync to @effect/rpc. *done — EventSyncRpcs/SyncRpc.ts/SyncRpcServer.ts exist*
- [`2026-03-01-sync-rpc-migration.md`](history/2026-03-01-sync-rpc-migration.md): Sync RPC Migration Implementation Plan. *done — EventSyncRpcs/SyncRpc.ts/SyncRpcServer.ts exist*
- [`2026-03-14-projector-sequence-diagram-tracer.md`](history/2026-03-14-projector-sequence-diagram-tracer.md): Projector Sequence Diagram Tracer. *done — renderMermaidSequenceDiagram in ProjectorTrace.ts*
- [`2026-03-16-mobile-event-store-module-design.md`](history/2026-03-16-mobile-event-store-module-design.md): Mobile Event Store Module Design. *superseded by 2026-03-21-event-store-atom-redesign.md — ManagedRuntime approach replaced by Atom.runtime*
- [`2026-03-18-event-sync-server.md`](history/2026-03-18-event-sync-server.md): Event Sync Server Implementation Plan. *done — apps/event-sync-server exists per architecture*
- [`2026-04-07-backlink-semantics-and-layers-design.md`](history/2026-04-07-backlink-semantics-and-layers-design.md): Backlink Semantics and Layers Design. *proposed — Layer API not found in EventRegistry.ts*
- [`2026-04-07-event-explorer-visualization-design.md`](history/2026-04-07-event-explorer-visualization-design.md): Event Explorer Visualization Design. *proposed — apps/event-explorer never created*
- [`2026-04-07-graph-eventstore-future-ideas.md`](history/2026-04-07-graph-eventstore-future-ideas.md): Graph Event Store: Future Ideas and Architectural Directions. *proposed — brainstorm ideas list, explicitly not implementation-ready*
- [`2026-04-07-protocols-lifecycle-stories-design.md`](history/2026-04-07-protocols-lifecycle-stories-design.md): Protocols: Lifecycle Stories for the EventRegistry. *proposed — no ProtocolBuilder/defineProtocol in graph-eventstore*
- [`2026-06-17-subgraph-spec.md`](history/2026-06-17-subgraph-spec.md): SubgraphSpec: Declarative, Parametrized Event DAG Views. *superseded by 2026-08-07-syncgate-grammar.md — SubgraphSpec not found in code; later sync design (SyncGate) covers this*
- [`2026-06-18-ghost-node-polymorphic-matching-design.md`](history/2026-06-18-ghost-node-polymorphic-matching-design.md): Ghost Node Polymorphic Matching Design. *done — .narrow( pattern implemented in GraphNode.ts*
- [`2026-06-24-eventstore-reader-writer-split.md`](history/2026-06-24-eventstore-reader-writer-split.md): EventStore Reader/Writer Split — Implementation Plan. *done — EventStoreReader/Writer tags in GraphEventStoreClient.ts*
- [`2026-06-25-event-sequence-backlinks.md`](history/2026-06-25-event-sequence-backlinks.md): Event Sequence Backlinks. *proposed — obsolete, never built: narrow() used instead*
- [`2026-06-28-sqlite-subscribe-pubsub.md`](history/2026-06-28-sqlite-subscribe-pubsub.md): SQLite In-Memory PubSub Subscribe Implementation Plan. *done — PubSub + subscribeToLatestSequence in SQLite client*
- [`2026-07-06-events-commands-split.md`](history/2026-07-06-events-commands-split.md): Events/Commands Package Split Plan. *done — packages/commands exists separately from packages/events*
- [`2026-07-08-optional-backlinks.md`](history/2026-07-08-optional-backlinks.md): Optional Backlinks + addBacklink Implementation Plan. *done — OptionalBacklink/opt()/addBacklink present in EventRegistry.ts*
- [`2026-07-12-backlink-evolution-api-design.md`](history/2026-07-12-backlink-evolution-api-design.md): Backlink Evolution API Design. *proposed — addBacklink/deprecate landed; deprecateBacklink/renameBacklink not implemented*
- [`2026-07-15-command-audit-and-precondition-errors-design.md`](history/2026-07-15-command-audit-and-precondition-errors-design.md): Command Audit & Precondition Error Modeling — Design. *done — errorTypeName/defaultMessage fields on PreconditionMetadata, surfaced in build-command-sdl.ts*
- [`2026-07-15-content-addressable-event-ids.md`](history/2026-07-15-content-addressable-event-ids.md): Content-Addressable Event IDs — Design Idea. *superseded by 2026-08-02-content-addressed-merkle-dag-design.md — doc itself says "Considered and deferred"; later design exists*
- [`2026-07-15-in-memory-graph-eventstore-design.md`](history/2026-07-15-in-memory-graph-eventstore-design.md): In-Memory Graph Event Store — Design. *done — GraphEventStoreClientMemory.ts + memory.ts exist with tests*
- [`2026-07-15-in-memory-graph-eventstore-plan.md`](history/2026-07-15-in-memory-graph-eventstore-plan.md): In-Memory Graph Event Store Implementation Plan. *done — MemoryGraphEventStore.test.ts exists, STM-based store built*
- [`2026-07-16-command-error-classification.md`](history/2026-07-16-command-error-classification.md): Command Error Classification. *done — CycleDetected/Effect.die defect pattern matches exactly in CommandBuilder.ts*
- [`2026-07-16-projector-observability-plan.md`](history/2026-07-16-projector-observability-plan.md): Projector Observability — Implementation Plan. *done — dependencies and otel.ts landed in apps/projectors-runner*
- [`2026-07-16-projector-optimization-ideas.md`](history/2026-07-16-projector-optimization-ideas.md): Projector Optimization Ideas. *accepted — brain-dump of ideas "not planned for immediate implementation"; informed later metrics design*
- [`2026-07-16-projector-performance-metrics-design.md`](history/2026-07-16-projector-performance-metrics-design.md): Projector Performance Metrics — Design. *accepted — SLA tiers concept; no direct alerting code found but still relevant framing*
- [`2026-08-01-projector-execution-models-exploration.md`](history/2026-08-01-projector-execution-models-exploration.md): Projector Execution Models — Architecture Exploration. *superseded by 2026-08-31-merge-pgtrickle-into-projectors-runner-design.md — scheduled-pull/dirty-tracking later removed by pg_trickle rewrite*
- [`2026-08-01-projector-runtime-substrate-decision.md`](history/2026-08-01-projector-runtime-substrate-decision.md): Projector Runtime Substrate — Decision & Trajectory. *done — current state matches: in-process runner, no Effect Cluster needed yet*
- [`2026-08-01-reactive-rematerialization-projector-design.md`](history/2026-08-01-reactive-rematerialization-projector-design.md): Reactive Re-Materialization Projector — Framework Design Exploration. *superseded by 2026-08-31-merge-pgtrickle-into-projectors-runner-design.md — framework primitive never built; pg_trickle replaced the pattern*
- [`2026-08-02-content-addressed-merkle-dag-design.md`](history/2026-08-02-content-addressed-merkle-dag-design.md): Content-Addressed Event IDs — Merkle DAG Formalization & Implementation Plan. *done — content-addressed ids landed per memory and graph-eventstore code*
- [`2026-08-03-p2p-replication-streams-design.md`](history/2026-08-03-p2p-replication-streams-design.md): P2P Replication Streams — Design. *proposed — sync arc deferred 2026-08-12; SyncRpc stack still in service*
- [`2026-08-04-replication-memory-demo-implementation.md`](history/2026-08-04-replication-memory-demo-implementation.md): Replication Protocol (Memory Store) + Offline Sync Demo — Implementation Plan. *proposed — never executed; no apps/sync-demo; Tier 0 is re-entry start per memory*
- [`2026-08-06-ditto-comparison-and-hardening-roadmap.md`](history/2026-08-06-ditto-comparison-and-hardening-roadmap.md): graph-eventstore vs. Ditto — Comparison, Hardening Roadmap & the Cert/TTL Revisit. *proposed — analysis/roadmap only; sync arc deferred 2026-08-12*
- [`2026-08-06-identity-authz-pii-seams.md`](history/2026-08-06-identity-authz-pii-seams.md): Identity, Authorization & PII Seams — Design. *proposed — design-only; sync arc deferred 2026-08-12*
- [`2026-08-07-design-supersession-ledger.md`](history/2026-08-07-design-supersession-ledger.md): Design supersession ledger — what is CURRENT across the sync/identity/grammar docs. *done — index*
- [`2026-08-07-sync-design-index.md`](history/2026-08-07-sync-design-index.md): Sync & identity design — index by big idea. *done — index*
- [`2026-08-07-syncgate-grammar.md`](history/2026-08-07-syncgate-grammar.md): SyncGate scope grammar — a down-set algebra over the event DAG. *proposed — design only, not implemented; sync arc deferred*
- [`2026-08-17-entity-identity-regimes.md`](history/2026-08-17-entity-identity-regimes.md): Entity identity regimes — nominal, content, and none (the assertion-solved third). *done — domain synthesis doc, delivered and informs model*
- [`2026-08-19-read-fabric-sync-engines.md`](history/2026-08-19-read-fabric-sync-engines.md): Read-fabric redesign — relational sync engines, pg_trickle, and the storage carve. *accepted — synthesis informed pg-trickle-ts-api design, which was implemented*
- [`2026-08-20-pg-trickle-ts-api-design.md`](history/2026-08-20-pg-trickle-ts-api-design.md): A declarative TypeScript API for pg_trickle stream-table projectors. *done — packages/pg-trickle-projector builder implemented*
- [`2026-08-25-porting-new-projections-to-imperative-design.md`](history/2026-08-25-porting-new-projections-to-imperative-design.md): Porting new projections back to the imperative RelationalProjector. *done — executed at the time; pg_trickle later re-merged in (2026-08-31)*
- [`2026-09-13-kv-event-store-design.md`](history/2026-09-13-kv-event-store-design.md): KV-Backed Graph Event Store (MMKV) — Design. *done — MMKV store live across observer/core*
- [`2026-09-14-replication-streams-over-rpc-design.md`](history/2026-09-14-replication-streams-over-rpc-design.md): ReplicationStreams over the RPC substrate — Design. *done — ReplicationStream.ts in graph-eventstore, used by observer*
- [`2026-09-24-eventstore-subscription-attach.md`](history/2026-09-24-eventstore-subscription-attach.md): Event store subscriptions attach too late — handover brief. *superseded by 2026-09-27-event-store-subscribe-and-cursors.md — bug folded into subscribe/cursor redesign*
- [`2026-09-26-subscription-conflation-design.md`](history/2026-09-26-subscription-conflation-design.md): Subscription conflation in the event store — design note. *proposed — deferred follow-up, not built*
- [`2026-09-27-event-store-subscribe-and-cursors.md`](history/2026-09-27-event-store-subscribe-and-cursors.md): Event Store Subscriptions, Cursor Tokens and Display Aliases: Implementation Plan. *done — CursorToken, Cursor.ts implemented in graph-eventstore*
- [`2026-09-27-projector-runner-liveness-followup.md`](history/2026-09-27-projector-runner-liveness-followup.md): Projector Runner Liveness: Follow-up Plan. *done — gap-filler replaced with latch + sync stream (Part 1)*
- [`2026-10-06-deploy-safe-schemas.md`](history/2026-10-06-deploy-safe-schemas.md): Deploy-Safe Schemas Implementation Plan. *accepted — status: deferred, decisions agreed, not started*
- [`2026-10-06-effectful-payload-decode-handoff.md`](history/2026-10-06-effectful-payload-decode-handoff.md): Handoff: effectful payload decode across the event stores. *accepted — interim fix shipped; typed version not started*
- [`2026-10-09-registry-evolution-migrate-deprecate.md`](history/2026-10-09-registry-evolution-migrate-deprecate.md): Registry evolution: `addBacklink` migrations and `deprecate`. *done — status: implemented*
- [`2026-10-10-command-pipeline-open-questions.md`](history/2026-10-10-command-pipeline-open-questions.md): Command pipeline — open questions (from StartSurvey). *proposed — open questions 1,4,5 still open*
- [`2026-10-11-one-replication-api-implementation.md`](history/2026-10-11-one-replication-api-implementation.md): One Replication API — Implementation Plan
- [`2026-10-11-read-model-portability.md`](history/2026-10-11-read-model-portability.md): Read-model portability: what could leave Postgres + pg_trickle. *research report, 2026-10-11*
- [`2026-10-15-graphql-vs-effect-rpc-reads.md`](history/2026-10-15-graphql-vs-effect-rpc-reads.md): Dashboard reads: GraphQL fragments, or Effect RPC with batching?
- [`2026-10-15-projector-data-architecture-audit.md`](history/2026-10-15-projector-data-architecture-audit.md): Projector data architecture audit
- [`2026-10-15-projector-freshness-sla.md`](history/2026-10-15-projector-freshness-sla.md): Projector freshness: a latency requirement per projector. *T1–T4 built on 2026-10-15 with the feed (2026-10-15-shared-feed-pubsub-implementation.md §11); every Decide item accepted as recommended*
- [`2026-10-15-projector-runtime-implementation.md`](history/2026-10-15-projector-runtime-implementation.md): Projector runtime: declarative API, intents, logical shards, one feed, pg_trickle replaced — implementation plan. *in progress*
- [`2026-10-15-sharded-projectors-and-projector-api-findings.md`](history/2026-10-15-sharded-projectors-and-projector-api-findings.md): Sharded projectors and a declarative projector API: findings and suggestions. *research and design, nothing changed ·*
- [`2026-10-15-shared-feed-pubsub-implementation.md`](history/2026-10-15-shared-feed-pubsub-implementation.md): Shared event feed in projectors-runner — implementation plan. *T1–T6 built; on by default since release step 2 (2026-10-16): `PROJECTOR_FEED=0` runs the old path, kept one release for the owner's measurement*
- [`2026-10-28-alchemy-domain-serverless-mechanics.md`](history/2026-10-28-alchemy-domain-serverless-mechanics.md): Alchemy's domain package on Cloudflare: the serverless mechanics, and what they teach us. *exploration, 2026-10-28, part five*
- [`2026-10-28-authorization-as-path-queries.md`](history/2026-10-28-authorization-as-path-queries.md): Authorization as path queries over the event DAG. *exploration, 2026-10-28, part four*
- [`2026-10-28-graph-storage-for-folds-and-reachability.md`](history/2026-10-28-graph-storage-for-folds-and-reachability.md): Graph storage for folds and reachability. *exploration, 2026-10-28, part three*
- [`2026-10-28-lean-read-side-grafast-exploration.md`](history/2026-10-28-lean-read-side-grafast-exploration.md): A lean read side: what Grafast is, and reading from the events. *exploration, 2026-10-28*
- [`2026-10-28-read-side-without-postgres-and-plan-algebra.md`](history/2026-10-28-read-side-without-postgres-and-plan-algebra.md): The read side without Postgres, and a plan algebra of our own. *exploration, 2026-10-28, part two*
- [`2026-10-28-tiered-event-storage.md`](history/2026-10-28-tiered-event-storage.md): Tiered event storage (W8, reframed). *ideas, 2026-10-28, from a design conversation with the owner*
- [`2026-11-01-inline-projections-design.md`](history/2026-11-01-inline-projections-design.md): Inline projections: design. *decided (owner, 2026-11-05: Q1 option (c), Q3 a `gql_apply` login, read time not*
- [`2026-11-07-runtime-query-planner.md`](history/2026-11-07-runtime-query-planner.md): Runtime query planner: choosing among persisted operations by frontier (slice 5). *design, nothing built*
- [`2026-11-08-chained-lineage-filters.md`](history/2026-11-08-chained-lineage-filters.md): Chained lineage event filters: design and verdict. *Proposal evaluated*
- [`2026-11-08-effect-native-graphql-stack-deep-dive.md`](history/2026-11-08-effect-native-graphql-stack-deep-dive.md): An Effect-native GraphQL stack: deep dive. *research only, nothing decided*

### history/2026-07-05-schema-graph-design-revision/

- [`2026-06-29-design-index.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-design-index.md): EventRegistry Redesign — Document Index. *done — index*
- [`2026-06-29-invariant-taxonomy-design.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-invariant-taxonomy-design.md): Invariant Taxonomy — Design Investigation (WIP). *superseded by 2026-06-30-layer-alternatives-and-objectives.md — layer abstraction rejected*
- [`2026-06-29-layered-registry-dependency-map.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-layered-registry-dependency-map.md): Layered Registry — Capability Dependency Map. *superseded by 2026-06-30-layer-alternatives-and-objectives.md — layer-centric architecture dropped*
- [`2026-06-29-layered-registry-design-investigation.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-layered-registry-design-investigation.md): Layered Registry — Design Investigation. *superseded by 2026-06-30-layer-alternatives-and-objectives.md — layer-centric architecture dropped*
- [`2026-06-29-smart-constructor-audit-layer-protocols.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-smart-constructor-audit-layer-protocols.md): Smart Constructor, Audit Layer, and Protocols — Design (WIP). *in progress — audit backlink landed (actorAccountCreation); rest unconfirmed*
- [`2026-06-29-structural-backlink-versioning.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-structural-backlink-versioning.md): Structural Backlink Versioning. *superseded by 2026-07-12-backlink-evolution-api-design.md — doc self-marks superseded*
- [`2026-06-29-type-safe-upcast-chains-spike.md`](history/2026-07-05-schema-graph-design-revision/2026-06-29-type-safe-upcast-chains-spike.md): Type-Safe Upcast Chains — Design Spike. *done — revisePayload+upcast landed, no _v1 tag suffix*
- [`2026-06-30-append-pipeline-execution-order.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-append-pipeline-execution-order.md): Append Pipeline — Execution Order and Separation of Concerns. *done — describes implemented require/query command pipeline*
- [`2026-06-30-backlink-naming-and-structural-commutativity.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-backlink-naming-and-structural-commutativity.md): Backlink Naming and Structural Commutativity (WIP). *done — verb-noun backlinks + commutes field landed*
- [`2026-06-30-eventstore-design-principles.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-eventstore-design-principles.md): Event Store Design Principles. *accepted — guiding principles still followed*
- [`2026-06-30-invariant-naming-and-semantics.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-invariant-naming-and-semantics.md): Invariant Naming and Semantics — Analysis (WIP). *done — renamed to Precondition terminology in code*
- [`2026-06-30-layer-alternatives-and-objectives.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-layer-alternatives-and-objectives.md): Layer Alternatives and Objectives — Open Investigation. *done — resolution adopted: no layer abstraction*
- [`2026-06-30-remaining-topics.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-remaining-topics.md): Remaining Topics from the Schema Graph Chat. *proposed — backlog of unexplored topics, no decision*
- [`2026-06-30-structural-commutativity-catalogue.md`](history/2026-07-05-schema-graph-design-revision/2026-06-30-structural-commutativity-catalogue.md): Structural Commutativity Catalogue. *done — commutes field enforced, 42 occurrences*
- [`2026-07-01-authorization-as-graph-traversal.md`](history/2026-07-05-schema-graph-design-revision/2026-07-01-authorization-as-graph-traversal.md): Authorization as Graph Traversal (WIP). *superseded by 2026-08-06-identity-authz-pii-seams.md — extended by later authz seam design*
- [`2026-07-02-formal-foundations-graph-sketch.md`](history/2026-07-05-schema-graph-design-revision/2026-07-02-formal-foundations-graph-sketch.md): Formal Foundations — The Schema Graph as a Graph Sketch. *done — informed revisePayload/upcast landed*
- [`2026-07-03-commutativity-enforcement-design.md`](history/2026-07-05-schema-graph-design-revision/2026-07-03-commutativity-enforcement-design.md): Commutativity Enforcement — Implementation Design. *done — backlink_paths column + CommutativityViolationError exist*
- [`2026-07-03-commutativity-enforcement-plan.md`](history/2026-07-05-schema-graph-design-revision/2026-07-03-commutativity-enforcement-plan.md): Commutativity Enforcement Implementation Plan. *done — backlink_paths column + CommutativityViolationError exist*
- [`2026-07-03-preconditions-vs-invariants-duality.md`](history/2026-07-05-schema-graph-design-revision/2026-07-03-preconditions-vs-invariants-duality.md): Preconditions vs. Invariants — The Imperative/Declarative Duality. *done — Precondition terminology adopted in code*
- [`2026-07-05-optional-backlinks-investigation.md`](history/2026-07-05-schema-graph-design-revision/2026-07-05-optional-backlinks-investigation.md): Optional Backlinks Investigation. *done — OptionalBacklink type + opt() landed in EventRegistry.ts*
- [`2026-07-06-event-meaningfulness-taxonomy.md`](history/2026-07-05-schema-graph-design-revision/2026-07-06-event-meaningfulness-taxonomy.md): Event Meaningfulness Taxonomy. *done — framework adopted; reflected in audit/events.ts*
- [`2026-07-06-event-sourcing-vs-crud-analysis.md`](history/2026-07-05-schema-graph-design-revision/2026-07-06-event-sourcing-vs-crud-analysis.md): Event Sourcing vs CRUD — Honest Assessment. *done — pure analysis, delivered conclusion*
- [`2026-07-08-event-naming-philosophy-design.md`](history/2026-07-05-schema-graph-design-revision/2026-07-08-event-naming-philosophy-design.md): Event Naming Philosophy — Design. *superseded by 2026-10-09-network-domain-design.md — verbs landed but canonical doc is later network-domain-design*
- [`2026-07-08-typed-commutativity-paths-plan.md`](history/2026-07-05-schema-graph-design-revision/2026-07-08-typed-commutativity-paths-plan.md): Typed Commutativity Paths — Implementation Plan. *done — PathBuilder/createPathBuilder landed in EventRegistry.ts*
