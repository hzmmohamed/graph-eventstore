#!/usr/bin/env node
/**
 * pack-smoke: the packages as npm would publish them, installed into a scratch project (T47).
 *
 *   node scripts/pack-smoke.ts [--keep]
 *
 * 1. Packs every public workspace package with `pnpm pack` (its `prepack` builds it; pnpm rewrites the
 *    `workspace:` ranges to versions) and runs `npm publish --dry-run` on each tarball, printing the file list.
 * 2. Checks each packed manifest: no `workspace:` range left, not private, a LICENSE, and every `exports`
 *    target (both formats' code and types) present in the tarball.
 * 3. Installs the core and json-logic-effect tarballs, with `effect`, into a scratch project outside the
 *    workspace, copies the walkthrough (`packages/graph-eventstore/examples/library-loans.ts` and
 *    `examples/library/`) with its `../src/*.js` imports rewritten to the package's entries
 *    (`graph-eventstore`, `graph-eventstore/memory`), refuses a cast in it, type-checks it strictly against
 *    the installed types, compiles and runs it: the core and the memory store, used as a consumer would.
 *
 * The scratch install takes `effect` and the core's dependencies from the registry (pnpm, `--prefer-offline`).
 * Plain Node (>= 22.18 strips the types).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const work = mkdtempSync(join(tmpdir(), "ges-pack-smoke-"));
const tarballs = join(work, "tarballs");
mkdirSync(tarballs);

const failures: string[] = [];
const run = (cmd: string, args: string[], cwd: string, quiet = false): string =>
	execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "inherit"] });

/** Package directories of `pnpm-workspace.yaml`'s `packages:` globs (`packages/*` today). */
const packageDirs = (): string[] => {
	const yaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
	const globs = [...yaml.matchAll(/^\s+-\s+["']?([^"'#\n]+?)["']?\s*$/gm)].map((m) => m[1]!).filter((g) => g.startsWith("packages"));
	return globs.flatMap((g) => {
		if (!g.endsWith("/*")) return [join(root, g)];
		const base = join(root, g.slice(0, -2));
		return readdirSync(base).map((d) => join(base, d));
	}).filter((d) => existsSync(join(d, "package.json")));
};

type Manifest = { name: string; version: string; private?: boolean; exports?: Record<string, unknown> } & Record<string, unknown>;

const targetsOf = (value: unknown): string[] =>
	typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(targetsOf) : [];

// 1–2. Pack, dry-run publish, check each tarball.
const packed = new Map<string, string>();
for (const dir of packageDirs()) {
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;
	if (pkg.private) continue;
	console.log(`\n== ${pkg.name}@${pkg.version}`);
	run("pnpm", ["pack", "--pack-destination", tarballs], dir, true);
	const tgz = readdirSync(tarballs).find((f) => f.startsWith(`${pkg.name}-${pkg.version}`) && f.endsWith(".tgz"));
	if (!tgz) {
		failures.push(`${pkg.name}: pnpm pack wrote no tarball`);
		continue;
	}
	const file = join(tarballs, tgz);
	packed.set(pkg.name, file);

	// npm lists the tarball's files ("Tarball Contents") on stderr; --ignore-scripts: the tarball is already built.
	const dry = spawnSync("npm", ["publish", "--dry-run", "--ignore-scripts", "--tag", "smoke", file], { cwd: work, encoding: "utf8" });
	if (dry.status !== 0) {
		failures.push(`${pkg.name}: npm publish --dry-run failed:\n${dry.stderr}`);
		continue;
	}
	const notices = dry.stderr.split("\n").map((l) => l.replace(/^npm notice ?/, ""));
	const from = notices.findIndex((l) => l.startsWith("Tarball Contents"));
	const to = notices.findIndex((l) => l.startsWith("Tarball Details"));
	console.log("  npm publish --dry-run: Tarball Contents");
	for (const l of notices.slice(from + 1, to)) if (l.trim()) console.log(`    ${l.trim()}`);
	const listing = execFileSync("tar", ["-tzf", file], { encoding: "utf8" })
		.split("\n")
		.filter(Boolean)
		.map((f) => f.replace(/^package\//, ""));

	const manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" })) as Manifest;
	const text = JSON.stringify(manifest);
	if (text.includes("workspace:")) failures.push(`${pkg.name}: the packed package.json keeps a workspace: range`);
	if (manifest.private) failures.push(`${pkg.name}: the packed package.json is private`);
	if (!listing.includes("LICENSE")) failures.push(`${pkg.name}: no LICENSE in the tarball`);
	if (!listing.some((f) => f.startsWith("dist/"))) failures.push(`${pkg.name}: no dist/ in the tarball`);
	for (const target of [...targetsOf(manifest.exports), ...targetsOf(manifest["main"]), ...targetsOf(manifest["types"])]) {
		const path = target.replace(/^\.\//, "");
		if (!listing.includes(path)) failures.push(`${pkg.name}: ${target} (from package.json) is not in the tarball`);
	}
}

// 3. A scratch project outside the workspace: the core and the memory store, by package name.
console.log("\n== scratch project: the walkthrough against the packed core");
const core = packed.get("graph-eventstore");
const jsonLogic = packed.get("json-logic-effect");
if (!core || !jsonLogic) failures.push("the core or json-logic-effect was not packed");
else {
	const app = join(work, "app");
	mkdirSync(join(app, "src", "library"), { recursive: true });
	const coreDev = (JSON.parse(readFileSync(join(root, "packages", "graph-eventstore", "package.json"), "utf8")) as {
		devDependencies: Record<string, string>;
	}).devDependencies;
	writeFileSync(
		join(app, "package.json"),
		JSON.stringify(
			{
				name: "pack-smoke-app",
				private: true,
				type: "module",
				dependencies: { effect: coreDev["effect"], "graph-eventstore": `file:${core}`, "json-logic-effect": `file:${jsonLogic}` },
				// The walkthrough reads `process.exitCode`.
				devDependencies: { "@types/node": coreDev["@types/node"] },
			},
			null,
			2
		)
	);
	// The core depends on json-logic-effect by version; this registry does not have it yet, so the tarball stands in.
	writeFileSync(join(app, "pnpm-workspace.yaml"), `overrides:\n  json-logic-effect: "file:${jsonLogic}"\n`);

	// The walkthrough, its imports of the core's source rewritten to the package's entries.
	const examples = join(root, "packages", "graph-eventstore", "examples");
	const rewrite = (source: string, file: string): string => {
		const out = source.replace(
			/^import (type )?(\* as (\w+)|\{[^}]*\}) from "(?:\.\.\/)+src\/([\w/]+)\.js"$/gm,
			(_m, type: string | undefined, clause: string, ns: string | undefined, module: string) => {
				const entry = module === "EventStoreMemory" ? "graph-eventstore/memory" : "graph-eventstore";
				return `import ${type ?? ""}${ns ? `{ ${ns} }` : clause} from "${entry}"`;
			}
		);
		if (/from "(\.\.\/)+src\//.test(out)) failures.push(`${file}: an import of the core's source is left after the rewrite`);
		// A type assertion other than `as const`, outside imports (whose `as` renames) and comments.
		const cast = out.split("\n").find((line) => !/^\s*(import\b|\/\/|\*|\/\*)/.test(line) && /\bas\s+(?!const\b)[\w{([]/.test(line));
		if (cast) failures.push(`${file}: a cast: ${cast.trim()}`);
		return out;
	};
	writeFileSync(join(app, "src", "library-loans.ts"), rewrite(readFileSync(join(examples, "library-loans.ts"), "utf8"), "library-loans.ts"));
	for (const f of readdirSync(join(examples, "library")).filter((f) => f.endsWith(".ts")))
		writeFileSync(join(app, "src", "library", f), rewrite(readFileSync(join(examples, "library", f), "utf8"), `library/${f}`));
	writeFileSync(
		join(app, "tsconfig.json"),
		JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					lib: ["ES2022", "DOM"],
					// The core's own settings (strict, exactOptionalPropertyTypes off), but the installed declarations
					// are checked too.
					strict: true,
					skipLibCheck: false,
					types: ["node"],
					outDir: "out",
					rootDir: "src",
				},
				include: ["src"],
			},
			null,
			2
		)
	);
	try {
		run("pnpm", ["install", "--prefer-offline", "--config.confirmModulesPurge=false"], app, true);
		const tsc = join(root, "node_modules", ".bin", "tsc");
		run(tsc, ["-p", app], app);
		console.log("  type-checks strictly against the installed types (skipLibCheck off), with no cast");
		const output = run(process.execPath, [join(app, "out", "library-loans.js")], app);
		if (!output.includes("Open loans of")) failures.push("the walkthrough ran but printed no open loans");
		console.log(output.trimEnd().split("\n").map((l) => `  | ${l}`).join("\n"));
		console.log("  runs on the installed tarballs");
	} catch (e) {
		failures.push(`scratch project: ${(e as { stderr?: string; stdout?: string }).stdout ?? ""}${(e as { stderr?: string }).stderr ?? String(e)}`);
	}
}

if (keep) console.log(`\nkept ${work}`);
else rmSync(work, { recursive: true, force: true });
if (failures.length > 0) {
	console.error(`\npack-smoke: failed\n${failures.map((f) => `  - ${f}`).join("\n")}`);
	process.exit(1);
}
console.log(`\npack-smoke: ok (${packed.size} packages: ${[...packed.keys()].map((n) => basename(n)).join(", ")})`);
