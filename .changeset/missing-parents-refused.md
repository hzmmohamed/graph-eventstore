---
"graph-eventstore": minor
---

Every store refuses an append whose backlink names an event that is neither stored nor earlier in the same chain, with `MissingCausalParent` (contract rule 1, T18, B1). The memory and Postgres stores used to store such an event with a shortened ancestor closure, and SQLite failed with `ChainExecutionError`. `MissingCausalParent` now also names the event's `tag` and the `backlink` key that points at the missing parent (`id`); both are optional fields. Data written with a missing parent (RouteLab has some in production) is now refused on re-append: this is intended; sync code that receives children before their parents parks them outside the store's append.

The Postgres `append` takes fewer round trips: the advisory lock goes out with its first read, and the insert, its pending sync rows (now a CTE of the insert) and the `MAX(sequence_number)` read go out as one `sql.batch` — 3 round trips instead of 6 for a chain with no external parent, 4 instead of 7 with a stored parent read, 5 instead of 8 validated against a context.
