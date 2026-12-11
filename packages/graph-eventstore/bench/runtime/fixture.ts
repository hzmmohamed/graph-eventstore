/**
 * The library fixture of the runtime benchmarks: the registry of
 * `examples/library-loans.ts` (books, members, loans, returns), chains built
 * from it, and a seeder that fills a store with N source events.
 *
 * Imports the built package (`dist`, through the package's own `exports`), so
 * `pnpm build` runs first.
 */
import { Effect, Schema as S, Stream } from "effect"
import { DraftEventChain, EventRegistry, EventStore, makeLineageEventFilter } from "graph-eventstore"

export const registry = new EventRegistry()
	.defineGroups({
		Catalog: { label: "Catalog", description: "Books in the library" },
		Lending: { label: "Lending", description: "Loans and returns" },
	})
	.add("BookAdded", {
		group: "Catalog",
		payload: S.Struct({ title: S.String, isbn: S.String }),
		backlinks: {},
	})
	.add("MemberRegistered", {
		group: "Catalog",
		payload: S.Struct({ name: S.String }),
		backlinks: {},
	})
	.add("BookLoaned", {
		group: "Lending",
		payload: S.Struct({ day: S.Number }),
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
	})
	.add("BookReturned", {
		group: "Lending",
		payload: S.Struct({}),
		backlinks: { loan: "BookLoaned" },
	})

export type Registry = typeof registry

/** A chain (or an append's result) whose type is built at run time. */
// `any`: the chain's type grows with every add
export type AnyChain = any

/** Appends a chain built at run time (its type is not known statically). */
export const appendChain = (chain: AnyChain) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		return yield* (store.append(chain) as Effect.Effect<{ readonly namedIds: Record<string, string> }, unknown>)
	})

/** A run-wide prefix, so payloads (and so ids) never repeat across runs on one database. */
const salt = Math.random().toString(36).slice(2, 8)
let counter = 0
const unique = () => `${salt}-${counter++}`

/**
 * A chain of `size` events: `k = ceil(sqrt(size))` books and as many members
 * (capped so books + members ≤ size), the rest loans, each linking a book and
 * a member of the same chain by ref. Size 1 is one `BookAdded`.
 */
export const libraryChain = (size: number) => {
	let chain: AnyChain = DraftEventChain.create(registry)
	if (size === 1) {
		const u = unique()
		return chain.addWithRef("b0", { tag: "BookAdded", payload: { title: `t${u}`, isbn: u }, backlinks: {} })
	}
	const k = Math.min(Math.ceil(Math.sqrt(size)), Math.floor(size / 2))
	for (let i = 0; i < k; i++) {
		const u = unique()
		chain = chain.addWithRef(`b${i}`, { tag: "BookAdded", payload: { title: `t${u}`, isbn: u }, backlinks: {} })
		chain = chain.addWithRef(`m${i}`, { tag: "MemberRegistered", payload: { name: `n${unique()}` }, backlinks: {} })
	}
	for (let j = 0; j < size - 2 * k; j++) {
		const b = `b${j % k}`
		const m = `m${Math.floor(j / k) % k}`
		chain = chain.addWithRef(`l${j}`, (ctx: AnyChain) => ({
			tag: "BookLoaned",
			payload: { day: j },
			backlinks: { book: ctx.refs[b], member: ctx.refs[m] },
		}))
	}
	return chain
}

export interface Seeded {
	/** The book the lineage ("open loans") query asks about. */
	readonly targetBook: string
	/** The isbn the payload-predicate query asks for. */
	readonly targetIsbn: string
	/** Loans that trace to `targetBook`. */
	readonly loansOfTarget: number
	/** Members (the by-tag query's rows). */
	readonly members: number
}

/** The rows each query must return on a seeded store (the bench checks them, so a broken query does not look fast). */
export const expectedRows = (kind: QueryKind, s: Seeded): number =>
	kind === "tag" ? s.members : kind === "lineage" ? s.loansOfTarget : 1

/**
 * Fills `store` with `n` source events, appended in chains of 100: a fifth
 * books, a tenth members, the rest loans spread over every book (so each book
 * has about 3.5 loans; the target book is book 0).
 */
export const seed = (n: number) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		const books = Math.floor(n / 5)
		const members = Math.floor(n / 10)
		const loans = n - books - members
		const targetIsbn = `isbn-${unique()}`

		/** Appends `count` events in chains of 100; returns their ids in order. */
		const appendBatched = (count: number, add: (chain: AnyChain, i: number) => AnyChain) =>
			Effect.gen(function* () {
				const ids: Array<string> = []
				for (let start = 0; start < count; start += 100) {
					let chain: AnyChain = DraftEventChain.create(registry)
					const end = Math.min(count, start + 100)
					for (let i = start; i < end; i++) chain = add(chain, i)
					const result = yield* appendChain(chain)
					for (let i = start; i < end; i++) ids.push(result.namedIds[`e${i}`])
				}
				return ids
			})

		const bookIds = yield* appendBatched(books, (chain, i) =>
			chain.addWithRef(`e${i}`, {
				tag: "BookAdded",
				payload: { title: `title ${i}`, isbn: i === 0 ? targetIsbn : `isbn-${unique()}` },
				backlinks: {},
			})
		)
		const memberIds = yield* appendBatched(members, (chain, i) =>
			chain.addWithRef(`e${i}`, { tag: "MemberRegistered", payload: { name: `member ${i} ${unique()}` }, backlinks: {} })
		)
		let loansOfTarget = 0
		yield* appendBatched(loans, (chain, i) => {
			const book = bookIds[i % books]!
			if (i % books === 0) loansOfTarget++
			return chain.addWithRef(`e${i}`, {
				tag: "BookLoaned",
				payload: { day: i },
				backlinks: { book, member: memberIds[Math.floor(i / books) % members]! },
			})
		})
		return { targetBook: bookIds[0]!, targetIsbn, loansOfTarget, members } satisfies Seeded
	})

/** The three query shapes: by tag, by lineage (`OpenLoans`-shaped), with a payload predicate. */
export const queries = {
	tag: (_s: Seeded) => [makeLineageEventFilter(registry, "MemberRegistered")],
	lineage: (s: Seeded) => [
		// `any`: a branded id from a dynamic chain
		makeLineageEventFilter(registry, "BookLoaned", { tracesTo: { BookAdded: [s.targetBook as any] } }),
	],
	payload: (s: Seeded) => [
		makeLineageEventFilter(registry, "BookAdded", { payload: { "==": [{ var: "isbn" }, s.targetIsbn] } }),
	],
} as const

export type QueryKind = keyof typeof queries

/** Runs one query to completion; returns the number of rows. */
export const runQuery = (kind: QueryKind, s: Seeded) =>
	Effect.gen(function* () {
		const store = yield* EventStore
		// `any`: filters of several shapes
		const stream = yield* store.queryStream(queries[kind](s) as any)
		const rows = yield* Stream.runCollect(stream)
		return rows.length
	})
