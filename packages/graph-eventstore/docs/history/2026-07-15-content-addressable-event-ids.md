> **Historical document.** Copied on 2026-12-10 from the RouteLab monorepo (`docs/plans/2026-07-15-content-addressable-event-ids.md`), where this library grew, for the public graph-eventstore repository. It was written for RouteLab's transit-survey domain: event names, app and package paths, line references and commit hashes point at that private monorepo, not at this repository, and links to documents that were not copied are dead. Private details were removed; see `docs/README.md`.

# Content-Addressable Event IDs — Design Idea

**Status:** superseded by [2026-08-02-content-addressed-merkle-dag-design.md](2026-08-02-content-addressed-merkle-dag-design.md) — doc itself says "Considered and deferred"; later design exists

## Status: Considered and deferred

## Summary

We explored replacing UUIDv7 event IDs with content-addressable hashes (`hash(tag + payload + backlinks + occurredAt)`). Because backlinks are themselves hashes, this would make the event DAG an implicit Merkle DAG — every event's ID transitively covers its entire causal history.

## The Idea

```
eventId = hash(tag, payload, backlinks, occurredAt)
```

Since events are append-only and immutable, and all backlinks are fixed at creation time, the hash is permanently stable. No future event can change a past event's hash. This gives:

- **Implicit Merkle DAG**: tampering with any ancestor cascades hash changes up through all descendants
- **Deterministic IDs**: same content = same ID across stores, no coordination needed
- **Sync simplification**: comparing leaf event IDs verifies entire causal history
- **Natural deduplication**: `ON CONFLICT DO NOTHING` becomes a mathematically proven dedup

### Sync Impact

Events are immutable and append-only. Adding new child events never changes existing hashes. This means:

1. Two stores sharing an event ID are **guaranteed** to have identical content for that event and every ancestor transitively
2. Sync diffing reduces to comparing newest event IDs — no graph walking or checksum comparison needed
3. The sync protocol simplifies to "here are my event IDs since your last sync"

## Why We Deferred

The benefits are real but marginal for our architecture:

### UUIDv7 already works well
- Unique IDs without coordination — works for offline-first
- Chain-level dedup via `chainId` already handles sync idempotency
- `sequence_number` handles ordering
- Sync already works reliably

### Content-addressable IDs solve problems we don't have
- **Tamper-evidence**: valuable in trustless peer-to-peer systems (Git, IPFS, blockchains). RouteLab uses a trusted client-server architecture — the server is the authority. We trust our own stores.
- **Deterministic IDs across stores**: events are always created on one device and replicated to others. Two stores never independently create the same event — so deterministic ID derivation has no practical use case.
- **Content dedup**: duplicate events with identical content are essentially impossible in practice — different `occurredAt` timestamps at minimum.
- **Sync diffing**: the current sync protocol works. The Merkle property would make it theoretically elegant but doesn't solve a performance or correctness problem we actually face.

### The cost isn't zero
- Hash computation on every append (minor but nonzero)
- IDs become opaque blobs — lose UUIDv7's human-readable, time-sortable property (useful for debugging, log reading, manual DB queries)
- Migration of every `EventIdBrand`, test, projector, and log that references event IDs
- Three store implementations (Postgres, SQLite, Memory) all need updating

### Bottom line

Content-addressable IDs and Merkle DAGs shine in **trustless, distributed** systems where you need to verify data from untrusted sources. RouteLab is a **trusted client-server** system — the engineering effort doesn't justify the benefit.

## Revisit If

- We move to peer-to-peer sync (devices syncing directly without the server)
- We need cryptographic audit trails (regulatory/compliance requirement)
- We need efficient state comparison across many independent stores
- We encounter sync correctness issues that Merkle verification would prevent
