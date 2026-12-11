/**
 * Bundle size per `exports` path, gzipped: each entry of `dist` bundled with
 * esbuild (the one tsup already brings; no new bundler), minified, ESM, for
 * Node, then gzipped.
 *
 * Two numbers per entry:
 * - `gzip_kB`: the package's own code; `effect` (the peer) and every
 *   dependency stay external. This is the number §4's "core under 60 kB" is
 *   about.
 * - `with_deps_gzip_kB`: the dependencies bundled in too (only `effect` and
 *   Node's built-ins external): what the entry adds to an app that already
 *   uses Effect.
 */
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { gzipSync } from "node:zlib"

import { round3 } from "./stats.ts"

const packageDir = join(import.meta.dirname, "..", "..")

// esbuild comes through tsup (a dev dependency), not as a direct dependency.
const requireFromTsup = createRequire(createRequire(import.meta.url).resolve("tsup"))
const esbuild = requireFromTsup("esbuild") as {
	readonly build: (options: Record<string, unknown>) => Promise<{ readonly outputFiles: ReadonlyArray<{ readonly contents: Uint8Array }> }>
}

interface PackageJson {
	readonly exports: Record<string, string | { readonly import?: string }>
	readonly dependencies?: Record<string, string>
	readonly peerDependencies?: Record<string, string>
	readonly devDependencies?: Record<string, string>
}

/** `"."` → `root`, `"./projector/testing"` → `projector/testing`. */
export const entryName = (subpath: string): string => (subpath === "." ? "root" : subpath.slice(2))

const gzipKb = async (entry: string, external: ReadonlyArray<string>): Promise<number> => {
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		minify: true,
		format: "esm",
		platform: "node",
		write: false,
		external: [...external],
		logLevel: "silent",
	})
	const bytes = result.outputFiles.reduce((sum, f) => sum + gzipSync(f.contents, { level: 9 }).length, 0)
	return round3(bytes / 1024)
}

/** Metrics `bundle.<entry>.gzip_kB` and `bundle.<entry>.with_deps_gzip_kB` for every exports path. */
export const measureBundles = async (): Promise<Record<string, number>> => {
	const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as PackageJson
	const withSubpaths = (names: ReadonlyArray<string>) => names.flatMap((n) => [n, `${n}/*`])
	const own = withSubpaths([
		...Object.keys(pkg.dependencies ?? {}),
		...Object.keys(pkg.peerDependencies ?? {}),
		...Object.keys(pkg.devDependencies ?? {}),
	])
	const effectOnly = withSubpaths(Object.keys(pkg.peerDependencies ?? {}))
	const metrics: Record<string, number> = {}
	for (const [subpath, target] of Object.entries(pkg.exports)) {
		if (subpath === "./package.json") continue
		const file = typeof target === "string" ? target : target.import
		if (file === undefined) continue
		const entry = join(packageDir, file)
		const name = entryName(subpath)
		metrics[`bundle.${name}.gzip_kB`] = await gzipKb(entry, own)
		metrics[`bundle.${name}.with_deps_gzip_kB`] = await gzipKb(entry, effectOnly)
	}
	return metrics
}
