---
"graph-eventstore-alchemy": minor
---

`GraphCloudflare.serve(api, options)` (L13): the generated surfaces of an `Api` on one Worker `fetch`: the HTTP endpoints with `/openapi.json`, the RPC group at `/rpc` and the MCP tools at `/mcp` (each can be turned off or moved). The router is built once per isolate; the store's Layer (`store`, e.g. `GraphCloudflare.postgres`'s) is built per request and answers 503 when it cannot be built. `context` is the Worker's request-context adapter (`WorkerRequestContext`): it builds the services the commands `.uses` (the `Actor`) from the Worker request. A response to a command carries its commit token in the `graph-commit-token` header (`commitTokenHeader`). `graph-eventstore-api` is a new peer.
