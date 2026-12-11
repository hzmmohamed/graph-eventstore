/** @effect-diagnostics floatingEffect:skip-file */
// Type tests for T32: a handler's chain appends only tags in `.emits([...])`,
// and `execute` returns the chain's names typed; for T33's services and T34's
// builder order, query keys and facts reader. Checked by `pnpm typecheck`.

import { Effect, Schema as S } from "effect"

import * as Actor from "../Actor.js"

import { CommandRegistry } from "../CommandRegistry.js"
import * as Requirement from "../Requirement.js"
import { EventStoreReader } from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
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
Requirement.make(registry, {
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

// T34: builder methods that shape the handler's input do not compile after `.handler`.
const handled = registry
	.defineCommand("Handled", {})
	.withInput(S.Struct({ org: S.String }))
	.emits(["Organization"])
	.handler((_input, chain) => chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }))
const anyRule = Requirement.make(registry, { name: "Any", description: "", errorTypeName: "AnyError", defaultMessage: "" })
	.input(S.Struct({}))
	.validate(() => Effect.succeed(true))
// @ts-expect-error -- require after handler
void (() => handled.require("late", anyRule, () => ({})))
// @ts-expect-error -- query after handler
void (() => handled.query(() => ({})))
// @ts-expect-error -- queryById after handler
void (() => handled.queryById("org", (p) => p.org, "Organization"))
// @ts-expect-error -- uses after handler
void (() => handled.uses(AppActor))
// @ts-expect-error -- reply after handler
void (() => handled.reply(S.String))
// @ts-expect-error -- build before handler
void (() => registry.defineCommand("NoHandler", {}).withInput(S.Struct({})).emits(["Organization"]).build())
// Execution settings may come after it.
void handled.retryOnConflict(2).limits({ requirementConcurrency: 4 }).build()

// T34: a `.queryById` key equal to a `.query` key does not compile, either way round.
const postsOf = (org: string) =>
	makeLineageEventFilter(stressRegistry, "Post", {
		tracesTo: { Organization: [org as EventIdBrand<"Organization">] },
	})
const withQuery = registry
	.defineCommand("Keys", {})
	.withInput(S.Struct({ org: S.String }))
	.emits(["Organization"])
	.query((p) => ({ posts: postsOf(p.org) }))
// @ts-expect-error -- "posts" is already a query key
void withQuery.queryById("posts", (p) => p.org, "Organization")
void withQuery.queryById("org", (p) => p.org, "Organization")
// @ts-expect-error -- "org" is already a query key
void withQuery.queryById("org", (p) => p.org, "Organization").query((p) => ({ org: postsOf(p.org) }))
// @ts-expect-error -- "posts" is already a query key
void withQuery.query((p) => ({ posts: postsOf(p.org) }))

// T34 (B-14): a requirement's `resolve` reads only events by id and their backlinks.
Requirement.make(registry, { name: "Facts", description: "", errorTypeName: "FactsError", defaultMessage: "" })
	.input(S.Struct({ project: S.String }))
	.resolvedFilters(
		({ project }, facts) =>
			Effect.orDie(
				Effect.gen(function* () {
					const node = yield* facts.getById(project, "Project")
					const org = yield* facts.follow(node.backlinks.org)
					const orgId: string = org.id
					// @ts-expect-error -- no query through the facts reader
					void facts.queryStream
					// @ts-expect-error -- no captureContext either
					void facts.captureContext
					return orgId
				})
			),
		(_input, org) => ({ posts: postsOf(org) })
	)
	.validate(() => Effect.succeed(true))

Requirement.make(registry, { name: "Reader", description: "", errorTypeName: "ReaderError", defaultMessage: "" })
	.input(S.Struct({}))
	.resolvedFilters(
		() =>
			// @ts-expect-error -- the full reader is not in a resolve's environment
			Effect.gen(function* () {
				const reader = yield* EventStoreReader
				return reader.registry
			}),
		() => ({})
	)
	.validate(() => Effect.succeed(true))
