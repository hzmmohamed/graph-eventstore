#!/usr/bin/env node
/**
 * licence-check: the licences of what a consumer installs, against an allow-list (REL03, RELEASING.md).
 *
 *   node scripts/licence-check.ts [--input <file>]
 *
 * Checks three sets, all of which reach a consumer's `node_modules`:
 *   1. the production dependency tree of every workspace package (`pnpm -r licenses list --json --prod`:
 *      `dependencies` and `optionalDependencies`, transitively; dev dependencies are not shipped);
 *   2. each public workspace package's own `license`;
 *   3. each public workspace package's direct peer dependencies (`effect`, `@effect/*`, `pg`, `alchemy`, …), read
 *      from the copy installed beside the package (`<package>/node_modules/<peer>/package.json`).
 *
 * A licence passes when it is on `ALLOWED` (MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0). An SPDX expression
 * passes when one side of each `OR` passes and every side of each `AND` does. A package on `EXCEPTIONS` passes
 * whatever its licence, and is printed with its reason. Anything else fails (exit 1), naming the package, its
 * version and its licence.
 *
 * `--input <file>` reads set 1 from a saved `pnpm licenses list --json` output instead of running pnpm (sets 2
 * and 3 are still read from the workspace); `scripts/licence-check.test.ts` uses it to show a disallowed licence
 * fails. Plain Node (>= 22.18 strips the types).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ALLOWED: ReadonlySet<string> = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0"]);

/** Packages allowed whatever their licence, with the reason. Checked by name only. */
export const EXCEPTIONS: ReadonlyMap<string, string> = new Map([
	[
		"effect-wide-event",
		"licence under review (DR-31, docs/decisions/README.md); not a dependency of any 0.1 package, kept here so its return is not blocked before DR-31 is decided",
	],
]);

/** Whether an SPDX licence expression is satisfied by the allow-list. */
export const isAllowed = (expression: string): boolean => {
	const expr = expression.trim().replace(/^\((.*)\)$/, "$1").trim();
	const or = splitTop(expr, "OR");
	if (or.length > 1) return or.some(isAllowed);
	const and = splitTop(expr, "AND");
	if (and.length > 1) return and.every(isAllowed);
	return ALLOWED.has(expr);
};

/** Splits on ` OP ` outside parentheses. */
const splitTop = (expr: string, op: "AND" | "OR"): string[] => {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < expr.length; i++) {
		const c = expr[i];
		if (c === "(") depth++;
		else if (c === ")") depth--;
		else if (depth === 0 && expr.startsWith(` ${op} `, i)) {
			parts.push(expr.slice(start, i));
			start = i + op.length + 2;
			i = start - 1;
		}
	}
	parts.push(expr.slice(start));
	return parts.map((p) => p.trim());
};

type Entry = { name: string; version: string; licence: string; via: string };

/** `pnpm licenses list --json`: `{ [licence]: [{ name, versions, … }] }`. */
type PnpmLicences = Record<string, { name: string; versions: string[] }[]>;

const fromPnpm = (json: PnpmLicences): Entry[] =>
	Object.entries(json).flatMap(([licence, pkgs]) =>
		pkgs.flatMap((p) => p.versions.map((version) => ({ name: p.name, version, licence, via: "production dependency" }))),
	);

const root = resolve(import.meta.dirname, "..");

type Manifest = {
	name: string;
	version: string;
	private?: boolean;
	license?: string;
	peerDependencies?: Record<string, string>;
};

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

const workspacePackages = (): { dir: string; pkg: Manifest }[] =>
	readdirSync(join(root, "packages"))
		.map((d) => join(root, "packages", d))
		.filter((dir) => existsSync(join(dir, "package.json")))
		.map((dir) => ({ dir, pkg: readJson<Manifest>(join(dir, "package.json")) }))
		.filter(({ pkg }) => !pkg.private);

const licenceOf = (pkg: { license?: unknown; licenses?: unknown }): string => {
	if (typeof pkg.license === "string") return pkg.license;
	if (pkg.license && typeof pkg.license === "object" && "type" in pkg.license) return String(pkg.license.type);
	if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l: { type?: string }) => l.type ?? "?").join(" OR ");
	return "UNKNOWN";
};

const ownAndPeers = (): { entries: Entry[]; missing: string[] } => {
	const entries: Entry[] = [];
	const missing: string[] = [];
	for (const { dir, pkg } of workspacePackages()) {
		entries.push({ name: pkg.name, version: pkg.version, licence: pkg.license ?? "UNKNOWN", via: "workspace package" });
		for (const peer of Object.keys(pkg.peerDependencies ?? {})) {
			const file = join(dir, "node_modules", peer, "package.json");
			if (!existsSync(file)) {
				missing.push(`${peer} (peer of ${pkg.name}) is not installed beside it: cannot read its licence`);
				continue;
			}
			const manifest = readJson<{ version: string; license?: unknown; licenses?: unknown }>(file);
			entries.push({ name: peer, version: manifest.version, licence: licenceOf(manifest), via: `peer of ${pkg.name}` });
		}
	}
	return { entries, missing };
};

const main = (): void => {
	const inputAt = process.argv.indexOf("--input");
	const pnpmJson: PnpmLicences =
		inputAt >= 0
			? readJson<PnpmLicences>(resolve(process.argv[inputAt + 1]!))
			: (JSON.parse(execFileSync("pnpm", ["-r", "licenses", "list", "--json", "--prod"], { cwd: root, encoding: "utf8" })) as PnpmLicences);
	const { entries: own, missing } = ownAndPeers();
	const seen = new Map<string, Entry>();
	for (const e of [...fromPnpm(pnpmJson), ...own]) {
		const key = `${e.name}@${e.version}`;
		if (!seen.has(key)) seen.set(key, e);
	}
	const all = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
	const excepted = all.filter((e) => EXCEPTIONS.has(e.name) && !isAllowed(e.licence));
	const failed = all.filter((e) => !EXCEPTIONS.has(e.name) && !isAllowed(e.licence));

	const counts = new Map<string, number>();
	for (const e of all) counts.set(e.licence, (counts.get(e.licence) ?? 0) + 1);
	console.log(`licence-check: ${all.length} packages (production dependencies, workspace packages, direct peers)`);
	for (const [licence, n] of [...counts].sort()) console.log(`  ${licence}: ${n}`);
	console.log(`  allowed: ${[...ALLOWED].join(", ")}`);
	for (const e of excepted) console.log(`  exception: ${e.name}@${e.version} (${e.licence}): ${EXCEPTIONS.get(e.name)}`);

	const problems = [
		...failed.map((e) => `${e.name}@${e.version}: licence ${e.licence} is not on the allow-list (${e.via})`),
		...missing,
	];
	if (problems.length > 0) {
		console.error(`licence-check: ${problems.length} problem(s):`);
		for (const p of problems) console.error(`  - ${p}`);
		console.error("Replace the dependency, or add it to EXCEPTIONS in scripts/licence-check.ts with a decision id.");
		process.exit(1);
	}
	console.log("licence-check: every licence is on the allow-list");
};

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) main();
