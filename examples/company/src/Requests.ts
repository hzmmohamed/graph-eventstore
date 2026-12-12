/**
 * The command card's three tabs (design/demo/decision.md item 5): one call as TypeScript, as the HTTP request the
 * Worker's endpoint takes, and as the MCP tool call its MCP server takes. The route, the tool and the status come
 * from `CompanyApi` and the error catalogue, the same the Worker serves; nothing is sent, the call runs here.
 */
import { httpStatusOf, Http } from "graph-eventstore-api"

import { CompanyApi } from "./Company.ts"
import type { Outcome } from "./Story.ts"
import { shortId } from "./ShortId.ts"

export type Surface = "TypeScript" | "HTTP" | "MCP"
export const surfaces: ReadonlyArray<Surface> = ["TypeScript", "HTTP", "MCP"]

/** One token of a code block: what it is, for the theme's code colours. */
export interface Token {
	readonly text: string
	readonly kind?: "name" | "string" | "comment" | "muted" | "number"
}
export type Line = ReadonlyArray<Token>

/** An event id, as the demo prints it in code: its four hex characters and an ellipsis. */
const printId = (value: unknown) =>
	typeof value === "string" && value.startsWith("b") && value.length > 40 ? `${shortId(value)}…` : value

const valueTokens = (value: unknown): Token =>
	typeof value === "number"
		? { text: String(value), kind: "number" }
		: { text: JSON.stringify(printId(value)), kind: "string" }

const exposed = (command: string): string => {
	if (!(CompanyApi.exposed.commands as ReadonlyArray<string>).includes(command))
		throw new Error(`${command} is not exposed by CompanyApi`)
	return command
}

const resultLine = (outcome: Outcome, surface: "HTTP" | "MCP"): Line => {
	if (outcome._tag === "Appended")
		return surface === "HTTP"
			? [{ text: `→ 200  graph-commit-token: <position ${outcome.position}>`, kind: "muted" }]
			: [{ text: `→ result: { namedIds, position: <position ${outcome.position}> }`, kind: "muted" }]
	const failure = `{"_tag":"RequirementFailed","errorTypeName":"${outcome.errorTypeName}"}`
	return surface === "HTTP"
		? [{ text: `→ ${httpStatusOf({ _tag: "RequirementFailed" })}  ${failure}`, kind: "muted" }]
		: [{ text: `→ result: isError, ${failure}`, kind: "muted" }]
}

const nothingSent: Line = [{ text: "# nothing is sent: it runs here", kind: "comment" }]

/** The call of `outcome` on `surface`, as lines of tokens. */
export const render = (outcome: Outcome, surface: Surface): ReadonlyArray<Line> => {
	const { call, input } = outcome
	const name = exposed(call.command)
	const fields = Object.entries(input)
	if (surface === "TypeScript") {
		return [
			[{ text: name, kind: "name" }, { text: "({" }],
			...fields.map(([key, value]): Line => {
				const note = call.notes?.[key]
				return [
					{ text: `  ${key}: ` },
					valueTokens(value),
					{ text: "," },
					...(note === undefined ? [] : [{ text: `  // ${note}`, kind: "comment" as const }]),
				]
			}),
			[{ text: "})" }],
		]
	}
	const body: Line = [{ text: "{ " }]
	const args: Array<Token> = []
	fields.forEach(([key, value], i) => {
		args.push({ text: JSON.stringify(key), kind: "string" }, { text: ": " }, valueTokens(value))
		if (i < fields.length - 1) args.push({ text: ", " })
	})
	if (surface === "HTTP") {
		return [
			[{ text: `POST /${Http.commandsGroup}/${name}` }],
			[{ text: "content-type: application/json" }],
			...(call.courier === undefined ? [] : [[{ text: `x-courier: ${call.courier}` }]]),
			[],
			[...body, ...args, { text: " }" }],
			resultLine(outcome, "HTTP"),
			nothingSent,
		]
	}
	return [
		[{ text: "POST /mcp  tools/call" }],
		[{ text: "{ " }, { text: '"name"', kind: "string" }, { text: ": " }, { text: JSON.stringify(name), kind: "string" }, { text: "," }],
		[{ text: "  " }, { text: '"arguments"', kind: "string" }, { text: ": { " }, ...args, { text: " } }" }],
		resultLine(outcome, "MCP"),
		nothingSent,
	]
}

/** The lines as plain text (tests, copy). */
export const text = (lines: ReadonlyArray<Line>): string => lines.map((line) => line.map((t) => t.text).join("")).join("\n")
