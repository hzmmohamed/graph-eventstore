/** Small statistics for the runtime benchmarks. */

/** The `p`-quantile (0..1) of `xs`, nearest rank. */
export const percentile = (xs: ReadonlyArray<number>, p: number): number => {
	if (xs.length === 0) return Number.NaN
	const sorted = [...xs].sort((a, b) => a - b)
	const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
	return sorted[rank]!
}

export const median = (xs: ReadonlyArray<number>): number => percentile(xs, 0.5)

/** Rounds to three significant digits (enough for budgets meant to catch 2× regressions). */
export const round3 = (x: number): number => (x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(3)))
