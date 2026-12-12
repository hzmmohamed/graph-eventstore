<script setup lang="ts">
// The DAG panel: one in-memory store, four views of it (decision 2): Graph (default), Lineage lanes, Nested by
// entity, Table. The view a visitor picks is remembered in localStorage.
import { computed, nextTick, ref, watch } from "vue"
import type { DagEvent } from "../../../../examples/company/src/Story.ts"
import DagGraph from "./DagGraph.vue"
import { lanes, nested, shortRef } from "./layout.ts"

const props = defineProps<{
	events: ReadonlyArray<DagEvent>
	appended: ReadonlyArray<string>
	ringed: ReadonlyArray<string>
	compact: boolean
}>()

type View = "graph" | "lanes" | "nested" | "table"
const labels: Record<View, string> = { graph: "Graph", lanes: "Lanes", nested: "Nested", table: "Table" }
const storageKey = "graph-eventstore-demo:dag-view"

const read = (): View => {
	try {
		const saved = globalThis.localStorage?.getItem(storageKey)
		return saved === "graph" || saved === "lanes" || saved === "nested" || saved === "table" ? saved : "graph"
	} catch {
		return "graph"
	}
}
const view = ref<View>(read())
watch(view, (v) => {
	try {
		globalThis.localStorage?.setItem(storageKey, v)
	} catch {
		// Storage blocked (a private window, a sandbox): the choice lasts for this visit only.
	}
})
// On a phone, Graph and Table come first.
const order = computed<ReadonlyArray<View>>(() =>
	props.compact ? ["graph", "table", "lanes", "nested"] : ["graph", "lanes", "nested", "table"]
)

const selected = ref<string>()
watch(
	() => props.events.length,
	() => (selected.value = undefined)
)
const byId = computed(() => new Map(props.events.map((e) => [e.id, e])))
const selectedEvent = computed(() => (selected.value ? byId.value.get(selected.value) : undefined))
const nameOf = (id: string) => {
	const e = byId.value.get(id)
	return e ? `${e.shortTag} ${e.short}` : id
}

const laneRows = computed(() => lanes(props.events))
const laneTitle = (root: DagEvent) => (root.tag === "DepotOpened" ? `${root.label.split(" · ")[0]} depot` : shortRef(root.label))
const nestedGroups = computed(() => nested(props.events))
const nestedTitle = (root: DagEvent) =>
	root.tag === "DepotOpened" ? `Depot ${root.label.split(" · ")[0]}` : `Package ${root.label}`
const crossOf = (e: DagEvent, inLane: ReadonlyArray<DagEvent>) =>
	e.parents.filter((p) => !inLane.some((x) => x.id === p.id))
const newestFirst = computed(() => [...props.events].reverse())

const flash = ref<string>()
const jump = async (id: string) => {
	flash.value = id
	await nextTick()
	document.getElementById(`ges-row-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
	setTimeout(() => (flash.value === id ? (flash.value = undefined) : undefined), 1600)
}

const evClass = (e: DagEvent) => [
	e.domain.toLowerCase(),
	{ new: props.appended.includes(e.id), ringed: props.ringed.includes(e.id), flash: flash.value === e.id },
]
</script>

<template>
	<section class="dag" aria-label="Event DAG">
		<header class="dag-head">
			<b>Event DAG</b>
			<span class="badge">{{ events.length }} events</span>
			<span class="muted">memory store, in this tab</span>
			<span class="legend" aria-label="Domains">
				<i class="org" />Org <i class="shipping" />Shipping <i class="cases" />Cases
			</span>
			<span v-if="!compact" class="muted small">arrows are backlinks, child → parent</span>
		</header>
		<div class="tabs switcher" role="tablist" aria-label="DAG view">
			<button
				v-for="v in order"
				:key="v"
				type="button"
				role="tab"
				:aria-selected="view === v"
				:class="{ on: view === v }"
				@click="view = v"
			>
				{{ labels[v] }}
			</button>
		</div>
		<p v-if="view === 'lanes' || view === 'nested'" class="caption">
			A view over one graph, not a stream per aggregate: an event with two parents is drawn under one of them.
		</p>

		<div class="dag-body">
			<p v-if="events.length === 0" class="empty muted">The store is empty. Press <b>Next step</b> to open the depot.</p>

			<template v-else-if="view === 'graph'">
				<DagGraph
					:events="events"
					:appended="appended"
					:ringed="ringed"
					:compact="compact"
					:selected="selected"
					@select="selected = $event"
				/>
				<div v-if="selectedEvent" class="sheet">
					<b>{{ selectedEvent.tag }}</b> <span class="mono faint">{{ selectedEvent.short }}</span> ·
					{{ selectedEvent.label }} · {{ selectedEvent.time }} · position {{ selectedEvent.position }}
					<div class="chips">
						<span v-if="selectedEvent.parents.length === 0" class="muted">none: a root</span>
						<span v-for="p in selectedEvent.parents" :key="p.role" class="chip"
							>{{ p.role }} <span class="mono">{{ nameOf(p.id) }}</span></span
						>
					</div>
				</div>
				<p v-else class="hint muted small">Tap an event: its ancestors and descendants stay lit.</p>
			</template>

			<div v-else-if="view === 'lanes'" class="lanes" :style="{ '--track': `${events.length * 64}px` }">
				<div class="lane-axis mono faint small">
					<span>store position 1 →</span><span>{{ events.length }}</span>
				</div>
				<div v-for="lane in laneRows" :key="lane.root.id" class="lane">
					<div class="lane-title">
						<b>{{ laneTitle(lane.root) }}</b>
						<span class="mono faint small">lineage of {{ lane.root.short }}</span>
					</div>
					<div class="lane-track">
						<span
							v-for="e in lane.events"
							:key="e.id"
							class="ev small-ev"
							:class="evClass(e)"
							:style="{ left: `${((e.position - 1) / Math.max(1, events.length)) * 100}%`, width: `calc(${100 / Math.max(1, events.length)}% - 4px)` }"
							:title="`${e.tag} · ${e.label}`"
						>
							<b>{{ e.shortTag }}</b>
							<span class="id">{{ e.short }}</span>
							<span
								v-if="crossOf(e, lane.events).length > 0"
								class="cross"
								:title="crossOf(e, lane.events).map((p) => `${p.role} → ${nameOf(p.id)}`).join(', ')"
								>↗</span
							>
						</span>
					</div>
				</div>
				<p class="muted small">Each event sits in the lane of its first backlink's root; ↗ marks a backlink to another lane.</p>
			</div>

			<div v-else-if="view === 'nested'" class="nested">
				<div v-for="group in nestedGroups" :key="group.root.id" class="card flat">
					<p class="card-title">
						{{ nestedTitle(group.root) }} <span class="mono faint small">id {{ group.root.short }}</span>
					</p>
					<div
						v-for="row in group.rows"
						:key="row.event.id"
						class="ev row-ev"
						:class="evClass(row.event)"
						:style="{ marginLeft: row.depth * (compact ? 12 : 20) + 'px' }"
					>
						<b>{{ row.event.tag }}</b>
						<span class="id">{{ row.event.short }}</span>
						<span class="grow">{{ row.event.label }}</span>
						<span class="faint">{{ row.event.time }}</span>
						<span v-for="l in row.links" :key="l.role" class="chip"
							>{{ l.role }} <span class="mono">{{ byId.get(l.id)?.short }}</span> ↗</span
						>
					</div>
				</div>
			</div>

			<div v-else class="table-wrap">
				<table class="events">
					<thead>
						<tr>
							<th>Pos</th>
							<th>Event</th>
							<th>Id</th>
							<th>Payload</th>
							<th>Backlinks</th>
						</tr>
					</thead>
					<tbody>
						<tr
							v-for="e in newestFirst"
							:id="`ges-row-${e.id}`"
							:key="e.id"
							:class="[e.domain.toLowerCase(), { new: appended.includes(e.id), ringed: ringed.includes(e.id), flash: flash === e.id }]"
						>
							<td class="faint">{{ e.position }}</td>
							<td class="tag">
								<b>{{ compact ? e.shortTag : e.tag }}</b>
							</td>
							<td class="mono faint">{{ e.short }}</td>
							<td>{{ e.label }}</td>
							<td>
								<span v-if="e.parents.length === 0" class="muted">none: a root</span>
								<button v-for="p in e.parents" :key="p.role" type="button" class="chip" @click="jump(p.id)">
									{{ p.role }} <span class="mono">{{ byId.get(p.id)?.short }}</span>
								</button>
							</td>
						</tr>
					</tbody>
				</table>
				<p class="muted small">Tap a backlink chip to jump to its parent row.</p>
			</div>
		</div>
	</section>
</template>
