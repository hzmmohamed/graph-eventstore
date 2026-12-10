> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/reference/read-your-writes.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Read-your-writes in the dashboard

After a mutation, the dashboard re-reads the queries it affects. Whether a read
can *promise* to show the write depends on what it reads.

## The two kinds of read model

| | Waitable projectors (INTERACTIVE and NEAR tiers, `apps/projectors-runner`) | ANALYTIC projectors, plain views |
|---|---|---|
| Frontier | `<schema>.projection_checkpoints.last_sequence_number`, advanced per event | a checkpoint too, but its requirement (60 s or more) is above gql-api's 10 s cap; a view has none |
| gql-api | in `CONSISTENCY_SCHEMAS` (`apps/gql-api/schemas.ts`), derived from the freshness map every projector's `.freshness()` feeds (`apps/projectors-runner/scripts/generate-freshness.ts`) | never listed |
| After a mutation | a read sending `x-required-event-seq: N` waits, within the largest requirement among the listed schemas it selects (1 s INTERACTIVE, 5 s NEAR; `x-consistency-timeout-ms` overrides, capped at 10 s), until each is at ≥ N; past the budget it is answered as the projections stand, marked stale (`extensions.freshness.stale`, `x-freshness: stale`) | the read returns at once; re-read at the schema's horizon |

gql-api decides per operation (`apps/gql-api/plugins/read-your-writes.ts`):
it walks the *selected fields* (not filter arguments), maps each GraphQL type
(and each `@freshnessFrom` column) to its Postgres schema, and waits only on
the ones in `CONSISTENCY_SCHEMAS`.

**The frontier vector** (interactive scope audit §8 step 8, B2). The engine
client (`packages/graphql-client`) sends `x-required-frontier:
onboard_review:1234,network_model:1200`: per waited schema the read selects,
the sequence the client's own acts require of it (command → emitted tags →
tables written, `mutation-scopes.generated.ts`). gql-api waits on each entry
at its own sequence, intersected with the schemas the document reads; a
schema the vector leaves out is not waited on. The old single
`x-required-event-seq` (every touched schema at one sequence) is still read
for one release — the engine sends it too, as the vector's max, and the old
query atoms and the Observer send only it; when both come, the vector wins.
Views (`network_workspace`, `survey_states`) have no checkpoints, so they are
never waited on, even where they read imperative tables.

## How a query is classified

Each query document has a **read model**, derived, never hand-written:

- **CONSISTENT** — every selected schema is in `CONSISTENCY_SCHEMAS` (or `auth`,
  which better-auth writes synchronously). Sends the sequence, waits, and is
  tracked by the banner.
- **MIXED** — a frontier schema and an eventual one. Sends the sequence (the
  frontier part waits) but never drives the banner: its eventual part may lag.
- **EVENTUAL** — no frontier schema (ANALYTIC projectors, views, computed fields). Never
  sends the sequence, never drives the banner; refreshed on its schedule.

The derivation:

1. gql-api's dev server writes `apps/gql-api/read-models.json` (type → schema,
   and `CONSISTENCY_SCHEMAS`) beside `schema.graphql` on every schema build
   (`makeReadModelsExportPlugin`).
2. `pnpm --filter dashboard read-models` (`apps/dashboard/scripts/read-models.ts`)
   walks every query in `src/gql/graphql.ts` the way the server does and writes
   `src/lib/graphql/read-models.generated.ts` (operation name → read model and
   schemas). `--check` fails when it is stale.
3. `makeQueryAtom` looks its document up by operation name. A document not yet
   derived counts as MIXED (waits, never raises the banner) and warns once.
   `skipSeq: true` forces EVENTUAL (lag-OK although the schemas have a frontier).

## What the banner means

Only for **CONSISTENT** queries on screen that have not read the mutation's
sequence:

- The orchestrator (`lib/graphql/consistency.ts`) gives every affected query
  that waits the sequence, writes a pending entry for the CONSISTENT ones on
  screen, and refreshes every node of every affected key (idle nodes are marked
  stale and re-read with the header when they remount).
- The query atom resolves the entry itself: a read that **sent** sequence S and
  succeeded resolves entries ≤ S. A read that fails for another reason stops
  being tracked (it shows its own error). A read answered stale proves
  nothing: its entry stays, and the key is re-read at its budget and three
  times it.
- Under 10 s nothing global shows. Then the banner names what is behind and the
  act: "The period list is catching up with your last change after Revise
  target"; several queries: "2 parts of this page are catching up…", with the
  labels in a hovercard. From 30 s: "… is still catching up · Retry" (re-reads
  those queries only); from 1 min also "Contact support". Entries expire after
  10 minutes; they live in memory (a reload has no headers left to wait with).
- **Inline**: a panel renders `<CatchingUp queryKey="listDemandPeriods" />`
  (`components/consistency-banner.tsx`) beside its data: "Updating… after
  Revise target", then "Still catching up · Retry". While it is mounted, the
  global banner leaves that query to the panel; the global banner is the
  fallback for queries no panel shows inline.
- Eventual and mixed queries a mutation changed get no banner: a quiet floating
  "Analytics refresh within 5 seconds / within a minute / within a few minutes"
  (the slowest horizon among them), and are re-read at their horizon and three
  times it (`eventualMs` in `read-models.generated.ts`: the largest requirement
  among their eventual schemas).
- The shell's status slot (connection beats consistency) mounts the
  orchestrator and renders `ConsistencyBannerContent` only when no connection
  banner shows.

## Adding a query or a mutation

- **A query**: write the document, run codegen, then `pnpm --filter dashboard
  read-models`. If it is CONSISTENT and listed in the invalidation map, give it a
  label in `lib/graphql/read-labels.ts` (`queryLabels`: "the period list").
- **A read-your-writes schema**: add it to `CONSISTENCY_SCHEMAS` only if the
  dashboard writes it and re-reads it in the same interaction; the dev server
  rewrites `read-models.json`; regenerate.
- **A mutation**: add it to `mutationAtoms`, list its queries in
  `invalidation-map.ts` (eventual ones too — they are only re-read), and name
  the act in `mutationActLabels` (compile-time complete).
- `pnpm --filter dashboard test` (`read-model.test.ts`) checks: the generated
  map is current; every CONSISTENT query reads only frontier schemas; every
  query in the invalidation map is derived; every mutation has an act name and
  every CONSISTENT query it lists a label; no eventual query waits or drives the
  banner; and the banner's wording and timing.
