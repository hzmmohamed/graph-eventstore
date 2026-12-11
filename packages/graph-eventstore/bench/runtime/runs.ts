/** The JSON a run writes (`run.ts --out`) and the merge of several runs into one record. */
import { readFileSync } from "node:fs"

export interface Run {
	readonly recordedAt: string
	readonly machine: Record<string, string>
	/** How many runs each number is the median of. */
	readonly runs: number
	/** Every number, keyed `<store>.<scenario>.<stat>` or `bundle.<entry>.<stat>`. */
	readonly metrics: Record<string, number>
}

export interface Merged {
	readonly recordedAt: string
	readonly machine: Record<string, string>
	/** Per metric: how many runs its number is the median of. */
	readonly runs: Record<string, number>
	readonly metrics: Record<string, number>
}

export const readRun = (path: string): Run | Merged => JSON.parse(readFileSync(path, "utf8")) as Run | Merged

/** Several runs as one: a later file's number for a metric wins; machine notes are merged. */
export const merge = (files: ReadonlyArray<Run | Merged>): Merged => {
	const metrics: Record<string, number> = {}
	const runs: Record<string, number> = {}
	const machine: Record<string, string> = {}
	let recordedAt = ""
	for (const f of files) {
		Object.assign(machine, f.machine)
		if (f.recordedAt > recordedAt) recordedAt = f.recordedAt
		for (const [k, v] of Object.entries(f.metrics)) {
			metrics[k] = v
			runs[k] = typeof f.runs === "number" ? f.runs : (f.runs[k] ?? 1)
		}
	}
	return { recordedAt, machine, runs, metrics }
}
