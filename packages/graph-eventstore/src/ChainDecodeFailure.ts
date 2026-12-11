/**
 * A chain node whose payload failed to decode while the chain was built.
 *
 * `add`/`addWithRef` do not throw on a bad payload: they keep the node, with
 * its payload as given, and record the failure on it under a private symbol.
 * Every store checks it before encoding and fails the append with a
 * `ChainExecutionError`. A symbol key survives the object spreads that
 * `compose`, `provide` and the concat family rebuild nodes with, and stays out
 * of the node's public type.
 *
 * Internal: no entry point re-exports this module.
 */
const decodeFailure: unique symbol = Symbol("graph-eventstore/ChainDecodeFailure")

type WithDecodeFailure = { readonly [decodeFailure]?: string }

/** The node, carrying the message of its payload's decode failure. */
export const withDecodeFailure = <Node extends object>(node: Node, message: string): Node => ({
	...node,
	[decodeFailure]: message,
})

/** The message of the node's payload decode failure, if its payload failed to decode. */
export const decodeFailureOf = (node: object): string | undefined =>
	(node as WithDecodeFailure)[decodeFailure]
