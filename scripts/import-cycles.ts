#!/usr/bin/env node
/**
 * import-cycles: the import graph of each workspace package's `src/` (tests excluded).
 *
 *   node scripts/import-cycles.ts            print every cycle (strongly connected component) and check the rules
 *
 * Edges are relative imports and re-exports (`import`, `export … from`, `import()`), each marked as a value
 * or a type-only edge (`import type`, `export type`, or named bindings that are all `type`). Cycles are
 * reported counting both kinds; value-only cycles are listed separately.
 *
 * Fails (exit 1) when, in `packages/graph-eventstore/src`:
 *   - a cycle contains `EventStore.ts` and a `Sync*.ts` file other than `SyncPorts.ts` (T16: the
 *     store contract must not need the sync modules, and they need the store). `SyncPorts.ts` is the store's
 *     side of the seam: it imports only `effect` and contract modules, so it sits inside the contract's own
 *     type cycle by design, and the sync modules depend on it, never the reverse;
 *   - `memory.ts` reaches `SyncClient.ts`, `PushScheduler.ts` or `ReplicationStream.ts` through value
 *     imports (T16: the memory entry point must not load the sync client);
 *   - `index.ts` (the root entry) reaches, through value imports, a module that imports `@effect/sql-pg`,
 *     `pg`, `pgsql-parser`, `effect-wide-event` or `effect/rpc` (T43: `import "graph-eventstore"` loads no
 *     SQL driver, parser, RPC or wide-event logging);
 *   - any published entry of the package (its `package.json` `exports`: `memory.ts`, the store kit
 *     `internal/index.ts`) reaches, through value imports, a SQL driver (`@effect/sql-pg`, `pg`,
 *     `@effect/sql-sqlite-node`): the drivers belong to graph-eventstore-postgres and -sqlite (T44a).
 *
 * Plain Node (>= 22.18 strips the types); uses the root `typescript` dev dependency to parse.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const posix = (p: string) => p.split(sep).join("/");

type Edge = { to: string; value: boolean };
type Graph = Map<string, Edge[]>;
/** Per module, the packages it imports by value (bare specifiers, subpaths kept). */
const externals = new Map<string, Set<string>>();

const listSources = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return name === "test" || name === "node_modules" ? [] : listSources(path);
		return /\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
	});

const resolveImport = (from: string, spec: string): string | undefined => {
	if (!spec.startsWith(".")) return undefined;
	const base = resolve(dirname(from), spec);
	const stem = base.replace(/\.(js|ts|mjs|mts)$/, "");
	for (const candidate of [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), join(stem, "index.ts")]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
};

const importsOf = (file: string): { spec: string; value: boolean }[] => {
	const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
	const out: { spec: string; value: boolean }[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			let value = true;
			if (clause) {
				if (clause.isTypeOnly) value = false;
				else if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
					const els = clause.namedBindings.elements;
					value = els.length === 0 || els.some((e) => !e.isTypeOnly);
				}
			}
			out.push({ spec: node.moduleSpecifier.text, value });
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			let value = !node.isTypeOnly;
			if (value && node.exportClause && ts.isNamedExports(node.exportClause)) {
				const els = node.exportClause.elements;
				value = els.length === 0 || els.some((e) => !e.isTypeOnly);
			}
			out.push({ spec: node.moduleSpecifier.text, value });
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] &&
			ts.isStringLiteral(node.arguments[0])
		) {
			out.push({ spec: node.arguments[0].text, value: true });
		} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
			out.push({ spec: node.argument.literal.text, value: false });
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return out;
};

const buildGraph = (srcDir: string): Graph => {
	const graph: Graph = new Map();
	for (const file of listSources(srcDir)) {
		const edges = new Map<string, boolean>();
		const outside = new Set<string>();
		for (const { spec, value } of importsOf(file)) {
			const to = resolveImport(file, spec);
			if (to && to !== file) edges.set(to, (edges.get(to) ?? false) || value);
			else if (!to && value && !spec.startsWith(".")) outside.add(spec);
		}
		externals.set(file, outside);
		graph.set(file, [...edges].map(([to, value]) => ({ to, value })));
	}
	return graph;
};

/** Tarjan's strongly connected components; returns only the components with a cycle. */
const cycles = (graph: Graph, valueOnly: boolean): string[][] => {
	let index = 0;
	const idx = new Map<string, number>();
	const low = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const out: string[][] = [];
	const strong = (v: string): void => {
		idx.set(v, index);
		low.set(v, index);
		index++;
		stack.push(v);
		onStack.add(v);
		for (const { to, value } of graph.get(v) ?? []) {
			if (valueOnly && !value) continue;
			if (!graph.has(to)) continue;
			if (!idx.has(to)) {
				strong(to);
				low.set(v, Math.min(low.get(v)!, low.get(to)!));
			} else if (onStack.has(to)) low.set(v, Math.min(low.get(v)!, idx.get(to)!));
		}
		if (low.get(v) === idx.get(v)) {
			const component: string[] = [];
			let w: string;
			do {
				w = stack.pop()!;
				onStack.delete(w);
				component.push(w);
			} while (w !== v);
			if (component.length > 1) out.push(component);
		}
	};
	for (const v of [...graph.keys()].sort()) if (!idx.has(v)) strong(v);
	return out;
};

/** Value-import path from `from` to the first module `to` accepts, if any (breadth-first, so the shortest). */
const valuePath = (graph: Graph, from: string, to: string | ((v: string) => boolean)): string[] | undefined => {
	const prev = new Map<string, string>([[from, from]]);
	const queue = [from];
	const found = typeof to === "string" ? (v: string) => v === to : to;
	while (queue.length > 0) {
		const v = queue.shift()!;
		if (found(v)) {
			const path = [v];
			let w = v;
			while (w !== from) path.unshift((w = prev.get(w)!));
			return path;
		}
		for (const { to: next, value } of graph.get(v) ?? []) {
			if (value && !prev.has(next)) {
				prev.set(next, v);
				queue.push(next);
			}
		}
	}
	return undefined;
};

const packagesDir = join(root, "packages");
const failures: string[] = [];

for (const pkg of readdirSync(packagesDir).sort()) {
	const srcDir = join(packagesDir, pkg, "src");
	if (!existsSync(srcDir)) continue;
	const graph = buildGraph(srcDir);
	const name = (f: string) => posix(relative(srcDir, f)).replace(/\.tsx?$/, "");
	const show = (c: string[]) => c.map(name).sort().join(", ");

	const all = cycles(graph, false);
	const value = cycles(graph, true);
	console.log(`${pkg}: ${graph.size} modules, ${all.length} cycle(s) counting type imports, ${value.length} of value imports`);
	for (const c of all) console.log(`  cycle (${c.length}): ${show(c)}`);
	for (const c of value) console.log(`  value cycle (${c.length}): ${show(c)}`);

	if (pkg !== "graph-eventstore") continue;
	const gesc = join(srcDir, "EventStore.ts");
	for (const c of all) {
		const sync = c.filter((f) => /^Sync(?!Ports\.ts$)[^/]*\.ts$/.test(posix(relative(srcDir, f))));
		if (c.includes(gesc) && sync.length > 0) {
			failures.push(`${pkg}: a cycle contains EventStore and ${sync.map(name).join(", ")}: ${show(c)}`);
		}
	}
	const memory = join(srcDir, "memory.ts");
	for (const target of ["SyncClient.ts", "PushScheduler.ts", "ReplicationStream.ts"]) {
		const path = valuePath(graph, memory, join(srcDir, target));
		if (path) failures.push(`${pkg}: memory.ts reaches ${target} by value imports: ${path.map(name).join(" -> ")}`);
	}
	const index = join(srcDir, "index.ts");
	for (const forbidden of ["@effect/sql-pg", "pg", "pgsql-parser", "effect-wide-event", "effect/rpc"]) {
		const matches = (spec: string) => spec === forbidden || spec.startsWith(`${forbidden}/`);
		const path = valuePath(graph, index, (v) => [...(externals.get(v) ?? [])].some(matches));
		if (path)
			failures.push(`${pkg}: index.ts reaches ${forbidden} by value imports: ${path.map(name).join(" -> ")} -> ${forbidden}`);
		else console.log(`  index.ts reaches no ${forbidden}`);
	}
	const pkgJson = JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf8")) as { exports: Record<string, unknown> };
	for (const [subpath, target] of Object.entries(pkgJson.exports)) {
		if (subpath === "./package.json" || subpath === ".") continue;
		// `exports` maps a subpath to a string, `{ types, import, … }`, or per format `{ import: { types }, require: … }`.
		const t = target as { types?: string; import?: { types?: string } | string };
		const types =
			typeof target === "string" ? target : (t.types ?? (typeof t.import === "object" ? t.import.types : t.import));
		if (!types) continue;
		const entry = join(srcDir, types.replace(/^\.\/dist\//, "").replace(/\.d\.ts$/, ".ts"));
		if (!existsSync(entry)) {
			failures.push(`${pkg}: no source ${name(entry)} for the entry ${subpath}`);
			continue;
		}
		let clean = true;
		for (const driver of ["@effect/sql-pg", "pg", "@effect/sql-sqlite-node"]) {
			const matches = (spec: string) => spec === driver || spec.startsWith(`${driver}/`);
			const path = valuePath(graph, entry, (v) => [...(externals.get(v) ?? [])].some(matches));
			if (path) {
				clean = false;
				failures.push(`${pkg}: the entry ${subpath} reaches ${driver} by value imports: ${path.map(name).join(" -> ")} -> ${driver}`);
			}
		}
		if (clean) console.log(`  ${subpath} (${name(entry)}) reaches no SQL driver`);
	}
}

if (failures.length > 0) {
	console.error("\nimport-cycles: failed");
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log("\nimport-cycles: ok");
