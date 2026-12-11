#!/usr/bin/env node
/**
 * changeset-check: a pull request that changes an API report adds a changeset (REL01, RELEASING.md).
 *
 *   node scripts/changeset-check.ts [base]     base defaults to `origin/main`
 *
 * Compares `base...HEAD` (the merge base with `base`, so commits that landed on `base` meanwhile do not count):
 *   - changed reports: `api/*.api.md` added, modified, renamed or deleted;
 *   - new changesets: `.changeset/*.md` added (not `README.md`). An empty one (`pnpm changeset --empty`) counts:
 *     it is how a pull request says "API changed, no release note needed".
 *
 * Fails (exit 1) when a report changed and no changeset was added, naming the reports. Passes without looking
 * when `CHANGESET_CHECK_SKIP=1` (CI sets it when the pull request carries the `no-changeset` label).
 *
 * Runs on pull requests only: on a push to `main` the diff against `origin/main` is empty by construction.
 * Plain Node (>= 22.18 strips the types); needs the base ref fetched (`fetch-depth: 0` in CI).
 */
import { execFileSync } from "node:child_process";

const base = process.argv[2] ?? "origin/main";

if (process.env.CHANGESET_CHECK_SKIP === "1") {
	console.log("changeset-check: skipped (the pull request carries the `no-changeset` label)");
	process.exit(0);
}

const diff = (filter: string): string[] =>
	execFileSync("git", ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, `${base}...HEAD`], {
		encoding: "utf8",
	})
		.split("\n")
		.filter((line) => line !== "");

const reports = diff("ACDMR").filter((path) => /^api\/[^/]+\.api\.md$/.test(path));
const changesets = diff("A").filter((path) => /^\.changeset\/[^/]+\.md$/.test(path) && path !== ".changeset/README.md");

if (reports.length === 0) {
	console.log(`changeset-check: no API report changed against ${base}`);
	process.exit(0);
}

if (changesets.length > 0) {
	console.log(`changeset-check: ${reports.join(", ")} changed; changeset ${changesets.join(", ")} added`);
	process.exit(0);
}

console.error(
	[
		`changeset-check: ${reports.join(", ")} changed against ${base}, but no changeset was added.`,
		"Add one with `pnpm changeset` (or `pnpm changeset --empty` when no release note is needed),",
		"or label the pull request `no-changeset`. See RELEASING.md.",
	].join("\n"),
);
process.exit(1);
