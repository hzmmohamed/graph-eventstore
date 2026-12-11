---
"graph-eventstore": minor
---

A command's `execute` returns what it created (T32): it succeeds with `CommandSuccess` — `{ ids, namedIds, insertedIds, position, reply }` — instead of the last sequence number; `namedIds` is typed by the handler's chain. `position` is a `Sequenced` value (new) wrapping the append's `lastSequenceNumber` until opaque positions replace it (T27a). `.reply(schema)` (new) declares a typed reply: the handler returns `{ chain, reply }` and `CommandDefinition` carries `replySchema`. A handler whose chain appends a tag outside `.emits([...])` no longer compiles, and at run time such a chain dies with `UndeclaredEventEmitted` (new) before anything is appended. `CommandMetadata.version` is optional.
