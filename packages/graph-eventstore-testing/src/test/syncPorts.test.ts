import { describe, expect, it } from "vitest"

// The core's own sync ports, by relative path: a test, never published.
import * as Core from "../../../graph-eventstore/src/SyncPorts.js"
import { stored } from "../internal/fixtures.js"
import { EventNotFoundInRemoteError, Fetcher, SyncInbox, SyncQueue, SyncStatus } from "../internal/syncPorts.js"

// The keys this package declares (T47) must reach the slots the core's store layers fill.
describe("the sync ports owned by graph-eventstore-testing", () => {
	it("use the core's service keys", () => {
		expect(SyncQueue.key).toBe(Core.SyncQueue.key)
		expect(SyncInbox.key).toBe(Core.SyncInbox.key)
		expect(SyncStatus.key).toBe(Core.SyncStatus.key)
		expect(Fetcher.key).toBe(Core.Fetcher.key)
	})

	it("fail with the core's not-found tag", () => {
		const { id: eventId } = stored("Thing", { name: "x" }, {})
		const ours = new EventNotFoundInRemoteError({ eventId })
		const core = new Core.EventNotFoundInRemoteError({ eventId })
		expect(ours._tag).toBe(core._tag)
		expect({ ...ours }).toEqual({ ...core })
	})
})
