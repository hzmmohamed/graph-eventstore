---
"graph-eventstore": minor
---

Ghosts are opt-in (T29, second half). `withAncestors(registry, event)` returns the event with `backlinks`, the lazy typed walk over its parents: `backlinks.x.fetch`, `.id` and `.backlinks` on every ancestor, `narrow(tag)` and `match(cases)` on a union parent, and an optional key as `Effect<Option<GhostNode>>`. Building it reads nothing; each step reads the store through `EventStoreReader`, the only part of an event that needs it. New exports: `withAncestors`, `WithAncestors`, `Ancestors`, `GhostNode`, `AncestorError`.

The walk is stricter than the old ghost backlinks (B26): `backlinks` holds exactly the keys the event's tag declares (on a union ghost, the keys every member declares), so an unknown key is `undefined` and a type error; every fetch checks the event it read carries a tag the backlink declares, failing `EventTagMismatchError` (its `expectedTag` the declared tags joined by `" | "`); and every step's error type is `AncestorError` (`PersistedStorageError | EventNotFoundError | EventTagMismatchError`), so an ancestor missing from the store is a typed `EventNotFoundError` at any depth.

**Migrating:** a walk that started from an event's ghost backlinks, `event.backlinks.parent.fetch` before 0.1, is now `withAncestors(registry, event).backlinks.parent.fetch`; projector handlers receive the plain event and call `withAncestors` themselves when they walk.
