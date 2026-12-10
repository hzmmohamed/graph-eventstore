> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-03-18-event-sync-server.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Event Sync Server Implementation Plan

**Status:** done — apps/event-sync-server exists per architecture

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Create an `apps/event-sync-server` app that exposes the graph-eventstore `SyncServer` over HTTP/WebSocket using Effect RPC, with JWT (JWKS) authentication.

**Architecture:** The app is a thin shell — `graph-eventstore` already exports `EventSyncRpcs` (RPC group), `EventSyncHandlers` (handler layer), `SyncServerLive`, and `SyncGatekeeper`. We wire these together with `RpcServer.layerHttpRouter`, add a JWKS-based auth middleware via `jose`, and serve it all with `HttpLayerRouter.serve` + `NodeHttpServer`.

**Tech Stack:** Effect 3.19, `@effect/rpc` 0.72, `@effect/platform` 0.94, `@effect/platform-node` 0.104, `@effect/sql-pg` 0.50, `jose` (JWKS/JWT), `graph-eventstore` (workspace), `@routelab/events` (workspace)

---

## Task 1: Scaffold the app

**Files:**
- Create: `apps/event-sync-server/package.json`
- Create: `apps/event-sync-server/tsconfig.json`
- Create: `apps/event-sync-server/tsup.config.ts`
- Create: `apps/event-sync-server/src/index.ts` (placeholder)

**Step 1: Create `package.json`**

```json
{
  "name": "@routelab/event-sync-server",
  "version": "0.0.0",
  "type": "module",
  "description": "Event sync server — receives event chains from mobile clients via Effect RPC",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    }
  },
  "scripts": {
    "build": "tsup",
    "dev": "tsup src/index.ts --watch --onSuccess 'node dist/index.js'",
    "clean": "rm -rf dist node_modules",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "@effect/platform": "0.94.1",
    "@effect/platform-node": "0.104.0",
    "@effect/rpc": "0.72.2",
    "@effect/sql": "0.49.0",
    "@effect/sql-pg": "0.50.0",
    "@routelab/events": "workspace:*",
    "effect": "3.19.14",
    "graph-eventstore": "workspace:*",
    "jose": "^6.0.11",
    "pg": "^8.20.0"
  },
  "devDependencies": {
    "@effect/language-service": "*",
    "tsup": "^8.5.0",
    "tsx": "^4.21.0",
    "typescript": "^5.9.3",
    "vitest": "^4.0.15"
  },
  "sideEffects": false
}
```

**Step 2: Create `tsconfig.json`**

Copy verbatim from `apps/projectors-runner/tsconfig.json` (same compiler options).

**Step 3: Create `tsup.config.ts`**

```typescript
import { type Options, defineConfig } from "tsup"

export default defineConfig((options: Options) => ({
  entry: ["./src/index.ts"],
  clean: true,
  dts: true,
  splitting: false,
  sourcemap: true,
  format: ["cjs", "esm"],
  ...options,
}))
```

**Step 4: Create placeholder `src/index.ts`**

```typescript
import { Effect } from "effect"
import { NodeRuntime } from "@effect/platform-node"

const program = Effect.logInfo("event-sync-server starting...")

program.pipe(NodeRuntime.runMain)
```

**Step 5: Install dependencies**

Run: `cd <routelab-monorepo> && pnpm install`

**Step 6: Verify build**

Run: `pnpm exec turbo run --filter @routelab/event-sync-server build`
Expected: Build succeeds, `dist/index.js` exists.

**Step 7: Commit**

```bash
git add apps/event-sync-server/
git commit -m "feat(event-sync-server): scaffold app with dependencies"
```

---

## Task 2: Implement JWKS auth layer

**Files:**
- Create: `apps/event-sync-server/src/JwksAuth.ts`

This module provides a reusable Effect `Layer` that:
1. Fetches a JWKS key set from a configurable URI (via `JWKS_URI` env var)
2. Exposes a service to verify JWT tokens and extract claims

**Step 1: Create `JwksAuth.ts`**

```typescript
import { Context, Config, Effect, Layer, Redacted, Schema } from "effect"
import * as jose from "jose"

// ============================================================================
// Claims Schema
// ============================================================================

export class JwtClaims extends Schema.Class<JwtClaims>("JwtClaims")({
  sub: Schema.String,
  email: Schema.optional(Schema.String),
  iat: Schema.optional(Schema.Number),
  exp: Schema.optional(Schema.Number),
}) {}

// ============================================================================
// Service
// ============================================================================

export interface JwksAuthService {
  /** Verify a Bearer token and return decoded claims. */
  readonly verify: (token: string) => Effect.Effect<JwtClaims, JwksAuthError>
}

export class JwksAuth extends Context.Tag("@event-sync-server/JwksAuth")<
  JwksAuth,
  JwksAuthService
>() {}

export class JwksAuthError extends Schema.TaggedError<JwksAuthError>()(
  "JwksAuthError",
  { reason: Schema.String }
) {}

// ============================================================================
// Live Layer
// ============================================================================

export const JwksAuthLive: Layer.Layer<JwksAuth> = Layer.effect(
  JwksAuth,
  Effect.gen(function* () {
    const jwksUri = yield* Config.string("JWKS_URI")
    const jwks = jose.createRemoteJWKSet(new URL(jwksUri))

    return {
      verify: (token: string) =>
        Effect.tryPromise({
          try: () => jose.jwtVerify(token, jwks),
          catch: (e) =>
            new JwksAuthError({
              reason: e instanceof Error ? e.message : String(e),
            }),
        }).pipe(
          Effect.flatMap((result) =>
            Schema.decodeUnknown(JwtClaims)(result.payload).pipe(
              Effect.mapError(
                (e) => new JwksAuthError({ reason: `Invalid claims: ${e.message}` })
              )
            )
          )
        ),
    }
  })
)
```

**Step 2: Commit**

```bash
git add apps/event-sync-server/src/JwksAuth.ts
git commit -m "feat(event-sync-server): add JWKS JWT verification layer"
```

---

## Task 3: Implement RPC middleware for auth

**Files:**
- Create: `apps/event-sync-server/src/AuthMiddleware.ts`

This module provides an RPC middleware that:
1. Extracts the `Authorization: Bearer <token>` header from the HTTP request
2. Verifies the JWT via `JwksAuth`
3. Makes `CurrentUser` available to downstream handlers

The middleware hooks into `@effect/rpc`'s middleware system so that every RPC call is authenticated.

**Step 1: Create `AuthMiddleware.ts`**

```typescript
import { HttpServerRequest } from "@effect/platform"
import { Context, Effect, Layer, Schema } from "effect"
import { JwksAuth, JwksAuthError } from "./JwksAuth.js"
import { AuthorizationError } from "graph-eventstore"

// ============================================================================
// Current User Context
// ============================================================================

export class CurrentUser extends Context.Tag("@event-sync-server/CurrentUser")<
  CurrentUser,
  { readonly sub: string; readonly email?: string }
>() {}

// ============================================================================
// Auth Middleware
// ============================================================================

/**
 * Extract bearer token from Authorization header.
 */
const extractBearerToken = (
  header: string | undefined
): Effect.Effect<string, AuthorizationError> => {
  if (!header || !header.startsWith("Bearer ")) {
    return Effect.fail(
      new AuthorizationError({ reason: "Missing or malformed Authorization header" })
    )
  }
  return Effect.succeed(header.slice(7))
}

/**
 * RPC middleware layer that verifies JWT and provides CurrentUser.
 *
 * Since Effect RPC middleware runs per-request and has access to the
 * HttpServerRequest, we extract the token, verify it, and provide
 * the CurrentUser context to the handler.
 */
export const AuthMiddlewareLive: Layer.Layer<CurrentUser, never, JwksAuth> =
  Layer.effect(
    CurrentUser,
    Effect.gen(function* () {
      const auth = yield* JwksAuth
      const request = yield* HttpServerRequest.HttpServerRequest
      const authHeader = request.headers["authorization"]
      const token = yield* extractBearerToken(authHeader).pipe(
        Effect.catchAll((e) => Effect.die(e))
      )
      const claims = yield* auth.verify(token).pipe(
        Effect.catchAll((e) =>
          Effect.die(new AuthorizationError({ reason: e.reason }))
        )
      )
      return { sub: claims.sub, email: claims.email }
    })
  )
```

**Step 2: Commit**

```bash
git add apps/event-sync-server/src/AuthMiddleware.ts
git commit -m "feat(event-sync-server): add JWT auth middleware for RPC"
```

---

## Task 4: Wire up the main server

**Files:**
- Modify: `apps/event-sync-server/src/index.ts`

This is the main entry point that composes everything:
1. `EventStoreLive` — Postgres-backed event store (same pattern as projectors-runner, `EVENTSTORE_` prefixed config)
2. `SyncServerLive` — business logic from graph-eventstore
3. `EventSyncHandlers` — RPC handler layer
4. `RpcServer.layerHttpRouter` — registers the RPC endpoint at `/rpc` (websocket by default)
5. `HttpLayerRouter.serve` — serves the HTTP app
6. `JwksAuthLive` + `AuthMiddlewareLive` — JWT auth
7. `RpcSerialization.layerNdjson` — serialization format
8. `NodeHttpServer` — Node.js HTTP server

**Step 1: Implement `src/index.ts`**

```typescript
import { HttpLayerRouter, HttpServerResponse } from "@effect/platform"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { RpcServer } from "@effect/rpc"
import { RpcSerialization } from "@effect/rpc/RpcSerialization"
import { PgClient } from "@effect/sql-pg"
import { routeLabEventsRegistry } from "@routelab/events"
import {
  Config,
  Duration,
  Effect,
  Layer,
  Logger,
  LogLevel,
  Redacted,
} from "effect"
import {
  EventSyncHandlers,
  EventSyncRpcs,
  SyncServerLive,
} from "graph-eventstore"
import { PostgresStoreLayer } from "graph-eventstore/postgres"
import { createServer } from "node:http"
import { AuthMiddlewareLive, CurrentUser } from "./AuthMiddleware.js"
import { JwksAuthLive } from "./JwksAuth.js"

// ============================================================================
// Event Store Layer (Postgres)
// ============================================================================

const EventStoreLive = PostgresStoreLayer(routeLabEventsRegistry).pipe(
  Layer.provide(
    PgClient.layerConfig(
      Config.all({
        host: Config.string("PGHOST").pipe(Config.withDefault("localhost")),
        port: Config.integer("PGPORT").pipe(Config.withDefault(5432)),
        database: Config.string("PGDATABASE").pipe(
          Config.withDefault("routelab")
        ),
        username: Config.string("PGUSER").pipe(Config.withDefault("postgres")),
        password: Config.redacted("PGPASSWORD").pipe(
          Config.withDefault(Redacted.make("password"))
        ),
        ssl: Config.boolean("PGSSLENABLED").pipe(Config.withDefault(false)),
        maxConnections: Config.integer("MAX_CONNECTIONS").pipe(
          Config.withDefault(10)
        ),
        connectTimeout: Config.duration("CONNECT_TIMEOUT").pipe(
          Config.withDefault(Duration.seconds(30))
        ),
        applicationName: Config.string("APP_NAME").pipe(
          Config.withDefault("event-sync-server")
        ),
      }).pipe(Config.nested("EVENTSTORE"))
    )
  )
)

// ============================================================================
// RPC Server Layer
// ============================================================================

/**
 * Wire the RPC server:
 * - Register EventSyncRpcs at /rpc (websocket protocol)
 * - Provide handlers, sync server, event store, auth middleware
 */
const RpcLayer = RpcServer.layerHttpRouter({
  group: EventSyncRpcs,
  path: "/rpc",
  // websocket is the default — good for mobile clients
})

// ============================================================================
// Health Check
// ============================================================================

const HealthCheckLayer = HttpLayerRouter.layerEffect(
  "GET",
  "/health",
  Effect.succeed(HttpServerResponse.json({ status: "ok" }))
)

// ============================================================================
// App Layer Composition
// ============================================================================

const AppLayer = Layer.mergeAll(RpcLayer, HealthCheckLayer).pipe(
  // Provide RPC handlers
  Layer.provide(EventSyncHandlers),
  // Provide auth middleware (CurrentUser for each request)
  Layer.provide(AuthMiddlewareLive),
  // Provide sync server business logic
  Layer.provide(SyncServerLive),
  // Provide event store
  Layer.provide(EventStoreLive),
  // Provide JWKS auth
  Layer.provide(JwksAuthLive),
  // Provide serialization
  Layer.provide(RpcSerialization.layerNdjson),
)

// ============================================================================
// Main
// ============================================================================

const ServerLive = NodeHttpServer.layerConfig(createServer, {
  port: Config.number("PORT").pipe(Config.withDefault(3040)),
})

const logLevel = process.env.LOG_LEVEL?.toLowerCase() === "debug"
  ? LogLevel.Debug
  : LogLevel.Info

const program = HttpLayerRouter.serve(AppLayer).pipe(
  Layer.provide(ServerLive),
  Layer.launch,
  Logger.withMinimumLogLevel(logLevel),
  NodeRuntime.runMain,
)
```

**Step 2: Verify build**

Run: `pnpm exec turbo run --filter @routelab/event-sync-server build`
Expected: Build succeeds.

**Step 3: Commit**

```bash
git add apps/event-sync-server/src/index.ts
git commit -m "feat(event-sync-server): wire RPC server with auth and event store"
```

---

## Task 5: Update Tiltfile

**Files:**
- Modify: `Tiltfile` (the sync-server resource already exists but needs correct port/env)

**Step 1: Update the sync-server resource**

The Tiltfile already has a `sync-server` resource at line 29. Update it to use port 3040 and add the necessary env vars:

```python
local_resource(
    "sync-server",
    labels=LABELS['sync-server'],
    links=["http://localhost:3040/health"],
    serve_cmd="pnpm exec turbo run --filter @routelab/event-sync-server dev",
    serve_env={
        "LOG_LEVEL": "DEBUG",
        "PORT": "3040",
        "JWKS_URI": "http://localhost:5173/api/auth/jwks",
        "EVENTSTORE_PGHOST": "localhost",
        "EVENTSTORE_PGPORT": "5432",
        "EVENTSTORE_PGUSER": "postgres",
        "EVENTSTORE_PGPASSWORD": "password",
        "EVENTSTORE_PGDATABASE": "routelab",
    },
    resource_deps=[
        "db-primary",
    ],
)
```

**Step 2: Commit**

```bash
git add Tiltfile
git commit -m "feat(tiltfile): configure event-sync-server resource"
```

---

## Task 6: Verify end-to-end

**Step 1: Build the full dependency chain**

Run: `pnpm exec turbo run --filter @routelab/event-sync-server build`

**Step 2: Start the server manually**

Run:
```bash
JWKS_URI="http://localhost:5173/api/auth/jwks" \
EVENTSTORE_PGPASSWORD=password \
PORT=3040 \
node apps/event-sync-server/dist/index.js
```

Expected: Server starts, logs indicate listening on port 3040.

**Step 3: Health check**

Run: `curl http://localhost:3040/health`
Expected: `{"status":"ok"}`

**Step 4: Commit (if any adjustments were needed)**

---

## Notes

- **Auth is per-request**: The `AuthMiddlewareLive` layer is constructed per HTTP request because it reads `HttpServerRequest`. Effect RPC middleware naturally scopes this.
- **SyncGatekeeper is optional**: The `SyncServer.processBatch` already uses `Effect.serviceOption(SyncGatekeeper)` — if not provided, authorization gate is skipped. For now we rely on JWT auth at the transport level. Application-level gatekeeper can be added later.
- **Serialization**: Using NDJSON for streaming compatibility with mobile clients. Can switch to JSON or MsgPack later.
- **WebSocket default**: `RpcServer.layerHttpRouter` defaults to websocket protocol, which is optimal for mobile sync (persistent connection, bidirectional). HTTP fallback can be added with `protocol: "http"`.
