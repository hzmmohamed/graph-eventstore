# The shipping company on Cloudflare

The 0.1 example of [`docs/architecture/alchemy-integration.md`](../../docs/architecture/alchemy-integration.md) §3.4,
as far as L13 goes: one Cloudflare Worker serving the model's generated API (HTTP with OpenAPI, RPC and MCP, through
`GraphCloudflare.serve`) over the Postgres store, reached through Hyperdrive and wired by Alchemy. `Graph.gate` and
`Graph.StoreSchema` (L07) join it later.

| File | What |
|---|---|
| `alchemy.run.ts` | The stack: the Worker, with Alchemy's local state |
| `src/Company.ts` | The model (a package is registered, then scanned by a courier) and `CompanyApi`, what the Worker exposes |
| `src/Db.ts` | The Hyperdrive connection; its `dev` origin is `compose.yaml`'s Postgres 16 |
| `src/Api.ts` | The Worker: `GraphCloudflare.postgres` binds the connection; `GraphCloudflare.serve` serves `CompanyApi` on one `fetch`, with the store per request and the courier from a header |
| `test/dev.test.ts` | Starts `alchemy dev`; the generated HTTP client and an MCP client run the same command and query on the Worker |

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
| `POST /commands/{RegisterPackage,ScanPackage}`, `POST /queries/Scans` | HTTP endpoints, JSON in and out |
| `GET /openapi.json` | their OpenAPI document |
| `POST /rpc` | the RPC group, for `Api.clientHttp(CompanyApi, { baseUrl })` |
| `POST /mcp` | the MCP tools, for any MCP client (`McpClient.http`) |

The courier who scans comes from the `x-courier` header (the Worker's request context; authentication is 0.2). A
command's response carries its commit token in the `graph-commit-token` header.

```sh
curl -i -X POST localhost:1337/commands/RegisterPackage -d '{"ref":"PKG-1"}'
#   graph-commit-token: <position>     {"ids":[…],"namedIds":{"pkg":"<package>"},…,"position":"<position>"}
curl -X POST localhost:1337/commands/ScanPackage -H 'x-courier: Ada' -d '{"pkg":"<package>","at":"Cairo"}'
curl -X POST localhost:1337/queries/Scans -d '{"pkg":"<package>"}'
#   {"value":[{"id":"<scan>","at":"Cairo","by":"Ada"}],"frontier":"<position>"}
```

Alchemy sends usage telemetry unless `DO_NOT_TRACK` is set; the test sets it.

Dependencies: `alchemy`, `@alchemy.run/cloudflare` (which brings `workerd`) and `@effect/platform-node` (the
Alchemy CLI's peer under Node) are dev dependencies here (DR-16); nothing needs `wrangler`.
