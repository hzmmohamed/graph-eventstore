---
"graph-eventstore": minor
---

A read returns plain data (T29, first half). `getById`, `query`, `subscribe`, a command's context and a query's sources give `StoredEvent<Reg, Tag>` (`StoredEventSingle` for one tag): `{ id, tag, payload, occurredAt, parents, ancestors, stored: { position, persistedAt } }`, with no effects, store or proxies on it, so it is assignable to a `Schema`-encodable struct. `LiveEventNode` and `LiveEventNodeSingle` are gone, with no alias.

Field mapping, from the old node to the new event:

| Old | New |
|---|---|
| `immediateBacklinkIds.k` (an id, or `Option` for an optional key) | `parents.k` (an id; an optional key is absent when not set) |
| `backlinks.k` (a ghost: `.id`, `.fetch`, `.narrow`, `.match`) | `parents.k` for the id; the lazy walk is opt-in from T29's second half (`withAncestors`) |
| `encodedBacklinks` | `parents` on the stored form (`query(…, { decode: false })`), the record as stored |
| `encodedPayload`, `rev` | the same fields on the stored form |
| `ancestorClosure` | `ancestors` |
| `persistedAt` | `stored.persistedAt`, the recorded time (`threat-model.md` §5) |
| `sequenceNumber` | `stored.position`, the store's opaque position (a read bound, like an append's position); the numeric view is the `Sequenced` capability's |
| `syncedAt` | removed (it was the append time on every store, B19) |

The stored form `EncodedEventNode` is `{ id, tag, encodedPayload, parents, occurredAt, ancestors, stored, rev? }` (`encodedBacklinks` → `parents`, `ancestorClosure` → `ancestors`, `sequenceNumber`/`persistedAt`/`syncedAt` → `stored`). A requirement's fact reader follows a parent by key: `facts.follow(event, "org")` and `facts.followOptional(event, "key")` replace `facts.follow(node.backlinks.org)`. An `addBacklink` `migrate` callback sees `event.parents` and `event.ancestors` in place of `immediateBacklinkIds` and `ancestorClosure`. `toLiveEventNode` and `decodeLiveEventNode` leave the `./postgres` and `./sqlite` entry points.
