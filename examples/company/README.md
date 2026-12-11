# The shipping company on Cloudflare

The 0.1 example of [`docs/architecture/alchemy-integration.md`](../../docs/architecture/alchemy-integration.md) §3.4,
as far as L05a goes: one Cloudflare Worker over the Postgres store, reached through Hyperdrive and wired by Alchemy.
`Graph.gate` and `Graph.StoreSchema` (L07) and the generated API (`serve`, L13) join it later.

| File | What |
|---|---|
| `alchemy.run.ts` | The stack: the Worker, with Alchemy's local state |
| `src/Company.ts` | The model: a package is registered, then scanned |
| `src/Db.ts` | The Hyperdrive connection; its `dev` origin is `compose.yaml`'s Postgres 16 |
| `src/Api.ts` | The Worker: `GraphCloudflare.postgres` binds the connection and gives each request the store |
| `test/dev.test.ts` | Starts `alchemy dev` and appends and queries through the Worker |

No environment variable is written by hand: the Worker reaches Postgres through the Hyperdrive binding Alchemy
declares, and `alchemy dev` emulates it against the `dev` origin.

## Run it

At the repository root, `docker compose up -d`, then here:

```sh
pnpm dev                     # alchemy dev: workerd at http://localhost:1337
GES_ALCHEMY_DEV=1 pnpm test  # the same, driven by the test (it applies the store's schema first)
```

The store in a Worker runs with `live: false` and `migrate: false`: the schema is the deploy step's, so before the
first `pnpm dev` the table must exist (the test applies it; L07's `Graph.StoreSchema` will). The routes:

```sh
curl -X POST 'localhost:1337/packages?ref=PKG-1'                 # {"id": "<package>"}
curl -X POST 'localhost:1337/packages/<package>/scans?at=Cairo'  # {"id": "<scan>"}
curl 'localhost:1337/packages/<package>/scans'                   # {"scans": [{"id": …, "at": "Cairo"}]}
```

Alchemy sends usage telemetry unless `DO_NOT_TRACK` is set; the test sets it.

Dependencies: `alchemy`, `@alchemy.run/cloudflare` (which brings `workerd`) and `@effect/platform-node` (the
Alchemy CLI's peer under Node) are dev dependencies here (DR-16); nothing needs `wrangler`.
