/**
 * Alchemy's verification of the same model, type-checked here and not run.
 *
 * `Verify.model` proves the aggregates' rules with the Z3 solver and searches the model's sequences with it;
 * `@alchemy.run/domain` loads `z3-solver` when it runs. This repository installs Alchemy's domain package
 * without the solver (DR-16 approves the package; the solver waits for V10, DR-64), so the call below is
 * checked against Alchemy's types and its report is not reproduced. Run it in a project that has the solver,
 * under Node, with `NodeServices.layer` from `@effect/platform-node` provided.
 */
import * as Verify from "@alchemy.run/domain/Verify"
import { Story } from "@alchemy.run/domain/Story"

import { Library, LibraryApi } from "./Library.ts"

// #region verify
export const verifyLibrary = Verify.model(Library, {
	apis: [LibraryApi],
	story: Story.make(Library, {}),
	depth: 2,
	instances: 2,
	require: { proved: ["Book.ALoanIsNeverTakenOver"] },
})
// #endregion verify
