---
"graph-eventstore": minor
---

The registry no longer imports the store (T17). Removed, with no deprecated delegate: `registry.eventId(tag)` (use `eventIdSchema(registry, tag)`) and `registry.liveEventNode(tag)` (use `liveEventNodeSchema(registry, tag)`); both new functions are exported from the package entry and need `EventStoreReader` in context to decode. A missing id is "not found", the wrong tag names the event's tag, and a storage failure is a defect carrying the store's error instead of "does not exist". `ensureEmittable`, `CommutativityRule`, `PathStep`, `PathBuilder`, `TypedCommutativityRule` and `AnyTypedCommutativityRule` keep their names and entry; only their source modules moved (`AppendChecks.ts`, `CommutativityPath.ts`).
