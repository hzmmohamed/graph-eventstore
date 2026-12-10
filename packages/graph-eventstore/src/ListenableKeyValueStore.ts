import { Context } from "effect"

import type { Option } from "effect"

/**
 * A synchronous, listenable key-value storage capability — the exact surface
 * the KV-backed graph event store needs, modeled on react-native-mmkv.
 *
 * Operations are plain synchronous functions (MMKV is synchronous JSI under
 * the hood); the event store wraps calls in `Effect.sync` at its edges. The
 * package deliberately has no MMKV dependency — the mobile app provides a
 * thin adapter around its `createMMKV()` instance, and tests use
 * {@link makeMemoryListenableKV}.
 *
 * `listen` is the cross-runtime signal: MMKV's value-changed listener fires
 * for writes made by *any* JS runtime sharing the storage file (main app,
 * Expo headless task), which is what keeps each runtime's derived in-memory
 * index fresh without any write coordination.
 */
export interface ListenableKV {
	readonly getString: (key: string) => Option.Option<string>
	readonly set: (key: string, value: string) => void
	/** Deletes the key; returns whether it existed. */
	readonly remove: (key: string) => boolean
	readonly contains: (key: string) => boolean
	readonly getAllKeys: () => ReadonlyArray<string>
	/** Registers a value-changed listener; fires with the changed key. */
	readonly listen: (cb: (changedKey: string) => void) => {
		readonly remove: () => void
	}
}

export class ListenableKeyValueStore extends Context.Service<
	ListenableKeyValueStore,
	ListenableKV
>()("ListenableKeyValueStore") {}
