# Domains and vocabulary

Decided by the owner on 2026-12-11, from the open questions in
`docs/architecture/composable-registries.md` (section 11) and the naming
question in `docs/architecture/dynamic-placement.md`.

1. **The registry's `group` field is renamed `domain`.** It is a plain label
   (todo T11) that drives the generated domain map (R01) and the domain lint
   (R02). Renamed before publishing, while it is free.
2. **Modules do not hide tags.** If domain modules land (R06), every tag a
   module defines can be imported by another. Unwanted cross-domain use is
   flagged by a `surface` lint rule against a checked-in baseline, not by an
   `internal` mark at the type level; a hidden tag is a boundary that resists
   moving.
3. **The module graph is acyclic, as a hard rule.** Imports are values, so a
   cycle cannot be typed. Cross-module links by tag name only are not offered,
   because they lose typed backlink paths and lineage across the link. Cycles
   in an existing registry (RouteLab has one, across seven groups, closed by
   eight backlinks) are resolved by placing those events deliberately when
   modules are adopted.
4. **Command "invariants" are called "requirements".** The builder already
   says `.require` and `requirements`. "Rule" stays reserved for the verified
   statements of wave 7 (V-todos). The rename joins the command-surface todos.

The remaining open question, how RouteLab's `DataCollection` group should be
modelled, is a RouteLab modelling question and stays with the domain map.
