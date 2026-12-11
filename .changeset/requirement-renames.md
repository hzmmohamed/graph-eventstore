---
"graph-eventstore": minor
---

"Requirement" replaces "precondition" and "invariant" everywhere (T35, second half; DR-C). No behaviour changes and no aliases are kept. Renamed:

| Old | New |
|---|---|
| `src/DomainPrecondition.ts` | `src/Requirement.ts`, exported as the `Requirement` namespace |
| `commands.definePrecondition(metadata)` | `Requirement.make(commands, metadata)` |
| `PreconditionBuilder` | `Requirement.Builder` |
| `PreconditionViolated` (tag `"PreconditionViolated"`) | `Requirement.Refused` (tag `"RequirementRefused"`) |
| `PreconditionOutcome` | `Requirement.Outcome` |
| `PreconditionViolationError` (tag `"PreconditionViolationError"`) | `RequirementFailed` (tag `"RequirementFailed"`) |
| `PreconditionViolationError.preconditionName` | `RequirementFailed.requirementName` |
| `PreconditionViolation` (and its `preconditionName`) | `RequirementViolation` (`requirementName`) |
| `PreconditionErrorInfo` | `RequirementErrorInfo` |
| `CommandDefinition.preconditionErrors` | `CommandDefinition.requirementErrors` |
| `PreconditionMetadata` | `RequirementMetadata` |
| `PreconditionDescription` | `RequirementDescription` |
| `BoundPrecondition`, `AnyBoundPrecondition` | `BoundRequirement`, `AnyBoundRequirement` |
| a handler's `filterResults.preconditions` | `filterResults.requirements` |
| span attributes `command.precondition_count`, `command.preconditions`, `command.preconditions_validated`, `command.precondition_error`, `command.precondition_message` | `command.requirement_count`, `command.requirements`, `command.requirements_validated`, `command.requirement_error`, `command.requirement_message` |
| span outcome `command.outcome: "precondition_rejected"` | `"requirement_failed"` |

Removed: `PreconditionViolationError.description` and `.context`, which nothing set; `RequirementFailed` has neither.

**Migrating:** `cmdRegistry.definePrecondition({ … })` becomes `Requirement.make(cmdRegistry, { … })` (`import { Requirement } from "graph-eventstore"`); `new PreconditionViolated({ … })` becomes `new Requirement.Refused({ … })`; `Effect.catchTag("PreconditionViolationError", …)` and `_tag === "PreconditionViolationError"` use `"RequirementFailed"`.
