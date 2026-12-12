// L13, done when: under `alchemy dev`, the generated HTTP client (`Api.clientHttp`) and an MCP client (`McpClient`)
// reach the same Worker (`GraphCloudflare.serve`) and run the same command and query. L05a's part: the Worker
// appends and queries through the Postgres store's Layer against a local Postgres (compose.yaml's Postgres 16, the
// stack's `dev` origin), with no environment variable written by hand. `serve` itself, without workerd, is
// `graph-eventstore-alchemy`'s `src/test/serve.test.ts`.
//
// It starts `alchemy dev` (workerd), so it runs only when asked: `GES_ALCHEMY_DEV=1 pnpm test` with
// `docker compose up -d` at the repository root.
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { McpClient, McpProtocol } from "effect/ai"
import type { McpSchema } from "effect/ai"
import { FetchHttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { Api } from "graph-eventstore-api"
import { PostgresStoreLayer } from "graph-eventstore-postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { commandNames, company, CompanyApi, queryNames, tableName } from "../src/Company.ts"

const enabled = process.env["GES_ALCHEMY_DEV"] === "1"

/** The stack's `dev` origin (`src/Db.ts`). */
const devOrigin = "postgres://postgres:password@localhost:5416/ges"

/** The deploy step's part (L07 will own it): the schema, then an empty table. */
const deploySchema = Effect.gen(function* () {
	yield* Effect.scoped(Layer.build(PostgresStoreLayer(company, { tableName, live: false, migrate: true })))
	const sql = yield* SqlClient.SqlClient
	yield* sql`DELETE FROM ${sql(tableName)}`
}).pipe(Effect.provide(PgClient.layer({ url: Redacted.make(devOrigin) })))

/** Starts `alchemy dev` in this example and answers the Worker's URL once it is ready. */
const alchemyDev = (): Promise<{ readonly child: ChildProcess; readonly url: string; readonly log: () => string }> =>
	new Promise((resolve, reject) => {
		const cwd = join(dirname(fileURLToPath(import.meta.url)), "..")
		const child = spawn("pnpm", ["exec", "alchemy", "dev"], {
			cwd,
			// Its own process group, so the teardown stops workerd too. No telemetry from a test run.
			detached: true,
			env: { ...process.env, CI: "1", DO_NOT_TRACK: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		})
		let output = ""
		const timer = setTimeout(() => reject(new Error(`alchemy dev not ready after 180 s:\n${output}`)), 180_000)
		const onData = (chunk: Buffer) => {
			output += chunk.toString()
			const ready = /\[Api\] ready at (http:\/\/\S+)/.exec(output)
			if (ready !== null) {
				clearTimeout(timer)
				resolve({ child, url: ready[1]!, log: () => output })
			}
		}
		child.stdout!.on("data", onData)
		child.stderr!.on("data", onData)
		child.on("exit", (code) => {
			clearTimeout(timer)
			reject(new Error(`alchemy dev exited (${code}):\n${output}`))
		})
	})

describe.skipIf(!enabled)(`the Worker under alchemy dev${enabled ? "" : " (skipped: set GES_ALCHEMY_DEV=1)"}`, () => {
	let dev: Awaited<ReturnType<typeof alchemyDev>>

	beforeAll(async () => {
		await Effect.runPromise(deploySchema)
		dev = await alchemyDev()
	}, 240_000)

	// Ctrl+C, as a developer stops it: alchemy dev tears its stack down, workerd included.
	afterAll(async () => {
		const pid = dev?.child.pid
		if (pid === undefined || dev.child.exitCode !== null) return
		const exited = new Promise<void>((resolve) => dev.child.once("exit", () => resolve()))
		process.kill(-pid, "SIGINT")
		await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))])
		if (dev.child.exitCode === null) process.kill(-pid, "SIGKILL")
	}, 60_000)

	/** A tool result's first text block, parsed as JSON. */
	const jsonOf = (result: McpSchema.CallToolResult): any => {
		const [first] = result.content
		return first?.type === "text" ? JSON.parse(first.text) : undefined
	}

	it("the generated HTTP client and an MCP client reach the same Worker and run the same command and query", async () => {
		const run = <A>(effect: Effect.Effect<A, unknown, any>) =>
			Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(FetchHttpClient.layer)) as Effect.Effect<A>)

		// The generated HTTP client, over the RPC group.
		const viaHttp = await run(
			Effect.gen(function* () {
				const client = yield* Api.clientHttp(CompanyApi, { baseUrl: dev.url, headers: { "x-courier": "Ada" } })
				// A package can be scanned only on an assignment and a shift: the depot, a courier, both, first.
				const depot = (yield* client.OpenDepot({ name: "Rotterdam West", city: "Rotterdam" })).namedIds.depot
				const courier = (yield* client.OnboardCourier({ depot, name: "Ada" })).namedIds.courier
				const { namedIds } = yield* client.RegisterPackage({ ref: "PKG-1" })
				const assignment = (yield* client.AssignPackage({ package: namedIds.pkg, courier })).namedIds.assignment
				const shift = (yield* client.StartShift({ courier, day: "2026-12-12", everySeconds: 30 })).namedIds.shift
				const scan = yield* client.ScanPackage({ assignment, shift, at: "Cairo" })
				const scans = yield* client.Scans({ pkg: namedIds.pkg })
				return { pkg: namedIds.pkg, assignment, shift, scan: scan.namedIds.scan, scans: scans.value }
			})
		)
		expect(viaHttp.scans).toEqual([{ id: viaHttp.scan, at: "Cairo", by: "Ada" }])

		// An MCP client, on the same Worker: the same command, then the same query sees both scans.
		const viaMcp = await run(
			Effect.gen(function* () {
				const transport = yield* McpClient.http({
					url: new URL("/mcp", dev.url).toString(),
					protocol: McpProtocol.v2025_11_25,
					headers: { "x-courier": "Grace" },
				})
				const client = yield* McpClient.make({ name: "dev.test", version: "0.0.0" }).pipe(
					Effect.provideService(McpClient.Transport, transport)
				)
				const tools = yield* client.listTools()
				const call = (name: string, args: Record<string, unknown>) =>
					client.callTool({ tool: tools.find((tool) => tool.name === name)!, arguments: args })
				const scan = yield* call("ScanPackage", {
					assignment: viaHttp.assignment,
					shift: viaHttp.shift,
					at: "Rotterdam",
				})
				const scans = yield* call("Scans", { pkg: viaHttp.pkg })
				return {
					tools: tools.map((tool) => tool.name),
					scan: jsonOf(scan).namedIds.scan as string,
					scans: jsonOf(scans).value,
				}
			})
		)
		expect(viaMcp.tools).toEqual([...commandNames, ...queryNames])
		expect(viaMcp.scans).toEqual([
			{ id: viaHttp.scan, at: "Cairo", by: "Ada" },
			{ id: viaMcp.scan, at: "Rotterdam", by: "Grace" },
		])
	}, 60_000)

	it("the HTTP endpoints answer beside them, with the commit token in a header and the OpenAPI document", async () => {
		const post = (path: string, body: unknown) =>
			fetch(new URL(path, dev.url), {
				method: "POST",
				headers: { "content-type": "application/json", "x-courier": "Linus" },
				body: JSON.stringify(body),
			})
		const registered = await post("/commands/RegisterPackage", { ref: "PKG-2" })
		const body = (await registered.json()) as { namedIds: { pkg: string }; position: string }
		expect(registered.status, JSON.stringify(body)).toBe(200)
		expect(registered.headers.get("graph-commit-token")).toBe(body.position)

		const scans = await post("/queries/Scans", { pkg: body.namedIds.pkg })
		expect(scans.status).toBe(200)
		expect(((await scans.json()) as { value: unknown }).value).toEqual([])

		const document = (await (await fetch(new URL("/openapi.json", dev.url))).json()) as { paths: object }
		expect(Object.keys(document.paths)).toEqual([
			...commandNames.map((name) => `/commands/${name}`),
			...queryNames.map((name) => `/queries/${name}`),
		])
	}, 60_000)
})
