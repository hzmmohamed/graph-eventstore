// L05a, done when: under `alchemy dev`, the Worker appends and queries through the Postgres store's Layer against a
// local Postgres (compose.yaml's Postgres 16, the stack's `dev` origin), with no environment variable written by hand.
// The contract tests through the same Layer are `graph-eventstore-alchemy`'s `src/test/WorkerPostgres.test.ts`.
//
// It starts `alchemy dev` (workerd), so it runs only when asked: `GES_ALCHEMY_DEV=1 pnpm test` with
// `docker compose up -d` at the repository root.
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { PgClient } from "@effect/sql-pg"
import { Effect, Layer, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { PostgresStoreLayer } from "graph-eventstore-postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { company, tableName } from "../src/Company.ts"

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

	const call = async (method: "GET" | "POST", path: string) => {
		const response = await fetch(new URL(path, dev.url), { method })
		const body = (await response.json()) as Record<string, unknown>
		expect(response.status, JSON.stringify(body)).toBe(200)
		return body
	}

	it("appends through the Layer and queries what it appended, across requests", async () => {
		const { id: pkg } = (await call("POST", "/packages?ref=PKG-1")) as { id: string }
		const { id: cairo } = (await call("POST", `/packages/${pkg}/scans?at=Cairo`)) as { id: string }
		const { id: rotterdam } = (await call("POST", `/packages/${pkg}/scans?at=Rotterdam`)) as { id: string }
		expect(await call("GET", `/packages/${pkg}/scans`)).toEqual({
			scans: [
				{ id: cairo, at: "Cairo" },
				{ id: rotterdam, at: "Rotterdam" },
			],
		})
	}, 60_000)
})
