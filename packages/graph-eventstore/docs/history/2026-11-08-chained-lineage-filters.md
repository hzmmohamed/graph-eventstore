> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-11-08-chained-lineage-filters.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Chained lineage event filters: design and verdict

**Date:** 2026-11-08
**Status:** Proposal evaluated. **Verdict: not yet.** Fix the trigger in command code, add one Postgres index, and add
two small builder features. Keep the chained-filter design below for when graph authorization (W5) needs it.
**Trigger:** `CommitDispatchPlan` timed out in production (gql-api's 503 at ~27 s), 2026-11-08, with 18.09 M events.
**Scope:** `packages/graph-eventstore` (filters, the four stores, replication scopes) and `packages/commands`
(preconditions, the shared folds in `lineage.ts`).

---

## 0. Summary

- **The problem is narrower than it looks.** Only one in-memory join in the command code is slow because filters can't
  chain: the Observer protocol-level check (`protocolReportFilters`), used by two preconditions in two commands. It is
  slow because it reads `UserLoggedInOnUnknownDevice` (3.4–9.1 s on production) and `ObserverAppVersionReported`
  (4.3–42.1 s) as whole tags. The other two whole-tag reads it makes, `UserLoggedInOnDevice` and the
  `UserAccountCreated` lookup, never crossed the 1 s slow-query log.
- **The logins read is unnecessary today.** A report's `flat_ids` already holds the account (report → login →
  account; verified in the append code, §1.2). With the account ids in hand, "the reports of these field researchers"
  is one exact filter per account, with no chaining. The account ids come from the `authSystemId`s with one read when
  the input is decoded. The codebase already does this for organizations (`EventStoreOrgIdFromAuthSystemOrgId`,
  `commands.ts:371`) and, on the read side, for accounts (`sync-authorization.ts:165-174`).
- **The proposal's SQL needs corrections.** (1) `jsonb_path_ops` can't use `?|`, but it can use `@> ANY(array)`, so no
  `LATERAL` is needed for membership (measured, §3d). (2) A plain `flat_ids @> [account]` probe is not "one cheap
  probe". An account is the ancestor of every ping its field researcher sent, so its posting list holds thousands to
  hundreds of thousands of entries. (3) Without a `(tag, ancestor)` index, the planner turned the proposed `LATERAL …
  LIMIT 1` into 30 scans of the whole tag: 115,135 buffers, against 3,840 for the whole-tag read it was meant to
  replace (§3d). Every chained design needs that index first.
- **The `(tag, ancestor)` index is the real store-level win.** It is a GIN `jsonb_path_ops` index on
  `jsonb_build_object(tag, flat_ids)` (behind an `IMMUTABLE` wrapper). It is the same size as today's lineage index
  (45 MB against 42 MB on a 3 M-row synthetic table). It makes every tag-scoped lineage probe exact, whatever the
  ancestor's fan-out: 305 buffers for 30 accounts' reports, against 3,840 for the whole tag. It helps every scoped
  filter, not only chains.
- **The whole-tag filters also cause false conflicts.** A whole-tag filter conflicts with any matching event appended
  anywhere in the store. So while a dispatch commit runs for 10–27 s, any field researcher's login or app-version
  report anywhere, in any organization, fails it with `OptimisticLockError`. Dispatch happens when field researchers
  are opening their apps. The app version is also not something a command can pin: a field researcher can downgrade a
  second after the commit. That fact should be advisory, not pinned.
- **Verdict: don't build chaining now.** Do the five steps in §5 instead. Revisit when the W5 path-query compiler
  needs a compile target for "hop, then probe" (`docs/plans/2026-10-28-authorization-as-path-queries.md` §5), or when
  three or more commands need a source set that depends on the data and whose growth must conflict.

---

## 1. How lineage filtering works today

### 1.1 The filter value

`LineageEventFilter` (`packages/graph-eventstore/src/LineageEventFilter.ts:79-101`) is plain data with four fields:

| Field | Meaning |
|---|---|
| `eventTag` | exactly one tag |
| `payloadPredicate` | JSON Logic over the payload (`true` when absent) |
| `tracesTo` | `{ AncestorTag: [ids] }`, flattened to one list of ids that must **all** be ancestors (a conjunction) |
| `occurredAt?` | a half-open window, `[from, to)` |

`makeLineageEventFilter` (`:103-126`) types `tracesTo` as `GetLineageRecord<Events, Tag>`: the keys are the tags
reachable through the backlinks (`GetLineageTags`, `:53-71`, not exported). The keys only group ids for the type. At
run time the record is flattened: `Object.values(tracesTo).flat()`.

Three consequences matter for this design:

1. **A filter can't say "any of these ancestors".** `tracesTo: { UserAccountCreated: [a, b] }` means "traces to a
   **and** b". An "any of" needs one filter per id. `sync-authorization.ts:165` already says so: "One filter per
   account: ids inside one `tracesTo` are a conjunction". `lineage.ts:43-46` notes the same.
2. **A filter can't select an event by its own id.** `flat_ids` holds ancestors, not the event itself. This is why
   `directionInNetworkFilters` reads `DirectionDocumented` across the whole store to find one direction
   (`lineage.ts:588-605`). Commands have `.queryById`, but preconditions don't (`CommandBuilder.ts:434-441`).
3. **A precondition can declare a dynamic set of filters.** `.filters((input) => Record<string, Filter>)` may build
   its keys from the input. `allInNetworkFilters` (`lineage.ts:506`) and `sync-authorization.ts:166` already do. So
   "one filter per account" is available today.

### 1.2 `flat_ids`: the ancestor closure (verified)

On append, each node's `flat_ids` is set to its direct parent ids plus each parent's `flat_ids`, deduplicated
(`GraphEventStoreClientPostgres.ts:2331-2410`). A parent in the same chain contributes the closure computed earlier in
that loop. An external parent contributes its stored `flat_ids` (from the parent cache, or one batched read,
`:2346-2387`). Because every parent's `flat_ids` is already its own closure, the result is the **full transitive
ancestor closure**. The event's own id is not in it. SQLite (`GraphEventStoreClientSqlite.ts:1371-1440`), memory and
KV (`ancestorClosure`, `flatIdsPerNode`) compute the same thing. Replicated inserts derive the closure from stored
parents (`GraphEventStoreClientSqlite.ts:784-830`).

For the trigger:

- `ObserverAppVersionReported` backlinks `userLogin: [UserLoggedInOnDevice, UserLoggedInOnUnknownDevice]`
  (`packages/events/src/events.ts:4233-4250`).
- Both login tags backlink `accountCreation: "UserAccountCreated"` (`:4218-4230`).

So `flat_ids(report) = [login, account]`, and **the account is an ancestor of the report**. The proposal's insight
holds.

There is a corollary that matters for indexing. `UserLocationCaptured` also backlinks `userLogin`, so **every ping
traces to its account**. With ~15 M pings, an account id's GIN posting list is dominated by pings: on average roughly
15 M divided by the number of accounts, and heavy field researchers have far more.

Every stored event also has `backlink_paths` (all four stores), the labelled path tree used by commutativity rules
(`Commutativity.ts:54-63`). For a ping it is
`{"userLogin": {"[UserLoggedInOnDevice]": {"_id": <login>, "accountCreation": {"_id": <account>}}}}`. It is not
indexed and no filter reads it. §3e comes back to it.

**Ordering invariant (used in §4.3).** A parent must exist before its child is appended (`MissingCausalParent`).
Postgres serialises all appends and replicated inserts under one advisory lock (`:1507`, `:2291`). So **in every store
an ancestor's `sequence_number` is lower than its descendant's**.

### 1.3 Postgres: SQL and indexes

The table is created at `GraphEventStoreClientPostgres.ts:514-524`. `flat_ids` and `backlinks` are JSONB, and
`backlink_paths` is added at `:546-560`. The indexes:

| Index | Where | Serves |
|---|---|---|
| `events_pkey (id)` | DDL | by-id reads, parent lookups |
| `idx_tag (tag)` | `:528` | tag reads (legacy) |
| `events_sequence_number_idx` | `:716-748` | ranges and the head |
| `events_lineage_pathops_idx`: GIN `(flat_ids jsonb_path_ops)`, `fastupdate = off` | `:750-810`, replaces `idx_lineage` | `flat_ids @> …` only. `jsonb_path_ops` supports `@>`, `@?` and `@@`, and **not** `?` or `?\|` (comment at `:1037-1041`) |
| `events_tag_sequence_idx (tag, sequence_number)` | `:829-860` (commit 47ba0519b) | per-tag range reads; also every whole-tag filter read |

How a filter becomes SQL (`buildSingleFilterCondition`, `:1015-1063`): `tag = $t AND <JSON Logic → SQL over payload>
[AND sequence_number bounds] [AND occurred_at window] [AND flat_ids @> $ancestors::jsonb]`. `queryStream`
(`:1186-1245`) builds `tag IN (…) AND <predicates AND-ed> … ORDER BY sequence_number`. With more than one filter it
pools both the predicates and the ancestors (the known bug in the TODO at `:1227`). `captureContext` never hits that
bug because it calls `queryStream` one filter at a time.

### 1.4 `captureContext`, preconditions and `checkConflicts`

1. **Collecting the filters** (`CommandBuilder.ts:637-655`). The command's `.query()` filters are merged with every
   precondition's filters, namespaced `inv_<key>_<name>`. **Identical filters from different preconditions are not
   deduplicated.** `CommitDispatchPlan` declares `directionInNetworkFilters` three times and `protocolReportFilters`
   twice (§2.5).
2. **Capturing** (`GraphEventStoreClientPostgres.ts:2890-2950`). `atSequence = MAX(sequence_number)` (`:1466-1469`),
   then one `queryStream([filter], atSequence, 0)` per key. Each stream is **lazy and re-runnable**: running it
   executes the SQL, `sequence_number <= atSequence` keeps every run on the same snapshot, and **each run executes
   the SQL again**. This laziness is what 44dac5e23 relies on: a stream nobody runs costs nothing. The snapshot is
   sound because appends commit in sequence order under the advisory lock.
3. **Validating** (`CommandBuilder.ts:684-716`). The preconditions run concurrently (`concurrency: "unbounded"`). A
   validate function sees only its own streams and has no services (`Effect<…, never, never>`), so it can't read the
   store ad hoc. Handlers (`handlerEffect`) see `filterResults.queries` and `filterResults.preconditions`.
4. **Re-checking at append** (`:2304-2329`, `checkConflicts` at `:1065-1123`). Under the advisory lock:
   `SELECT COUNT(*), MAX(sequence_number) WHERE (<filter 1> OR … ) AND sequence_number > atSequence AND id NOT IN
   (<chain ids>)`. A match raises `OptimisticLockError` (a 409). The rows above `atSequence` are few, so the check is
   cheap even for whole-tag filters. **Its cost is semantic: a whole-tag filter conflicts with every event of that
   tag, in any organization.**

### 1.5 The four stores

| | Lineage match | Index | `captureContext` | `checkConflicts` |
|---|---|---|---|---|
| Postgres | `flat_ids @> $ids` | GIN `jsonb_path_ops` and `(tag, seq)` | yes, lazy streams | SQL, `seq > atSequence` |
| SQLite (`GraphEventStoreClientSqlite.ts:395-431`) | `EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value = '<id>')` per id, ids spliced into the SQL text | none on lineage | yes | SQL, same shape (`:433`) |
| Memory (`GraphEventStoreClientMemory.ts:137-160`, `:417-436`, `:785-825`) | `filterMatcher` (`FilterMatch.ts:57-87`): ancestors **pooled across filters**, window and payload per filter | none (scans the graph) | yes | scan; ignores `occurredAt` (returns a superset, which is safe) |
| KV / MMKV, the Observer (`GraphEventStoreClientKV.ts:571-614`, `:883-912`) | `filterMatcher` over an in-memory index | per-tag map for scopes | **no**: `captureContext` dies, because there are no sequence numbers (`:1739`) | none |

So a chained filter inside `captureContext` concerns three stores (Postgres, SQLite, memory). KV would need it only in
`queryStream`, `subscribe` and replication selectors.

Side observation, outside this note's scope: `abortActiveSurveyFn` (`apps/observer/core/survey-actions/
startSurvey.ts:263-286`) runs `cmd.execute` on the session store. Outside training mode that store is KV
(`core/session/atoms.ts:340`), and `execute` always calls `captureContext`. That path looks like it would die. Worth
checking.

### 1.6 Replication scopes

A scope is a set of seeds in wire shape, `{ eventTag, payloadPredicate, tracesTo }` (`ReplicationStream.ts:57-75`,
`seedOf` at `:133-136`; `LineageEventFilterWireSchema`, `SyncRpc.ts:38-45`). The key is a content hash of the
canonical seeds. **The wire schema drops extra properties**: `LineageEventFilter.ts:94-99` notes this for
`occurredAt`, where a windowed seed fetches a superset. For a chained filter, dropping the chain would fetch **every**
event of the target tag. That is a silent data leak, not merely a superset, so a chain must be refused at the boundary,
never dropped (§4.6).

---

## 2. The problem's real extent

### 2.1 Evidence from production (read-only: RDS logs and Performance Insights)

The RDS Postgres log (`log_min_duration_statement` = 1 s; I read the hourly files 2026-11-07 10–11h and 2026-11-08
02–09h) holds 6,030 slow statements. 115 are on `events` (mostly projectors' lineage reads), and **12 are from
`gql_events`** (gql-api's commands). All 12 are the whole-tag `queryStream` form,
`WHERE tag IN ($1) AND TRUE AND sequence_number >= 0 AND sequence_number <= 18092308|9`:

| Tag | Reads | Duration |
|---|---|---|
| `UserLoggedInOnUnknownDevice` | 6 | 3.4, 4.5, 4.6, 6.9, 7.1, 9.1 s |
| `ObserverAppVersionReported` | 6 | 4.3, 4.7, 7.2, 7.2, 8.5, **42.1** s |

They come in pairs on two backends at the same second: the two preconditions run concurrently, each reading its own
copy. `UserLoggedInOnDevice` and the `UserAccountCreated` payload lookup never appear, so each took under 1 s. (The
commit message of 44dac5e23 says four reads of 5–42 s each; the log shows two of the four.) The 42 s read overlapped
heavy tile-builder load: `tiles_builder` logged 4,124 slow statements in the same files.

Performance Insights (`db.sql_tokenized`, user `gql_events`; it aggregates every whole-tag single-filter read):

- 2026-11-08 06:00–09:10: ~57 calls, **avg 637 ms, 6,421 rows/call, 673 shared blocks read/call**.
- 08:50–09:05: avg 1.57 s, 8,672 rows/call.

The instance is a db.m7g.large with gp3 storage (200 GB, 3,000 IOPS).

### 2.2 Why a whole-tag read is slow: heap pages, not index work

The plan is fine: `Index Scan using events_tag_sequence_idx` (confirmed on a synthetic copy, §A). The cost is
**random heap pages**. A rare tag's rows are scattered through 18 M rows, most of them pings, so each row is roughly
one page. On a cold cache with 3,000 IOPS, a few thousand rows cost seconds. Rows-per-call times blocks-read-per-call
in PI fits this. Then each row is decoded through Effect Schema and the migrator in the Lambda.

I could not tell whether the logged durations include the client's back-pressure (a streamed read is paced by the
consumer). Some of each duration may be the decode in gql-api.

### 2.3 Audit: filters that read a whole tag (no `tracesTo`)

The method: a scanner over every `makeLineageEventFilter`, `looseFilter` and `typedFilter` call in `apps/` and
`packages/` (balanced-paren parse), with the hits read by hand. In `commands.ts` there are 130 filter constructions,
11 of them whole-tag. (The scanner's 7 other hits, the demand-period filters at `:975-994`, are network-scoped through
a variable.) `lineage.ts` adds 11 store-wide filters in one helper.

Production counts are **estimates**: I ran no production queries. One `SELECT tag, count(*) FROM events GROUP BY tag`
on a copy would replace them. Costs are scaled from §2.1, at about 0.1–0.2 ms and one cold page per row.

| # | Where | Tag (predicate) | Used by | Est. rows (prod) | Likely cost | Risk |
|---|---|---|---|---|---|---|
| 1 | `commands.ts:7843` `protocolReportFilters` | `UserLoggedInOnDevice` | `AssigneesSupportReturnDirections`, `AssigneesReadDirections` → `AssignScheduledSurvey`, `CommitDispatchPlan` | 10k–30k | < 1 s observed (cached or clustered) | medium; grows with every login |
| 2 | `:7844` | `UserLoggedInOnUnknownDevice` | same | 10k–50k (legacy import) | **3.4–9.1 s observed** | **high** |
| 3 | `:7848` | `ObserverAppVersionReported` | same | 1k–10k, growing since 2026-10-12 | **4.3–42 s observed** | **high**; grows per login × bundle |
| 4 | `:7838` | `UserAccountCreated` (`authSystemId in …`) | same | 1k–5k | < 1 s | low |
| 5–9 | `:5560`, `:5688`, `:6361`, `:8095`, `:8479` | `UserAccountCreated` (`authSystemId ==` / `in`) | `TrafficCountResearcherIsDesignated`, `AssignFRToPost`, `CountingPlanResearchersDesignated`, `AssignScheduledSurvey`, `CommitDispatchPlan` | 1k–5k | 0.1–0.5 s each | low |
| 10 | `:15690` | `UserAccountCreated` (`email in …`) | `DesignateFieldResearchersByEmail` | 1k–5k | 0.1–0.5 s | low |
| 11 | `:385` (decode, not in a context) | `OrganizationCreated` (`authSystemId ==`) | org-scoped command inputs | tens | negligible | none |
| 12 | `lineage.ts:598-603` `directionInNetworkFilters` | `DirectionDocumented`, `RouteDocumented`, `RouteReturnDirectionDocumented`, `…Discontinued`, `…Retracted`, five route endings, `NetworkConclusionRetracted`: **11 whole-tag filters** | `DirectionsAreInNetwork` (20 commands), `DirectionsReachTheObserver` (3), `AssigneesSupportReturnDirections` (2), Absorbed Direction Shares Ends; **21 commands** | directions ≥ 7.7k (City A alone), routes ≥ 3.9k, endings hundreds to a few thousand | ~0.5–2 s for a full directions or routes read cold; endings 0.05–0.5 s | **medium-high, unmeasured** (§2.5) |
| 13 | `command-authorization.ts:168` `allOrganizations` | `OrganizationCreated` | sync gatekeeper, org checks | tens | negligible | none |
| 14 | `sync-authorization.ts:180` | `UserAccountCreated` (`authSystemId ==`) | `callerFacts`, cached per request | 1k–5k | < 0.5 s | low |

Outside the server:

- `apps/legacy-import-tool/src/server/HttpServer.ts:338` (`NetworkSurveyProjectCreated` by name): an offline tool.
- About 20 Observer sites (`survey-actions/commands.ts`, `project/open-work.ts`, the training seeds, diagnostics):
  these read the device's own KV store, which is bounded by the device's sync scope. They are not a production risk.

### 2.4 Audit: places that join filter results in memory

These are joins a chain could express, as opposed to joins between filters that share a scope (`standing`, verdict
folds), which are scoped and cheap.

| # | Join | Where | Why in memory | Cost today |
|---|---|---|---|---|
| J1 | users (payload) ⨝ logins (2 whole tags) ⨝ reports (whole) | `latestProtocolLevel` / `protocolLevelsOf`, `commands.ts:7862-7930`; 2 preconditions × 2 commands | the account ids aren't known until after the users read | **the trigger** (§2.1) |
| J2 | users (payload) ⨝ designations (project) ⨝ revocations (project) | `TrafficCountResearcherIsDesignated` (`:5544`), `designationsByAuthId` (`:6345-6400`), handlers of `AssignFRToPost` (`:5653`), `AssignScheduledSurvey` (`:8073`), `CommitDispatchPlan` (`:8412`), `DesignateFieldResearchersByEmail` (`:15674`): **6 sites** | same: `authSystemId` → account | low: a small payload lookup joined to project-scoped reads |
| J3 | directions (all) ⨝ routes (all) ⨝ route endings (all) ⨝ retractions (all) ⨝ legacy returns (all) | `resolveDirection`, `directionInNetwork`, `endedIn(…, "route", "all")`, `lineage.ts:597-690`; 4 preconditions, 21 commands | a filter can't select by id, and a route's endings trace to the route, which is an **ancestor** of the direction, not a descendant | medium-high; see §2.5 |

**J1 is the only join whose fix needs ids from another read, and it is solvable by resolving the ids when the input
is decoded** (§3a). J2 is already cheap. J3 is a different shape from the proposal ("the endings of the route that
is an ancestor of this direction"). The proposed `tracesToAnyOf` (target traces to a source) doesn't express it
without a second hop through the source's own ancestors. So **the proposed shape covers one of the three joins.**

### 2.5 Hidden amplification (read from the code, not measured)

- **The same filters, declared more than once.** `CommitDispatchPlan` gets `directionInNetworkFilters` from three
  preconditions (33 store-wide streams) and `protocolReportFilters` from two (8 whole-tag streams). They are read
  separately and OR-ed separately into the conflict check.
- **Each fold runs its stream again.** For every direction, `resolveDirection` runs `directions:all` and `routes:all`
  (each with `runHead`, stopping at the match), and `endedIn(…, "route", "all")` collects six whole-tag streams.
  That is about 8 whole-tag queries per direction per precondition, or 11 for a reversed direction. A
  `CommitDispatchPlan` with 40 directions would run on the order of 3 × 40 × 8 ≈ 1,000 queries of small whole tags.
  `DescopeDirections` and `AssertCoverageForDirections` take many directions too.
  - PI shows only ~57 whole-tag reads in the 06:00–09:10 window. The commits that morning probably had few
    directions: the timed-out one was a census shift commit, with none.
  - **This is the next timeout waiting to happen, and it has nothing to do with chaining.**
- **False conflicts.** Every whole-tag filter in a context conflicts with any new event of its tag, in any
  organization. Logins and app-version reports cluster in the morning, which is when dispatch is committed. I can't
  count the resulting 409s: gql-api counts `appendConflictsTotal`, but I didn't read the metric store.

### 2.6 What I couldn't measure

- Production per-tag counts (the estimates above are from the domain).
- Whether the logged durations include gql-api's back-pressure.
- Production `work_mem`, which decides whether a high-fan-out GIN bitmap goes lossy (§3c).
- The new index's size and build time on 18 M rows. The synthetic table is 3 M rows; scaled by row count, expect a
  few GB and a CONCURRENTLY build of tens of minutes on the m7g.large, off-peak.
- The conflict rate.
- The per-direction re-runs in production.

---

## 3. Alternatives

### (a) Mitigation in command code

**a1. Lazy reads (done, 44dac5e23).** The reports are read only when some work is return or direction work. This
solves census and route-anchored commits. A commit with direction work still pays for everything. Once
`ENFORCE_OBSERVER_MIN_VERSION` is on (`observer-rollout.ts`), **every** new direction scheduling is direction work,
so the mitigation stops helping exactly when the switch is turned on.

**a2. Resolve the accounts when the input is decoded, then read one filter per account.** *Recommended.*

- Resolve the accounts in the input schema, with an `S.decodeTo(…, SchemaGetter.transformEffect(…))` that reads
  `UserAccountCreated` by `authSystemId` through `EventStoreReader`. This is the shape of
  `EventStoreOrgIdFromAuthSystemOrgId` (`commands.ts:371`).
- Or have the dashboard send account ids, decoded with `eventId("UserAccountCreated")`, which costs a primary-key
  probe. The dispatch views already know the members. `CommitDispatchPlan`'s handler needs the account ids anyway,
  for the `ScheduledSurveyAssignedToFR` backlinks.
- Then declare the filters:

```ts
/** One filter per account: ids in one `tracesTo` are a conjunction (sync-authorization.ts). */
const protocolReportFilters = (accounts: ReadonlyArray<EventIdBrand<"UserAccountCreated">>) =>
	Object.fromEntries(
		Arr.dedupe(accounts).map((account) => [
			`reports:${account}`,
			makeLineageEventFilter(cmdRegistry.eventRegistry, "ObserverAppVersionReported", {
				tracesTo: { UserAccountCreated: [account] },
			}),
		])
	) as Readonly<Record<string, LineageEventFilter<Registry, "ObserverAppVersionReported">>>
```

The fold groups reports by account directly: each node carries `ancestorClosure` (`LiveEventNodeBuilder.ts:30`), and
the filter key names the account. **The two login reads disappear.** One `authSystemId` may map to several accounts
(the legacy import merges people), so a work item is refused when none of its accounts reports a high enough level,
which matches `latestProtocolLevel` today.

- **Cost.** N probes, where N is the distinct assignees (≤ ~100 per commit). With today's index each probe is
  `BitmapAnd(GIN account, (tag, seq))`: 49 buffers for one account and 829 for 30 in the synthetic run. At production
  fan-out (tens of thousands of pings per account) the GIN side gets bigger and may go lossy (§3c). With the
  `(tag, ancestor)` index it is exact.
- **Consistency.** The account lookup runs before the fence, so it is not pinned. An account is a root event, and the
  map from `authSystemId` to accounts only grows when an account is created for an existing auth id (the legacy
  merge path). That loses nothing a dispatch cares about. The report filters stay pinned, but only the assignees'
  reports can conflict.
- **Effort.** Hours: one helper (`accountsOfAuthIds`, which `sync-authorization.ts:176` can share), the work input
  gains `assigneeAccountIds` or decodes to it, and the two preconditions change.
- **Bound.** One filter per account means N statements. Past a few hundred assignees in a single command, merge them
  into one `@> ANY` read (§4.2) or page the command. RouteLab's largest dispatch is far below that.

**a3. Merge the two protocol preconditions.** `AssigneesSupportReturnDirections` and `AssigneesReadDirections` read
the same facts. One precondition with two thresholds halves the reads and conflict terms. Alternatively, dedupe in
the builder (e2), which fixes this everywhere.

**a4. Two-phase commands** (a read command, then a write command carrying the ids). This is a2 done by the client. It
is only worth it when the ids can't be decoded server-side. It doubles round trips and gains nothing over a2 here.

**a5. Fix the `lineage.ts` direction folds (J3) without chaining.**

- Collect each `…:all` stream **once** per precondition: build `HashMap`s of directions, routes and ended routes,
  then answer every direction from them. This is a pure fold change.
- Scope the reads by the command's network (`tracesTo: { NetworkModelCreated: [network] }`) instead of the whole
  store, so City A's directions don't count against Cairo.
- An `ids` filter (e3) turns `directions:all` into primary-key lookups.

### (b) Domain or event design

**b1. Backlink reports to the account directly.** This is not needed: the closure already has the account (§1.2). It
would add a redundant edge and change the content addresses of future reports. **Reject.**

**b2. Is the protocol check a precondition at all?** It is a rollout guard on what an app can do. A command can't
make it true: an FR can install an old APK or switch phones a second after the commit. So pinning the reports in the
conflict set buys no guarantee, only false conflicts. Three options:

- keep it as a precondition but **advisory**: read inside the snapshot, not in the conflict set (e1);
- warn on the dashboard before commit from `users_devices`, which already has the latest protocol level per user
  (`packages/projections/src/UsersDevicesProjector.ts:129`, `:312-316`), and keep a cheap precondition (a2) as the
  backstop;
- once `ENFORCE_OBSERVER_MIN_VERSION` is on and the sync gate refuses old builds, drop the precondition and let the
  Observer refuse work it can't read.

I'd do the first two now and decide the third with the owner once level 3 is universal.

**b3. A `latest` fold carried by an event** (e.g. an "app capability changed" event per account, so the latest is a
single read). That is a projection written as events. It adds a write per report and an ordering problem (offline
reports arrive late). **Reject**; `latest` belongs in a read.

### (c) Store-level fixes short of chaining

| Option | Effect on the trigger | Effect elsewhere | Verdict |
|---|---|---|---|
| A `sequence_number` lower bound | none: the read already uses `(tag, seq)`, which touches only the tag's rows | none | reject |
| An `occurredAt` window (e.g. reports in the last 90 days) | none in I/O: there is no `(tag, occurred_at)` index, so the window filters after the heap fetch. It also changes meaning: a stale report reads as level 1 | a `(tag, occurred_at)` btree would help windowed reads in general | not for this |
| **`(tag, ancestor)` GIN index**: `CREATE INDEX … USING GIN ((tag_lineage(tag, flat_ids)) jsonb_path_ops) WITH (fastupdate = off)`, where `tag_lineage(text, jsonb)` is an `IMMUTABLE` SQL wrapper over `jsonb_build_object` (the builtin is not immutable, measured). A probe is `tag_lineage(tag, flat_ids) @> '{"T": ["a"]}'` | every per-account probe becomes exact: one GIN key per (tag, ancestor) pair, because `jsonb_path_ops` hashes the whole path | **every** tag-scoped lineage filter becomes exact, whatever the ancestor's fan-out. High-fan-out ancestors (accounts, logins, projects, networks) are exactly the common scopes | **do it, after measuring on a production copy** |
| `latest` without chaining (`DISTINCT ON` the account) | needs to know which element of `flat_ids` is the account. `flat_ids` has no tags, but `backlink_paths` does (`#>> '{userLogin,[UserLoggedInOnDevice],accountCreation,_id}'`) | a general "group by a labelled ancestor" | not needed: with per-account probes each result is small |

What the index measured (synthetic, 3.04 M rows, §A): 45 MB against 42 MB for the current lineage index. For 30
accounts' reports: **305 buffers, against 3,840** for the whole-tag read. Latest-per-account: 305, against 115,135
without it. The conflict-shaped OR of 30 terms: 72 buffers.

At production scale it should be about the size of the existing lineage index. Once every lineage condition in all
the Postgres SQL compiles to it, the old index can go: every filter has a tag. `queryStream`'s multi-filter form
becomes an OR of per-tag terms, which also fixes the pooling half of the TODO at `:1227`. Until that switch, both
indexes cost write amplification on every append: about one more GIN insert per (event, ancestor). The ingest rate
(dominated by pings, each with a two-element closure) easily absorbs that.

Why the plain index isn't enough at production scale: a GIN bitmap scan for one account yields every event under it,
pings included (3,200 per account in the synthetic table; tens to hundreds of thousands in production). The planner
does `BitmapAnd` it with the tag bitmap (measured), but with the default `work_mem` of 4 MB a bitmap of a few hundred
thousand TIDs can go lossy. Then the heap recheck touches every page of the intersection's chunks, which can approach
the whole-tag read. I couldn't verify `work_mem` or production fan-out.

### (d) Chained filters as proposed, with corrections

| Proposal | Correction |
|---|---|
| CTE + `CROSS JOIN LATERAL`, one probe per source id, because `?\|` can't use `jsonb_path_ops` | Membership needs no `LATERAL`: GIN serves `@> ANY(array)` (`Index Cond: (flat_ids @> ANY (…))`, measured on PG 18). `LATERAL` is only needed for `latest` per source. And **without** the `(tag, ancestor)` index the planner doesn't probe: with 30 sources it read the whole tag and filtered in a nested loop (3,901 buffers, Q2); with `LIMIT 1` it scanned the whole tag 30 times (115,135 buffers, Q4). The proposal's cost argument holds only with the new index |
| "One GIN `@>` probe per source id" is cheap | It is cheap only for low-fan-out sources. An account is the ancestor of all its pings |
| `latest: { per: source, count: 1 }` | Unnecessary once probes are exact (per-source results are tens of rows). It complicates conflict semantics: a late-synced older report would conflict anyway. Leave it out of v1 |
| Typed so the source tag must be an ancestor in the target's lineage | Right, but it needs `GetLineageTags` exported. That type is already deep over 259 events (`reference_event_registry_type_depth`); test the compile time before adopting it. It also **can't express J3** (source and target share an ancestor; the source is not an ancestor of the target) |
| Conflicts: new sources via the source filter; new targets via the lateral query over `seq > atSequence` | Correct, and exact for targets thanks to the ordering invariant (§4.3). The source term is conservative |
| Cap of ~1,000 source ids | Keep it, as a hard, typed failure, never truncation (§4.4) |
| KV and memory do an in-memory join; replication scopes later | KV can't `captureContext` at all. The memory store's `filterMatcher` pools ancestors across filters, so a chain must be matched per filter. Replication: refuse, don't drop (§4.6) |
| The logins read disappears | **Verified**, and it disappears without chaining too (a2) |

### (e) Better options found

**e1. Advisory (unpinned) filters.** A precondition filter option, e.g. `makeLineageEventFilter(…, { pinned: false })`,
or a builder method `.advisoryFilters(…)`. The filter is read inside the snapshot (`<= atSequence`) but left out of
`checkConflicts`.

- **Where it changes code:** `CommandBuilder` builds the `filters` it hands `checkConflicts` without them. This is
  one place, store-agnostic, and no store changes.
- **Who uses it:** facts a command can't hold anyway (app versions, device state), and whole-tag reference reads
  whose churn is unrelated to the command.
- **Risk:** misuse turns a real invariant into a check-then-act race. Make the name say so (`advisory`) and require a
  justification in the precondition's description.
- **Bound:** none. It only removes conflict terms.

**e2. Deduplicate and memoize context streams.**

- Key each filter by its canonical form: `deriveSeedKey` (`ReplicationStream.ts:85`) extended with `occurredAt`.
  Run each distinct filter once per context, and share the result between every key and precondition that declared
  it. That is safe because every run is bounded by `<= atSequence`, so it is deterministic.
- Effect: `CommitDispatchPlan`'s 41 duplicated whole-tag streams become 15, and the J3 folds stop re-running queries
  per direction (the memo makes a5's "collect once" automatic).
- Bound: the memo holds what a command already collects. Cap it, e.g. at 50k rows per context, past which a fold
  gets the stream rather than the memo.
- Where it changes code: `CommandBuilder` only (`Effect.cached` per distinct filter).

**e3. An `ids` filter option** (`{ ids: [...] }` → `id = ANY($ids)`; memory and KV match by id). A precondition can
then read "these directions" or "this route" by primary key. It **never conflicts**, because a content-addressed id
can't appear above `atSequence` once it exists (and `eventId()` decoding already proved existence). This turns J3's
`directions:all` into D lookups. Route endings still need the route ids. A handler that has them can declare
`tracesTo: { RouteDocumented: [route] }` per route in a second command phase, or the command input can carry the
route.

**e4. Labelled-path filters over `backlink_paths`** (`backlink_paths @> '{"userLogin": {"[UserLoggedInOnDevice]":
{"accountCreation": {"_id": "a"}}}}'`). This is containment on a labelled path, which distinguishes "X is the
designee" from "X is the actor". The W5 design wants exactly that check (`2026-10-28-authorization-as-path-queries.md`
§1–2: "the label check on each candidate's row"). It would need its own GIN index. **Not for this problem**; note it
for W5.

### Comparison

| | Fixes the trigger | Fixes false conflicts | Helps J3 | Stores touched | Effort | Consistency risk |
|---|---|---|---|---|---|---|
| a2 per-account filters | yes (exact with the index) | yes (assignees only) | no | none | hours | the lookup is unpinned (harmless) |
| b2 + e1 advisory | partly (no conflicts) | yes | no | none (builder) | a day | opt-in misuse |
| c `(tag, ancestor)` index | makes a2 exact | no | no | Postgres only (an index; SQL compile change) | 1–2 days plus a production-copy rehearsal | none |
| e2 dedupe and memo | halves the reads | halves the terms | **yes** | none (builder) | a day | none (same snapshot) |
| e3 `ids` filter | no | no | **yes** | all four (trivial) | a day | none |
| d chaining | yes | yes | **no** (wrong shape) | 3 for contexts, 4 for reads and scopes, plus the wire | 1–2 weeks with tests | new conflict rules, new failure mode at the cap |

---

## 4. Chained filters: the design to keep for later

This is written so it can be picked up when W5 or a third use case needs it. It assumes the `(tag, ancestor)` index
exists.

### 4.1 API and types

```ts
// LineageEventFilter.ts
export interface ChainedSource<Reg extends SealedEventRegistry, S extends keyof Reg["events"] & string> {
	readonly _tag: "ChainedSource"
	/** Depth 1: a source filter is never itself chained. */
	readonly filter: LineageEventFilter<Reg, S> & { readonly tracesToAnyOf?: never }
	/** Hard cap on the source ids; a context whose source matches more fails (never truncates). */
	readonly maxSources: number
}

export interface LineageEventFilter<Reg, Tag, Payload, LineageRecord> {
	// … eventTag, payloadPredicate, tracesTo, occurredAt as today
	/**
	 * The events that ALSO trace to at least one event the source matches
	 * (an existential over the source; `tracesTo` stays a conjunction).
	 */
	readonly tracesToAnyOf?: ChainedSource<Reg, GetLineageTags<Reg["events"], Tag>>
}

export const chainFrom = <Reg extends SealedEventRegistry, S extends keyof Reg["events"] & string>(
	filter: LineageEventFilter<Reg, S>,
	options: { readonly maxSources: number }
): ChainedSource<Reg, S> => ({ _tag: "ChainedSource", filter, maxSources: options.maxSources })

// Use (J1, had the account ids not been decodable):
makeLineageEventFilter(reg, "ObserverAppVersionReported", {
	tracesToAnyOf: chainFrom(
		makeLineageEventFilter(reg, "UserAccountCreated", {
			payload: { in: [{ var: "authSystemId" }, authSystemIds] },
		}),
		{ maxSources: 200 }
	),
})
```

- `GetLineageTags` gets exported. `S extends GetLineageTags<…, Tag>` gives the compile-time check that the source tag
  is upstream of the target.
- Typing gate: measure `tsgo` time on `packages/commands` before and after. If it regresses noticeably, fall back to
  `S extends keyof Reg["events"]` plus a registry-level runtime check at `make` time.
- Folds read which source a target belongs to from `ancestorClosure`. The result type is unchanged.

### 4.2 SQL per store

**Compile strategy: two steps inside the store, not one SQL statement.** First the store reads the source ids on the
snapshot, then it runs the target query with the ids as a bound array. This choice has four reasons:

- it is portable to SQLite and memory;
- the cap check is natural (count before probing);
- it avoids the planner's nested-loop choices (Q2 and Q4 in §A);
- both statements are bounded by `<= atSequence`, so together they are as consistent as one statement.

Postgres:

```sql
-- step 1 (source): today's single-filter SQL plus a cap probe
SELECT id FROM events
WHERE tag = $sourceTag AND <source payload> [AND <source lineage via tag_lineage>]
  AND sequence_number <= $atSequence
LIMIT $maxSources + 1;          -- more than maxSources rows → ChainSourceLimitExceeded

-- step 2 (target)
SELECT … FROM events
WHERE tag_lineage(tag, flat_ids) @> ANY ($probes::jsonb[])   -- $probes = [{"<targetTag>": ["<sourceId>"]}, …]
  AND <target payload> [AND tag_lineage(tag, flat_ids) @> '{"<targetTag>": [<tracesTo ids>]}']
  AND sequence_number <= $atSequence
ORDER BY sequence_number;
```

- **Plan argument.** `@> ANY(array)` on the GIN index is one index search per element, each with an exact posting
  list for a (target tag, source id) pair, so cost ≈ elements × (GIN descent) + matching rows × one heap page. That
  measured 740 buffers for 30 sources and 600 matching rows. The tag predicate is implied by the probe key, so the
  store must not add `tag = $t` (the planner would add a useless `BitmapAnd` with the `(tag, seq)` index, as in Q7).
  An empty source yields an empty target without running step 2.
- **SQLite:** step 1 as today. Step 2 is `tag = ? AND EXISTS (SELECT 1 FROM json_each(flat_ids) WHERE value IN
  (SELECT value FROM json_each(?)))` with the ids bound as one JSON parameter, not spliced into the text. That's a
  scan of the tag, which is fine at device scale.
- **Memory:** `filterMatcher` grows a per-filter `anyOf: ReadonlySet<string>` computed by step 1. The match becomes
  `event.ancestors.some((id) => anyOf.has(id))`. **Per filter, not pooled.**
- **KV:** the same in `queryStream` and in the scope selector. `subscribe` refuses chained filters in v1: live
  semantics need the target set to widen as sources arrive.

### 4.3 Conflict semantics

Let A = `atSequence`. The context holds S_A (sources with seq ≤ A) and T_A (targets with seq ≤ A whose closure meets
ids(S_A)). At append (under the lock) a conflict is raised if either holds:

1. **A new source:** an event matching the source filter with seq > A (today's rule applied to the source filter;
   conservative).
2. **A new target tracing to an old source:** `tag_lineage(tag, flat_ids) @> ANY($probes(S_A)) AND <target payload>
   AND seq > A`, minus the chain's own ids. In memory, `seq > A ∧ ancestors ∩ ids(S_A) ≠ ∅`.

Why this is enough: an ancestor's sequence number is lower than its descendant's (§1.2). The edge cases:

| Case | Outcome |
|---|---|
| A source appended after the snapshot | rule 1 conflicts, even when no target traces to it (a false conflict; rare: a new account for an assignee's auth id). Exactness would need rule 2 over the new sources too, which isn't worth the cost |
| A target tracing to a source appended after the snapshot | that source is new, so rule 1 already fires |
| A target with seq ≤ A tracing to a new source | impossible: the source would have a lower sequence than the target |
| A target tracing to an old source, appended after the snapshot (including an older report synced late) | rule 2 |
| Retractions | filters are monotone (no negation), so a retracted source stays in S. The retraction is another chained target (e.g. `NetworkConclusionRetracted` tracing to S), caught by rule 2, and the fold decides. **No negation inside chains**: `unless` would make S shrink, and that conflict rule is non-monotone |
| The command's own chain appends a source or target | its ids are excluded, as today |
| More sources than the cap at capture | `ChainSourceLimitExceeded` before validation; no conflict check |
| More sources than the cap at append | rule 1 fires first (any new source conflicts) |
| `occurredAt` windows, payload predicates | monotone over immutable rows. Payload revisions applied by the migrator at read time are not seen by SQL, which is a caveat already true of every filter |
| `advisory` (e1) chained filters | left out of both rules |

### 4.4 Bounds

| Decision | Bound | Where RouteLab is | Beyond the bound |
|---|---|---|---|
| Source ids per chained filter | `maxSources`, required, ≤ 1,000 | J1: assignees per commit, ≤ ~100. J2: same. A network's directions (City A 7.7k) are **over** it | fail with `ChainSourceLimitExceeded`; the command pages or scopes its input |
| Chain depth | 1 | J1 needs 1 | not expressible; compose in the fold or wait for the W5 compiler |
| Targets per source | unbounded, as for every filter today | reports: tens per field researcher; pings: up to 10⁵ per account | a chain onto a ping-like tag is a design smell; document it |
| Probes per statement (`@> ANY`) | = sources ≤ 1,000 | ≤ 100 | ~1,000 GIN descents cold ≈ ~1 s on gp3; a cap of 1,000 keeps that bounded |

### 4.5 The four stores

| Store | `captureContext` | `checkConflicts` | `queryStream` | `subscribe` | Scope selectors |
|---|---|---|---|---|---|
| Postgres | two steps | rules 1 and 2 in SQL | yes | refuse (v1) | yes (server) |
| SQLite | two steps | rules 1 and 2 in SQL | yes | refuse (v1) | yes |
| Memory | two steps | rules 1 and 2 by scan | yes | refuse (v1) | n/a |
| KV | n/a (dies today) | n/a | yes | refuse (v1) | yes |

The project rule "a store change goes to all four" applies to `queryStream` and the selectors. `FilterMatch.ts` is
the shared matcher for memory and KV, so most of their work is there.

### 4.6 Replication scopes

- The wire schema becomes recursive (`Schema.suspend`) with depth 1 enforced.
- `deriveSeedKey` and `deriveStreamKey` canonicalise the nested source.
- **Until a peer supports it, a seed with `tracesToAnyOf` is refused, never stripped**: today's schema would drop the
  property and serve every event of the target tag.
- Server-side, the source must be evaluated under the caller's authority. A chain from a source the caller may not
  see is an existence oracle ("which reports trace to accounts with auth id X"). That makes it a W5 dependency.
- The liveness probe counts per seed. A chained seed's count changes when either side changes.

**Defer scopes until W1 phase B or C and W5.**

### 4.7 Migration path and tests

1. Ship the `(tag, ancestor)` index and the SQL compile change first; they are independent and useful alone.
2. Add `tracesToAnyOf` as an optional field. Existing filters, keys and wire values are unchanged. Refuse chained
   seeds at the RPC boundary.
3. Move J1 to it, if a2 hasn't already made that moot.

Tests:

- **Property tests across Postgres, SQLite and memory**: random DAGs, with the same results for the same filters. The
  graph-eventstore test suite already runs memory and SQLite; add Postgres via the dev database.
- **Conflict tests**, one per row of §4.3's table.
- **Cap tests.**
- **A Postgres plan test**: `EXPLAIN` asserts `events_tag_lineage_idx` is used for step 2, so a planner regression
  fails CI rather than production.
- **A type-level test** (`expectTypeOf`) that a non-ancestor source tag doesn't compile.

---

## 5. Verdict

**Don't build chained filters now. Do these five steps instead, in this order:**

1. **(a2 + a3) Fix the trigger in command code.** Resolve assignees to account ids when the input is decoded (or have
   the dashboard send them). Read `ObserverAppVersionReported` with one filter per account. Delete the two login
   reads. Share one precondition between the two thresholds. Hours of work. This removes every 4–42 s read and
   limits the conflicts to the assignees' own reports.

   **Implemented 2026-11-08.** `UserAccountsFromAuthSystemId` (`commands.ts`, beside
   `EventStoreOrgIdFromAuthSystemOrgId`) decodes an auth id to `{ authSystemId, accountIds }` (every
   `UserAccountCreated` with that id, non-empty); the wire stays the auth id, so the GraphQL schema is unchanged. An
   unknown id fails the decode naming it (`BadInputError`); a store failure is a defect. The lookups go through a
   `RequestResolver` (one `authSystemId in …` read per batch, per store), and `CommandBuilder` now decodes command
   inputs with `concurrency: "unbounded"` so sibling fields batch: a dispatch plan resolves all its assignees with one
   read. `AssignScheduledSurvey` and `CommitDispatchPlan` take it for `assigneeAuthSystemId` and drop their
   `UserAccountCreated` queries (a designation on any of the person's accounts counts). The two preconditions are one,
   `AssigneesAppsReadTheirWork`, reading `ObserverAppVersionReported` with one exact `tracesTo` filter per account, and
   only the qualifying work's assignees, only when some work qualifies; both error types stay, through a new
   `alsoRefusesWith` on precondition metadata and `PreconditionViolated.errorTypeName` (graph-eventstore). Tests in
   `dispatch.test.ts` ("assignees resolved at decode").
2. **(b2 + e1) Make the app-version fact advisory.** Add `advisory` (unpinned) filters to the builder, and warn on
   the dashboard from `users_devices` before commit. A day. This removes the false 409s at dispatch time.

   **Implemented 2026-11-08.** A filter carries `advisory?: { reason: string }`
   (`makeLineageEventFilter(reg, tag, { tracesTo, advisory: { reason } })`, `LineageEventFilter.ts`). It is read in
   the snapshot like any filter; `pinnedFilters(context.filters)` drops it from the conflict set, and the
   `checkConflicts` of Postgres, SQLite and memory scan only the pinned filters. A context that read only advisory
   filters skips the check (`Option.none()`); a context with no filters keeps each store's old rule (Postgres and
   SQLite conflict with any later event, memory with none). KV has no contexts (`captureContext` dies), so the field
   is only a read there. The replication wire schema drops the field, which is harmless: it changes no read.
   `AssigneesAppsReadTheirWork` reads the reports advisory (`APP_VERSION_IS_ADVISORY` in `commands.ts`); its
   schedulings and directions stay pinned. The bound: a report landing between snapshot and append isn't seen, so a
   downgrade there lets one assignment through, as a downgrade a second after the commit would. The levels moved to
   `observer-rollout.ts` (`RETURN_DIRECTIONS_PROTOCOL_LEVEL`, `DIRECTIONS_PROTOCOL_LEVEL`), exported as
   `@routelab/commands/observer-rollout` for the dashboard. The dashboard (`components/dispatch/app-level.tsx`) reads
   `users_devices.observer_app_levels` (`listObserverAppLevels`, no new document) and marks an "Old app" with the
   command's levels: in the FR selector (planner, Assign dialog), and beside each researcher in the planner for the
   work the draft gives them. A return direction (towards the route's origin, not a loop: `returnDirection` on the
   scope read) needs level 2, every onboard or frequency survey level 3; the dashboard can't see
   `ENFORCE_OBSERVER_MIN_VERSION`, so the level-3 mark is a warning either way. Tests: `advisoryReadContract.ts`
   (memory, SQLite, Postgres) and `dispatch.test.ts` ("app version reports are advisory").
3. **(e2) Dedupe and memoize context streams in `CommandBuilder`.** A day. This removes `CommitDispatchPlan`'s
   duplicated reads and J3's per-direction re-runs (§2.5), the next timeout candidate.

   **Implemented 2026-11-08.** `readContext` (`graph-eventstore/src/ContextReads.ts`), called by `CommandBuilder`
   in place of `store.captureContext`; no store changed. Equality: `contextReadKey`, a canonical string of the tag,
   the JSON Logic predicate (a JSON round trip, then sorted object keys; array order kept, so `and` operands in
   another order are a second read, never a wrong one), the `tracesTo` ids sorted and deduplicated (every store
   flattens them to one conjunction, so the grouping tag doesn't count) and the `occurredAt` ends as epoch
   milliseconds. `advisory` is left out: equal filters are captured once, under the first declaring key, and the
   captured filter is a pinned one when any declarer pins it, so `checkConflicts` loses no term. Memo: each distinct
   stream is `Effect.cached` over a collect, wrapped back as `Stream.unwrap`; nothing runs until a consumer does
   (44dac5e23 holds), concurrent consumers share the run, and every later consumer replays the rows (the snapshot's
   `<= atSequence` makes that what a re-run returns). Bound: 100k rows per context (`CONTEXT_MEMO_ROW_BUDGET`,
   ~200–400 MB at 2–4 KB a decoded node), shared by its reads; `CommitDispatchPlan`'s whole-tag folds are ~15–30k
   in production. A read that would pass it gives its rows back, logs a warning naming its tag, and streams on
   every run as before. Measured on the memory store (`dispatch.test.ts`, "context reads of a large plan": routes
   documented both ways, onboard and frequency schedulings in turn, inline and draft assignments, three existing
   schedulings assigned):

   | Plan | Filters captured | Stream runs (queries) | Whole-tag runs |
   |---|---|---|---|
   | 10 directions | 149 → 59 | 336 → 59 | 248 → 11 |
   | 40 directions | 469 → 179 | 1,324 → 179 | 996 → 11 |

   The direction folds (`resolveDirection`, `endedIn(…, "route", "all")`) re-ran per direction because each call
   consumed the stream anew; the memo collapses them, and the 11 whole-tag reads no longer grow with the plan. What
   still grows is each direction's own ending acts (four scoped filters per direction), step 5's to scope. Tests:
   `ContextReads.test.ts` (graph-eventstore: key, dedupe, memo, budget, the conflict case, the builder).
4. **(c) The `(tag, ancestor)` GIN index**, with all Postgres lineage SQL compiled to it. First a rehearsal on a
   production copy: size, CONCURRENTLY build time, and plans for the busiest projector reads. Then drop the old
   lineage index. One to two days plus the rehearsal. It makes every scoped filter exact, and it is the prerequisite
   for any chaining later.

   **Implemented 2026-11-08** (the code; production is the owner's, below).

   - **The index.** `GraphEventStoreClientPostgres.ts`, built at init beside the other indexes (outside the hashed
     DDL, `CONCURRENTLY` on a table with rows, catalog-checked, not fatal):

     ```sql
     CREATE INDEX CONCURRENTLY IF NOT EXISTS events_tag_lineage_idx ON events
       USING GIN ((jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)) jsonb_path_ops) WITH (fastupdate = off);
     ```

     **No wrapper function.** `jsonb_set` is `IMMUTABLE` (checked in `pg_proc`; `jsonb_build_object` is `STABLE`),
     so `jsonb_set('{}', ARRAY[tag], flat_ids)` is the same `{ "<tag>": flat_ids }` key and indexable as is. With a
     `tag_lineage()` function every lineage read would fail with "function does not exist" on a database where the
     DDL hadn't run yet (production's Lambdas run no DDL); with a builtin, new code on an old database is only
     slower. The expression lives in one place (`TAG_LINEAGE`), and the planner matches it in every query (verified:
     `Index Cond: (jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids, true) @> …)`).
   - **The SQL.** `tagLineageCondition(sql, tag, ids)` is `jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @>
     '{"<tag>": [ids]}'::jsonb`, the probe built in TypeScript and bound as one parameter. The single-filter builder
     uses it (every `captureContext` stream and every `checkConflicts` term). `queryStream` and `queryCount` (the
     projectors' reads, `fetchByFilter` for replication seeds, the `InMemoryProjector`) use it per tag, OR-ed:
     `tag IN (…) AND (probe(t1) OR probe(t2) …)` returns the same rows as `tag IN (…) AND flat_ids @> $pooled`. The
     pooling of the TODO is kept, because SQLite and memory pool too. An empty `tracesTo` keeps the plain tag
     predicate. `subscribe` reads by tag and sequence and matches in JS (no lineage SQL). The legacy import tool's
     map-match backfill (`map-match-backfill/source.ts`, two correlated probes) is spelled the same way.
   - **`tag = …` stays beside the probe.** It is implied, but the store's statements are prepared and Postgres
     switches to a generic plan after five runs when it looks no worse. `EXPLAIN (GENERIC_PLAN)` of the probe
     without the tag: `BitmapAnd(events_tag_lineage_idx, events_sequence_number_idx)`. The default 0.5 %
     selectivity of a `sequence_number` range parameter makes the planner scan the whole sequence index (10,800
     buffers on the synthetic table, 112–123 ms). With the tag, the generic plan is `BitmapAnd(events_tag_sequence_idx,
     events_tag_lineage_idx)`, which is bounded by the tag, as today's generic plan is. The price in a custom plan is
     the planner sometimes intersecting with `idx_tag` (Q7 of §A): 7 to 21 more buffers below.
   - **The old index goes.** No query in the store, the projections, gql-api or the tools reads `flat_ids @>`
     without a tag any more: every filter has exactly one tag, `subscribe` has no lineage SQL, and the only raw SQL
     outside the store is the legacy tool's, now on the probe. (`infra/repairs/2026-10-06-fractional-occurred-at`
     uses `flat_ids ? id`, which no `jsonb_path_ops` index ever served, and it has run.) So once
     `events_tag_lineage_idx` is valid, init drops `events_lineage_pathops_idx` and the hashed DDL's
     `idx_lineage`, concurrently, as the path-ops index once replaced `idx_lineage`. The drops wait for a valid new
     index, so an interrupted build never leaves lineage reads with no index. Keeping both costs appends about 40 %
     more lineage-index work (below) for no read.
   - **Tests.** `PostgresGraphEventStore.test.ts`, "lineage index (tag, ancestor)": a fresh store ends with a valid
     index (its definition checked) and no `flat_ids` index; existing `idx_lineage` and path-ops indexes are dropped
     on the next init; `EXPLAIN (FORMAT JSON)` of the store's own condition (with its `tag =` and sequence bound) over
     5,000 rows of the tag names `<table>_tag_lineage_idx` (with `enable_seqscan = off`, in a rolled-back
     transaction). graph-eventstore 487 passed and 45 skipped (as before: three tests replaced three); commands 332
     passed.
   - **Dev.** The store builds the index wherever an owner migrates: `node apps/projectors-drain/dist/main.js
     backfill --migrate-events` (after `pnpm dev:build`), or any `live: true` owner service. Until then dev's lineage
     reads use the tag index and filter, which is correct and fast enough at 6 k events.

   **Measured** on the local dev Postgres (PG 18.6, `work_mem` 4 MB, `maintenance_work_mem` 64 MB), in a scratch
   database (`lineage_scratch`, dropped afterwards), with §A's method and a heavier shape. The table has the
   production columns and indexes (`events_pkey`, `idx_tag`, `(tag, sequence_number)`, `(sequence_number)`, GIN
   `flat_ids jsonb_path_ops`), 56-character ids, rows in random order, then clustered by sequence (the production heap
   order), 4.17 M rows, 1.57 GB heap:

   - 1,000 `UserAccountCreated`; 30,000 logins (20 k on device, 10 k unknown), each tracing to its account;
   - 3.3 M `UserLocationCaptured` tracing to a login and its account: 3,000 per account, plus **one heavy field
     researcher with 300 k more** (account A7: 303,752 descendants);
   - 5,000 `ObserverAppVersionReported` in the last 10 % of the sequence;
   - 4,000 routes and 8,000 directions over 3 networks;
   - 20,000 `OnboardSurveyScheduledForDirection` tracing to a direction, its route, network and project, and an
     account;
   - 500,000 survey events (`VehicleDeparted` etc.) tracing to a project, network, direction, route, login and
     account (8 ancestors), and 150,000 project designations;
   - so project P1 has 222,796 descendants, 6,681 of them schedulings.

   Plans from `EXPLAIN (ANALYZE, BUFFERS)`, the second of two runs (warm), on the same rows before and after. The SQL
   is the store's: `tag = $t AND TRUE AND sequence_number >= 0 AND sequence_number <= $head AND <lineage> ORDER BY
   sequence_number`, with `<lineage>` `flat_ids @> '[…]'` before and the probe after.

   | Read | Before: plan | Buffers, time | After: plan | Buffers, time |
   |---|---|---|---|---|
   | R1 the protocol check's per-account reports (step 1's filter), heavy account (3 rows) | BitmapAnd((tag, seq) 5,000 TIDs, path-ops **304,052 TIDs**) | 115, 34.9 ms | BitmapAnd(`tag_lineage` **3 TIDs**, `idx_tag`) | 17, 0.59 ms |
   | R2 the same, typical account (7 rows) | BitmapAnd(path-ops 3,772, `idx_tag`) | 21, 0.94 ms | BitmapAnd(`tag_lineage`, `idx_tag`) | 18, 0.54 ms |
   | R3 a project's schedulings, `tracesTo: { project }` (6,681 rows) | BitmapAnd((tag, seq), path-ops 222,796 TIDs); **lossy**: 13,080 heap pages, 7,138 rows removed by recheck | 13,323, 52.4 ms | `tag_lineage` 6,681 exact TIDs (+ `idx_tag`) | 6,594, 15.2 ms |
   | R4 one direction's schedulings in a project (4 rows) | BitmapAnd(path-ops, `idx_tag`) | 148, 2.6 ms | BitmapAnd(`tag_lineage`, `idx_tag`) | 38, 1.1 ms |
   | R5 conflict check: 30 accounts' reports + project schedulings + whole-tag directions, fresh snapshot (few rows above A) | Index Scan `sequence_number` | 13, 0.09 ms | the same | 13, 0.09 ms |
   | R5' the same with ~450 k rows above A (a heavy-ingest window) | BitmapOr of BitmapAnds (path-ops) | 440, 46.6 ms | BitmapOr of exact probes | 266, 0.96 ms |
   | R6 the same with A = 2,000,000 (an old snapshot) | BitmapOr of 32 arms, BitmapAnds with path-ops; the heavy account's arm reads 304 k TIDs | 8,590, 111 ms | BitmapOr of exact probes | 7,067, 83 ms |

   - **R3 shows the risk §3c predicted.** At 4 MB `work_mem` the path-ops bitmap of the project's 222 k events went
     lossy: every scheduling on a page holding any of the project's events was fetched and rechecked, which doubled
     the heap pages. The probe is exact, so its cost is the matching rows' pages. Most of what is left is heap, one
     page per row, as §2.2 says.
   - **R1 is the shape that grows.** Today's cost tracks the account's pings (a 304 k-TID bitmap built and
     intersected for 3 rows); the probe's tracks the reports.
   - **The conflict check is unchanged when it should be** (R5: the sequence index, as few rows sit above A). It gets
     cheaper when many do.
   - **Generic plans.** As above, the tag keeps them bounded: `BitmapAnd(events_tag_sequence_idx,
     events_tag_lineage_idx)`. That is the shape of today's generic plan, with an exact lineage side.

   **Size, build time and appends** (same table):

   | | `events_lineage_pathops_idx` (old) | `events_tag_lineage_idx` (new) |
   |---|---|---|
   | Size at 4.17 M rows | 63 MB | 85 MB (×1.35; §A's shape gave ×1.07) |
   | Build | 2.3 s (plain) | 5.5 s plain; **7.1 s `CONCURRENTLY` while another session appended 148 k rows in 8 s** (appends never waited) |
   | 100 k appends (half pings, half 8-ancestor survey events) | 3.9 s with this GIN only | 3.7 s with this GIN only; 5.3 s with both |

   **Extrapolation to production (18.09 M events).** Both GIN indexes hold one posting entry per (row, ancestor), so
   size scales with the sum of closure lengths, not the row count. The synthetic table has ~11.5 M entries, about
   7.4 bytes each. Production is about 15 M pings × 2 plus ~3 M other events × ~10 ≈ 60 M entries, so **~0.45 GB
   (0.3–0.6 GB)**. The direct way: **1.1–1.4 × the size of production's current `events_lineage_pathops_idx`**
   (the rehearsal reads it). Build time: locally it is CPU-bound, ~7 s per 11.5 M entries, so ~40 s for 60 M. A
   `CONCURRENTLY` build also scans the heap twice. On the db.m7g.large (2 vCPU, gp3 at 125 MB/s baseline), with
   production's heap of several GB, expect **3–10 minutes** of build, plus the waits for transactions older than
   the build (a long projector backfill or tile build delays it). The rehearsal's number replaces this estimate.
   Appends meanwhile take the same per-row lineage work as today with one GIN, and ~40 % more while both exist.

   **As run on production, 2026-11-08.** The backfill task cannot migrate the events table: its login
   (`EVENTSTORE_*`) is not `routelab_events`, the table's owner, and `--migrate-events` fails on
   `permission denied for table events_schema_meta`. The index was built instead through the stack's
   PostgresRunner Lambda (`sls-sql.mjs`, as `routelab_admin`, a member of `routelab_events`, 15 min limit),
   one statement per call: `CREATE INDEX CONCURRENTLY IF NOT EXISTS events_tag_lineage_idx …` (the DDL below),
   then `ANALYZE events`, a validity check on `pg_index`, the deploy, and `DROP INDEX CONCURRENTLY
   events_lineage_pathops_idx` once the new code served (production never had `idx_lineage`). Since the
   backfill never migrates, init's automatic drop of the old index does not run there.

   **Production rollout: the owner runs these.** Order matters. The index must exist **before** the code ships: new
   code without it reads each tag and filters, which is correct but slow. The old index goes **after** the code
   ships: old code has no other index. On production only the backfill task migrates the store (`--migrate-events`,
   with the events table's owner), so the index is built by hand, watched, off-peak. The next `--migrate-events`
   then finds it valid and drops the old indexes; you can also drop them yourself (step 5). Commands for fish;
   `<…>` are placeholders.

   *1. Rehearse on a copy.* Restore the latest restorable time to a new instance in the same subnets and security
   group, then connect the way you reach production (same tunnel or bastion):

   ```fish
   set -x AWS_REGION <region>
   set src routelab-database-prod-4kcby24htjmuwg7q
   set copy routelab-lineage-rehearsal
   aws rds describe-db-instances --db-instance-identifier $src \
     --query 'DBInstances[0].[DBInstanceClass,EngineVersion,DBSubnetGroup.DBSubnetGroupName,join(`,`,VpcSecurityGroups[].VpcSecurityGroupId),DBParameterGroups[0].DBParameterGroupName]' \
     --output text
   # → <class> <version> <subnet group> <security group ids> <parameter group>
   aws rds restore-db-instance-to-point-in-time \
     --source-db-instance-identifier $src --target-db-instance-identifier $copy \
     --use-latest-restorable-time --db-instance-class db.m7g.large \
     --db-subnet-group-name <subnet group> --vpc-security-group-ids <security group ids> \
     --db-parameter-group-name <parameter group> \
     --no-multi-az --no-publicly-accessible --no-deletion-protection \
     --tags Key=purpose,Value=lineage-index-rehearsal
   aws rds wait db-instance-available --db-instance-identifier $copy
   set host (aws rds describe-db-instances --db-instance-identifier $copy --query 'DBInstances[0].Endpoint.Address' --output text)
   psql "host=$host port=5432 dbname=<database> user=<events table owner> password=<password> sslmode=require"
   ```

   A restored volume loads its blocks from S3 on first touch, so warm the heap once before timing anything.
   Then take the facts and the "before" plans:

   ```sql
   \timing on
   SHOW server_version; SHOW work_mem; SHOW maintenance_work_mem; SHOW max_parallel_maintenance_workers;
   SELECT tableowner FROM pg_tables WHERE tablename = 'events';            -- log in as this role
   SELECT count(*) FROM events;                                           -- warms the heap (and §2.6's count)
   SELECT tag, count(*) FROM events GROUP BY tag ORDER BY 2 DESC LIMIT 40; -- §2.6's per-tag counts
   SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) FROM pg_class c
   WHERE c.relname IN ('events', 'events_lineage_pathops_idx', 'idx_lineage', 'events_tag_lineage_idx');

   -- The heaviest account (a ping's flat_ids is [login, account]), a recent project, the head:
   SELECT flat_ids->>1 AS acct FROM events TABLESAMPLE SYSTEM (1)
   WHERE tag = 'UserLocationCaptured' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1 \gset
   SELECT id AS project FROM events WHERE tag = 'NetworkSurveyProjectCreated'
   ORDER BY sequence_number DESC LIMIT 1 \gset
   SELECT max(sequence_number) AS head FROM events \gset
   SELECT format('["%s"]', :'acct') AS acct_ids,
          format('{"ObserverAppVersionReported": ["%s"]}', :'acct') AS reports_probe,
          format('["%s"]', :'project') AS project_ids,
          format('{"OnboardSurveyScheduledForDirection": ["%s"]}', :'project') AS schedulings_probe \gset

   -- Before (today's SQL):
   EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM events
   WHERE tag = 'ObserverAppVersionReported' AND sequence_number >= 0 AND sequence_number <= :head
     AND flat_ids @> :'acct_ids'::jsonb ORDER BY sequence_number;
   EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM events
   WHERE tag = 'OnboardSurveyScheduledForDirection' AND sequence_number >= 0 AND sequence_number <= :head
     AND flat_ids @> :'project_ids'::jsonb ORDER BY sequence_number;
   ```

   Build it, as production will. Use a session that survives (tmux or screen on the bastion): a dropped
   connection leaves an `INVALID` index.

   ```sql
   SET maintenance_work_mem = '1GB';   -- this session only
   CREATE INDEX CONCURRENTLY IF NOT EXISTS events_tag_lineage_idx ON events
     USING GIN ((jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids)) jsonb_path_ops) WITH (fastupdate = off);
   ANALYZE events;                     -- statistics on the index expression, for the planner
   ```

   *Watch the build* from a second session:

   ```sql
   SELECT p.pid, p.phase, p.blocks_done, p.blocks_total,
          round(100.0 * p.blocks_done / nullif(p.blocks_total, 0), 1) AS pct_blocks,
          p.tuples_done, p.tuples_total, p.lockers_done, p.lockers_total,
          now() - a.query_start AS elapsed
   FROM pg_stat_progress_create_index p JOIN pg_stat_activity a USING (pid) \watch 10
   -- "waiting for old snapshots" / "waiting for writers": these show what it waits on
   SELECT pid, usename, application_name, state, now() - xact_start AS xact_age, left(query, 80)
   FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start LIMIT 10;
   ```

   *Verify the planner uses it* with the same ids. Expect `Bitmap Index Scan on events_tag_lineage_idx` whose rows
   equal the result's (exact). It may be AND-ed with `idx_tag` or `events_tag_sequence_idx`. It must not be AND-ed
   with `events_sequence_number_idx` over the whole range:

   ```sql
   SELECT pg_size_pretty(pg_relation_size('events_tag_lineage_idx')), indisvalid
   FROM pg_index WHERE indexrelid = 'events_tag_lineage_idx'::regclass;
   EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM events
   WHERE tag = 'ObserverAppVersionReported'
     AND jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> :'reports_probe'::jsonb
     AND sequence_number >= 0 AND sequence_number <= :head ORDER BY sequence_number;
   EXPLAIN (ANALYZE, BUFFERS) SELECT id FROM events
   WHERE tag = 'OnboardSurveyScheduledForDirection'
     AND jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> :'schedulings_probe'::jsonb
     AND sequence_number >= 0 AND sequence_number <= :head ORDER BY sequence_number;
   -- A conflict check over the last 1,000 events:
   EXPLAIN (ANALYZE, BUFFERS) SELECT COUNT(*), MAX(sequence_number) FROM events
   WHERE (false
     OR (tag = 'ObserverAppVersionReported' AND jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> :'reports_probe'::jsonb AND sequence_number >= :head - 999)
     OR (tag = 'OnboardSurveyScheduledForDirection' AND jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> :'schedulings_probe'::jsonb AND sequence_number >= :head - 999))
     AND sequence_number > :head - 1000;
   -- The plan a prepared statement settles on:
   EXPLAIN (GENERIC_PLAN) SELECT id FROM events
   WHERE tag = $1 AND jsonb_set('{}'::jsonb, ARRAY[tag], flat_ids) @> $2::jsonb
     AND sequence_number >= $3 AND sequence_number <= $4 ORDER BY sequence_number;
   ```

   Record the build time, the size and the plans here, and compare with the estimates. Then rehearse the drop
   (`DROP INDEX CONCURRENTLY IF EXISTS events_lineage_pathops_idx;`) and delete the copy:

   ```fish
   aws rds delete-db-instance --db-instance-identifier $copy --skip-final-snapshot --delete-automated-backups
   ```

   *2. Production, off-peak* (not while field researchers sync, and not during a backfill or tile build, whose
   long transactions the build waits out). As the events table's owner, run the same `SET maintenance_work_mem`,
   `CREATE INDEX CONCURRENTLY … events_tag_lineage_idx …` and `ANALYZE events`, watched as above. If it fails or the
   session drops: `DROP INDEX CONCURRENTLY IF EXISTS events_tag_lineage_idx;` and start again.

   *3. Verify on production* with the "verify" queries above. The index must be `indisvalid`.

   *4. Ship the release* with this code. From then on, lineage reads go to the new index. Check that over the
   following hours the new index's scan count grows and the old one's stops:

   ```sql
   SELECT indexrelname, idx_scan, last_idx_scan FROM pg_stat_user_indexes
   WHERE relname = 'events' AND indexrelname IN ('events_tag_lineage_idx', 'events_lineage_pathops_idx', 'idx_lineage');
   ```

   *5. Drop the old index* once every service runs the release and `events_lineage_pathops_idx`'s `idx_scan`
   has stopped moving. Either run the release's backfill with `--migrate-events` (store init drops it because the
   new index is valid), or by hand:

   ```sql
   DROP INDEX CONCURRENTLY IF EXISTS events_lineage_pathops_idx;
   DROP INDEX CONCURRENTLY IF EXISTS idx_lineage;   -- if an old database still has it
   ```

   *Roll back.*

   - **Before step 5:** redeploy the previous release. The path-ops index is still there. Drop the new index only
     after the old code is back everywhere: `DROP INDEX CONCURRENTLY IF EXISTS events_tag_lineage_idx;`. A later
     `--migrate-events` of this code would build it again.
   - **After step 5:** first rebuild the old index, then redeploy the previous release. Its own `--migrate-events`
     would also rebuild it, but only when that runs:

     ```sql
     CREATE INDEX CONCURRENTLY IF NOT EXISTS events_lineage_pathops_idx ON events
       USING GIN (flat_ids jsonb_path_ops) WITH (fastupdate = off);
     ```

     Until it is valid, old code's lineage reads use the tag index and filter, which is correct but slow.
5. **(a5 + e3) Scope the direction folds by network, and add an `ids` filter option.** A day or two. That turns J3's
   store-wide reads into lookups by primary key and by network.

   **Implemented 2026-11-08.**

   - **`ids`.** `makeLineageEventFilter(reg, tag, { ids: [...] })` (`LineageEventFilter.ts`, typed
     `EventIdBrand<Tag>`): exactly these events of the tag, AND-ed with the predicate, `tracesTo` and window.
     Absent: any id; empty: no event. Postgres: `AND id IN (…)` on the single-filter builder (contexts and
     `checkConflicts`), and in `queryStream`/`queryCount` one `(tag = t [AND id IN (…)])` term per filter, OR-ed,
     as the windows are, so one filter's ids never restrict another's tag (the plan is
     `BitmapAnd(idx_tag, events_pkey)`). SQLite: the same, ids inlined and quoted like the lineage ids. Memory and
     KV: `filterMatcher` keeps ids per filter (`MatchableEvent` gained `id`), and memory's conflict scan checks
     them. `contextReadKey` adds the ids, sorted and deduplicated (`null` when absent, so `[]` is its own read).
   - **Conflicts.** An `ids` filter conflicts only when one of its ids is appended after the snapshot, i.e. an
     id the read found absent. An id the snapshot held never conflicts: the event is immutable and stored once.
     No special case: the conflict term is the ordinary one with `id IN (…)`, which costs a primary-key probe.
   - **Replication.** `seedOf` refuses a filter with ids (a defect) instead of letting the wire drop them: the
     wire schema has no field, and a stripped seed would serve every event of the tag under its lineage. A
     scope names what it follows by lineage; known events are `FetchEvent`s.
   - **Where a direction is.** No command among the 21 carries a network. Twelve carry a project, whose network
     is one more read, and nine carry none (the direction acts, traces, stopping assertions,
     `ReassignSurveyToDirection`, `SuggestFrequencySessionDirection`). So the network comes from the directions, the same way for all 21: a
     precondition builder step, `.resolvedFilters(resolve, filters)` (`DomainPrecondition.ts`), reads facts
     before the context and scopes the filters by them. Precondition definitions now return an `Effect` needing
     `EventStoreReader`; `CommandBuilder` resolves the preconditions concurrently. `directionPlaces`
     (`lineage.ts`) places each direction through a batched `RequestResolver`: one `ids` read of the directions,
     one of their routes, the network from the route's `networkModelCreation` (read-time migrated for the
     routes stored before it). Not pinned, and safe for the reason step 1's accounts are: a direction's route
     and a route's network are backlinks of immutable events. A `CommitDispatchPlan` places all its
     directions with two reads shared by its three direction preconditions.
   - **The folds.** `directionInNetworkFilters(ids, places)`: the directions and their routes by `ids`; per
     network, the route endings, the direction endings, their retractions (one read) and the three legacy
     return-direction tags, `tracesTo: { NetworkModelCreated: [network] }`. Every one of them traces to the
     network (checked in `events.ts`: an act → its direction or route → the route's terminals and, since
     2026-10-15, `networkModelCreation` → the network; a retraction → the act it names). The direction endings
     moved from per direction to per network, which is what stopped the growth step 3 left. `resolveDirection`,
     `directionInNetwork` and `liveLegacyReturn` find the network from the route they read.
   - **The commands** (all through the four preconditions; none changed its input):
     `DirectionsAreInNetwork` in `ReassignSurveyToDirection`, `Assert`/`Refine`/`Override` ×
     `Onboard`/`FrequencyCoverage` (6), `AssertCoverageForDirections`, `DescopeDirections`,
     `ScheduleOnboardSurvey`, `ScheduleFrequencySurvey`, `SuggestFrequencySessionDirection`,
     `CommitDispatchPlan`, `DiscontinueDirection`, `RetractDirection`, `AbsorbDirection`,
     `SetDirectionTraceFromSurvey`, `SetDirectionTraceManually`, `AssertDirectionServesStopArea`,
     `AssertDirectionStoppingLocation`; `DirectionsReachTheObserver` in the two schedules and the dispatch;
     `AssigneesAppsReadTheirWork` in `AssignScheduledSurvey` (no new directions: two empty `ids` reads, no
     network read) and the dispatch; `AbsorbedDirectionSharesEnds` in `AbsorbDirection`. No store-wide read is
     left in these folds: a direction that isn't in the store has no place, and its fold finds nothing, as before.

   Measured with step 3's test (`dispatch.test.ts`, "context reads of a large plan", memory store):

   | Plan | Filters captured | Stream runs (queries) | Whole-tag runs | `queryStream` outside the context |
   |---|---|---|---|---|
   | 10 directions | 149 → 59 → **23** | 336 → 59 → **23** | 248 → 11 → **0** | 1 → **3** |
   | 40 directions | 469 → 179 → **24** | 1,324 → 179 → **24** | 996 → 11 → **0** | 1 → **3** |

   (Before step 3 → after step 3 → now.) The two new outside reads are the places (directions, then routes,
   by id). Nothing grows with the plan any more; 40 directions read one more than 10 only because the app check
   reads its assigned subset of directions and routes by id on its own (a different `ids` set, so a different
   read). Conflict tests (`lineage.test.ts`, "reads by network"): a direction and a route ending in another
   network after the snapshot don't conflict; a route ending in the direction's network does, whether another
   route's or its own. The bound: any ending act in the network conflicts, not only the named directions'
   (City A: hundreds of endings in total, appended rarely, never in bulk during a dispatch). `ids` contract
   tests (`idsReadContract.ts`) run on memory, SQLite, Postgres and KV (reads only: KV has no contexts).
   graph-eventstore 497 passed, 45 skipped; commands 333 passed.

   **Plans** on the local dev Postgres, in a scratch database (`lineage_scratch_step5`, dropped afterwards): a
   copy of dev's events (6,069 rows) plus 300,000 synthetic events under the busiest network and 2,000 route
   endings in another network, with the store's indexes after step 4 (`events_tag_lineage_idx`,
   `events_tag_sequence_idx`, no path-ops index), then 300 endings in the busy network. The store's SQL, warm:

   | Read | Plan | Rows | Buffers |
   |---|---|---|---|
   | Route endings in the network (scoped) | `BitmapAnd(events_tag_lineage_idx, idx_tag)` | 300 | 16 |
   | The same, store-wide (before) | Index Scan `idx_tag` | 2,300 | 57 |
   | Directions by `ids` (10) | `BitmapAnd(idx_tag, events_pkey)` | 10 | 34 |
   | Conflict check over the last 1,000 events | `BitmapOr` of `BitmapAnd(events_tag_sequence_idx, events_tag_lineage_idx)` and `(tag, seq)` arms | 0 | 31 |
   | Generic plan of the scoped read | `BitmapAnd(events_tag_sequence_idx, events_tag_lineage_idx)` | | |

Why not chaining:

- **How often it's needed:** of the three joins in the code, one matches the proposed shape, and that one has a
  simpler fix.
- **Complexity:** new conflict rules, a cap failure mode, a recursive wire schema with an authorization hazard, and
  `subscribe` semantics that would have to widen live. It touches three stores for contexts and four for reads.
- **Consistency risk:** small if built as in §4.3, but non-zero. Its benefit over a2 is exactly one thing: pinning
  growth of the source, which no current use needs.
- **Performance:** it depends on the same index as step 4. Without it, the proposed SQL is worse than today in the
  planner's hands (Q4).

What would change the verdict:

- **W5 lands its policy compiler.** Path queries compile to "hop, then probe" with materialised prefixes. That
  compiler is the right author of chained filters, and §4 is its target (with e4 for labelled hops).
- **Three or more commands need a source set that is data-dependent and whose concurrent growth must invalidate the
  command.** An example: "no two open sessions for any of the FRs designated on this project since T". Decode-time
  resolution can't pin that set.
- **Server-side replication scopes need "events of things tracing to X's designations"** (the SyncGate's down-set).
  Then the chain is a scope feature and comes with W1 and W5 anyway.
- **Production measurement shows a2's per-account probes can't stay under ~100 ms even with the new index.** That is
  unlikely; it would mean very large result sets, where `latest` per source would earn its place.

---

## Appendix A: What I ran

All read-only on production. Nothing was committed, and the git index was not touched.

- **RDS logs:** `aws rds download-db-log-file-portion` for `error/postgresql.log.2026-11-07-{10,11}` and
  `2026-11-08-{02..09}` on `routelab-database-prod-4kcby24htjmuwg7q`, parsed for `duration:` entries with their
  parameters.
- **Performance Insights:** `aws pi describe-dimension-keys`, grouped by `db.sql_tokenized` and filtered to
  `db.user.name = gql_events`, with the `calls_per_sec`, `rows_per_call`, `avg_latency_per_call` and
  `shared_blks_read_per_call` metrics.
- **Synthetic experiment** on the local dev Postgres (PG 18, the `routelab-monorepo-db-primary-1` container), in a
  separate database `lineage_scratch`, dropped afterwards. The dev events table itself is too small (6 k events) to
  say anything.
  - The table has the production column shape and indexes: `(tag, sequence_number)`, `(sequence_number)`, and GIN
    `(flat_ids jsonb_path_ops)`.
  - Contents: 3.04 M rows (646 MB heap, 42 MB lineage GIN):
    - 1,000 `UserAccountCreated`;
    - 20,000 `UserLoggedInOnDevice` and 10,000 `UserLoggedInOnUnknownDevice`, scattered;
    - 5,000 `ObserverAppVersionReported`, all in the last 10% of the sequence, as in production since 2026-10-12;
    - 3 M `UserLocationCaptured`, each tracing to a login and its account (3,200 per account);
    - 150 k actor events.
  - Insertion order was randomised so that rare tags are scattered through the heap.
  - Buffer counts (`EXPLAIN (ANALYZE, BUFFERS)`) stand in for cold-cache page reads.

| Query | Plan | Buffers | Time (warm) |
|---|---|---|---|
| Q0 whole tag, 5,000 reports (today) | Index Scan `(tag, seq)` | 3,840 | 10 ms |
| Q0b whole tag, 20,000 logins | Index Scan `(tag, seq)` | 17,958 | 64 ms |
| Q1 one account's reports, `tag AND flat_ids @>` | BitmapAnd(GIN, `(tag, seq)`) | 49 | 1 ms |
| Q2 proposal: CTE of 30 accounts + `LATERAL`, plain GIN | **no probes**: whole tag + nested-loop filter | 3,901 | 28 ms |
| Q4 proposal + `ORDER BY … LIMIT 1` (latest), plain GIN | **30 × whole-tag index scans** | **115,135** | 328 ms |
| Q8 `flat_ids @> ANY(30 arrays)`, plain GIN | BitmapAnd(GIN 96,000 TIDs, `(tag, seq)`) | 829 | 19 ms |
| `(tag, ancestor)` index build | `tag_lineage()` wrapper (`jsonb_build_object` directly: "must be marked IMMUTABLE") | 45 MB | 3.0 s |
| Q3 `LATERAL` with `(tag, ancestor)` | 30 exact GIN probes | 305 | <1 ms excl. JIT |
| Q4' latest per account with `(tag, ancestor)` | 30 exact probes + top-1 | 305 | <1 ms excl. JIT |
| Q9 `tag_lineage @> ANY(30)` | one Bitmap Index Scan, 600 exact TIDs | 740 | 33 ms |
| Q5 conflict shape, plain GIN, 3 OR'd accounts, `seq > A` | BitmapAnd(`(tag, seq)`, BitmapOr(GIN…)) | 59 | 1 ms |
| Q10 conflict shape with `(tag, ancestor)` | BitmapOr of exact probes | 72 | 0.2 ms |

The Q3 and Q4' wall times include a ~100 ms one-off cost in the `generate_series` node (JIT); the buffer counts are
what matter. The synthetic table is 6× smaller than production and warmer. On production's cold heap, multiply the
buffer counts (not the times) by the per-page latency of §2.2.

---

## Implemented 2026-11-09

The three remaining items from §5's command-code sweep (audit §2.3, rows 5–10) and the conflict-narrowing gap step
5 left open (§2.5, §4.3's "the bound").

**1. The three remaining `UserAccountCreated` whole-tag lookups by `authSystemId`.** (`AssignScheduledSurvey` and
`CommitDispatchPlan` were already done in commit 12137ea57.) All three now decode through
`UserAccountsFromAuthSystemId`/`UserAccountsFromAuthSystemIds` at the input, exactly as step 1 did, and drop their
`UserAccountCreated` filter:

- `TrafficCountResearcherIsDesignated` (precondition) and `AssignFRToPost` (command, `commands.ts`): the input field
  is `fieldResearcherAuthSystemId: UserAccountsFromAuthSystemId`; the precondition's own input is the already-decoded
  `UserAccounts` (named `fieldResearcher`), so it declares no `UserAccountCreated` filter at all. The handler matches
  designations against the decoded `accountIds` (a `HashSet`), fixing a latent bug in passing: it used to check only
  `users[0]?.id` (the first of a person's accounts), now every account.
- `CountingPlanResearchersDesignated` and `CommitCountingPlan`: `CountingPlanInput`'s `staffings[].fieldResearcherAuthSystemId`
  is now `UserAccountsFromAuthSystemId`; the precondition takes `researchers: S.Array(UserAccounts)` and declares no
  `UserAccountCreated` filter. `designationsByAuthId` (shared by the precondition and the handler) now takes the
  decoded researchers directly instead of reading a `users` stream, and matches by `accountIds`.
- **Wire unchanged.** `fieldResearcherAuthSystemId`/`authSystemId` stay `String!` on the wire (decode-only schema,
  `encode: SchemaGetter.forbidden`). Verified by regenerating the full SDL (`export-schema --full --sdl … --sdl-only`
  against the local dev Postgres) and diffing byte-for-byte against the committed `apps/gql-api/schema.graphql`: no
  difference, for these mutations or anywhere else.
- **Test fallout.** "No account" is now a decode failure (`SchemaError`, gql-api's `BadInputError`), not a
  `PreconditionViolationError` — the same shift commit 12137ea57 made for the two commands it touched.
  `traffic-count-acts.test.ts` gained `expectUnknownAuthId` (asserts the `SchemaError` and its message) alongside the
  existing `expectRefusal`, and its two "no account" tests now use it.

**2. The email lookup (`DesignateFieldResearchersByEmail`): not converted to a decode-time resolver.** The
`authSystemId` pattern is sound because the field is set once at account creation and the map can only grow (a new
account for an existing auth id); reading it outside the fence costs nothing a command cares about (§3a2). Email is
different in a way that matters here, not because of staleness (the stored `UserAccountCreated.payload.email` is a
one-time snapshot already — there is no `EmailChanged` event in the registry, so it can already drift from the
auth system's current email, pinned or not; that risk pre-exists this change either way) but because of **what an
unmatched value means**: an unknown `authSystemId` is a caller contract violation (the UI only ever sends an id from
a picker of known accounts), so `UserAccountsFromAuthSystemId` is right to fail the decode. An unmatched email in
`DesignateFieldResearchersByEmail` is an **expected, handled case** — "no account yet → plan command territory"
(the handler's own comment) — the whole point of the command existing beside `BulkPlanFieldResearchersOnProject`. A
decode-time resolver with `UserAccountsFromAuthSystemId`'s hard-fail contract would turn every plan-worthy email into
a command failure, breaking the feature. A non-failing variant (decoding to `Option<UserAccounts>`) would dodge that,
but buys nothing here: audit row 10 rates this read "low" risk (0.1–0.5 s, 1k–5k rows), the command is capped at 50
emails, and it only runs from the (infrequent) bulk-designate dialog — not a dispatch-path command, so no conflict or
false-409 pressure. **Left as a plain query**; it still benefits from the new index (next item), which is scoped to
the tag, not the lookup style.

**3. A partial index for the two decode-time payload lookups**, and the SQL fix needed for it to be used.

- **The SQL first had to be fixed.** `jsonLogicToPostgresWhere`'s Postgres field access (`pgFieldAccess`,
  `json-logic-effect/src/jsonlogic-to-sql.ts`) bound the JSON key itself as a parameter (`payload->>$1`), by design
  (documented: "every JSON path key … becomes a bound `Stmt.parameter`"). Checked by hand and confirmed with
  `EXPLAIN (GENERIC_PLAN)`: a **generic** plan (what a prepared statement settles into after repeated executions —
  the steady state for a hot command path) never matches a partial expression index against a `Param` node, only a
  custom plan does (by substituting the bound value before planning, for the first five executions) — so the
  lookup would have gotten the index for a few executions and silently lost it once gql-api's connection pool
  settled into generic plans. Fixed for Postgres only: the key is now inlined as literal SQL text (`payload->>'authSystemId'`),
  safe because `pgFieldAccess` is reached only after `requireKnownFieldPath` has checked every segment against
  `SAFE_PATH_SEGMENT` (letters/digits/underscore only) and schema membership — never arbitrary input. SQLite's
  `json_extract` is untouched (nothing there depends on expression-index matching). `sql-conversion.test.ts`'s eight
  Postgres-shape assertions were updated to the new SQL (fewer bound params: only values, no field keys); the
  dedicated Postgres injection round-trip tests (`describe.skipIf(!pgAvailable)`) needed no change and still pass.
  197 tests pass in `packages/json-logic-effect`.
- **The index.** `payloadFieldIndexOf(table, tag, field)` (`GraphEventStoreClientPostgres.ts`, beside
  `tagLineageIndexOf`) names `<table>_<tag>_<field>_idx`. Built at init the same way as the lineage and
  `(tag, sequence_number)` indexes: outside the hashed DDL (not a shape change), `CONCURRENTLY` on a table with
  rows, catalog-checked (skips if already valid), not fatal (a missing or invalid index just falls back to the
  tag scan, logged). Two for now: `(payload->>'authSystemId') WHERE tag = 'UserAccountCreated'` and
  `(payload->>'email') WHERE tag = 'UserAccountCreated'` (`EventStoreOrgIdFromAuthSystemOrgId`'s
  `OrganizationCreated` lookup is audit row 11, "negligible… none" risk — tens of rows — so it gets no index; the
  mechanism is there if that ever changes).
- **Proved with `EXPLAIN` on the dev DB** (`docker compose up -d db-primary`; a scratch database,
  `payload_index_scratch`, dropped after): 1.5 M synthetic rows (1.5 M `UserLocationCaptured` noise, 20,000
  `UserAccountCreated` scattered through them). Before: `tag = 'UserAccountCreated' AND payload->>'authSystemId'
  IN (…)` plans as `Index Scan using idx_tag` with a `Filter`, 19,997 rows removed by the filter, 472 buffers read,
  ~5 ms. After the index (and the literal-key SQL): `Index Scan using events_useraccountcreated_authsystemid_idx`,
  4 buffers, 0.07 ms. The decisive check, run with `PREPARE`/`EXPLAIN (GENERIC_PLAN)`: the **old**, parameterized-key
  shape (`payload->>$1 = $2`) plans as `Index Scan using idx_tag` with `Filter: (payload ->> $1) = $2` even with the
  new index present — confirming the index alone would not have helped without the SQL fix. The **new**, literal-key
  shape (`payload->>'authSystemId' = ANY($1)`) plans as `Index Scan using events_useraccountcreated_authsystemid_idx`
  under `EXPLAIN (GENERIC_PLAN)` too, so it stays fast once gql-api's connections settle into generic plans.
  `PostgresGraphEventStore.test.ts` gained a "payload field index (decode-time lookups)" suite: a fresh store ends
  with both indexes valid and correctly scoped (`pg_get_indexdef`), and a plan test (`EXPLAIN (FORMAT JSON)`,
  `enable_seqscan = off`, rolled back) asserts the authSystemId index name appears. graph-eventstore: 536 passed, 45
  skipped (2 more than before).
- **Production rollout (the owner runs this; not run here — no production queries, no AWS writes).** Same shape and
  caveats as step 4's lineage index: the backfill task's login isn't the events table's owner, so build it by hand,
  off-peak, in a session that survives (tmux/screen), through the stack's `PostgresRunner` Lambda (`sls-sql.mjs`) or
  directly as `routelab_events`:

  ```sql
  SET maintenance_work_mem = '1GB';  -- this session only
  CREATE INDEX CONCURRENTLY IF NOT EXISTS events_useraccountcreated_authsystemid_idx ON events
    ((payload->>'authSystemId')) WHERE tag = 'UserAccountCreated';
  CREATE INDEX CONCURRENTLY IF NOT EXISTS events_useraccountcreated_email_idx ON events
    ((payload->>'email')) WHERE tag = 'UserAccountCreated';
  ANALYZE events;
  ```

  Watch with the same `pg_stat_progress_create_index` query step 4 used. Verify with `EXPLAIN (ANALYZE, BUFFERS)` on
  a known `authSystemId`/email and check `pg_index.indisvalid`. Unlike the lineage index there is no old index to
  drop afterwards — this is new, additive. Order doesn't matter relative to the code deploy (an index that doesn't
  exist yet just means the old, correct, whole-tag-scan behavior, as today), but build it **before** rollout under
  load so the first dispatches after deploy are already fast. Rollback: nothing to undo in code; the index can stay
  (it costs one more GIN-free btree entry per `UserAccountCreated` row, negligible) or be dropped with
  `DROP INDEX CONCURRENTLY IF EXISTS events_useraccountcreated_authsystemid_idx;` (and the email one).

**4. Narrower dispatch conflicts (§2.5, §4.3's accepted "bound").** Since step 5, `directionInNetworkFilters` scoped
every route's and direction's ending acts to the **network** (`networkStandingFilters`, `tracesTo:
{NetworkModelCreated: [networkId]}`), so any ending anywhere in the network conflicted with a dispatch commit, not
only endings of the directions and routes it actually named. Narrowed to exact `tracesTo` per named direction and
route, reusing the helper that already existed for other callers (`allInNetworkFilters`, `inNetworkFilters`):

- `directionInNetworkFilters` now builds `...allInNetworkFilters("direction", directionIds)` and
  `...allInNetworkFilters("route", routeIds)` instead of one network-wide `endingFilters` call. The route-anchored
  legacy-return filters (`RouteReturnDirectionDocumented`/`Discontinued`/`Retracted`) are scoped per named route
  (`legacyReturnFilters(routeId)`, `tracesTo: {RouteDocumented: [routeId]}`) instead of per network, which also drops
  the now-redundant in-memory `routeAddition` equality check in `liveLegacyReturn` (the filter is exact already).
- `resolveDirection`/`directionInNetwork` (`lineage.ts`) read `endedIn(lineage, "direction", directionId)` and
  `endedIn(lineage, "route", routeId)` (the entity's own id as the fold's scope key, matching what
  `allInNetworkFilters` names its keys by) instead of `networkKey(networkId)`. `networkKey` and
  `networkStandingFilters` are gone; nothing else referenced them.
- **Exact conflict semantics kept:** a route's own ending still ends every direction on it (read-time, unchanged —
  `allInNetworkFilters("route", routeIds)` still conflicts on the route's own ending, which is what a dispatch must
  still see), and the named direction's own ending still conflicts. What stops conflicting: another direction of the
  same route, another route, or anything else in the same network that doesn't trace to a named direction or route.
- **Tests** (`lineage.test.ts`, "reads by network"): the existing case was rewritten — a sibling route's ending in
  the same network used to conflict (asserted `true`) and now doesn't (asserted `Result.isSuccess`); its own route's
  ending still conflicts. A new case: another direction of the *same* route (added via `DocumentDirection`, since
  `documentRoute`'s fixture is one-way) doesn't conflict, the named direction's own ending does. `commands.ts`
  (334 tests) and `graph-eventstore` both pass.

**5. Measured** (`dispatch.test.ts`, "context reads of a large plan", memory store, same fixture as step 3/5):

| Plan | Filters/runs, step 3 (dedup+memo) | step 5 (scoped by network) | now (scoped by direction/route, 2026-11-09) |
|---|---|---|---|
| 10 directions | 59 | 23 | **96** |
| 40 directions | 179 | 24 | **352** |

Read count now grows with the plan again — the cost traded for dropping the false conflicts above, and the
tradeoff the design doc flagged as a future possibility (§5 "what would change the verdict": none of the three
triggers listed there actually fired; this is a correctness fix the owner asked for directly). Every one of those
reads is a cheap, exact probe on the `(tag, ancestor)` lineage index (step 4), not a network-wide scan — a single
probe measured a few buffers in §A/step 4's Postgres rehearsal regardless of the network's size, so the growth is
in query *count*, not query *cost*. `wholeTagRuns` stays 0 and `queryStreams` (the two id-keyed reads outside the
context, plus the app-level check's own) stays 3, unchanged from step 5.

**Files changed:** `packages/commands/src/commands.ts` (three lookups converted),
`packages/commands/src/lineage.ts` (`directionInNetworkFilters`, `legacyReturnFilters`, `liveLegacyReturn`,
`resolveDirection`, `directionInNetwork`), `packages/commands/src/test/traffic-count-acts.test.ts`,
`packages/commands/src/test/lineage.test.ts`, `packages/commands/src/test/dispatch.test.ts`,
`packages/json-logic-effect/src/jsonlogic-to-sql.ts`, `packages/json-logic-effect/src/test/sql-conversion.test.ts`,
`packages/graph-eventstore/src/GraphEventStoreClientPostgres.ts` (`payloadFieldIndexOf` + init block),
`packages/graph-eventstore/src/test/PostgresGraphEventStore.test.ts`. `dist/` rebuilt for `json-logic-effect`,
`graph-eventstore` and `commands`. No commit made; the git index was not touched.

### Follow-up: narrower conflicts' round trips, measured and batched (2026-11-09, same day)

The coordinator flagged, before committing: 352 context reads at 40 directions (memory-store filter count, item 4's
table above) means 352 separate Postgres round trips in `captureContext` on production, each a Lambda→RDS trip, plus
the same terms repeated inside `checkConflicts`'s one query. Asked for a wall-time measurement on the dev Postgres,
end to end, OLD (step 5, network-scoped) vs NEW (this session, direction/route-scoped), and to batch at the store
level if materially slower.

**Measured first, before batching.** A manual benchmark (built, run, and deleted — not part of the tree; see
method below) against a Cairo-scale scratch Postgres table (`docker compose up -d db-primary`; a scratch table in
the `routelab` dev database, dropped after): one network, 1,000 routes documented both ways (2,000 directions),
300 ending acts scattered through the last 300 (discontinued/retracted, "hundreds" per the design note's own Cape
Town estimate), plus 2,000,000 synthetic `UserLocationCaptured` rows for production-scale page count. For 10 and 40
directions, built both filter shapes directly from `lineage.ts` (OLD reconstructed from `git show HEAD` — the
version this session's edits are on top of — using the still-current `endingFilters` export; NEW is today's
`directionInNetworkFilters`), called `store.captureContext`, consumed every stream (what a precondition's
`.validate` does), then `store.append`ed one trivial event `validatedAgainst` that context (exercises
`checkConflicts` inside the advisory lock). Wall time, before any batching:

| Directions | OLD filters | OLD capture+consume | OLD append (lock) | NEW filters | NEW capture+consume | NEW append (lock) | NEW/OLD total |
|---|---|---|---|---|---|---|---|
| 10 | 15 | 30.6 ms | 17.8 ms | 132 | 49.7 ms | 10.4 ms | 1.24× |
| 40 | 15 | 22.7 ms | 5.3 ms | 522 | 160.2 ms | 30.3 ms | 6.8× |

NEW's ratio (6.8× at 40 directions) clears the "over 1.3×" bar on its own, and the absolute local gap (162 ms) is a
lower bound: `captureContext` issues one SQL statement per filter key today (§1.4), so NEW's 522 keys mean **522**
round trips against OLD's 15. On the local dev Postgres those round trips cost under a millisecond each (same
machine, no network hop); at production's Lambda→RDS latency (the coordinator's own estimate, 1–3 ms each) the gap
projects to roughly 500 ms–1.5 s for NEW against 15–45 ms for OLD — the real risk the coordinator named, confirmed.
`checkConflicts` itself was never the problem: it already combines every pinned filter into one `OR`-ed query per
append (§1.4 point 4; `append(lock)` above is one round trip regardless of filter count), so only `captureContext`
needed batching.

**Batched** in `GraphEventStoreClientPostgres.ts`'s `captureContext` (Postgres only; SQLite's own `captureContext`
reads the same lazily-re-runnable-stream contract but was not touched — see "left for later" below). Filters that
share a tag, payload predicate, `occurredAt` window and advisory flag — differing only in `tracesTo`/`ids` — are
grouped and read with **one** SQL statement: an `OR` of each member's own `buildSingleFilterCondition` (the exact
single-filter condition `checkConflicts` already uses, called once per member, never pooled — `queryStream`'s
multi-filter form pools ancestors across filters into one `@>` check, a real but pre-existing, unrelated bug left
alone, §1.3), executed once (`Effect.cached`, so the first member stream consumed triggers it and every other
member — and a re-run of the same member — reuses the result), with each returned row re-attributed to every
member filter it actually matches by the same exact `filterMatcher` the memory and KV stores already use for
in-memory matching (one matcher per member, run over the row's `ancestorClosure`, which `LiveEventNode` already
carries). A solo filter (the common case elsewhere in the codebase) takes the exact unchanged path — zero behaviour
change there. This reduces NEW's 522 keys to the number of **distinct tags** among them (12 ending/legacy-return
tags for the direction/route folds) **plus the 2 solo by-id reads**: **14 round trips, flat, regardless of plan
size** — on par with OLD's 15, because OLD's 15 filters are all different tags (nothing to batch) and were already
near the floor.

Re-measured after batching, same scratch table:

| Directions | OLD total | NEW filters | NEW round trips (captureContext) | NEW capture+consume | NEW append (lock) | NEW/OLD total |
|---|---|---|---|---|---|---|
| 10 | 39.8 ms | 132 | 14 | 7.1 ms | 13.4 ms | 0.51× (faster) |
| 40 | 28.3 ms | 522 | **14** (was 522) | 20.7 ms | 30.8 ms | 1.82× |

Verified the round-trip count directly (temporary `console.error` counters during the measurement, removed before
landing): exactly 12 batched queries (one per distinct ending/legacy-return tag) + 2 solo by-id reads = 14, for
both 10 and 40 directions — confirming it no longer grows with the plan. The remaining local gap at 40 directions
(51.5 ms vs 28.3 ms, 23 ms) is no longer round-trip-driven (14 vs 15 round trips, roughly equal): it's decode and
in-memory re-matching cost over more total matched rows across the batched queries, and more `OR` terms for the
planner inside `checkConflicts`'s append (`append (lock)`: 30.8 ms vs 6.1 ms) — bounded, local-CPU costs that don't
scale with Lambda→RDS latency the way round trips do. At 10 directions NEW is faster than OLD outright (the fewer,
batched queries beat OLD's 15 unbatched ones even locally).

**Tests.** `PostgresGraphEventStore.test.ts`'s existing suites (`idsReadContract`, `advisoryReadContract`, the
lineage-index and payload-field-index suites, and every other Postgres contract test, 536 passed/45 skipped) all
pass unchanged — batching is internal to `captureContext` and every filter's own semantics (payload, window, ids,
advisory, lineage) are preserved exactly, so no existing assertion needed to change. `lineage.test.ts`'s "reads by
network" cases (item 3/4 above) continue to pass with batching in place, proving the batched conflict check still
catches the same conflicts the unbatched one did. `commands` (334 passed) and `graph-eventstore` typecheck clean.

**Left for later:** SQLite's `captureContext` still issues one statement per filter (device-scale, not a
production latency concern — no Lambda, no network hop to a separate host); memory and KV already read every
filter against one in-memory graph, so there is nothing to batch there. If a chained-filter future (§4) or W5's
path-query compiler ever needs SQLite batching too, the same grouping key and `filterMatcher`-based re-attribution
apply unchanged.

**Method note (so a reviewer can redo it).** The benchmark lived at
`packages/commands/src/test/zzbench-conflict-scope.test.ts` during this work and was deleted once the numbers
above were recorded — it built its own scratch Postgres table and ran for ~30 s per invocation, not something to
keep in the normal suite. Rebuilding it: seed a network, 1,000 two-way routes and 300 scattered endings via
`DraftEventChain`/`store.append` (bare `"graph-eventstore"`/`"@routelab/events"` imports, from inside
`packages/commands` — a relative import reaching across package `src/` boundaries breaks Effect Schema decode,
because this workspace gives each package its own nested `effect` install and only `packages/commands/vitest.config.ts`'s
`resolve.dedupe: ["effect"]` makes bare, same-package-or-workspace-linked imports consistent; `@effect/sql-pg` is
not a `commands` dependency, so a local, non-tracked copy under `packages/commands/node_modules/@effect/sql-pg`
(copied from `packages/graph-eventstore/node_modules/@effect/sql-pg`'s resolved target, never committed) stood in
for it), then build both filter shapes and time `captureContext` + stream consumption + `append` as described
above.
