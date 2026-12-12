/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for MD01: a definition made from one domain's kit names only that
// domain's tags (its own and those it imports). Checked by `pnpm typecheck`.

import { Schema as S } from "effect"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Model from "../Model.js"
import { assetsKit, company, shippingKit } from "./modelFixtures.js"

// A query from the shipping kit selects shipping's tags and the one it imports.
const Scans = shippingKit.Query.make("Scans", {
	description: "The Scans query.",
	params: { issue: shippingKit.Id("DeviceIssued") },
	sources: ({ issue }) =>
		shippingKit.Filter.tag("PackageScanned").tracesTo(issue, { via: "deviceIssue" }),
	fold: (f) => f.count(),
})

// …but cannot name the assets domain's tag.
shippingKit.Query.make("Returns", {
	description: "The Returns query.",
	params: {},
	// @ts-expect-error -- "DeviceReturned" is the assets domain's, not shipping's
	sources: () => shippingKit.Filter.tag("DeviceReturned"),
	fold: (f) => f.count(),
})

// @ts-expect-error -- nor an id of it
shippingKit.Id("DeviceReturned")

// The assets kit cannot name shipping's tags either.
// @ts-expect-error -- "PackageScanned" is the shipping domain's
assetsKit.Filter.tag("PackageScanned")

// A command from a kit emits only that domain's tags.
assetsKit.Command.make("Scan", {})
	.withInput(S.Struct({}))
	// @ts-expect-error -- "PackageScanned" is not an assets tag
	.emits(["PackageScanned"])

// A model takes queries of several domains over the registry holding them all.
const model = Model.make("Company", {
	registry: company,
	commands: new CommandRegistry(company),
	queries: [Scans],
	horizonOnly: ["DeviceReturned"],
})
const name: "Company" = model.name
const first: typeof Scans = model.queries[0]
void name
void first

Model.make("Company", {
	registry: company,
	commands: new CommandRegistry(company),
	queries: [],
	// @ts-expect-error -- a horizon-only tag must be in the registry
	horizonOnly: ["Unknown"],
})
