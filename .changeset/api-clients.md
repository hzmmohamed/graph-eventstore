---
"graph-eventstore-api": minor
---

Typed clients and request-context middleware for an `Api` (U01, second half). `Api.clientHttp(api, { baseUrl, path?, headers?, fetch? })` is an RPC client of the `Api` over HTTP with JSON (what `Api.layerHttp` and `Api.toWebHandler` serve), typed from the declaration; `Api.clientInProcess(api, { headers? })` calls the handlers directly with the same procedures, inputs, answers and refusals, its calls needing what the handlers need (`Api.Requirements`). `Api.withRequestContext(api, context)` adds request-context middleware: `context` (an `Api.RequestContext<P, R>`) builds, from each request's procedure, headers and payload, the services the exposed commands declare with `.uses(Tag)` (the `Actor`), and the handlers no longer need them. The `Api` gains `procedures` (each procedure's handler by name) and two type parameters (what its middleware provides and needs); `Api.Any` is now a structural interface.
