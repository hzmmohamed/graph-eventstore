import type { JsonLogicRule } from "./jsonlogic-types.js"

/**
 * A JSON Logic rule this package cannot evaluate or compile: an operator
 * outside {@link SUPPORTED_OPERATORS}, an operand of the wrong shape, or a
 * field path the payload schema does not declare. Raised when a rule is
 * validated (`validateJsonLogic`, which a filter runs when it is built) and
 * by the SQL compilers and the evaluator.
 *
 * It extends `Error`, so a thrown one carries a stack and prints its message.
 */
export class JsonLogicError extends Error {
	readonly _tag = "JsonLogicError"
	override readonly name = "JsonLogicError"
	constructor(
		message: string,
		/** The (sub)rule that was refused. */
		readonly rule: JsonLogicRule
	) {
		super(message)
	}
}
