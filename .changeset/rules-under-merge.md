---
"graph-eventstore": minor
---

Rules under merge (V07, second half): a command's metadata takes `offline?: boolean` (`Command.make(name, { offline: true })`): whether the command may be decided on a replica that cannot reach the others. A rule's `merge: "required" | "coordinated"` is now read by the under-merge check, which classifies each always and stable rule as holding under merge or needing coordination, with a two-branch counterexample, and fails only when the classification contradicts the declarations (a `required` rule broken under merge, or a `coordinated` rule broken by commands all marked `offline: true`). The check itself is internal (`laws/Replicas.ts`) until `Verify.model` (V08).
