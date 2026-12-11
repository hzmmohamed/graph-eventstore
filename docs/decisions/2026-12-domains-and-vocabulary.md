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

## Vocabulary (review round 1, 2026-12-11)

One word per concept, used in every document, todo and identifier. Adopted from review round 1 (reviewer A's
table, `docs/reviews/round-1/A-consistency.md`), extended with the words the owner's round-1 decisions introduced
(`docs/decisions/2026-12-review-round-1.md`). A word in the right-hand column is retired in that sense; a document
that still uses it is out of date.

| Term | Meaning | Instead of (retired) |
|---|---|---|
| **domain** | The registry label for a tag (was `group`). Definition time only; never read at run time | `group` (item 1 above) |
| **requirement** | A domain rule a command checks when it decides, whoever the actor is (`.require`, `Requirement.make`) | "invariant" and "precondition" for commands |
| **permission**, **policy** | Authorization: who may act or read. `Access.policy`, checked as its own stage at command time | `Authz.byCone`, "sync authorize" |
| **relation** | An authorization relation: a grant tag with an **object** leg (what the grant is about) and a **holder** leg | "anchor" for the object leg |
| **standing** | The set of objects an actor holds grants on, computed, never stored | "grant set" |
| **authentication** | Establishing who is acting (`Authenticated` → `Actor`) | — |
| **actor** | The request's value, shape of `authentication.md` §2.2 (`actor.authentication.strength` is an enum) | `CurrentActor`, `actor.strength.level` |
| **authoring class** | Per tag: who may author it on a device. `device` (observations, request events, acts within the author's standing) or `hub` (grants, admin acts, anything that changes authority). Default `hub` | — |
| **receive gate** | The hub's check of what a device may *receive* | "sync gate" in the sense of re-authorizing |
| **admission** | The hub's check on a synced chain: authenticated author, the tag's authoring class, standing for device acts, size budgets. Never the full policy | "re-authorize on receipt" |
| **request event** | An offline act that needs approval, recorded as "someone asked" (`…Requested`); a later authorized command decides it | sync-time re-authorization |
| **rule** | A statement over all reachable histories, verified (`Rule.always`, `Rule.stable`, `Rule.sometimes`, "under merge") | R1–R7 numbers; "commutativity rule" |
| **law** | A property the library guarantees and tests (store, placement, access laws), named `law:<area>-<n>` | A1–A9, L1–L15 |
| **path agreement** | The append-time check that two backlink paths reach the same event (today `commutes`) | "commutativity rule" |
| **filter**, **leaf** | A filter expression; a leaf is one tag set plus its narrowing (contract rule 3) | "leaf" for tags |
| **role path** | The backlink path a `tracesTo` leaf follows (`via`); path-free lineage is written `anyRole` | — |
| **terminal tag** | A tag nothing backlinks. Derived from the registry, never declared | `traits.leaf` |
| **free tag** | A tag no command pins. Derived from footprints | `contexts: "never"`, "write class", "lane" |
| **negating event** | An event whose presence turns a check from allow to refuse (a revocation, a return, a resolution). Derived; never pruned while its target is held | — |
| **conflict key**, **anchor** | `(tag, role path, ancestor id)`; the anchor is the id | — |
| **family** | All keys of one anchor; placement's unit of ownership | scope |
| **cone** | The events tracing to an id: a read or sync selection, with no authority | scope, scope root |
| **unit** | One store instance (a database, a file, an object, a phone) | scope object, scope store |
| **horizon** | A tag where a copy's ancestor bodies stop; the one placement declaration in the registry | — |
| **stub**, **known id** | What a copy holds past a horizon. A stub is a direct parent's id, tag, ancestor-closure ids and backlink paths (enough to accept a child under it), and may carry the stored payload so it can be re-hashed; a known id is an ancestor's id and tag (contract rule 1′, amended 2026-12-11) | — |
| **authoring store**, **copy** | A store where commands append (rule 1) versus a replica cut at horizons (rule 1′) | — |
| **footprint** | A command's keys and reach (P03 with P19) | V06's tag-level footprint |
| **position** | Opaque, store-issued; its shape is decided in `docs/architecture/queries.md` §4 | sequence number in the core |
| **frontier** | What an answer or a replica is up to: a set of positions per source (`queries.md` §4) | `Frontier` capability, "safe frontier" (now `head`) |
| **commit token** | What a command returns so a later read includes its events | "sequence number to wait for" |
| **storage class** | A per-tag physical layout policy inside a store | — |
| **columnar batch** | A storage class's wire unit (no ids, a digest of ids) | "frame" for that unit |
| **frame** | One feed-protocol message (`Data`, `Have`, `Seal`, …) | — |
| **retain** | Retention words for classes and blobs: `retain: { hot, then: "archive" \| "cold" \| "delete" }`, `device: { retain: "<duration>" \| "until-held-upstream" \| "pinned" }` | `keep`, `keepSynced` |
| **clusterBy** | The backlink a storage class clusters rows by | storage "anchor" |
| **personal field** | A payload field declared `Personal.field`; it enters the id as a salted **commitment**, its value lives in the **sidecar** encrypted per **subject** (`docs/spec/event-id.md`, `docs/architecture/personal-data.md`) | "shreddable field" |
| **erasure** | Destroying a subject's key, so its personal values can no longer be read anywhere; no id changes | "deleting personal data" |
| **identity mode** | Per tag: `content` (equal content is the same fact) or `occurrence` (each recording is distinct; a nonce is added) | — |
| **id format** | The written, versioned rule that turns an event into its id (`docs/spec/event-id.md`) | "what `EventHash.ts` does" |
| **milestone** | A published release: 0.1, 0.2, 0.3, 0.4, then later (`docs/plans/2026-12-11-rebuild-plan.md`) | wave (as a unit of release) |

## Ids for numbered things

Only todos carry an uppercase prefix and two digits (`T27`, `SC03`, `Q02`). Everything else numbered gets a
namespace word or a different shape, so an id never means two things. Exceptions, because no todo family uses
their prefixes (review round 2, R2A-14): the authorization catalogue `AC01`–`AC34`, decision ids `DR-…`,
placement's open questions `O1`–`O15`, and the round-2 PR rows `PR01`–`PR…` of the plan's 0.1 sequence. The renames applied on 2026-12-11:

| Before | Now | Where |
|---|---|---|
| storage-class todos S00–S11 | **SC00–SC11** | `storage-classes.md` |
| surface todos S01–S03 | **U01–U03** | the plan, `target-api.md`, the Alchemy comparison |
| deployment spikes S1–S8 | **spike-1 … spike-8** (spike-1 closed by P19, spike-2 by P04) | `deployment-design-space.md` |
| blob todos B01–B16 | **BL01–BL16** (bug ids `B1`–`B37` stay as they are) | `blob-storage.md` |
| blob owner questions Q1–Q6 | **BQ1–BQ6** | `blob-storage.md` |
| authorization check catalogue C01–C34 | **AC01–AC34** | `authorization.md` |
| authorization reachability questions Q1–Q12 | **RQ1–RQ12** | `authorization.md` §4 |
| access laws A1–A9 | **law:access-1 … 9** | `authorization.md` |
| placement laws L1–L15 | **law:placement-1 … 15** | `dynamic-placement.md` |
| placement experiments E1–E10 | **exp-1 … exp-10** | `dynamic-placement.md` |
| deployment topologies T1–T8, T1b | **topo-1 … topo-8, topo-1b** | `deployment-design-space.md` |
| deployment decisions D1–D8 | **DS-1 … DS-8** | `deployment-design-space.md` |
| rule kinds R1–R7 | names: **always** (was "invariant"), **stable**, **sometimes**, **under merge**, **order-independence**, **convergence**, **contract** | the Alchemy comparison, V-todos |

The rule kind once called "invariant" is now `Rule.always`, so "invariant" has no meaning left in the library
(T35's check that `grep -ri invariant` finds nothing holds with no exception).
