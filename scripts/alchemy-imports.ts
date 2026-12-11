#!/usr/bin/env node
/**
 * alchemy-imports: only `graph-eventstore-alchemy` names Alchemy, and inside it only `src/internal/alchemy.ts`
 * imports it (DR-09; `docs/decisions/2026-12-deployment-boundary.md` §1 and §4; L04).
 *
 *   node scripts/alchemy-imports.ts
 *
 * Fails (exit 1) when, in any package under `packages/`:
 *   - a package other than `graph-eventstore-alchemy` lists `alchemy` or `@alchemy.run/*` in any dependency
 *     field of its `package.json`;
 *   - a source file (`src/`) of a package other than `graph-eventstore-alchemy` imports, re-exports or requires
 *     `alchemy`, `alchemy/*` or `@alchemy.run/*`;
 *   - a built file (`dist/`) of such a package does, so a re-export cannot hide an import (packages not built
 *     yet are skipped there; CI runs this after `pnpm build`);
 *   - a source file of `graph-eventstore-alchemy` other than `src/internal/alchemy.ts` does.
 *
 * Plain Node (>= 22.18 strips the types); no dependencies.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const packagesDir = join(root, "packages");
const OWNER = "graph-eventstore-alchemy";
const ALLOWED = "src/internal/alchemy.ts";

const posix = (p: string) => p.split(sep).join("/");
const isAlchemy = (spec: string) => spec === "alchemy" || spec.startsWith("alchemy/") || spec.startsWith("@alchemy.run/");

/** `from "x"`, `import "x"`, `import("x")`, `require("x")`. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
const CODE = /\.(?:[cm]?[jt]sx?)$/;

const files = (dir: string): string[] =>
	!existsSync(dir)
		? []
		: readdirSync(dir).flatMap((name) => {
				if (name === "node_modules") return [];
				const path = join(dir, name);
				return statSync(path).isDirectory() ? files(path) : CODE.test(name) ? [path] : [];
			});

const failures: string[] = [];
let scanned = 0;

const scan = (pkgDir: string, dir: string, allowed?: string) => {
	for (const file of files(join(pkgDir, dir))) {
		const rel = posix(relative(pkgDir, file));
		if (rel === allowed) continue;
		scanned++;
		const text = readFileSync(file, "utf8");
		for (const m of text.matchAll(SPECIFIER)) {
			if (!isAlchemy(m[1]!)) continue;
			const line = text.slice(0, m.index).split("\n").length;
			failures.push(`${posix(relative(root, file))}:${line}: imports ${m[1]}`);
		}
	}
};

for (const name of readdirSync(packagesDir).sort()) {
	const pkgDir = join(packagesDir, name);
	const pkgJsonPath = join(pkgDir, "package.json");
	if (!existsSync(pkgJsonPath)) continue;
	const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as Record<string, unknown>;
	if (pkg["name"] === OWNER) {
		scan(pkgDir, "src", ALLOWED);
		continue;
	}
	for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
		for (const dep of Object.keys((pkg[field] as Record<string, string> | undefined) ?? {}))
			if (isAlchemy(dep)) failures.push(`packages/${name}/package.json: ${field} names ${dep}`);
	}
	scan(pkgDir, "src");
	scan(pkgDir, "dist");
}

if (failures.length > 0) {
	console.error(`alchemy-imports: only ${OWNER}'s ${ALLOWED} may import Alchemy (DR-09)`);
	for (const f of failures) console.error(`  ${f}`);
	process.exit(1);
}
console.log(`alchemy-imports: ok (${scanned} files; Alchemy imported only by ${OWNER}/${ALLOWED})`);
