#!/usr/bin/env node
/**
 * api-report: writes down every workspace package's public surface.
 *
 *   node scripts/api-report.ts           write `api/<package>.api.md` (and add missing budgets)
 *   node scripts/api-report.ts --check   fail when a report is stale or a package exceeds its budget
 *
 * Packages come from `pnpm-workspace.yaml` (globs of the form `dir/*` or plain directories), so a new
 * package gets a report without editing this script. For each subpath of a package's `exports`
 * (except `./package.json`), the entry's `dist/<x>.d.ts|.js` is mapped back to `src/<x>.ts`, and the
 * TypeScript compiler API lists every exported declaration reachable from it: re-exports
 * (`export *`, `export { x } from`) are followed to their declarations, type-only exports count.
 * Each declaration is listed with its kind and source file (relative to the package; `node_modules`
 * paths shortened to the package name), sorted by name. No absolute paths, no line numbers.
 *
 * The error catalogue lists every exported class whose name ends in `Error` or that extends a
 * `…TaggedError…` constructor (`Schema.TaggedError`, `Schema.TaggedErrorClass`, `Data.TaggedError`).
 *
 * Two rules hold in both modes (T43): no declaration is exported from two entry points of a package, and
 * no entry point exports a declaration from a module `UNPUBLISHED` names (DR-15: those stay in the
 * source tree, compiled and tested, but outside every published entry point).
 *
 * An internal entry (`INTERNAL` below: the core's `./internal`, the store kit of the store packages, T44a) is
 * listed like any entry but is not public API: its declarations do not count toward the budget, and it may
 * export a declaration of an `UNPUBLISHED` module as a type only (the store layers name the sync ports in their
 * types); a value from such a module is a violation there too. It may not re-export what another entry exports.
 *
 * `api/budget.json` caps each package's count of distinct exported declarations (across all its
 * entry points). Budgets start at today's counts; todos that remove exports lower them. Write mode
 * adds a budget for a new package but never raises one: going over it is a deliberate edit.
 *
 * Plain Node (>= 22.18 strips the types); uses the root `typescript` dev dependency.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const apiDir = join(root, "api");
const budgetPath = join(apiDir, "budget.json");
const check = process.argv.includes("--check");

type Entry = { subpath: string; source: string };
type Decl = { name: string; kind: string; source: string };
type ErrorDecl = { name: string; extends: string; source: string; entries: string[] };
type Report = { pkg: string; file: string; text: string; count: number; violations: string[] };

/**
 * Per package, the source modules no entry point may export from (paths relative to the package).
 * graph-eventstore: sync and its ports, the replicator, the push scheduler, leases, the relational and
 * in-memory projectors and what only they use (DR-15, T43).
 */
const UNPUBLISHED: Record<string, RegExp> = {
	"graph-eventstore":
		/^src\/(Sync[^/]*|Replicator|ReplicationStream|StreamState|PushScheduler|ProjectorLease|LeaseSession|ProjectorSetup|ProjectorTrace|RelationalProjector|InMemoryProjector|TransientError|EventChain|DisplayAlias|projector\/.*)\.ts$/,
};

/** Per package, the entry subpaths that are internal: listed, not budgeted, type-only exports of `UNPUBLISHED` allowed. */
const INTERNAL: Record<string, ReadonlyArray<string>> = {
	"graph-eventstore": ["./internal"],
};

const posix = (p: string) => p.split(sep).join("/");

/** Package directories listed by `pnpm-workspace.yaml`'s `packages:` block. */
const workspacePackages = (): string[] => {
	const lines = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").split("\n");
	const globs: string[] = [];
	let inPackages = false;
	for (const line of lines) {
		if (/^\S/.test(line)) inPackages = /^packages:\s*$/.test(line);
		else if (inPackages) {
			const m = /^\s+-\s+["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(line);
			if (m) globs.push(m[1]!);
		}
	}
	const dirs: string[] = [];
	for (const glob of globs) {
		if (glob.startsWith("!")) continue;
		if (glob.endsWith("/*")) {
			const base = join(root, glob.slice(0, -2));
			if (!existsSync(base)) continue;
			for (const d of readdirSync(base, { withFileTypes: true }))
				if (d.isDirectory()) dirs.push(join(base, d.name));
		} else if (!glob.includes("*")) dirs.push(join(root, glob));
		else throw new Error(`api-report: unsupported workspace glob ${glob}`);
	}
	return dirs.filter((d) => existsSync(join(d, "package.json"))).sort();
};

/** `./dist/x.d.ts` (or `.js`, `.cjs`, `.mjs`) → `src/x.ts`. */
const sourceOf = (pkgDir: string, target: string): string => {
	const rel = target
		.replace(/^\.\//, "")
		.replace(/^dist\//, "src/")
		.replace(/\.d\.[cm]?ts$|\.[cm]?js$/, ".ts");
	const abs = join(pkgDir, rel);
	if (!existsSync(abs)) throw new Error(`api-report: ${posix(relative(root, pkgDir))}: no source ${rel} for ${target}`);
	return abs;
};

const firstTarget = (value: unknown): string | undefined => {
	if (typeof value === "string") return value;
	if (value && typeof value === "object") {
		const o = value as Record<string, unknown>;
		for (const key of ["types", "import", "default", "require"]) {
			const t = firstTarget(o[key]);
			if (t) return t;
		}
	}
	return undefined;
};

const entriesOf = (pkgDir: string, pkg: Record<string, unknown>): Entry[] => {
	const exp = pkg["exports"];
	const map: Record<string, unknown> =
		exp === undefined
			? { ".": pkg["types"] ?? pkg["main"] }
			: typeof exp === "string" || !Object.keys(exp as object).some((k) => k.startsWith("."))
				? { ".": exp }
				: (exp as Record<string, unknown>);
	const entries: Entry[] = [];
	for (const [subpath, value] of Object.entries(map)) {
		if (subpath === "./package.json") continue;
		const target = firstTarget(value);
		if (!target || target.endsWith(".json")) continue;
		entries.push({ subpath, source: sourceOf(pkgDir, target) });
	}
	return entries.sort((a, b) => cmp(a.subpath, b.subpath));
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const KIND: Partial<Record<ts.SyntaxKind, string>> = {
	[ts.SyntaxKind.ClassDeclaration]: "class",
	[ts.SyntaxKind.InterfaceDeclaration]: "interface",
	[ts.SyntaxKind.TypeAliasDeclaration]: "type",
	[ts.SyntaxKind.FunctionDeclaration]: "function",
	[ts.SyntaxKind.EnumDeclaration]: "enum",
	[ts.SyntaxKind.ModuleDeclaration]: "namespace",
	[ts.SyntaxKind.SourceFile]: "namespace",
	[ts.SyntaxKind.VariableDeclaration]: "const",
};

const kindOf = (d: ts.Declaration): string => {
	if (ts.isVariableDeclaration(d)) {
		const flags = ts.getCombinedNodeFlags(d);
		return flags & ts.NodeFlags.Const ? "const" : flags & ts.NodeFlags.Let ? "let" : "var";
	}
	return KIND[d.kind] ?? ts.SyntaxKind[d.kind];
};

const declSource = (pkgDir: string, file: string): string => {
	const nm = file.lastIndexOf("/node_modules/");
	if (nm >= 0) {
		const rest = file.slice(nm + "/node_modules/".length).split("/");
		return rest[0]!.startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]!;
	}
	return posix(relative(pkgDir, file));
};

const md = (s: string) => s.replace(/\|/g, "\\|");

const reportPackage = (pkgDir: string): Report | undefined => {
	const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
	const name = String(pkg["name"]);
	const entries = entriesOf(pkgDir, pkg);
	if (entries.length === 0) return undefined;

	const tsconfig = join(pkgDir, "tsconfig.json");
	let options: ts.CompilerOptions = { strict: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
	if (existsSync(tsconfig)) {
		const parsed = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, {
			...ts.sys,
			onUnRecoverableConfigFileDiagnostic: (d) => {
				throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
			},
		});
		if (parsed) options = parsed.options;
	}
	options = { ...options, noEmit: true, incremental: false, composite: false, tsBuildInfoFile: undefined, skipLibCheck: true };
	const program = ts.createProgram(entries.map((e) => e.source), options);
	const checker = program.getTypeChecker();

	/** Distinct declarations of the package: key → decl, plus the entries reaching it. */
	const all = new Map<string, Decl>();
	const errors = new Map<string, ErrorDecl>();
	const sections: string[] = [];
	const exportedFrom = new Map<string, string[]>();
	const violations: string[] = [];
	const unpublished = UNPUBLISHED[name];
	const internal = new Set(INTERNAL[name] ?? []);
	/** Distinct declarations reached from the internal entries only (not budgeted). */
	const internalOnly = new Map<string, Decl>();

	for (const entry of entries) {
		const sf = program.getSourceFile(entry.source);
		const moduleSymbol = sf && checker.getSymbolAtLocation(sf);
		if (!moduleSymbol) throw new Error(`api-report: ${name}: cannot read ${entry.source}`);
		const decls: Decl[] = [];
		for (const exported of checker.getExportsOfModule(moduleSymbol)) {
			const target = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
			const declarations = target.declarations ?? [];
			const kinds = [...new Set(declarations.map(kindOf))].sort();
			const files = [...new Set(declarations.map((d) => declSource(pkgDir, d.getSourceFile().fileName)))].sort();
			const decl: Decl = { name: exported.name, kind: kinds.join(" + ") || "unknown", source: files.join(", ") };
			decls.push(decl);
			if (internal.has(entry.subpath)) internalOnly.set(`${decl.name}\u0000${decl.source}`, decl);
			else all.set(`${decl.name}\u0000${decl.source}`, decl);
			const where = exportedFrom.get(`${decl.name}\u0000${decl.source}`) ?? [];
			where.push(entry.subpath);
			exportedFrom.set(`${decl.name}\u0000${decl.source}`, where);
			const typeOnly =
				(exported.declarations ?? []).length > 0 &&
				(exported.declarations ?? []).every((d) => ts.isTypeOnlyImportOrExportDeclaration(d));
			if (unpublished && files.some((f) => unpublished.test(f)) && !(internal.has(entry.subpath) && typeOnly))
				violations.push(`${name}: \`${entry.subpath}\` exports ${decl.name} from ${decl.source}, which no entry point may export (DR-15)`);

			for (const d of declarations) {
				if (!ts.isClassDeclaration(d)) continue;
				const heritage = (d.heritageClauses ?? [])
					.filter((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
					.flatMap((h) => h.types.map((t) => t.expression.getText(d.getSourceFile())));
				const base = heritage[0] ?? "";
				if (!exported.name.endsWith("Error") && !/TaggedError/.test(base)) continue;
				const key = `${exported.name}\u0000${decl.source}`;
				const head = /^[\w.]+/.exec(base.replace(/\s+/g, ""))?.[0] ?? "";
				const prev = errors.get(key);
				if (prev) prev.entries.push(entry.subpath);
				else errors.set(key, { name: exported.name, extends: head, source: decl.source, entries: [entry.subpath] });
			}
		}
		decls.sort((a, b) => cmp(a.name, b.name) || cmp(a.source, b.source));
		const rows = decls.map((d) => `| \`${md(d.name)}\` | ${d.kind} | \`${d.source}\` |`);
		sections.push(
			[
				`## \`${entry.subpath}\``,
				"",
				`Source: \`${posix(relative(pkgDir, entry.source))}\` · ${decls.length} exports${internal.has(entry.subpath) ? " · internal (not public API, not budgeted)" : ""}`,
				"",
				"| Name | Kind | Source |",
				"|---|---|---|",
				...rows,
			].join("\n"),
		);
	}

	for (const [key, where] of exportedFrom)
		if (where.length > 1) {
			const [n, source] = key.split("\u0000");
			violations.push(`${name}: ${n} (${source}) is exported from ${where.length} entry points: ${where.join(", ")}`);
		}

	const errorRows = [...errors.values()]
		.sort((a, b) => cmp(a.name, b.name) || cmp(a.source, b.source))
		.map((e) => `| \`${md(e.name)}\` | ${e.extends ? `\`${md(e.extends)}\`` : "—"} | \`${e.source}\` | ${e.entries.map((s) => `\`${s}\``).join(", ")} |`);

	const text = [
		`# API report: \`${name}\``,
		"",
		"<!-- Generated by `pnpm api-report` (scripts/api-report.ts). Do not edit by hand. -->",
		"",
		`${all.size} distinct exported declarations across ${entries.length - internal.size} entry point${entries.length - internal.size === 1 ? "" : "s"} (budget in \`api/budget.json\`)${internal.size > 0 ? `, plus ${internalOnly.size} in the internal entr${internal.size === 1 ? "y" : "ies"} ${[...internal].map((s) => `\`${s}\``).join(", ")}` : ""}.`,
		"",
		...sections.flatMap((s) => [s, ""]),
		"## Error catalogue",
		"",
		"Exported classes whose name ends in `Error` or that extend a `TaggedError` constructor.",
		"",
		...(errorRows.length === 0
			? ["None."]
			: ["| Name | Extends | Source | Entry points |", "|---|---|---|---|", ...errorRows]),
		"",
	].join("\n");

	const file = `${name.replace(/^@/, "").replace(/\//g, "-")}.api.md`;
	return { pkg: name, file, text, count: all.size, violations };
};

const reports = workspacePackages()
	.map(reportPackage)
	.filter((r): r is Report => r !== undefined);

const budgets: Record<string, number> = existsSync(budgetPath)
	? (JSON.parse(readFileSync(budgetPath, "utf8")) as Record<string, number>)
	: {};

const problems: string[] = [];
const rel = (f: string) => posix(relative(root, f));

const known = new Set(reports.map((r) => r.file));
const stale = existsSync(apiDir) ? readdirSync(apiDir).filter((f) => f.endsWith(".api.md") && !known.has(f)) : [];

if (check) {
	for (const r of reports) {
		const path = join(apiDir, r.file);
		const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
		if (current === undefined) problems.push(`${rel(path)} is missing`);
		else if (current !== r.text) {
			const want = new Set(r.text.split("\n"));
			const have = new Set(current.split("\n"));
			const added = r.text.split("\n").filter((l) => !have.has(l));
			const removed = current.split("\n").filter((l) => !want.has(l));
			problems.push(
				[`${rel(path)} is stale:`, ...added.map((l) => `  + ${l}`), ...removed.map((l) => `  - ${l}`)].join("\n"),
			);
		}
		if (budgets[r.pkg] === undefined) problems.push(`api/budget.json has no budget for ${r.pkg}`);
	}
	for (const f of stale) problems.push(`api/${f} belongs to no workspace package`);
	for (const name of Object.keys(budgets))
		if (!reports.some((r) => r.pkg === name)) problems.push(`api/budget.json names ${name}, which has no report`);
} else {
	mkdirSync(apiDir, { recursive: true });
	for (const r of reports) {
		writeFileSync(join(apiDir, r.file), r.text);
		if (budgets[r.pkg] === undefined) budgets[r.pkg] = r.count;
	}
	const sorted = Object.fromEntries(Object.entries(budgets).sort(([a], [b]) => cmp(a, b)));
	writeFileSync(budgetPath, `${JSON.stringify(sorted, null, "\t")}\n`);
	for (const f of stale) problems.push(`api/${f} belongs to no workspace package; delete it`);
	console.log(`api-report: wrote ${reports.map((r) => `api/${r.file} (${r.count})`).join(", ")}`);
}

for (const r of reports) problems.push(...r.violations);

for (const r of reports)
	if (budgets[r.pkg] !== undefined && r.count > budgets[r.pkg]!)
		problems.push(
			`${r.pkg} exports ${r.count} declarations, over its budget of ${budgets[r.pkg]} in api/budget.json (raise it only deliberately)`,
		);

if (problems.length > 0) {
	console.error(problems.join("\n"));
	if (check) console.error("\napi-report: run `pnpm api-report` and commit api/ (budgets are edited by hand).");
	process.exit(1);
}
if (check) console.log(`api-report: ${reports.map((r) => `${r.pkg} ${r.count}/${budgets[r.pkg]}`).join(", ")}; up to date`);

