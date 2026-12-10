import { Layer, Option } from "effect"

import { ListenableKeyValueStore } from "./ListenableKeyValueStore.js"

import type { ListenableKV } from "./ListenableKeyValueStore.js"

/**
 * In-memory {@link ListenableKV} — a Map plus a listener set.
 *
 * Used by the test suite and usable anywhere a non-persistent store is fine.
 * Sharing one instance between two event store layers simulates two JS
 * runtimes over the same MMKV file (writes by one fire the other's listener).
 */
export const makeMemoryListenableKV = (): ListenableKV => {
	const data = new Map<string, string>()
	const listeners = new Set<(changedKey: string) => void>()

	const notify = (key: string) => {
		for (const listener of listeners) listener(key)
	}

	return {
		getString: (key) => Option.fromNullishOr(data.get(key)),
		set: (key, value) => {
			data.set(key, value)
			notify(key)
		},
		remove: (key) => {
			const existed = data.delete(key)
			if (existed) notify(key)
			return existed
		},
		contains: (key) => data.has(key),
		getAllKeys: () => [...data.keys()],
		listen: (cb) => {
			listeners.add(cb)
			return { remove: () => listeners.delete(cb) }
		},
	}
}

/** Layer providing a fresh in-memory {@link ListenableKeyValueStore}. */
export const MemoryListenableKVLayer = Layer.sync(ListenableKeyValueStore, makeMemoryListenableKV)

/** Layer wrapping an existing {@link ListenableKV} instance (e.g. a shared one). */
export const ListenableKVLayerFrom = (kv: ListenableKV) =>
	Layer.succeed(ListenableKeyValueStore, kv)
