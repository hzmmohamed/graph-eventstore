/**
 * The company's 0.1 stack (`docs/architecture/alchemy-integration.md` §3.4), as far as L05a goes: one Worker over
 * the Postgres store, reached through Hyperdrive. `Graph.gate` and `Graph.StoreSchema` (L07) and `serve` (L13)
 * join it later.
 *
 *   pnpm dev       alchemy dev: workerd, and compose.yaml's Postgres 16 behind the emulated Hyperdrive
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect } from "effect"
import Api from "./src/Api.ts"

export default Alchemy.Stack(
	"Company",
	{ providers: Cloudflare.providers(), state: Alchemy.localState() },
	Effect.gen(function* () {
		const api = yield* Api
		return { url: api.url.as<string>() }
	})
)
