/** @effect-diagnostics floatingEffect:skip-file */
/**
 * Type tests for T29 (first half): a read event is plain data. Checked by
 * `pnpm typecheck`, not run.
 */
import { Effect, Option, Schema as S } from "effect"

import { EventRegistry } from "../EventRegistry.js"
import { Position } from "../Position.js"

import type { StoredEvent, StoredEventSingle } from "../Event.js"
import type { EncodedEventNode } from "../EventStore.js"
import type { EventIdBrand } from "../GraphNode.js"

const registry = new EventRegistry()
	.add("BookAdded", { payload: S.Struct({ title: S.String }), backlinks: {} })
	.add("MemberRegistered", { payload: S.Struct({ name: S.String }), backlinks: {} })
	.add("BookLoaned", {
		payload: S.Struct({ days: S.Number }),
		backlinks: { book: "BookAdded" },
	})
	.addBacklink("BookLoaned", {
		key: "member",
		target: "MemberRegistered",
		migrate: () => Effect.succeed(Option.none()),
	})
	.seal()

/** A struct any Schema can encode: plain fields, no effects, no proxies. */
const Loan = S.Struct({
	id: S.String,
	tag: S.Literal("BookLoaned"),
	payload: S.Struct({ days: S.Number }),
	occurredAt: S.DateTimeUtc,
	parents: S.Struct({ book: S.String, member: S.optional(S.String) }),
	ancestors: S.Array(S.String),
	stored: S.Struct({ position: Position, persistedAt: S.DateTimeUtc }),
})

declare const loan: StoredEventSingle<typeof registry, "BookLoaned">

// An event is assignable to the struct, and encodes with it.
const asStruct: typeof Loan.Type = loan
void asStruct
void S.encodeSync(Loan)(loan)

// `parents`: a required key is the parent's id; an optional key may be absent.
const book: EventIdBrand<"BookAdded"> = loan.parents.book
const member: EventIdBrand<"MemberRegistered"> | undefined = loan.parents.member
void [book, member]
// @ts-expect-error -- an optional parent may be absent
const bareMember: EventIdBrand<"MemberRegistered"> = loan.parents.member
void bareMember

// The fields the plain event no longer carries.
// @ts-expect-error -- ghosts are opt-in (T29's second half), not on the event
void loan.backlinks
// @ts-expect-error -- one `parents` field
void loan.immediateBacklinkIds
// @ts-expect-error -- the stored record is on `EncodedEventNode`
void loan.encodedBacklinks
// @ts-expect-error -- the stored bytes are on `EncodedEventNode`
void loan.encodedPayload
// @ts-expect-error -- `syncedAt` left the event (B19)
void loan.syncedAt
// @ts-expect-error -- the store's order is `stored.position`
void loan.sequenceNumber
// @ts-expect-error -- recorded time is `stored.persistedAt`
void loan.persistedAt

// A union of tags discriminates on `tag`.
declare const any: StoredEvent<typeof registry, "BookAdded" | "BookLoaned">
if (any.tag === "BookLoaned") {
	const days: number = any.payload.days
	void days
} else {
	const title: string = any.payload.title
	void title
}

// The stored form keeps the stored record, the bytes and what the store recorded.
declare const encoded: EncodedEventNode<"BookLoaned">
const storedParents: Readonly<Record<string, string>> = encoded.parents
const position: Position = encoded.stored.position
void [storedParents, position, encoded.encodedPayload, encoded.ancestors, encoded.rev]
