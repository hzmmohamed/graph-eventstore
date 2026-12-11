# Composable registries: one company's domains, defined apart and joined


> **Words after the decisions of 2026-12-11** (`../decisions/2026-12-domains-and-vocabulary.md`): `group` is now
> `domain`; command "invariants" and "preconditions" are **requirements**; the structural check written `commutes`
> below is a **path agreement** (`agree: (path, same) => [same(a, b)]`), and the owner's courier example is written
> in the target API's form (`target-api.md` §1, through `shift`); the code below keeps the shape that was measured.
> The type-cost measurements of section 4 leave out the features the rebuild adds (finding B-16); R05 now measures
> them. Todo ids, milestones and dependencies: [`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md).

**Date:** 2026-12-11. **Status:** research for the owner. A recommendation to decide from. No library code was
changed.

**Question.** Should the event and command registries be composable (HR, asset management, shipping, customer
service and compliance defined as separate parts and joined), or is one registry with domain annotations, used for
diagrams and documentation, enough? How much better or worse is each, in particular for agents writing the code?
Any decomposition must keep boundaries changeable: the owner rejected fixed scopes because they behave like
aggregates.

**What was read and run.** `packages/graph-eventstore/src` at commit `49de27f` (`EventRegistry.ts`,
`CmdRegistry.ts`, `CommandBuilder.ts`, `DomainPrecondition.ts`, `DraftEventChain.ts`, `LineageEventFilter.ts`,
`EventHash.ts`); the module map, the analysis, the evaluation and the rebuild todos; RouteLab's built registry and
command registry, walked at run time to count cross-group links; a type-cost harness of eight variants at 100, 300
and 600 events, checked with the repository's `tsgo`; the shipping example type-checked on today's API and on a
prototype. The harness, its prototype code and every number are in
[`composable-registries/type-cost-harness.md`](composable-registries/type-cost-harness.md).

**Marks.** ✓ = read from the page on 2026-12-11 (URL in section 7). ‡ = from memory, not verified. Paths under
`src/` are in `packages/graph-eventstore/`. `routelab:` paths are in the private RouteLab monorepo the library
came from.

---

## 1. Summary

1. **Decompose the source, not the system.** A domain should be a unit of *naming, files and types*. It must never
   be a unit of storage, identity, consistency, sync or authorisation. Today nothing at run time reads a domain:
   the tag is in the content hash and the group is not (`src/EventHash.ts:143-164`), no store reads `group`, and
   a command's consistency boundary is its own filters. Keep it that way and a boundary can move by moving one
   `.add` call, with no stored event changing. That is the difference from a scope or an aggregate.
2. **Composition is worth building, but as the third step, and its benefit is type cost and typed isolation, not
   modelling.** Measured with `tsgo`, single-threaded:

   | Events (domains) | One registry | Modules, merged | One domain's files, one registry | One domain's files, modules |
   |---|---:|---:|---:|---:|
   | 100 (5) | 0.67 s | 0.59 s | 0.49 s | 0.47 s |
   | 300 (10) | 2.85 s | 1.48 s | 1.22 s | 0.76 s |
   | 600 (10) | 11.35 s | 4.39 s | 4.50 s | 1.71 s |
   | 600 (20) | 11.65 s | 3.49 s | 4.21 s | 1.27 s |

   One registry is quadratic: each command costs time in proportion to the number of tags its registry holds
   (9 ms at 300 tags, 19 ms at 600). A module's commands see only the module's own tags and the ones it imports
   (4 ms and 7 ms). At RouteLab's size (324 tags) the saving is about half of a few seconds. At 600 it is the
   difference between 11 s and 4 s for everything, and between 4.5 s and 1.3 to 1.7 s for the edit loop of one
   domain. Splitting the file alone, with the same type, saves nothing (2.81 s against 2.85 s).
3. **Two thirds of the value needs no new concept.** A domain label on every tag, a generated domain map
   (who links whom, which tags are used from outside, where the cycles are) and a lint against a checked-in
   baseline give the diagrams, the documentation, the ownership map and the "you just added a cross-domain link"
   warning. Splitting `events.ts` and `commands.ts` into one file per domain works on today's API and gives agents
   the smaller context. Do these first; they are also what a later module split needs as its plan.
4. **How the composition must be shaped** (each point was measured or type-checked, section 4 and 3.2):
   - A module's type keeps *own* tags apart from *imported* tags. The merged registry is the intersection of the
     own parts only. Merging types that overlap on imported tags cost 3.0 s at 300 events; merging disjoint own
     parts cost 0.05 s.
   - Imports are per tag (`use(hr, ["CourierOnboarded"])`), not per module. Importing whole modules gave back
     most of the saving (2.38 s against 1.48 s at 300; 9.07 s against 4.39 s at 600).
   - The merged registry is the same run-time object a single chain would have built. Stores, sync, hashes and
     projectors cannot tell the difference.
   - Things typed by a module (commands, filters) are already accepted where the merged registry is expected.
     Things typed by one module are refused by a *sibling* module: a precondition built on Assets' registry cannot
     be `.require`d by a Shipping command today. That is the one type change the command builder needs.
5. **Cross-domain rules already have homes.** "The scan must use the device issued to that courier" is a
   commutativity rule on the scan event: two backlink paths that must reach the same person. It type-checks today
   and is enforced at append by every store. "The device has not been returned" is state, so it is a precondition
   on the command. Neither needs a domain concept, and neither is weakened by modules.
6. **Not recommended:** domain names inside tags (a rename would change every id), ports as a registry feature
   (a function that returns a module does the same job), a registry or a store per domain at run time, and
   versioning a domain on its own. Section 3 says why for each.
7. **RouteLab as evidence:** 324 tags in 10 groups; 680 backlinks, of which 356 cross a group, but 261 of those
   are links to the user account. Leaving identity aside, 95 of 383 links cross a group (25%), through only 23
   distinct tags. 241 of 243 commands emit into one group. Seven of the ten groups form one dependency cycle,
   held together by 8 backlinks on 7 events. Modules would force those 7 events to be placed deliberately, which
   is a modelling finding, not a cost.
8. **Seven todos** (R01 to R07, section 10): the label and the map, the lint, the file split guide, loosening
   `.require`, the composition fixture in T04, `EventModule` with `mergeModules`, and merging command registries.

---

## 2. What the registry does today

- **One chain.** `EventRegistry.add` (`src/EventRegistry.ts:641-737`) returns a new registry whose type is the old
  record intersected with one more key. A backlink target must be a tag already in that record (`Links`,
  lines 644-649), so a tag can only link tags registered before it. The same holds for `addBacklink` (922),
  `revisePayload` (790) and `deprecate` (1058): all are keyed by registered tags.
- **Groups are labels.** `defineGroups` (637) fixes the set of group names; `add` takes `group?: GroupName` (654)
  and stores it (728). Nothing in `src/` outside the registry reads it. RouteLab reads it in its documentation
  site (`routelab:apps/domain-docs/src/transformer.ts:213`) and in one lint written as a test
  (`routelab:packages/events/src/grades.test.ts:22-52`: every event of a `CHRONICLE` group must link the actor).
  The rebuild plan already turns `group` into an optional label and removes `grade` (T11's scope note,
  `docs/plans/2026-12-10-rebuild-todos.md:917`).
- **No merge.** The evaluation lists it as a gap: "Registries do not compose. There is no merge of two registries,
  which a library needs (an auth module's events plus the application's)"
  (`docs/evaluation/2026-12-10-interface-evaluation.md:105-106`). The constructor is public (630-635), so a
  registry *can* be built from another's `events` map; that is what the prototypes in the harness do.
- **Commands are typed by one registry.** `new CommandRegistry(eventRegistry)` (`src/CmdRegistry.ts:177-181`);
  `definePrecondition`, `defineCommand(...).emits([...])` and the handler's chain all take `EReg` from it
  (186-212). `registerCommand` puts the definition in a mutable map (179, 214-222). Nothing stops two files from
  registering into the same command registry, and nothing stops two command registries over one event registry.
- **Chains already compose.** `DraftEventChain.compose` and `provide` (`src/DraftEventChain.ts:554`, `664`) join
  values: a chain with unfilled input slots is a reusable part. A module with unfilled *imports* would be the same
  idea one level up; section 3.3 explains why it is not needed.
- **The type cost.** Recorded in the code and the evaluation: a constraint that crossed two tag unions failed with
  TS2590 at 317 tags (`src/EventRegistry.ts:657-661`); the first typed commutativity paths ran the compiler out of
  memory; `PathBuilder` is cut at depth 10 (398-415)
  (`docs/evaluation/2026-12-10-interface-evaluation.md:95-101`). T04 is the planned benchmark for the definition
  style (`docs/plans/2026-12-10-rebuild-todos.md:115-127`).

---

## 3. What composition could mean

The example throughout: a shipping company. HR hires a person and onboards them as a courier. Asset management
registers a phone and issues it to that person. Shipping registers a package, assigns it to the courier, and the
courier scans it with the phone. Customer service opens a case about the package or the scan; compliance reviews
it.

### 3.1 One registry with domain labels (today's API)

This compiles today (checked with `tsgo`; the file is reproduced in the harness document):

```ts
export const registry = new EventRegistry()
  .defineGroups({
    HR:       { label: "HR",       description: "People and their employment" },
    Assets:   { label: "Assets",   description: "Devices and who holds them" },
    Shipping: { label: "Shipping", description: "Packages on their way" },
    Cases:    { label: "Cases",    description: "Customer service and compliance" },
  })
  .add("PersonHired",      { group: "HR", payload: S.Struct({ name: S.String }), backlinks: {} })
  .add("CourierOnboarded", { group: "HR", payload: S.Struct({}), backlinks: { person: "PersonHired" } })
  .add("DeviceRegistered", { group: "Assets", payload: S.Struct({ serial: S.String }), backlinks: {} })
  .add("DeviceIssued",     { group: "Assets", payload: S.Struct({}),
                             backlinks: { device: "DeviceRegistered", holder: "PersonHired" } })
  .add("DeviceReturned",   { group: "Assets", payload: S.Struct({}), backlinks: { issue: "DeviceIssued" } })
  .add("PackageRegistered",{ group: "Shipping", payload: S.Struct({ code: S.String }), backlinks: {} })
  .add("PackageAssigned",  { group: "Shipping", payload: S.Struct({}),
                             backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" } })
  .add("PackageScanned", {
    group: "Shipping",
    payload: S.Struct({ at: S.String }),
    backlinks: { assignment: "PackageAssigned", deviceIssue: "DeviceIssued" },
    // The device was issued to the person who is the assigned courier.
    commutes: (path, rule) => [rule(path.assignment.courier.person, path.deviceIssue.holder)],
  })
  .add("CaseOpened",   { group: "Cases", payload: S.Struct({ reason: S.String }),
                         backlinks: { about: ["PackageRegistered", "PackageScanned"] } })
  .add("CaseResolved", { group: "Cases", payload: S.Struct({}), backlinks: { case: "CaseOpened" } })
```

The rule on `PackageScanned` is the owner's example. It is structural (two paths, one ancestor), so it is a
commutativity rule, not a precondition: it is checked at append by every store, including for events that arrive by
sync. A rule whose paths end on different tags is a type error (checked: comparing `path.assignment.courier` with
`path.deviceIssue.holder` fails with TS2345).

"The device has not been returned since" is about the current state, so it is a precondition on the command
(checked, same file):

```ts
const commands = new CommandRegistry(registry)

export const DeviceStillHeld = commands
  .definePrecondition({ name: "Device still held", description: "The issue has no return.",
                        errorTypeName: "DeviceReturned", defaultMessage: "This device was returned." })
  .input(S.Struct({ issue: S.String }))
  .filters(({ issue }) => ({
    returns: makeLineageEventFilter(registry, "DeviceReturned",
      { tracesTo: { DeviceIssued: [issue as EventIdBrand<"DeviceIssued">] } }),
  }))
  .validate((_input, context) => Effect.map(Stream.runCollect(context.returns), (rows) => rows.length === 0))

export const scan = commands.defineCommand("ScanPackage", { version: "1.0.0" })
  .withInput(S.Struct({ assignment: S.String, deviceIssue: S.String, at: S.String }))
  .emits(["PackageScanned"])
  .require("held", DeviceStillHeld, (p) => ({ issue: p.deviceIssue }))
  .handler(({ payload }, chain) => chain.addWithRef("scan", { tag: "PackageScanned", /* … */ }))
  .build()
```

What this form lacks is in section 6.

### 3.2 Modules that own tags and import tags, merged at build time (recommended shape)

Each domain is a value in its own file. It names the tags it needs from others; it can link only those and its own.
The whole is a merge. This is the prototype in the harness (`EventModule`, `defineModule`, `use`, `mergeModules`),
built on today's `EventRegistry` class; the example below was type-checked against it (the file is in the harness
document).

```ts
// hr.ts
export const hr = defineModule({ HR: { label: "HR", description: "People and their employment" } })
  .add("PersonHired",      { group: "HR", payload: S.Struct({ name: S.String }), backlinks: {} })
  .add("CourierOnboarded", { group: "HR", payload: S.Struct({}), backlinks: { person: "PersonHired" } })

// assets.ts
import { hr } from "./hr.js"
export const assets = defineModule({ Assets: { … } }, use(hr, ["PersonHired"]))
  .add("DeviceRegistered", { group: "Assets", payload: S.Struct({ serial: S.String }), backlinks: {} })
  .add("DeviceIssued",     { group: "Assets", payload: S.Struct({}),
                             backlinks: { device: "DeviceRegistered", holder: "PersonHired" } })
  .add("DeviceReturned",   { group: "Assets", payload: S.Struct({}), backlinks: { issue: "DeviceIssued" } })

// shipping.ts
import { hr } from "./hr.js"
import { assets } from "./assets.js"
export const shipping = defineModule({ Shipping: { … } },
    use(hr, ["CourierOnboarded"]), use(assets, ["DeviceIssued", "DeviceReturned"]))
  .add("PackageRegistered", { … })
  .add("PackageAssigned",   { …, backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" } })
  .add("PackageScanned", {
    group: "Shipping",
    payload: S.Struct({ at: S.String }),
    backlinks: { assignment: "PackageAssigned", deviceIssue: "DeviceIssued" },
    commutes: (path, rule) => [rule(path.assignment.courier.person, path.deviceIssue.holder)],
  })

// Shipping's commands are typed by what Shipping can see: 5 tags, not the company's.
const shippingCommands = new CommandRegistry(shipping.registry)

// company.ts
export const company = mergeModules(hr, assets, shipping, cases)   // an ordinary EventRegistry
```

The types, in short:

```ts
class EventModule<Groups, Own, Imports> {
  readonly registry: EventRegistry<Groups, Own & Imports>   // what this module's code is typed by
  add(tag, options): EventModule<Groups, Own & { [tag]: … }, Imports>   // targets: keyof (Own & Imports)
}
use(module, tags):        EventRegistry<{}, Pick<Own, tags>>              // an import surface
defineModule(groups, ...imports): EventModule<Groups, {}, ⋂ imports>
mergeModules(...modules): EventRegistry<⋂ Groups, ⋂ Own>                  // imports are not in the result type
```

Checked against today's types, with the prototype:

| Fact | Result |
|---|---|
| A tag of another module that was not imported, as a backlink target, in `.emits`, or as a type | Type error (three probes) |
| A wrong backlink key in a handler's chain; a `tracesTo` key outside the lineage | Type error |
| The commutativity rule above, where `PersonHired` is **not** imported by Shipping | Compiles. An imported tag brings its own backlink keys, so a path or a lineage key may go one hop past an import and end there |
| A lineage key two hops past an import | Not typed (by reading `GetLineageTags`, `src/LineageEventFilter.ts:62-77`: recursion stops at a tag the registry does not hold). It is typed on the merged registry |
| A command built on `shipping.registry`, registered in `new CommandRegistry(company)` | Accepted |
| A filter of `shipping.registry` used as a `LineageEventFilter<typeof company>` | Accepted |
| A precondition built on `assets.registry`, `.require`d by a command of `shipping.registry` | **Refused** (TS2769): `.require` wants the command's own `EReg` (`src/CommandBuilder.ts:411-416`) |
| The same precondition written in Shipping, over the imported `DeviceReturned` | Accepted |

Consequences for the design:

- **Reads are imports too.** A command that folds another domain's tag must import it. The import list of a module
  is then the full statement of what it depends on: link targets and read tags. That is the context map, written
  where the compiler checks it.
- **A domain can offer a rule only if `.require` accepts a precondition of another registry.** At run time a
  precondition is filters and a function; the filters are plain data evaluated by the one store. The registry
  parameter on `.require` protects nothing there. Loosening it (R04) lets Assets export `DeviceStillHeld` and
  Shipping use it without importing `DeviceReturned`. Later, the exported thing should be a query from the query
  registry (evaluation stage 2), which is the natural public surface of a domain: "is this device held, and by
  whom" rather than "here are my tags".
- **The module graph must be acyclic,** because a module value must exist before it is imported. Tags are already
  acyclic; domains need not be (section 8). Where two domains link each other, the events that close the cycle
  belong in a third module that imports both, or one of the two domains is really two.
- **Revisions belong to the owner.** `revisePayload`, `addBacklink` and `addRules` on a tag are called on the
  module that owns it. `deprecate(tag, { supersededBy })` may name a tag in another module, which is how a concept
  moves when its meaning changes rather than its place. `addBacklink` to a tag of a module registered later is
  possible only on the merged registry; say so, and prefer a new event.

### 3.3 Ports: a domain links "an issued device" without naming Asset management's tag

Two readings.

*A late-bound target.* Shipping declares `deviceIssue: port("IssuedDevice")` and the merge binds the port to
`"DeviceIssued"`. Inside Shipping, the target's payload and backlinks are unknown, so the commutativity rule above
cannot be written there (the path stops at the port), lineage keys stop there, and a handler cannot read the
parent. The rule would have to move to the merge site, away from the event it constrains. It adds a concept and
removes type information in exactly the place the owner's example needs it.

*A parametrised module.* A reusable module that must link *the application's* tags (a comments module, an audit
module, an approvals module) is a function of them:

```ts
export const commentsOver = <M extends AnyModule, const K extends keyof OwnOf<M> & string>(m: M, subjects: readonly K[]) =>
  defineModule({ Comments: { … } }, use(m, subjects))
    .add("CommentPosted", { group: "Comments", payload: S.Struct({ text: S.String }), backlinks: { subject: subjects } })
```

The tag `CommentPosted` is fixed, its `subject` backlink is a union supplied by the caller, and the result is an
ordinary module. This sketch was not type-checked (a generic `subjects` array as a union target is the kind of
constraint that hit TS2590; it belongs in R05's fixture before anyone relies on it). The opposite direction, an
application linking a library's tags (`actor: "UserAccountCreated"` from an auth module), is a plain import.

**Position:** no port concept in the registry. Functions cover it.

### 3.4 Namespacing

`"shipping/PackageScanned"` or `"Shipping.PackageScanned"` as the tag. The tag is hashed into the id
(`src/EventHash.ts:143-164`) and written in every stored row and every conflict key. A namespaced tag welds the
event to its first domain: moving it is a new tag, a `deprecate`, and two tags in every filter forever. Protobuf has
this property: the package is part of the fully qualified name, and moving a message between packages breaks
callers ‡ (section 7). Datomic takes the other side: an attribute's namespace is part of its name by idiom only ✓.

**Position:** tags are global and flat; the domain is a label beside the tag. `mergeModules` refuses two modules
that define the same tag (the registry will refuse a duplicate tag after T11). A published module from a package
(auth, comments) should choose tags unlikely to collide and may offer a `prefix` *at definition time* for
applications that have not stored anything yet; a prefix after data exists is a migration like any other rename.
This also answers the dynamic-placement document's open point
(`docs/architecture/dynamic-placement.md:704-705`): conflict keys are not namespaced per registry, because there is
one tag space per store.

### 3.5 Versioning a domain on its own

The registry has no version; it has revisions, which only add (`revisePayload` keeps the old shape readable,
`addBacklink` derives the key for old events, `deprecate` keeps the tag readable). A module made of such steps is
always compatible with its past, so "HR 2.3" has nothing to promise that the revision list does not. What is useful
and cheap: a **fingerprint per module** (a hash over its tags, payload schemas' encoded shapes, backlinks and
revisions, as `DdlHash.ts` does for tables). Two builds can then say which module differs, the sync handshake can
name it, and a lint can show "this change touches the Assets module's wire shape" in review. That is a later todo,
not part of the core proposal, and is listed under "later" in section 10.

### 3.6 Ownership by teams or packages

Files per domain give `CODEOWNERS` per domain today. Packages per domain (`@acme/hr-events`) need modules: a
package cannot continue another package's chain without importing all of it, and the chained type would then be
emitted into each package's declaration file (RouteLab's registry is a 742 KB `index.d.ts`). With modules, a
package exports its `EventModule` and its declaration file holds its own tags plus `Pick`s of what it imports.
Whether declaration emit of a module stays small was not measured; it goes in R05.

### 3.7 Composition at run time: services sharing one store, or separate stores

*Several services, one store, each loading the modules it needs.* The pieces are mostly there or planned: a row
whose tag the service's registry does not hold is skipped and reported as `UNKNOWN_TAG` on Postgres
(`src/GraphEventStoreClient.ts:314-326`); memory, the key-value store and SQLite do not do that yet (`B20`; T24).
Two things must hold and neither is checked today: a service that appends an event must hold the definitions of
every tag on the paths its commutativity rules walk, and a service that reads through a tag must hold that tag's
`addBacklink` migrations, or two services will see different backlinks on the same event. Per-tag imports are too
fine for this; a service should load whole modules and the modules they import. This is possible after R06 and
T24, and it should be a documented deployment, with a check that the loaded set is import-closed.

*A store per domain.* A backlink to a parent in another store fails the append with `MissingCausalParent`
(`docs/decisions/2026-12-contract-rules.md:12`), so the parent must be copied in first. Which events live where,
and how copies follow, is placement. The dynamic-placement document derives it from what commands and queries
watch, per conflict key, and moves it continuously (`docs/architecture/dynamic-placement.md`, summary points 1 to
6). A domain is the wrong grain for that, and making it the unit would be the fixed scope the owner rejected.

**Position:** a module never implies a store, a schema, a sync stream or an authority.

---

## 4. Measurements

Full method, raw table and the generator: [`composable-registries/type-cost-harness.md`](composable-registries/type-cost-harness.md).
In brief: synthetic domains shaped on RouteLab's ratios (2.1 backlinks a tag, 80% of events link one identity tag,
a quarter of the other links cross a domain, three commands for four events, one precondition with a lineage
filter for five), written against the library's real types. `tsgo 7.0.0-dev.20260707.2`, `--singleThreaded`,
median of three. The library and `effect` alone cost 0.34 s in every run.

### 4.1 Whole program

| Variant | 100 events, 5 domains | 300, 10 | 600, 10 | 600, 20 |
|---|---:|---:|---:|---:|
| `mono`: one chain (today) | 0.67 s | 2.85 s | 11.35 s | 11.65 s |
| `layered`: a file per domain, same chain | 0.66 s | 2.81 s | | |
| `mono-flat`: the chain's type flattened to one object | | 4.79 s | | |
| `mono-views`: one chain, commands typed by a `Pick` per domain | 0.65 s | 2.28 s | 8.22 s | |
| `modules-whole`: modules that import whole modules | 0.64 s | 2.38 s | 9.07 s | |
| `modules-pick`: per-tag imports, merge overlaps on imports | | 4.94 s | | |
| `modules-pick-own`: per-tag imports, merge of `Omit<…, imported>` | | 2.72 s | | |
| **`modules-typed`: `EventModule<Own, Imports>`, merge of own parts** | 0.59 s | **1.48 s** | **4.39 s** | **3.49 s** |

Instantiations: `mono` 6.4 M at 300 and 23.0 M at 600; `modules-typed` 3.8 M and 13.6 M (10.2 M with 20 domains).
Memory is the same within 8% for all variants under `tsgo` (about 300 MB at 300 events, 430 MB at 600). `tsc` 5.9 at 300
events: 8.50 s against 4.27 s, the same ratio, with more memory for the modular form (835 MB against 542 MB).

### 4.2 One domain's files (the edit loop of a person or an agent)

Checking only the last domain's command file and whatever it imports:

| | 300 (10 domains) | 600 (10) | 600 (20) |
|---|---:|---:|---:|
| `mono` | 1.22 s | 4.50 s | 4.21 s |
| `mono-views` | 1.05 s | 3.64 s | |
| `modules-whole` | 1.23 s | 4.38 s | |
| `modules-typed` | 0.76 s | 1.71 s | 1.27 s |

The last domain is the worst case for modules (it imports from the most domains).

### 4.3 Where the time goes

| | `mono` 300 | `mono` 600 | `modules-typed` 300 | `modules-typed` 600 |
|---|---:|---:|---:|---:|
| Events (and the merge) | 0.81 s | 2.91 s | 0.61 s | 1.16 s |
| Commands | 2.04 s | 8.44 s | 0.87 s | 3.23 s |
| Per command | 9.1 ms | 18.8 ms | 3.9 ms | 7.2 ms |

Findings:

1. **Commands dominate, and a command's cost follows the number of tags in the registry it is typed by.** That is
   why one registry is quadratic and why narrowing the registry a command sees is the lever. The event chain is
   also worse than linear (0.03 s, 0.47 s and 2.57 s above the baseline at 100, 300 and 600).
2. **Splitting files without changing the type does nothing** (`layered`): same instantiations to the digit.
3. **Flattening the registry type is slower**, not faster (`mono-flat`, 4.79 s against 2.85 s). A flattening
   `seal()` is not a fix. The object-literal style T04 will measure is a different thing (the type is never an
   intersection) and is not judged here.
4. **A typed view per domain over one registry** (`mono-views`) recovers a fifth to a quarter. It is the cheapest
   mitigation if modules are not built: the whole chain is still checked, but commands see less.
5. **Whole-module imports lose most of the gain**, because late domains end up seeing most of the registry.
6. **The merge must not intersect types that overlap.** Intersecting ten module types that each contain a `Pick`
   of the same identity tag cost 3.0 s; removing the imports with `Omit` first cost 0.8 s; tracking own and
   imported tags in separate type parameters cost 0.05 s.
7. **Real project for scale:** RouteLab's `packages/commands` checks in 7.5 s (11.5 M instantiations, 500 MB),
   single-threaded, same `tsgo`. Its commands are heavier than the synthetic ones, so the synthetic 2.85 s at 300
   understates the real cost by a factor of two to three; the ratios are what transfer.

Limits: one shape and one seed; no commutativity paths, revisions or projectors; acyclic domains by construction; a
development build of `tsgo`. The harness file lists them.

---

## 5. What each option buys and costs

"Labels" is one registry with a domain label and the generated map and lint (section 6). "Files" adds one file per
domain on today's API. "Modules" is section 3.2.

| Concern | Labels | Labels and files | Modules |
|---|---|---|---|
| **Type-check, everything** | Quadratic: 2.85 s at 300, 11.35 s at 600 | Same | 1.48 s and 3.5 to 4.4 s; quadratic only inside a module |
| **Type-check, one domain** | The whole chain every time: 1.22 s, 4.50 s | Same | 0.76 s, 1.3 to 1.7 s |
| **Compiler ceilings** (TS2590, depth, memory) | Arrive with total size | Same | Arrive with the largest module and its imports; the merged type is still large, but little code is typed by it |
| **Context an agent must load** | RouteLab: one 290 KB event file (7,348 lines) and one 606 KB command file (18,107 lines); neither can be read whole | A domain's events and commands, a few hundred to a few thousand lines | Same as files, plus the import list states exactly which foreign tags matter |
| **What an agent can get wrong** | Link or emit any of 324 tags; completion lists all of them | Same | Only own and imported tags exist; a new foreign link is a visible edit to the import list |
| **Ownership** | By convention | `CODEOWNERS` per file | Per file or per package |
| **Moving a tag to another domain** | Change the label | Move the `.add` call; keep chain order valid | Move the `.add` call; adjust two import lists. No id changes in any column |
| **Splitting or joining domains** | Relabel | Split or join files | Split or join modules; the merge result is identical |
| **Structural cross-domain rules** (same ancestor) | `commutes` on the event | Same | Same; needs the two tags on the paths imported |
| **State cross-domain rules** | A precondition anywhere | Same | Written in the consumer over imported tags today; exportable by the owner after R04 |
| **Lineage queries across domains** | Fully typed | Fully typed | Fully typed on the merged registry; inside a module, typed to one hop past an import |
| **Projectors and read models** | Typed by the whole | Same | Either: by a module (cheap, narrow) or by the whole (anything). Cross-domain read models take the merged registry |
| **Sync, placement, authorisation** | Not affected | Not affected | Not affected, by rule (section 9.2) |
| **Diagrams, docs, ownership map** | Generated from labels and backlinks | Same | Same, plus the import lists as a second, declared source that the lint can compare with the derived one |
| **A reusable module from a package** (auth, comments) | Copy its `.add` calls into the chain | Same | `mergeModules(auth, …)` |
| **New concepts to learn** | None | None | `EventModule`, `use`, `mergeModules`; acyclic domains |
| **Library work** | Small (R01, R02) | None (a guide, R03) | Medium (R04 to R07), after T04 and T11 |

On agents specifically. Three things slow an agent on a large registry: it cannot read the file, the checker
answers slowly, and nothing tells it which of 300 tags are relevant. Files fix the first for free. Modules fix the
second by half to two thirds and the third completely: the module's import list *is* the relevant set, and the
compiler rejects anything outside it. Labels fix none of the three, but the generated map (R01) gives an agent the
relevant set as a document it can read before it starts, which is most of the third benefit at the cost of being
advisory.

---

## 6. The annotation-only alternative, taken as far as it goes

One registry. Each tag carries a domain label (today's `group`). From `registry.events` and, optionally, the
command registry, generate a **domain map**:

- per domain: its tags; the tags it links or reads from other domains (its imports, derived); its tags that other
  domains link (its public surface, derived);
- the domain graph with edge weights, its strongly connected components, and for each cycle the fewest backlinks
  whose events would have to move to break it;
- per command: the domains of the tags it emits and of the tags its filters name (emits are static today,
  `CommandDefinition.emits`, `src/CommandBuilder.ts:120-124`; filters need probing, the same probing the
  placement document's `Footprint` does, P03);
- outputs: JSON, Mermaid and DOT, and a Markdown page per domain.

And a **lint** over the map, against a baseline file checked into the application's repository:

- a backlink or a read that crosses two domains and is not in the baseline fails with the line to add, so every new
  coupling is a reviewed diff;
- a new cycle between domains fails;
- optional rules an application turns on: "nothing links into `Cases`", "only these tags of `HR` may be linked",
  "every event of these domains links the actor" (RouteLab's `grades.test.ts` rule, generalised).

How far that gets:

| Need | Met? |
|---|---|
| Diagrams and documentation by domain | Yes |
| An ownership map | Yes |
| A declared, reviewed context map | Yes, as a baseline file; enforced when the lint runs, not when the code is typed |
| Boundaries that can move | Yes, most easily of all |
| Smaller context for agents | Only as a document to read; the source file is unchanged until it is split |
| Typed isolation (cannot link what was not imported) | No. The lint reports it after the fact |
| Type-check cost | No change. `mono-views` could be generated from the map and would recover about a fifth |
| Reusable modules from packages | No |
| Per-domain packages | No |

What is lost against modules is therefore: the compiler as the enforcer, the type cost, and packaging. What is
kept is everything about understanding and governing the model. Since the map and the baseline are also exactly
what one needs to plan a module split (they list each module's imports and the cycles to resolve), the
annotation work is not thrown away by building modules later.

---

## 7. Prior art

| Source | What it does | What it says here |
|---|---|---|
| **DDD bounded contexts and context maps.** Fowler, *BoundedContext* ✓ <https://martinfowler.com/bliki/BoundedContext.html>; ddd-crew, *context-mapping* ✓ <https://github.com/ddd-crew/context-mapping> | A large model is divided into contexts, each with its own unified model, because "total unification of the domain model for a large system will not be feasible or cost-effective"; the same word (Customer, Product) may be modelled differently in each, with mappings between. Nine relationship patterns: open-host service, conformist, anticorruption layer, shared kernel, partnership, customer/supplier, published language, separate ways, big ball of mud | Bounded contexts separate *models of state*. Here there is no entity model to disagree about: an event is one fact with one definition, and each domain folds it into whatever it needs. So the registry is closer to one **published language** shared by all, and a module's exported tags to an **open-host service**. The context map is still worth drawing; R01 generates it. A shared-kernel module (identity) falls out as the module everyone imports |
| **Event Modeling.** Dymitruk, *What is Event Modeling?* ✓ <https://eventmodeling.org/posts/what-is-event-modeling/> | One timeline of events for the whole system. Step 6, "Apply Conway's Law", arranges events into swimlanes so the system is "a set of autonomous parts that separate teams can own" | The closest method to the owner's framing: one story, lanes drawn afterwards. Lanes are an arrangement of an existing model, which is the label-first order recommended here |
| **KurrentDB (EventStoreDB) categories.** *System projections* ✓ <https://docs.kurrent.io/server/v25.0/features/projections/system.html> | `$by_category` derives a category from the stream name by splitting on a separator (`account-9E76…` → `$ce-account`) | Grouping by a naming convention inside the identity. It is free, and it is frozen: a stream's category cannot change. The opposite of a label beside the tag |
| **Dynamic Consistency Boundary.** ✓ <https://dcb.events/> | "A technique for enforcing consistency in event-driven systems without relying on rigid transactional boundaries"; events are selected by type and tags, and an append is conditional on the same query | The same stance as this library's commands. It supports point 9.2: consistency comes from what a command reads, so a domain needs no role in it |
| **Alchemy's domain package.** Vendored copy `routelab:.repos/alchemy/packages/domain/src/Model.ts:141-200`, `Event.ts`; current state in `../evaluation/2026-12-10-alchemy-domain-comparison.md` §1.2 | An event is a class (`class MoneyDeposited extends Domain.Event("MoneyDeposited", {…})`); an aggregate lists its commands and events; `Domain.Model("Bank", { aggregates: [Account, Customer], views, policies })` is a list of members. Composition is ES imports plus an array | The model is a flat list of independently defined values, so its type is a tuple or a union, never a growing intersection. If T04 chooses a class per event, a module here becomes "a file of event classes" and the import list becomes real `import` statements; `mergeModules` becomes `Registry.make(...)`. There is no cross-model reference in Alchemy to learn from: relations are between aggregates of one model |
| **Effect.** `RpcGroup.merge`, `RpcGroup.prefix`, `HttpApi.add`, `HttpApi.addHttpApi` (`node_modules/effect/dist/rpc/RpcGroup.d.ts:42-60`, `dist/http-api/HttpApi.d.ts:59-82`, effect 4.1.1; source <https://github.com/Effect-TS/effect-smol>); `Layer.mergeAll` | Groups defined in separate modules are merged by value; the merged type is the **union** of the members (`RpcGroup<R \| Rpcs<Groups[number]>>`), and a prefix is applied at merge time to names that are not identities | Two lessons. Merge is a method on values, typed by a union or an intersection of disjoint parts: cheap, as measured. And prefixing works for RPC names because nothing stores them; tags are stored and hashed, so the same trick is unsafe here (3.4) |
| **GraphQL federation.** Apollo, *Entities* ✓ <https://www.apollographql.com/docs/graphos/schema-design/federated-schemas/entities/intro> | A subgraph marks a type with `@key(fields: "upc")`; another subgraph declares the same keyed type and contributes fields; the router merges them and each contributor resolves the entity from its key | Federation composes schemas that *extend each other's entities*, and needs keys, stubs and a router to do it. Events do not extend each other: a domain that has something to add about a package appends its own event with a backlink. The backlink is the `@key`, and it is already typed. Composition here can therefore be a plain merge of disjoint definitions, with no composition rules to learn |
| **Protocol Buffers and Buf.** *proto3 guide* ‡ <https://protobuf.dev/programming-guides/proto3/> (page loaded; the package and import passages were not read verbatim); Buf breaking-change detection ‡ <https://buf.build/docs/breaking/> | A `package` qualifies names; `import` makes another file's definitions usable; `import public` re-exports, meant for moving a file. `buf breaking` compares a schema with a baseline and fails on incompatible changes | The model for R02: a baseline file and a check, in CI. And the warning for 3.4: when the package is part of the name, moving a definition is a breaking change that needs a forwarding mechanism |
| **Datomic.** *Schema reference* ✓ <https://docs.datomic.com/schema/schema-reference.html> | Attribute idents are keywords and "it is idiomatic to namespace-qualify all idents"; only the `:db` namespaces are reserved. The namespace carries no enforced meaning | One global attribute space, grouped by naming convention only, in a database whose schema grows by accretion ‡. The closest existing system to "one registry, domains as labels", and it scales to large schemas without modules. Its users pay with naming discipline and no isolation |

---

## 8. RouteLab as evidence

Counted by loading the built packages (`routelab:packages/events/dist`, `routelab:packages/commands/dist`,
2026-11-30 build) and walking `registry.events` and `cmdRegistry.commandSpecs`.

**Size.** 324 tags in 10 groups (`routelab:packages/events/src/events.ts:842-899`): Network 103, TrafficCounts 43,
QuestionnaireSurveys 42, ProjectManagement 41, OnboardSurveys 23, Identity 21, DataCollection 16,
FrequencySurveys 14, IdentificationSurveys 13, Planning 8. 680 backlinks (2.1 a tag), 66 of them unions, 10
optional; deepest chain 16; 51 tags with commutativity rules, 5 with backlink migrations, 7 deprecated. 243
commands.

**How interlinked.**

| | Count |
|---|---:|
| Backlinks that cross a group | 356 of 680 (52%) |
| … of which point at `Identity` | 261 (255 at `UserAccountCreated`, `events.ts:902`) |
| Backlinks not to `Identity` that cross a group | 95 of 383 (25%) |
| Events with at least one such link | 67 of 324 (21%) |
| Distinct tags linked from another group | 28 of 324 (9%): Network 8, ProjectManagement 6, Identity 5, DataCollection 3, OnboardSurveys 3, one each in three others |
| Commands that emit into one group only | 241 of 243 |

Links by group (rows link columns; `Identity` column left out):

| From \ to | Network | ProjectMgmt | DataCollection | Questionnaire | Onboard | TrafficCounts | Frequency |
|---|---:|---:|---:|---:|---:|---:|---:|
| Network | | | | | 3 | | |
| ProjectManagement | 13 | | | 1 | | | |
| DataCollection | | 3 | | 1 | 3 | 1 | 3 |
| QuestionnaireSurveys | | 12 | 1 | | | | |
| Planning | 3 | 5 | | | | | |
| OnboardSurveys | 4 | 4 | 2 | | | | |
| TrafficCounts | | 5 | | | | | |
| FrequencySurveys | 1 | 5 | 1 | | | | |
| IdentificationSurveys | 18 | 8 | | | | | |

Reading it:

- **The interface between groups is narrow.** Leaving identity aside, a quarter of links cross, but through 23
  tags. The typed project kinds do what the project guide says: each survey module links its own project type.
  Most of what crosses is `NetworkSurveyProjectCreated` (14), `TerminalDocumented` (12), `RouteDocumented` (9),
  `CensusSurveyProjectCreated` (9), `DirectionDocumented` (8) and the two field-researcher assignment tags (15).
- **Identity is a shared kernel.** It links nothing and is linked by 261 backlinks. As a module it is the base
  everyone imports one tag from.
- **Commands are already per domain.** Two commands of 243 emit into two groups. What their preconditions *read*
  across groups was not counted (114 preconditions, 141 filter constructions in
  `routelab:packages/commands/src/commands.ts` and `lineage.ts`; the shared folds in `lineage.ts` suggest it is
  common). R01's command probing would count it.
- **The group graph has one large cycle.** Identity, Planning and IdentificationSurveys stand alone. The other
  seven groups are one strongly connected component, closed by five pairs of opposing links. The weaker
  direction of those pairs is 8 backlinks on 7 events, and without them the group graph is acyclic (checked by
  hand on the table above):

  | Event (group) | Links | Why it is at a seam |
  |---|---|---|
  | `RouteTraceSetFromSurvey`, `DirectionTraceSetFromSurvey` (Network; `events.ts:6471`, `6499`) | `OnboardSurveyTraceMapMatched`, `OnboardSurveyPathCorrected` | A network fact whose evidence is a survey |
  | `QuestionnaireSurveyScheduled` (ProjectManagement; `4731`) | `QuestionnaireZoneCreated` | Scheduling names a zone of the questionnaire module |
  | `ArrivedAtQuestionnaireZone` (DataCollection; `5071`) | `QuestionnaireZoneCreated` | Shared field machinery reaching into one survey type |
  | `OnboardSurveyTripEnded`, `VehicleStoppedEnRoute` (OnboardSurveys; `6081`) | `VehicleDepartedWithObserverOnboard` (DataCollection; `5592`) | The shared departure sequence |
  | `VehicleFormAnswered` (FrequencySurveys; `7180`) | `VehicleEnteredQueue` (DataCollection) | The same |

  The stronger direction of the last two pairs is six backlinks from DataCollection events to
  `OnboardSurveyStarted` and `FrequencyObservationStartedForDirection`: shared field events that name the survey
  they belong to.

**What decomposition would look like.**

1. *Labels and map (R01, R02).* Nothing moves. The map above becomes a generated page and a baseline; the seven
   seam events are listed by the tool.
2. *Files (R03).* `events.ts` becomes about twelve files continuing one chain: identity; network; project
   management; planning; the shared field sequence; one per survey module; then the seam events in files that come
   after both sides (`network-from-surveys.ts` for the two trace events). `commands.ts` splits the same way with
   no ordering constraint, since registration is by value. The chain order is the only constraint, and it is the
   order the single file already has.
3. *Modules (R06, R07).* The same files become modules. Each of the five opposing pairs needs a decision. Three
   look like seam modules that import both sides (network-from-surveys; questionnaire scheduling; arrival at a
   zone). Two say that `DataCollection` is not one domain: the shared departure sequence is linked by, and links,
   two survey modules, so it is either a lower module both surveys import (and its three events that link survey
   starts move up into the surveys or into a seam), or it is merged with them. These are RouteLab's decisions; the
   point for the library is that the module form *asks* the question and the label form does not.
4. *Expected gain.* From the measurements, about half of the 7.5 s command check and a per-domain check near one
   second. For RouteLab alone that is pleasant, not necessary. It becomes necessary around twice the size, or as
   soon as a second application wants RouteLab's identity or network module as a package.

---

## 9. Recommendation

### 9.1 Stages

1. **Now, independent of the rebuild waves: the label and the map (R01), then the lint (R02).** Small, pure
   functions over data the registry already holds. They answer "is annotation enough" with evidence from the
   application's own model, and they serve every later stage.
2. **Now, in applications: one file per domain on today's API (R03, a guide).** No library change. This is where
   most of the benefit for agents is.
3. **With the command work (T32 to T35): let `.require` take a precondition of another registry (R04).** Small,
   and it removes the one obstacle found between sibling modules.
4. **With T04: add the composition fixture (R05)** so the definition style is chosen knowing its module story. If
   T04 picks a class per event, R06 changes shape (modules are files of classes, imports are ES imports) but its
   rules in 9.2 do not.
5. **After T04 and T11: `EventModule`, `use`, `mergeModules` (R06); then merged command registries (R07)** with
   T35.

If only one of stages 3 to 5 were affordable, the cheapest substitute is typed views generated from the map
(`mono-views`), for about a fifth of the check time and none of the isolation.

### 9.2 Rules that keep a module from becoming an aggregate

1. **The domain is never in the tag, the hash, a column, a key or a wire message.** Only in the definition's
   `group` label and the module that holds the `.add` call.
2. **No run-time code path may branch on the domain.** Stores, sync, placement, projector runtimes and
   authorisation read tags and backlinks. (True today; R01 adds a test that greps for it.)
3. **Merge is exact.** `mergeModules(a, b, c)` yields the same `events` map and the same schema graph as one chain
   with the same `.add` calls in any valid order. This is a law to test (R06), and it is what makes "split a
   module" and "join two modules" refactorings with no effect outside the type checker.
4. **Moving a tag is moving a call.** No tombstone, no alias, no revision. If moving it needs anything else, a
   rule above was broken.
5. **Consistency stays with commands, placement with keys.** A command may read and link across any modules it
   imports. Nothing is easier or harder to make consistent because of where a tag is defined.
6. **Imports are per tag and are checked against use.** The lint reports an imported tag that nothing links or
   reads, so the import list stays an honest picture.

### 9.3 Answers to the owner's questions, directly

- *Can this be decomposed into separate registries per domain?* Yes, as modules merged into one registry at build
  time. Not as separate registries at run time, which would bring back fixed boundaries.
- *Would that even help?* For type cost: 2 times at 300 events, 2.6 to 3.3 times at 600, and it removes the
  quadratic growth. For agents: a relevant set the compiler enforces and a faster loop. For modelling: nothing
  that labels and a map do not also give, except that an acyclic module graph forces the seam events to be
  placed on purpose.
- *Is annotation enough?* For understanding, documentation, ownership and review of coupling: yes, with the map
  and the lint, which do not exist yet. For a registry past roughly 400 tags, for reusable modules, or for
  packages per domain: no.
- *How does this sit with iterative discovery?* Labels first is the iterative order: describe events, see the
  lanes in the generated map, move labels freely, and turn lanes into modules only when a lane has stopped moving
  or the checker has become slow. Modules built under the rules in 9.2 stay as cheap to rearrange as the files
  they live in.

---

## 10. Todos

Same format as [`docs/plans/2026-12-10-rebuild-todos.md`](../plans/2026-12-10-rebuild-todos.md). IDs are `R`
(registry composition). File paths are under `packages/graph-eventstore/` unless they start with `docs/`.

### R01. The domain map

- **Goal:** one function that turns a registry (and optionally a command registry) into a description of its
  domains and the links between them, with renderers.
- **Read first:** this document, sections 6 and 8; module-map `01`, section `EventRegistry.ts`.
- **Files:** new `src/DomainMap.ts` (`domainMap(registry, options?)`, types `DomainMap`, `DomainNode`,
  `DomainEdge`; `toMermaid(map)`, `toDot(map)`, `toMarkdown(map)`); new `src/test/DomainMap.test.ts`; `index.ts`
  (export under one namespace); reads `EventRegistry.ts` (`backlinkTargets:127`, `tagsReaching:1402`) and
  `CommandBuilder.ts` (`CommandDefinition.emits:124`).
- **In scope:** per domain: tags, derived imports (foreign tags linked), derived surface (own tags linked from
  outside); edges with counts and the backlinks behind them; strongly connected components; for each cycle, the
  smallest set of backlinks whose removal breaks it (a heuristic is fine; say which); per command, the domains of
  its emitted tags. Tags with no `group` go to a domain named by an option (default `"(none)"`). A test that no
  file under `src/` outside `EventRegistry.ts` and `DomainMap.ts` reads `.group` (rule 9.2.2).
- **Out of scope:** what commands *read* (needs filter probing; do it with P03's `Footprint`, then add a
  `reads` edge kind here); any change to `EventRegistry.ts`; a web page.
- **Depends on:** nothing. **Parallel with:** everything. Coordinate with T11 (it turns `group` into an optional
  label and deletes `grade`; this todo needs the label to stay).
- **Done when:** on the library fixture and on a fixture with a deliberate two-domain cycle, the map lists the
  expected imports, surface and cycle; the three renderers are snapshot-tested; the README has one paragraph and
  one diagram generated by it.
- **Size:** S. **Risk:** low.

### R02. The domain lint and its baseline

- **Goal:** new coupling between domains is a reviewed change.
- **Read first:** this document, section 6; R01.
- **Files:** new `src/DomainLint.ts` (`checkDomainMap(map, baseline, rules?)` returning findings;
  `baselineOf(map)`; a small `vitest` helper `expectDomainMap(registry, { baselinePath })` that writes the
  baseline when asked by an environment variable); new `src/test/DomainLint.test.ts`.
- **In scope:** findings: a cross-domain link not in the baseline; a baseline entry no longer present (so the file
  shrinks too); a new cycle; optional rules as data (`{ deny: [from, to] }`, `{ surface: { HR: [tags] } }`,
  `{ everyEventLinks: { domains, tag } }`). Each finding prints the event, the backlink key and the exact line to
  add to the baseline.
- **Out of scope:** an ESLint plugin; running in an editor; reads (same as R01).
- **Depends on:** R01.
- **Done when:** tests cover each finding kind; RouteLab's `grades.test.ts` rule can be expressed as one rule
  object (stated in the changelog, migrated in RouteLab's repository).
- **Size:** S. **Risk:** low.

### R03. Guide: one file per domain on today's API

- **Goal:** applications can split a large registry and command file now, with no library change.
- **Files:** new `packages/graph-eventstore/docs/guides/registry-by-domain.md`; `examples/library-loans.ts` split
  into `examples/library/{catalog,lending,commands-lending,registry}.ts` as the worked example;
  `examples.tsconfig.json` if paths change.
- **In scope:** continuing a chain across files (`export const withLending = withCatalog.add(…)`); that the order
  of files is a valid order of tags; where seam events go; command files registering into one
  `CommandRegistry`; that this changes nothing for the type checker (cite section 4); how R01's map picks the
  order and finds the seams.
- **Out of scope:** modules (R06).
- **Depends on:** nothing; better after R01 (the guide can show the map).
- **Done when:** the split example type-checks and runs; the guide is linked from the README.
- **Size:** S. **Risk:** low.

### R04. `.require` accepts a requirement of another registry

- **Goal:** a rule defined by the domain that owns the tags can be used by a command of another domain.
- **Read first:** this document, section 3.2 (the refused case); module-map `02`, sections `CommandBuilder.ts`,
  `DomainPrecondition.ts`, `CmdRegistry.ts`.
- **Files:** `src/CommandBuilder.ts` (the two `require` overloads above line 411 and the implementation at
  411-435), `src/CmdRegistry.ts` (`BoundPrecondition`, `AnyBoundPrecondition`, `CombinedContext:163-171`),
  `src/test/CommandBuilder.test.ts`.
- **In scope:** `require` takes `PreconditionDescription<I, AnyRegistry, F>`; the materialised context it adds to
  the handler is typed by the *precondition's* registry, not the command's; a type test with two registries that
  share one tag by reference and differ otherwise.
- **Out of scope:** checking that the precondition's tags exist in the store's registry at run time (R07 does it
  at merge).
- **Depends on:** nothing hard; fold into T32–T35 if they are in flight (same lines).
- **Done when:** the refused case in the harness document's shipping example compiles as a test in the
  repository; no existing test changes.
- **Size:** S. **Risk:** medium (the overloads are delicate; the comment at `CommandBuilder.ts:399-410` explains
  why the implementation is typed loosely).

### R05. Composition in the type-cost benchmark

- **Goal:** T04's choice of definition style is made with its module story measured.
- **Read first:** [`composable-registries/type-cost-harness.md`](composable-registries/type-cost-harness.md); T04.
- **Files:** `bench/types/` (T04's folder): add `compose.ts` and the generator from the harness document as the
  `composition` fixture; extend `RESULTS.md`.
- **In scope:** for each definition style T04 measures (chained, object literal, class per event): whole-program
  and one-domain check time at 100, 300 and 600 events as one registry and as modules with per-tag imports, with
  realistic payloads (a generator scaling the synthetic shipping model to RouteLab's size; RouteLab's registry stays out of the repository, DR-17) and revisions, not one three-field struct (finding B-16);
  the features the target API adds: a multi-tag leaf over 5 tags with its common narrowing, a relation with a
  two-hop leg, a `Path` of depth 4, horizon-aware ghosts; a budget (under 2× the baseline per command file) and,
  for each feature that exceeds it, the fallback (runtime-checked instead of typed); the
  merge step alone; declaration emit size and time for one module and for the merged registry; one commutativity
  rule and one lineage filter across an import; the parametrised module of section 3.3; a domain graph with a
  cycle resolved by a seam module.
- **Out of scope:** changing `EventRegistry.ts`.
- **Depends on:** T04 (same folder; can be done in the same pull request).
- **Done when:** `RESULTS.md` has the table per style and says which style R06 should be built on.
- **Size:** M. **Risk:** low.

### R06. `EventModule`, `use`, `mergeModules`

- **Goal:** domains defined in separate files or packages, typed by their own and imported tags, merged into one
  registry that is indistinguishable from a chained one.
- **Read first:** this document, sections 3.2, 4.3 and 9.2; the prototype in the harness document; module-map
  `01`.
- **Files:** new `src/EventModule.ts`; `src/EventRegistry.ts` (only if the definition style from T04 requires a
  shared `define` helper; otherwise untouched); new `src/test/EventModule.test.ts` and a type-test file;
  `index.ts`; `src/DomainMap.ts` (accept modules and compare declared imports with derived ones);
  `docs/guides/registry-by-domain.md` (second half).
- **In scope:** `defineModule(groups, ...imports)`; `module.add`, `revisePayload`, `addBacklink`, `addRules`,
  `deprecate` restricted to own tags (targets and `supersededBy` may be imported tags); `use(module, tags)`;
  `module.registry`; `mergeModules(...modules)` returning a sealed registry whose type is the intersection of own
  parts; run-time refusals: a tag defined by two modules, an import of a tag the named module does not own, a
  module merged without a module it imports from, an imported definition that is not the same object as the
  owner's. Laws as tests: merge equals chain (same `events` keys and definitions, same schema-graph edges) for
  the library fixture split two ways; merge is independent of argument order; golden hashes unchanged.
  A lint finding in `DomainLint.ts` for an import nothing uses.
- **Out of scope:** ports; prefixes; per-module fingerprints; loading a subset of modules in a service (see
  "later").
- **Depends on:** T04 and R05 (style and numbers), T11 (duplicate-tag refusal, real `seal`), T17 (the registry is
  pure definitions). **Parallel with:** R07 once the type of `module.registry` is fixed.
- **Done when:** the split library example runs on all four stores through the conformance suite with the merged
  registry; the type tests reproduce the table in section 3.2; the benchmark from R05 is re-run on the real
  implementation and is within 20% of the prototype.
- **Size:** M. **Risk:** medium (type-level; the measured prototype lowers it).

### R07. Merging command registries

- **Goal:** each domain defines its commands against its module; the application gets one command registry.
- **Read first:** T35; this document, section 3.2 (what is already assignable).
- **Files:** `src/CommandRegistry.ts` (T35's rename of `CmdRegistry.ts`); `src/test/CommandRegistry.test.ts`.
- **In scope:** `CommandRegistry.merge(eventRegistry, ...commandRegistries)`: checks at run time that every tag a
  command emits and every tag its declared reads name is in `eventRegistry`, and that command names are unique;
  its type is the union of the members' command types (as `RpcGroup.merge`), not an intersection. `DomainMap`
  gains commands per module.
- **Out of scope:** generated surfaces; authorisation.
- **Depends on:** T35, R04, R06.
- **Done when:** the split library example registers commands from two modules and runs them through one registry;
  a type test shows the merged registry's command names as a union.
- **Size:** S. **Risk:** low.

### Order

```mermaid
flowchart LR
  R01 --> R02
  R01 -.-> R03
  T04 --> R05 --> R06
  T11 --> R06
  T17 --> R06
  R04 --> R07
  R06 --> R07
  T35 --> R07
```

R01, R02, R03 and R04 can start today.

### Later, not proposed now

- **Reads in the map:** `reads` edges from probing command filters, shared with the placement document's
  `Footprint` (P03).
- **Per-module fingerprints** for the sync handshake and for review (section 3.5).
- **A service that loads a subset of modules** over a shared store: needs T24 (unknown tags handled alike on every
  store) and a closure check (section 3.7).
- **Typed views generated from the map** (`mono-views`), only if R06 is postponed.
- **A domain's public surface as queries** rather than tags, once the query registry exists (evaluation stage 2).

---

## 11. Open questions for the owner

> **Decided 2026-12-11** (questions 1–3, and "requirements" for invariants): see
> [`../decisions/2026-12-domains-and-vocabulary.md`](../decisions/2026-12-domains-and-vocabulary.md). Question 4 stays open.

1. **Keep `group` or rename it `domain`?** T11 already makes it an optional label. R01 works with either name.
   Renaming is free now and awkward after publication.
2. **Should a module be able to hide tags** (an `internal` mark that `use` refuses)? The proposal says no for now:
   the derived surface in the map shows what is used, and a hidden tag is a boundary that resists moving. A lint
   rule (`surface`) gives the same control without a type-level concept.
3. **Is an acyclic module graph acceptable as a hard rule?** It is forced by how values are imported. The
   alternative, modules that may refer to each other by tag name without importing the definition, gives up the
   typed paths and lineage across the link, which is the reason to have typed backlinks.
4. **RouteLab's `DataCollection` group** is in three of the five opposing pairs (section 8). Whether it is a lower
   module, several, or part of the surveys is a modelling question the map will keep raising.
