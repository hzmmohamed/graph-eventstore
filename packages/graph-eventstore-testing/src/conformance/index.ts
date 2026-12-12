/**
 * The conformance suite (T03): every contract case, run on one store from one
 * place. A store test file calls `runConformance` once with its layer, its
 * capabilities and the divergences it has today; every store runs the same
 * case list, and what a store lacks shows as skipped cases or as `it.fails`
 * cases named by bug id.
 */
import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Layer, Option, Schema as S } from "effect"

import { EventRegistry, EventStore, Prunable, Sequenced } from "graph-eventstore"
import { SyncInbox, SyncQueue, SyncStatus } from "../internal/coreSource.js"
import type { EventStoreReader, LocalOnlyOptions, SealedEventRegistry } from "graph-eventstore"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeAppendContract } from "./appendContract.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"
import { describeCanonicalFormContract } from "./canonicalFormContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeDeliveryContract } from "./deliveryContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
import { describeFluentFilterContract } from "./fluentFilterContract.js"
import { describeIdsReadContract } from "./idsReadContract.js"
import { describeLocalOnlyContract } from "./localOnlyContract.js"
import { describeMultiFilterContract } from "./multiFilterContract.js"
import { describePendingChainsContract } from "./pendingChainsContract.js"
import { describePositionContract } from "./positionContract.js"
import { describeQueryContract } from "./queryContract.js"
import { describeQueryWindowContract } from "./queryWindowContract.js"
import { describeReadContract } from "./readContract.js"
import { describeReplicationContract } from "./replicationContract.js"
import { describeSubscribeContract } from "./subscribeContract.js"
import { describeUnionCommutativityContract } from "./unionCommutativityContract.js"

import type { CapabilitiesOf, Capability, KnownGap } from "./capabilities.js"
import { notLive, subscribes } from "./store.js"
import type {
	ConformanceLayerFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "./store.js"

export * from "./capabilities.js"
export type {
	ConformanceLayerFactory,
	ConformanceStore,
	ConformanceViewsFactory,
} from "./store.js"
export { describeUnionCommutativityContract } from "./unionCommutativityContract.js"

const capabilityRegistry = new EventRegistry()
	.add("Thing", { domain: "Test", payload: S.Struct({ name: S.String }), backlinks: {} })

/**
 * The capabilities a store declares are the ones its layer provides (the type
 * fixes them, see `CapabilitiesOf`; this checks the built layer agrees), and
 * the members no store implements are gone from the core.
 */
const describeCapabilities = (subject: ConformanceStore) =>
	describe(`${subject.name}: capabilities`, () => {
		it.effect("the layer provides exactly the declared capabilities", () =>
			Effect.gen(function* () {
				const context = yield* Layer.build(subject.layer(capabilityRegistry))
				expect({
					sequenced: Option.isSome(Context.getOption(context, Sequenced)),
					prunable: Option.isSome(Context.getOption(context, Prunable)),
					syncQueue: Option.isSome(Context.getOption(context, SyncQueue)),
					syncInbox: Option.isSome(Context.getOption(context, SyncInbox)),
					syncStatus: Option.isSome(Context.getOption(context, SyncStatus)),
				}).toEqual({
					sequenced: subject.capabilities.sequenced,
					prunable: subject.capabilities.prunable,
					syncQueue: subject.capabilities.syncQueue,
					syncInbox: subject.capabilities.syncInbox,
					syncStatus: subject.capabilities.syncStatus,
				})
			}).pipe(Effect.scoped)
		)

		it.effect("the core carries no capability or sync member and no member that dies", () =>
			Effect.gen(function* () {
				const store: object = yield* EventStore
				const absent = [
					"head",
					"deleteEvents",
					"replicateFromRemote",
					"insertReplicatedEvent",
					"getPendingLocalEvents",
					"getPendingChains",
					"markEventsSynced",
					"recordSyncOutcome",
					"recordSyncFailure",
					"getParkedEvents",
					"unparkEvents",
					"localStats",
					"scopeProgress",
					"syncProgress",
				].filter((member) => member in store)
				expect(absent).toEqual([])
			}).pipe(Effect.provide(subject.layer(capabilityRegistry)))
		)
	})

/**
 * Runs every contract case on one store. `views` builds the reader and writer
 * views an application wires (see `ConformanceViewsFactory`); without it their
 * case is skipped.
 */
export const runConformance = <Caps extends Capability>(
	name: string,
	layer: (
		registry: SealedEventRegistry,
		options?: LocalOnlyOptions
	) => Layer.Layer<EventStore | EventStoreReader | Caps, unknown>,
	capabilities: CapabilitiesOf<Caps>,
	knownBugs: ReadonlyArray<KnownGap> = [],
	views?: ConformanceViewsFactory,
	options: { readonly live?: boolean } = {}
) => {
	const subject: ConformanceStore = {
		name,
		// A case that needs a capability `Caps` leaves out is skipped by
		// `capabilities`, which the type ties to `Caps`.
		layer: layer as ConformanceLayerFactory,
		capabilities,
		knownBugs,
		...(views === undefined ? {} : { views }),
		...(options.live === undefined ? {} : { live: options.live }),
	}
	const live = subscribes(subject)
	describe(`${name}: conformance`, () => {
		describeCapabilities(subject)
		describeQueryWindowContract(subject)
		if (live) describeSubscribeContract(subject)
		else describe.skip(`${name}: subscribe ${notLive}`, () => {})
		describeAdvisoryReadContract(subject)
		describePositionContract(subject)
		describeIdsReadContract(subject)
		describeEncodedReadContract(subject)
		describeLocalOnlyContract(subject)
		describeDeleteContract(subject)
		describeUnionCommutativityContract(subject)
		describeBacklinkTagContract(subject)
		describeAppendContract(subject)
		describeMultiFilterContract(subject)
		describeFluentFilterContract(subject)
		describeReadContract(subject)
		if (live) describeDeliveryContract(subject)
		else describe.skip(`${name}: delivery ${notLive}`, () => {})
		describeQueryContract(subject)
		describeReplicationContract(subject)
		describeCanonicalFormContract(subject)
		describePendingChainsContract(subject)
	})
}
