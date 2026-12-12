/**
 * The Lending domain: loans and returns. Its tags link across the seam into
 * Catalog (`BookAdded`, `MemberRegistered`), by tag name: `Registry.define`
 * checks the names against every domain it is given.
 *
 * The seam events are `BookLoaned`'s two backlinks into Catalog: they live
 * here, with the domain that links, never in the domain that is linked.
 */
// A copy of packages/graph-eventstore/examples/library/lending.ts, owned here so the published package reaches the
// core by its package name only (T47); keep the two in step.
export const lending = {
	BookLoaned: {
		payload: {},
		backlinks: { book: "BookAdded", member: "MemberRegistered" },
		oneFactPer: ["book", "member"],
	},
	BookReturned: {
		payload: {},
		backlinks: { loan: "BookLoaned" },
		oneFactPer: ["loan"],
	},
} as const
