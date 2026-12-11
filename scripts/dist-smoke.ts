#!/usr/bin/env node
/**
 * dist-smoke: the built `graph-eventstore` as a consumer sees it (T43). Run after `pnpm build`.
 *
 *   node scripts/dist-smoke.ts
 *
 * 1. Every `exports` path loads by its package name, as ESM (`import`) and as CommonJS (`require`),
 *    in a fresh Node process inside the package (so `graph-eventstore/...` resolves through `exports`).
 * 2. In each format, an append against a stale context on the memory store fails with an error that is
 *    `instanceof` the root entry's `OptimisticLockError`: shared classes exist once across entry points.
 * 3. The built graph-eventstore-sqlite (T44a), loaded the same two ways from its own package directory, fails a
 *    stale append with the core's own `OptimisticLockError`: a store package uses the core's classes, not copies.
 * 4. `test-dist/legacy-imports.ts` compiles against the built types: importing a sync, lease,
 *    replicator, push-scheduler, projector or display-alias symbol from any entry fails to compile.
 *
 * Plain Node (>= 22.18 strips the types).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkgDir = join(root, "packages", "graph-eventstore");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { name: string; exports: Record<string, unknown> };
if (!existsSync(join(pkgDir, "dist", "index.js")) || !existsSync(join(root, "packages", "graph-eventstore-sqlite", "dist", "index.js"))) {
	console.error("dist-smoke: packages/graph-eventstore/dist or packages/graph-eventstore-sqlite/dist is missing; run `pnpm build` first");
	process.exit(1);
}

const specifiers = Object.keys(pkg.exports)
	.filter((s) => s !== "./package.json")
	.map((s) => (s === "." ? pkg.name : `${pkg.name}/${s.slice(2)}`));

/** The scenario, given `load(specifier)` for the format under test. */
const scenario = (load: string) => `
const specifiers = ${JSON.stringify(specifiers)}
const modules = {}
for (const s of specifiers) {
	modules[s] = ${load}(s)
	if (Object.keys(modules[s]).length === 0) throw new Error(s + " exports nothing")
}
const { EventRegistry, EventStore, DraftEventChain, makeLineageEventFilter, OptimisticLockError } = modules[${JSON.stringify(pkg.name)}]
const { InMemoryStoreLayer } = modules[${JSON.stringify(`${pkg.name}/memory`)}]
const { Effect, Schema } = ${load}("effect")
const registry = new EventRegistry().add("Note", { payload: Schema.Struct({ text: Schema.String }), backlinks: {} })
const note = (text) => DraftEventChain.create(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const failure = await Effect.runPromise(program.pipe(Effect.provide(InMemoryStoreLayer(registry))))
if (!(failure instanceof OptimisticLockError))
	throw new Error("the memory store's failure is not the root's OptimisticLockError: " + String(failure?._tag))
console.log("  " + specifiers.length + " entries load; the memory store throws the root's OptimisticLockError")
`;

/** The SQLite store package's scenario: its failure is the core's class (one copy of the core across packages). */
const sqliteDir = join(root, "packages", "graph-eventstore-sqlite");
const storeScenario = (load: string) => `
const { EventRegistry, EventStore, DraftEventChain, makeLineageEventFilter, OptimisticLockError } = ${load}("graph-eventstore")
const { SqliteStoreLayerWith } = ${load}("graph-eventstore-sqlite")
const { SqliteClient } = ${load}("@effect/sql-sqlite-node")
const { Effect, Layer, Schema } = ${load}("effect")
const registry = new EventRegistry().add("Note", { payload: Schema.Struct({ text: Schema.String }), backlinks: {} })
const note = (text) => DraftEventChain.create(registry).add({ tag: "Note", payload: { text }, backlinks: {} })
const program = Effect.gen(function* () {
	const store = yield* EventStore
	const context = yield* store.captureContext({ notes: makeLineageEventFilter(registry, "Note") })
	yield* store.append(note("first"))
	return yield* Effect.flip(store.append(note("second"), { validatedAgainst: context }))
})
const layer = SqliteStoreLayerWith(registry).pipe(Layer.provide(SqliteClient.layer({ filename: ":memory:" })))
const failure = await Effect.runPromise(program.pipe(Effect.provide(layer)))
if (!(failure instanceof OptimisticLockError))
	throw new Error("the SQLite store's failure is not the core's OptimisticLockError: " + String(failure?._tag))
console.log("  graph-eventstore-sqlite throws the core's OptimisticLockError")
`;

const run = (format: "esm" | "cjs") => {
	console.log(`${format}:`);
	const body =
		format === "esm"
			? scenario("await import")
			: `(async () => {${scenario("require")}})().catch((e) => { console.error(e); process.exit(1) })`;
	const args = format === "esm" ? ["--input-type=module", "-e", body] : ["--input-type=commonjs", "-e", body];
	execFileSync(process.execPath, args, { cwd: pkgDir, stdio: "inherit" });
	const storeBody =
		format === "esm"
			? storeScenario("await import")
			: `(async () => {${storeScenario("require")}})().catch((e) => { console.error(e); process.exit(1) })`;
	execFileSync(process.execPath, [format === "esm" ? "--input-type=module" : "--input-type=commonjs", "-e", storeBody], {
		cwd: sqliteDir,
		stdio: "inherit",
	});
};

try {
	run("esm");
	run("cjs");
	console.log("types:");
	execFileSync(join(root, "node_modules", ".bin", "tsgo"), ["-p", join(pkgDir, "test-dist", "tsconfig.json")], { stdio: "inherit" });
	console.log("  no published entry exports a sync or projector symbol");
} catch {
	console.error("\ndist-smoke: failed");
	process.exit(1);
}
console.log("\ndist-smoke: ok");
