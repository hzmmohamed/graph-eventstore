/**
 * What the suite and the laws take from the core beyond its root entry, in one place (T46; settled for
 * publishing by T47). Every line is either an export of a core entry (`graph-eventstore`, or the store kit
 * `graph-eventstore/internal`, which is not public API) or a copy owned here:
 *
 * - the sync ports' service keys and `EventNotFoundInRemoteError` (`syncPorts.ts`): DR-15 keeps the core's sync
 *   values outside every published entry point through 0.1, so this package declares the same keys;
 * - the core's test fixtures the suite shares (`fixtures.ts`) and the library registry (`../library/`).
 *
 * The in-memory projector the local-only case used is gone from the suite: the case reads the events instead.
 * Nothing here is exported by the package's entries.
 */
import { Filter } from "graph-eventstore"
import type { Rule } from "graph-eventstore"


export {
	decodePosition,
	deprecationOf,
	encodePosition,
	eventIdFields,
	Footprint,
	isCanonicalValue,
	paramsFor,
	resolveChain,
	sequenceRange,
	toWireEventId,
} from "graph-eventstore/internal"
export type { FetchEventResponse, FoldKind, ParamsOf, ResolvedEvent } from "graph-eventstore/internal"

export const and = Filter.and
export const or = Filter.or
export const tag = Filter.tag

export type AnyRule = Rule.AnyRule
export type Kind = Rule.Kind
export type Merge = Rule.Merge

export { EventNotFoundInRemoteError, Fetcher, SyncInbox, SyncQueue, SyncStatus } from "./syncPorts.js"
export { pendingIds, stored, storedFormOf } from "./fixtures.js"
export { BOOK, libraryRegistry, MARY, seedLibrary } from "../libraryRegistry.js"
export type { LibraryRegistry } from "../libraryRegistry.js"
