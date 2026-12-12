<script setup lang="ts">
// The in-browser demo (design/demo/decision.md): a day at the Cairo East depot in eight guided steps, run on
// graph-eventstore's memory store in this tab. The runtime (Effect, the library, the company model) is imported
// when the page mounts, never during the docs' server render.
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue"
import { withBase } from "vitepress"
import type { Outcome, Snapshot } from "../../../../examples/company/src/Story.ts"
import type { Line, Surface } from "../../../../examples/company/src/Requests.ts"
import type { Step } from "../../../../examples/company/src/Day.ts"
import CommandCard from "./CommandCard.vue"
import DagPanel from "./DagPanel.vue"
import VerifyStep from "./VerifyStep.vue"
import "./demo.css"

const snapshots = shallowRef<ReadonlyArray<Snapshot>>()
const daySteps = shallowRef<ReadonlyArray<Step>>([])
const render = shallowRef<(outcome: Outcome, surface: Surface) => ReadonlyArray<Line>>(() => [])
const failed = ref<string>()

// Breakpoints (design/demo/demo.html, appendix): three columns from 1200 px, the queries a tab below it, the
// phone layout to 640 px.
const wide = ref(true)
const phone = ref(false)
let queries: Array<[MediaQueryList, () => void]> = []
const watchMedia = (query: string, set: (on: boolean) => void) => {
	const list = window.matchMedia(query)
	const update = () => set(list.matches)
	update()
	list.addEventListener("change", update)
	queries.push([list, update])
}

onMounted(async () => {
	watchMedia("(min-width: 1200px)", (on) => (wide.value = on))
	watchMedia("(max-width: 640px)", (on) => (phone.value = on))
	try {
		const [story, requests, day] = await Promise.all([
			import("../../../../examples/company/src/Story.ts"),
			import("../../../../examples/company/src/Requests.ts"),
			import("../../../../examples/company/src/Day.ts"),
		])
		render.value = requests.render
		daySteps.value = day.steps
		snapshots.value = await story.loadSnapshots()
	} catch (error) {
		failed.value = String(error)
	}
})
onBeforeUnmount(() => queries.forEach(([list, update]) => list.removeEventListener("change", update)))

const verifyStep = {
	title: "Verify: break a rule on purpose",
	story:
		"A rule says a scan has at most one open case. Verify generates histories from the commands, on one store and on replicas that merge, and reports the smallest that breaks it.",
	aggregates: "Every package is a lock, always. Here Verify says which rules need one.",
}
const titles = computed(() => [...daySteps.value.map((s) => s.title), verifyStep.title])
const total = computed(() => titles.value.length)

/** The step on screen, from 1: its effect is in the store. */
const step = ref(1)
const dayStep = computed(() => (step.value <= daySteps.value.length ? daySteps.value[step.value - 1] : undefined))
const snapshot = computed(() => {
	const all = snapshots.value
	return all?.[Math.min(step.value, all.length - 1)]
})
const previous = computed(() => snapshots.value?.[Math.min(step.value, snapshots.value.length - 1) - 1])
const isVerify = computed(() => step.value === total.value)
const card = computed(() => dayStep.value ?? verifyStep)

const references: ReadonlyArray<{ text: string; link: string }> = [
	{ text: "Event ids", link: "/reference/spec-event-id" },
	{ text: "Event ids", link: "/reference/spec-event-id" },
	{ text: "graph-eventstore", link: "/reference/graph-eventstore" },
	{ text: "graph-eventstore", link: "/reference/graph-eventstore" },
	{ text: "graph-eventstore-api", link: "/reference/graph-eventstore-api" },
	{ text: "Error catalogue", link: "/reference/errors" },
	{ text: "graph-eventstore", link: "/reference/graph-eventstore" },
	{ text: "graph-eventstore-testing", link: "/reference/graph-eventstore-testing" },
]

const surface = ref<Surface>("TypeScript")
const phoneTab = ref<"dag" | "queries" | "aggregates">("dag")
const midTab = ref<"dag" | "queries">("dag")

const go = (to: number) => {
	step.value = Math.max(1, Math.min(total.value, to))
	phoneTab.value = "dag"
}

const appendedLine = computed(() => {
	const s = snapshot.value
	if (!s || isVerify.value) return undefined
	return s.appended
		.map((id) => s.events.find((e) => e.id === id))
		.map((e) => (e ? `${e.tag} ${e.short}` : ""))
		.join(", ")
})
const refusal = computed(() =>
	isVerify.value ? undefined : snapshot.value?.outcomes.find((o) => o._tag === "Refused")
)
const position = computed(() => snapshot.value?.events.length ?? 0)
const changed = computed(() => (isVerify.value ? [] : (snapshot.value?.changed ?? [])))
const changedCount = computed(() => changed.value.length)
const lastCommand = computed(() => snapshot.value?.outcomes.at(-1)?.call.command ?? "")
</script>

<template>
	<div class="ges-demo" :class="{ wide, phone }">
		<p v-if="failed" class="block danger">The demo could not start: {{ failed }}</p>
		<p v-else-if="!snapshot" class="loading muted">Loading the memory store…</p>

		<template v-else>
			<!-- The story: the step list, the step's card, its command and result. -->
			<aside class="story" aria-label="The story">
				<p class="eyebrow">A day at Cairo East · step {{ step }} of {{ total }}</p>
				<div v-if="phone" class="progress" aria-hidden="true">
					<i v-for="n in total" :key="n" :class="{ on: n <= step }" />
				</div>
				<ol v-else class="steps">
					<li v-for="(title, i) in titles" :key="i">
						<button
							type="button"
							class="step"
							:class="{ done: i + 1 < step, on: i + 1 === step }"
							:aria-current="i + 1 === step ? 'step' : undefined"
							@click="go(i + 1)"
						>
							<span class="n">{{ i + 1 < step ? "✓" : i + 1 }}</span>{{ title }}
						</button>
					</li>
				</ol>

				<div class="card-body">
					<h2 class="step-title">{{ card.title }}</h2>
					<p class="step-story">{{ card.story }}</p>

					<VerifyStep v-if="isVerify" />
					<template v-else>
						<CommandCard :outcomes="snapshot.outcomes" :surface="surface" :render="render" @surface="surface = $event" />
						<div v-if="refusal && refusal._tag === 'Refused'" class="block danger">
							<p class="block-title">Refused: {{ refusal.errorTypeName }}</p>
							The requirement read <code class="icode">CurrentAssignment(PKG-0041)</code> and found
							{{ snapshot.queries.assignment[0]?.courier }}
							(<span class="mono">{{ snapshot.events.find((e) => e.id === snapshot.queries.assignment[0]?.id)?.short }}</span
							>). Nothing was appended.
						</div>
						<div v-else class="block success">
							<p class="block-title">Appended {{ appendedLine }}</p>
							Position {{ position }}.
							{{ ["No query changed.", "One query changed.", "Two queries changed.", "Three queries changed.", "Four queries changed."][changedCount] }}
						</div>
					</template>
					<div v-if="!phone" class="block aggregates">
						<p class="block-title">With aggregates</p>
						{{ card.aggregates }}
					</div>
					<p class="ref small">
						Reference: <a :href="withBase(references[step - 1]!.link)">{{ references[step - 1]!.text }}</a>
					</p>
				</div>

				<nav class="stepper" aria-label="Steps">
					<button type="button" class="btn sm" :disabled="step === 1" @click="go(step - 1)">Back</button>
					<button v-if="step < total" type="button" class="btn brand sm next" @click="go(step + 1)">Next step</button>
					<button v-else type="button" class="btn brand sm next" @click="go(1)">Start over</button>
				</nav>
			</aside>

			<!-- Phone and mid widths: the DAG and the queries as tabs. -->
			<div v-if="!wide" class="tabs panel-tabs" role="tablist">
				<button type="button" role="tab" :class="{ on: (phone ? phoneTab : midTab) === 'dag' }" @click="phone ? (phoneTab = 'dag') : (midTab = 'dag')">
					DAG · {{ snapshot.events.length }}
				</button>
				<button
					type="button"
					role="tab"
					:class="{ on: (phone ? phoneTab : midTab) === 'queries' }"
					@click="phone ? (phoneTab = 'queries') : (midTab = 'queries')"
				>
					Queries<template v-if="changedCount > 0"> · {{ changedCount }} changed</template>
				</button>
				<button v-if="phone" type="button" role="tab" :class="{ on: phoneTab === 'aggregates' }" @click="phoneTab = 'aggregates'">
					Aggregates
				</button>
			</div>

			<DagPanel
				v-show="wide || (phone ? phoneTab : midTab) === 'dag'"
				class="dag-col"
				:events="snapshot.events"
				:appended="isVerify ? [] : snapshot.appended"
				:ringed="isVerify ? [] : snapshot.readByRefusal"
				:compact="phone"
			/>

			<section v-show="wide || (phone ? phoneTab : midTab) === 'queries'" class="queries" aria-label="Queries">
				<p class="queries-head"><b>Queries</b> <span class="muted small">live, at position {{ position }}</span></p>
				<div class="card">
					<p class="card-title">
						Open cases at Cairo East <span v-if="changed.includes('openCases')" class="badge success">changed</span>
					</p>
					<p class="big">
						{{ snapshot.queries.openCases }}
						<span v-if="changed.includes('openCases') && previous" class="muted small"
							>was {{ previous.queries.openCases }} before {{ lastCommand }}</span
						>
					</p>
				</div>
				<div class="card">
					<p class="card-title">
						Scans <span class="muted">PKG-0041</span>
						<span v-if="changed.includes('scans')" class="badge success">changed</span>
					</p>
					<p v-if="snapshot.queries.scans.length === 0" class="muted small">none yet</p>
					<p v-for="s in snapshot.queries.scans" :key="s.id" class="row small">
						<span>{{ s.at }}</span><span class="muted">{{ s.by }} · {{ s.time }}</span>
					</p>
				</div>
				<div class="card">
					<p class="card-title">
						Package timeline <span class="muted">PKG-0041</span>
						<span v-if="changed.includes('timeline')" class="badge success">changed</span>
					</p>
					<p v-if="snapshot.queries.timeline.length === 0" class="muted small">not registered yet</p>
					<p
						v-for="(l, i) in snapshot.queries.timeline"
						:key="i"
						class="small line"
						:class="{ cases: l.kind === 'caseOpened' || l.kind === 'caseResolved' }"
					>
						{{ l.time }} {{ l.text }}
					</p>
				</div>
				<div class="card">
					<p class="card-title">
						Current assignment <span class="muted">PKG-0041</span>
						<span v-if="changed.includes('assignment')" class="badge success">changed</span>
					</p>
					<p v-if="snapshot.queries.assignment.length === 0" class="muted small">unassigned</p>
					<p v-for="a in snapshot.queries.assignment" :key="a.id" class="small">{{ a.courier }}</p>
				</div>
				<p class="muted small">Each query names the events it reads (its sources) and folds them. No query is kept in an aggregate.</p>
			</section>

			<section v-if="phone && phoneTab === 'aggregates'" class="aggregates-tab">
				<div class="block aggregates">
					<p class="block-title">With aggregates</p>
					{{ card.aggregates }}
				</div>
			</section>
		</template>
	</div>
</template>
