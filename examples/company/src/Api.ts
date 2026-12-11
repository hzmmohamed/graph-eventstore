/**
 * The company's Worker (L05a): it appends and queries through the Postgres store's Layer over Hyperdrive.
 *
 *   POST /packages?ref=R               registers a package; answers its id
 *   POST /packages/:id/scans?at=A      records a scan of it; answers the scan's id
 *   GET  /packages/:id/scans           the package's scans, in order
 *
 * `serve` (L13, PR92) replaces these hand-written routes with the model's generated API.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect, Schema as S, Stream } from "effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { DraftEventChain, EventStore, Model } from "graph-eventstore"
import * as GraphCloudflare from "graph-eventstore-alchemy/Cloudflare"
import { company, tableName } from "./Company.ts"
import { CompanyDb } from "./Db.ts"

const kit = Model.kit(company)
const decodePackageId = S.decodeUnknownEffect(kit.Id("PackageRegistered"))

const routes = Effect.gen(function* () {
	const request = yield* HttpServerRequest.HttpServerRequest
	const url = new URL(request.url, "http://worker")
	const parts = url.pathname.split("/").filter((p) => p !== "")
	const store = yield* EventStore
	const param = (name: string) => url.searchParams.get(name) ?? ""

	if (request.method === "POST" && parts.length === 1 && parts[0] === "packages") {
		const appended = yield* store.append(
			DraftEventChain.create(company).add("pkg", {
				tag: "PackageRegistered",
				payload: { ref: param("ref") },
				backlinks: {},
			})
		)
		return yield* HttpServerResponse.json({ id: appended.namedIds.pkg })
	}
	if (request.method === "POST" && parts.length === 3 && parts[0] === "packages" && parts[2] === "scans") {
		const pkg = yield* decodePackageId(parts[1])
		const appended = yield* store.append(
			DraftEventChain.create(company).add("scan", {
				tag: "PackageScanned",
				payload: { at: param("at") },
				backlinks: { pkg },
			})
		)
		return yield* HttpServerResponse.json({ id: appended.namedIds.scan })
	}
	if (request.method === "GET" && parts.length === 3 && parts[0] === "packages" && parts[2] === "scans") {
		const pkg = yield* decodePackageId(parts[1])
		const filter = kit.Filter.tag("PackageScanned", { tracesTo: { PackageRegistered: { ids: [pkg], via: "pkg" } } })
		const scans = yield* store.query(filter).pipe(Effect.flatMap(Stream.runCollect))
		return yield* HttpServerResponse.json({ scans: Array.from(scans, (scan) => ({ id: scan.id, at: scan.payload.at })) })
	}
	return yield* HttpServerResponse.json({ error: "not found" }, { status: 404 })
})

export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		// Construction: bind the database; the store itself is built per request.
		const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company, tableName })
		return {
			fetch: routes.pipe(
				Effect.provide(store),
				Effect.catch((error: unknown) =>
					HttpServerResponse.json({ error: String(error) }, { status: 500 })
				)
			),
		}
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
