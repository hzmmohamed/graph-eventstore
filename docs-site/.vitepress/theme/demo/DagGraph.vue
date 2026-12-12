<script setup lang="ts">
// Graph (2A): events as nodes, backlinks as arrows from a child up to its parents, laid out by depth.
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import type { DagEvent } from "../../../../examples/company/src/Story.ts"
import { layers, lineageOf } from "./layout.ts"

const props = defineProps<{
	events: ReadonlyArray<DagEvent>
	appended: ReadonlyArray<string>
	ringed: ReadonlyArray<string>
	compact: boolean
	selected: string | undefined
}>()
const emit = defineEmits<{ select: [id: string | undefined] }>()

const box = ref<HTMLElement>()
const width = ref(600)
let observer: ResizeObserver | undefined
onMounted(() => {
	observer = new ResizeObserver(([entry]) => {
		if (entry) width.value = entry.contentRect.width
	})
	if (box.value) observer.observe(box.value)
})
onBeforeUnmount(() => observer?.disconnect())

const nodeH = computed(() => (props.compact ? 40 : 44))
const rowGap = computed(() => (props.compact ? 22 : 44))
const top = 8

const placed = computed(() => {
	const rows = layers(props.events)
	const columns = Math.max(1, ...rows.map((r) => r.length))
	const nodeW = Math.min(props.compact ? 96 : 150, width.value / columns - 12)
	const nodes = rows.flatMap((row, r) =>
		row.map((e, i) => ({
			e,
			x: ((i + 0.5) * width.value) / row.length - nodeW / 2,
			y: top + r * (nodeH.value + rowGap.value),
			w: nodeW,
		}))
	)
	return { nodes, height: top * 2 + rows.length * nodeH.value + Math.max(0, rows.length - 1) * rowGap.value }
})

const at = computed(() => new Map(placed.value.nodes.map((n) => [n.e.id, n])))

const edges = computed(() =>
	placed.value.nodes.flatMap((child) => {
		// Two roles on one side of a child stack, so they never print over each other.
		const onSide = { left: 0, right: 0 }
		return child.e.parents.flatMap((p) => {
			const parent = at.value.get(p.id)
			if (!parent) return []
			const x1 = child.x + child.w / 2
			const y1 = child.y
			const x2 = parent.x + parent.w / 2
			const y2 = parent.y + nodeH.value
			const mid = (y1 + y2) / 2
			const side = x2 < x1 - 4 ? "left" : "right"
			const stack = onSide[side]++
			return [
				{
					key: `${child.e.id}-${p.role}`,
					d: `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`,
					role: p.role,
					// The role sits by the child's end, on the side its parent lies: two parents' roles never collide.
					lx: x1 + (side === "left" ? -6 : 6),
					ly: y1 - 6 - stack * 11,
					anchor: side === "left" ? "end" : "start",
					child: child.e.id,
					parent: p.id,
				},
			]
		})
	})
)

/** A badge goes right of its node when the row leaves room, else under it. */
const badgeAt = (n: { e: DagEvent; x: number; y: number; w: number }) => {
	const next = placed.value.nodes
		.filter((m) => m.y === n.y && m.x > n.x)
		.reduce((min, m) => Math.min(min, m.x), width.value)
	return next - (n.x + n.w) > 170
		? { left: n.x + n.w + 8 + "px", top: n.y + nodeH.value / 2 - 11 + "px" }
		: { left: n.x + "px", top: n.y + nodeH.value + 4 + "px" }
}

const lit = computed(() => (props.selected ? lineageOf(props.selected, props.events) : undefined))
const faded = (id: string) => lit.value !== undefined && !lit.value.has(id)
const lastAppended = computed(() => (props.appended.length === 1 ? props.appended[0] : undefined))
</script>

<template>
	<div ref="box" class="graph" :style="{ height: placed.height + 'px' }" @click.self="emit('select', undefined)">
		<svg class="edges" :width="width" :height="placed.height" aria-hidden="true">
			<g v-for="edge in edges" :key="edge.key" :class="{ faded: faded(edge.child) || faded(edge.parent) }">
				<path :d="edge.d" />
				<text v-if="!compact" :x="edge.lx" :y="edge.ly" :text-anchor="edge.anchor">{{ edge.role }}</text>
			</g>
		</svg>
		<button
			v-for="n in placed.nodes"
			:key="n.e.id"
			type="button"
			class="ev"
			:class="[
				n.e.domain.toLowerCase(),
				{ new: appended.includes(n.e.id), ringed: ringed.includes(n.e.id), faded: faded(n.e.id), on: selected === n.e.id },
			]"
			:style="{ left: n.x + 'px', top: n.y + 'px', width: n.w + 'px', height: nodeH + 'px' }"
			:title="`${n.e.tag} ${n.e.short} · ${n.e.label}`"
			@click="emit('select', selected === n.e.id ? undefined : n.e.id)"
		>
			<b>{{ compact ? n.e.shortTag : n.e.tag }}</b>
			<span><span class="id">{{ n.e.short }}</span> {{ n.e.label }}</span>
		</button>
		<template v-for="n in placed.nodes" :key="'b' + n.e.id">
			<span
				v-if="!compact && (n.e.id === lastAppended || ringed.includes(n.e.id))"
				class="badge"
				:class="ringed.includes(n.e.id) ? 'danger' : 'success'"
				:style="badgeAt(n)"
				>{{ ringed.includes(n.e.id) ? "read by the requirement" : "just appended" }}</span
			>
		</template>
	</div>
</template>
