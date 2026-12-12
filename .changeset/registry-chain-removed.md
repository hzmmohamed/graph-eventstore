---
"graph-eventstore": minor
---

`Registry.define` is the only way to write a registry (AE02, DR-65, DR-66). `EventRegistry` (the class, its `.add` chain and `.seal()`) is no longer exported from any entry point; `define` builds through it internally. The `identity` option and the `seal()` identity lint are gone with it: `oneFactPer`'s type refuses `"content"` (or `"content-per-run"`) without an `actor`, and `define` still refuses, when it runs and after each evolution method, a tag whose payload has a personal field under plain `"content"`. Refusal messages name `Registry.define` (or the evolution method) instead of `EventRegistry`. A registry assembled from another's events (a domain's slice of a model's registry) is a plain `{ events }` object, which every function taking a `SealedEventRegistry` accepts.
