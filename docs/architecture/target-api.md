# The target API, in one example

**Status:** a sketch of the shape we are aiming for (2026-12-11). Nothing here compiles today. Names are
illustrative; each section cites the decision or study it comes from and the todos that build it. Where a study
left a choice open, the sketch picks one and says so.

The example is a shipping company: HR hires couriers, asset management issues them phones, couriers scan
packages and their phones record where they are, and customer service opens cases about shipments. It is one
story told across four domains, which is the point of the library: you describe what happens, and the backlinks
carry the story.

What changes compared with today's API (`packages/graph-eventstore/examples/library-loans.ts`), in one list:

| Area | Today | Target | Source |
|---|---|---|---|
| Domains | one registry, `group` label | domain modules merged at build time; `group` → `domain` | composable-registries, decision 2026-12-11; R01–R07 |
| Ids in inputs | `S.String` plus `as any` | `Id("Tag")`, typed end to end | evaluation finding 4; T33–T35 |
| Registry ↔ store | `registry.eventId()` reads the store | the registry is pure; existence is the store's job | analysis; T17 |
| Filters | a list with store-dependent meaning | explicit combinators, one reference matcher | contract rule 3; T22, T23 |
| Reads | five spellings, positions are numbers | **one `Query`: sources + fold**; opaque positions | evaluation stage 2; contract rule 2; T26, T27 |
| Projectors | four builders | a query with a materialisation policy | roadmap 2026-10-11; T36–T40 |
| Command rules | "invariants" over raw streams | **requirements** over queries | decision 2026-12-11 |
| Command result | a sequence number | named ids plus a commit token | T35 |
| Actor | positional `userData` | an ambient `Actor` service | T34 |
| `.emits` | not checked | the handler can only append what it declares | T32 |
| Storage | one events table for everything | per-tag storage classes and traits | storage-classes; S00–S11 |
| Copies | full ancestry | closure horizons; rule 1 allows stubs | dynamic-placement; P18, P20 |
| Placement | one Postgres | derived from command footprints and query heat | dynamic-placement; P01–P21 |
| Verification | contract tests per store | rules and laws over generated DAG histories | Alchemy comparison; V01–V10 |
| Surfaces | GraphQL in the app | generated RPC, HTTP/OpenAPI, MCP, CLI from one `Api` | Alchemy comparison; S01–S03 (surfaces) |
| Deployment | the app's own stack | profiles: Postgres, single-node SQLite, an actor host via Alchemy | design space; C17–C19, P16 |

---

## 1. Domains as modules

Each domain is a module that owns its tags and imports, by name, the tags of other domains it backlinks.
Modules form an acyclic graph (decided). They hide nothing; a lint rule watches the surface instead (decided).
There is no domain at run time: storage, sync, placement and authorisation never read it.

```ts
// hr.ts
import { Schema as S } from "effect"
import { Domain } from "graph-eventstore"

export const hr = Domain.make("HR", { description: "People and their employment" })
  .add("PersonHired", {
    payload: S.Struct({ name: S.NonEmptyTrimmedString }),
    backlinks: {},
    horizon: true,                 // a copy's ancestry stops here (dynamic-placement §7)
  })
  .add("CourierOnboarded", {
    payload: S.Struct({ region: S.String }),
    backlinks: { person: "PersonHired" },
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
    backlinks: { courier: "CourierOnboarded", deviceIssue: "DeviceIssued" },
  })
  .add("PackageScanned", {
    payload: S.Struct({ at: Geo.Point }),
    backlinks: { assignment: "PackageAssigned", shift: "ShiftStarted" },
    // A cross-domain rule, checked on append from the backlink paths alone:
    // the phone that scanned was issued to the courier the package is assigned to.
    commutes: (path, rule) => [rule(path.assignment.courier, path.shift.courier)],
  })
  .add("CourierLocationCaptured", {
    // "This courier is here at this time." The highest-volume tag by far, and still an ordinary event:
    // same recording, same pipe, same ids. Only its storage and wire format differ.
    payload: S.Struct({ gps: Geo.Reading.pipe(Geo.quantize({ lonLat: 6, accuracy: 0 })) }),
    backlinks: { shift: "ShiftStarted" },
    traits: { leaf: true, contexts: "never" },   // nothing backlinks it; no command reads it
    storage: StorageClass.series({
      anchor: "shift",
      time: "occurredAt",
      window: "month",
      payload: "columns",
      indexes: [Index.anchorTime(), Index.time(), Index.point("gps.coordinates")],
      retain: { hot: "90 days", then: "archive" },
      device: { keepSynced: "14 days" },
      wire: Wire.columnar({ maxBatch: 500 }),
    }),
  })
```

```ts
// cases.ts
export const cases = Domain.make("Cases", { description: "Customer service and compliance" },
    use(shipping, ["PackageRegistered", "PackageScanned"]))
  .add("CaseOpened", {
    payload: S.Struct({ reason: S.Literal("DAMAGED", "LATE", "LOST") }),
    backlinks: { about: ["PackageRegistered", "PackageScanned"] },   // a union backlink
  })
  .add("CaseResolved", { payload: S.Struct({ outcome: S.String }), backlinks: { case: "CaseOpened" } })
```

```ts
// company.ts — the one registry the stores, sync and placement see
import { Registry } from "graph-eventstore"
export const registry = Registry.merge(hr, assets, shipping, cases)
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

```ts
import { Filter } from "graph-eventstore"

const returnsOf = (issue: Id<"DeviceIssued">) =>
  Filter.tag("DeviceReturned").tracesTo(issue)

// Several tags in one leaf: any of them, all narrowed the same way.
const activityOnPackage = (pkg: Id<"PackageRegistered">) =>
  Filter.tag("PackageScanned", "CaseOpened", "CaseResolved").tracesTo(pkg)

// Filter.or is for leaves that differ in more than their tag.
const activityWorthReviewing = (pkg: Id<"PackageRegistered">) =>
  Filter.or(
    Filter.tag("PackageScanned", "CaseOpened").tracesTo(pkg),
    Filter.tag("CaseResolved").tracesTo(pkg).where((p) => p.outcome !== "DUPLICATE"),
  )
```

## 3. Queries: sources and a fold

The query is the one read concept. It declares its sources (filters computed from its parameters) and a fold.
From that one definition come the one-shot answer, the live answer, the consistency token, the footprint a
requirement pins, the replication set a device or unit needs, and, as a policy, a materialised projection.

```ts
import { Query, Fold, Materialize } from "graph-eventstore"

export const DeviceHolder = Query.make("DeviceHolder", {
  params: S.Struct({ issue: Id("DeviceIssued") }),
  sources: ({ issue }) => returnsOf(issue),
  fold: Fold.exists(),                          // true once any source event exists
})

export const PackageTimeline = Query.make("PackageTimeline", {
  params: S.Struct({ pkg: Id("PackageRegistered") }),
  sources: ({ pkg }) => activityOnPackage(pkg),
  fold: Fold.reduce(Timeline.empty, (timeline, event) =>
    Match.value(event).pipe(
      Match.tag("PackageScanned", (e) => Timeline.scanned(timeline, e)),
      Match.tag("CaseOpened", (e) => Timeline.opened(timeline, e)),
      Match.tag("CaseResolved", (e) => Timeline.resolved(timeline, e)),
      Match.exhaustive,
    )),
  materialize: Materialize.warmOnActivity({ debounce: "2 seconds", ttl: "1 hour" }),
})

export const CourierTrack = Query.make("CourierTrack", {
  params: S.Struct({ shift: Id("ShiftStarted"), from: S.DateTimeUtc, to: S.DateTimeUtc }),
  sources: ({ shift, from, to }) =>
    Filter.tag("CourierLocationCaptured").tracesTo(shift).window({ from, to }),
  fold: Fold.list((e) => e.payload.gps),
  // No materialisation: the storage class's anchor+time index answers it directly (storage-classes §6).
  materialize: Materialize.lazy(),
})

// A projector is a query kept warm; a SQL table is an accelerator, conformance-tested against the fold.
export const OpenCasesByRegion = Query.make("OpenCasesByRegion", {
  params: S.Struct({ region: S.String }),
  sources: () => Filter.tag("CaseOpened", "CaseResolved"),
  fold: OpenCases.fold,
  materialize: Materialize.alwaysWarm(),
}).pipe(Query.accelerate(Postgres.table("open_cases_by_region", OpenCases.intents)))
```

## 4. Requirements and commands

A requirement is a predicate over a query, so its footprint is the query's sources: exactly the events the
command must be consistent with. Commands take typed ids, return named ids and a commit token, read the actor
from the environment, and can only append the tags they declare.

```ts
import { Requirement, Command, Actor } from "graph-eventstore"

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
    held: DeviceStillHeld.with(({ shift }, path) => ({ issue: path(shift).deviceIssue })),
  },
  emits: ["PackageScanned"],
  handle: ({ assignment, shift, at }, chain) =>
    chain.addWithRef("scan", { tag: "PackageScanned", payload: { at }, backlinks: { assignment, shift } }),
})

export const OpenCase = Command.make("OpenCase", {
  input: S.Struct({ about: Id("PackageRegistered", "PackageScanned"), reason: CaseReason }),
  requires: {},
  emits: ["CaseOpened"],
  handle: ({ about, reason }, chain) =>
    Effect.gen(function* () {
      const actor = yield* Actor                 // who is acting, from the environment
      return chain.addWithRef("case", {
        tag: "CaseOpened", payload: { reason }, backlinks: { about, openedBy: actor.account },
      })
    }),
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
  //                       read-your-writes by event id: survives any placement move (dynamic-placement §5)
  const live = Queries.watch(PackageTimeline, { pkg })   // Stream<Timeline>
})
```

Failures are typed: `ScanPackage` fails with `DeviceWasReturned | ConflictRetryExhausted | MissingCausalParent`,
and the generated surfaces map each to a status code and an MCP error.

## 5. Stores: one contract, capabilities, storage-class drivers

Every store honours the same core contract (append, read by filter, subscribe, head, opaque positions). Extra
abilities are capabilities a store may provide (`Sequenced`, `Prunable`, `SyncDevice`). Storage classes are
data; each store package ships drivers, and a store without a driver uses the default layout.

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

Contract rule 1, restated for copies (P18): a direct parent is present or a known stub; any other ancestor is a
known id; reading a body past the horizon fails with `BeyondHorizon`.

## 6. Sync: one protocol, wire formats from the storage classes

Devices and server units use the same feed protocol. A device subscribes to the cones it needs; a storage class
carries its own wire format (columnar frames for location), and ids are recomputed by the receiver, never sent.

```ts
const device = Sync.device({
  hub: Sync.http("https://events.example.com/rpc"),
  select: ({ courier }) => Selection.cone(courier).upTo(Horizons.of(registry)),
})

const hub = Sync.hub({ authorize: Authz.byCone(registry) })   // persists each chain in one transaction (S01)
```

## 7. Rules and verification over the DAG

Rules state what must stay true; `Verify` generates legal histories from the registry and the commands (orders
of the backlink DAG, stale snapshots, replicas that merge), checks small sizes exhaustively and samples beyond,
and reports per rule whether it holds under merge or needs coordination.

```ts
import { Rule, Model } from "graph-eventstore"

export const ScansUseTheCouriersDevice = Rule.invariant("ScansUseTheCouriersDevice", {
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
sources is reported at `Model.make`.

## 8. Generated surfaces

One `Api` names what is exposed; everything else is generated from the definitions above.

```ts
import { Api } from "graph-eventstore"

export const CompanyApi = Api.make(Company, {
  expose: {
    commands: [ScanPackage, OpenCase],
    queries: [PackageTimeline, OpenCasesByRegion],     // CourierTrack stays internal
  },
  authorize: Authz.byCone(registry),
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

// Profile 1: one Postgres, as RouteLab runs today.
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

- **Placement's first cut.** `Placement.auto` assumes the derived model of dynamic-placement (PR #5). The
  design-space study (PR #3) recommends starting from logical, declared units; the owner has rejected fixed
  scopes, so this sketch shows the derived path. Spike S1 (command footprints on RouteLab) tests whether it holds.
- **Cross-unit commands.** Not visible in the API on purpose: the first cut moves keys into one unit before
  committing; a pin protocol is the fallback (dynamic-placement §4).
- **Names.** `Domain`, `Query`, `Requirement`, `Rule`, `Model`, `Api` are placeholders. The vocabulary decided so
  far: `domain` (not `group`), requirements (not invariants), rules (only for verified statements).
- **Packaging.** The imports assume the target layout of the module analysis (core, memory, postgres, sqlite, kv,
  testing, plus an Alchemy package); the exact split is T44–T47.
