/**
 * The Lending domain: loans and returns. Its tags link across the seam into
 * Catalog (`BookAdded`, `MemberRegistered`), by tag name: `Registry.define`
 * checks the names against every domain it is given.
 *
 * The seam events are `BookLoaned`'s two backlinks into Catalog: they live
 * here, with the domain that links, never in the domain that is linked.
 */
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
