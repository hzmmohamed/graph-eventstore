> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-15-command-audit-and-precondition-errors-design.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Command Audit & Precondition Error Modeling — Design

**Status:** done — errorTypeName/defaultMessage fields on PreconditionMetadata, surfaced in build-command-sdl.ts

> Design for structured precondition errors in the GraphQL API and a comprehensive audit of all ~100 commands for logic bugs and description quality. July 15, 2026.

---

## Problem

1. **Precondition errors are opaque.** `PreconditionViolationError` carries a `preconditionName` string and a generic message. GraphQL clients get HTTP 500s — no typed error discrimination, no actionable messages.

2. **Command descriptions are sparse.** Most summaries are one-liners that don't describe branching behavior, emitted events, or failure modes.

3. **Logic bugs in branching commands.** Idempotent commands like `AddOrCorrectTerminal` have multi-branch handlers where the wrong branch can fire (e.g. creating a new terminal when the user intended to edit an existing one).

---

## Design

### 1. `PreconditionMetadata` gains two fields

```typescript
cmdRegistry.definePrecondition({
  name: "Project Name Uniqueness",
  description: "Project Name must be unique within an Organization.",
  // NEW:
  errorTypeName: "ProjectNameNotUniqueError",
  defaultMessage: "A project with this name already exists in this organization.",
})
```

- `errorTypeName: string` — the GraphQL type name for this precondition's failure. Must be unique across all preconditions. PascalCase, ends with `Error`.
- `defaultMessage: string` — human-readable error message shown to clients.

### 2. `.require()` binding can override the message

```typescript
.require("uniqueness", ProjectNameIsUnique, (p) => ({ ... }), {
  message: "Cannot rename project — this name is already taken.",
})
```

The override lets the same precondition produce context-appropriate messages per command. If omitted, `defaultMessage` from the precondition definition is used.

### 3. Inline preconditions

Commands that need one-off validation define preconditions in-place on `.require()` rather than via `definePrecondition()`. The error metadata fields (`errorTypeName`, `defaultMessage`) are the same:

```typescript
.require("terminalExists", {
  errorTypeName: "TerminalNotFoundError",
  defaultMessage: "The terminal to correct was not found.",
}, inputMapper, filtersFn, validateFn)
```

No API distinction between shared and inline — just whether the precondition object is pre-defined or defined at the binding site.

### 4. `PreconditionViolationError` carries `errorTypeName`

Current fields:
- `preconditionName: S.NonEmptyString`
- `description: S.String` (optional)
- `message: S.String` (optional)
- `context: S.Unknown` (optional)

Add:
- `errorTypeName: S.NonEmptyString` — the GraphQL type name, used by the resolver to map to the correct union member.

### 5. GraphQL auto-generation

#### 5a. Error type registration (once per unique `errorTypeName`)

At startup, iterate all registered commands, collect all unique `errorTypeName` values, and register each as a Pothos object type:

```typescript
builder.objectType("ProjectNameNotUniqueError", {
  interfaces: [ErrorInterface],
  fields: (t) => ({
    message: t.exposeString("message"),
  }),
})
```

Error types are shared across mutations — if two commands use the same precondition, they reference the same GraphQL type.

#### 5b. Result union per command

Each mutation's return type becomes a union:

```graphql
union CreateProjectWithNewNetworkResult =
  CreateProjectWithNewNetworkSuccess
  | ProjectNameNotUniqueError
```

`CreateProjectWithNewNetworkSuccess` replaces the current `NoContentObject`:

```graphql
type CreateProjectWithNewNetworkSuccess {
  latestSequenceNumber: Int!
}
```

#### 5c. Resolver error handling

In `bindCommandToPothos`, catch `PreconditionViolationError` from `command.execute()`:

```typescript
Effect.catchTag("PreconditionViolationError", (e) =>
  Effect.succeed({
    __typename: e.errorTypeName,
    message: e.message,
  })
)
```

All other `CommandExecutionError` variants (`PersistedStorageError`, `OptimisticLockError`, `ChainExecutionError`, etc.) remain thrown as server errors — they are infrastructure failures, not client-actionable.

### 6. Command description enhancement

Enrich each command's `summary` string to describe:
- What the command does (success path)
- Branching behavior if any
- Which events are emitted and under what conditions

No API change — just better content in the existing `summary` field. Error documentation comes automatically from precondition metadata.

### 7. Command logic audit

Review all ~100 commands for:
- **Branching bugs**: especially `AddOrCorrect*` commands where create/correct logic may fire incorrectly
- **Missing preconditions**: validation that should be pre-handler but is currently in the handler or missing entirely
- **Precondition correctness**: filter logic, count checks, edge cases

---

## GraphQL Client Usage

```graphql
mutation CreateProject($input: CreateProjectWithNewNetworkInput!) {
  createProjectWithNewNetwork(input: $input) {
    __typename
    ... on CreateProjectWithNewNetworkSuccess {
      latestSequenceNumber
    }
    ... on ProjectNameNotUniqueError {
      message
    }
  }
}
```

Clients discriminate on `__typename` — fully type-safe, no string matching on error codes.

---

## Non-Goals

- Per-precondition context fields on error types (e.g. `name: String!` on `ProjectNameNotUniqueError`). Can be added later per-type without breaking changes.
- Structured errors for non-precondition failures (store errors, OCC). These remain server errors.
- Changes to the mobile app's event sync error handling — separate concern.

---

## Implementation Order

1. Add `errorTypeName` and `defaultMessage` to `PreconditionMetadata` type
2. Add `errorTypeName` to `PreconditionViolationError`
3. Wire `errorTypeName` through from precondition definition → `.require()` binding → validation failure → error object
4. Update `bindCommandToPothos` to generate result unions and catch precondition errors
5. Audit all ~100 commands: fix logic bugs, enhance descriptions, add error metadata to all preconditions
6. Update GraphQL codegen on the frontend to pick up the new result union types

---

**Last Updated**: 2026-07-15
