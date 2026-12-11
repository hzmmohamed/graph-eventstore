---
"graph-eventstore": patch
---

SQLite: reads, counts and conflict checks evaluate a filter expression leaf by leaf (T23, SQLite half). An `or` of leaves with different payload predicates or `tracesTo` lineage selects each leaf's events (B2, B38); a context that pinned nothing conflicts with nothing (B4); a conflict check honours a leaf's `occurredAt` window (B39); a role path (`{ ids, via }`) matches only events that reach the ancestor through it. The store migrates to layout 4 on start: a `backlink_paths` column, back-filled for existing rows.
