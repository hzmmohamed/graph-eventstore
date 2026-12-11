---
"graph-eventstore": minor
"graph-eventstore-api": minor
---

`Api` (U01, first half), in the new package `graph-eventstore-api`: `Api.make({ registry, commands, queries }, { expose: { commands, queries } })` exposes only the commands and queries it names (none by default, DR-10). The `Api` carries an Effect `RpcGroup` with one procedure per exposed command (encoded input in; ids, position and reply out) and query (parameters in; answer and frontier out), and the `handlers` layer that runs them against the store; `Api.layerHttp` mounts the group on a host's `HttpRouter` and `Api.toWebHandler` serves it as one `fetch`. A refusal travels as its error catalogue tag: `RequirementFailed` (its `errorTypeName` typed by the command's declared refusals, `Refusal<E>`), the new `InvalidInput` (400) and `ConflictRetryExhausted` (409, retryable), `ChainExecutionError` and `PersistedStorageError`; `httpStatusOf` reads a tag's status from the catalogue. `ErrorCatalogue` gains `ConflictRetryExhausted` and `InvalidInput`.
