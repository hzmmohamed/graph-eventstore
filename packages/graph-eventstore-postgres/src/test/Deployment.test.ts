// L02: `Deployment.manifest(model)` is pure data with stable hashes, of one
// schema; `Deployment.diff` names what a deploy would change.
import { describe, expect, it } from "@effect/vitest"
import { Schema as S } from "effect"

import { CommandRegistry } from "../../../graph-eventstore/src/CommandRegistry.js"
import * as Deployment from "../../../graph-eventstore/src/Deployment.js"
import { postgresStoreSchema } from "../Schema.js"
import * as Model from "../../../graph-eventstore/src/Model.js"
import * as Registry from "../../../graph-eventstore/src/Registry.js"
import { assets, assetsKit, company, companyDomains, shipping, shippingKit } from "../../../graph-eventstore/src/test/modelFixtures.js"

// The shipping company of `target-api.md`, at the size of `modelFixtures.ts`:
// two domains, three queries over them.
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
	bound: { events: 1_000 },
})

const ScansAt = shippingKit.Query.make("ScansAt", {
	description: "The ScansAt query.",
	params: { at: S.String },
	sources: ({ at }) => shippingKit.Filter.tag("PackageScanned", { payload: { "==": [{ var: "at" }, at] } }),
	fold: (f) => f.count(),
	bound: { events: 1_000 },
})

const commands = new CommandRegistry(company)
const store = postgresStoreSchema({ tableName: "company_events" })

const companyOf = (registry: Pick<typeof company, "events">, queries: ReadonlyArray<Model.Model["queries"][number]>) =>
	Model.make("Company", { registry, commands, queries })

const Company = companyOf(company, [DeviceHolder, PackageTimeline, ScansAt])

describe("Deployment.manifest (L02)", () => {
	it("describes the shipping model with the 0.1 fields", () => {
		const manifest = Deployment.manifest(Company, { store })
		expect(manifest).toMatchInlineSnapshot(`
			{
			  "model": "Company",
			  "queries": [
			    {
			      "fingerprint": "bciqdwuessfj2qpvbociayi633p3eqglcrohyy7w75kxu5bo7rlljogq",
			      "name": "DeviceHolder",
			    },
			    {
			      "fingerprint": "bciqdqkd5zi4qnx6e2iy6vavihjbd2ebhtokxu56m3hxmjuym373lfea",
			      "name": "PackageTimeline",
			    },
			    {
			      "fingerprint": "bciqncyfohsbgqhzwqo4ao6rjwm3vwcs2h4bg7dgysx2pzggqbh5r3ly",
			      "name": "ScansAt",
			    },
			  ],
			  "registry": {
			    "fingerprint": "bciqboyhdwr3fkyd2csmq5wylzfe5fau35mddqqfw6mqeeomxqrj5ifa",
			  },
			  "store": {
			    "ddlHash": "3df16958332464fbfff21a7f79d934a021eaca72665bed47aabbf7e08f6c2924",
			    "layout": 3,
			    "syncTable": false,
			    "table": "company_events",
			  },
			  "version": 1,
			}
		`)
	})

	it("is a value of the Manifest schema and survives JSON", () => {
		const manifest = Deployment.manifest(Company, { store })
		const json = JSON.parse(JSON.stringify(S.encodeSync(Deployment.Manifest)(manifest)))
		expect(S.decodeUnknownSync(Deployment.Manifest)(json)).toEqual(manifest)
	})

	it("gives one manifest for two module orders and two query orders", () => {
		const reversed = { events: { ...shipping.events, ...assets.events } }
		const a = Deployment.manifest(Company, { store })
		const b = Deployment.manifest(companyOf(reversed, [ScansAt, PackageTimeline, DeviceHolder]), { store })
		expect(b).toEqual(a)
		expect(Deployment.diff(a, b)).toEqual([])
	})

	it("is stable across calls (probing is seeded)", () => {
		expect(Deployment.manifest(Company, { store })).toEqual(Deployment.manifest(Company, { store }))
	})

	it("changing a query's sources changes only its fingerprint", () => {
		const ReturnsOnly = assetsKit.Query.make("DeviceHolder", {
			description: "The DeviceHolder query.",
			params: { issue: assetsKit.Id("DeviceIssued") },
			sources: ({ issue }) =>
				assetsKit.Filter.or(
					assetsKit.Filter.tag("DeviceIssued").only(issue),
					assetsKit.Filter.tag("DeviceReturned").tracesTo(issue, { via: "issue" })
				),
			fold: (f) => f.exists(),
			bound: { events: 100 },
		})
		const a = Deployment.manifest(Company, { store })
		const b = Deployment.manifest(companyOf(company, [ReturnsOnly, PackageTimeline, ScansAt]), { store })
		expect(Deployment.diff(a, b)).toEqual([
			{
				_tag: "QueryChanged",
				query: "DeviceHolder",
				from: a.queries[0]!.fingerprint,
				to: b.queries[0]!.fingerprint,
			},
		])
	})

	it("a constant in the sources counts; a parameter's value does not", () => {
		const scansOf = (constant: string) =>
			shippingKit.Query.make("Scans", {
				description: "The Scans query.",
				params: { at: S.String },
				sources: ({ at }) =>
					shippingKit.Filter.tag("PackageScanned", {
						payload: { and: [{ "==": [{ var: "at" }, at] }, { "!=": [{ var: "at" }, constant] }] },
					}),
				fold: (f) => f.count(),
			})
		expect(Deployment.queryFingerprint(scansOf("x"))).toBe(Deployment.queryFingerprint(scansOf("x")))
		expect(Deployment.queryFingerprint(scansOf("x"))).not.toBe(Deployment.queryFingerprint(scansOf("y")))
	})

	it("changing the parameters schema changes the fingerprint", () => {
		const Wider = shippingKit.Query.make("ScansAt", {
			description: "The ScansAt query.",
			params: { at: S.String, limit: S.optional(S.Number) },
			sources: ({ at }) => shippingKit.Filter.tag("PackageScanned", { payload: { "==": [{ var: "at" }, at] } }),
			fold: (f) => f.count(),
		})
		expect(Deployment.queryFingerprint(Wider)).not.toBe(Deployment.queryFingerprint(ScansAt))
	})
})

describe("Deployment.diff (L02)", () => {
	const base = Deployment.manifest(Company, { store })

	it("names a registry change, each store field and each query added or removed", () => {
		const grown = Registry.define({
			...companyDomains,
			Shipping: {
				...companyDomains.Shipping,
				PackageDelivered: { payload: {}, backlinks: { pkg: "PackageRegistered" }, oneFactPer: ["pkg"] },
			},
		})
		const next = Deployment.manifest(
			Model.make("Company", { registry: grown, commands, queries: [DeviceHolder, ScansAt] }),
			{ store: postgresStoreSchema({ tableName: "company_events", trackPending: true }) }
		)
		expect(Deployment.diff(base, next)).toEqual([
			{ _tag: "RegistryChanged", from: base.registry.fingerprint, to: next.registry.fingerprint },
			{ _tag: "StoreChanged", field: "ddlHash", from: base.store.ddlHash, to: next.store.ddlHash },
			{ _tag: "StoreChanged", field: "syncTable", from: false, to: true },
			{ _tag: "QueryRemoved", query: "PackageTimeline", fingerprint: base.queries[1]!.fingerprint },
		])
		expect(Deployment.diff(next, base).map((c) => c._tag)).toEqual([
			"RegistryChanged",
			"StoreChanged",
			"StoreChanged",
			"QueryAdded",
		])
	})

	it("names a layout bump alone", () => {
		const next = { ...base, store: { ...base.store, layout: base.store.layout + 1 } }
		expect(Deployment.diff(base, next)).toEqual([
			{ _tag: "StoreChanged", field: "layout", from: base.store.layout, to: base.store.layout + 1 },
		])
	})
})
