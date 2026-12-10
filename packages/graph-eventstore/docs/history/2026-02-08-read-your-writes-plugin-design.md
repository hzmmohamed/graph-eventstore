> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-02-08-read-your-writes-plugin-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Read-Your-Writes PostGraphile Plugin Design

**Status:** done — apps/gql-api/plugins/read-your-writes.ts exists

## Overview

A PostGraphile plugin that ensures clients can read their own writes by waiting for relevant projectors to catch up to a specified event sequence number before executing a GraphQL query.

## Problem

In an event-sourced CQRS architecture:
1. Client makes a mutation → Write API appends events → Returns sequence number
2. Client invalidates cache, re-queries
3. Projectors may not have processed the new events yet
4. Client receives stale data, perceives the app as buggy

## Solution

A PostGraphile plugin that:
1. Extracts the required sequence number from request header (`x-required-event-seq`)
2. Identifies which PostgreSQL schemas the query touches
3. Waits for those schemas' projectors to reach the required sequence
4. Executes the query only after consistency is satisfied (or times out)

## Data Flow

```
1. Client makes mutation → Write API appends events → Returns sequence number (e.g., 12345)
2. Client invalidates cache, re-queries with header: x-required-event-seq: 12345
3. PostGraphile receives query
4. Plugin intercepts:
   a. Extract schemas from query AST (e.g., onboard_surveys, network_models_and_projects)
   b. Subscribe to LISTEN channel: projection_checkpoint_advanced
   c. Check current checkpoints for those schemas
   d. If all >= 12345 → execute query immediately
   e. If not → wait for NOTIFY events until satisfied or timeout
5. On timeout → return CONSISTENCY_TIMEOUT error
6. On success → execute query normally
```

## Design Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Schema identification | Extract from GraphQL query | Client shouldn't know projector decomposition |
| Checkpoints per schema | One (MIN of all projectors) | Each schema has one primary projector |
| Timeout behavior | Return GraphQL error with retry hint | Client can catch and retry |
| Waiting mechanism | PostgreSQL LISTEN/NOTIFY | Most responsive, immediate wake on checkpoint advance |
| Notification channel | Single global channel with schema in payload | Simple, plugin filters by relevant schemas |
| Default timeout | 2000ms, overridable via header | Balances responsiveness with typical projector lag |
| No header behavior | Pass through (eventual consistency) | Only explicit requests get consistency guarantee |

## Configuration

```typescript
interface ReadYourWritesPluginOptions {
  /**
   * Schemas that participate in consistency checks.
   * Only checkpoints from these schemas will be verified.
   * Schemas not in this list are ignored (e.g., auth, public).
   */
  consistencySchemas: string[]

  /**
   * Default timeout in milliseconds.
   * Can be overridden per-request via x-consistency-timeout-ms header.
   * @default 2000
   */
  defaultTimeoutMs?: number
}
```

## Headers

| Header | Required | Description |
|--------|----------|-------------|
| `x-required-event-seq` | No | Sequence number to wait for. If absent, eventual consistency. |
| `x-consistency-timeout-ms` | No | Override default timeout (milliseconds). |

## Implementation Components

### 1. Schema Extraction from GraphQL Query

Traverses the GraphQL selection set to identify which PostgreSQL schemas are touched:

```typescript
function extractSchemasFromResolveInfo(
  resolveInfo: GraphQLResolveInfo,
  build: Build,
  allowedSchemas: Set<string>
): Set<string>
```

- Uses `build.pgIntrospectionResultsByKind.class` to map GraphQL types to PG tables
- Recursively processes selection sets, inline fragments, and fragment spreads
- Filters to only schemas in `consistencySchemas` config

### 2. Checkpoint Notifications (LISTEN/NOTIFY)

Uses `@effect/sql-pg`'s built-in LISTEN support:

```typescript
const checkpointNotifications = (
  sql: PgClient.PgClient
): Stream.Stream<CheckpointNotification, never, never> =>
  sql.listen("projection_checkpoint_advanced").pipe(
    Stream.map(JSON.parse),
    Stream.flatMap(Schema.decodeUnknown(CheckpointNotificationSchema)),
    Stream.catchAll(() => Stream.empty)
  )
```

Notification payload schema:
```typescript
const CheckpointNotificationSchema = Schema.Struct({
  schema: Schema.String,
  sequence: Schema.Number,
})
```

### 3. Checkpoint Querying

Queries the minimum checkpoint for each relevant schema:

```typescript
const getSchemaCheckpoint = (
  sql: PgClient.PgClient,
  schema: string
): Effect.Effect<number, never, never> =>
  sql`
    SELECT MIN(last_sequence_number) as min_seq
    FROM ${sql.literal(schema)}.projection_checkpoints
  `.pipe(
    Effect.map((rows) => Number(rows[0]?.min_seq ?? 0)),
    Effect.catchAll(() => Effect.succeed(0))
  )
```

### 4. Consistency Check & Wait

```typescript
const ensureConsistency = (
  sql: PgClient.PgClient,
  schemas: Set<string>,
  targetSeq: number,
  timeoutMs: number
): Effect.Effect<void, ConsistencyTimeoutError, never>
```

- First checks current checkpoints (might already be satisfied)
- If not, subscribes to notifications and waits
- Waits for all lagging schemas in parallel
- Re-checks on timeout (handles race conditions)

### 5. Resolver Wrapper Plugin

Uses `makeWrapResolversPlugin` to wrap root Query fields:

```typescript
makeWrapResolversPlugin(
  (context) => context.scope.isRootQuery ? { scope: context.scope } : null,
  (_context) => async (resolve, source, args, gqlContext, resolveInfo) => {
    // Extract headers, schemas, perform consistency check
    // Then call resolve() or throw ConsistencyTimeoutError
  }
)
```

### 6. GraphQL Error Type

Registers error types in the schema:

```graphql
type ConsistencyTimeoutError {
  code: String!
  message: String!
  laggingSchemas: [LaggingSchemaInfo!]!
  requiredSequence: Int!
}

type LaggingSchemaInfo {
  schema: String!
  currentSequence: Int!
}
```

Error response format:
```json
{
  "errors": [{
    "message": "Consistency timeout waiting for projectors",
    "extensions": {
      "code": "CONSISTENCY_TIMEOUT",
      "requiredSequence": 12345,
      "laggingSchemas": [
        { "schema": "onboard_surveys", "currentSequence": 12340 }
      ]
    }
  }],
  "data": null
}
```

## Projector Changes Required

Add `pg_notify` after checkpoint commit in `RelationalProjector.ts`:

```typescript
// After checkpoint upsert
yield* sql`
  SELECT pg_notify(
    'projection_checkpoint_advanced',
    ${JSON.stringify({ schema: projectorSchema, sequence: event.sequenceNumber })}
  )
`
```

## Usage

```typescript
// In apps/gql-api/index.ts
import { makeReadYourWritesPlugin } from "./plugins/read-your-writes"

const postgraphileOptions: PostGraphileOptions = {
  appendPlugins: [
    ...makeReadYourWritesPlugin({
      consistencySchemas: [
        "onboard_surveys",
        "network_models_and_projects",
        "project_management",
        "survey_modules",
        "live_locations",
        "project_memberships",
        "sampling_target_progress",
      ],
      defaultTimeoutMs: 2000,
    }),
    // ... other plugins
  ],
}
```

## Files to Create/Modify

### Create
- `apps/gql-api/plugins/read-your-writes.ts` - Main plugin implementation

### Modify
- `packages/graph-eventstore/src/RelationalProjector.ts` - Add pg_notify after checkpoint commit
- `apps/gql-api/index.ts` - Register the plugin
- `apps/gql-api/package.json` - Add `@effect/sql-pg` dependency if not present

## Testing Strategy

1. **Unit tests** for schema extraction logic
2. **Integration tests** with real PostGraphile schema
3. **End-to-end tests** simulating mutation → query flow with timing

## Date

2026-02-08
