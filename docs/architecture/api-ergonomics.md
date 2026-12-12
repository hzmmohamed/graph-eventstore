# API ergonomics: a public API that reads like the domain

**Status:** accepted (2026-12-12): the owner took all nine recommendations of section 9, recorded as DR-65 to DR-73 in [`../decisions/2026-12-api-ergonomics.md`](../decisions/2026-12-api-ergonomics.md) and carried out by the todos AE01–AE11 (pull requests PR100–PR112, [`../plans/threads/0.1/`](../plans/threads/0.1/README.md)) before 0.1, AE12–AE14 after. A design study (2026-12-12). It changes no library source. Every "after" in
it is implemented as a thin layer over today's public API in [`api-ergonomics/`](api-ergonomics/README.md), where
it type-checks with tsgo 7.0.0-dev.20260707.2 and tsc 5.9.3 against Effect 4.2.1 and runs: the company example,
rewritten, runs the demo's day to the same event ids as today's, and passes `Verify.model`.

Read against `main` at `37365a9`: the API reports (`api/*.api.md`), the package entry points, `examples/company/`,
the docs site, [`target-api.md`](target-api.md) and [`../decisions/`](../decisions/README.md).

## Summary

The API is sound and its concepts are few: events with backlinks, queries, requirements, commands, rules, a model.
What makes it read mechanically is not the concepts but how a definition is spelled. Three things account for most
of it in `examples/company/src/Company.ts` (433 lines):

1. **The same thing is said in several places.** A domain is repeated on each of its events. A command is listed
   three times (its definition, `.add(…)` on the command registry, its name in `commandNames`). A requirement has a
   name, a description, an error name and a message. A lineage filter names the ancestor's tag although the id
   already carries it.
2. **Half the commands decide nothing.** Four of the example's eight commands copy their input into one event.
   Each takes five to fifteen lines and needs a verb invented for it.
3. **What is required is not visible.** `identity` is optional in the type and required by a lint that throws at
   `seal()`; `backlinks: {}` is required although it says nothing; a query's description hides in a schema
   annotation.

The recommended shape removes all three. The rewritten example is 359 lines, about 60 of them comments quoting
what each part was, and a model written this way type-checks 2.5 times faster at 100 events and 9 times faster at
600 (section 5.6).

### The proposals, ranked

Ranked by what a reader gains for what it costs. "0.1" means before the release, because the name or the shape
freezes with it; "later" means additive, so it can follow. Sizes are the plan's (S: under a day, M: one to two
days, L: three or more).

| # | Proposal | Owner's item | When | Size | Section |
|---|---|---|---|---|---|
| P1 | The registry as one literal grouped by domain: `Registry.define({ Org: { DepotOpened: {…} } })` | 2, 5 | 0.1 | L | [2](#2-the-registry) |
| P2 | Commands derived from a fact: `Command.record("CourierOnboarded", { offline: true })` | 3 | 0.1 | M | [3](#3-commands-for-plain-facts) |
| P3 | A command as one definition: `Command.make(name, { description, offline, input, requires, emits, handle })` | 1, 5 | 0.1 | L | [1.2](#12-commands) |
| P4 | Requirements named once, bound by value: `Requirement.make(name, { over, holds, otherwise })`, `requires: (input) => [R.for({…})]` | 1 | 0.1 | M | [1.3](#13-requirements) |
| P5 | Filters as a sentence, with a checked path: `Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" })` | 1 | 0.1 | M | [1.4](#14-filters-and-queries) |
| P6 | What makes two recordings one fact is required and checked in the type: `oneFactPer: ["ref"]` | 2 | 0.1 | S | [2.4](#24-identity-required-and-in-words) |
| P7 | The model takes lists; the Api exposes by value | 1, 5 | 0.1 | S | [1.5](#15-the-model-and-the-api) |
| P8 | `Commands.run(command, input)` beside `Queries.run(query, params)`; one `ids` in a result | 6 | 0.1 | M | [6](#6-what-else-a-first-time-reader-trips-on) |
| P9 | Words that match the report and the vocabulary: `underMerge: "holds"`, `agree`, `input` | 1, 6 | 0.1 | S | [1.6](#16-rules), [6](#6-what-else-a-first-time-reader-trips-on) |
| P10 | The root entry point holds what a model author uses; the store contract moves to `graph-eventstore/store` | 5 | 0.1 | M | [5.5](#55-entry-points) |
| P11 | A handler reads the answers its requirements were checked against (`{ answers }`) | 4 | later | S | [4](#4-zooming-in-on-composite-facts) |
| P12 | A backlink added later is required of new events and absent on old ones | 4 | later (0.2) | L | [4.4](#44-what-the-library-lacks-for-it) |
| P13 | `Verify`: named budgets, and each check callable on its own | 5 | later | M | [5.4](#54-verify) |
| P14 | Repair the type-cost benchmark, and add the command and model shapes to it | 5 | 0.1 | S | [5.7](#57-the-benchmark-itself) |

The todos are in [section 8](#8-todos), the decisions for the owner in [section 9](#9-decisions-for-the-owner).

### How it was checked

`bash docs/architecture/api-ergonomics/check.sh` (after `pnpm build`) copies the folder into a temporary directory
laid out like `examples/company` and runs:

- **Types**, with tsgo and tsc 5.9: the layer (`sketch.ts`), the rewritten example (`Company.ts`, `Checks.ts`),
  the zoom-in example (`zoom.ts`), 16 mistakes that must not compile and 10 types that must be inferred
  (`probes.ts`), and the three ways of binding a requirement (`infer.ts`).
- **Tests** (10, vitest): the registry built by `define` has the fingerprint of today's; the demo's day
  (`examples/company/src/Day.ts`) gives the same twelve event ids, the same refusal and the same answers on both
  models; a derived command appears in the OpenAPI document and the MCP toolkit under its tag; `Verify.model`
  passes on the rewritten model and finds the same merge counterexample on the one with the demo's mistake;
  zooming in keeps a stored onboarding's id and the caller's input.
- **Type cost** (`check.sh bench`): section 5.6.

What the layer cannot show is named where it applies: P12 needs the library, and P8's result rename and P10 are
not sketched.

---

## 1. Reads like English

Each subsection quotes today's code, then the proposed code, then the sentence the proposed code reads as.

### 1.1 Events

Covered in [section 2](#2-the-registry), where the trade-off the owner raised is.

### 1.2 Commands

Before (`examples/company/src/Company.ts:261`):

```ts
export const AssignPackage = Command.make("AssignPackage", { offline: false })
	.withInput(
		S.Struct({
			package: eventIdSchema(company, "PackageRegistered"),
			courier: eventIdSchema(company, "CourierOnboarded"),
		}).annotate({ description: "Assigns a package to a courier; refused if it is assigned already." })
	)
	.emits(["PackageAssigned"])
	.require("unassigned", PackageIsUnassigned, (input) => ({ pkg: input.package }))
	.handler(({ payload }, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: payload.package, courier: payload.courier },
		})
	)
	.build()
```

What reads mechanically:

- **`.withInput(…)` then `({ payload })`.** The handler's `payload` is the command's input
  (`packages/graph-eventstore/src/CommandBuilder.ts:416`), and an event also has a `payload`, so
  `payload: { name: payload.name }` (`Company.ts:248`) uses one word for two things.
- **The description is an annotation on the input schema** (`packages/graph-eventstore-api/src/Http.ts:26`). It is
  the OpenAPI operation's description and the MCP tool's, and nothing says it is expected.
- **`eventIdSchema(company, "PackageRegistered")`** repeats the registry the kit was made from, next to
  `Id("PackageRegistered")` in queries (`Company.ts:90`), which looks nothing up
  (`packages/graph-eventstore/src/StoreSchemas.ts:40`, `Query.ts:112`).
- **`"unassigned"`** is a key the handler could read the requirement's events under. No handler in the example
  does.
- **The order of the chain is a rule of its own:** `.require`, `.query` and `.uses` before `.handler`, enforced by
  a type state and again at run time (`CommandBuilder.ts:583`), then `.build()`.
- **`{ offline: false }`** is a second positional argument whose meaning needs the doc comment
  (`CommandBuilder.ts:1485`).

After (`api-ergonomics/Company.ts`):

```ts
export const AssignPackage = Command.make("AssignPackage", {
	description: "Assigns a package to a courier; refused if it is assigned already.",
	offline: false,
	input: { package: Id.existing("PackageRegistered"), courier: Id.existing("CourierOnboarded") },
	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
	emits: ["PackageAssigned"],
	handle: (input, chain) =>
		chain.add("assignment", {
			tag: "PackageAssigned",
			payload: {},
			backlinks: { package: input.package, courier: input.courier },
		}),
})
```

It reads: *AssignPackage, online only, takes a package and a courier that exist, requires that the package is
unassigned, emits PackageAssigned, and handles its input by adding the assignment.*

- **Required:** `description`, `offline`, `input`, `emits`, `handle`. **Optional:** `requires` (default: none).
  Leaving a required one out does not compile (`probes.ts`).
- `input` is plain fields; the library makes the struct. `Id("Tag")` is a typed id; `Id.existing("Tag")` is one
  that decodes only if the store holds an event of that tag. Both come from the kit, so neither names the registry.
- `handle` receives the input as `input`. It returns the chain, or an Effect of it when it reads a service; the
  service then joins what running the command needs, as `.uses(Courier)` declares today:

  ```ts
  // was (Company.ts:305): .uses(Courier).handlerEffect(({ payload }, chain) => Effect.map(Effect.service(Courier), …))
  handle: (input, chain) =>
  	Effect.map(Effect.service(Courier), (courier) =>
  		chain.add("scan", { tag: "PackageScanned", payload: { at: input.at, by: courier.name }, backlinks: { … } })),
  ```

- The handler still may append only the tags in `emits` (a tag outside them does not compile; `probes.ts`), and
  the command's refusals are still in its type (`ErrorsOf<…, "AssignPackage">` is `"PackageAlreadyAssigned"`).
- Not changed: `chain.add(name, { tag, payload, backlinks })`. A flatter `add` (payload fields and backlinks in one
  record) was considered and rejected: it hides which values are parents, and a parent is what the store checks.

**Cost.** Migration: every command, mechanically (the example's eight; RouteLab's are not in this repository).
Type complexity: lower. `CommandBuilder` has ten type parameters and a type state; the function has six and no
state. `reply`, `retryOnConflict`, `limits`, `.query` and `.queryById` become optional fields; they are not in the
sketch, and `reply` keeps today's conditional return type (`HandlerOutput`, `CommandBuilder.ts:449`). Compile time:
section 5.6. **0.1:** it replaces `withInput`, `emits`, `require`, `handler`, `handlerEffect`, `uses` and `build`,
all public names.

### 1.3 Requirements

Before (`Company.ts:200`):

```ts
export const PackageIsUnassigned = Requirement.make(
	{
		name: "Package is unassigned",
		description: "The package has no assignment yet.",
		errorTypeName: "PackageAlreadyAssigned",
		defaultMessage: "This package is already assigned to a courier.",
	},
	{ over: CurrentAssignment, holds: (assignments) => assignments.length === 0 }
)
```

Four strings, two of them saying the same thing as the constant's name, and two objects whose roles the reader has
to learn (`packages/graph-eventstore/src/CommandRegistry.ts:25`).

After:

```ts
export const PackageIsUnassigned = Requirement.make("PackageIsUnassigned", {
	over: CurrentAssignment,
	holds: (assignments) => assignments.length === 0,
	otherwise: refuse("PackageAlreadyAssigned", "This package is already assigned to a courier."),
})
```

It reads: *PackageIsUnassigned, over CurrentAssignment, holds when there are no assignments; otherwise refuse with
PackageAlreadyAssigned.* **Required:** `over`, `holds`, `otherwise`. **Optional:** `description` (default: the
name). This is close to what `target-api.md` §4 sketched (`Requirement.make("DeviceStillHeld", { over, holds,
fails })`); `otherwise` keeps the error name a literal, so it stays in the command's type.

**Binding it to a command.** Today: `.require("unassigned", PackageIsUnassigned, (input) => ({ pkg: input.package
}))`. Three shapes were tried (`infer.ts`):

| Shape | Infers? | Reads |
|---|---|---|
| `requires: [PackageIsUnassigned.for((input) => ({ pkg: input.package }))]` | **No.** The lambda sits inside a generic call, and TypeScript does not carry the command's input into it: `input` is `unknown` (tsgo and tsc 5.9) | well |
| `requires: [[PackageIsUnassigned, (input) => ({ pkg: input.package })]]` | yes | as a pair, not a sentence |
| `requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })]` | yes; a parameter of the wrong tag, or a misspelt input field, does not compile | well |

The third is recommended. Its one cost: the list is produced by a function, while the library needs it once at
definition time (the Api documents a command's refusals, and `Verify` reports its declared outcomes). The layer
calls `requires` once with a stand-in input to read the names, and at run time refuses a list that differs from
it. So the rule is "the list is the same for every input; only the parameters differ", checked at run time, not
by the type. If that rule is unwelcome, the second shape has no such rule.

**Cost.** Migration: every requirement and every `.require`. Type complexity: lower (`Requirement.Builder`'s
`.input().filters().validate()` form stays for requirements that are not over a query; it is not in the example).
**0.1.**

### 1.4 Filters and queries

Before (`Company.ts:97`):

```ts
export const Scans = Query.make("Scans", {
	params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "A package's scans, in order." }),
	sources: ({ pkg }) =>
		Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})
```

- `{ tracesTo: { PackageRegistered: { ids: [pkg], via: "assignment.package" } } }` is three levels of braces for
  "that trace to this package". The key `PackageRegistered` repeats what the id's type says, and the path
  determines it too (`packages/graph-eventstore/src/LineageEventFilter.ts:42`).
- `via` is a plain `string`. A misspelt path compiles; it throws when the filter is built, which is when the query
  first runs or when `Model.make` probes it (`LineageEventFilter.ts:167`).
- The description is again an annotation, here on the parameters.

After:

```ts
export const Scans = Query.make("Scans", {
	description: "A package's scans, in order.",
	params: { pkg: Id("PackageRegistered") },
	sources: ({ pkg }) => Filter.tag("PackageScanned").tracesTo(pkg, { via: "assignment.package" }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})
```

It reads: *Scans: the PackageScanned events that trace to the package via assignment.package, as a list.*

- `.tracesTo(ancestor, { via })`: the ancestor's tag is the id's own. `via` is typed as the paths that lead from
  the leaf's tag to that tag, so the editor completes it and `"assignment.pakage"` or a path to another tag does
  not compile (`probes.ts`). This keeps DR-06's syntax and what `target-api.md` §2 sketched.
- `.only(id, …)` for "exactly these events" (was `Filter.tag("PackageRegistered", { ids: [pkg] })`,
  `Company.ts:118`), and `.where({ name })` for payload equality (today a JSON Logic expression under `payload`,
  e.g. `{ "==": [{ var: "name" }, name] }`); the JSON Logic form stays for anything else.
- **Required:** `description`, `params` (plain fields, `{}` for none), `sources`, `fold`. **Optional:** `bound`
  (`Model.make` warns without it, as today).

`sources`, `fold` and `bound` keep their names: "a query has sources and a fold" is the sentence
[`queries.md`](queries.md) is built on.

Two things the sketch found:

- Today's leaf has a data field named `tracesTo`. A method of that name on the leaf object replaced the field, and
  the filter silently matched every event of the tag: the day's second assignment was refused. The sketch
  therefore wraps the leaf; in the library the leaf's field is renamed (`lineage`) or the methods live on the
  kit's builder. Either way the test that caught it (`day.test.ts`) should exist in the library.
- Path-free lineage (`anyRole`, DR-06) needs the tag written, since no path gives it:
  `.tracesTo(account, { anyRole: "AccountOpened" })`. Not sketched.

**Cost.** Migration: every filter with lineage (eleven in the example). Type complexity: one recursive type,
`PathsTo`, depth 6 like today's `PathBuilder`; the repository's benchmark measured a depth-4 path type at
1.01–1.10× a command file (`bench/types/RESULTS.md`, the `PathRef` row). **0.1:** `Filter.tag`'s options are
public.

### 1.5 The model and the Api

Before (`Company.ts:391`):

```ts
export const makeCommands = (openCase: typeof OpenCase = OpenCase) =>
	new CommandRegistry(company).add(OpenDepot).add(OnboardCourier).add(RegisterPackage) // …five more
export const Company = Model.make("Company", { registry: company, commands: makeCommands(), queries: [...queries], rules: [ … ] })
export const commandNames = ["OpenDepot", "OnboardCourier", /* …six more */] as const
export const queryNames = ["CurrentAssignment", "Scans", /* …four more */] as const
export const CompanyApi = Api.make(Company, { expose: { commands: [...commandNames], queries: [...queryNames] } })
```

Each command appears three times and each query twice. Reaching a command afterwards is
`Company.commands.commands.OpenDepot` (`packages/graph-eventstore/src/CommandRegistry.ts:232`).

After:

```ts
export const commands = [DepotOpened, CourierOnboarded, PackageRegistered, AssignPackage, ShiftStarted, ScanPackage, OpenCase, ResolveCase] as const
export const queries = [CurrentAssignment, Scans, PackageTimeline, CasesAboutScan, CasesByDepot, CaseResolution] as const
export const Company = Model.make("Company", { events, commands, queries, rules: [ … ] })
export const CompanyApi = Api.make(Company, { expose: { commands, queries } })   // by value; the sketch passes namesOf(commands)
```

`Model.make` builds the command registry from the list; its type is a flat mapped type over the list
(`{ [D in Cs[number] as D["name"]]: D }`), so `InputOf<typeof Company.commands, "AssignPackage">` works as today.
`expose` still names everything (DR-10: nothing is exposed by default), by value, as `target-api.md` §8 has it.

**Cost.** Migration: S. A duplicate command name becomes a run-time error at `Model.make` (today `.add` refuses it
in the type); `Model.make` already refuses duplicate query and rule names that way. **0.1** for `events:` (was
`registry:`) and the list; exposure by value is additive.

### 1.6 Rules

Before (`Company.ts:360`): `merge: "coordinated"` and `merge: "required"`
(`packages/graph-eventstore/src/Rule.ts:45`). A reader has to learn that "required" means "must hold when replicas
merge" and "coordinated" means "is allowed not to, because the commands that break it are online only". The report
`Verify` prints already has words for both: "holds under merge" and "needs coordination"
(`docs-site/side-by-side.md`, the report).

After:

```ts
export const OneAssignmentPerPackage = Rule.always("OneAssignmentPerPackage", {
	over: CurrentAssignment,
	forEach: "PackageRegistered",
	holds: (assignments) => assignments.length <= 1,
	underMerge: "needsCoordination",
})
```

It reads: *OneAssignmentPerPackage: always, over CurrentAssignment for each PackageRegistered, there is at most one
assignment; under merge it needs coordination.* The rest of a rule already reads well and is unchanged.

**Cost.** A rename of one field and two values. **0.1.**

---

## 2. The registry

Before (`Company.ts:23`):

```ts
export const company = new EventRegistry()
	.add("DepotOpened", {
		identity: { key: ["name"] },
		domain: "Org",
		payload: S.Struct({ name: S.String, city: S.String }),
		backlinks: {},
	})
	.add("CourierOnboarded", {
		identity: { key: ["name"] },
		domain: "Org",
		payload: S.Struct({ name: S.String }),
		backlinks: { depot: "DepotOpened" },
	})
	// …six more
	.seal()
```

### 2.1 Direction A: inline options, annotated

Today's `.add`, with what each option really is (`packages/graph-eventstore/src/EventRegistry.ts:341`):

```ts
.add("PackageAssigned", {
	payload: S.Struct({}),          // REQUIRED, even when empty
	backlinks: {                    // REQUIRED, even when empty (`backlinks: {}` for a root event)
		package: "PackageRegistered",
		courier: "CourierOnboarded",
	},
	identity: { key: ["package", "courier"] },
	                                // optional in the type; default "content".
	                                // REQUIRED in practice: `seal()` throws for a tag that keeps "content" and
	                                // names no actor backlink (EventRegistry.ts:255, :831). All eight of the
	                                // example's events therefore set it.
	domain: "Shipping",             // optional; default: no domain. A label for the domain map and lint only.
	description: "…",               // optional; default: none
	actorBacklinks: [],             // optional; default: []. Naming one of the backlinks above as the actor's
	                                // allows "content" identity.
	commutes: (path, rule) => […],  // optional; default: none. A path agreement, checked on append.
})
```

So the reader's complaint is accurate. The type says `payload` and `backlinks` are required and the rest optional;
the truth is that `identity` is required of almost every tag, and `backlinks: {}` is required but empty of
meaning.

A cheap repair inside direction A makes the type tell the truth: `identity` required (as P6), `backlinks`
optional. It leaves the domain scattered.

### 2.2 Direction B: amend the registry after definition

```ts
export const company = new EventRegistry()
	.add("DepotOpened", { … })   // no domain here
	// …
	.domains({
		Org: ["DepotOpened", "CourierOnboarded"],
		Shipping: ["PackageRegistered", "PackageAssigned", "ShiftStarted", "PackageScanned"],
		Cases: ["CaseOpened", "CaseResolved"],
	})
```

The worry was that a call like this can miss an event. It need not: typed as one record over all the tags, a tag
left out does not compile, and the error names it (`domains` in `sketch.ts`; the probe leaves out `CaseResolved`
and gets `"tags with no domain": "CaseResolved"`). A tag listed twice can be refused the same way (not sketched).

What B cannot fix: an event is then defined in two places. Reading `PackageScanned` means finding its `.add` and
then its line in `.domains`; adding an event means editing both, and the second edit is far from the first. An
`.identity({ … })` call of the same kind would make it three places.

### 2.3 Direction C: one literal, grouped by domain (recommended)

```ts
export const events = Registry.define({
	Org: {
		DepotOpened: {
			payload: { name: S.String, city: S.String },
			oneFactPer: ["name"],
		},
		CourierOnboarded: {
			payload: { name: S.String },
			backlinks: { depot: "DepotOpened" },
			oneFactPer: ["name"],
		},
	},
	Shipping: {
		PackageRegistered: { payload: { ref: S.String }, oneFactPer: ["ref"] },
		PackageAssigned: {
			payload: {},
			backlinks: { package: "PackageRegistered", courier: "CourierOnboarded" },
			oneFactPer: ["package", "courier"],
		},
		// …
	},
	Cases: { /* … */ },
})
```

- **The domain is where the event is written.** It cannot be forgotten, cannot be misspelt on one event out of
  six, and cannot miss an event, because there is no second list.
- **Required per event:** `payload` (plain fields, `{}` for none) and `oneFactPer`. **Optional:** `backlinks`
  (default: none, a root event), `actor` (default: none), `description` (default: the tag).
- **Checked in the type** (`probes.ts`): a backlink names a tag of some domain; an `actor` names one of the event's
  own backlinks; a `oneFactPer` key names one of the event's own payload fields or backlinks; `"content"` needs an
  `actor`. Today the last two are run-time errors at `.add` and `.seal()`.
- **No `.seal()`.** Sealing exists to stop `.add` after the fact; without `.add` there is nothing to stop.
  `define` returns today's sealed registry type, so stores, chains, filters and the kit take it unchanged. The
  registry it builds has the fingerprint of today's (`day.test.ts`).

It is the shape the repository's own benchmark recommended for other reasons (`bench/types/RESULTS.md`: "Build R06
on the object-literal style"), and it is the first half of `target-api.md` §1: a domain's block moves to its own
file as `Domain.define("Org", { … })` when modules (R06) land, and `Registry.define` becomes
`Registry.merge(org, shipping, cases)`. Nothing in the block changes.

**What it costs.**

- **Order is no longer checked by the type.** With `.add`, a backlink can only name a tag added before it, so the
  backlink graph is acyclic by construction. In a literal any tag can name any other, so a cycle is found when
  `define` runs (it throws, naming the cycle), which is at module load: the first test, or the first start.
- **Evolution is a second step.** `revisePayload`, `addBacklink` (with its `migrate`), `deprecate` and path
  agreements are typed by the finished registry, so they follow the literal:
  `Registry.define({ … }).deprecate("X", { … })`. The benchmark found the same for path agreements. Section 4
  proposes how an added backlink is written inside the literal.
- **Optional backlinks** need a marker in place of today's `opt` callback: `backlinks: { mentor:
  optional("CourierOnboarded") }`. Not sketched.
- **Migration:** every registry (L for RouteLab's 600 tags; mechanical, and scriptable from `registry.events`).
- **Type complexity:** one mapped type over the literal instead of an intersection grown by each `.add`.
- **Compile time:** lower; section 5.6.

### 2.4 Identity, required and in words

Before: `identity: { key: ["package", "courier"] }`, the most repeated line of the example, and the one whose
meaning needs `docs/spec/event-id.md` §5.

After: `oneFactPer: ["package", "courier"]`. It reads: *PackageAssigned: one fact per package and courier.* The
four modes keep the spec's words:

| `oneFactPer` | Means | Today |
|---|---|---|
| `["ref"]`, `["package", "courier"]` | these payload fields and backlinks make two recordings one fact | `identity: { key: [...] }` |
| `"occurrence"` | each recording is its own event | `identity: "occurrence"` |
| `"content"` | the whole content; only with an `actor` backlink | `identity` left out, with `actorBacklinks` |
| `"content-per-run"` | as `"content"`, for a tag with a personal field | `identity: "content-per-run"` |

It is required, so the choice DR-05 asks every tag to make is visible on every tag and no lint is needed for it.

The name is a separate decision from the requiredness. Keeping the spec's word (`identity: ["ref"]`, required) is
the smaller change and keeps one term across the spec and the code. `oneFactPer` reads better and says what the
slot is for. Recommended: `oneFactPer`, with "identity mode" staying the spec's name for the concept.

**Cost.** S on top of P1. `docs/spec/event-id.md` and `target-api.md` §1 gain one sentence. **0.1.**

### 2.5 Evaluation

| | A: inline (today, repaired) | B: amend after | C: literal by domain |
|---|---|---|---|
| Required against optional is visible | yes, once `identity` is required | no better than A | yes |
| The domain is said once | no (once per event) | yes | yes |
| An event is defined in one place | yes | **no** (two or three) | yes |
| An event can miss its domain | yes (it is optional) | no (type error) | no (by construction) |
| A wrong identity key | run-time error | run-time error | type error |
| A backlink cycle | impossible (order) | impossible (order) | run-time error at `define` |
| Check time, 600 events, registry alone | 2.5 s | 2.5 s | 0.4 s |
| Path to domain modules (R06) | rewrite | rewrite | move a block to a file |
| Migration | none or S | S | L |

**Recommendation: C.** Agents write most of the code, so the L of migration matters less than what C buys when
reading: one place per event, and mistakes caught where they are made. B solves the scattering by creating a worse
problem. If C is rejected, take A with the repair (P6), not B.

---

## 3. Commands for plain facts

Before (`Company.ts:240`), for a courier onboarded in another system:

```ts
export const OnboardCourier = Command.make("OnboardCourier", { offline: true })
	.withInput(
		S.Struct({ depot: eventIdSchema(company, "DepotOpened"), name: S.String }).annotate({
			description: "Onboards a courier at a depot.",
		})
	)
	.emits(["CourierOnboarded"])
	.handler(({ payload }, chain) =>
		chain.add("courier", { tag: "CourierOnboarded", payload: { name: payload.name }, backlinks: { depot: payload.depot } })
	)
	.build()
```

Everything in it follows from the event: the input is the payload and the backlinks, the handler copies one into
the other, and the name is a verb made up because a command needs one. `OpenDepot`, `RegisterPackage` and
`StartShift` are the same (`Company.ts:234`, `:252`, `:279`): four of eight commands, 38 lines.

After:

```ts
export const DepotOpened = Command.record("DepotOpened", { offline: true })             // input: { name, city }
export const CourierOnboarded = Command.record("CourierOnboarded", { offline: true })   // input: { name, depot }
export const PackageRegistered = Command.record("PackageRegistered", { offline: true }) // input: { ref }
export const ShiftStarted = Command.record("ShiftStarted", { offline: true })           // input: { day, everySeconds, courier }
```

**What it is.** A command, of today's `CommandDefinition` type, so the model, the Api, `Verify` and `Story` take
it with no change (the rewritten model passes `Verify.model` with four of them; `day.test.ts`).

**Its name is the tag.** No verb is invented. `RecordOnboarded` and `MarkOnboarded` read oddly because they
describe the mechanism; the tag describes what will be true. In a list of commands the tense then tells a reader
which calls decide (`AssignPackage`) and which only record (`CourierOnboarded`).

**Its input** is the event's payload fields and its required backlinks in one flat record, each backlink an
`Id.existing` of the backlink's tag:

| Event | Derived input |
|---|---|
| `CourierOnboarded { payload: { name }, backlinks: { depot: "DepotOpened" } }` | `{ name: string, depot: Id<"DepotOpened"> }` |
| `ShiftStarted { payload: { day, everySeconds }, backlinks: { courier } }` | `{ day, everySeconds, courier: Id<"CourierOnboarded"> }` |

For this to be unambiguous a tag's payload fields and backlink keys must not share a name. Nothing checks that
today, although `identity: { key: [...] }` already names both in one list (`EventRegistry.ts:207`); the registry
should refuse the clash (`Command.record` does in the sketch). A union backlink takes an id of any member tag; an
optional backlink is an optional field. (The sketch derives required backlinks to one tag, which is all the
example has.)

**The event it appends** is named by the tag in camel case: `result.namedIds.courierOnboarded`.

**Options.** `offline` is required, as for any command. `description` is optional and defaults to a sentence made
from the event's: with `description: "a courier's onboarding at a depot"` on the event, the command's is "Records a
courier's onboarding at a depot."

**In the generated surfaces** (as the Api makes them today from the derived definition; the OpenAPI document and
the toolkit are checked in `day.test.ts`):

| Surface | A written command | A derived command |
|---|---|---|
| RPC | procedure `AssignPackage` | procedure `CourierOnboarded` |
| HTTP | `POST /commands/AssignPackage` | `POST /commands/CourierOnboarded`, body `{ "name": "…", "depot": "b…" }` |
| OpenAPI | the operation's description | "Records a courier's onboarding at a depot." |
| MCP | tool `AssignPackage` | tool `CourierOnboarded`, the same description |
| Errors | `InvalidInput`, its requirements' refusals, `ConflictRetryExhausted` | `InvalidInput` (a `depot` the store does not hold among them) |

A separate group for facts (`POST /facts/CourierOnboarded`, a tool `record_CourierOnboarded`) was considered. It
would tell a client which calls cannot be refused by a rule. It is not recommended, because of what happens next:
the day a requirement is added, the fact either moves to `/commands` (every caller breaks) or stays under `/facts`
while refusing calls (the grouping lies). One group, where the name stays put, has neither problem.

**Upgrading it when rules appear.** Three steps, none of which changes the command's name, route, tool or input:

1. *A rule appears.* The derived command takes requirements over its own input:

   ```ts
   export const PackageAssigned = Command.record("PackageAssigned", {
   	offline: false,
   	requires: (input) => [PackageIsUnassigned.for({ pkg: input.package })],
   })
   ```

   Callers send what they sent. What changes for them is that the call can now be refused: the error joins the
   command's type, its OpenAPI responses and its tool's description.
2. *The event and the input diverge* (a value comes from the actor, a second event is appended, a backlink is
   looked up). The command is written out with `Command.make` under the same name and the same input. Section 4
   does this for `CourierOnboarded`.
3. *A better name is wanted.* That is an ordinary rename: expose both names for a release, then drop the old one.
   Not specific to derived commands, and not needed for steps 1 and 2.

**Cost.** Additive: one function over the command definition (M with tests and the registry's name-clash check).
Type complexity: one mapped type per derived command (`FactInput`), cheaper than a written command (section 5.6).
**0.1**, because the example, the demo (`examples/company/src/Day.ts` names `OnboardCourier`) and the getting-started
guide (PR98) teach whichever shape exists when they are written.

---

## 4. Zooming in on composite facts

The same courier, in a richer model: an onboarding is made of a device received, a uniform issued and an access id
issued. `api-ergonomics/zoom.ts` holds both levels; `zoom.test.ts` checks the move between them.

### 4.1 The coarse level

One fact, nothing to decide. The whole model of onboarding:

```ts
CourierOnboarded: {
	description: "a courier's onboarding at a depot",
	payload: { name: S.String },
	backlinks: { depot: "DepotOpened" },
	oneFactPer: ["name"],
},
// …
Command.record("CourierOnboarded", { offline: true })   // a caller sends { name, depot }
```

### 4.2 The zoomed-in level

"This event needs these prior facts" is said twice, because it means two things.

**In the registry: an onboarding names the facts it is made of.** The three parts are events, and the onboarding
backlinks them. A backlink is the strongest way to say "needs": the store refuses an event whose parent is missing
or of the wrong tag (contract rule 1), whoever wrote it.

```ts
DeviceReceived: { payload: { name: S.String, serial: S.String }, backlinks: { depot: "DepotOpened" }, oneFactPer: ["serial"] },
UniformIssued:  { payload: { name: S.String, size: S.String },   backlinks: { depot: "DepotOpened" }, oneFactPer: ["name", "depot"] },
AccessIdIssued: { payload: { name: S.String, badge: S.String },  backlinks: { depot: "DepotOpened" }, oneFactPer: ["badge"] },
CourierOnboarded: {
	description: "a courier's onboarding at a depot",
	payload: { name: S.String },
	backlinks: {
		depot: "DepotOpened",
		device: addedLater("DeviceReceived"),     // added when the model zoomed in
		uniform: addedLater("UniformIssued"),
		accessId: addedLater("AccessIdIssued"),
	},
	oneFactPer: ["name"],
},
```

In a model that starts zoomed in, the three are ordinary backlinks. `addedLater` is for a tag that already has
stored events: those carry none of the three, and their ids do not change, because a backlink that is absent is
not part of an id.

**In the command: an onboarding is refused until the facts are there.** Each prior fact is a query and a
requirement over it, like any other rule:

```ts
export const DevicesReceived = Query.make("DevicesReceived", {
	description: "The devices a person received at a depot.",
	params: { name: S.String, depot: Id("DepotOpened") },
	sources: ({ name, depot }) => Filter.tag("DeviceReceived").tracesTo(depot, { via: "depot" }).where({ name }),
	fold: (f) => f.list((device) => device.id),
	bound: { events: 100 },
})
export const DeviceWasReceived = Requirement.make("DeviceWasReceived", {
	over: DevicesReceived,
	holds: (devices) => devices.length > 0,
	otherwise: refuse("DeviceNotReceived", "This person has not received a device yet."),
})
// UniformWasIssued and AccessIdWasIssued likewise
```

The command keeps its name and its input. It finds the three facts in the answers its requirements were checked
against (P11), and backlinks them:

```ts
export const CourierOnboarded = Command.make("CourierOnboarded", {
	description: "Records a courier's onboarding at a depot; refused until the device, uniform and access id are there.",
	offline: false,
	input: { name: S.String, depot: Id.existing("DepotOpened") },          // what a caller sent before
	requires: (input) => [DeviceWasReceived.for(input), UniformWasIssued.for(input), AccessIdWasIssued.for(input)],
	emits: ["CourierOnboarded"],
	handle: (input, chain, { answers }) =>
		chain.add("courierOnboarded", {
			tag: "CourierOnboarded",
			payload: { name: input.name },
			backlinks: {
				depot: input.depot,
				device: answers.DeviceWasReceived.at(-1)!,   // the latest; `holds` made sure there is one
				uniform: answers.UniformWasIssued.at(-1)!,
				accessId: answers.AccessIdWasIssued.at(-1)!,
			},
		}),
})
```

`answers` is typed by the requirements (`answers.DeviceWasReceived` is the list of device ids), and it is the
answer from the snapshot the command decides on, so the device the command backlinks is one the requirement saw.
Today a handler gets the requirement's events as a stream under `filterResults.requirements.<key>.<queryName>`
(`CommandBuilder.ts:417`) and would fold them again itself.

### 4.3 Moving from one to the other

| | Coarse → zoomed in | Checked by |
|---|---|---|
| The tag `CourierOnboarded` | unchanged | |
| Ids of the onboardings already stored | unchanged; read by the zoomed model with `parents` of `{ depot }` only | `zoom.test.ts` |
| Events that backlink a courier (`PackageAssigned.courier`, `ShiftStarted.courier`) | unchanged: a courier is still its `CourierOnboarded` id | |
| The registry | three tags and three backlinks added; `Registry.evolution` reports nothing incompatible | `zoom.test.ts` |
| The command's name, route and tool | unchanged | |
| The command's input | unchanged: `{ name, depot }` | `zoom.test.ts` |
| What a caller can get back | three new refusals (`DeviceNotReceived`, `UniformNotIssued`, `AccessIdNotIssued`); all that fail are reported at once | `zoom.test.ts` |
| `offline` | becomes `false`: the command now reads three queries | |
| New onboardings | backlink their three parts | `zoom.test.ts` |

The move can be made in two steps: first the requirements on the derived command (section 3, step 1), then the
backlinks and the written command.

The caller's input stays the same here because the parts can be found from it (the person's name at the depot). If
they could not be, the input would have to grow by the ids of the parts, and that is a breaking change to callers
that no API shape avoids. The design advice that follows: give the parts of a composite fact the key the composite
has.

### 4.4 What the library lacks for it

Today a backlink is added to a tag with stored events by
`.addBacklink(tag, { key, target, required, migrate })` (`EventRegistry.ts:637`). `required: true` demands that
`migrate` find the backlink in the causal past of every stored event, which is impossible here: the onboardings
recorded before have no device in their past. `required: false` makes the backlink optional for new events too, so
the type lets a handler leave it out, and only the requirement stands between the model and an onboarding without a
device. `addedLater` in the sketch is that second form (it is all a layer can do), so the sketch shows the shape
but not the guarantee.

The proposal (P12) is a third state: **required of events recorded from now on, absent on those recorded before.**
Writers must supply it (as a required backlink); readers get it as optional. It needs a design note before it is
built, because the store has to tell an old event from a malformed new one (the recorded payload revision `rev`,
DR-04, is the natural marker, so adding such a backlink would bump the tag's revision), and because a device that
is offline with the older build will still send onboardings without it (DR-20's skew rules). Later (0.2); nothing
in 0.1 blocks it.

**Cost.** P11: S, additive (the answers are already computed to check the requirement). P12: L, with a design
note first.

---

## 5. Decomposition

### 5.1 The registry

`EventRegistry` is one class of 984 lines that does five jobs: defining events (`.add`), evolving them
(`.revisePayload`, `.addBacklink`, `.deprecate`), path agreements (`commutes`, `.addRules`), the identity lint, and
sealing. With P1 they separate:

| Piece | Module | A reader needs it |
|---|---|---|
| `Registry.define(domains)` | `Registry` | always |
| `.revise`, `.addBacklink`, `.deprecate` on the defined registry | `Registry` (evolution) | when a deployed model changes |
| `.agree(tag, (path, same) => …)` (today `commutes`, `.addRules`) | `Registry` (path agreements) | rarely |
| `Registry.describe`, `fingerprint`, `evolution` | `Registry` (already there) | at deploy |
| The identity lint | gone: it is the type of `oneFactPer` | |
| `seal` | gone | |

Type safety is kept or gained (section 2.3). Today there are four things called a registry (`EventRegistry`, the
`Registry` namespace, `CommandRegistry`, the `QueryRegistry` namespace); a model author is left with one.

### 5.2 The command builder

`CommandBuilder` is 1,486 lines and ten type parameters, with a type state for "has a handler" and a run-time
check of the call order. P3 makes the definition one object; the pieces a reader meets are then the fields, each
understandable alone: `input`, `requires`, `emits`, `handle`, and behind them `reply`, `retryOnConflict`,
`limits`, `reads` (today `.query` and `.queryById`). The execution pipeline (decode, capture a context, check
requirements, run the handler, append, retry) is the other half of that file and is not public; splitting it from
the definition is an internal refactor this study does not need.

### 5.3 Queries

Already decomposed: `Query` (171 lines), `Fold` (91), `Filter` (55), `Queries.run` (102). Only the spelling of a
definition changes (P5).

### 5.4 Verify

Before (`examples/company/src/Checks.ts:51`):

```ts
export const verifyOptions = {
	setup,
	probeSetup,
	commands: { depth: 2, staleness: 1 },
	replicas: { count: 2, schedules: 4, steps: 6, seed: 1 },
	walks: { count: 8, length: 4, seed: 1 },
	orders: { histories: 4, maxEvents: 6 },
	storeLaws: { histories: 4, maxEvents: 6 },
} as const
```

`Verify.model` is one call with thirteen option groups
(`packages/graph-eventstore-testing/src/Verify.ts:111`). The checks behind it are exported, as ten namespaces under
`graph-eventstore-testing/laws` (`Explore`, `Rules`, `Replicas`, `Orders`, …), but at the engine's level: a reader
who wants only "do my rules hold on one store" has to learn the explorer.

After (P13):

```ts
Verify.model(Company, { budget: Verify.budget.small, setup, probeSetup })      // everything, as today

Verify.rules(Company, { setup })               // always, stable and sometimes rules on one store
Verify.underMerge(Company, { setup })          // the same rules when replicas decide apart and merge
Verify.orderIndependent(Company)               // each query a rule reads, over the legal orders
Verify.stores(Company, [Memory, Sqlite])       // the store laws
```

- **Named budgets** (`small`: a browser tab in about a second; `default`; `thorough`: nightly) replace thirteen
  numbers a reader cannot judge. The numbers stay available as overrides.
- **Each check on its own** returns its section of the report, with the same types. `Verify.model` is their sum.
  `target-api.md` §7 lists four of them (`orderIndependent`, `converges`, `contract`, `evolves`); today only
  `model` exists.
- The setup reads better as the commands a client would run than as a hand-built chain
  (`api-ergonomics/Checks.ts`), which needs nothing new beyond `Commands.run`.

Additive, so later. Only the budget is sketched (as a constant in `Checks.ts`).

### 5.5 Entry points

The root entry point exports 181 names (`api/graph-eventstore.api.md`; the budget in `api/budget.json` is 182). A
model author uses about twenty of them. The rest are the store contract (`EventStoreReader`, `Position`,
`RangeRead`, `Prunable`), plumbing (`isInputSlot`, `backlinkTagMismatch`, `takeWithinBudget`,
`resolveLocalOnlyTags`, `windowContains`), and type helpers (`UnwrapBacklinkTarget`, `RequiredBacklinkKeys`).
Autocomplete on the package, and the reference page generated from the report, show all 181 at one level.

Proposed (P10):

| Entry point | Holds | About |
|---|---|---|
| `graph-eventstore` | what a model is written and run with: `Registry`, `Model`, `Rule`, `Queries`, `Commands`, `Actor`, the `EventStore` service, `RequirementFailed` and the other errors a caller handles, and the types they need (`EventId`, `StoredEvent`, `CommandSuccess`, `AnswerOf`, `InputOf`) | about 40 names |
| `graph-eventstore/store` | the store contract, for store packages and for code that appends or reads directly: `EventStoreReader`, `EventStoreWriter`, `Position`, capabilities, `DraftEventChain`, filters as data, hashing, store errors | about 110 names |
| `graph-eventstore/memory` | the memory store (today) | 1 |
| `graph-eventstore/internal` | as today | 74 |

No compile-speed gain is claimed for this: a file that imports only the library and `effect` already checks in
0.32 s (`bench/types/RESULTS.md`, the floor), most of it `effect`. The gain is in reading. **0.1**, because where a
name is imported from freezes with the release; the store packages' imports change with it.

### 5.6 Type cost

The claims above were measured, on a synthetic model written both ways (`api-ergonomics/bench/`): N events in
domains of ten, two backlinks and three payload fields each; a query and a requirement for one event in four;
three commands for four events, two of them plain facts and one a command with a requirement. `tsgo
--extendedDiagnostics --singleThreaded`, the median of three runs, on a 12th Gen i7-12700H. Instantiations do not
vary between runs; check times vary by about 5%.

| | 100 events | 300 events | 600 events |
|---|---|---|---|
| **Registry alone** | | | |
| chained `.add` (today) | 112k inst, 0.07 s | 565k, 0.50 s | 1,845k, 2.5 s |
| `Registry.define` literal | 81k, 0.10 s | 122k, 0.21 s | 183k, 0.42 s |
| **The whole model** (registry, queries, requirements, commands, `Model.make`) | | | |
| today | 2,646k, 0.69 s | 21,636k, 6.2 s | 84,595k, 31.3 s |
| proposed commands, queries and model over today's chained registry | 1,010k, 0.43 s | 6,904k, 3.1 s | 25,644k, 12.9 s |
| proposed, every command written out (no `Command.record`) | 358k, 0.31 s | 1,020k, 1.5 s | 2,118k, 5.0 s |
| **proposed** | 329k, 0.28 s | 937k, 1.1 s | 1,953k, 3.5 s |

Reading it:

- **The proposed model checks 2.5× faster at 100 events, 5.5× at 300 and 9.0× at 600**, with 8, 23 and 43 times
  fewer instantiations. Today's cost grows faster than the model; the proposed one grows with it.
- **The shapes alone** (the second model row: same chained registry, proposed definitions) are worth 1.6×, 2.0×
  and 2.4× in check time. That is the object-form command, the list-built command registry and the fluent filter together;
  the comparison does not separate them.
- **The literal registry** is worth the rest, and its effect is on everything typed by it, not only on the
  registry's own file: the same definitions cost 13 times more instantiations over the chained registry than over
  the literal at 600 events. This agrees with the repository's benchmark, which found the chain 2.1 times slower
  than the literal for the whole program at 600 events with today's commands, and traced it to the registry type
  being an intersection of one member per `.add` (`bench/types/RESULTS.md`).
- **A derived command is cheaper than a written one**: 5.0 s against 3.5 s at 600 events for the same model.
- Memory is the same at 100 events (173 MB against 172) and lower after (263 against 280 at 300, 399 against 465
  at 600).

Limits: one synthetic model, simpler than the repository's (no revisions, no path agreements, no unions, no
modules); the layer's types stand in for the library's, which would be the same types without the wrapping. The
slope is the finding, not any one figure.

### 5.7 The benchmark itself

`pnpm bench:types` (PR10's bench) could not be used for this comparison. At `37365a9`, `node
packages/graph-eventstore/bench/types/run.mjs --quick` completes and writes its tables, but the fixtures it
measures no longer compile, in all six style and form combinations: `compose.ts` imports `CommutesOption`, which
`EventRegistry.ts` no longer exports; the generated command files call `chain.addWithRef`, which is gone; a
`LineageEventFilter` is no longer assignable where the generated code passes it. `RESULTS.md` notes this for T30's
rerun ("on `main` the generated command files no longer compile"). The timings it prints are therefore of programs
with type errors, and should not be compared with the recorded ones. P14: make the generator emit today's API (and
fail the run on a fixture that does not compile), then add the command and model shapes of this study as styles,
so the table above is reproduced on the realistic model before P1 and P3 are built.

---

## 6. What else a first-time reader trips on

Each with where it is today and the fix. Those marked ✔ are in the sketch.

| # | Today | Where | Fix | When |
|---|---|---|---|---|
| 1 | Running a command is `Company.commands.commands.OpenDepot.execute(input)`, and it succeeds with a `Result`: a refusal is a success value to unwrap. Running a query is `Queries.run(Scans, { pkg })` | `CommandBuilder.ts:202`, `CommandRegistry.ts:232` | ✔ `Commands.run(command, input)`: succeeds with what was appended, fails with the refusal (`RequirementFailed` and the rest, typed). `execute` stays for the Api, which wants the refusal as a value for tracing | 0.1 (additive) |
| 2 | A result has three lists of ids: `ids` (all, in chain order), `namedIds` (by the name given in the chain), `insertedIds` (those this call stored) | `EventStore.ts:46`, `CommandBuilder.ts:155`; on the wire, `Http.ts:14` | `ids` by name (what every caller in the example uses), `all`, `appended`. Changes the HTTP and MCP answers too | 0.1 |
| 3 | The handler's argument is `{ payload, filterResults }`: `payload` is the input, `filterResults.requirements` and `.queries` are the reads | `CommandBuilder.ts:410` | ✔ `handle(input, chain, { answers })` | 0.1 |
| 4 | `eventIdSchema(registry, tag)` and `Id(tag)` are two spellings in two places, and only one checks the store | `StoreSchemas.ts:40`, `Query.ts:112` | ✔ `Id(tag)` and `Id.existing(tag)`, both from the kit | 0.1 |
| 5 | "Commutativity" is in eight public names (`commutes`, `addRules`, `CommutativityRule`, `TypedCommutativityRule`, `CommutativityViolationError`, …). The vocabulary retired the word for "path agreement", and "rule" now means a verified statement (`Rule.always`) | `EventRegistry.ts:378`, `:744`; `decisions/2026-12-domains-and-vocabulary.md` | `agree: (path, same) => [same(path.assignment.courier, path.shift.courier)]` as `target-api.md` §1 has it; `.agree(tag, …)`; `PathAgreementViolated` | 0.1 |
| 6 | A requirement's description has `_tag: "Global"`, and its two interfaces are documented as "LAYER 1" and "LAYER 2" | `CommandRegistry.ts:84`, `:97`, `:129` | `_tag: "Requirement"`; with P4 neither interface is on a model author's path | 0.1 |
| 7 | `identity` is optional in the type and required by a lint that throws at `seal()` | `EventRegistry.ts:363`, `:255`, `:831` | ✔ P6 | 0.1 |
| 8 | `backlinks: {}` and `payload: S.Struct({})` are required when empty | `EventRegistry.ts:356`, `:375`; `Company.ts:28`, `:46` | ✔ `backlinks` optional; `payload: {}` | 0.1 |
| 9 | An identity key names payload fields and backlinks in one list, and nothing stops a tag from having both under one name | `EventRegistry.ts:207` | the registry refuses a tag whose payload field and backlink share a name (✔ in `Command.record`) | 0.1 |
| 10 | The stores are made by `InMemoryStoreLayer(registry)`, `PostgresStoreLayer(…)` and `SqliteStoreLayerWith(…)` | `api/graph-eventstore-postgres.api.md`, `-sqlite.api.md`, `EventStoreMemory.ts:1099` | `Memory.layer`, `Postgres.layer`, `Sqlite.layer`, as `target-api.md` §5 has it | 0.1 |
| 11 | `Model.make` puts its warnings (a query with no bound, a query whose sources could not be probed) on `model.warnings` and says nothing | `Model.ts:159`, `:248` | `Verify.model` prints them at the top of its report; `Model.make` keeps them as data | later |
| 12 | A misspelt `via` compiles and throws when the query first runs | `LineageEventFilter.ts:167` | ✔ P5 | 0.1 |
| 13 | A command's and a query's description is a schema annotation | `Http.ts:26`, `Ai.ts:10` | ✔ a required `description` field | 0.1 |

---

## 7. What the batch costs

**Migration.** The model-author surface changes in one batch: P1, P3–P7 and P9 touch every definition. In this
repository that is `examples/company`, `examples/side-by-side/graph-eventstore`, the testing package's library
model, the conformance suites' fixtures, the docs site's snippets and the README. Everything downstream of a
definition (stores, the Api, `Verify`, `Story`, the Alchemy package) is untouched, because the definitions produce
the same values: the sketch builds today's `SealedEventRegistry`, `Query`, `RequirementDescription`,
`CommandDefinition` and `Model`, and the stores and `Verify` run on them unchanged.

That is also the migration path. The layer in `api-ergonomics/sketch.ts` shows each proposal can land as a new
front on the existing internals, with the old front removed in the same PR or the next. No store, wire format or
id changes, except P8's result rename (the HTTP and MCP answers).

**Type complexity.** Lower in every proposal but P5, which adds one recursive type.

**Compile time.** Lower (section 5.6).

**Why before 0.1.** Four PRs remain, and two of them (the getting-started guide, PR98, and the template, PR99)
are the first things a new reader meets. They should be written in the shape that stays.

---

## 8. Todos

In the order they would land. Each is one PR unless noted.

| Id | Todo | Depends on | Size |
|---|---|---|---|
| AE01 | Repair `bench/types` (emit today's API; fail on a fixture that does not compile); add the object-form command, `Command.record`, the list-built model and the fluent filter as styles (P14) | — | S |
| AE02 | `Registry.define`: the literal grouped by domain, `oneFactPer` required and typed, the name-clash refusal, `optional(tag)`; evolution methods on its result; remove `.seal()` and the identity lint (P1, P6; table 6 rows 7–9) | AE01's numbers | L |
| AE03 | Fluent leaves: `.tracesTo(id, { via })` with `PathsTo`, `.only`, `.where`; rename the leaf's data field; a test that a narrowed leaf still narrows (P5) | — | M |
| AE04 | `Query.make` with `description` and plain `params`; `Requirement.make(name, { over, holds, otherwise })` and `.for(params)` (P4, P5) | AE03 | M |
| AE05 | `Command.make(name, { … })` over the existing pipeline; `Id.existing`; remove the builder chain from the public surface (P3) | AE04 | L |
| AE06 | `Command.record(tag, { offline, description?, requires? })` (P2) | AE05 | M |
| AE07 | `Model.make({ events, commands: [...], queries, rules })`; `Api.make` exposing by value; `underMerge` (P7, P9) | AE05 | S |
| AE08 | `Commands.run`; the result's `ids`, `all`, `appended`, on the wire too (P8) | AE05 | M |
| AE09 | Vocabulary: `agree` and `PathAgreementViolated` for the commutativity names; `_tag: "Requirement"`; `Memory.layer`, `Postgres.layer`, `Sqlite.layer` (table 6 rows 5, 6, 10) | AE02 | S |
| AE10 | Entry points: the root for model authors, `graph-eventstore/store` for the contract; the API report budget lowered to match (P10) | AE02–AE09 | M |
| AE11 | Rewrite `examples/company`, `examples/side-by-side`, the docs site and the README in the new shape; the demo's command names (`Day.ts`) | AE02–AE08 | M |
| AE12 | `{ answers }` in `handle` (P11) | AE05 | S |
| AE13 | Design note: a backlink required of new events and absent on old ones, with `rev` and DR-20 (P12); then build it | 0.2 | L |
| AE14 | `Verify.budget.*`, and `Verify.rules`, `underMerge`, `orderIndependent`, `stores` (P13) | — | M |

AE02 to AE11 are the 0.1 batch: about three weeks of work by the plan's sizes, less in parallel (AE06 to AE08
are independent once AE05 is in). AE12 to AE14 follow.

---

## 9. Decisions for the owner

Each with the recommendation the study argues for.

1. **The registry's shape.** One literal grouped by domain (C), inline options repaired (A), or domains amended
   after (B). **Recommended: C** (section 2.5). If not C, then A with `identity` required; not B.
2. **The name of the identity slot.** `oneFactPer` or `identity`, required either way. **Recommended:
   `oneFactPer`**, with "identity mode" kept as the spec's term (section 2.4).
3. **Derived commands.** Adopt `Command.record`; name the command by the event's tag; keep it under `/commands`
   and as an ordinary MCP tool. **Recommended: all three** (section 3).
4. **The command definition.** Replace the builder chain with one definition object before 0.1, or ship both.
   **Recommended: replace.** Two ways to write a command is what a first-time reader should not meet, and the
   chain is the slower of the two to check.
5. **Binding a requirement.** `requires: (input) => [R.for({…})]`, whose list the library reads once with a
   stand-in input, or pairs `[[R, (input) => ({…})]]` with no such rule. **Recommended: the function** (section
   1.3).
6. **Renames that follow the vocabulary.** `underMerge: "holds" | "needsCoordination"`, `agree` for `commutes`,
   `events:` for `registry:` in `Model.make`, `Memory.layer` and its siblings. **Recommended: all, in 0.1.**
7. **The root entry point.** Cut to what a model author uses (about 40 names), with the store contract at
   `graph-eventstore/store`. **Recommended: yes, in 0.1**, since import paths freeze.
8. **Timing.** Land the batch (AE02–AE11) before the getting-started guide and the template (PR98, PR99), which
   delays 0.1 by about three weeks, or release 0.1 as it is and make these changes in 0.2 as breaking ones.
   **Recommended: before.** Every name in the batch is one the guide teaches.
9. **Zooming in.** Accept the two-level expression (backlinks in the registry, requirements in the command), ship
   `{ answers }` after 0.1, and write the design note for backlinks required of new events in 0.2.
   **Recommended: yes** (section 4).
