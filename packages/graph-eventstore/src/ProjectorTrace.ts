/**
 * Not exported by any published entry point (DR-15, T43): kept compiled and
 * tested until a later milestone rebuilds or removes it.
 *
 * @internal
 * @module
 */
import { Effect, Logger, Option, References } from "effect"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Lane = "EventStore" | "Producer" | "Queue" | "Handler" | "Checkpoint"

export interface TraceEventData {
	readonly tag?: string
	readonly seq?: number
	readonly count?: number
}

export interface TraceEvent {
	readonly timestamp: number
	readonly projector: string
	readonly from: Lane
	readonly to: Lane
	readonly action: string
	readonly data?: TraceEventData
}

/** Compact wire format used in log annotations (short keys to reduce noise). */
interface TraceAnnotation {
	readonly p: string
	readonly f: Lane
	readonly t: Lane
	readonly a: string
	readonly d?: TraceEventData
}

// ---------------------------------------------------------------------------
// Trace helper — used by RelationalProjector to annotate existing log calls
// ---------------------------------------------------------------------------

/**
 * Creates an `Effect.annotateLogs` pipe that tags a log entry with trace
 * metadata. The ProjectorTraceLogger picks this up; all other loggers ignore it.
 *
 * Usage:
 * ```typescript
 * yield* Effect.logDebug("...human message...").pipe(
 *   trace(projectorName, "Producer", "Queue", "offer", { tag, seq })
 * )
 * ```
 */
export const trace = (
	projector: string,
	from: Lane,
	to: Lane,
	action: string,
	data?: TraceEventData
) => {
	const annotation: TraceAnnotation = {
		p: projector,
		f: from,
		t: to,
		a: action,
		...(data ? { d: data } : {}),
	}
	return Effect.annotateLogs("trace", JSON.stringify(annotation))
}

// ---------------------------------------------------------------------------
// Logger factory
// ---------------------------------------------------------------------------

export interface ProjectorTraceLoggerResult {
	readonly logger: Logger.Logger<unknown, void>
	readonly getEvents: () => readonly TraceEvent[]
}

/**
 * Creates a Logger that captures trace-annotated log entries into an
 * in-memory buffer. Non-trace logs are ignored (zero overhead).
 *
 * @param opts.maxEvents - Maximum events to capture (default 500).
 *   After this limit the logger silently drops new events.
 */
export const makeProjectorTraceLogger = (opts?: {
	maxEvents?: number
}): ProjectorTraceLoggerResult => {
	const max = opts?.maxEvents ?? 500
	const buffer: TraceEvent[] = []

	const logger = Logger.make(({ fiber }) => {
		if (buffer.length >= max) return

		const rawOption = Option.fromNullishOr(fiber.getRef(References.CurrentLogAnnotations)["trace"])
		if (Option.isNone(rawOption)) return

		try {
			const a: TraceAnnotation = JSON.parse(rawOption.value as string)
			buffer.push({
				timestamp: Date.now(),
				projector: a.p,
				from: a.f,
				to: a.t,
				action: a.a,
				data: a.d,
			})
		} catch {
			// Malformed annotation — skip silently
		}
	})

	return { logger, getEvents: () => buffer }
}

// ---------------------------------------------------------------------------
// Mermaid renderer
// ---------------------------------------------------------------------------

/** Async actions rendered with dashed arrows. */
const ASYNC_ACTIONS = new Set(["gap-event", "gap-interrupt", "latch-close"])

/** Error actions rendered with cross arrows. */
const ERROR_ACTIONS = new Set(["error"])

/**
 * Derive a short abbreviation for a projector name.
 * "NetworkModel" → "NM", "SamplingTargetProgress" → "STP"
 * Falls back to first 2 chars uppercased if no word boundaries found.
 */
const abbreviate = (name: string): string => {
	// Strip non-alphanumeric/space chars (e.g. parentheses from "Projector (Legacy Schema)")
	const cleaned = name.replace(/[^a-zA-Z0-9\s]/g, "")
	// Split on uppercase boundaries (camelCase / PascalCase) and whitespace
	const words = cleaned
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.split(/[\s_-]+/)
		.filter(Boolean)
	if (words.length >= 2) {
		return words.map((w) => w[0]?.toUpperCase() ?? "").join("")
	}
	return cleaned.slice(0, 2).toUpperCase()
}

const LANE_SUFFIXES: Record<Lane, string> = {
	EventStore: "ES",
	Producer: "P",
	Queue: "Q",
	Handler: "H",
	Checkpoint: "C",
}

const LANE_LABELS: Record<Lane, string> = {
	EventStore: "EventStore",
	Producer: "Producer",
	Queue: "Queue",
	Handler: "Handler",
	Checkpoint: "Checkpoint",
}

/** Format the data portion of an arrow label. */
const formatData = (action: string, data?: TraceEventData): string => {
	if (!data) return action

	const parts: (string | number)[] = []
	if (data.tag) parts.push(data.tag)
	if (data.seq !== undefined) parts.push(data.seq)
	if (data.count !== undefined) parts.push(data.count)

	if (parts.length === 0) return action
	return `${action}(${parts.join(", ")})`
}

/**
 * Render a list of trace events as a Mermaid sequence diagram string.
 *
 * Each projector gets its own `box` with 5 participant lanes.
 * Arrow types encode semantics: solid for normal, dashed for async/interrupt,
 * cross for errors.
 */
export const renderMermaidSequenceDiagram = (events: readonly TraceEvent[]): string => {
	if (events.length === 0) {
		return "sequenceDiagram\n  Note over ES: No trace events captured\n"
	}

	// Collect unique projectors in order of first appearance
	const projectorOrder: string[] = []
	const projectorSet = new Set<string>()
	for (const e of events) {
		if (!projectorSet.has(e.projector)) {
			projectorSet.add(e.projector)
			projectorOrder.push(e.projector)
		}
	}

	// Build abbreviation map (handle collisions by appending digits)
	const abbrevMap = new Map<string, string>()
	const usedAbbrevs = new Set<string>()
	for (const name of projectorOrder) {
		let abbr = abbreviate(name)
		let attempt = 1
		while (usedAbbrevs.has(abbr)) {
			abbr = `${abbreviate(name)}${++attempt}`
		}
		usedAbbrevs.add(abbr)
		abbrevMap.set(name, abbr)
	}

	const lines: string[] = ["sequenceDiagram"]

	// Participant declarations grouped per projector
	for (const name of projectorOrder) {
		const abbr = abbrevMap.get(name)!
		lines.push(`  box ${name}`)
		for (const lane of ["EventStore", "Producer", "Queue", "Handler", "Checkpoint"] as Lane[]) {
			const id = `${abbr}_${LANE_SUFFIXES[lane]}`
			lines.push(`    participant ${id} as ${LANE_LABELS[lane]}`)
		}
		lines.push("  end")
	}

	lines.push("")

	// Message arrows
	for (const e of events) {
		const abbr = abbrevMap.get(e.projector)!
		const fromId = `${abbr}_${LANE_SUFFIXES[e.from]}`
		const toId = `${abbr}_${LANE_SUFFIXES[e.to]}`
		const label = formatData(e.action, e.data)

		let arrow: string
		if (ERROR_ACTIONS.has(e.action)) {
			arrow = "-x"
		} else if (ASYNC_ACTIONS.has(e.action)) {
			arrow = "-->>"
		} else {
			arrow = "->>"
		}

		lines.push(`  ${fromId}${arrow}${toId}: ${label}`)
	}

	return lines.join("\n") + "\n"
}
