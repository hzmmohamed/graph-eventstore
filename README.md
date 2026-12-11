# graph-eventstore

Entity-less event sourcing over a graph event store: content-addressed events,
DAG backlinks, declarative commands with payload requirements, projectors, and
Postgres / SQLite / KV / memory backends. Built with Effect.

Extracted from the RouteLab monorepo on 2026-12-10 to be developed in the open.

- `packages/graph-eventstore` — the library
- `packages/json-logic-effect` — JSONLogic with Effect Schema (a dependency)

## Development

Node 22.18 or later (`.nvmrc`) and pnpm 12.16.0 (`corepack enable` picks it up from
`packageManager`). At the root: `pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm lint`,
`pnpm test`, and `pnpm plan-graph` (checks the dependency graph of
`docs/plans/2026-12-11-rebuild-plan.md`).

### Running the Postgres suite

`pnpm test` needs no database: without `GES_PG_URL` every suite that needs Postgres is skipped,
and the run ends by listing the skipped files. With `GES_PG_URL` set they run against that
database (PostGIS required: the projector emit tests use geometry columns).

`compose.yaml` starts Postgres 16 and 17 with PostGIS (user `postgres`, password `password`,
database `ges`):

```sh
docker compose up -d --wait
```

Point `GES_PG_URL` at one of them:

- Postgres 16: `GES_PG_URL=postgres://postgres:password@localhost:5416/ges`
- Postgres 17: `GES_PG_URL=postgres://postgres:password@localhost:5417/ges`

For example `GES_PG_URL=postgres://postgres:password@localhost:5416/ges pnpm test`. The feed
load benchmark (`FeedLoad.pg.test.ts`) also needs `FEED_LOAD=1`.
