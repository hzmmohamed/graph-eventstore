> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-15-graphql-vs-effect-rpc-reads.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Dashboard reads: GraphQL fragments, or Effect RPC with batching?

Date: 2026-10-15. Status: proposal, not approved.
Companion to [2026-10-14-graphql-fragments-and-client.md](2026-10-14-graphql-fragments-and-client.md).

**The question (owner, 2026-10-15).**
- Is Effect RPC, with batching and multiplexed over a WebSocket (and HTTP in general), a valid answer to GraphQL fragments in terms of network efficiency?
- Is effect-cluster, after the Effect 4 migration, a valid answer?
- Constraint: no client data library other than Effect.

## 1. Summary

- **On network efficiency, Effect RPC can match GraphQL fragments.**
  - Batching gets you the round trips.
  - A WebSocket gets you cheap concurrent calls.
  - Entity-shaped responses make the client store simpler than GraphQL's.
- **The price is the read API.** PostGraphile generates every read today. With RPC, each read is a handler written by hand.
- **effect-cluster is not an analogue.** It distributes entities and workflows between servers, and does nothing for client–server traffic.
- **Recommendation:**
  1. Do the fragments plan's Phase 0–1 now on the GraphQL wire, with the third-party clients removed.
  2. Build its Phase 2 entity store so it doesn't care where entities come from.
  3. Move reads to RPC one domain at a time where server push (W2) is needed first.

  Nothing built in step 1 or 2 is thrown away if RPC wins.

## 2. What "only Effect" means for the client today

The dashboard's data layer currently pulls in, beside `effect`, `@effect-atom/*` and `@effect/rpc`:

- `urql`, `@urql/exchange-auth` and `@urql/exchange-retry`: the client in `lib/urql-client.ts` is unused.
- `@tanstack/react-query`: 6 call sites in `hooks/useGraphql.ts`.
- `graphql-request`: `lib/graphql/runtime.ts` and a few `functions/*`.
- `graphql`: parsing, `print` and `visit`, used by the read-model derivation and at runtime.

Under the constraint:

- urql and TanStack Query go.
- `graphql-request` is replaced by Effect's `HttpClient` (one POST).
- `graphql` stays only at build time: codegen can precompute each document's normalisation plan (§4), so the runtime needs no GraphQL library.
- graphql-codegen and its client preset are build-time tools, not runtime dependencies.

effect-atom is treated as part of Effect: it is the house state rule, and every option below keeps state in atoms.

## 3. What fragments actually buy on the network

Fragments are about data dependencies more than about bytes.

1. **One round trip per page.** Each component declares its fields beside its code, and the page's query spreads them. Today a route selection costs 4–5 requests (companion doc §1.6).
2. **No over-fetch.** Each component gets exactly the fields it selected.
3. **With a normalised store:**
   - a mutation's payload updates every view showing that entity, with no refetch;
   - list membership refreshes through the read-your-writes frontier, not a hand-written map (119 mutations × 277 query keys today).

Points 1 and 3 can be had without GraphQL. Point 2 is GraphQL's real advantage.

## 4. Effect RPC as the read path

### 4.1 How it gets the same efficiency

- **Batching the client's asks.**
  - Effect's `Request` / `RequestResolver` coalesces requests made in the same tick. Ten components asking `getRoute(id)` become one `getRoutes([ids])` call.
  - The resolver also deduplicates and caches per request.
  - This does point 1 automatically: there is no page query to keep in step with its components, because the dependencies are combined at runtime.
- **The transport.**
  - Effect RPC's socket protocol (`RpcClient.layerProtocolSocket`, over a WebSocket) multiplexes many concurrent calls and streams on one connection, by request id.
  - Once batched requests are in flight together, each extra one costs almost nothing.
  - The HTTP protocol (`layerProtocolHttp`) sends each call as its own request, so over HTTP the batching has to happen in the resolver.
- **Server push.**
  - RPC streams carry "this scope's frontier advanced" pushes (roadmap W2) on the same socket.
  - The client's frontier atom (companion doc §4.2) is set by the push instead of by the mutation response.
- **Simpler normalisation.**
  - Responses are Effect Schema classes with an id: a `Route`, a `Terminal`.
  - The store keys entities by `Class:id` straight from the decoded value, with no document walking and no `__typename` injection.
  - The fragments plan's ~500-line normalise/denormalise piece shrinks to a small fold.
- **One API style.**
  - `apps/event-sync-server` already serves Effect RPC over HTTP (`RpcServer.layerProtocolHttp`).
  - In Effect 4, RPC and cluster ship inside the `effect` package (`effect/rpc`, `effect/cluster`), so there is no extra library at all.

### 4.2 What it costs

- **No client-chosen fields.**
  - The server fixes each response's shape.
  - The usual answer is two or three views per entity (`RouteSummary` for rails and tokens, `RouteDetail` for panels). That over-fetches a little against exact fragments.
  - For this app's sizes (tens to a few hundred routes per network), the extra bytes are small next to the request counts.
- **Reads written by hand.**
  - PostGraphile derives 411 documents' worth of reads from the projection schemas, with filters, ordering, pagination and smart-tag relations.
  - Under RPC, every read is a handler and SQL.
  - Read-your-writes and authorization have to be re-done per handler (today they are a plugin and the database grants).
  - This is the real cost, and the reason to migrate per domain, not at once.
- **The analytics surface.** Ad hoc reads over pg_trickle golds (the typical day, headway, OD) are where GraphQL's generated filtering earns its keep. They would be the last to move, if at all.
- **The Observer.** It reads through the same gql-api. A per-domain move has to keep both wires alive until the Observer's reads move too, with an app version gate.

### 4.3 Side by side

| | GraphQL + fragments + atom store | Effect RPC + batching + atom store |
|---|---|---|
| Round trips per interaction | 1 per page query | 1 per tick (batched), 0 extra on a socket |
| Over-fetch | none (exact fields) | small (2–3 views per entity) |
| Update after a mutation | payload normalised into the store | payload is the entity; same store |
| List membership | frontier per schema | the same, pushed per scope (W2) |
| Server code per read | none (PostGraphile) | a handler and SQL |
| Runtime libraries | effect, effect-atom (graphql at build time) | effect, effect-atom |
| Store complexity | normalise by document (~500 lines) | key by schema class (small) |
| Server push | needs subscriptions or polling | native streams on the same socket |

## 5. effect-cluster

effect-cluster runs sharded entities, durable workflows and singletons across several server processes, with message routing between them. It concerns how servers divide work. It has no say in how the browser fetches data, so it is not an analogue of fragments.

Where it could fit later, on the server:
- A per-scope entity that tracks that scope's frontier and pushes advances to subscribed clients (the W2 query registry).
- The projectors' leases, replacing hand-rolled singletons.

Both are server design questions, separate from this one.

## 6. Recommendation

1. **Phase 0 (days).**
   - Remove urql and TanStack Query.
   - Replace `graphql-request` with `HttpClient`.
   - Turn on persisted documents.
2. **Phase 1 (1–2 weeks).**
   - Colocated, masked fragments.
   - One query per page on the network workspace's route slice (companion doc §5).
3. **Phase 2 (3–4 weeks).** The atom entity store with frontier atoms, with one change from the companion doc: the store's input is a stream of decoded entities, not a GraphQL response. GraphQL feeds it through a codegen-generated normaliser; RPC feeds it directly.
4. **Then, per domain, decide the wire.**
   - Move a domain to RPC when it needs server push or when its reads are few and stable. Dispatch and Field Ops are the likely first candidates.
   - Keep GraphQL where generated filtering pays: analytics and the public atlas.
   - The decision gate after Phase 2 compares request counts, code size and defects (companion doc §6) between one GraphQL-fed and one RPC-fed page.

The companion doc's fallback to urql and Graphcache is dropped under the only-Effect constraint. If the store proves too costly, the fallback is to stop after Phase 1, which already removes the duplication.

## 7. Open questions

1. **Socket or HTTP for RPC reads?** Socket, once server push is wanted. HTTP with resolver batching until then, since gql-api's deployment is HTTP-only today.
2. **Where do RPC read handlers live?** In gql-api beside the GraphQL server, sharing its pool, auth and read-your-writes wait, so the frontier logic stays in one place.
3. **Effect 4 first?** RPC reads are easier after the Effect 4 migration (RPC and cluster in core). Phases 0–2 don't depend on it.
