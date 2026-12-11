---
"graph-eventstore-testing": minor
---

The rule lock and `require` (V09). `graph-eventstore-testing/laws` gains `Lock`: a lock file per model holds each rule's name, kind, query, tag-level footprint, merge class (its `merge` declaration and its classification under merge) and the source text of `holds`; `Lock.compare` fails on a missing rule, a changed kind, a narrower footprint, a changed class or changed text, and reports a new rule or a wider footprint as stale. `Verify.model(model, { lock: path })` checks the model against its lock under *Checked*, naming the rule; `UPDATE_VERIFY_LOCK=1` rewrites the lock and is refused when `CI` or `ALCHEMY_PHASE` is set; `ModelReport.lock.hash` (`Lock.hash`, a SHA-256) is the lock's hash for `Graph.gate`. `require: { byConstruction, underMerge }` fails the run when a named query is not order-independent by construction or a named rule does not hold under merge.
