---
"graph-eventstore": minor
---

The reader and writer are derived from one store instance (T20, fixes B9). `EventStoreReader`'s and `EventStoreWriter`'s shapes are now `Pick`s of `EventStore`'s, so `EventStoreReader.getPendingChains` takes the same `scope` and `options` as the store's. New `readerOf(store)` and `writerOf(store)` give a store instance's reader and writer views (its own functions). Each store layer builds one instance and provides all three services from it, so a reader hears what the writer appends.

**Removed** (no aliases):

- `InMemoryReaderLayer`, `InMemoryWriterLayer` (`graph-eventstore/memory`): use `InMemoryStoreLayer`, which provides `EventStoreReader` and `EventStoreWriter` too.
- `SqliteReaderLayerWith`, `SqliteWriterLayerWith`, `SqliteStoreLayer` (`graph-eventstore/sqlite`): use `SqliteStoreLayerWith` (the same body as `SqliteStoreLayer`), which provides all three.

`PostgresReaderLayer` and `PostgresWriterLayer` stay: each builds its own instance over the shared database, and the conformance suite checks that the reader reads and hears what the writer appends.
