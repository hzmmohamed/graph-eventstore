/**
 * Tests of scripts/licence-check.ts (REL03): the allow-list, SPDX expressions, and a scratch dependency with a
 * disallowed licence failing the check.
 *
 *   node --test scripts/licence-check.test.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowed } from "./licence-check.ts";

const script = resolve(import.meta.dirname, "licence-check.ts");

const runWith = (json: unknown): { status: number | null; out: string } => {
	const dir = mkdtempSync(join(tmpdir(), "ges-licence-check-"));
	try {
		const file = join(dir, "licences.json");
		writeFileSync(file, JSON.stringify(json));
		const r = spawnSync(process.execPath, [script, "--input", file], { encoding: "utf8" });
		return { status: r.status, out: r.stdout + r.stderr };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

test("the allow-list and SPDX expressions", () => {
	for (const l of ["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "(MIT OR GPL-3.0)", "MIT AND ISC"]) {
		assert.equal(isAllowed(l), true, l);
	}
	for (const l of ["GPL-3.0", "AGPL-3.0-only", "MPL-2.0", "UNKNOWN", "MIT AND GPL-3.0", "(GPL-2.0 OR LGPL-3.0)", "SEE LICENSE IN LICENSE"]) {
		assert.equal(isAllowed(l), false, l);
	}
});

test("passes on allowed production dependencies", () => {
	const r = runWith({ MIT: [{ name: "scratch-mit", versions: ["1.0.0"] }] });
	assert.equal(r.status, 0, r.out);
	assert.match(r.out, /every licence is on the allow-list/);
});

test("fails on a scratch dependency with a disallowed licence, naming it", () => {
	const r = runWith({
		MIT: [{ name: "scratch-mit", versions: ["1.0.0"] }],
		"GPL-3.0": [{ name: "scratch-gpl", versions: ["2.0.0"] }],
	});
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /scratch-gpl@2\.0\.0: licence GPL-3\.0 is not on the allow-list/);
});

test("effect-wide-event is a known exception (DR-31), not a failure", () => {
	const r = runWith({ "BUSL-1.1": [{ name: "effect-wide-event", versions: ["0.1.0"] }] });
	assert.equal(r.status, 0, r.out);
	assert.match(r.out, /exception: effect-wide-event@0\.1\.0 \(BUSL-1\.1\): .*DR-31/);
});
