---
"graph-eventstore": minor
---

SQLite decodes stored payloads with the registry schema like the other stores (T24, contract rule 4): `payload` on a SQLite node is now the decoded value, so `revisePayload` upcasts run and `DateTime`, `Option` and similar fields have their decoded form (`encodedPayload` keeps the stored bytes). SQLite honours `onUndecodable` on `queryStream` and `subscribe`; without it, and on `getById`, a row that does not decode dies with `StoredPayloadUndecodable`, as on memory and Postgres. Every store classifies an unreadable row the same way: `UndecodableReason` gains `NEWER_REVISION` (a recorded payload revision newer than the registry's), beside `UNKNOWN_TAG` and `PAYLOAD`. A consumer that decoded SQLite payloads itself must stop doing so.
