# graph-eventstore-alchemy

Alchemy resources and Layers for graph-eventstore. It is the only package of the repository that imports
[Alchemy](https://alchemy.run), and inside it only `src/internal/alchemy.ts` does (DR-09,
[`docs/decisions/2026-12-deployment-boundary.md`](../../docs/decisions/2026-12-deployment-boundary.md));
`pnpm alchemy-imports` enforces both.

Entries (0.1): `.` (deploy-time constructs, L07), `./Cloudflare` (the Worker's Postgres Layer, L05a, and `serve`,
L13), `./Testing` (`GraphTest`, L14). Peers: `graph-eventstore`, `graph-eventstore-postgres`, `@effect/sql-pg`,
`effect`, `alchemy` and, for `./Cloudflare`, `@alchemy.run/cloudflare`, in the range
[`COMPATIBILITY.md`](COMPATIBILITY.md) lists as tested.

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

[`examples/company`](../../examples/company) runs it under `alchemy dev`.
