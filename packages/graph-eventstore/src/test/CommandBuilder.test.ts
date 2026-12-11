import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Option, Result, Schema as S, Stream } from "effect"

import * as Actor from "../Actor.js"
import { CommandRegistry } from "../CommandRegistry.js"
import {
	DEFAULT_REQUIREMENT_CONCURRENCY,
	PreconditionViolationError,
	UndeclaredEventEmitted,
} from "../CommandBuilder.js"
import { PreconditionViolated } from "../DomainPrecondition.js"
import { DraftEventChain } from "../DraftEventChain.js"
import {
	CommutativityViolationError,
	CycleDetected,
	DeprecatedEventEmitted,
	EventNotFoundError,
	EventStore,
	InvalidBacklinkTag,
	MissingCausalParent,
	PersistedStorageError,
} from "../GraphEventStoreClient.js"
import { makeLineageEventFilter } from "../LineageEventFilter.js"
import { Sequenced } from "../Sequenced.js"
import { MemoryTestLayer, stressRegistry } from "./fixtures.js"

import type { PreconditionOutcome } from "../DomainPrecondition.js"
import type { EventIdBrand } from "../GraphNode.js"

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

				expect(cmdRegistry.add(registerOrgCmd).commands.RegisterOrg).toBe(registerOrgCmd)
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

describe("CommandBuilder - execution (T34)", () => {
	const registry = new CommandRegistry(stressRegistry)
	type Reg = typeof stressRegistry

	const seedOrg = Effect.gen(function* () {
		const store = yield* EventStore
		const { namedIds } = yield* store.append(
			DraftEventChain.create(stressRegistry).add("org", {
				tag: "Organization",
				payload: {},
				backlinks: {},
			})
		)
		return namedIds.org
	})

	const postsOf = (org: string, options?: { readonly advisory?: { readonly reason: string } }) =>
		makeLineageEventFilter(stressRegistry, "Post", {
			tracesTo: { Organization: [org as EventIdBrand<"Organization">] },
			...options,
		})

	/** A requirement whose outcome is `outcome`, after `yields` turns of the scheduler. */
	const rule = (
		name: string,
		outcome: PreconditionOutcome,
		options?: {
			readonly yields?: number
			readonly seen?: Array<string>
			readonly alsoRefusesWith?: ReadonlyArray<{ errorTypeName: string; defaultMessage: string }>
		}
	) =>
		registry
			.definePrecondition({
				name,
				description: `Returns ${String(outcome)}.`,
				errorTypeName: `${name}Error`,
				defaultMessage: `${name} refused.`,
				...(options?.alsoRefusesWith === undefined
					? {}
					: { alsoRefusesWith: options.alsoRefusesWith }),
			})
			.input(S.Struct({}))
			.validate(() =>
				Effect.gen(function* () {
					for (let i = 0; i < (options?.yields ?? 0); i++) yield* Effect.yieldNow
					options?.seen?.push(name)
					return outcome
				})
			)

	const openOrg = (_input: unknown, chain: DraftEventChain<Reg, {}, {}>) =>
		chain.add("org", { tag: "Organization", payload: {}, backlinks: {} })

	const failureOf = <A, E>(result: Result.Result<A, E>): E => {
		expect(result._tag).toBe("Failure")
		return (result as Result.Failure<A, E>).failure
	}

	/** What the command asked the store: captures, and each append's `validatedAgainst`. */
	interface Spied {
		captures: number
		appends: Array<boolean>
	}
	const spyStore = (spied: Spied) =>
		Effect.gen(function* () {
			const store = yield* EventStore
			const spy: typeof store = {
				...store,
				captureContext: (filters) => {
					spied.captures += 1
					return store.captureContext(filters)
				},
				append: ((chain: never, options?: { readonly validatedAgainst?: unknown }) => {
					spied.appends.push(options?.validatedAgainst !== undefined)
					return (store.append as (...args: ReadonlyArray<unknown>) => unknown)(chain, options)
				}) as typeof store.append,
			}
			return spy
		})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		it.effect("a rejection comes back through execute, and nothing is appended", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const before = yield* store.getLatestSequenceNumber
				const cmd = registry
					.defineCommand("Rejected", {})
					.withInput(S.Struct({}))
					.emits(["Organization"])
					.require("closed", rule("Closed", false), () => ({}))
					.handler(openOrg)
					.build()

				const error = failureOf(yield* cmd.execute({}))
				expect(error).toBeInstanceOf(PreconditionViolationError)
				expect(error).toMatchObject({
					preconditionName: "closed",
					errorTypeName: "ClosedError",
					message: "Closed refused.",
					violations: [
						{ preconditionName: "closed", errorTypeName: "ClosedError", message: "Closed refused." },
					],
				})
				expect(yield* store.getLatestSequenceNumber).toBe(before)
			})
		)

		it.effect("every violation is reported, in declaration order, whatever finishes first", () =>
			Effect.gen(function* () {
				const seen: Array<string> = []
				const cmd = registry
					.defineCommand("TwoViolations", {})
					.withInput(S.Struct({}))
					.emits(["Organization"])
					.require("slow", rule("Slow", false, { yields: 20, seen }), () => ({}))
					.require("passes", rule("Passes", true, { seen }), () => ({}))
					.require(
						"fast",
						rule("Fast", new PreconditionViolated({ subjectId: "s-1" }), { seen }),
						() => ({})
					)
					.handler(openOrg)
					.build()

				const error = failureOf(yield* cmd.execute({}))
				// The slow one finished last; it is still reported first.
				expect(seen).toEqual(["Passes", "Fast", "Slow"])
				expect(error).toMatchObject({ preconditionName: "slow", errorTypeName: "SlowError" })
				expect((error as PreconditionViolationError).violations).toEqual([
					{ preconditionName: "slow", errorTypeName: "SlowError", message: "Slow refused." },
					{
						preconditionName: "fast",
						errorTypeName: "FastError",
						message: "Fast refused.",
						subjectId: "s-1",
					},
				])
			})
		)

		it.effect("a refusal names one of alsoRefusesWith; an undeclared one is a defect", () =>
			Effect.gen(function* () {
				const alsoRefusesWith = [{ errorTypeName: "Overbooked", defaultMessage: "Too many." }]
				const command = (outcome: PreconditionOutcome) =>
					registry
						.defineCommand("AlsoRefuses", {})
						.withInput(S.Struct({}))
						.emits(["Organization"])
						.require("capacity", rule("Capacity", outcome, { alsoRefusesWith }), () => ({}))
						.handler(openOrg)
						.build()

				const named = failureOf(
					yield* command(new PreconditionViolated({ errorTypeName: "Overbooked" })).execute({})
				)
				expect(named).toMatchObject({
					preconditionName: "capacity",
					errorTypeName: "Overbooked",
					message: "Too many.",
				})
				expect(command(false).preconditionErrors).toEqual([
					{ errorTypeName: "CapacityError", defaultMessage: "Capacity refused." },
					...alsoRefusesWith,
				])

				const exit = yield* Effect.exit(
					command(new PreconditionViolated({ errorTypeName: "Undeclared" })).execute({})
				)
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
				expect(String(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause))).toContain(
					"refused with Undeclared"
				)
			})
		)

		it.effect("requirements run at most requirementConcurrency at once (8 by default)", () =>
			Effect.gen(function* () {
				const peak = (limit?: number) =>
					Effect.gen(function* () {
						let running = 0
						let max = 0
						const counted = registry
							.definePrecondition({
								name: "Counted",
								description: "Counts the requirements in flight.",
								errorTypeName: "CountedError",
								defaultMessage: "never",
							})
							.input(S.Struct({}))
							.validate(() =>
								Effect.gen(function* () {
									running += 1
									max = Math.max(max, running)
									for (let i = 0; i < 5; i++) yield* Effect.yieldNow
									running -= 1
									return true
								})
							)
						const base = registry
							.defineCommand("ManyRequirements", {})
							.withInput(S.Struct({}))
							.emits(["Organization"])
						const withLimit =
							limit === undefined ? base : base.limits({ requirementConcurrency: limit })
						const cmd = Array.from({ length: 12 }, (_, i) => i)
							.reduce(
								(builder, i) =>
									builder.require(`r${i}`, counted, () => ({})) as unknown as typeof withLimit,
								withLimit
							)
							.handler(openOrg)
							.build()
						const result = yield* cmd.execute({})
						expect(result._tag).toBe("Success")
						return max
					})

				expect(yield* peak()).toBe(DEFAULT_REQUIREMENT_CONCURRENCY)
				expect(yield* peak(1)).toBe(1)
				expect(() => registry.defineCommand("Bad", {}).withInput(S.Struct({})).emits(["Organization"]).limits({ requirementConcurrency: 0 })).toThrow()
			})
		)
	})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		const byId = registry
			.defineCommand("ProjectForOrg", {})
			.withInput(S.Struct({ org: S.String }))
			.emits(["Project"])
			.queryById("org", (p) => p.org, "Organization")
			.handlerEffect(({ filterResults }, chain) =>
				Effect.map(Stream.runCollect(filterResults.queries.org), ([org]) =>
					chain.add("project", { tag: "Project", payload: {}, backlinks: { org: org!.id } })
				)
			)
			.build()

		it.effect(".queryById reads its event inside the captured context", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const spied: Spied = { captures: 0, appends: [] }
				const result = yield* byId
					.execute({ org })
					.pipe(Effect.provideService(EventStore, yield* spyStore(spied)))
				expect(result._tag).toBe("Success")
				// One capture, and the append is checked against it (the read is pinned).
				expect(spied).toEqual({ captures: 1, appends: [true] })
			})
		)

		it.effect("a .queryById miss, or an event of another tag, is a SchemaError", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const missing = failureOf(yield* byId.execute({ org: "0".repeat(64) }))
				expect(missing._tag).toBe("SchemaError")
				expect(String(missing)).toContain('.queryById "org"')

				const org = yield* seedOrg
				const { namedIds } = yield* store.append(
					DraftEventChain.create(stressRegistry).add("project", {
						tag: "Project",
						payload: {},
						backlinks: { org },
					})
				)
				const wrongTag = failureOf(yield* byId.execute({ org: namedIds.project }))
				expect(wrongTag._tag).toBe("SchemaError")
			})
		)

		it.effect("a .queryById key a .query() also computes dies", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				// `.query()` keys are computed: the type check sees `string`, so only
				// the run catches this one.
				const key: string = "org"
				const cmd = registry
					.defineCommand("Clash", {})
					.withInput(S.Struct({ org: S.String }))
					.emits(["Organization"])
					.queryById("org", (p) => p.org, "Organization")
					.query((p) => ({ [key]: postsOf(p.org) }) as Record<"other", ReturnType<typeof postsOf>>)
					.handler(openOrg)
					.build()
				const exit = yield* Effect.exit(cmd.execute({ org }))
				expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
				expect(String(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause))).toContain(
					"also declared by .query()"
				)
			})
		)

		it.effect("a command that pins nothing skips captureContext and validatedAgainst", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const run = (
					cmd: { readonly execute: (input: unknown) => Effect.Effect<unknown, unknown, EventStore> }
				) =>
					Effect.gen(function* () {
						const spied: Spied = { captures: 0, appends: [] }
						yield* cmd.execute({ org }).pipe(Effect.provideService(EventStore, yield* spyStore(spied)))
						return spied
					})
				const base = registry
					.defineCommand("Pins", {})
					.withInput(S.Struct({ org: S.String }))
					.emits(["Organization"])

				// No reads at all: no capture, nothing to check against.
				expect(yield* run(base.handler(openOrg).build())).toEqual({ captures: 0, appends: [false] })
				// Advisory reads only: captured to be read, but checked against nothing.
				expect(
					yield* run(
						base
							.query((p) => ({ posts: postsOf(p.org, { advisory: { reason: "display" } }) }))
							.handler(openOrg)
							.build()
					)
				).toEqual({ captures: 1, appends: [false] })
				// A pinned read: captured and checked.
				expect(
					yield* run(
						base
							.query((p) => ({ posts: postsOf(p.org) }))
							.handler(openOrg)
							.build()
					)
				).toEqual({ captures: 1, appends: [true] })
			})
		)
	})

	/**
	 * A command reading `org`'s posts whose handler, while it still has
	 * `injections` left, appends a post of its own first: the append that
	 * follows conflicts with the context the command captured.
	 */
	let injected = 0
	const racing = (injections: number, runs: { count: number }) =>
		registry
			.defineCommand("Racing", {})
			.withInput(S.Struct({ org: S.String }))
			.emits(["Video"])
			.uses(EventStore)
			.query((p) => ({ posts: postsOf(p.org) }))
			.handlerEffect(({ payload }, chain) =>
				Effect.gen(function* () {
					runs.count += 1
					const org = payload.org as EventIdBrand<"Organization">
					if (runs.count <= injections) {
						const store = yield* EventStore
						yield* Effect.orDie(
							store.append(
								DraftEventChain.create(stressRegistry).add({
									tag: "Post",
									// Unique: an equal post would converge with an earlier test's.
									payload: { title: `concurrent ${(injected += 1)}` },
									backlinks: { org },
								})
							)
						)
					}
					return chain.add({ tag: "Video", payload: { url: "v" }, backlinks: { org } })
				})
			)

	it.layer(MemoryTestLayer())("test layer", (it) => {
		it.effect("a conflict is an OptimisticLockError", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const error = failureOf(yield* racing(1, runs).build().execute({ org }))
				expect(error._tag).toBe("OptimisticLockError")
				expect(runs.count).toBe(1)
			})
		)

		it.effect("with retryOnConflict(2), the pipeline runs again and succeeds", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const result = yield* racing(1, runs).retryOnConflict(2).build().execute({ org })
				expect(result._tag).toBe("Success")
				expect(runs.count).toBe(2)
			})
		)

		it.effect("the retries are bounded: past them the conflict is the outcome", () =>
			Effect.gen(function* () {
				const org = yield* seedOrg
				const runs = { count: 0 }
				const error = failureOf(
					yield* racing(3, runs).retryOnConflict(2).build().execute({ org })
				)
				expect(error._tag).toBe("OptimisticLockError")
				expect(runs.count).toBe(3)
			})
		)
	})

	it.layer(MemoryTestLayer())("test layer", (it) => {
		const defects = [
			new CycleDetected({ eventTags: ["Organization"] }),
			new MissingCausalParent({ id: "p" }),
			new InvalidBacklinkTag({
				eventTag: "Project",
				backlinkKey: "org",
				targetId: "t",
				actualTag: "Video",
				expectedTags: ["Organization"],
			}),
			new CommutativityViolationError({ violations: [] }),
			new EventNotFoundError({ id: "e" }),
			new DeprecatedEventEmitted({ tag: "Organization", reason: "r", supersededBy: [] }),
		]
		const failingAppend = (error: unknown) =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const failing: typeof store = {
					...store,
					append: (() => Effect.fail(error)) as unknown as typeof store.append,
				}
				return failing
			})
		const cmd = registry
			.defineCommand("Appends", {})
			.withInput(S.Struct({}))
			.emits(["Organization"])
			.handler(openOrg)
			.build()

		for (const defect of defects) {
			it.effect(`${defect._tag} from the store is a defect`, () =>
				Effect.gen(function* () {
					const exit = yield* Effect.exit(
						cmd.execute({}).pipe(Effect.provideService(EventStore, yield* failingAppend(defect)))
					)
					expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
					expect(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)).toBe(defect)
				})
			)
		}

		it.effect("a storage failure stays in the error channel", () =>
			Effect.gen(function* () {
				const error = new PersistedStorageError({ message: "down" })
				const exit = yield* Effect.exit(
					cmd.execute({}).pipe(Effect.provideService(EventStore, yield* failingAppend(error)))
				)
				expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true)
				expect(Cause.squash((exit as Exit.Failure<unknown, unknown>).cause)).toBe(error)
			})
		)
	})

	it.layer(MemoryTestLayer())("test layer", (it) =>
		it.effect("a requirement's resolve reads facts by id and backlink", () =>
			Effect.gen(function* () {
				const store = yield* EventStore
				const org = yield* seedOrg
				const { namedIds } = yield* store.append(
					DraftEventChain.create(stressRegistry)
						.add("project", { tag: "Project", payload: {}, backlinks: { org } })
						.add("post", { tag: "Post", payload: { title: "p" }, backlinks: { org } })
				)
				const resolvedOrgs: Array<string> = []
				const OrgHasPosts = registry
					.definePrecondition({
						name: "OrgHasPosts",
						description: "The project's organization has a post.",
						errorTypeName: "NoPostsError",
						defaultMessage: "No posts.",
					})
					.input(S.Struct({ project: S.String }))
					.resolvedFilters(
						({ project }, facts) =>
							Effect.orDie(
								Effect.gen(function* () {
									const node = yield* facts.getById(project, "Project")
									const parent = yield* facts.follow(node.backlinks.org)
									resolvedOrgs.push(parent.id)
									return parent.id
								})
							),
						(_input, orgId) => ({ posts: postsOf(orgId) })
					)
					.validate((_input, context) =>
						Effect.map(Stream.runCollect(context.posts), (posts) => posts.length > 0)
					)
				const cmd = registry
					.defineCommand("NeedsPosts", {})
					.withInput(S.Struct({ project: S.String }))
					.emits(["Organization"])
					.require("posts", OrgHasPosts, (p) => ({ project: p.project }))
					.handler(openOrg)
					.build()

				const result = yield* cmd.execute({ project: namedIds.project })
				expect(result._tag).toBe("Success")
				expect(resolvedOrgs).toEqual([org])
			})
		)
	)
})
