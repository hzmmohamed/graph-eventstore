/**
 * The domain lint: a domain map checked against a baseline file, so every new
 * coupling between domains is a reviewed diff
 * (`docs/architecture/composable-registries.md` §6, R02).
 *
 * Imported as a namespace: `DomainLint.checkDomainMap(map, baseline, rules)`.
 * `checkDomainMap` is a plain function so a deploy gate can call it as well as
 * a test; `expectDomainMap` is the test helper.
 *
 * The baseline is text, one cross-domain link per line, as `baselineOf`
 * writes it:
 *
 *     Lending -> Catalog: BookLoaned.book -> BookAdded
 *
 * Blank lines and lines starting with `#` are ignored.
 */
import { cyclesOf, domainMap, type DomainLink, type DomainMap, type DomainMapOptions } from "./DomainMap.js"
import type { SealedEventRegistry } from "./EventRegistry.js"

/** The baseline line of a link. */
export const baselineLine = (link: DomainLink): string =>
	`${link.fromDomain} -> ${link.toDomain}: ${link.tag}.${link.key} -> ${link.target}`

const HEADER = [
	"# Cross-domain backlinks accepted by review, one per line (graph-eventstore DomainLint).",
	"# Regenerate with DomainLint.baselineOf(map); a new line here is a new coupling.",
]

/** The baseline file for a map: a header and every cross-domain link, sorted. */
export const baselineOf = (map: DomainMap): string =>
	[...HEADER, ...[...new Set(map.links.map(baselineLine))].sort()].join("\n") + "\n"

/** The entries of a baseline file (its non-blank, non-comment lines, trimmed). */
export const parseBaseline = (baseline: string): ReadonlyArray<string> =>
	baseline
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))

/**
 * An optional rule, as data:
 *
 * - `{ deny: [from, to] }`: no tag of domain `from` may link a tag of domain
 *   `to`; either side may be `"*"` (any domain), so `{ deny: ["*", "Cases"] }`
 *   is "nothing links into `Cases`";
 * - `{ surface: { HR: ["Employee"] } }`: other domains may link only these tags
 *   of `HR`;
 * - `{ everyEventLinks: { domains: ["Fleet"], tag: "UserCreated" } }`: every
 *   tag of these domains (other than `tag` itself) has a backlink that may
 *   point at `tag`.
 *
 * Rules hold whatever the baseline says.
 */
export type DomainRule =
	| { readonly deny: readonly [from: string, to: string] }
	| { readonly surface: Readonly<Record<string, ReadonlyArray<string>>> }
	| { readonly everyEventLinks: { readonly domains: ReadonlyArray<string>; readonly tag: string } }

/** A cross-domain link the baseline does not list. */
export interface NewLink {
	readonly _tag: "NewLink"
	readonly link: DomainLink
	/** The line to add to the baseline once the coupling is reviewed. */
	readonly line: string
	readonly message: string
}

/** A baseline line no link of the map matches any more: delete it. */
export interface StaleBaselineEntry {
	readonly _tag: "StaleBaselineEntry"
	readonly line: string
	readonly message: string
}

/** Domains in a cycle that the baselined links alone do not form. */
export interface NewCycle {
	readonly _tag: "NewCycle"
	readonly domains: ReadonlyArray<string>
	/** The links in the cycle that the baseline does not list, with their lines. */
	readonly links: ReadonlyArray<DomainLink>
	readonly message: string
}

/** A link a `deny` or `surface` rule forbids. */
export interface RuleBroken {
	readonly _tag: "RuleBroken"
	readonly rule: DomainRule
	readonly link: DomainLink
	readonly line: string
	readonly message: string
}

/** A tag an `everyEventLinks` rule covers that has no backlink to the rule's tag. */
export interface MissingLink {
	readonly _tag: "MissingLink"
	readonly rule: DomainRule
	readonly tag: string
	readonly domainName: string
	readonly message: string
}

export type DomainFinding = NewLink | StaleBaselineEntry | NewCycle | RuleBroken | MissingLink

const describe = (link: DomainLink) =>
	`${link.tag} (${link.fromDomain}) links ${link.target} (${link.toDomain}) through backlink "${link.key}"`

const ruleText = (rule: DomainRule) => JSON.stringify(rule)

const matches = (pattern: string, domain: string) => pattern === "*" || pattern === domain

/**
 * The findings of a map against a baseline (its text, or its lines) and
 * optional rules, in a stable order: new links, stale entries, new cycles,
 * then rule findings. Empty when the map is as reviewed.
 */
export const checkDomainMap = (
	map: DomainMap,
	baseline: string | ReadonlyArray<string>,
	rules: ReadonlyArray<DomainRule> = []
): ReadonlyArray<DomainFinding> => {
	const entries = new Set(typeof baseline === "string" ? parseBaseline(baseline) : baseline)
	const present = new Set(map.links.map(baselineLine))
	const findings: Array<DomainFinding> = []

	const unlisted = map.links.filter((link) => !entries.has(baselineLine(link)))
	for (const link of unlisted) {
		const line = baselineLine(link)
		findings.push({
			_tag: "NewLink",
			link,
			line,
			message: `New cross-domain link: ${describe(link)}. If reviewed, add to the baseline:\n  ${line}`,
		})
	}

	for (const line of [...entries].sort()) {
		if (present.has(line)) continue
		findings.push({
			_tag: "StaleBaselineEntry",
			line,
			message: `Baseline entry no longer present; remove it from the baseline:\n  ${line}`,
		})
	}

	const accepted = map.links.filter((link) => entries.has(baselineLine(link)))
	const acceptedCycles = cyclesOf(accepted.map((l) => ({ from: l.fromDomain, to: l.toDomain })))
	for (const cycle of map.cycles) {
		const covered = acceptedCycles.some((c) => cycle.domains.every((d) => c.includes(d)))
		if (covered) continue
		const inCycle = unlisted.filter(
			(l) => cycle.domains.includes(l.fromDomain) && cycle.domains.includes(l.toDomain)
		)
		findings.push({
			_tag: "NewCycle",
			domains: cycle.domains,
			links: inCycle,
			message: [
				`New cycle between domains ${cycle.domains.join(", ")}, through:`,
				...inCycle.map((l) => `  ${describe(l)}; baseline line:\n    ${baselineLine(l)}`),
			].join("\n"),
		})
	}

	for (const rule of rules) {
		if ("deny" in rule) {
			const [from, to] = rule.deny
			for (const link of map.links) {
				if (!matches(from, link.fromDomain) || !matches(to, link.toDomain)) continue
				findings.push({
					_tag: "RuleBroken",
					rule,
					link,
					line: baselineLine(link),
					message: `Rule ${ruleText(rule)} forbids: ${describe(link)} (${baselineLine(link)}).`,
				})
			}
		} else if ("surface" in rule) {
			for (const link of map.links) {
				const allowed = rule.surface[link.toDomain]
				if (allowed === undefined || allowed.includes(link.target)) continue
				findings.push({
					_tag: "RuleBroken",
					rule,
					link,
					line: baselineLine(link),
					message: `Rule ${ruleText(rule)}: ${link.target} is not on ${link.toDomain}'s surface, but ${describe(link)} (${baselineLine(link)}).`,
				})
			}
		} else {
			const { domains, tag } = rule.everyEventLinks
			for (const entry of map.tags) {
				if (entry.tag === tag || !domains.includes(entry.domainName)) continue
				if (entry.backlinks.some((b) => b.targets.includes(tag))) continue
				findings.push({
					_tag: "MissingLink",
					rule,
					tag: entry.tag,
					domainName: entry.domainName,
					message: `Rule ${ruleText(rule)}: ${entry.tag} (${entry.domainName}) has no backlink to ${tag}.`,
				})
			}
		}
	}

	return findings
}

/** The findings as one message, one paragraph each. */
export const formatFindings = (findings: ReadonlyArray<DomainFinding>): string =>
	findings.map((f) => f.message).join("\n\n")

/** The environment variable that makes `expectDomainMap` write the baseline instead of checking it. */
export const UPDATE_BASELINE_ENV = "GES_UPDATE_DOMAIN_BASELINE"

export interface ExpectDomainMapOptions extends DomainMapOptions {
	/** The baseline file. A missing file is an empty baseline. */
	readonly baselinePath: string
	readonly rules?: ReadonlyArray<DomainRule>
}

/**
 * A test helper (vitest or any runner that fails on a rejected promise): maps
 * the registry, checks it against the baseline file and the rules, and throws
 * with every finding's message. With `GES_UPDATE_DOMAIN_BASELINE` set (to
 * anything but `""` or `"0"`), it first writes the map's baseline to the file,
 * so only rule findings remain. Node only (it reads and writes the file).
 */
export const expectDomainMap = async (
	registry: SealedEventRegistry,
	options: ExpectDomainMapOptions
): Promise<DomainMap> => {
	const fs = await import("node:fs/promises")
	const map = domainMap(registry, options)
	const flag = globalThis.process?.env?.[UPDATE_BASELINE_ENV]
	if (flag !== undefined && flag !== "" && flag !== "0") {
		await fs.writeFile(options.baselinePath, baselineOf(map))
	}
	const baseline = await fs.readFile(options.baselinePath, "utf8").catch((error: unknown) => {
		if ((error as { code?: unknown } | null)?.code === "ENOENT") return ""
		throw error
	})
	const findings = checkDomainMap(map, baseline, options.rules)
	if (findings.length > 0) {
		throw new Error(
			`Domain lint: ${findings.length} finding(s) against ${options.baselinePath}` +
				` (set ${UPDATE_BASELINE_ENV}=1 to rewrite the baseline)\n\n${formatFindings(findings)}`
		)
	}
	return map
}
