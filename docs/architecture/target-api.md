# The target API, in one example

**Status:** a sketch of the shape we are aiming for (2026-12-11, revised after review round 1). Nothing here
compiles today. Names are illustrative; each section cites the decision or study it comes from and the todos that
build it (ids from `docs/plans/2026-12-11-rebuild-plan.md`). Where a study left a choice open, the sketch picks
one and says so. Words follow `docs/decisions/2026-12-domains-and-vocabulary.md`. Revised after review round 2
(R2A-07, R2A-08, R2A-19, R2A-20, R2A-21, R2B-01, R2B-10): the sketches below are written in the shapes that
type-check (folds take a kit, definitions hang off their registry, path expressions have their own type).

The example is a shipping company: HR hires couriers, asset management issues them phones, couriers scan
packages and their phones record where they are, and customer service opens cases about shipments. It is one
story told across four domains, which is the point of the library: you describe what happens, and the backlinks
carry the story.

What changes compared with today's API (`packages/graph-eventstore/examples/library-loans.ts`), in one list:

| Area | Today | Target | Source |
|---|---|---|---|
| Domains | one registry, `group` label | `domain` label (0.1); domain modules merged at build time if R06 lands | composable-registries, decision 2026-12-11; R01–R07 |
| Ids in inputs | `S.String` plus `as any` | `Id("Tag")`, typed end to end | evaluation finding 4; T33–T35 |
| Registry ↔ store | `registry.eventId()` reads the store | the registry is pure; existence is the store's job | analysis; T17 |
| Filters | a list with store-dependent meaning | explicit combinators, one reference matcher | contract rule 3; T22, T23 |
| Reads | five spellings, positions are numbers | **one `Query`: sources + fold**; opaque positions | `queries.md`; contract rule 2; Q01–Q05, T27 |
| Projectors | four builders | a query with a materialisation policy | roadmap 2026-10-11; T36–T40 |
| Command rules | "invariants" over raw streams | **requirements** over queries | decision 2026-12-11 |
| Command result | a sequence number | named ids plus a commit token | T32; `queries.md` §4 (P09 across replicas) |
| Actor | positional `userData` | an ambient `Actor` service; authorization a separate stage | T33, I02, A05 |
| `.emits` | not checked | the handler can only append what it declares | T32 |
| Storage | one events table for everything | per-tag storage classes (later, on evidence) | storage-classes; SC00–SC11 |
| Copies | full ancestry | closure horizons; contract rule 1′ allows stubs (decided) | dynamic-placement; P18, P20 |
| Placement | one Postgres | derived from command footprints and query heat | dynamic-placement; P01–P21 |
| Verification | contract tests per store | rules and laws over generated DAG histories | Alchemy comparison; V01–V10 |
| Surfaces | GraphQL in the app | generated RPC, HTTP/OpenAPI, MCP, CLI from one `Api` | Alchemy comparison; U01–U03 |
| Personal data | plain fields, never erasable | `Personal.field`: salted commitments in the id, a sidecar encrypted per subject | `personal-data.md`; `spec/event-id.md`; ID01–ID03, PD01–PD04 |
| Sync admission | the hub trusts the device | authoring classes per tag; the hub admits, never re-authorizes | identity-and-access item 5; SEC02 |
| Deployment | the app's own stack | profiles: a Cloudflare Worker over Neon Postgres (0.1), single-node SQLite, an object host via Alchemy (0.3), Postgres and a function on AWS (0.3) | alchemy-integration; L05a, DEP01, L05b–L10, P16 |
| Definitions | free functions over one implicit registry | `Model.kit(registry)` gives `Query`, `Command`, `Filter`, `Id` typed by that registry | finding R2B-10; MD01, T04 |

---

## 1. Domains as modules

In the first cut (0.1) a domain is a label on each tag (`domain: "HR"` on `.add`), drawn by the domain map and
checked by the domain lint (R01, R02). If domain modules land (R06), each domain is a module that owns its tags
and imports, by name, the tags of other domains it backlinks; modules then form an acyclic graph and hide nothing,
with a lint rule watching the surface instead (both decided). The module form is shown below. There is no domain at
run time: storage, sync, placement and authorisation never read it.

Every per-tag option lives in one documented slot on `.add`: `domain`, `horizon`, `exclusive`, `authoring`,
`identity`, `timeless`, `storage`, actor backlinks (`actor("Tag")`), and `agree` (path agreements). Nothing else is
declared per tag; terminal tags and free tags are derived. Two slots have one syntax everywhere:

- `identity: "content" | "content-per-run" | "occurrence" | { key: [...] }` (`spec/event-id.md` §5, DR-05). In
  `Registry.define` (0.1) the slot is named `oneFactPer` and is required on every tag: `oneFactPer: ["ref"]` for a
  key, the other modes by their names (DR-66); "identity mode" stays the term for what it declares.
- `authoring: "hub"` (the default) or `{ device: { relation, at } }` for an act or request a device may author:
  the one relation admission looks up at the named backlink, as of the device's last acknowledged sync; or
  `{ device: { episode: "<backlink>" } }` for an observation, whose anchor must trace to an episode the same
  device started (`decisions/2026-12-identity-and-access.md` item 11). Until relations exist (0.4), `relation`
  names an application function given to the hub (SEC04).

```ts
// hr.ts
import { Schema as S } from "effect"
import { Domain } from "graph-eventstore"

export const hr = Domain.make("HR", { description: "People and their employment" }, use(identity, ["AccountOpened"]))
  .add("PersonHired", {
    // A personal field: the id holds a salted commitment; the name lives in a sidecar encrypted for this person,
    // and erasing the person destroys the key without changing any id (personal-data.md).
    payload: S.Struct({ name: Personal.field(S.NonEmptyTrimmedString, { subject: "self" }) }),
    backlinks: { hiredBy: actor("AccountOpened") },   // an act: its actor is a declared, role-named backlink
    horizon: true,                 // a copy's ancestry stops here (dynamic-placement §6); a stub holds only the
                                   // commitment, never the name, so a personal field is safe on a horizon
    identity: "content-per-run",   // personal field, no natural key: two hiring commands are two events
  })
  .add("CourierOnboarded", {
    payload: S.Struct({ region: S.String }),
    backlinks: { person: "PersonHired", onboardedBy: actor("AccountOpened") },
  })
```

```ts
// assets.ts
import { Domain, use } from "graph-eventstore"
import { hr } from "./hr.js"

export const assets = Domain.make("Assets", { description: "Devices and who holds them" }, use(hr, ["PersonHired"]))
  .add("DeviceRegistered", { payload: S.Struct({ serial: S.String }), backlinks: {}, horizon: true })
  .add("DeviceIssued", {
    payload: S.Struct({}),
    backlinks: { device: "DeviceRegistered", holder: "PersonHired" },
  })
  .add("DeviceReturned", { payload: S.Struct({}), backlinks: { issue: "DeviceIssued" } })
```

```ts
// shipping.ts
import { Domain, use, StorageClass, Index, Wire } from "graph-eventstore"
import { hr } from "./hr.js"
import { assets } from "./assets.js"

export const shipping = Domain.make(
  "Shipping",
  { description: "Packages on their way, and where couriers are" },
  use(hr, ["CourierOnboarded"]),
  use(assets, ["DeviceIssued", "DeviceReturned"]),
)
  .add("PackageRegistered", { payload: S.Struct({ code: S.String }), backlinks: {}, horizon: true })
  .add("PackageAssigned", {
    payload: S.Struct({}),
    backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
  })
  .add("ShiftStarted", {
    // An episode: it authorises location capture and records the sampling settings.
    payload: S.Struct({ intervalMs: S.Int, accuracyM: S.Number }),
    backlinks: { courier: "CourierOnboarded", deviceIssue: "DeviceIssued", startedBy: actor("AccountOpened") },
    authoring: { device: { relation: isTheCourier, at: (b) => b.courier } },
  })
  .add("PackageScanned", {
    payload: S.Struct({ at: Geo.Point }),
    backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted", scannedBy: actor("AccountOpened") },
    // A courier's phone may author it offline. Admission looks up this one relation at the assignment, as of
    // the phone's last acknowledged sync; read access to the package is not enough (finding R2B-01).
    authoring: { device: { relation: assignedCourier, at: (b) => b.assignment } },
    // A path agreement, checked from the backlink paths alone, on append and at admission:
    // the scan's shift belongs to the courier the package is assigned to.
    agree: (path, same) => [same(path.assignment.courier, path.shift.courier)],
  })
  .add("CourierLocationCaptured", {
    // "This courier is here at this time." The highest-volume tag by far, and still an ordinary event:
    // same recording, same pipe, same ids. Only its storage and wire format differ.
    payload: S.Struct({ gps: Geo.Reading.pipe(Geo.quantize({ lonLat: 6, accuracy: 0 })) }),
    backlinks: { shift: "ShiftStarted" },   // an observation: no actor backlink; its actor is reachable by path
    authoring: { device: { episode: "shift" } },   // only the phone that started the shift may add readings to it
    identity: "occurrence",        // a stationary phone reports equal readings; each is its own event (spec §5)
    // Terminal (nothing backlinks it) and free (no command pins it) are derived, not declared; the class
    // below requires both and `seal()` refuses it otherwise. Storage classes are later, on evidence.
    storage: StorageClass.series({
      clusterBy: "shift",
      time: "occurredAt",
      window: "month",
      payload: "columns",
      indexes: [Index.anchorTime(), Index.time(), Index.point("gps.coordinates")],
      retain: { hot: "90 days", then: "archive" },
      device: { retain: "14 days" },
      wire: Wire.columnar({ maxBatch: 500 }),
    }),
  })
```

```ts
// cases.ts
export const cases = Domain.make("Cases", { description: "Customer service and compliance" },
    use(identity, ["AccountOpened"]), use(shipping, ["PackageRegistered", "PackageScanned"]))
  .add("CaseOpened", {
    payload: S.Struct({ reason: S.Literal("DAMAGED", "LATE", "LOST") }),
    backlinks: {
      about: ["PackageRegistered", "PackageScanned"],   // a union backlink
      openedBy: actor("AccountOpened"),                 // filled by the command pipeline from the Actor
    },
  })
  .add("CaseResolved", {
    payload: S.Struct({ outcome: S.String }),
    backlinks: { case: "CaseOpened", resolvedBy: actor("AccountOpened") },
  })
```

```ts
// company.ts — the one registry the stores, sync and placement see
import { Registry } from "graph-eventstore"
import { identity } from "graph-eventstore-identity"     // owns AccountOpened (authentication.md §3.1)
export const registry = Registry.merge(identity, hr, assets, shipping, cases)
// registry.domains is derived; `DomainMap.render(registry, "mermaid")` draws it,
// and `DomainLint.check(registry, baseline)` fails on a new cross-domain link or a cycle.
```

Type cost: commands typed by `shipping.registry` see its own and imported tags, not the company's. That is where
the measured 2–3× faster checks come from (composable-registries §5).

## 2. Filters: explicit combinators

A filter is an expression, never an implicit list. Each leaf is evaluated on its own; reads, counts,
subscriptions and conflict checks all evaluate the same expression (contract rule 3). Several tags passed to one
`Filter.tag(...)` mean any of them (owner, 2026-12-11), so the common case needs no `Filter.or`; the narrowing
methods (`tracesTo`, `window`, `where`) then apply to every listed tag.

Definitions come from a kit typed by the registry they belong to (finding R2B-10): free `Filter.tag(…)`,
`Query.make(…)` or `Command.make(…)` would need one global registry, which contradicts the per-domain type cost
above. A domain's kit sees its own and imported tags.

```ts
import { Model } from "graph-eventstore"
const assetsFilter = Model.kit(assets).Filter
const { Filter } = Model.kit(cases)            // cases imports PackageRegistered and PackageScanned

// A lineage leaf names the backlink path it follows (`via`), so an account that appears in an event as its
// actor does not match a leaf about the courier (queries.md §1, decision register DR-06).
const returnsOf = (issue: Id<"DeviceIssued">) =>
  assetsFilter.tag("DeviceReturned").tracesTo(issue, { via: "issue" })

// Several tags in one leaf: any of them, all narrowed the same way.
const activityOnPackage = (pkg: Id<"PackageRegistered">) =>
  Filter.tag("PackageScanned", "CaseOpened", "CaseResolved").tracesTo(pkg, { anyRole: true })

// Filter.or is for leaves that differ in more than their tag.
const activityWorthReviewing = (pkg: Id<"PackageRegistered">) =>
  Filter.or(
    Filter.tag("PackageScanned", "CaseOpened").tracesTo(pkg, { anyRole: true }),
    Filter.tag("CaseResolved").tracesTo(pkg, { anyRole: true }).where((p) => p.outcome !== "DUPLICATE"),
  )
```

## 3. Queries: sources and a fold

The query is the one read concept (design: [`queries.md`](queries.md)). It declares its sources (filters
computed from its parameters) and a fold. From that one definition come the one-shot answer, the live answer, the
consistency token, the footprint a requirement pins, the replication set a device or unit needs, and, as a policy
(milestone 0.3), a materialised projection.

```ts
import { Model, Materialize } from "graph-eventstore"
const assetsKit = Model.kit(assets)
const casesKit = Model.kit(cases)
const shippingKit = Model.kit(shipping)

// The fold receives a kit typed by the sources' events, so `e` below is the union of the three tags, not
// `unknown`: a fold written as `Fold.reduce(init, (s, e) => …)` loses the event type (checked with tsgo and
// tsc 5.9). T04 measures this form against the curried `Query.make(name, { params, sources }).fold(…)`.
export const DeviceHolder = assetsKit.Query.make("DeviceHolder", {
  params: S.Struct({ issue: assetsKit.Id("DeviceIssued") }),
  sources: ({ issue }) => returnsOf(issue),
  fold: (f) => f.exists(),                      // true once any source event exists
})

export const PackageTimeline = casesKit.Query.make("PackageTimeline", {
  params: S.Struct({ pkg: casesKit.Id("PackageRegistered") }),
  sources: ({ pkg }) => activityOnPackage(pkg),
  fold: (f) => f.reduce(Timeline.empty, (timeline, event) =>
    Match.value(event).pipe(
      Match.tag("PackageScanned", (e) => Timeline.scanned(timeline, e)),
      Match.tag("CaseOpened", (e) => Timeline.opened(timeline, e)),
      Match.tag("CaseResolved", (e) => Timeline.resolved(timeline, e)),
      Match.exhaustive,
    )),
  materialize: Materialize.warmOnActivity({ debounce: "2 seconds", ttl: "1 hour" }),   // 0.3
})

export const CourierTrack = shippingKit.Query.make("CourierTrack", {
  params: S.Struct({ shift: shippingKit.Id("ShiftStarted"), from: S.DateTimeUtc, to: S.DateTimeUtc }),
  sources: ({ shift, from, to }) =>
    shippingKit.Filter.tag("CourierLocationCaptured").tracesTo(shift, { via: "shift" }).window({ from, to }),
  fold: (f) => f.list((e) => e.payload.gps),
  // No materialisation: the storage class's anchor+time index answers it directly (storage-classes §6).
  materialize: Materialize.lazy(),
})

// A projector is a query kept warm (0.3); a SQL table is an accelerator, conformance-tested against the fold.
export const OpenCasesByRegion = casesKit.Query.make("OpenCasesByRegion", {
  params: S.Struct({ region: S.String }),
  sources: () => casesKit.Filter.tag("CaseOpened", "CaseResolved"),
  fold: (f) => OpenCases.fold(f),
  materialize: Materialize.alwaysWarm(),
}).pipe(Query.accelerate(Postgres.table("open_cases_by_region", OpenCases.intents)))
```

## 4. Requirements and commands

A requirement is a predicate over a query, so its footprint is the query's sources: exactly the events the
command must be consistent with. Commands take typed ids, return named ids and a commit token, and can only append
the tags they declare. Three stages stay apart (identity-and-access item 7): authentication builds the `Actor`;
authorization checks it against `Access.policy` before requirements run; requirements never see it (they run in
a context without the `Actor` service). Actor backlinks are filled by the pipeline from the `Actor`, so handlers do
not mention it.

```ts
import { Access } from "graph-eventstore"          // the core exports Access (0.4) and Actor (0.1); release.md §1

export const policy = Access.policy(registry)
  .commands({ ScanPackage: Permission.of(assignedCourier), OpenCase: Permission.of(supportAgent) })
  // … relations and permissions as in authorization.md §5.2
```

```ts
const { Command, Requirement, Id } = Model.kit(shipping)

class DeviceWasReturned extends S.TaggedError<DeviceWasReturned>()("DeviceWasReturned", {
  issue: Id("DeviceIssued"),
}) {}

export const DeviceStillHeld = Requirement.make("DeviceStillHeld", {
  over: DeviceHolder,
  holds: (returned) => !returned,
  fails: ({ issue }) => new DeviceWasReturned({ issue }),
})

export const ScanPackage = Command.make("ScanPackage", {
  input: S.Struct({ assignment: Id("PackageAssigned"), shift: Id("ShiftStarted"), at: Geo.Point }),
  requires: {
    // `path(shift).deviceIssue` is a `PathRef<"DeviceIssued">`, not an `Id`: a lazy walk the pipeline resolves
    // from getById and backlink walks before the requirement runs. Only a requirement's params accept a PathRef,
    // so `"" + ref` or `ref === other` do not type-check.
    held: DeviceStillHeld.with(({ shift }, path) => ({ issue: path(shift).deviceIssue })),
  },
  emits: ["PackageScanned"],
  handle: ({ assignment, shift, at }, chain) =>
    chain.add("scan", { tag: "PackageScanned", payload: { at }, backlinks: { assignment, shift } }),
})

export const OpenCase = Model.kit(cases).Command.make("OpenCase", {
  input: S.Struct({ about: Model.kit(cases).Id("PackageRegistered", "PackageScanned"), reason: CaseReason }),
  requires: {},
  emits: ["CaseOpened"],
  // `openedBy` is an actor backlink: the pipeline fills it from the Actor; the handler cannot set it.
  handle: ({ about, reason }, chain) =>
    chain.add("case", { tag: "CaseOpened", payload: { reason }, backlinks: { about } }),
})

export const commands = Commands.merge(
  Commands.of(shipping.registry, [ScanPackage]),
  Commands.of(cases.registry, [OpenCase]),
)
```

Running one, and reading your own write:

```ts
const program = Effect.gen(function* () {
  const result = yield* Commands.run(ScanPackage, { assignment, shift, at })
  // result: { ids: { scan: Id<"PackageScanned"> }, token: CommitToken }
  const timeline = yield* Queries.run(PackageTimeline, { pkg }, { after: result.token })
  //                       read-your-writes by position (queries.md §4): survives any placement move
  const live = Queries.watch(PackageTimeline, { pkg })   // Stream<Timeline>
})
```

Failures are typed: `ScanPackage` fails with `Forbidden | DeviceWasReturned | ConflictRetryExhausted |
MissingCausalParent`, and the generated surfaces map each to a status code and an MCP error from the error
catalogue (`operations.md` §3). `ConflictRetryExhausted` is the one public name for a conflict that outlived the
retries; it wraps the last `OptimisticLockError`, which stays internal. A retry, by the library or by a client
resending the same idempotency key, derives the same salts and nonces (`spec/event-id.md` §4.1), so it never
appends a second event.

## 5. Stores: one contract, capabilities, storage-class drivers

Every store honours the same core contract (append, read by filter, subscribe, capture a context, opaque
positions). Extra abilities are capabilities a store may provide: `Sequenced` (numeric positions and `head`, the
safe head) and `Prunable`; the sync ports are `SyncQueue`, `SyncInbox` and `SyncStatus` (T28). Storage classes
(later) are data; each store package ships drivers, and a store without a driver uses the default layout.

```ts
import * as Memory from "graph-eventstore/memory"
import * as Postgres from "graph-eventstore-postgres"
import * as Sqlite from "graph-eventstore-sqlite"
import * as Kv from "graph-eventstore-kv"

const local    = Memory.layer({ registry })                                  // the reference store
const server   = Postgres.layer({ registry, url: Config.redacted("DATABASE_URL"), drivers: [Postgres.series] })
const singleNode = Sqlite.layer({ registry, file: "./events.db", drivers: [Sqlite.series] })
const phone    = Kv.layer({ registry, storage: MmkvStorage, drivers: [Kv.series] })
```

Contract rule 1′ (decided 2026-12-11; built by P18): rule 1 holds for authoring stores; in a copy a direct parent
is present or a known stub, any other ancestor is a known id, and reading a body past the horizon fails with
`BeyondHorizon`.

## 6. Sync: one protocol, wire formats from the storage classes

Devices and the hub speak one versioned protocol (`evolution.md` §3; the feed protocol of placement is its later
form). A device subscribes to the cones it needs; a storage class may carry its own wire format (columnar batches
for location, later). Event ids are recomputed by the receiver; ancestor closures and stubs are accepted only from
an authenticated server source, never from a device. The hub **admits** a device's events one by one, by authoring class, author, the tag's declared write relation
and standing on every backlink, as of the device's last acknowledged sync (`threat-model.md` §3). It never
re-authorizes the events as commands; what fails the relation or standing check is quarantined, never dropped,
until a hub command accepts or rejects it. It decides what the device may **receive** separately.

```ts
const device = Sync.device({
  hub: Sync.http("https://events.example.com/rpc"),
  select: ({ courier }) => Selection.cone(courier).upTo(Horizons.of(registry)),
})

// 0.2: write relations, standing and the receive gate are functions the application supplies (SEC04).
const hub = Sync.hub({
  authenticate: Authentication.bearer({ jwks }),                    // I06; a device key from I12
  admit: Admission.make(registry, {
    relations: { assignedCourier: (actor, assignment, asOf) => …, isTheCourier: (actor, courier, asOf) => … },
    standing: (actor, asOf) => …,                                   // what the actor could read at `asOf`
  }),                                                               // class, author, agreements, budgets built in
  receive: (actor, selection) => …,
})

// 0.4: the same three derived from the policy (A06).
const hubWithPolicy = Sync.hub({
  authenticate: DeviceKey.challenge(),
  admit: Admission.fromPolicy(registry, policy),
  receive: Access.receiveGate(policy),
})                                                 // admitted events of a chain commit in one transaction (SC01)
```

## 7. Rules and verification over the DAG

Rules state what must stay true; `Verify` generates legal histories from the registry and the commands (orders
of the backlink DAG, stale snapshots, replicas that merge), checks small sizes exhaustively and samples beyond,
and reports per rule whether it holds under merge or needs coordination.

```ts
import { Rule, Model } from "graph-eventstore"

export const ScansUseTheCouriersDevice = Rule.always("ScansUseTheCouriersDevice", {
  over: PackageTimeline, forEach: "PackageRegistered",
  holds: (timeline) => Timeline.everyScanByAssignedCourier(timeline),
  merge: "required",                 // must survive offline scans
})

export const AResolvedCaseStaysResolved = Rule.stable("AResolvedCaseStaysResolved", {
  over: OpenCasesByRegion, forEach: "CaseOpened",
  holds: ({ before, after }) => !before.resolved || after.resolved,
  merge: "required",
})

export const Company = Model.make("Company", {
  registry, commands,
  queries: [DeviceHolder, PackageTimeline, CourierTrack, OpenCasesByRegion],
  rules: [ScansUseTheCouriersDevice, AResolvedCaseStaysResolved],
})
```

```ts
// Company.verify.test.ts
import * as Verify from "graph-eventstore-testing/Verify"

it.effect("the company keeps its rules", () =>
  Verify.model(Company, {
    commands: { depth: 3, roots: 2, staleness: 1 },
    replicas: { count: 2 },
    orders: { exhaustiveUpTo: 8, sample: 200 },
    walks: { count: 200, length: 12, seed: 1 },
    stores: [Memory.layerTest, Sqlite.layerTest, Kv.layerTest],   // store conformance in the same run
    lock: "./Company.lock.json",
  }))

// Laws that need no user rules, and ship first:
it.effect("folds are order-independent", () => Verify.orderIndependent(PackageTimeline, { registry }))
it.effect("replicas converge",           () => Verify.converges({ registry, stores: [Memory.layerTest, Kv.layerTest] }))
it.effect("every store keeps the contract", () => Verify.contract(Postgres.layerTest, { registry }))
it.effect("registry v2 reads v1 history", () => Verify.evolves({ from: registryV1, to: registry }))
```

A static check runs before any of this: a command that can break a rule but pins no requirement over the rule's
sources is reported at `Model.make` (MD01 builds `Model.make` and `Model.kit` in 0.1; V06 adds the rules check).

## 8. Generated surfaces

One `Api` names what is exposed; everything else is generated from the definitions above.

```ts
import { Api } from "graph-eventstore"

export const CompanyApi = Api.make(Company, {
  expose: {
    commands: [ScanPackage, OpenCase],
    queries: [PackageTimeline, OpenCasesByRegion],     // CourierTrack stays internal
  },
  access: policy,                                       // authorization, checked at command time
})

Api.http(CompanyApi)     // HttpApi with OpenAPI
Api.mcp(CompanyApi)      // MCP tools: one per exposed command and query, typed inputs and errors
Api.client(CompanyApi)   // typed client over HTTP, WebSocket or in-process
Api.cli(CompanyApi)      // `company scan-package --assignment … --shift …`
```

## 9. Placement and deployment

Nothing about placement is declared in the domain beyond horizon tags. The library derives conflict keys from
the commands' footprints, starts with one unit holding everything, and moves authority and replicas when the
signals say so (dynamic-placement §3–5). A profile picks the substrate.

```ts
// The footprint report: which events each command can reach, from declared paths plus recorded runs.
// $ graph-eventstore footprints --model ./company.ts
//   ScanPackage   keys: (DeviceReturned, DeviceIssued)  reach: shift.deviceIssue  horizon: DeviceRegistered
//   OpenCase      keys: none (no requirement)           free append

const placement = Placement.auto({
  start: "one-unit",
  placer: { signals: ["rate", "conflicts", "co-access", "heat"], dryRun: true },
})

// Profile 0 (0.1): one Cloudflare Worker serving CompanyApi over Neon Postgres, through Alchemy
// (`alchemy-integration.md` §3.4; deployed once, smoke-tested and destroyed by DEP01).

// Profile 1: one Postgres behind a long-running server or a function.
const onPostgres = Deploy.postgres({ model: Company, store: server, placement })

// Profile 2: one SQLite file, for self-hosting on a single machine.
const onOneNode = Deploy.singleNode({ model: Company, store: singleNode })

// Profile 3: an actor host through Alchemy (Cloudflare Durable Objects, Rivet or Effect Cluster).
// alchemy.run.ts
export default Alchemy.app("company", function* () {
  const events = yield* GraphEventStore("company", {
    model: Company,
    host: ObjectHost.cloudflare(),        // or ObjectHost.rivet(), ObjectHost.cluster()
    placement,
    api: CompanyApi,                      // routes HTTP, MCP and device sync to the right unit
  })
  return { url: events.url }
})
// $ alchemy deploy
```

---

## What this sketch does not settle

- **Placement's first cut.** `Placement.auto` assumes the derived model of `dynamic-placement.md`. The
  design-space study recommended starting from logical, declared units; the owner rejected fixed scopes, so that
  recommendation is superseded and this sketch shows the derived path. Spike-1 (command footprints on RouteLab),
  now P19, tests whether it holds. Placement is later, on evidence; until then a deployment is one unit.
- **Cross-unit commands.** Not visible in the API on purpose: the first cut moves keys into one unit before
  committing; a pin protocol is the fallback (dynamic-placement §4).
- **Names.** `Domain`, `Query`, `Requirement`, `Rule`, `Model`, `Api` are placeholders. The vocabulary decided so
  far: `domain` (not `group`), requirements (not invariants), rules (only for verified statements).
- **Packaging.** The imports assume the layout of `release.md` §1 (core with the memory store, postgres, sqlite,
  kv, sync, api, testing, an Alchemy package; `Actor` and `Access` in the core; identity facts and sign-in in
  `-identity`, 0.4); the split is T43–T47.
