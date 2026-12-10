> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-10-06-effectful-payload-decode-handoff.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Handoff: effectful payload decode across the event stores

**Status:** accepted — interim fix shipped; typed version not started
**Written:** 2026-10-06, after a production incident.
**For:** a later session implementing the typed-error version.

## Why

Every store builds `LiveEventNode`s with `Schema.decodeUnknownSync(registry.events[tag].payload)(stored)`. When a stored payload no longer satisfies the registry, which is always a release defect (a schema edited in place where it needed `revisePayload`), the decode **throws**. The read fails with a bare `ParseError` defect:

- It is untyped, so no caller is forced to handle it.
- Screens that read through atoms swallow it. In the observer, My Assignments rendered the item with "…" as its title.
- Nothing logs it. The exported app logs looked normal; only the dev-build probe banner showed `ParseError`.

The incident: `80fd5bd9f` replaced `confirmationStatus` with a required `formality` on `TerminalDocumented` and `AgencyDocumented` in place. Production held 18 terminals and 5 agencies in the old shape, and every reader of them failed. It was fixed by `dcf7ca83f`, which turned both changes into revisions with an upcast.

## Interim fix (in place)

Only for the KV store (mobile), in `packages/graph-eventstore/src/GraphEventStoreClientKV.ts`:

- `toLiveEventNode` decodes with `decodeUnknownEither`. On failure it calls `KVStoreOptions.onUndecodablePayload` and then **throws** `StoredPayloadUndecodable { eventId, tag, detail }` (defined in `GraphEventStoreClient.ts`). That is a named defect instead of a bare `ParseError`.
- The observer passes `reportUnreadablePayload` (`apps/observer/core/session/unreadable-data.ts`). It logs once per event id at error level and sets `unreadableDataAtom`. `components/UnreadableDataBanner.tsx` then shows a persistent "needs support" banner with Send report.

This is a hook plus a thrown defect. The target is a typed failure.

## Target

Payload decoding is **effectful** (`Schema.decodeUnknown`) in every store that decodes. A failure travels in the **typed error channel** as `StoredPayloadUndecodable`. There is no `orDie` and no `die`; that is the user's standing rule, see memory `feedback_no_never_error_cast`.

### The store side

The decode sites to convert:

| Store | Where | Notes |
|---|---|---|
| KV (mobile) | `GraphEventStoreClientKV.ts` `toLiveEventNode` (interim hook) | Called from `Stream.filterMap` in `queryStream` and from `toNode` in `subscribe`; those become `Stream.mapEffect`/`filterMapEffect` |
| Postgres | `GraphEventStoreClientPostgres.ts` node builder around line 2494 | Server: projectors, gql-api, sync server |
| Memory | `GraphEventStoreClientMemory.ts` around line 188 | Tests, training |
| SQLite | none | It does not decode (carries the raw payload, see the `revisePayload` doc). Leave it alone, but note it in the interface doc |

Then the interface. In `GraphEventStoreClient.ts`, add `StoredPayloadUndecodable` to the error channel of every read that materializes nodes:

- `queryStream` and `subscribe`, on the stream's error type (not only the outer Effect's).
- `getById`, alongside `EventNotFoundError | PersistedStorageError`.
- Ghost backlink `fetch` in `GraphNode.ts` (`readonly fetch: Effect.Effect<…>` around line 84). Its node is built by the same builder.
- The `EventStoreReader` projections in each store's layer factory.

Not affected:
- `queryCount`, which counts index entries and decodes nothing.
- Push and replication paths, which send `encodedPayload` (raw stored bytes) and must keep doing so; see the content-address audit in `SyncServer.ts`.

Remove `onUndecodablePayload` from `KVStoreOptions` once the typed channel carries it.

### Callers

About 78 files call `queryStream`, `getById` or `subscribe`. Most propagate errors and only widen. These are the ones that need a decision:

- **Exhaustive `catchTags` or declared error types**, which won't compile until they handle the new error. `npx tsc` finds them.
- **Observer (`apps/observer`)**: handle it at the boundaries that used to swallow it. Atoms built with `sessionEventStoreRuntime.atom`/`subscribable`, `Result.builder` sites and live projectors (`core/projector/`) should:
  - log it,
  - report it to the app-wide state (keep `unreadableDataAtom` and the banner; feed them from the typed failure instead of the store hook),
  - and render an explicit "can't show this" state rather than an empty title.

  Consider one helper (e.g. `catchUndecodable`) so every boundary does the same thing.
- **projectors-runner**: an undecodable event must not be skipped silently. Fail the projector loudly with the event id and tag, so the release gets fixed and data is never quietly dropped.
- **gql-api write path** (commands reading prior events): fail the command with a clear error, never a 500 with a bare `ParseError`.
- **SyncServer**: serving already uses `encodedPayload`. Check that the code that builds `ServedNode` doesn't force a decode it doesn't need.

### Tests

- One store-level test per store (Memory, KV, Postgres if the harness exists): insert a raw row whose payload fails the registry, then assert that `queryStream`, `getById` and a ghost `fetch` fail with `StoredPayloadUndecodable` carrying the right `eventId`/`tag`.
- One that a revised event in the old shape still decodes through the upcast (guards against regressing `revisePayload`).
- Use `@effect/vitest` (`it.effect`), per memory `feedback_effect_vitest`.

### Done when

- No `decodeUnknownSync` remains on stored payloads in any store.
- `StoredPayloadUndecodable` appears in the read methods' types, and every app and package typechecks against them. The current baselines have pre-existing errors: `packages/commands` 44 and `apps/react-tanstarter` 32 as of 2026-10-06. Don't add to them.
- The observer still shows the banner and logs once per event, now fed from the typed failure. The KV hook is gone.
- projectors-runner stops with a named error on an undecodable event.

### Related

- `packages/graph-eventstore/src/EventRegistry.ts` `revisePayload` doc: how revisions decode and why `encodedPayload` is what gets re-hashed or transmitted.
- `infra/repairs/2026-10-06-fractional-occurred-at/`: the same day's id-integrity incident and its repair kit.
