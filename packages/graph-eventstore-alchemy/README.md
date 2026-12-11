# graph-eventstore-alchemy

Alchemy resources and Layers for graph-eventstore. It is the only package of the repository that imports
[Alchemy](https://alchemy.run), and inside it only `src/internal/alchemy.ts` does (DR-09,
[`docs/decisions/2026-12-deployment-boundary.md`](../../docs/decisions/2026-12-deployment-boundary.md));
`pnpm alchemy-imports` enforces both.

Entries (0.1): `.` (deploy-time constructs, L07), `./Cloudflare` (the Worker's Postgres Layer, L05a, and `serve`,
L13), `./Testing` (`GraphTest`, L14). Peers: `graph-eventstore`, `graph-eventstore-postgres`,
`graph-eventstore-testing`, `graph-eventstore-api`, `@effect/sql-pg`, `pg`, `effect`, `alchemy` and, for `./Cloudflare`,
`@alchemy.run/cloudflare`, in the range [`COMPATIBILITY.md`](COMPATIBILITY.md) lists as tested.

## The root entry: `Graph.StoreSchema` and `Graph.gate`

```ts
import * as Graph from "graph-eventstore-alchemy"

export default Alchemy.Stack("Company", { providers: Layer.mergeAll(/* …, */ Graph.providers()), state },
  Effect.gen(function* () {
    const gate = yield* Graph.gate(Company, {
      lock: "./Company.lock.json",                            // the rule lock (Verify.model's `lock`)
      domains: { baseline: "./Company.domains.txt" },         // the domain lint's baseline
    })
    yield* Graph.StoreSchema("events", { model: Company, url: databaseUrl, gate })
  }))
```

- **`Graph.gate(model, { lock?, domains? })`** fails the plan, before anything is applied, on a locked rule
  deleted, weakened or downgraded; a domain-lint finding the baseline does not accept; or a registry that cannot read
  what the last deploy's registry wrote (`Registry.evolution`: a tag removed, a revision lowered, a backlink key or
  target removed). It is a Resource because it reads back the deployed registry. `Graph.check(model, options)` runs
  the same checks without Alchemy.
- **`Graph.StoreSchema(id, { model, url, devUrl?, store?, gate? })`** applies the Postgres store's layout
  (`applyStoreSchema` from `graph-eventstore-postgres`) over the migration connection, from the deploying machine;
  the services then run with `migrate: false`. Its props are the deployment manifest's store fields and the registry
  fingerprint, so a deploy with nothing changed plans nothing. A deploy by an older library over a newer layout fails
  with `StoreLayoutTooNew`, naming both versions. Deleting it keeps the tables. Under `alchemy dev` (the local
  provider) it applies over `devUrl` when given, else `url`.

## `./Cloudflare`

`postgres(connection, { registry, ... })` (L05a): the Postgres store in a Worker over Hyperdrive (DR-19). Run it in
the Worker's construction phase: it binds the Hyperdrive connection and returns the store's Layer; provide that
Layer to each handler. The store is built per event (a workerd socket belongs to the event that opened it) with
`live: false` and `migrate: false`: no LISTEN, no poll, no DDL; the schema is the deploy step's.

```ts
export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company })
		return { fetch: routes.pipe(Effect.provide(store)) }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
```

`serve(api, { store, context })` (L13): the generated surfaces of a `graph-eventstore-api` `Api` on one Worker
`fetch`: the HTTP endpoints and `/openapi.json`, the RPC group at `/rpc` (what `Api.clientHttp` calls) and the MCP
tools at `/mcp`; `http`, `rpc` and `mcp` move or turn off each one. The router is built once per isolate; `store`
(the Layer `postgres` returns) is built per request, and a store that cannot be built answers 503. `context` is the
Worker's request-context adapter: per call, it builds the services the commands `.uses` (the `Actor`) from the
Worker request. A command's response carries its commit token in the `graph-commit-token` header.

```ts
export default class Api extends Cloudflare.Worker<Api>()(
	"Api",
	{ main: import.meta.url, compatibility: { flags: ["nodejs_compat"] } },
	Effect.gen(function* () {
		const store = yield* GraphCloudflare.postgres(yield* CompanyDb, { registry: company })
		const api = yield* GraphCloudflare.serve(CompanyApi, { store, context: courierFromHeader })
		return { fetch: api.fetch }
	}).pipe(Effect.provide(Cloudflare.Hyperdrive.ConnectBinding))
) {}
```

[`examples/company`](../../examples/company) runs both under `alchemy dev`.
