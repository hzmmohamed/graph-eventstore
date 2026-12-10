> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/architecture/roadmap.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Architecture Roadmap: Pure Code First, Effects as Layers

**Status:** living document. Started 2026-10-11. Update the decision log and workstream status as things land; write detailed plans just in time, when a workstream is next in line.

**Explainers:**
- [Walking the Graph Authz]((private link removed)): authorization as paths over the event graph.
- [Ports and Profiles]((private link removed)): queries, projections, replication and deployment as swappable layers.

---

## 1. Principles

1. **Everything is events.** Grants, memberships, auth state and domain facts are events in one DAG. Authorization in particular is expressed as events and read from the graph; there is no second source of truth to keep in sync.
2. **Definitions are pure code; effects are layers.** Events, commands, queries, policies and replication scopes are registries of plain data. Stores, transports, evaluators, caches and indexes are Effect services with more than one implementation. Today's Postgres stack is one set of layers, not the architecture.
3. **Scope is a project cone.** A project's cone (everything that traces to it) plus its ancestors is the unit that authorization checks, the sync gate replicates, read-your-writes waits on, caches invalidate by, and deployments shard by. Physical placement is a per-profile choice.
4. **Projections are caches.** A query's fold over its cone is the reference answer; a projection is a faster implementation of it, checked against the fold. Catch-up is per scope, not one global checkpoint: a young project never waits for a large project's backlog.
5. **Anything the DAG can't see, the architecture can't see.** Closure, `flat_ids`, shards, the sync gate and authorization paths all follow backlinks. References that matter for existence or replication must be backlinks (multi-valued ones included); structure inside one event stays in the payload.
6. **Consolidate by adding the missing capability.** Every bypass of a shared primitive marks something the primitive lacks. Add it to the primitive rather than policing call sites.
7. **Be honest about speed.** Postgres, pg_trickle and PostGraphile are very fast and stay the high-performance profile. The pure layer buys portability and correctness; it does not replace Postgres where Postgres wins.

## 2. Decision log

### Decided

| Date | Decision | Notes |
|---|---|---|
| 2026-10-10 | Authorization is checked by reachability over the event graph; no separate tuple store | OpenFGA's model, not its storage |
| 2026-10-10 | Policy language is a **path algebra** (↑/↓ hops, sequence, alternation, bounded repeat, named relations, `unless`, `where` over payloads), not Zanzibar rewrites | No OpenFGA DSL compatibility; policy authors are trusted (no cost lints up front) |
| 2026-10-10 | Read-side authorization via a TypeScript reconciler that compiles policies to Postgres RLS, adapting to registry and projection changes; unbound tables fail closed | |
| 2026-10-10 | **Project** is the shard and scope unit | A shard is the project cone plus its ancestors (org, users, devices); shared ancestors are copied safely because ids are content-addressed |
| 2026-10-10 | Abstract deployed services into ports with three profiles: **Postgres** (high performance, today), **Cloudflare** (cheap, one-step self-deploy via Alchemy; exploration), **local** (memory/SQLite) | Self-deploy matters for a possible open-source release |
| 2026-10-10 | **Effect 4 migration approved** | Gates effect-qb, yielded-auth, Alchemy v2 and the bye patterns |
| 2026-10-11 | One replication primitive: pinned (id-seeded) streams and multi-valued `many()` backlinks; traffic-count categories become backlinks | Plan: `2026-10-11-one-replication-api-implementation.md` |
| 2026-10-11 | Execution order: roadmap → Effect 4 plan → replication Phase A now → Phases B/C after Effect 4 lands in graph-eventstore | Avoids migrating the store internals twice |
| 2026-10-11 | Modelling rule: backlinks for existence and closure, payload for structure inside an event | Recorded in domain-modelling notes (rule 17) |
| 2026-10-11 | Presentation follows the same rule: renderer and navigation are layers; a screen consumes a query as a **`Versioned`** (current value + change stream + version = scope frontier); route scope owns data scope; optimistic local writes become canonical when the frontier includes their event ids | Ideas from TylorS/typed (cloned at `./typed`, Effect 4, beta). The framework itself is not adopted: no React Native renderer, no query cache, weaker reactive guarantees than effect-atom |
| 2026-10-11 | **Materialization is a per-query, per-scope policy.** Three classes: `ALWAYS_WARM` (read-your-writes screens of active scopes), `WARM_ON_ACTIVITY` (recompute on a debounce after writes, with a TTL), `LAZY` (fold on first read, cache the result). Each query declares a default; a shard may override by exception; later promotion/demotion can be adaptive from hit rate and fold cost | Precedents: Noria partial materialization, Adapton/Salsa demand-driven incremental computation, Zanzibar zookies. Required with it: single-flight per (query, scope), fold-state snapshots at the frontier, sampled shadow reads against the fold, per-(query, scope) metrics (hit rate, frontier lag, fold time, size). Defaults per read model: `2026-10-11-read-model-portability.md` |
| 2026-10-11 | **Location pings are sharded by user and time window, outside project shards.** Window size adapts to volume (split a user's window when it grows past a threshold); old windows archive to object storage (Parquet on R2/S3) | Pings have no project backlink, and at ~1.8M pings/month for 50 FRs they would fill a ~10 GB project shard in about two months (estimate). Project-scoped readers reach pings through survey intervals or the survey backlink (open question below) |
| 2026-10-11 | Managed Postgres (RDS, Aurora, Neon, PlanetScale) cannot run pg_trickle; all of them run PostGIS. Leaving CNPG means either self-managed PG18 or replacing pg_trickle projections with TypeScript folds; the portability audit found all 31 live read models fit TypeScript folds on plain Postgres | `2026-10-11-deploy-targets-cloudflare-aws-alchemy.md`, `2026-10-11-read-model-portability.md` |
| 2026-10-11 | **The dashboard leaves TanStack Start and becomes a static TanStack Router SPA** served from S3 + CloudFront | It already renders client-side only (`ssr: false`) and uses no server functions. typed's router is reconsidered after W0 via a one-section pilot; its React integration renders each route as a separate React root |

### Open

| Question | Options | Settled by |
|---|---|---|
| Optional sets vs splitting the scheme-revision event | `many.optional` (plan as written) or a separate `…SchemeSlotsRevised` act | Before replication Phase B |
| The dashboard and GraphQL | Move read-your-writes screens to Effect RPC progressively, keep PostGraphile for analytics; or plan a full exit | After the query-registry pilot |
| Unused `moduleMutation` remote strategies | Keep on the new API or delete | During replication Phase A |
| When yielded-auth replaces better-auth | After Effect 4; needs composable registries | After Effect 4 lands |
| Category validity on write (project membership, retirement, post ⊆ scheme) | Command preconditions; cheap once categories are backlinks | Follow-up after replication Phase C |
| Cloudflare as a real target | Stays exploration until a profile spike proves sync, commands and scoped queries on Durable Objects. Research says Cloudflare fits the edge only today: Hyperdrive has no LISTEN/NOTIFY or advisory locks, and Alchemy v2 requires Effect 4 | After the query registry and effect-qb tables |
| Shard unit: project cone or network-model cone | Projects backlink their network model, so a project's cone does not contain its network; 13 read models need the network-model cone, 11 only the project cone. Options: shard by network model; or shard by project with its network model copied in as an ancestor | Before the W7 spike |
| How project-scoped readers find pings | Add a survey backlink to pings captured during a survey (recommended by the audit), or join by time window over survey intervals | With the location-shard design (W8) |
| `pgt_refresh_history` retention | 837 MB / 1.03M rows in 12 days locally, no retention found; check production and set a retention job | Ops, now |
| typed's router for the dashboard | Keep TanStack Router; or pilot typed's router in island mode on one section | After W0 |

## 3. Workstreams

Status values: **next** (start now), **planned** (detailed plan exists), **queued** (waiting on a dependency), **design** (needs a design doc first).

| # | Workstream | Goal | Depends on | Exit criterion | Detailed plan | Status |
|---|---|---|---|---|---|---|
| W0 | Effect 4 migration | Every package on Effect 4 | none | All packages typecheck and test green on Effect 4 | `2026-10-11-effect-v4-migration.md` (reference kit in `.repos/effect-v4`, effect@4.0.3) | **planned**; Phase 0 next |
| W1 | One replication API | Every way events reach a device goes through `ReplicationStream` + `Replicator` | A: none. B/C: W0 in graph-eventstore | No hand-written replication left; `many()` in all four stores | `2026-10-11-one-replication-api-implementation.md` | Phase A **next**; B/C queued |
| W2 | Query registry + per-scope frontiers | Queries as pure definitions with a scope; projections as caches; push invalidation per scope. Design input: the consumption contract is a `Versioned` (typed's pattern), subscriptions live in the route scope; server-rendered snapshots carry `{ value, frontier }` and the client subscribes from that frontier (no refetch, no gap) | W1 Phase A | Network workspace terminals list served by a `Query` with `fromEvents` and `fromProjection`, refreshed by a per-scope push; `invalidation-map.ts` unused for it | To write after W1 Phase A | queued |
| W3 | Store conformance | One fixture suite across Memory, KV, SQLite, Postgres; fix the divergences found | none (feeds W1 B tests) | Missing-parent handling, commutes checks and error typing agree across stores | To write | queued |
| W4 | Scoped projections on effect-qb | Read-your-writes projections written once, run on Postgres and SQLite | W0, W2 | One imperative projector ported, running on both | To write | queued |
| W5 | Graph authorization | Path-algebra policies; Authorizer with interpreted/materialized/compiled strategies; command guard; RLS reconciler; sync gate on listObjects | W1 B (set hops), W2 (scope) | Commands and one read schema enforced by policy; RLS reconciled from TypeScript | Design doc first (from the authz explainer and memory) | design |
| W6 | Auth on the event store | yielded-auth with storage implemented as events; composable registries | W0 | Sign-in and sessions served from the event store; better-auth removed | To write | queued |
| W7 | Deployment profiles | Ports formalized; Cloudflare profile spike with Alchemy (project-shard Durable Objects) | W0, W2, W4 | One project's sync, commands and scoped queries running on Cloudflare | To write; inputs `2026-10-11-deploy-targets-cloudflare-aws-alchemy.md`, `2026-10-11-read-model-portability.md` | queued |
| W8 | Tiered event storage (was: location data store) | The event store API unchanged; heavy tags (pings) get a registry `storage` policy: hot window in the store, sealed windows as content-addressed segments in object storage behind one `SegmentArchive` port, read back transparently. Ladder: keep in Postgres → ping projection to Parquet (reads) → partition `events` by tag group → tiered segments. No location store | W1 (segments as a replication unit), W3 | Ideas only; revisit when ping volume makes restores, WAL peaks or the lineage index hurt | `2026-10-28-tiered-event-storage.md` | ideas |
| W9 | Dashboard as a static SPA | TanStack Start removed; TanStack Router SPA built to static files and served from S3 + CloudFront; the dashboard pod retired | none | Production dashboard served from CloudFront; no Start dependency left | `2026-10-11-dashboard-spa-migration.md` | **planned** |

### Sequence

```
now        W0 plan ──► W0 migration ──► W1 B/C ──► W5 (authz)
           W1 A ─────► W2 (query pilot) ─► W4 (effect-qb) ─► W7 (Cloudflare spike)
later      W3 conformance can start any time; W6 after W0
any time   W9 dashboard SPA (independent); W8 location store after W2
```

## 4. Existing design work to build on

- Identity, authorization and PII seams: `docs/plans/2026-08-06-identity-authz-pii-seams.md`
- Sync gate scope algebra (down-sets): `docs/plans/2026-08-07-syncgate-grammar.md`
- Replication streams: `docs/plans/2026-08-03-p2p-replication-streams-design.md`, `docs/plans/2026-09-14-replication-streams-over-rpc-design.md`
- Read fabric and sync engines: `docs/plans/2026-08-19-read-fabric-sync-engines.md`
- pg_trickle TypeScript API: `docs/plans/2026-08-20-pg-trickle-ts-api-design.md`
- Deployment targets (Cloudflare, AWS without Kubernetes, Alchemy, Alchemy × Effect): `docs/plans/2026-10-11-deploy-targets-cloudflare-aws-alchemy.md`
- Read-model portability (scope, incrementality, PostGIS, warm policy per read model): `docs/plans/2026-10-11-read-model-portability.md`
- Traffic-count models (categories as the first `many()` consumer): `docs/plans/2026-08-18-traffic-count-locations-and-schemes-design.md`, `docs/plans/2026-08-18-traffic-count-execution-layer-design.md`

Reference repositories under `.repos/`: `constructive` (Postgres AST, pgpm diff, safegres, in-process PostGraphile), `effect-qb` (portable SQL on Effect 4), `yielded-auth` (Effect 4 auth with pluggable storage), `bye` (Alchemy deploy, per-tenant Durable Objects), `code-mix-graph` (Cypher parser).

## 5. Guardrails

- Postgres, pg_trickle and PostGraphile stay; new layers are added beside them, not instead of them.
- No detailed plan is written more than one step ahead of its dependencies.
- Every new port ships with at least two implementations and a conformance test.
- Registry changes are checked against the TypeScript depth limit by typechecking the observer.
