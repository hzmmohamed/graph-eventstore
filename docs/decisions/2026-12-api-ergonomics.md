# API ergonomics

Decided by the owner on 2026-12-12, from the nine questions of the API ergonomics study,
[`docs/architecture/api-ergonomics.md`](../architecture/api-ergonomics.md) §9. The owner accepted every
recommendation as written. Each decision below names the study section it rests on; the study, its sketch layer
([`api-ergonomics/`](../architecture/api-ergonomics/README.md)) and its measurements are the reasoning, this file is
the outcome.

The decisions are carried out by the todos AE01–AE11 of milestone 0.1 (pull requests PR100–PR112 in
[`../plans/threads/0.1/`](../plans/threads/0.1/README.md)) and AE12–AE14 after it
([`../plans/2026-12-11-rebuild-plan.md`](../plans/2026-12-11-rebuild-plan.md)).

| Id | Decision | Study | Carried out by |
|---|---|---|---|
| DR-65 | **The registry is one literal grouped by domain**: `Registry.define({ Org: { DepotOpened: { … } } })` (direction C). The domain is where the event is written; there is no `.add` chain and no `.seal()`; evolution (`revisePayload`, `addBacklink`, `deprecate`) and path agreements follow the literal as methods on its result; a backlink cycle is refused when `define` runs | §2.3, §2.5, §5.1 | AE02 (PR101, PR102) |
| DR-66 | **The identity slot is named `oneFactPer` and is required on every tag**: `oneFactPer: ["ref"]`, `"occurrence"`, `"content"` (only with an `actor` backlink), `"content-per-run"`. Its keys are checked in the type, so the `seal()` identity lint goes. "Identity mode" stays the spec's term for the concept (`docs/spec/event-id.md`), which gains one sentence naming the slot | §2.4 | AE02 (PR101, PR102) |
| DR-67 | **Commands derived from a fact**: `Command.record(tag, { offline, description?, requires? })`. The command is named by the event's tag (no invented verb); its input is the event's payload fields and required backlinks in one flat record; it lives under `/commands` and is an ordinary MCP tool, with no separate group for facts. The registry refuses a tag whose payload field and backlink share a name | §3 | AE02 (the clash refusal, PR101), AE06 (PR107) |
| DR-68 | **One definition object replaces the command builder chain before 0.1**: `Command.make(name, { description, offline, input, requires, emits, handle })`. There is no second way: `withInput`, `emits`, `require`, `handler`, `handlerEffect`, `uses` and `build` leave the public surface | §1.2, §5.2, §9 item 4 | AE05 (PR105, PR106) |
| DR-69 | **A requirement is bound by a function of the input**: `requires: (input) => [R.for({ … })]`. The library calls it once with a stand-in input to read the requirement names (the Api's refusals, `Verify`'s outcomes) and refuses at run time a list that differs from it: the list is the same for every input, only the parameters differ | §1.3 | AE04 (`.for`, PR104), AE05 (PR105) |
| DR-70 | **Renames that follow the vocabulary, in 0.1**: a rule's `merge: "required" \| "coordinated"` becomes `underMerge: "holds" \| "needsCoordination"`; `commutes` and `addRules` become `agree` (`(path, same) => …`), and the commutativity names (`CommutativityViolationError`, `CommutativityRule`, …) follow as path agreements (`PathAgreementViolated`); `Model.make` takes `events:` instead of `registry:`; the stores are made by `Memory.layer`, `Postgres.layer` and `Sqlite.layer`. No aliases are kept (DR-15) | §1.5, §1.6, §6 rows 5 and 10 | AE07 (PR108), AE09 (PR110) |
| DR-71 | **The root entry point holds what a model author uses** (about 40 names); the store contract moves to `graph-eventstore/store`; `graph-eventstore/memory` and `graph-eventstore/internal` stay. The API report budget is lowered to match | §5.5 | AE10 (PR111) |
| DR-72 | **Timing: the batch AE02–AE11 lands before the getting-started guide and the template** (PR98, PR99), which now depend on its last pull requests. AE01 (the type-cost benchmark repaired) comes first, so the batch is measured on the realistic model | §7, §9 item 8 | PR98, PR99 depend on PR111 and PR112 |
| DR-73 | **Zooming in has two levels**: backlinks in the registry, requirements in the command. `{ answers }` in a handler ships after 0.1 (AE12); a backlink required of new events and absent on old ones gets a design note in 0.2, with `rev` (DR-04) and the skew rules (DR-20), before it is built (AE13) | §4 | AE12, AE13 (later todos, not 0.1) |

## What the decisions leave to the briefs

The study names details it did not sketch; the pull-request briefs give each a default, so no thread needs the
owner for them:

- **Optional backlinks in the literal** are written `optional("Tag")` (study §2.3); a union backlink is a list of
  tags, as today.
- **Path-free lineage** is written `.tracesTo(id, { anyRole: "Tag" })` (study §1.4, DR-06).
- **The filter leaf's data field** `tracesTo` is renamed `lineage`, so a `.tracesTo(…)` method cannot shadow it
  (study §1.4, the bug the sketch found).
- **A result's ids**: `ids` (by the name given in the chain), `all` (in chain order) and `appended` (those this
  call stored), on the wire too (study §6 row 2).
- **Running a command** from code is `Commands.run(command, input)`, which succeeds with what was appended and
  fails with the typed refusal; `execute` stays for the Api, which wants the refusal as a value (study §6 row 1).
- **`Verify`'s named budgets and separate checks** (study §5.4, P13) are AE14, after 0.1; nothing in 0.1 changes
  `Verify.model`'s options except the rule field's rename.
