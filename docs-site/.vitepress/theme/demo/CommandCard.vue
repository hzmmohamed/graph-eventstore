<script setup lang="ts">
// A step's command card (decision 5): its calls as TypeScript, as the HTTP request and as the MCP tool call, the
// texts generated from CompanyApi (`examples/company/src/Requests.ts`). Nothing is sent: the calls ran here.
import { computed } from "vue"
import type { Outcome } from "../../../../examples/company/src/Story.ts"
import type { Line, Surface } from "../../../../examples/company/src/Requests.ts"

const props = defineProps<{
	outcomes: ReadonlyArray<Outcome>
	surface: Surface
	render: (outcome: Outcome, surface: Surface) => ReadonlyArray<Line>
}>()
const emit = defineEmits<{ surface: [surface: Surface] }>()

const surfaces: ReadonlyArray<Surface> = ["TypeScript", "HTTP", "MCP"]
const blocks = computed(() => props.outcomes.map((o) => props.render(o, props.surface)))
</script>

<template>
	<div class="command">
		<div class="tabs" role="tablist" aria-label="Show the call as">
			<button
				v-for="s in surfaces"
				:key="s"
				type="button"
				role="tab"
				:aria-selected="surface === s"
				:class="{ on: surface === s }"
				@click="emit('surface', s)"
			>
				{{ s }}
			</button>
		</div>
		<pre class="codeblock"><code><template v-for="(block, b) in blocks" :key="b"><template v-if="b > 0">
</template><template v-for="(line, l) in block" :key="l"><span v-for="(t, i) in line" :key="i" :class="t.kind">{{ t.text }}</span>
</template></template></code></pre>
	</div>
</template>
