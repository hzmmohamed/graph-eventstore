# The shipping company on Cloudflare

The 0.1 example of [`docs/architecture/alchemy-integration.md`](../../docs/architecture/alchemy-integration.md) §3.4,
as far as L13 goes: one Cloudflare Worker serving the model's generated API (HTTP with OpenAPI, RPC and MCP, through
`GraphCloudflare.serve`) over the Postgres store, reached through Hyperdrive and wired by Alchemy. `Graph.gate` and
`Graph.StoreSchema` (L07) join it later.

| File | What |
|---|---|
| `alchemy.run.ts` | The stack: the Worker, with Alchemy's local state |
| `src/Company.ts` | The model and `CompanyApi`, what the Worker exposes (below) |
| `src/Day.ts` | A day at the Cairo East depot: the calls the in-browser demo runs, step by step |
| `src/Story.ts` | The demo's state after each step: the DAG's events, each call's outcome, the queries' answers |
| `src/Requests.ts` | The demo's command card: a call as TypeScript, as the HTTP request and as the MCP tool call |
| `src/Checks.ts` | What `Verify.model` checks the model with, and `OfflineCases`, the model the demo's last step breaks |
| `src/Db.ts` | The Hyperdrive connection; its `dev` origin is `compose.yaml`'s Postgres 16 |
| `src/Api.ts` | The Worker: `GraphCloudflare.postgres` binds the connection; `GraphCloudflare.serve` serves `CompanyApi` on one `fetch`, with the store per request and the courier from a header |
| `test/day.test.ts` | The day on the memory store: one refusal, and the queries the demo shows |
| `test/story.test.ts` | The demo's state per step, as the mockups draw it, and the command card's three tabs |
| `test/verify.test.ts` | `Verify.model`: the model keeps its rules; `OfflineCases` breaks `OneOpenCasePerScan` under merge |
| `test/browser.test.ts` | The day and `Verify.model`, bundled by Vite for the browser, run without Node (what the demo needs) |
| `test/dev.test.ts` | Starts `alchemy dev`; the generated HTTP client and an MCP client run the same commands and query on the Worker |

## The model

A synthetic shipping company, with no aggregates: every fact is an event, and its backlinks are its parents.

| Domain | Event | Backlinks | Command |
|---|---|---|---|
| Org | `DepotOpened` | | `OpenDepot` |
| Org | `CourierOnboarded` | `depot` | `OnboardCourier` |
| Shipping | `PackageRegistered` | | `RegisterPackage` |
| Shipping | `PackageAssigned` | `package`, `courier` | `AssignPackage` (online; requires the package unassigned) |
| Shipping | `ShiftStarted` | `courier` | `StartShift` |
| Shipping | `PackageScanned` | `assignment`, `shift` | `ScanPackage` (the courier from the request) |
| Cases | `CaseOpened` | `about` (a scan) | `OpenCase` (online; requires no open case about the scan) |
| Cases | `CaseResolved` | `case` | `ResolveCase` (requires the case open) |

Queries: `CurrentAssignment`, `Scans` and `PackageTimeline` of a package, `CasesAboutScan`, `CasesByDepot` (the cases
about scans on its couriers' shifts) and `CaseResolution`. Rules: `OneAssignmentPerPackage`, `OneOpenCasePerScan`
(both coordinated: their commands run online) and `AResolvedCaseStaysResolved`. Everything runs in a browser too:
`test/browser.test.ts` bundles the day and `Verify.model` for one and runs them without Node. Two lazy imports of
`node:fs/promises` remain in the bundle, behind options the demo does not use: Verify's rule lock file (`lock:`)
and the domain map's baseline.

No environment variable is written by hand: the Worker reaches Postgres through the Hyperdrive binding Alchemy
declares, and `alchemy dev` emulates it against the `dev` origin.

## Run it

At the repository root, `docker compose up -d`, then here:

```sh
pnpm dev                     # alchemy dev: workerd at http://localhost:1337
GES_ALCHEMY_DEV=1 pnpm test  # the same, driven by the test (it applies the store's schema first)
```

The store in a Worker runs with `live: false` and `migrate: false`: the schema is the deploy step's, so before the
first `pnpm dev` the table must exist (the test applies it; L07's `Graph.StoreSchema` will). What the Worker serves:

| Route | Surface |
|---|---|
| `POST /commands/{name}`, `POST /queries/{name}` | HTTP endpoints, JSON in and out, one per command and query above |
| `GET /openapi.json` | their OpenAPI document |
| `POST /rpc` | the RPC group, for `Api.clientHttp(CompanyApi, { baseUrl })` |
| `POST /mcp` | the MCP tools, for any MCP client (`McpClient.http`) |

The courier who scans comes from the `x-courier` header (the Worker's request context; authentication is 0.2). A
command's response carries its commit token in the `graph-commit-token` header.

```sh
curl -X POST localhost:1337/commands/OpenDepot -d '{"name":"Cairo East","city":"Cairo"}'
#   graph-commit-token: <position>     {"ids":[…],"namedIds":{"depot":"<depot>"},…,"position":"<position>"}
curl -X POST localhost:1337/commands/OnboardCourier -d '{"depot":"<depot>","name":"Ada"}'          # → <courier>
curl -X POST localhost:1337/commands/RegisterPackage -d '{"ref":"PKG-1"}'                            # → <package>
curl -X POST localhost:1337/commands/AssignPackage -d '{"package":"<package>","courier":"<courier>"}' # → <assignment>
curl -X POST localhost:1337/commands/StartShift -d '{"courier":"<courier>","day":"2026-12-12","everySeconds":30}'
curl -X POST localhost:1337/commands/ScanPackage -H 'x-courier: Ada' \
  -d '{"assignment":"<assignment>","shift":"<shift>","at":"Cairo"}'
curl -X POST localhost:1337/queries/Scans -d '{"pkg":"<package>"}'
#   {"value":[{"id":"<scan>","at":"Cairo","by":"Ada"}],"frontier":"<position>"}
```

Alchemy sends usage telemetry unless `DO_NOT_TRACK` is set; the test sets it.

Dependencies: `alchemy`, `@alchemy.run/cloudflare` (which brings `workerd`) and `@effect/platform-node` (the
Alchemy CLI's peer under Node) are dev dependencies here (DR-16); nothing needs `wrangler`.
