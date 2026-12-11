---
"graph-eventstore-testing": minor
---

`Verify.model(model, options)` (V08, first half): one call composes the laws over a model (the rules on one store over every explored history, each query's order-independence, the store laws on each store of `stores`, the rules under merge, seeded walks) and returns the report of §3.5 with its sections *By construction*, *Checked*, *Under merge*, *Reached*, *Sampled*, *Left out*, *Assumed* and *Not done*, as text and as a machine-readable `Report.Summary` (a `Schema` value). A pass means the whole check was done; the run fails with `VerifyFailed` otherwise, and a search cut short at its budget fails unless `allow: { truncated: true }`. `graph-eventstore-testing/laws` gains `Report`.
