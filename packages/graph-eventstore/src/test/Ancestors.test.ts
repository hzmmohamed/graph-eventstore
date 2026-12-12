/**
 * The opt-in ancestor walk (T29's second half): `withAncestors(registry, event)`
 * over the memory store. The walk refuses keys the registry does not declare,
 * checks the tag of every event it reads, and fails with the errors its types
 * list (unknown key, wrong tag, missing ancestor); and a projector handler
 * receives the plain event and opts in.
 */
import { describe, expect, expectTypeOf, it } from "@effect/vitest"
import { Effect, Option, Schema as S } from "effect"

import { withAncestors } from "../Ancestors.js"
import type { AncestorError } from "../Ancestors.js"
import { DraftEventChain } from "../DraftEventChain.js"
import * as Registry from "../Registry.js"
import { EventStore, EventStoreReader } from "../EventStore.js"
import { InMemoryStoreLayer } from "../EventStoreMemory.js"
import { InMemoryProjector } from "../InMemoryProjector.js"
import { EventNotFoundError, EventTagMismatchError } from "../StoreErrors.js"

import type { StoredEvent } from "../Event.js"

const registry = Registry.define({
	Test: {
		Organization: { payload: { name: S.String }, oneFactPer: ["name"] },
		Post: { payload: { title: S.String }, backlinks: { org: "Organization" }, oneFactPer: ["title", "org"] },
		Video: { payload: { url: S.String }, backlinks: { org: "Organization" }, oneFactPer: ["url", "org"] },
		Comment: {
			payload: { text: S.String },
			backlinks: { parent: ["Post", "Video"], quotes: Registry.optional("Post") },
			oneFactPer: ["text", "parent", "quotes"],
		},
	},
})

type Reg = typeof registry

const seed = Effect.gen(function* () {
	const store = yield* EventStore.for(registry)
	const { namedIds } = yield* store.append(
		DraftEventChain.create(registry)
			.add("org", { tag: "Organization", payload: { name: "Acme" }, backlinks: {} })
			.add("post", (ctx) => ({ tag: "Post", payload: { title: "Hello" }, backlinks: { org: ctx.refs.org } }))
			.add("first", (ctx) => ({ tag: "Comment", payload: { text: "first" }, backlinks: { parent: ctx.refs.post } }))
			.add("reply", (ctx) => ({
				tag: "Comment",
				payload: { text: "reply" },
				backlinks: { parent: ctx.refs.post, quotes: ctx.refs.post },
			}))
	)
	const first = yield* store.getById(namedIds.first, "Comment")
	const reply = yield* store.getById(namedIds.reply, "Comment")
	return { ids: namedIds, first, reply }
})

const layer = () => InMemoryStoreLayer(registry)

/** The event with one parent id replaced: a record the store would never hand out. */
const withParent = (event: StoredEvent<Reg, "Comment">, parent: string): StoredEvent<Reg, "Comment"> => ({
	...event,
	parents: { ...event.parents, parent: parent as never },
})

describe("withAncestors", () => {
	it.effect("walks a union parent to a grandparent, and narrows and matches it", () =>
		Effect.gen(function* () {
			const { ids, first } = yield* seed
			const walked = withAncestors(registry, first)
			// The plain fields are the event's.
			expect(walked.id).toBe(first.id)
			expect(walked.parents).toEqual(first.parents)

			const org = yield* walked.backlinks.parent.backlinks.org.fetch
			expect(org.tag).toBe("Organization")
			expect(org.id).toBe(ids.org)
			expect(org.payload.name).toBe("Acme")
			expect(yield* walked.backlinks.parent.backlinks.org.id).toBe(ids.org)

			const post = yield* walked.backlinks.parent.narrow("Post")
			expect((yield* post.fetch).payload.title).toBe("Hello")
			const kind = yield* walked.backlinks.parent.match({
				Post: (p) => Effect.succeed(`post ${p.payload.title}`),
				Video: (v) => Effect.succeed(`video ${v.payload.url}`),
			})
			expect(kind).toBe("post Hello")
		}).pipe(Effect.provide(layer()))
	)

	it.effect("an optional parent is an Option: none when unset, a ghost when set", () =>
		Effect.gen(function* () {
			const { ids, first, reply } = yield* seed
			expect(Option.isNone(yield* withAncestors(registry, first).backlinks.quotes)).toBe(true)
			const quoted = Option.getOrThrow(yield* withAncestors(registry, reply).backlinks.quotes)
			expect((yield* quoted.fetch).payload.title).toBe("Hello")
			expect(yield* quoted.backlinks.org.id).toBe(ids.org)
		}).pipe(Effect.provide(layer()))
	)

	it.effect("unknown key: backlinks holds exactly the declared keys, at every level", () =>
		Effect.gen(function* () {
			const { first } = yield* seed
			const backlinks = withAncestors(registry, first).backlinks
			expect(Object.keys(backlinks).sort()).toEqual(["parent", "quotes"])
			expect("nope" in backlinks).toBe(false)
			// @ts-expect-error -- Comment declares no backlink `nope`
			expect(backlinks.nope).toBeUndefined()
			// A union ghost holds the keys every member declares.
			expect(Object.keys(backlinks.parent.backlinks)).toEqual(["org"])
			// @ts-expect-error -- neither Post nor Video declares `parent`
			expect(backlinks.parent.backlinks.parent).toBeUndefined()
			// And an ancestor with no backlinks has none.
			expect(Object.keys(backlinks.parent.backlinks.org.backlinks)).toEqual([])
		}).pipe(Effect.provide(layer()))
	)

	it.effect("wrong tag: a fetched ancestor whose tag the backlink does not declare fails", () =>
		Effect.gen(function* () {
			const { ids, first } = yield* seed
			// `parent` names Post | Video; point it at the organization.
			const walked = withAncestors(registry, withParent(first, ids.org))
			expect(yield* Effect.flip(walked.backlinks.parent.fetch)).toEqual(
				new EventTagMismatchError({ id: ids.org, expectedTag: "Post | Video", actualTag: "Organization" })
			)
			// A step past the wrong ancestor fails the same way, before reading further.
			expect(yield* Effect.flip(walked.backlinks.parent.backlinks.org.id)).toEqual(
				new EventTagMismatchError({ id: ids.org, expectedTag: "Post | Video", actualTag: "Organization" })
			)
			// narrow to the member the ancestor is not.
			expect(yield* Effect.flip(withAncestors(registry, first).backlinks.parent.narrow("Video"))).toEqual(
				new EventTagMismatchError({ id: ids.post, expectedTag: "Video", actualTag: "Post" })
			)
		}).pipe(Effect.provide(layer()))
	)

	it.effect("missing ancestor: an id the store does not hold fails EventNotFoundError", () =>
		Effect.gen(function* () {
			const { first } = yield* seed
			const walked = withAncestors(registry, withParent(first, "missing"))
			// Building the walk and reading a known id read nothing.
			expect(yield* walked.backlinks.parent.id).toBe("missing")
			expect(yield* Effect.flip(walked.backlinks.parent.fetch)).toEqual(new EventNotFoundError({ id: "missing" }))
			// An id that needs the missing ancestor read fails with the same error, as its type says.
			const grandparent = walked.backlinks.parent.backlinks.org.id
			expectTypeOf(grandparent).toEqualTypeOf<
				Effect.Effect<Effect.Success<typeof grandparent>, AncestorError, EventStoreReader>
			>()
			expect(yield* Effect.flip(grandparent)).toEqual(new EventNotFoundError({ id: "missing" }))
		}).pipe(Effect.provide(layer()))
	)
})

describe("projector handlers receive plain events", () => {
	it.live("an InMemoryProjector handler gets the plain event and opts in to the walk", () =>
		Effect.gen(function* () {
			const { ids } = yield* seed
			const seen: Array<StoredEvent<Reg, "Comment">> = []
			const orgsByComment = yield* InMemoryProjector.for(registry)
				.events(["Comment"])
				.withInitialState((): ReadonlyArray<string> => [])
				.handle("Comment", (state, event) =>
					Effect.gen(function* () {
						seen.push(event)
						const org = yield* withAncestors(registry, event).backlinks.parent.backlinks.org.fetch
						return [...state, org.payload.name]
					}).pipe(Effect.orDie)
				)
				.build().execute
			expect(orgsByComment).toEqual(["Acme", "Acme"])
			for (const event of seen) {
				// Plain data: own fields only, no ghost `backlinks`, a plain object.
				expect(Object.getPrototypeOf(event)).toBe(Object.prototype)
				expect(Object.keys(event).sort()).toEqual(["ancestors", "id", "occurredAt", "parents", "payload", "stored", "tag"])
			}
			expect(seen.map((event) => event.parents.parent)).toEqual([ids.post, ids.post])
		}).pipe(Effect.provide(layer()))
	)
})
