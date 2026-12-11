---
"graph-eventstore": minor
---

Replication is shared by the three stores (T19, first half). `insertReplicatedEvent` now re-hashes the event and refuses content that does not hash to its id (`ContentAddressMismatch`) and a tag the registry does not declare (the new `UnregisteredEventTag`, catalogued as 400, sync `refused`), then checks parents as before, all before its "already held" shortcut; `replicateFromRemote` fails with the same errors. The Postgres store implements `replicateFromRemote` instead of dying. API budget 517 (+1, `UnregisteredEventTag`).
