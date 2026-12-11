/**
 * graph-eventstore-alchemy: the deploy-time constructs of graph-eventstore
 * (`docs/architecture/alchemy-integration.md` §3.2), imported as `Graph`:
 *
 *     import * as Graph from "graph-eventstore-alchemy"
 *
 *     Alchemy.Stack("Company", { providers: Layer.mergeAll(…, Graph.providers()), state }, Effect.gen(function* () {
 *       const gate = yield* Graph.gate(Company, { lock: "./Company.lock.json" })
 *       yield* Graph.StoreSchema("events", { model: Company, url: databaseUrl, gate })
 *     }))
 *
 * In 0.1: `StoreSchema` and `gate` (L07). Alchemy is reached only through `./internal/alchemy.ts` (DR-09).
 *
 * @module
 */
import { Layer } from "effect"

import { GateProvider } from "./Gate.js"
import { StoreSchemaProvider } from "./StoreSchema.js"

export {
	StoreSchema,
	StoreSchemaProvider,
	StoreSchemaResource,
	type ConnectionString,
	type StoreSchemaAttributes,
	type StoreSchemaOptions,
	type StoreSchemaProps,
} from "./StoreSchema.js"
export {
	check,
	failures,
	gate,
	GateFailed,
	GateProvider,
	GateResource,
	type GateAttributes,
	type GateOptions,
	type GateProps,
} from "./Gate.js"

/** The providers of every construct here; merge them into the stack's `providers`. */
export const providers = () => Layer.mergeAll(StoreSchemaProvider(), GateProvider())
