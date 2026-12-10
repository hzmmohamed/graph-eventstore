> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-16-command-error-classification.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Command Error Classification

**Status:** done — CycleDetected/Effect.die defect pattern matches exactly in CommandBuilder.ts

> How command execution errors map to OTEL span status and GraphQL responses. July 16, 2026.

---

## Three-Way Classification

Command execution errors are classified into three categories, each with different Effect channel, OTEL span behavior, and GraphQL response shape.

| Category | Examples | Effect channel | OTEL span status | GraphQL response |
|----------|----------|----------------|------------------|------------------|
| **Domain errors** | PreconditionViolationError, OptimisticLockError, ParseError | `Either.left` (success channel) | OK* | Typed union member |
| **Handler defects** | CycleDetected, MissingCausalParent, CommutativityViolationError, EventNotFoundError | `Effect.die` (defect) | ERROR | Server error |
| **Infrastructure errors** | PersistedStorageError, ChainExecutionError | `Effect.fail` (error channel) | ERROR | Server error |

### Domain Errors

Business rule outcomes — the system worked correctly. Returned as `Either.left` in the success channel so the Effect fiber succeeds and the OTEL span is not marked ERROR.

- **PreconditionViolationError**: A business rule rejected the command (e.g. "project is already archived"). Returned as a typed GraphQL union member (e.g. `ProjectArchivedError`).
- **OptimisticLockError**: Concurrent modification detected. The client should refresh its data and retry. Returned as `OptimisticLockError` union member.
- **ParseError**: Invalid input from the client. Returned as `BadInputError` union member.

### Handler Defects

Bugs in command handler code or event definitions. Converted to `Effect.die` (defects) — they indicate code that needs fixing, not runtime conditions the caller can act on.

- **CycleDetected**: The handler created a circular reference in the event DAG.
- **MissingCausalParent**: The handler referenced a non-existent parent event. This is a bug in the command definition because the input schema should effectfully parse IDs and validate they exist in the event store.
- **CommutativityViolationError**: The handler violated commutativity rules defined on events.
- **EventNotFoundError**: The handler references an event that doesn't exist.

### Infrastructure Errors

External system failures. Remain in the Effect error channel.

- **PersistedStorageError**: PostgreSQL unreachable or query failed.
- **ChainExecutionError**: Internal framework failure during event chain execution.

---

## OTEL Semantic Convention Alignment

Domain errors are analogous to HTTP 4xx — the server processed the request correctly and returned a well-formed rejection. The OTEL specs are explicit:

- **HTTP semantic conventions**: *"For HTTP status codes in the 4xx range span status MUST be left unset in case of SpanKind.SERVER"* ([source](https://opentelemetry.io/docs/specs/semconv/http/http-spans/))
- **Recording Errors**: *"Errors that were retried or handled (allowing an operation to complete gracefully) SHOULD NOT be recorded on spans or metrics that describe this operation"* ([source](https://opentelemetry.io/docs/specs/semconv/general/recording-errors/))
- **Span Status spec**: *"Generally, Instrumentation Libraries SHOULD NOT set the status code to Ok, unless explicitly configured to do so"* — the default should be UNSET ([source](https://opentelemetry.io/docs/specs/otel/trace/api/#set-status))

### The semantic mismatch between Effect and OTEL

- **Effect**: The error channel is for expected, typed errors (both domain and infrastructure). Defects (`Effect.die`) are for unexpected, unrecoverable failures.
- **OTEL**: Span ERROR status signals an infrastructure issue — something went wrong with the service. Not for expected business outcomes.

Effect's OTEL integration maps fiber failure → span ERROR, which conflates domain rejections with infrastructure failures. The fix: lift domain errors into `Either.left` in the success channel so the fiber succeeds and the span is not marked ERROR.

---

## Known Limitation: Span Status OK vs UNSET

The OTEL spec says domain error spans should have status **UNSET** (the default — "nothing went wrong, no opinion"), not **OK** (a strong assertion — "I as the developer explicitly validate this succeeded").

However, Effect's OTEL integration (`@effect/opentelemetry`) sets status `OK` on any fiber that succeeds (returns a value without failing). Since we lifted domain errors into `Either.left`, the fiber succeeds, and Effect marks the span `OK`.

We cannot control this in Effect 3.x — span status is set by Effect's OTEL layer based on fiber outcome. The practical impact is minimal: neither `OK` nor `UNSET` triggers `status = error` filters in TraceQL. The important fix is that domain errors are **not ERROR**.

The technically correct behavior would be for Effect's OTEL integration to leave spans as `UNSET` by default and only set `OK` when explicitly requested by the developer. This would require an upstream change in `@effect/opentelemetry`.

---

## GraphQL Schema Shape

Every mutation's result union includes:
- `{CommandName}Success` — with `latestSequenceNumber: Int!`
- Command-specific precondition error types (e.g. `ProjectArchivedError`, `ProjectNameNotUniqueError`)
- `OptimisticLockError` — shared across all mutations
- `BadInputError` — shared across all mutations

```graphql
union ArchiveProjectResult =
    ArchiveProjectSuccess
  | ProjectArchivedError
  | OptimisticLockError
  | BadInputError
```

All error types implement the `Error` interface with `message: String!`. Clients can query all errors generically via `... on Error { message }` or discriminate by `__typename`.

---

## Implementation

- `CommandDefinition.execute` returns `Effect<Either<SequenceNumber, CommandDomainError>, CommandInfrastructureError, EventStore>`
- `CommandDomainError = PreconditionViolationError | OptimisticLockError | ParseResult.ParseError`
- `CommandInfrastructureError = PersistedStorageError | ChainExecutionError`
- `CommandHandlerDefect = CycleDetected | MissingCausalParent | CommutativityViolationError | EventNotFoundError`
- Handler defects are caught via `Effect.catchTags` and converted to `Effect.die`
- Domain errors are caught via `Effect.catchTag` per type and returned as `Either.left`
- The write API's `handlers.ts` matches on `Either` and returns the appropriate GraphQL union member
- The wide event boundary captures domain errors via `WideEvent.failDomain`

---

**Last Updated**: 2026-07-16
