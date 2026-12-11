/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T32: a handler's chain appends only tags in `.emits([...])`,
// and `execute` returns the chain's names typed. Checked by `pnpm typecheck`.

import { Effect, Schema as S } from "effect"

import * as Actor from "../Actor.js"

import { CommandRegistry } from "../CmdRegistry.js"
import { stressRegistry } from "./fixtures.js"

import type { CommandSuccess } from "../CommandBuilder.js"
import type { EventStore } from "../GraphEventStoreClient.js"
import type { EventIdBrand } from "../GraphNode.js"
import type { Sequenced } from "../Sequenced.js"

const registry = new CommandRegistry(stressRegistry)

// A named node with an undeclared tag does not compile.
registry
	.defineCommand("NamedUndeclared", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.handler((_input, chain) =>
		// @ts-expect-error -- "Project" is not in .emits
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add("project", (c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } }))
	)

// An anonymous node with an undeclared tag does not compile.
registry
	.defineCommand("AnonymousUndeclared", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.handler((_input, chain) =>
		// @ts-expect-error -- "Project" is not in .emits
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } }))
	)

// Declared tags compile, and the result's namedIds are typed by the chain.
const declared = registry
	.defineCommand("Declared", {})
	.withInput(S.Struct({}))
	.emits(["Organization", "Project"])
	.handler((_input, chain) =>
		chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } }))
	)
	.build()

declare const success: Extract<
	ReturnType<typeof declared.execute> extends import("effect").Effect.Effect<infer A, any, any>
		? A
		: never,
	{ _tag: "Success" }
>["success"]
const orgId: EventIdBrand<"Organization"> = success.namedIds.org
const position: Sequenced = success.position
const noReply: undefined = success.reply
// @ts-expect-error -- the chain names no "project" node
void success.namedIds.project
void orgId
void position
void noReply

// With `.reply(schema)` the handler returns `{ chain, reply }` and the reply is typed.
const withReply = registry
	.defineCommand("WithReply", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.reply(S.Struct({ url: S.String }))
	.handler((_input, chain) => ({
		chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
		reply: { url: "https://example.com" },
	}))
	.build()
declare const replied: CommandSuccess<typeof stressRegistry, { org: "Organization" }, { url: string }>
const url: string = replied.reply.url
void url
void withReply

// A reply of the wrong shape does not compile.
registry
	.defineCommand("WrongReply", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.reply(S.Struct({ url: S.String }))
	.handler((_input, chain) => ({
		chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
		// @ts-expect-error -- reply.url must be a string
		reply: { url: 1 },
	}))

// An undeclared tag behind a reply does not compile either.
registry
	.defineCommand("ReplyUndeclared", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.reply(S.Struct({ url: S.String }))
	.handler((_input, chain) => ({
		// @ts-expect-error -- "Project" is not in .emits
		chain: chain
			.add("org", { tag: "Organization", payload: {}, backlinks: {} })
			.add((c) => ({ tag: "Project", payload: {}, backlinks: { org: c.refs.org } })),
		reply: { url: "x" },
	}))

// T33: a command that uses the Actor has it in its environment, so running it
// without providing the Actor does not compile.
const AppActor = Actor.Service<{ readonly userId: string }>()
const asActor = registry
	.defineCommand("AsActor", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.uses(AppActor)
	.handlerEffect((_input, chain) =>
		Effect.gen(function* () {
			const actor = yield* AppActor
			const userId: string = actor.userId
			return chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
		})
	)
	.build()

// @ts-expect-error -- the Actor is not provided
const withoutActor: Effect.Effect<unknown, unknown, EventStore> = asActor.execute({})
const withActor: Effect.Effect<unknown, unknown, EventStore> = asActor
	.execute({})
	.pipe(Effect.provideService(AppActor, { userId: "u-1" }))

// A handler that reads a service it did not declare with `.uses` does not compile.
registry
	.defineCommand("Undeclared", {})
	.withInput(S.Struct({}))
	.emits(["Organization"])
	.handlerEffect((_input, chain) =>
		// @ts-expect-error -- AppActor is not declared with .uses
		Effect.gen(function* () {
			yield* AppActor
			return chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
		})
	)

// A requirement cannot read the Actor: its validate runs with no services.
registry
	.definePrecondition({
		name: "ReadsActor",
		description: "",
		errorTypeName: "ReadsActorError",
		defaultMessage: "",
	})
	.input(S.Struct({}))
	.validate(() =>
		// @ts-expect-error -- a requirement's environment has no Actor
		Effect.gen(function* () {
			yield* AppActor
			return true
		})
	)
