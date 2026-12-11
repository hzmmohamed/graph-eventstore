/**
 * The conformance suite (T03): every contract case, run on one store from one
 * place. A store test file calls `runConformance` once with its layer, its
 * capabilities and the divergences it has today; every store runs the same
 * case list, and what a store lacks shows as skipped cases or as `it.fails`
 * cases named by bug id.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema as S } from "effect"

import { EventRegistry } from "../../EventRegistry.js"
import { EventStore } from "../../GraphEventStoreClient.js"
import { describeAdvisoryReadContract } from "./advisoryReadContract.js"
import { describeAppendContract } from "./appendContract.js"
import { describeBacklinkTagContract } from "./backlinkTagContract.js"
import { describeCanonicalFormContract } from "./canonicalFormContract.js"
import { describeDeleteContract } from "./deleteContract.js"
import { describeDeliveryContract } from "./deliveryContract.js"
import { describeEncodedReadContract } from "./encodedReadContract.js"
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

import type { Capabilities, KnownGap } from "./capabilities.js"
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
 * What a declared capability means today: a store that does not declare
 * `syncStatus` still carries its members, and they die. T28 takes them off the
 * core; this case then asserts they are absent instead.
 */
const describeCapabilities = (subject: ConformanceStore) =>
	describe(`${subject.name}: capabilities`, () => {
		it.effect.skipIf(subject.capabilities.syncStatus)(
			"without syncStatus, the sync-status members die",
			() =>
				Effect.gen(function* () {
					const store = yield* EventStore
					const dies = [
						Exit.hasDies(yield* Effect.exit(store.recordSyncFailure([], "refused", 1))),
						Exit.hasDies(yield* Effect.exit(store.getParkedEvents())),
						Exit.hasDies(yield* Effect.exit(store.scopeProgress([]))),
					]
					expect(dies).toEqual([true, true, true])
				}).pipe(Effect.provide(subject.layer(capabilityRegistry)))
		)
	})

/**
 * Runs every contract case on one store. `views` builds the reader and writer
 * views an application wires (see `ConformanceViewsFactory`); without it their
 * case is skipped.
 */
export const runConformance = (
	name: string,
	layer: ConformanceLayerFactory,
	capabilities: Capabilities,
	knownBugs: ReadonlyArray<KnownGap> = [],
	views?: ConformanceViewsFactory
) => {
	const subject: ConformanceStore = {
		name,
		layer,
		capabilities,
		knownBugs,
		...(views === undefined ? {} : { views }),
	}
	describe(`${name}: conformance`, () => {
		describeCapabilities(subject)
		describeQueryWindowContract(subject)
		describeSubscribeContract(subject)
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
		describeReadContract(subject)
		describeDeliveryContract(subject)
		describeQueryContract(subject)
		describeReplicationContract(subject)
		describeCanonicalFormContract(subject)
		describePendingChainsContract(subject)
	})
}
