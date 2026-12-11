/**
 * How a rule's `forEach` id becomes its query's parameters (V06): shared by
 * `Model.make`'s static check and graph-eventstore-testing's `laws/Rules.ts`. Not part of the public
 * surface.
 */
import type { AnyRule } from "./Rule.js"

/** The parameter field a rule's `forEach` id fills, or why none could be chosen. */
export type Binding =
	| { readonly _tag: "None" }
	| { readonly _tag: "Field"; readonly field: string }
	| { readonly _tag: "Unbound"; readonly reason: string }

/**
 * `None` without `forEach`; otherwise `param`, or the query's only parameter
 * field when `param` is absent.
 */
export const bindingOf = (rule: AnyRule): Binding => {
	if (rule.forEach === undefined) return { _tag: "None" }
	const fields = Object.keys((rule.over.params as { readonly fields?: Record<string, unknown> }).fields ?? {})
	if (rule.param !== undefined)
		return fields.includes(rule.param)
			? { _tag: "Field", field: rule.param }
			: { _tag: "Unbound", reason: `its query "${rule.over.name}" has no parameter "${rule.param}"` }
	return fields.length === 1
		? { _tag: "Field", field: fields[0]! }
		: {
				_tag: "Unbound",
				reason: `its query "${rule.over.name}" has ${fields.length} parameters: name the one forEach fills with \`param\``,
			}
}

/** The query's parameters for one `forEach` id, or `{}` without `forEach`. */
export const paramsFor = (rule: AnyRule, id: string | undefined): unknown => {
	const binding = bindingOf(rule)
	return binding._tag === "Field" && id !== undefined ? { [binding.field]: id } : {}
}
