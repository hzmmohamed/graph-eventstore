#!/usr/bin/env node
/**
 * Compares a benchmark run against the budgets, and optionally against a baseline.
 *
 *   node bench/runtime/compare.ts run.json [more-run.json ...]
 *       [--budgets bench/runtime/budgets.json] [--baseline bench/runtime/results.json] [--threshold 0.2]
 *
 * Several run files are merged first (a later file wins per metric), so a run split into parts
 * compares as one. Exit code 1 when any measured number is over its budget (a throughput under
 * it); a budgeted metric the run did not measure is listed, not failed. With `--baseline`, every
 * number worse than the baseline's by more than `--threshold` (default 20%) is flagged as a
 * regression; flags are warnings and do not change the exit code. Prints a Markdown report (the
 * CI job appends it to the step summary).
 */
import { parseArgs } from "node:util"

import { budgetsPath, describeBudget, higherIsBetter, readBudgets, within } from "./budgets.ts"
import { merge, readRun } from "./runs.ts"

const { values: args, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		budgets: { type: "string", default: budgetsPath },
		baseline: { type: "string" },
		threshold: { type: "string", default: "0.2" },
	},
})

if (positionals.length === 0) {
	console.error("usage: compare.ts run.json [more-run.json ...] [--budgets file] [--baseline file] [--threshold 0.2]")
	process.exit(2)
}

const run = merge(positionals.map(readRun))
const budgets = readBudgets(args.budgets)
if (budgets === undefined) {
	console.error(`no budgets at ${args.budgets}`)
	process.exit(2)
}

const over: Array<string> = []
const unmeasured: Array<string> = []
const lines: Array<string> = ["| Metric | Measured | Budget | |", "|---|---:|---|---|"]
for (const [metric, budget] of Object.entries(budgets.budgets)) {
	const value = run.metrics[metric]
	if (value === undefined) {
		unmeasured.push(metric)
		continue
	}
	const ok = within(value, budget)
	if (!ok) over.push(metric)
	lines.push(`| \`${metric}\` | ${value} | ${describeBudget(budget)} | ${ok ? "ok" : "**over budget**"} |`)
}

const regressions: Array<string> = []
if (args.baseline !== undefined) {
	const base = readRun(args.baseline)
	const threshold = Number(args.threshold)
	for (const [metric, value] of Object.entries(run.metrics)) {
		const b = base.metrics[metric]
		if (b === undefined || b === 0 || value === 0) continue
		const worse = higherIsBetter(metric) ? b / value - 1 : value / b - 1
		if (worse > threshold)
			regressions.push(`\`${metric}\`: ${b} → ${value} (${Math.round(worse * 100)}% worse than the baseline)`)
	}
}

console.log(`## Runtime benchmarks against their budgets\n`)
console.log(`Run of ${run.recordedAt} on ${run.machine["cpu"] ?? "?"}, Node ${run.machine["node"] ?? "?"}.\n`)
console.log(lines.join("\n"))
if (unmeasured.length > 0) console.log(`\nNot measured in this run (${unmeasured.length}): ${unmeasured.map((m) => `\`${m}\``).join(", ")}`)
if (args.baseline !== undefined) {
	console.log(`\n### Against the baseline (${args.baseline}), flagged over ${Math.round(Number(args.threshold) * 100)}%\n`)
	console.log(regressions.length === 0 ? "No regression flagged." : regressions.map((r) => `- ${r}`).join("\n"))
}
if (over.length > 0) {
	console.log(`\n**${over.length} over budget:** ${over.map((m) => `\`${m}\``).join(", ")}`)
	process.exit(1)
}
console.log("\nEvery measured number is within its budget.")
