/**
 * What the testing package takes from the core's source rather than from one of its entries
 * (`graph-eventstore`, `graph-eventstore/memory`, `graph-eventstore/internal`), by relative path, in one
 * place:
 *
 * - the sync ports and the in-memory projector, which DR-15 keeps outside every published entry point
 *   through 0.1 (the conformance suite's sync-port cases and the replica laws use them; 0.2 rebuilds sync);
 * - core helpers no entry exports (chain resolution, positions' encoding, the rule-parameter reader, the
 *   footprint probe, ...);
 * - the core's own test fixtures the suite shares with the core's tests (`src/test/`).
 *
 * Nothing here is exported by the testing package's entries. Publishing the package (T47) settles each line:
 * an entry of the core, or a copy owned here.
 */
export * as Footprint from "../../../graph-eventstore/src/Footprint.js"
export { resolveChain } from "../../../graph-eventstore/src/ChainResolution.js"
export type { ResolvedEvent } from "../../../graph-eventstore/src/ChainResolution.js"
export { isCanonicalValue, toWireEventId } from "../../../graph-eventstore/src/EventHash.js"
export { deprecationOf } from "../../../graph-eventstore/src/EventRegistry.js"
export { and, or, tag } from "../../../graph-eventstore/src/Filter.js"
export { foldKit } from "../../../graph-eventstore/src/Fold.js"
export type { FoldKind } from "../../../graph-eventstore/src/Fold.js"
export { InMemoryProjector } from "../../../graph-eventstore/src/InMemoryProjector.js"
export { decodePosition, encodePosition, sequenceRange } from "../../../graph-eventstore/src/Position.js"
export type { ParamsOf } from "../../../graph-eventstore/src/Query.js"
export type { AnyRule, Kind, Merge } from "../../../graph-eventstore/src/Rule.js"
export { paramsFor } from "../../../graph-eventstore/src/RuleParams.js"
export { eventIdFields } from "../../../graph-eventstore/src/StoreSchemas.js"
export { EventNotFoundInRemoteError, Fetcher, SyncInbox, SyncQueue, SyncStatus } from "../../../graph-eventstore/src/SyncPorts.js"
export type { FetchEventResponse } from "../../../graph-eventstore/src/SyncPorts.js"
export { pendingIds } from "../../../graph-eventstore/src/test/pendingEvents.js"
export { stored } from "../../../graph-eventstore/src/test/registryEvolutionFixtures.js"
export { storedFormOf } from "../../../graph-eventstore/src/test/storedForm.js"
export { BOOK, libraryRegistry, MARY, seedLibrary } from "../../../graph-eventstore/src/test/libraryFixture.js"
export type { LibraryRegistry } from "../../../graph-eventstore/src/test/libraryFixture.js"
