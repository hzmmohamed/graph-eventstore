/**
 * The shipping company's model, at the size of the 0.1 example (`docs/architecture/alchemy-integration.md` §3.4):
 * a package is registered, then scanned at places along its way by a courier. `CompanyApi` is what its Worker
 * serves: two commands and a query, over HTTP (with OpenAPI), RPC and MCP.
 */
import { Effect, Schema as S } from "effect"
import { Actor, CommandRegistry, EventRegistry, Model } from "graph-eventstore"
import { Api } from "graph-eventstore-api"

export const company = new EventRegistry()
	.add("PackageRegistered", {
		identity: { key: ["ref"] },
		domain: "Shipping",
		payload: S.Struct({ ref: S.String }),
		backlinks: {},
	})
	.add("PackageScanned", {
		identity: { key: ["pkg", "at"] },
		domain: "Shipping",
		payload: S.Struct({ at: S.String, by: S.String }),
		backlinks: { pkg: "PackageRegistered" },
	})
	.seal()

/** The store's table: the deploy step applies its schema (L07; `test/dev.test.ts` stands in for it until then). */
export const tableName = "company_events"

/** Who scans a package: the courier, from the request (`src/Api.ts` reads it from a header). */
export const Courier = Actor.Service<{ readonly name: string }>()

const { Command, Query, Filter, Id } = Model.kit(company)

const RegisterPackage = Command.make("RegisterPackage", {})
	.withInput(S.Struct({ ref: S.String }).annotate({ description: "Registers a package by its reference." }))
	.emits(["PackageRegistered"])
	.handler(({ payload }, chain) =>
		chain.add("pkg", { tag: "PackageRegistered", payload: { ref: payload.ref }, backlinks: {} })
	)
	.build()

const ScanPackage = Command.make("ScanPackage", {})
	.withInput(
		S.Struct({ pkg: Id("PackageRegistered"), at: S.String }).annotate({
			description: "Records that the courier scanned a package at a place.",
		})
	)
	.emits(["PackageScanned"])
	.uses(Courier)
	.handlerEffect(({ payload }, chain) =>
		Effect.map(Effect.service(Courier), (courier) =>
			chain.add("scan", {
				tag: "PackageScanned",
				payload: { at: payload.at, by: courier.name },
				backlinks: { pkg: payload.pkg },
			})
		)
	)
	.build()

/** A package's scans, in order. */
const Scans = Query.make("Scans", {
	params: S.Struct({ pkg: Id("PackageRegistered") }).annotate({ description: "A package's scans, in order." }),
	sources: ({ pkg }) => Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "pkg" } } }),
	fold: (f) => f.list((scan) => ({ id: scan.id, at: scan.payload.at, by: scan.payload.by })),
	bound: { events: 10_000 },
})

export const Company = Model.make("Company", {
	registry: company,
	commands: new CommandRegistry(company).add(RegisterPackage).add(ScanPackage),
	queries: [Scans],
})

/** What a client of the Worker may reach: both commands and the query (DR-10: nothing else). */
export const CompanyApi = Api.make(Company, {
	expose: { commands: ["RegisterPackage", "ScanPackage"], queries: ["Scans"] },
})
