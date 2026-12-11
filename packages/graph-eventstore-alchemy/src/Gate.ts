/**
 * `Graph.gate`: the pre-deploy checks, owned by the deploy (L07,
 * `docs/architecture/alchemy-integration.md` §3.2). It fails the plan, before
 * anything is applied, on:
 *
 * - **the rule lock** (V09): a locked rule deleted, weakened or downgraded
 *   (`Lock.compare` of `graph-eventstore-testing/laws` against the lock file);
 * - **the domain lint** (R02): a cross-domain link, cycle or rule finding the
 *   baseline file does not accept (`DomainLint.checkDomainMap`);
 * - **registry evolution**: a registry that cannot read what the deployed one
 *   wrote (`Registry.evolution` against the description the last deploy
 *   recorded): a tag removed, a revision lowered, a backlink key or target
 *   removed.
 *
 * {@link check} is the plain function (a CLI or a test calls it with no
 * Alchemy); {@link gate} is the stack's Resource. A Resource, not an Action:
 * the evolution check reads back the registry the last deploy recorded, which
 * only a resource's state holds. Its props are the registry fingerprint and
 * description, the lock's hash and what the lock and lint found, so a deploy
 * with nothing changed plans nothing.
 *
 * @module
 */
import { Data, Effect, Layer } from "effect"
import { DomainLint, DomainMap, Registry } from "graph-eventstore"
import { Lock } from "graph-eventstore-testing/laws"

import { Provider, Resource } from "./internal/alchemy.js"

import type { Model } from "graph-eventstore"

/** What {@link gate} and {@link check} take beside the model. */
export interface GateOptions {
	/** The model's rule lock file (V09, `Verify.model`'s `lock`); no lock check without it. */
	readonly lock?: string
	/** The domain lint (R02); no lint without it. */
	readonly domains?: {
		/** The baseline file (`DomainLint.baselineOf`). */
		readonly baseline: string
		readonly rules?: ReadonlyArray<DomainLint.DomainRule>
		readonly map?: DomainMap.DomainMapOptions
	}
}

/** The props of a {@link GateResource}: what the checks found, as data. */
export interface GateProps {
	readonly model: string
	readonly registry: {
		readonly fingerprint: string
		readonly description: Registry.RegistryDescription
	}
	/** The lock file and the hash of what it holds (`Lock.hash`), when a lock is given and readable. */
	readonly lock: { readonly path: string; readonly hash: string | null } | null
	/** The domain baseline file, when the lint runs. */
	readonly baseline: string | null
	/** What fails the gate from the lock and the lint, one message each; empty when they pass. */
	readonly findings: ReadonlyArray<string>
}

/** What a {@link GateResource} reports once passed: the inputs it passed with. */
export interface GateAttributes {
	readonly model: string
	readonly fingerprint: string
	readonly lockHash: string | null
}

export type GateResource = Resource<"GraphEventStore.Gate", GateProps, GateAttributes>

export const GateResource = Resource<GateResource>("GraphEventStore.Gate")

/** The gate refused a deploy: every finding, one per line. */
export class GateFailed extends Data.TaggedError("GateFailed")<{
	readonly model: string
	readonly findings: ReadonlyArray<string>
}> {
	get message() {
		return `The deploy gate of ${this.model} failed:\n${this.findings.map((f) => `- ${f}`).join("\n")}`
	}
}

const readText = (path: string): Effect.Effect<string | undefined, unknown> =>
	Effect.tryPromise(async () => {
		const fs = await import("node:fs/promises")
		return fs.readFile(path, "utf8").catch((error: unknown) => {
			if ((error as { code?: unknown } | null)?.code === "ENOENT") return undefined
			throw error
		})
	})

const lockCheck = (model: Model.Model, path: string) =>
	Effect.gen(function* () {
		const text = yield* readText(path)
		if (text === undefined)
			return { hash: null, findings: [`rule lock: no lock file at ${path}; write it with ${Lock.UPDATE_ENV}=1 outside CI`] }
		const locked = yield* Effect.try(() => Lock.parse(text))
		const comparison = Lock.compare(locked, yield* Lock.of(model))
		return {
			hash: yield* Lock.hash(locked),
			findings: comparison.failures.map((f) => `rule lock: ${f.rule}: ${f.detail}`),
		}
	}).pipe(Effect.catch((error) => Effect.succeed({ hash: null, findings: [`rule lock: ${path} is not a lock file: ${String(error)}`] })))

const lintCheck = (model: Model.Model, domains: NonNullable<GateOptions["domains"]>) =>
	Effect.gen(function* () {
		const text = yield* readText(domains.baseline)
		if (text === undefined) return [`domain lint: no baseline file at ${domains.baseline}`]
		const map = DomainMap.domainMap(model.registry, domains.map)
		return DomainLint.checkDomainMap(map, text, domains.rules).map((f) => `domain lint: ${f.message}`)
	}).pipe(Effect.catch((error) => Effect.succeed([`domain lint: cannot read ${domains.baseline}: ${String(error)}`])))

/**
 * The gate's inputs, checked: the registry's fingerprint and description, the
 * lock's hash, and what the lock and the lint found. No Alchemy; the files
 * are read with `node:fs`.
 */
export const check = (model: Model.Model, options: GateOptions = {}): Effect.Effect<GateProps> =>
	Effect.gen(function* () {
		const lock = options.lock === undefined ? undefined : yield* lockCheck(model, options.lock)
		const lint = options.domains === undefined ? [] : yield* lintCheck(model, options.domains)
		return {
			model: model.name,
			registry: {
				fingerprint: Registry.fingerprint(model.registry),
				description: Registry.describe(model.registry),
			},
			lock: options.lock === undefined ? null : { path: options.lock, hash: lock!.hash },
			baseline: options.domains?.baseline ?? null,
			findings: [...(lock?.findings ?? []), ...lint],
		}
	})

/** What fails a deploy from `olds` (deployed, if any) to `news`: the findings, then the registry's evolution. */
export const failures = (olds: GateProps | undefined, news: GateProps): ReadonlyArray<string> => [
	...news.findings,
	...(olds === undefined
		? []
		: Registry.evolution(olds.registry.description, news.registry.description).map(
				(i) => `registry evolution: ${i.message}`
			)),
]

/**
 * The model's gate in a stack. Pass it to `StoreSchema` (`gate`) so the
 * schema is applied only once it passed:
 *
 *     const gate = yield* Graph.gate(Company, { lock: "./Company.lock.json",
 *                                               domains: { baseline: "./Company.domains.txt" } })
 */
export const gate = (model: Model.Model, options: GateOptions = {}) => GateResource(`${model.name}Gate`, check(model, options))

const refuse = (olds: GateProps | undefined, news: GateProps) => {
	const found = failures(olds, news)
	return found.length === 0 ? Effect.void : Effect.fail(new GateFailed({ model: news.model, findings: found }))
}

/** `Graph.gate`'s provider: the same in `alchemy deploy` and `alchemy dev` (it touches nothing remote). */
export const GateProvider = (): Layer.Layer<Provider.Provider<GateResource>> =>
	Provider.succeed(GateResource, {
		// Plan time: a failing gate fails the plan, before anything is applied.
		diff: ({ olds, news }) => refuse(olds, news as GateProps),
		// A first deploy has no diff: check here too (no previous registry to evolve from).
		reconcile: ({ olds, news }) =>
			refuse(olds, news).pipe(
				Effect.as({ model: news.model, fingerprint: news.registry.fingerprint, lockHash: news.lock?.hash ?? null })
			),
		delete: () => Effect.void,
	}) as Layer.Layer<Provider.Provider<GateResource>>
