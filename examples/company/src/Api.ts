/**
 * The company's Worker: `CompanyApi` served by `GraphCloudflare.serve` on one `fetch` (L13), over the Postgres
 * store's Layer through Hyperdrive (L05a).
 *
 *   POST /commands/{name}, POST /queries/{name}   the HTTP endpoints; GET /openapi.json their document
 *   POST /rpc                                     the RPC group (what `Api.clientHttp` calls)
 *   POST /mcp                                     the MCP tools
 *
 * The courier who runs `ScanPackage` comes from the request's `x-courier` header (the Worker's request context);
 * a command's response carries its commit token in the `graph-commit-token` header.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Context, Effect } from "effect"
import * as GraphCloudflare from "graph-eventstore-alchemy/Cloudflare"
import { CompanyApi, company, Courier, tableName } from "./Company.ts"
import { CompanyDb } from "./Db.ts"

import type { Actor } from "graph-eventstore"

/** The Worker's request context: the courier, by the header a client sends (authentication is 0.2). */
const courierFromHeader: GraphCloudflare.WorkerRequestContext<Actor.Identifier> = ({ headers }) =>
	Effect.succeed(Context.make(Courier, { name: headers["x-courier"] ?? "unknown" }))

export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		// Construction: bind the database and build the router; the store itself is built per request.
		const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company, tableName })
		const api = yield* GraphCloudflare.serve(CompanyApi, { store, context: courierFromHeader })
		return { fetch: api.fetch }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
