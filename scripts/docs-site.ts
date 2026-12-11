#!/usr/bin/env node
/**
 * docs-site: the generated half of the documentation site (`docs-site/`, DOC01; design in
 * `docs/architecture/release.md` §5).
 *
 *   node scripts/docs-site.ts reference   write `docs-site/reference/` from `api/*.api.md`, `api/errors.md`
 *                                         and `docs/spec/*.md` (run by `pnpm docs:build`)
 *   node scripts/docs-site.ts examples    extract every code block marked as an example and type-check it
 *
 * Reference: one page per API report (one per workspace package), the error catalogue and each spec,
 * copied with a frontmatter title. Links that point outside the copied file (to the repository) are
 * rewritten to GitHub, so the site's dead-link check stays strict for its own pages. The folder is
 * generated, so it is git-ignored; the reports themselves stay the source (`pnpm api-report:check`).
 *
 * Examples: a fenced block whose info string is `ts example` (or `typescript example`) is an example.
 * Each is written to `packages/graph-eventstore/examples/docs/<page>.<n>.ts` (git-ignored, outside the
 * published `files`) and the whole set is type-checked with `tsgo -p examples.tsconfig.json`. An example
 * imports the library by its package name (`graph-eventstore`, `graph-eventstore/memory`, …), as a reader
 * would, so it checks against the built `dist` (run `pnpm build` first). Blocks without the marker are not
 * checked: use them for fragments and pseudo-code.
 *
 * Plain Node (>= 22.18 strips the types); no dependencies beyond the root dev dependencies.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const site = join(root, "docs-site");
const referenceDir = join(site, "reference");
const pkgDir = join(root, "packages", "graph-eventstore");
const examplesOut = join(pkgDir, "examples", "docs");
const repoBlob = "https://github.com/hzmmohamed/graph-eventstore/blob/main";

const posix = (p: string) => p.split(sep).join("/");

/** Rewrite relative links in `text` (a file at `sourceRel`, relative to the root) to GitHub. */
const rewriteLinks = (text: string, sourceRel: string): string =>
	text.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
		if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#")) return whole;
		const [path, hash] = target.split("#", 2);
		const resolved = posix(relative(root, resolve(root, dirname(sourceRel), path)));
		return `](${repoBlob}/${resolved}${hash === undefined ? "" : `#${hash}`})`;
	});

const firstHeading = (text: string, fallback: string) => /^#\s+(.+)$/m.exec(text)?.[1]?.replace(/`/g, "") ?? fallback;

type Page = { file: string; title: string; source: string; section: string };

const reference = () => {
	rmSync(referenceDir, { recursive: true, force: true });
	mkdirSync(referenceDir, { recursive: true });
	const pages: Page[] = [];
	const copy = (sourceRel: string, file: string, section: string) => {
		const text = readFileSync(join(root, sourceRel), "utf8");
		const title = firstHeading(text, file);
		const body = rewriteLinks(text, sourceRel);
		const header = `---\ntitle: ${JSON.stringify(title)}\neditLink: false\n---\n\n`;
		const note = `> Generated from [\`${sourceRel}\`](${repoBlob}/${sourceRel}) by \`pnpm docs:build\`.\n\n`;
		// The note goes after the first heading so the page still opens with its title.
		const withNote = body.replace(/^(#\s+.+\n)/m, `$1\n${note}`);
		writeFileSync(join(referenceDir, file), header + withNote);
		pages.push({ file, title, source: sourceRel, section });
	};

	const reports = readdirSync(join(root, "api"))
		.filter((f) => f.endsWith(".api.md"))
		.sort();
	if (reports.length === 0) throw new Error("no api/*.api.md: run `pnpm api-report` first");
	for (const f of reports) copy(`api/${f}`, f.replace(/\.api\.md$/, ".md"), "Packages");
	if (existsSync(join(root, "api", "errors.md"))) copy("api/errors.md", "errors.md", "Errors");
	const specDir = join(root, "docs", "spec");
	if (existsSync(specDir))
		for (const f of readdirSync(specDir).filter((f) => f.endsWith(".md")).sort())
			copy(`docs/spec/${f}`, `spec-${f}`, "Specifications");

	const sections = [...new Set(pages.map((p) => p.section))];
	const index = [
		"---\ntitle: Reference\n---\n",
		"# Reference\n",
		"Generated from the repository on every build: the API reports (`pnpm api-report`), the error catalogue (`pnpm error-catalogue`) and the specifications in `docs/spec/`. A page here is never edited by hand; change its source.\n",
		...sections.flatMap((s) => [
			`## ${s}\n`,
			pages
				.filter((p) => p.section === s)
				.map((p) => `- [${p.title}](./${p.file.replace(/\.md$/, "")}) (\`${p.source}\`)`)
				.join("\n") + "\n",
		]),
	].join("\n");
	writeFileSync(join(referenceDir, "index.md"), index);
	// The sidebar reads this, so the config never lists generated pages by hand.
	writeFileSync(
		join(referenceDir, "sidebar.json"),
		JSON.stringify(
			sections.map((s) => ({
				text: s,
				items: pages
					.filter((p) => p.section === s)
					.map((p) => ({ text: p.title, link: `/reference/${p.file.replace(/\.md$/, "")}` })),
			})),
			null,
			"\t",
		) + "\n",
	);
	console.log(`docs-site: ${pages.length} reference pages in ${posix(relative(root, referenceDir))}/`);
};

/** Every Markdown page of the site that a person writes (not generated, not VitePress's own folder). */
const authoredPages = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const full = join(dir, name);
		if (name.startsWith(".") || name === "node_modules" || full === referenceDir) return [];
		if (statSync(full).isDirectory()) return authoredPages(full);
		return name.endsWith(".md") ? [full] : [];
	});

type Example = { line: number; code: string };

/** The `ts example` blocks of a page, in order. Fences are tracked so a block nested in a longer fence (a
 * Markdown sample showing the syntax) is not taken for an example. */
const examplesOf = (text: string): Example[] => {
	const found: Example[] = [];
	let open: { fence: string; example: boolean; line: number; body: string[] } | undefined;
	text.split("\n").forEach((line, i) => {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (open === undefined) {
			if (m === null) return;
			const info = m[2].trim().split(/\s+/);
			open = { fence: m[1], example: /^(ts|typescript)$/.test(info[0] ?? "") && info.includes("example"), line: i + 1, body: [] };
		} else if (m !== null && m[1][0] === open.fence[0] && m[1].length >= open.fence.length && m[2].trim() === "") {
			if (open.example) found.push({ line: open.line, code: open.body.join("\n") + "\n" });
			open = undefined;
		} else open.body.push(line);
	});
	return found;
};

const examples = () => {
	rmSync(examplesOut, { recursive: true, force: true });
	mkdirSync(examplesOut, { recursive: true });
	let count = 0;
	for (const page of authoredPages(site).sort()) {
		const rel = posix(relative(site, page));
		const stem = rel.replace(/\.md$/, "").replace(/[^A-Za-z0-9]+/g, "-");
		const found = examplesOf(readFileSync(page, "utf8"));
		found.forEach(({ line, code }, i) => {
			const header = `// Extracted from docs-site/${rel}:${line} by \`pnpm docs:examples\`. Edit the page, not this file.\n`;
			writeFileSync(join(examplesOut, `${stem}.${i + 1}.ts`), header + code);
		});
		count += found.length;
	}
	console.log(`docs-site: ${count} example(s) extracted to ${posix(relative(root, examplesOut))}/`);
	const tsgo = join(root, "node_modules", ".bin", "tsgo");
	const result = spawnSync(tsgo, ["-p", "examples.tsconfig.json"], { cwd: pkgDir, stdio: "inherit" });
	if (result.status !== 0) {
		console.error("docs-site: an example does not type-check (paths above are under packages/graph-eventstore/)");
		process.exit(result.status ?? 1);
	}
	console.log("docs-site: examples type-check");
};

const mode = process.argv[2];
if (mode === "reference") reference();
else if (mode === "examples") examples();
else {
	console.error("usage: node scripts/docs-site.ts reference|examples");
	process.exit(2);
}
