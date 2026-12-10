> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-06-deploy-safe-schemas.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Deploy-Safe Schemas Implementation Plan

**Status:** accepted — status: deferred, decisions agreed, not started

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. (User preference: implement directly in-session, no subagent-driven execution; see memory `feedback_no_subagents_for_simple_refactors`.)

**Goal:** a deploy that changes an event schema or a projection layout succeeds without manual database steps, or fails in CI before it ships.

**Architecture:** three guards, one per way the 2026-10-06 deploy broke.
- **Part A**, a payload corpus in CI: every payload shape ever shipped must keep decoding. This catches in-place event schema edits before merge.
- **Part B**, projector layout fingerprints: each imperative projector compares its live schema with what its setup would create now. If they differ, it rebuilds the schema and replays from sequence 0 by itself, under its lease.
- **Part C**, a layout gate in gql-api: it builds its GraphQL schema only after the projector layouts are recorded, and it restarts (through a liveness probe) when a recorded layout changes later.

**Tech stack:** Effect 3.21 (`Schema`, `Arbitrary`, `FastCheck`, `JSONSchema`), `@effect/sql` + `@effect/sql-pg`, `@effect/vitest`, PostGraphile v5 (gql-api), GitLab CI, Helm chart in the gitops repo.

---

## Context: what broke on 2026-10-06

1. **`80fd5bd9f` edited `TerminalDocumented` / `AgencyDocumented` payloads in place.** It replaced `confirmationStatus` with a required `formality`. All 23 production events in the old shape stopped decoding. Phones showed a ParseError and screens rendered "…", and the projector replays died. Fixed in `dcf7ca83f` (`revisePayload` + upcast). **Part A would have failed CI on that commit.**
2. **`network_model` kept its old tables.** The projector's setup is `CREATE TABLE IF NOT EXISTS`, which silently skips a changed definition. Then `COMMENT ON COLUMN terminals.formality` failed and the projector died. The schema had to be dropped by hand, and its checkpoint reset by hand. **Part B makes this automatic.**
3. **gql-api only reads the database when it starts.** Its GraphQL schema is built once from the database. Detect-affected CI can deploy projectors-runner without restarting gql-api, so the API can serve a stale shape indefinitely. **Part C closes this.**

Related docs:
- `docs/plans/2026-10-06-effectful-payload-decode-handoff.md` (typed decode failures; complementary).
- `infra/repairs/2026-10-06-fractional-occurred-at/` (the same day's integrity repair).

## Decisions (made with the user, 2026-10-06)

- **No PostGraphile watch mode in production** (user's call). Part C polls a small table instead of installing event triggers.
- **Rebuild in place, not blue/green.** On a layout change the projector drops and recreates its schema and replays from 0. At ~1k events the replay takes seconds. A build-beside-and-swap rebuild is a follow-up for when volumes make the gap visible.
- **A rebuild never cascades into other schemas.** If anything outside the projector's schema depends on it (a view, a pg_trickle stream table), the projector fails with a named error instead of dropping it.
- **The corpus is generated, not harvested.** Committing production payloads would leak PII (locations, names). Samples are generated from each schema with a fixed seed, plus hand-written samples for shapes that predate the corpus.

---

## Part A: Event payload compatibility corpus

The idea: `packages/events/payload-corpus/<Tag>/<shapeHash>.json` holds sample payloads, generated once from the event's encoded shape at the time that shape first shipped. The files are append-only. A test decodes every sample with the registry's **read** schema (`events[tag].payload`, which includes all upcasts):
- An in-place breaking edit makes old samples fail.
- A proper `revisePayload` passes, because old samples decode through the upcast.
- An added optional field passes.
- Regenerating the corpus can't hide a break: the old shape's file stays and keeps failing until there's a revision.

### Task A1: Make every payload schema sample-able

`Arbitrary.make` fails for 39 events, because `URLStringSchema`'s pattern contains `\b`, which fast-check's regex generator doesn't support (verified 2026-10-06: 190/229 fine, 39 fail with "Meta character \b not implemented yet!").

**Files:**
- Modify: `packages/events/src/events.ts:103-108` (`URLStringSchema`)

**Step 1: Add an `arbitrary` annotation**

```ts
const URLStringSchema = S.NonEmptyTrimmedString.pipe(
	S.pattern(
		/https?:\/\/(www\.)?[-a-zA-Z0-9@:%._+~#=]{1,256}\.[a-zA-Z0-9()]{1,6}\b([-a-zA-Z0-9()@:%_+.~#?&//=]*)/gi
	),
	// fast-check cannot generate from a pattern containing \b; samples only
	// need to be valid URLs (see payload-corpus).
	S.annotations({ identifier: "URL", arbitrary: () => (fc) => fc.webUrl() })
)
```

**Step 2: Verify that all 229 payloads sample and round-trip**

Use a throwaway script in `packages/events` (not committed; run with `node --experimental-strip-types`). For each tag:

```ts
fc.sample(Arbitrary.make(S.typeSchema(e.currentPayload)), { numRuns: 3, seed: 42 })
```

Then `S.encodeSync(e.currentPayload)` each value, JSON round-trip it, and `S.decodeUnknownSync(e.payload)` it.

Expected: `ok 229 failed 0`. If some still fail, add `arbitrary` annotations on the offending schema the same way. Don't loosen the schema.

**Step 3: Commit**

```bash
git commit -m "fix(events): URL schema is sample-able (fast-check has no \\b)" -- packages/events/src/events.ts
```

### Task A2: Corpus module (pure functions)

**Files:**
- Create: `packages/events/src/payload-corpus.ts`

```ts
/**
 * The payload compatibility corpus: sample payloads for every shape an event
 * has ever been written in. See docs/plans/2026-10-06-deploy-safe-schemas.md.
 */
import { Arbitrary, FastCheck as fc, JSONSchema, Schema as S } from "effect"
import { hashCanonical } from "graph-eventstore"

import { routeLabEventsRegistry } from "./events.js"

type AnyEvent = {
	readonly payload: S.Schema.AnyNoContext
	readonly currentPayload: S.Schema.AnyNoContext
}
const events = routeLabEventsRegistry.events as unknown as Record<string, AnyEvent>

export const eventTags = (): ReadonlyArray<string> => Object.keys(events).sort()

/** A shape's identity: the content address of its stored (encoded) JSON Schema. */
export const currentShapeHash = (tag: string): string =>
	hashCanonical(JSONSchema.make(S.encodedSchema(events[tag]!.currentPayload)))

/** Encoded (as-stored) samples of the CURRENT shape. Deterministic per tag. */
export const generateSamples = (tag: string, count = 3): ReadonlyArray<unknown> => {
	const current = events[tag]!.currentPayload
	return fc
		.sample(Arbitrary.make(S.typeSchema(current)), { numRuns: count, seed: 42 })
		.map((value) => JSON.parse(JSON.stringify(S.encodeSync(current)(value))))
}

/** Decode a stored-shape payload the way every reader does. */
export const decodeStored = (tag: string, payload: unknown) =>
	S.decodeUnknownEither(events[tag]!.payload)(payload)
```

Check that `hashCanonical` is exported from the `graph-eventstore` root (`packages/graph-eventstore/src/index.ts`). If it isn't, export it there.

**Commit:** `feat(events): payload corpus helpers`

### Task A3: Corpus writer script

**Files:**
- Create: `packages/events/scripts/payload-corpus-update.ts`
- Modify: `packages/events/package.json` (add `"corpus:update": "node --experimental-strip-types scripts/payload-corpus-update.ts"`; adjust if the package runs scripts with tsx)

```ts
/**
 * Adds a corpus file for every event whose CURRENT shape is not in the corpus
 * yet. Never modifies or deletes an existing file: the corpus is append-only.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { currentShapeHash, eventTags, generateSamples } from "../src/payload-corpus.ts"

const root = join(import.meta.dirname, "..", "payload-corpus")
const added = eventTags().flatMap((tag) => {
	const file = join(root, tag, `${currentShapeHash(tag)}.json`)
	if (existsSync(file)) return []
	mkdirSync(join(root, tag), { recursive: true })
	writeFileSync(file, JSON.stringify({ tag, samples: generateSamples(tag) }, null, "\t") + "\n")
	return [file]
})
console.log(added.length === 0 ? "corpus up to date" : `added:\n${added.join("\n")}`)
```

**Step: Generate the initial corpus**

Run `pnpm --filter @routelab/events corpus:update`. Expected: 229 files added.

**Step: Hand-write the shapes that shipped before the corpus existed**

Each is a JSON file in the same format, named `legacy-<yyyy-mm-dd>.json`, with 1–2 realistic synthetic samples (no real names or geometry):
- `TerminalDocumented`, the pre-`formality` shape: `{ canonicalName: { name, language: "en", type: "official" }, geom: <small valid MultiPolygon>, confirmationStatus: "confirmed", evidence: { type: "manual" } }`.
- `AgencyDocumented`, pre-`formality`: `{ canonicalName: { name, language: "en" }, confirmationStatus: "confirmed", evidence: { type: "manual" } }`.
- `RouteDocumented` with the extra `confirmationStatus` key (it must still decode).
- `NetworkSurveyProjectCreated`, `TrafficCountProjectCreated` and `CensusSurveyProjectCreated` in their pre-`area` shapes. Read the original `.add(...)` payloads above each `revisePayload` in `events.ts`.

To check you've got the field set right, run (read-only):

```
[production command removed]
```

**Commit:** `feat(events): payload compatibility corpus (229 current shapes + pre-corpus legacy shapes)`

### Task A4: Corpus test

**Files:**
- Create: `packages/events/src/test/payload-corpus.test.ts`

```ts
import { describe, expect, it } from "@effect/vitest"
import { Either, ParseResult } from "effect"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { currentShapeHash, decodeStored, eventTags } from "../payload-corpus.js"

const root = join(import.meta.dirname, "..", "..", "payload-corpus")
const corpus = readdirSync(root).flatMap((tag) =>
	readdirSync(join(root, tag)).map((file) => ({
		tag,
		file: `${tag}/${file}`,
		samples: (JSON.parse(readFileSync(join(root, tag, file), "utf8")) as { samples: unknown[] }).samples,
	}))
)

describe("payload compatibility corpus", () => {
	it.each(corpus)("$file still decodes", ({ tag, file, samples }) => {
		expect(eventTags(), `${tag} was removed from the registry; events are never removed`).toContain(tag)
		samples.forEach((sample, i) => {
			const decoded = decodeStored(tag, sample)
			if (Either.isLeft(decoded)) {
				throw new Error(
					`${file} sample ${i} no longer decodes. Events already stored in this shape would break every reader ` +
						`(phones, projectors, the API). Change the schema with revisePayload + an upcast instead of editing it in place.\n` +
						ParseResult.TreeFormatter.formatErrorSync(decoded.left)
				)
			}
		})
	})

	it.each(eventTags().map((tag) => ({ tag })))("$tag's current shape is in the corpus", ({ tag }) => {
		expect(
			corpus.some((entry) => entry.file === `${tag}/${currentShapeHash(tag)}.json`),
			`run: pnpm --filter @routelab/events corpus:update`
		).toBe(true)
	})
})
```

**Step 1: Run it.** `pnpm --filter @routelab/events test`. Expected: PASS.

**Step 2: Prove that it catches the incident.** Temporarily revert `dcf7ca83f`'s revision for `TerminalDocumented` (make the `.add` payload require `formality`, drop the `revisePayload`). Run `corpus:update`, then the test.

Expected: FAIL on `TerminalDocumented/legacy-…json` with the "use revisePayload" message. Revert the experiment, and delete any corpus file it added.

**Step 3: Commit.** `test(events): every shipped payload shape keeps decoding`

### Task A5: Enforce it on merge requests

**Files:**
- Modify: `.gitlab-ci.yml` (validate stage)

```yaml
event-compat:
  stage: validate
  script:
    - pnpm --filter @routelab/events test
    # The corpus is append-only: a modified or deleted file would hide a break.
    - git fetch --depth=200 origin "$CI_MERGE_REQUEST_TARGET_BRANCH_NAME"
    - |
      changed=$(git diff --diff-filter=MDR --name-only "origin/$CI_MERGE_REQUEST_TARGET_BRANCH_NAME...HEAD" -- packages/events/payload-corpus)
      if [ -n "$changed" ]; then echo "payload corpus files must never change or disappear:"; echo "$changed"; exit 1; fi
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
```

Make `@routelab/events`'s `test` script cover only fast, DB-free tests. Check `packages/events/vitest.config.ts`; if other tests there need a database, add a `test:compat` script and call that instead.

**Commit:** `ci: event payload compatibility gate on merge requests`

---

## Part B: Projector layout fingerprints and self-rebuild

The idea: at startup, under its lease, each imperative projector does the following.
1. Runs its `setupFn` in a scratch schema inside a transaction that is **always rolled back**. DDL is transactional in Postgres, so nothing persists.
2. Fingerprints the result, and fingerprints the live schema.
3. If they differ, rebuilds the live schema in one transaction (drop, create, setup, fresh checkpoint carrying the epoch) and replays from 0.
4. Records the applied fingerprint in `projector_layouts.layouts` (used by Part C).

### Task B1: `schemaLayoutFingerprint`

**Files:**
- Create: `packages/graph-eventstore/src/ProjectorLayout.ts`
- Test: `packages/graph-eventstore/src/test/ProjectorLayout.test.ts`. Use the Postgres dev database through `TestSqlLayer` from `src/test/fixtures.ts`; run `tilt up` or docker compose `db-primary` first.

**Step 1: Write the failing test**

```ts
import { SqlClient } from "@effect/sql"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"

import { schemaLayoutFingerprint } from "../ProjectorLayout.js"
import { TestSqlLayer } from "./fixtures.js"

const make = (schema: string, extraColumn: boolean, comment: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* sql.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`)
		yield* sql.unsafe(
			`CREATE TABLE ${schema}.t (id TEXT PRIMARY KEY, n INT NOT NULL${extraColumn ? ", x TEXT" : ""});
			 CREATE VIEW ${schema}.v AS SELECT id FROM ${schema}.t;
			 COMMENT ON VIEW ${schema}.v IS '${comment}';
			 CREATE TABLE ${schema}.projection_checkpoints (projection_id TEXT PRIMARY KEY)`
		)
	})

describe("schemaLayoutFingerprint", () => {
	it.effect("is equal for the same layout in different schemas, and changes with columns and comments", () =>
		Effect.gen(function* () {
			yield* make("zz_layout_a", false, "@omit")
			yield* make("zz_layout_b", false, "@omit")
			yield* make("zz_layout_c", true, "@omit")
			yield* make("zz_layout_d", false, "@name other")
			const a = yield* schemaLayoutFingerprint("zz_layout_a")
			expect(yield* schemaLayoutFingerprint("zz_layout_b")).toBe(a)
			expect(yield* schemaLayoutFingerprint("zz_layout_c")).not.toBe(a)
			expect(yield* schemaLayoutFingerprint("zz_layout_d")).not.toBe(a)
		}).pipe(Effect.provide(TestSqlLayer))
	)
})
```

**Step 2: Run it.** `pnpm --filter graph-eventstore exec vitest run src/test/ProjectorLayout.test.ts`. Expected: FAIL (module not found).

**Step 3: Implement**

```ts
/**
 * A projection schema's layout, as a fingerprint: tables, columns, constraints,
 * indexes, views, functions and comments (comments carry PostGraphile smart
 * tags, so they are part of the API). The schema's own name is normalized out,
 * so the same setup in a scratch schema fingerprints identically.
 * `projection_checkpoints` is excluded: the runner owns it, not the setup.
 */
import { SqlClient } from "@effect/sql"
import { Effect } from "effect"

import { hashCanonical } from "./EventHash.js"

export const schemaLayoutFingerprint = (schema: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const rows = yield* sql<{ kind: string; name: string; def: string | null }>`
			WITH rels AS (
				SELECT c.oid, c.relname, c.relkind FROM pg_class c
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = ${schema} AND c.relname <> 'projection_checkpoints'
				  AND c.relkind IN ('r','v','m','p')
			)
			SELECT 'column' AS kind, r.relname || '.' || a.attname AS name,
			       format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END
			       || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '') AS def
			FROM rels r JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
			LEFT JOIN pg_attrdef d ON d.adrelid = r.oid AND d.adnum = a.attnum
			UNION ALL
			SELECT 'constraint', r.relname || '.' || co.conname, pg_get_constraintdef(co.oid)
			FROM rels r JOIN pg_constraint co ON co.conrelid = r.oid
			UNION ALL
			SELECT 'index', i.relname, pg_get_indexdef(i.oid)
			FROM rels r JOIN pg_index x ON x.indrelid = r.oid JOIN pg_class i ON i.oid = x.indexrelid
			UNION ALL
			SELECT 'view', r.relname, pg_get_viewdef(r.oid) FROM rels r WHERE r.relkind IN ('v','m')
			UNION ALL
			SELECT 'comment', r.relname, obj_description(r.oid, 'pg_class') FROM rels r
			UNION ALL
			SELECT 'column-comment', r.relname || '.' || a.attname, col_description(r.oid, a.attnum)
			FROM rels r JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
			UNION ALL
			SELECT 'function', p.proname, pg_get_functiondef(p.oid)
			FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${schema}
		`
		const normalize = (text: string | null) =>
			text === null ? null : text.split(`"${schema}".`).join("$schema.").split(`${schema}.`).join("$schema.")
		return hashCanonical(
			rows
				.map((row) => [row.kind, normalize(row.name), normalize(row.def)])
				.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
		)
	})
```

Run the query once by hand in psql against a projector schema first. Confirm the columns resolve, and that `pg_get_viewdef` doesn't qualify names differently between the two schemas. If it does, normalize before hashing as shown.

**Step 4: Run the test.** Expected: PASS.

**Step 5: Commit.** `feat(graph-eventstore): projection schema layout fingerprint`

### Task B2: Probe the layout a setup would create

**Files:**
- Modify: `packages/graph-eventstore/src/ProjectorLayout.ts`
- Test: `packages/graph-eventstore/src/test/ProjectorLayout.test.ts`

**Test first:** `probeSetupLayout("zz_layout_live", setup)`, where `setup` creates the same `t` + `v` as `make(...)`. Assert:
- It returns the fingerprint of `zz_layout_a`.
- Afterwards `zz_layout_live__layout_probe` does **not** exist: `SELECT count(*) FROM pg_namespace WHERE nspname = 'zz_layout_live__layout_probe'` gives 0.

**Implement:** run everything in `sql.withTransaction` and end it by failing with a private sentinel that carries the fingerprint. Catch that sentinel outside the transaction, so the transaction rolls back and the value survives.

```ts
class ProbeResult extends Data.TaggedError("ProbeResult")<{ readonly fingerprint: string }> {}

export const probeSetupLayout = <E, R>(
	schema: string,
	setupFn: (sql: SqlClient.SqlClient, schemaSql: SchemaSqlClient, schemaName: string) => Effect.Effect<void, E, R>
) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		const probe = `${schema}__layout_probe`
		return yield* Effect.gen(function* () {
			yield* sql`CREATE SCHEMA ${sql(probe)}`
			yield* sql`SET LOCAL search_path TO ${sql(probe)}, public`
			yield* setupFn(sql, makeSchemaSql(sql, probe), probe)
			return yield* new ProbeResult({ fingerprint: yield* schemaLayoutFingerprint(probe) })
		}).pipe(
			sql.withTransaction,
			Effect.catchTag("ProbeResult", (result) => Effect.succeed(result.fingerprint))
		)
	})
```

`makeSchemaSql` and `SchemaSqlClient` live in `RelationalProjector.ts`. Import them from there, or move them into `ProjectorLayout.ts` to avoid an import cycle, whichever compiles. Use `sql.withTransaction` the way `RelationalProjector.ts` does, and check that the identifier helper is `sql(...)` vs `sql.literal(...)` there.

**Commit:** `feat(graph-eventstore): probe a setup's layout in a rolled-back transaction`

### Task B3: Rebuild on mismatch, and record the layout

**Files:**
- Modify: `packages/graph-eventstore/src/ProjectorLayout.ts`
- Modify: `packages/graph-eventstore/src/RelationalProjector.ts:714-731` (standard builder) and `:1663-1680` (free builder). Replace steps 1–3 with one `prepareProjectorSchema` call.
- Test: `packages/graph-eventstore/src/test/ProjectorLayout.test.ts`

**Behaviour of `prepareProjectorSchema({ schema, projectorId, setupFn })`:**
1. **Schema doesn't exist yet:** create it, run the setup, ensure the checkpoint table. This is today's path.
2. **Schema exists:** compare `probeSetupLayout(schema, setupFn)` with `schemaLayoutFingerprint(schema)`.
   - **Equal:** run the setup as today. It's idempotent, so nothing changes.
   - **Different:** this is a rebuild.
     - Look for **external dependents**: views or matviews in other schemas that depend on objects in this schema (`pg_depend` → `pg_rewrite`, the query used on 2026-10-06), plus pg_trickle sources (`pgtrickle.pgt_dependencies` joined to `pg_class` in this schema).
     - If there are any, fail with `ProjectorLayoutRebuildBlocked { schema, dependents }`, a new `Data.TaggedError` added to the projector's `execute` error union.
     - Otherwise, in **one transaction**: read the old `owner_epoch` for `projectorId` (default 0), `DROP SCHEMA … CASCADE`, `CREATE SCHEMA`, run the setup, `ensureCheckpointTable`, and insert `(projectorId, 0, oldEpoch)`. `claimCheckpointEpoch` then bumps it as usual, so lease fencing keeps working across the rebuild.
     - Log at WARN: `Projector <name>: layout changed — rebuilt <schema>, replaying from sequence 0`.
3. Upsert into `projector_layouts.layouts`:

```sql
CREATE SCHEMA IF NOT EXISTS projector_layouts;
CREATE TABLE IF NOT EXISTS projector_layouts.layouts (
	schema_name TEXT PRIMARY KEY,
	projector_id TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE projector_layouts.layouts IS E'@omit';
```

The upsert is `INSERT … ON CONFLICT (schema_name) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, applied_at = now() WHERE layouts.fingerprint <> EXCLUDED.fingerprint`, so `applied_at` only moves when the layout changes.

Notes:
- `projector_layouts` is created by `routelab_projections`, so the default privileges in `infra/db-roles/grants.sql` make it readable by `projection_reader` (gql-api). No grants change is needed.
- Don't add it to gql-api's `EXPOSED_SCHEMAS`.

**Tests (Postgres dev database)** use a toy `setupFn` pair, not the real projectors:
- **No rebuild on a matching layout:** setup v1, record a checkpoint row at 42, then prepare v1 again. The checkpoint is still 42 and the fingerprint is recorded.
- **Rebuild on a changed layout:** prepare v2 (adds a column). The column exists, the checkpoint is 0, the epoch is carried, and `layouts.fingerprint` changed.
- **Blocked by an outside view:** create `zz_other.v AS SELECT * FROM <schema>.t`, then prepare v2. It fails with `ProjectorLayoutRebuildBlocked` naming `zz_other.v`, and the schema is untouched.

**Commit:** `feat(graph-eventstore): projectors rebuild their schema when its layout changes`

### Task B4: Audit the projectors for probe safety

The probe runs each `setupFn` against `<schema>__layout_probe`. Anything a setup hard-codes to its own schema name escapes the probe: it is rolled back, but it is missing from the fingerprint.

On 2026-10-06, `dispatch` (2), `coverage_targets` (1) and `project_memberships` (2) mention their own schema name in their source. For each:
- If it's smart-tag text pointing at **another** schema (e.g. `references network_model.projects`), it's fine.
- If it's DDL on its own schema, switch it to the `schemaName` parameter.

Then run projectors-runner once against the dev database, twice in a row:
- The first run on an existing schema must not rebuild anything.
- The second run must log no `layout changed` lines.

**Commit:** `fix(projectors): setups use their schemaName, so the layout probe sees everything`

### Task B5: Documentation

- `apps/projectors-runner/src/AGENTS.md`: replace any "needs a fresh schema / drop it by hand" guidance with "change the setup DDL; the projector rebuilds on deploy".
- `docs/architecture/deployment.md`: add a "Projection layout changes" paragraph covering what a rebuild looks like in logs, and the `ProjectorLayoutRebuildBlocked` case (drop or adjust the dependent view, then restart).

**Commit:** `docs: projection layout changes deploy themselves`

---

## Part C: gql-api waits for projection layouts, and restarts when they change

### Task C1: Layout gate before the schema build

**Files:**
- Create: `apps/gql-api/src/layout-gate.ts`
- Modify: `apps/gql-api/index.ts` (around `const pgl = postgraphile(preset)` and `makeShell({ schemaReady: … })`)

```ts
/**
 * gql-api builds its GraphQL schema once, from the database. Projection
 * layouts are owned by projectors-runner, which may deploy without gql-api
 * restarting (CI rebuilds only affected images). So: wait until every
 * imperative projection has recorded its layout before building the schema,
 * and remember which layouts were seen; `layoutsChanged()` says when they move.
 */
import pg from "pg"

export const makeLayoutGate = (connectionString: string, schemas: ReadonlyArray<string>) => {
	const pool = new pg.Pool({ connectionString, max: 1 })
	const snapshot = async () =>
		(
			await pool.query<{ v: string | null }>(
				`SELECT string_agg(schema_name || ':' || fingerprint, ',' ORDER BY schema_name) AS v
				 FROM projector_layouts.layouts WHERE schema_name = ANY($1)`,
				[schemas]
			)
		).rows[0]?.v ?? ""
	let seen: string | null = null
	return {
		/** Resolves once every schema has a recorded layout (or after `timeoutMs`, with a warning). */
		waitForLayouts: async (timeoutMs = 300_000) => {
			const until = Date.now() + timeoutMs
			for (;;) {
				const v = await snapshot().catch(() => "")
				if (schemas.every((s) => v.split(",").some((e) => e.startsWith(`${s}:`))) || Date.now() > until) {
					seen = v
					return
				}
				await new Promise((r) => setTimeout(r, 2_000))
			}
		},
		/** True when a projection's layout changed since the schema was built. */
		layoutsChanged: async () => seen !== null && (await snapshot().catch(() => seen)) !== seen,
	}
}
```

Plain `pg` + `async` matches `index.ts`, which is not Effect code. This is the one place where a loop is fine. If you write it in Effect instead, use `Effect.repeat` with `Schedule.spaced` rather than `for(;;)`; see memory `feedback_no_for_loops`.

The schema list is the imperative block of `EXPOSED_SCHEMAS` in `apps/gql-api/schemas.ts`. Export it there as `IMPERATIVE_SCHEMAS` instead of slicing at call sites, and keep `schematic` out of it: the schematic-worker owns that schema.

In `index.ts`:

```ts
const layoutGate = makeLayoutGate(env.DATABASE_URL /* match the existing connection var */, IMPERATIVE_SCHEMAS)
await layoutGate.waitForLayouts()
const pgl = postgraphile(preset)
```

**Commit:** `feat(gql-api): build the GraphQL schema only after projection layouts are recorded`

### Task C2: Liveness that follows layout changes

**Files:**
- Modify: `apps/gql-api/shell.ts` (add a `/live` route next to `/health`, around line 89)
- Modify: `apps/gql-api/index.ts` (pass `layoutsChanged` to `makeShell`)
- Modify (gitops repo): `gitops/charts/routelab/templates/services/gql-api.yaml` (add a `livenessProbe`)

```ts
app.get("/live", (_req, res) => {
	void layoutsChanged()
		.catch(() => false)
		.then((changed) => res.status(changed ? 503 : 200).json({ ok: !changed }))
})
```

The chart:

```yaml
livenessProbe:
  httpGet: { path: /live, port: 5005 }
  initialDelaySeconds: 60
  periodSeconds: 30
  failureThreshold: 2
```

Kubernetes then restarts gql-api within about a minute of a projector rebuilding its layout, and the new process waits at the gate (C1) before building its schema. Log when `/live` first returns 503: `projection layout changed since the schema was built; restarting`.

**Test (manual, dev):**
1. `tilt up`.
2. Change a column comment in a dev projector's setup and restart projectors-runner.
3. `curl localhost:5005/live` should return 503 within one poll. Restart gql-api; the new field shows up in GraphiQL.

**Commit (monorepo):** `feat(gql-api): /live fails when a projection layout changes`
**Commit (gitops):** `feat(routelab): gql-api liveness on /live`

---

## Verification (end to end, dev)

1. **Corpus:** `pnpm --filter @routelab/events test` passes. The Task A4 experiment fails it in the expected way.
2. **Projector rebuild:** take a dev database holding the pre-`80fd5bd9f` `network_model` layout. Check out `3931a76e`, run projectors-runner once to build the old layout, then go back to this branch. Start projectors-runner:
   - It logs `layout changed — rebuilt network_model`.
   - The replay finishes with terminals carrying `formality`.
   - No manual SQL is involved.
3. **API gate:** gql-api started before the projectors waits at the gate. After the rebuild in step 2, `/live` returns 503 once and the pod restarts. The terminals page shows `formality` and `confidence`.
4. **Regressions:** `pnpm typecheck` shows no new errors. The 2026-10-06 baselines are `packages/commands` 44 and `apps/react-tanstarter` 32. `pnpm --filter graph-eventstore test` passes.

## Out of scope / follow-ups

- **Blue/green projection rebuilds** (build `<schema>__next` while the old one serves, then swap) — for when replays stop being seconds.
- **A pre-deploy job decoding real production payloads** against the new registry. It needs a read-only DB login reachable from `argo-workflows`; worth it once the corpus has been in use for a while.
- **Typed decode failures in the stores** — `2026-10-06-effectful-payload-decode-handoff.md`.
