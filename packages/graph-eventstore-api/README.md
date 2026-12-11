# graph-eventstore-api

The exposed surface of a [graph-eventstore](../graph-eventstore#readme) model: an RPC group of its exposed
commands and queries, served as one HTTP app (with its OpenAPI document and MCP tools), and typed clients over
HTTP or in process.

```sh
npm install graph-eventstore graph-eventstore-api effect
```

The entry's API is listed in `api/graph-eventstore-api.api.md`. Peers: `graph-eventstore` and `effect`
(`^4.2.1`).

MIT — see [LICENSE](./LICENSE).
