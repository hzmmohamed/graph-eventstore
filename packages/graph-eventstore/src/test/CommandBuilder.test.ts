import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Schema as S } from "effect"

import * as Actor from "../Actor.js"
import { CommandRegistry } from "../CmdRegistry.js"
import { UndeclaredEventEmitted } from "../CommandBuilder.js"
import { DraftEventChain } from "../DraftEventChain.js"
import { EventStore } from "../GraphEventStoreClient.js"
import { Sequenced } from "../Sequenced.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"

// Use the stressRegistry from fixtures which has proper versioned events
const cmdRegistry = new CommandRegistry(stressRegistry)

describe("CommandBuilder - services and the Actor (T33)", () => {
	const AppActor = Actor.Service<{ readonly userId: string }>()

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a command without services runs with its input alone", () =>
			Effect.gen(function* () {
				const registerOrgCmd = cmdRegistry
					.defineCommand("RegisterOrg", { version: "1.0.0" })
					.withInput(S.Struct({ name: S.String }))
					.emits(["Organization"])
					.handler((_input, chain) =>
						chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
					)
					.build()

				expect(cmdRegistry.registerCommand(registerOrgCmd)).toBe("RegisterOrg")
				const result = yield* registerOrgCmd.execute({ name: "Test Org" })
				expect(result._tag).toBe("Success")
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("the handler reads the Actor with yield*; a requirement does not see it", () =>
			Effect.gen(function* () {
				const seenByRequirement: Array<boolean> = []
				const noActorRule = cmdRegistry
					.definePrecondition({
						name: "Actor-free",
						description: "Records whether the Actor is in its context.",
						errorTypeName: "ActorSeenError",
						defaultMessage: "A requirement saw the Actor.",
					})
					.input(S.Struct({}))
					.validate(() =>
						// `serviceOption` needs nothing in the environment, so its type
						// lets a requirement ask; the pipeline removes the slot.
						Effect.map(Effect.serviceOption(Actor.Any), (actor) => {
							seenByRequirement.push(Option.isSome(actor))
							return Option.isNone(actor)
						})
					)

				const cmd = cmdRegistry
					.defineCommand("OpenOrgAsActor", {})
					.withInput(S.Struct({}))
					.emits(["Organization"])
					.uses(AppActor)
					.require("actorFree", noActorRule, () => ({}))
					.reply(S.String)
					.handlerEffect((_input, chain) =>
						Effect.gen(function* () {
							const actor = yield* AppActor
							return {
								chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
								reply: actor.userId,
							}
						})
					)
					.build()

				const result = yield* cmd
					.execute({})
					.pipe(Effect.provideService(AppActor, { userId: "user-123" }))
				expect(result._tag).toBe("Success")
				if (result._tag !== "Success") return
				expect(result.success.reply).toBe("user-123")
				expect(seenByRequirement).toEqual([false])
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("invalid input is a domain outcome, not a failure", () =>
			Effect.gen(function* () {
				const cmd = cmdRegistry
					.defineCommand("FailCommand", { version: "1.0.0" })
					.withInput(S.Struct({ data: S.String }))
					.emits(["Organization"])
					.handler((_input, chain) =>
						chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })
					)
					.build()

				const result = yield* Effect.result(cmd.execute({ data: 42 }))

				// Invalid input is a domain outcome: `Result.fail(SchemaError)` in the
				// success channel (HTTP 400), never an infrastructure failure.
				expect(result._tag).toBe("Success")
				if (result._tag === "Success") {
					expect(result.success._tag).toBe("Failure")
					if (result.success._tag === "Failure") {
						expect(result.success.failure._tag).toBe("SchemaError")
					}
				}
			})
		)
	)
})

describe("CommandBuilder - what execute returns (T32)", () => {
	const registry = new CommandRegistry(stressRegistry)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the chain's ids, its named ids, the inserted ids and a position", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				// No version: it is optional.
				const cmd = registry
					.defineCommand("OpenOrgWithProject", {})
					.withInput(S.Struct({}))
					.emits(["Organization", "Project"])
					.handler((_input, chain) =>
						chain
							.add("org", { tag: "Organization", payload: {}, backlinks: {} })
							.add("project", (c) => ({
								tag: "Project",
								payload: {},
								backlinks: { org: c.refs.org },
							}))
					)
					.build()

				const first = yield* cmd.execute({})
				expect(first._tag).toBe("Success")
				if (first._tag !== "Success") return
				const { ids, namedIds, insertedIds, position, reply } = first.success
				expect(ids).toEqual([namedIds.org, namedIds.project])
				expect(insertedIds).toEqual(ids)
				expect(position).toBeInstanceOf(Sequenced)
				expect(position.sequence).toBe(yield* store.getLatestSequenceNumber)
				expect(reply).toBeUndefined()
				expect(yield* store.getById(namedIds.project)).toMatchObject({ tag: "Project" })

				// Run again: the same ids, nothing inserted (the chain converged).
				const again = yield* cmd.execute({})
				expect(again._tag).toBe("Success")
				if (again._tag !== "Success") return
				expect(again.success.namedIds).toEqual(namedIds)
				expect(again.success.insertedIds).toEqual([])
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("returns the reply the handler produced", () =>
			Effect.gen(function* () {
				const cmd = registry
					.defineCommand("OpenOrgWithReply", { version: "1.0.0" })
					.withInput(S.Struct({ label: S.String }))
					.emits(["Organization"])
					.reply(S.Struct({ greeting: S.String }))
					.handler(({ payload }, chain) => ({
						chain: chain.add("org", { tag: "Organization", payload: {}, backlinks: {} }),
						reply: { greeting: `hello ${payload.label}` },
					}))
					.build()

				const result = yield* cmd.execute({ label: "org" })
				expect(result._tag).toBe("Success")
				if (result._tag !== "Success") return
				expect(result.success.reply).toEqual({ greeting: "hello org" })
				expect(cmd.replySchema).toBeDefined()
			})
		)
	)

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a chain with a tag outside .emits is a defect, and nothing is appended", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const before = yield* store.getLatestSequenceNumber
				const cmd = registry
					.defineCommand("SneaksAProject", { version: "1.0.0" })
					.withInput(S.Struct({}))
					.emits(["Organization"])
					// The handler's type rejects the undeclared tag (see
					// CommandBuilder.test.types.ts); the cast reaches the runtime check.
					.handler(
						((_input: unknown, chain: DraftEventChain<typeof stressRegistry, {}, {}>) =>
							chain
								.add("org", { tag: "Organization", payload: {}, backlinks: {} })
								.add("project", (c) => ({
									tag: "Project",
									payload: {},
									backlinks: { org: c.refs.org },
								}))) as never
					)
					.build()

				const exit = yield* Effect.exit(cmd.execute({}))
				expect(Exit.isFailure(exit)).toBe(true)
				if (!Exit.isFailure(exit)) return
				const defect = Cause.squash(exit.cause)
				expect(defect).toBeInstanceOf(UndeclaredEventEmitted)
				expect(defect).toMatchObject({
					command: "SneaksAProject",
					tags: ["Project"],
					emits: ["Organization"],
				})
				expect(yield* store.getLatestSequenceNumber).toBe(before)
			})
		)
	)
})
