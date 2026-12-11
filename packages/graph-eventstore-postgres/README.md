# graph-eventstore-postgres

The Postgres store of [graph-eventstore](../graph-eventstore#readme): the store, reader and writer layers over
`@effect/sql-pg`, with LISTEN/NOTIFY delivery and filters compiled to SQL.

```sh
npm install graph-eventstore graph-eventstore-postgres effect @effect/sql-pg pg
```

`PostgresStoreLayer` and its options are the entry's API (`api/graph-eventstore-postgres.api.md`). Tested
against Postgres 16 and 17. Peers: `graph-eventstore`, `effect` and `@effect/sql-pg` at `^4.2.1`, `pg`.

MIT — see [LICENSE](./LICENSE).
