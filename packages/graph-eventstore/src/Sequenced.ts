import { Schema as S } from "effect"

import { SequenceNumberSchema } from "./GraphEventStoreClient.js"

import type { SequenceNumber } from "./GraphEventStoreClient.js"

/**
 * A store position as a sequence number: the commit token a command returns
 * and the frontier an answer carries until opaque positions land (T27a, DR-07).
 *
 * This is the one place T27a changes: it replaces `Sequenced` with a
 * `Position` wherever a command result or an answer carries one.
 */
export class Sequenced extends S.TaggedClass<Sequenced>()("Sequenced", {
	sequence: SequenceNumberSchema,
}) {
	static of(sequence: SequenceNumber): Sequenced {
		return new Sequenced({ sequence })
	}
}
