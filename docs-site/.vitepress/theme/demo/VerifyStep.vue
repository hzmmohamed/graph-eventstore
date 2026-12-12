<script setup lang="ts">
// Step 8: Verify, in this tab. The rule, the model with one mistake made on purpose (OpenCase decided offline),
// Verify.model run over it on the memory store, the smallest history that breaks the rule, then the fix and a run
// that holds. Verify's code loads only when this step runs it.
import { computed, ref } from "vue"
import { shortId } from "../../../../examples/company/src/ShortId.ts"

type MergeResult = {
	rule: string
	classification: string
	contradiction?: string
	counterexample?: {
		_tag: string
		past?: ReadonlyArray<{ id: string; tag: string }>
		branches?: ReadonlyArray<{
			replica: number
			steps: ReadonlyArray<{ command?: string; input?: Record<string, unknown>; outcome?: { _tag: string; events?: ReadonlyArray<{ id: string; tag: string }> } }>
			answer: unknown
		}>
		failure?: { answer: unknown }
		sequential?: ReadonlyArray<{ command?: string; outcome?: { _tag: string; violations?: ReadonlyArray<{ errorTypeName?: string }> } }>
	}
}
type Report = { text: string; passed?: boolean; merge?: { results: ReadonlyArray<MergeResult>; pairs: number; schedules: number } }

type State =
	| { _tag: "Idle" }
	| { _tag: "Running"; fixed: boolean }
	| { _tag: "Done"; fixed: boolean; passed: boolean; report: Report; ms: number }
	| { _tag: "Error"; message: string }

const state = ref<State>({ _tag: "Idle" })

const run = async (fixed: boolean) => {
	state.value = { _tag: "Running", fixed }
	try {
		const checks = await import("../../../../examples/company/src/Checks.ts")
		const started = performance.now()
		const { passed, report } = await checks.runVerify(fixed ? checks.Company : checks.OfflineCases)
		const ms = performance.now() - started
		state.value = { _tag: "Done", fixed, passed, report: report as unknown as Report, ms }
	} catch (error) {
		state.value = { _tag: "Error", message: String(error) }
	}
}

const rule = computed(() =>
	state.value._tag === "Done" ? state.value.report.merge?.results.find((r) => r.rule === "OneOpenCasePerScan") : undefined
)
const example = computed(() => rule.value?.counterexample)
const desks = computed(() =>
	(example.value?.branches ?? []).map((b, i) => ({
		name: i === 0 ? "Desk A" : "Desk B, offline",
		calls: b.steps.map((s) => ({
			command: s.command ?? "",
			reason: String(s.input?.["reason"] ?? ""),
			events: s.outcome?.events ?? [],
		})),
	}))
)
const openAfterMerge = computed(() => {
	const answer = example.value?.failure?.answer
	return Array.isArray(answer) ? answer.filter((a) => typeof a === "object" && a !== null && "opened" in a).length : 0
})
const refusedOnOneStore = computed(() => {
	const last = example.value?.sequential?.at(-1)
	return last?.outcome?._tag === "Refused" ? last : undefined
})
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
</script>

<template>
	<div class="verify">
		<p class="eyebrow">The rule</p>
		<pre class="codeblock"><code><span class="name">Rule</span>.always(<span class="string">"OneOpenCasePerScan"</span>, {
  over: CasesAboutScan,
  forEach: <span class="string">"PackageScanned"</span>,
  holds: (cases) =&gt; openCases(cases).length &lt;= <span class="number">1</span>,
  merge: <span class="string">"{{ state._tag === 'Done' && state.fixed ? 'coordinated' : 'required' }}"</span>,
})</code></pre>

		<div v-if="!(state._tag === 'Done' && state.fixed)" class="block warning">
			<p class="block-title">OpenCase is decided offline here</p>
			It requires no open case about the scan, and checks it against what its desk has seen. The rule says it must
			survive a merge. Can two offline desks both open a case?
		</div>

		<p class="muted small params">2 replicas · every pair of one-command branches · 4 sampled schedules · seed 1</p>

		<div class="actions">
			<button
				v-if="state._tag !== 'Done' || state.passed"
				type="button"
				class="btn brand sm"
				:disabled="state._tag === 'Running'"
				@click="run(false)"
			>
				{{ state._tag === "Running" ? "Running Verify…" : state._tag === "Done" ? "Break it again" : "Run Verify" }}
			</button>
		</div>

		<div v-if="state._tag === 'Error'" class="block danger">{{ state.message }}</div>

		<template v-if="state._tag === 'Done' && !state.passed && example">
			<div class="block danger">
				<p class="block-title">Breaks under merge</p>
				{{ state.report.merge?.pairs }} pairs of branches checked, {{ seconds(state.ms) }}. The smallest history:
				one command on each desk.
			</div>
			<div class="minimal">
				<div class="desk">
					<span class="who">Shared</span>
					<span class="ev shipping"
						><b>The day</b> <span class="id">{{ example.past?.length }} events</span> up to a scan
						<span class="id">{{ shortId(example.past?.at(-1)?.id ?? '') }}</span></span
					>
				</div>
				<div v-for="desk in desks" :key="desk.name" class="desk">
					<span class="who">{{ desk.name }}</span>
					<template v-for="c in desk.calls" :key="c.command">
						<span class="mono small">{{ c.command }} {{ c.reason }}</span>
						<span v-for="e in c.events" :key="e.id" class="ev cases"
							><b>{{ e.tag }}</b> <span class="id">{{ shortId(e.id) }}</span></span
						>
					</template>
				</div>
				<div class="desk merged">
					<span class="who">Merged</span>
					<span class="badge danger">open cases about the scan: {{ openAfterMerge }}</span>
				</div>
			</div>
			<p class="small">
				Each desk saw no open case, so each opened one. After the replicas merge, the scan has two.
				<template v-if="refusedOnOneStore">
					On one store, the second OpenCase is refused ({{
						refusedOnOneStore.outcome?.violations?.[0]?.errorTypeName ?? "refused"
					}}).</template
				>
			</p>
			<div class="block tip">
				<p class="block-title">Fix: decide OpenCase online</p>
				<code class="icode">offline: false</code>, and the rule is declared <code class="icode">coordinated</code>. The
				desks then share one store, so the second is refused.
				<div class="actions">
					<button type="button" class="btn brand sm" @click="run(true)">Apply the fix and run again</button>
				</div>
			</div>
		</template>

		<template v-if="state._tag === 'Running' && state.fixed">
			<p class="muted">Running Verify on the fixed model…</p>
		</template>

		<div v-if="state._tag === 'Done' && state.passed" class="block success">
			<p class="block-title">Holds under merge, with coordination</p>
			Every rule, on one store and under merge; {{ state.report.merge?.pairs }} pairs of branches,
			{{ seconds(state.ms) }}. OpenCase is online, so two desks share one store and one of them is refused.
		</div>

		<details v-if="state._tag === 'Done'" class="report">
			<summary>Verify's report</summary>
			<pre class="codeblock"><code>{{ state.report.text }}</code></pre>
		</details>
	</div>
</template>
