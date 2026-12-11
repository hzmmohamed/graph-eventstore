/**
 * Resolving a draft chain into content-addressed events (T18).
 *
 * Every store's `append` starts here: each payload is encoded through its
 * declared schema, each backlink resolved to an id (a `NodeRef` to an earlier
 * node of the chain, or an id given as is), and each event's id computed as
 * `hashEvent(tag, encoded payload, occurredAt, resolved backlinks)`. The chain
 * is topologically ordered (refs point backward), so one pass resolves and
 * hashes every node.
 *
 * `occurredAt` is part of the hash and must equal the stored value, so a node
 * without one takes `now`, resolved once by the caller and reused for both.
 */
import { Effect, Schema } from "effect"

import { decodeFailureOf } from "./ChainDecodeFailure.js"
import { ChainExecutionError, isInputSlot, isNodeRef } from "./DraftEventChain.js"
import { PayloadNotCanonical, deriveOccurrenceNonce, drawCommandSeed, hashEvent, normalizePayload } from "./EventHash.js"
import { identityOf } from "./EventRegistry.js"

import type { DateTime } from "effect"
import type { SealedEventRegistry } from "./EventRegistry.js"

/** What resolution reads of a draft chain's node (a `DraftEventChain`'s `nodes`). */
export interface DraftChainNode {
	readonly name: string | null
	readonly tag: string
	readonly payload: unknown
	/** Key → `NodeRef`, input slot, or an event id given as is. */
	readonly backlinks: object
	readonly occurredAt?: DateTime.Utc
}

/** What resolution reads of a draft chain. */
export interface DraftChain {
	readonly nodes: ReadonlyArray<DraftChainNode>
}

/** One node of a chain, resolved: its id is fixed. */
export interface ResolvedEvent {
	readonly id: string
	/** The node's name in the chain, or `null` for an anonymous node. */
	readonly name: string | null
	readonly tag: string
	/** The payload encoded through the event's declared schema and normalised (`normalizePayload`): what is hashed and stored. */
	readonly encodedPayload: unknown
	/**
	 * The payload revision the payload was encoded with (`docs/spec/event-id.md`
	 * §2): stored as `rev` beside the event, outside the preimage.
	 */
	readonly rev: number
	readonly occurredAt: DateTime.Utc
	/** Backlinks as written, key → parent id. */
	readonly backlinks: Readonly<Record<string, string>>
}

/** A chain, resolved: its events in chain order and the ids of its named nodes. */
export interface ResolvedChain {
	readonly events: ReadonlyArray<ResolvedEvent>
	readonly namedIds: Readonly<Record<string, string>>
}

/** Encodes one node's payload; a payload that failed to decode when the chain was built fails here (`add` does not throw on it). */
const encodePayload = (
	registry: SealedEventRegistry,
	node: DraftChainNode
): Effect.Effect<unknown, ChainExecutionError> => {
	const decodeFailure = decodeFailureOf(node)
	if (decodeFailure !== undefined) {
		return Effect.fail(
			new ChainExecutionError({
				refName: node.name ?? node.tag,
				message: `Payload decoding failed for node "${node.name ?? node.tag}": ${decodeFailure}`,
			})
		)
	}
	const refName = node.name ?? node.tag
	return Schema.encodeEffect(registry.events[node.tag].payload)(node.payload).pipe(
		Effect.mapError(
			(e) =>
				new ChainExecutionError({
					refName,
					message: `Payload encoding failed for node "${refName}": ${String(e)}`,
				})
		),
		// The payload encode step's canonical normalisation (`docs/spec/event-id.md` §3):
		// NFC strings; U+0000, lone surrogates and non-finite numbers refused.
		Effect.flatMap((encoded) =>
			Effect.try({
				try: () => normalizePayload(encoded),
				catch: (e) =>
					new ChainExecutionError({
						refName,
						message: `Payload encoding failed for node "${refName}": ${e instanceof PayloadNotCanonical ? e.message : String(e)}`,
					}),
			})
		)
	)
}

/**
 * Encodes, resolves and hashes every node of `chain`, in chain order. An
 * `occurrence` tag's payload gains `$nonce`, derived from `seed` and the node's
 * index in the chain (`docs/spec/event-id.md` §4.1, §5); with no `seed`, one is
 * drawn for this call when the chain holds such a tag. Fails
 * with `ChainExecutionError` on a payload that does not encode or has no
 * canonical form (its message names the `PayloadNotCanonical` refusal), a reference to
 * a name not defined earlier, an unsatisfied input slot or a null backlink.
 */
export const resolveChain = (
	registry: SealedEventRegistry,
	chain: DraftChain,
	now: DateTime.Utc,
	seed?: Uint8Array
): Effect.Effect<ResolvedChain, ChainExecutionError> =>
	Effect.gen(function* () {
		const encoded = yield* Effect.all(chain.nodes.map((node) => encodePayload(registry, node)))
		// The command run's seed, drawn only when an occurrence tag needs one.
		let runSeed = seed
		const encodedPayloads = encoded.map((payload, i) => {
			const tag = chain.nodes[i].tag
			if (identityOf(registry, tag) !== "occurrence") return payload
			runSeed ??= drawCommandSeed()
			return { ...(payload as object), $nonce: deriveOccurrenceNonce(runSeed, tag, i) }
		})

		const events: Array<ResolvedEvent> = []
		const namedIds: Record<string, string> = {}
		const nameToId = new Map<string, string>()

		for (let i = 0; i < chain.nodes.length; i++) {
			const node = chain.nodes[i]
			const occurredAt = node.occurredAt ?? now

			const backlinks: Record<string, string> = {}
			for (const [key, value] of Object.entries(node.backlinks)) {
				if (isNodeRef(value)) {
					const resolvedId = nameToId.get(value.name)
					if (!resolvedId) {
						return yield* new ChainExecutionError({
							refName: value.name,
							message:
								`Cannot resolve reference to "${value.name}" in node "${node.name}". ` +
								`The referenced node must be defined earlier in the chain.`,
						})
					}
					backlinks[key] = resolvedId
				} else if (isInputSlot(value)) {
					return yield* new ChainExecutionError({
						refName: value.name,
						message:
							`Unsatisfied input slot "${value.name}" in node "${node.name}". ` +
							`Use provide() or compose() to satisfy all inputs before appending.`,
					})
				} else if (value == null) {
					return yield* new ChainExecutionError({
						refName: key,
						message:
							`Backlink "${key}" in node "${node.name ?? node.tag}" resolved to null. ` +
							`This usually means a ctx.refs reference pointed to a non-existent name.`,
					})
				} else {
					// An existing event id, given as is.
					backlinks[key] = value as string
				}
			}

			const id = hashEvent({ tag: node.tag, payload: encodedPayloads[i], occurredAt, backlinks })
			if (node.name !== null) {
				nameToId.set(node.name, id)
				namedIds[node.name] = id
			}
			events.push({
				id,
				name: node.name,
				tag: node.tag,
				encodedPayload: encodedPayloads[i],
				rev: registry.events[node.tag].revision ?? 0,
				occurredAt,
				backlinks,
			})
		}

		return { events, namedIds }
	})
