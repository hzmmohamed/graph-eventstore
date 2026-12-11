// L13: `serve` puts the generated surfaces of an `Api` on one Worker `fetch`. The generated HTTP client
// (`Api.clientHttp`, over the RPC group) and an MCP client (`McpClient`) reach the same `fetch` and run the same
// command and query; the HTTP endpoints and their OpenAPI document answer beside them. The store is provided to
// `fetch` per request, as a Worker provides `GraphCloudflare.postgres`'s Layer; the request context is built from
// the Worker request; a command's response carries its commit token in a header. The Worker itself, under
// `alchemy dev`, is `examples/company`'s test.
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Schema as S } from "effect"
import { McpClient, McpProtocol, McpSchema } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import * as HttpEffect from "effect/http/HttpEffect"
import { Actor, CommandRegistry, EventRegistry, Model, queryKit } from "graph-eventstore"
import { InMemoryStoreLayer } from "graph-eventstore/memory"
import { Api } from "graph-eventstore-api"

import { commitTokenHeader, serve } from "../Cloudflare.js"
import type { ServeOptions, WorkerRequestContext } from "../Cloudflare.js"

const registry = new EventRegistry()
	.add("PackageRegistered", {
		identity: { key: ["ref"] },
		payload: S.Struct({ ref: S.String, by: S.String }),
		backlinks: {},
	})
	.seal()

const Courier = Actor.Service<{ readonly name: string }>()

const RegisterPackage = new CommandRegistry(registry)
	.defineCommand("RegisterPackage", {})
	.withInput(S.Struct({ ref: S.String }).annotate({ description: "Registers a package." }))
	.emits(["PackageRegistered"])
	.uses(Courier)
	.handlerEffect(({ payload }, chain) =>
		Effect.map(Effect.service(Courier), (courier) =>
			chain.add("pkg", { tag: "PackageRegistered", payload: { ref: payload.ref, by: courier.name }, backlinks: {} })
		)
	)
	.build()

const { Query, Filter } = queryKit(registry)
const Packages = Query.make("Packages", {
	params: S.Struct({}),
	sources: () => Filter.tag("PackageRegistered"),
	fold: (f) => f.list((event) => `${event.payload.ref} by ${event.payload.by}`),
})

const company = Model.make("Company", {
	registry,
	commands: new CommandRegistry(registry).add(RegisterPackage),
	queries: [Packages],
})
const CompanyApi = Api.make(company, { expose: { commands: ["RegisterPackage"], queries: ["Packages"] } })

/** The Worker adapter: the courier from a header, and the host the Worker request reached. */
const courierFromRequest: WorkerRequestContext<Actor.Identifier> = ({ headers, request }) =>
	Effect.succeed(
		Context.make(Courier, { name: `${headers["x-courier"] ?? "nobody"}@${new URL(request.originalUrl).host}` })
	)

/** A fresh in-memory store's services, built once: what a request's `fetch` is given. */
const memoryStore = Effect.map(Layer.build(InMemoryStoreLayer(registry)), (services) => Layer.succeedContext(services))

/**
 * `serve`'s `fetch` as a web `fetch`. Each request is given the store `storeFor()` answers then, as a Worker
 * provides its store's Layer to each request.
 */
const workerFetch = (
	storeFor: () => Layer.Layer<any>,
	options: ServeOptions<Actor.Identifier> = { context: courierFromRequest }
) =>
	Effect.map(serve(CompanyApi, options), (served) => {
		const handler = (request: Request) =>
			HttpEffect.toWebHandler(served.fetch.pipe(Effect.provide(storeFor())) as never)(request)
		return ((input: RequestInfo | URL, init?: RequestInit) =>
			handler(new Request(input, init))) as typeof globalThis.fetch
	})

const jsonOf = (result: McpSchema.CallToolResult): unknown => {
	const [first] = result.content
	return first?.type === "text" ? JSON.parse(first.text) : undefined
}

const mcpClient = (
	fetch: typeof globalThis.fetch,
	protocol: typeof McpProtocol.v2025_11_25 | typeof McpProtocol.v2026_07_28,
	courier: string
) =>
	Effect.gen(function* () {
		const transport = yield* McpClient.http({
			url: "http://company.test/mcp",
			protocol,
			headers: { "x-courier": courier },
		})
		const client = yield* McpClient.make({ name: "test", version: "0.0.0" }).pipe(
			Effect.provideService(McpClient.Transport, transport)
		)
		const tools = yield* client.listTools()
		const call = (name: string, args: Record<string, unknown>) =>
			client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
		return { client, tools, call }
	}).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch))

describe("serve: one fetch for HTTP, RPC and MCP", () => {
	it.effect("the generated HTTP client and an MCP client run the same command and query on one fetch", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store)

			const http = yield* Api.clientHttp(CompanyApi, {
				baseUrl: "http://company.test",
				headers: { "x-courier": "Ada" },
				fetch,
			})
			const viaHttp = yield* http.RegisterPackage({ ref: "PKG-1" })
			expect(Object.keys(viaHttp.namedIds)).toEqual(["pkg"])

			for (const [protocol, courier, ref] of [
				[McpProtocol.v2025_11_25, "Grace", "PKG-2"],
				[McpProtocol.v2026_07_28, "Linus", "PKG-3"],
			] as const) {
				const mcp = yield* mcpClient(fetch, protocol, courier)
				expect(mcp.client.serverInfo?.name).toBe("Company")
				expect(mcp.tools.map((tool) => tool.name)).toEqual(["RegisterPackage", "Packages"])
				const registered = yield* mcp.call("RegisterPackage", { ref })
				expect(registered.isError).not.toBe(true)
				expect(Object.keys((registered.structuredContent as { namedIds: object }).namedIds)).toEqual(["pkg"])
			}

			const expected = ["PKG-1 by Ada@company.test", "PKG-2 by Grace@company.test", "PKG-3 by Linus@company.test"]
			expect((yield* http.Packages({})).value).toEqual(expected)
			const mcp = yield* mcpClient(fetch, McpProtocol.v2026_07_28, "Linus")
			expect((jsonOf(yield* mcp.call("Packages", {})) as { value: unknown }).value).toEqual(expected)
		}).pipe(Effect.scoped)
	)

	it.effect("the HTTP endpoints and their OpenAPI document answer beside them; a command's response carries its commit token", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store)
			const post = (path: string, body: unknown) =>
				Effect.promise(() =>
					fetch(`http://company.test${path}`, {
						method: "POST",
						headers: { "content-type": "application/json", "x-courier": "Ada" },
						body: JSON.stringify(body),
					})
				)

			const command = yield* post("/commands/RegisterPackage", { ref: "PKG-1" })
			expect(command.status).toBe(200)
			const { position } = (yield* Effect.promise(() => command.json())) as { position: string }
			expect(command.headers.get(commitTokenHeader)).toBe(position)

			const query = yield* post("/queries/Packages", {})
			expect(query.status).toBe(200)
			expect(query.headers.get(commitTokenHeader)).toBeNull()
			expect(((yield* Effect.promise(() => query.json())) as { value: unknown }).value).toEqual([
				"PKG-1 by Ada@company.test",
			])

			const refused = yield* post("/commands/RegisterPackage", { ref: 42 })
			expect(refused.status).toBe(400)
			expect(refused.headers.get(commitTokenHeader)).toBeNull()

			const document = yield* Effect.promise(() => fetch("http://company.test/openapi.json"))
			expect(Object.keys(((yield* Effect.promise(() => document.json())) as { paths: object }).paths)).toEqual([
				"/commands/RegisterPackage",
				"/queries/Packages",
			])

			// Over RPC too: the header names the command's position.
			const rpc = yield* Effect.promise(() =>
				fetch("http://company.test/rpc", {
					method: "POST",
					headers: { "content-type": "application/json", "x-courier": "Ada" },
					body: JSON.stringify({ _tag: "Request", id: "1", tag: "RegisterPackage", payload: { ref: "PKG-2" }, headers: [] }),
				})
			)
			const [exit] = (yield* Effect.promise(() => rpc.json())) as Array<{ exit: { value: { position: string } } }>
			expect(rpc.headers.get(commitTokenHeader)).toBe(exit!.exit.value.position)
		}).pipe(Effect.scoped)
	)

	it.effect("the store is each request's: nothing of the first request is kept in the router", () =>
		Effect.gen(function* () {
			const first = yield* memoryStore
			const second = yield* memoryStore
			let current = first
			const fetch = yield* workerFetch(() => current)
			const http = yield* Api.clientHttp(CompanyApi, { baseUrl: "http://company.test", fetch })

			yield* http.RegisterPackage({ ref: "PKG-1" })
			current = second
			expect((yield* http.Packages({})).value).toEqual([])
			yield* http.RegisterPackage({ ref: "PKG-2" })
			current = first
			expect((yield* http.Packages({})).value).toEqual(["PKG-1 by nobody@company.test"])
		}).pipe(Effect.scoped)
	)

	it.effect("a surface turned off is not served", () =>
		Effect.gen(function* () {
			const store = yield* memoryStore
			const fetch = yield* workerFetch(() => store, { http: false, mcp: false, context: courierFromRequest })
			const status = (path: string, init?: RequestInit) =>
				Effect.promise(() => fetch(`http://company.test${path}`, init).then((response) => response.status))
			expect(yield* status("/openapi.json")).toBe(404)
			expect(yield* status("/mcp", { method: "POST", body: "{}" })).toBe(404)
			const http = yield* Api.clientHttp(CompanyApi, { baseUrl: "http://company.test", fetch })
			expect((yield* http.Packages({})).value).toEqual([])
		}).pipe(Effect.scoped)
	)
})

describe("serve: the store's Layer", () => {
	it.effect("is built per request; one that fails to build answers 503", () =>
		Effect.gen(function* () {
			let builds = 0
			const counted = Layer.unwrap(Effect.sync(() => (builds++, InMemoryStoreLayer(registry))))
			const served = yield* serve(CompanyApi, { store: counted, context: courierFromRequest })
			const fetch = (request: Request) => HttpEffect.toWebHandler(served.fetch)(request)
			const titles = () =>
				fetch(new Request("http://company.test/queries/Packages", { method: "POST", body: "{}" }))
			expect((yield* Effect.promise(titles)).status).toBe(200)
			expect((yield* Effect.promise(titles)).status).toBe(200)
			expect(builds).toBe(2)

			const broken = yield* serve(CompanyApi, {
				store: Layer.effectDiscard(Effect.fail("no database")) as unknown as typeof counted,
			})
			const response = yield* Effect.promise(() =>
				HttpEffect.toWebHandler(broken.fetch as never)(
					new Request("http://company.test/queries/Packages", { method: "POST", body: "{}" })
				)
			)
			expect(response.status).toBe(503)
			expect(yield* Effect.promise(() => response.json())).toEqual({
				_tag: "PersistedStorageError",
				message: "The store is unavailable.",
			})
		})
	)
})
