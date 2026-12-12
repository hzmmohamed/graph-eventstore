// MD01 at run time: `Model.kit` gives definitions bound to its registry;
// `Model.make` refuses a command or query naming a tag outside the model's
// registry and warns (snapshot) about unbounded queries and queries beyond a
// copy's horizon; it checks each rule statically (V06). The types are in
// Model.test.types.ts.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Result, Schema as S } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import * as Model from "../Model.js"
import * as Queries from "../Queries.js"
import * as Registry from "../Registry.js"
import * as Rule from "../Rule.js"
import { assets, assetsKit, company, shipping, shippingKit } from "./modelFixtures.js"

const DeviceHolder = assetsKit.Query.make("DeviceHolder", {
	description: "The DeviceHolder query.",
	params: { issue: assetsKit.Id("DeviceIssued") },
	sources: ({ issue }) =>
		assetsKit.Filter.tag("DeviceReturned").tracesTo(issue, { via: "issue" }),
	fold: (f) => f.exists(),
	bound: { events: 100 },
})

const PackageTimeline = shippingKit.Query.make("PackageTimeline", {
	description: "The PackageTimeline query.",
	params: { pkg: shippingKit.Id("PackageRegistered") },
	sources: ({ pkg }) =>
		shippingKit.Filter.or(
			shippingKit.Filter.tag("PackageRegistered").only(pkg),
			shippingKit.Filter.tag("PackageScanned").tracesTo(pkg, { anyRole: "PackageRegistered" })
		),
	fold: (f) => f.list((event) => event.tag),
})

const ScanTags = shippingKit.Query.make("ScanTags", {
	description: "The ScanTags query.",
	params: {},
	sources: () => shippingKit.Filter.tag("PackageScanned"),
	fold: (f) => f.count(),
	bound: { events: 1_000 },
})

const RegisterDevice = assetsKit.Command.make("RegisterDevice", {})
	.withInput(S.Struct({ serial: S.String }))
	.emits(["DeviceRegistered"])
	.handler(({ payload: { serial } }, chain) =>
		chain.add("device", { tag: "DeviceRegistered", payload: { serial }, backlinks: {} })
	)
	.build()

// A command registry is typed by one registry, so a domain's commands sit in
// the domain's command registry (merging several is later work).
const commands = new CommandRegistry(assets).add(RegisterDevice)

describe("Model.kit (MD01)", () => {
	it("binds every definition to its registry", () => {
		expect(assetsKit.registry).toBe(assets)
		expect(DeviceHolder.registry).toBe(assets)
		expect(PackageTimeline.registry).toBe(shipping)
		expect(DeviceHolder.bound).toEqual({ events: 100 })
		expect(PackageTimeline.bound).toBeUndefined()
		expect(RegisterDevice.emits).toEqual(["DeviceRegistered"])
		const requirement = assetsKit.Requirement.make("Always", {
			otherwise: assetsKit.refuse("Never", "Never refused."),
			description: "Passes.",
		})
			.input(S.Struct({}))
			.validate(() => Effect.succeed(true))
		expect(requirement.metadata.name).toBe("Always")
	})

	it.effect("a command and a query made from a kit run on a store of the model's registry", () =>
		Effect.gen(function* () {
			const result = yield* RegisterDevice.execute({ serial: "S1" })
			expect(Result.isSuccess(result)).toBe(true)
			const answer = yield* Queries.run(ScanTags, {})
			expect(answer.value).toBe(0)
		}).pipe(Effect.provide(InMemoryStoreLayer(company)))
	)
})

describe("Model.make (MD01)", () => {
	it("makes a model of a registry, its commands and queries", () => {
		const rules = [
			Rule.always("AReturnIsOfAnIssue", { over: DeviceHolder, forEach: "DeviceIssued", holds: () => true }),
		] as const
		const model = Model.make("Company", {
			registry: company,
			commands,
			queries: [DeviceHolder, ScanTags],
			rules,
		})
		expect(model._tag).toBe("Model")
		expect(model.name).toBe("Company")
		expect(model.registry).toBe(company)
		expect(model.commands).toBe(commands)
		expect(model.queries).toEqual([DeviceHolder, ScanTags])
		expect(model.rules).toEqual(rules)
		expect(model.warnings).toEqual([])
		expect(Object.isFrozen(model)).toBe(true)
	})

	it("refuses a command whose emitted tag is not in the registry", () => {
		// The same command definition, from a registry with a tag the model lacks.
		const fleet = {
			events: {
				...assets.events,
				...Registry.define({ Fleet: { VehicleRegistered: { payload: {}, oneFactPer: "occurrence" } } }).events,
			},
		}
		const RegisterVehicle = Model.kit(fleet)
			.Command.make("RegisterVehicle", {})
			.withInput(S.Struct({}))
			.emits(["VehicleRegistered"])
			.handler((_input, chain) =>
				chain.add("vehicle", { tag: "VehicleRegistered", payload: {}, backlinks: {} })
			)
			.build()
		const fleetCommands = new CommandRegistry(fleet).add(RegisterVehicle)

		const make = () =>
			Model.make("Company", { registry: company, commands: fleetCommands, queries: [] })
		expect(make).toThrow(Model.ModelInvalid)
		expect(make).toThrow(
			'Model "Company" is invalid: command "RegisterVehicle" emits "VehicleRegistered", which is not in the registry.'
		)
	})

	it("refuses a query selecting a tag not in the registry", () => {
		// Shipping alone: the assets query selects DeviceReturned, which it lacks.
		const make = () =>
			Model.make("Shipping", {
				registry: shipping,
				commands: new CommandRegistry(shipping),
				queries: [DeviceHolder, DeviceHolder],
			})
		let error: unknown
		try {
			make()
		} catch (e) {
			error = e
		}
		expect(error).toBeInstanceOf(Model.ModelInvalid)
		expect((error as Model.ModelInvalid).problems).toEqual([
			{ _tag: "QuerySelectsUnknownTag", query: "DeviceHolder", tag: "DeviceReturned" },
			{ _tag: "DuplicateQueryName", query: "DeviceHolder" },
			{ _tag: "QuerySelectsUnknownTag", query: "DeviceHolder", tag: "DeviceReturned" },
		])
	})

	it("refuses a horizon-only tag not in the registry", () => {
		const untyped = Model.make as (name: string, definition: unknown) => unknown
		expect(() =>
			untyped("Shipping", {
				registry: shipping,
				commands: new CommandRegistry(shipping),
				queries: [],
				horizonOnly: ["DeviceReturned"],
			})
		).toThrow('horizon-only tag "DeviceReturned" is not in the registry')
	})

	it("warns about unbounded queries, queries beyond the horizon and unprobed sources", () => {
		const Unprobed = shippingKit.Query.make("Unprobed", {
			description: "The Unprobed query.",
			params: {},
			sources: (): never => {
				throw new Error("needs a real parameter")
			},
			fold: (f) => f.count(),
			bound: { events: 10 },
		})
		const model = Model.make("Company", {
			registry: company,
			commands,
			queries: [ScanTags, PackageTimeline, DeviceHolder, Unprobed],
			horizonOnly: ["PackageScanned", "DeviceRegistered"],
		})
		expect(model.warnings).toMatchInlineSnapshot(`
			[
			  {
			    "_tag": "BeyondHorizon",
			    "message": "query "PackageTimeline" selects "PackageScanned", held only as stubs on a copy: it fails there with BeyondHorizon",
			    "query": "PackageTimeline",
			    "tags": [
			      "PackageScanned",
			    ],
			  },
			  {
			    "_tag": "QueryUnbounded",
			    "message": "query "PackageTimeline" has neither a bound nor a materialisation policy",
			    "query": "PackageTimeline",
			  },
			  {
			    "_tag": "BeyondHorizon",
			    "message": "query "ScanTags" selects "PackageScanned", held only as stubs on a copy: it fails there with BeyondHorizon",
			    "query": "ScanTags",
			    "tags": [
			      "PackageScanned",
			    ],
			  },
			  {
			    "_tag": "QuerySourcesUnprobed",
			    "message": "query "Unprobed": no generated parameters produced its sources, so its tags are unchecked",
			    "query": "Unprobed",
			  },
			]
		`)
	})

	it("refuses a rule whose query selects, or whose forEach names, a tag not in the registry, or whose forEach fills no parameter (V06)", () => {
		const Pair = assetsKit.Query.make("Pair", {
			description: "The Pair query.",
			params: { a: assetsKit.Id("DeviceIssued"), b: assetsKit.Id("DeviceIssued") },
			sources: () => assetsKit.Filter.tag("DeviceIssued"),
			fold: (f) => f.count(),
			bound: { events: 10 },
		})
		const rules = [
			Rule.always("Returns", { over: DeviceHolder, forEach: "DeviceIssued", holds: () => true }),
			Rule.sometimes("Returns", { over: DeviceHolder, forEach: "DeviceIssued", holds: () => true }),
			Rule.stable("PairStable", { over: Pair, forEach: "DeviceIssued", holds: () => true }),
			Rule.always("PairNamed", { over: Pair, forEach: "DeviceIssued", param: "c" as never, holds: () => true }),
			Rule.always("PairBound", { over: Pair, forEach: "DeviceIssued", param: "b", holds: () => true }),
		]
		let error: unknown
		try {
			Model.make("Shipping", { registry: shipping, commands: new CommandRegistry(shipping), queries: [], rules })
		} catch (e) {
			error = e
		}
		expect(error).toBeInstanceOf(Model.ModelInvalid)
		expect((error as Model.ModelInvalid).problems).toEqual([
			{ _tag: "RuleSelectsUnknownTag", rule: "Returns", query: "DeviceHolder", tag: "DeviceReturned" },
			{ _tag: "DuplicateRuleName", rule: "Returns" },
			{ _tag: "RuleSelectsUnknownTag", rule: "Returns", query: "DeviceHolder", tag: "DeviceReturned" },
			{
				_tag: "RuleParamUnbound",
				rule: "PairStable",
				reason: 'its query "Pair" has 2 parameters: name the one forEach fills with `param`',
			},
			{ _tag: "RuleParamUnbound", rule: "PairNamed", reason: 'its query "Pair" has no parameter "c"' },
		])
		// DeviceIssued is in Shipping's registry, so only the queries' tags were refused; on Assets all of it is known.
		const untyped = Model.make as (name: string, definition: unknown) => unknown
		expect(() =>
			untyped("Assets", {
				registry: assets,
				commands,
				queries: [],
				rules: [Rule.always("Packages", { over: ScanTags, forEach: "PackageRegistered" as never, holds: () => true })],
			})
		).toThrow(
			'rule "Packages": its query "ScanTags" selects "PackageScanned", which is not in the registry; rule "Packages": forEach "PackageRegistered" is not in the registry'
		)
	})

	it("warns about a rule whose query's sources could not be probed (V06)", () => {
		const Unprobed = shippingKit.Query.make("Unprobed", {
			description: "The Unprobed query.",
			params: {},
			sources: (): never => {
				throw new Error("needs a real parameter")
			},
			fold: (f) => f.count(),
			bound: { events: 10 },
		})
		const model = Model.make("Company", {
			registry: company,
			commands,
			queries: [],
			rules: [Rule.always("Anything", { over: Unprobed, holds: () => true })],
		})
		expect(model.warnings.map((w) => w._tag)).toEqual(["RuleSourcesUnprobed"])
	})
})
