/**
 * A projector's latency requirement (docs/plans/2026-10-15-projector-freshness-sla.md
 * §2.1): the p99 apply latency it promises (event persisted → the checkpoint
 * that includes it committed), and what follows from it at runtime on the
 * shared feed: how long a consumer lingers for more after the first available
 * item, how many events one batch carries, and the priority of its
 * transaction and catch-up permits.
 *
 * Three named tiers carry the defaults (D1); `Freshness.of(duration)` takes an
 * explicit budget and derives the tier word, the linger and the batch from it.
 * Declarations hash and serialise the requirement as `FreshnessRecord`
 * (milliseconds), never as `Duration`s.
 *
 * Whether a writer's read may wait on the projector (`waited`) is declared
 * beside the tier but apart from it (interactive scope audit §5.1,
 * docs/plans/2026-11-01-interactive-scope-audit.md): the tier is the promise
 * to every reader, `waited` puts the schema in gql-api's `CONSISTENCY_SCHEMAS`.
 * It defaults to INTERACTIVE only (no NEAR schema blocks a writer's read,
 * owner 2026-11-01); `Freshness.notWaited` takes an INTERACTIVE projector
 * fed mostly by field data out of the waited set. It is a read-side property:
 * not in `FreshnessRecord`, so it changes no setup hash and replays nothing.
 *
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 */
import { Duration, Schema as S } from "effect"

/** The three named requirements. The words are the UI's and the alerts'. */
export const Tier = S.Literals(["INTERACTIVE", "NEAR", "ANALYTIC"])
export type Tier = typeof Tier.Type

/** Transaction and catch-up priority: 0 is served first. Derived from the tier unless overridden. */
export const Priority = S.Literals([0, 1, 2])
export type Priority = typeof Priority.Type

export interface Freshness {
	/** The latency requirement: p99 apply latency, event persisted → checkpoint committed. */
	readonly requirement: Duration.Duration
	/** How long a consumer waits for more after the first available item. Zero: apply at once. */
	readonly linger: Duration.Duration
	/** The most events one batch (one transaction) carries. */
	readonly maxBatch: number
	readonly priority: Priority
	/** The word the console and gql-api use; derived from the requirement when given a Duration. */
	readonly tier: Tier
	/**
	 * Whether gql-api may block a writer's read on this projector (its schema
	 * in `CONSISTENCY_SCHEMAS`, through the generated freshness map). Defaults
	 * to the INTERACTIVE tier only. Not part of `FreshnessRecord`.
	 */
	readonly waited: boolean
}

/** Whether a tier is waited on unless the declaration says otherwise: INTERACTIVE only. */
export const waitedByDefault = (tier: Tier): boolean => tier === "INTERACTIVE"

const make = (
	tier: Tier,
	requirement: Duration.Input,
	linger: Duration.Input,
	maxBatch: number,
	priority: Priority
): Freshness => ({
	tier,
	requirement: Duration.fromInputUnsafe(requirement),
	linger: Duration.fromInputUnsafe(linger),
	maxBatch,
	priority,
	waited: waitedByDefault(tier),
})

const INTERACTIVE = make("INTERACTIVE", "1 second", Duration.zero, 200, 0)
const NEAR = make("NEAR", "5 seconds", "300 millis", 500, 1)
const ANALYTIC = make("ANALYTIC", "1 minute", "2 seconds", 1_000, 2)

const byTier: Readonly<Record<Tier, Freshness>> = { INTERACTIVE, NEAR, ANALYTIC }

/** The tier word of a requirement: ≤ 1 s INTERACTIVE, ≤ 10 s NEAR, else ANALYTIC. */
export const tierOf = (requirement: Duration.Duration): Tier =>
	Duration.isLessThanOrEqualTo(requirement, Duration.seconds(1))
		? "INTERACTIVE"
		: Duration.isLessThanOrEqualTo(requirement, Duration.seconds(10))
			? "NEAR"
			: "ANALYTIC"

export const Freshness = {
	/** A user is waiting right after writing: apply at once. */
	INTERACTIVE,
	/** Read soon after writing, or by other users within seconds. */
	NEAR,
	/** Figures and pages read later; a minute is fine. */
	ANALYTIC,

	/**
	 * An explicit budget. The tier word, linger and batch follow from it (the
	 * linger at most a tenth of the requirement, never above the tier's);
	 * `linger`, `maxBatch`, `priority` and `waited` may be overridden.
	 */
	of: (
		requirement: Duration.Input,
		overrides: {
			readonly linger?: Duration.Input
			readonly maxBatch?: number
			readonly priority?: Priority
			readonly waited?: boolean
		} = {}
	): Freshness => {
		const r = Duration.fromInputUnsafe(requirement)
		const base = byTier[tierOf(r)]
		return {
			...base,
			requirement: r,
			linger:
				overrides.linger === undefined
					? Duration.min(base.linger, Duration.millis(Math.floor(Duration.toMillis(r) / 10)))
					: Duration.fromInputUnsafe(overrides.linger),
			maxBatch: overrides.maxBatch ?? base.maxBatch,
			priority: overrides.priority ?? base.priority,
			waited: overrides.waited ?? base.waited,
		}
	},

	/**
	 * The same requirement, never waited on by a writer's read: an INTERACTIVE
	 * projector whose tags are field data no dashboard act writes (interactive
	 * scope audit §8 step 3). Its readers are re-read at its horizon instead.
	 */
	notWaited: (freshness: Freshness): Freshness => ({ ...freshness, waited: false }),
} as const

/**
 * What a declaration records (setup hash, console, gql-api codegen): milliseconds, not Durations.
 * `waited` is left out on purpose: it is not the runtime's, and a change to it must not move the setup hash.
 */
export const FreshnessRecord = S.Struct({
	tier: Tier,
	requirementMs: S.Int.check(S.isGreaterThan(0)),
	lingerMs: S.Int.check(S.isGreaterThanOrEqualTo(0)),
	maxBatch: S.Int.check(S.isGreaterThan(0)),
	priority: Priority,
})
export type FreshnessRecord = typeof FreshnessRecord.Type

export const toRecord = (f: Freshness): FreshnessRecord => ({
	tier: f.tier,
	requirementMs: Duration.toMillis(f.requirement),
	lingerMs: Duration.toMillis(f.linger),
	maxBatch: f.maxBatch,
	priority: f.priority,
})

/** A record read back: `waited` is not recorded, so it takes the tier's default. */
export const fromRecord = (r: FreshnessRecord): Freshness => ({
	tier: r.tier,
	requirement: Duration.millis(r.requirementMs),
	linger: Duration.millis(r.lingerMs),
	maxBatch: r.maxBatch,
	priority: r.priority,
	waited: waitedByDefault(r.tier),
})

/** One step lower (a bulk-dominated batch, §3.3), never below ANALYTIC's. */
export const lower = (p: Priority): Priority => (p === 0 ? 1 : 2)
