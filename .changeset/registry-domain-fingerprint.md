---
"graph-eventstore": minor
---

Registry: `group` is renamed `domain`, an optional label on `.add`; `defineGroups`, `GroupMetadata`, `groups` and the registry's first type parameter are removed (`EventRegistry<Events>`), with no alias. New `Registry.fingerprint(registry)`, an order-independent hash over each tag's name, current payload revision, backlinks and deprecation. `WritePayloadSchema`, `PathTerminal`, `AnyPathTerminal`, `RuleFn`, `CommutesOption`, `DeprecationInfo`, `deprecationOf`, `createPathBuilder`, `extractPathSteps` and `tagsReaching` are no longer exported from the package entry.
