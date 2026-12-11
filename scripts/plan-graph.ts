#!/usr/bin/env node
/**
 * plan-graph: checks the dependency graph of the rebuild plan.
 *
 *   node scripts/plan-graph.ts [path/to/plan.md]
 *
 * Reads every milestone's `### Index` table (Id / Goal / Depends on / Size) and the
 * "0.1 PR sequence" table (PR / What / Todos / Depends on / Group / … / Size), then fails on:
 *
 * - a dangling id (a dependency, a PR's todo or a PR dependency that no table defines);
 * - a cycle among todos or among PRs;
 * - a todo whose dependency sits in a later milestone;
 * - a table out of dependency order (a row depending on a row of its own table below it);
 * - a 0.1 todo no PR row covers (except the gate REL02);
 * - a PR row whose group is not 1 + the largest group of its dependencies;
 * - a PR row without a thread brief in `threads/0.1/` next to the plan.
 *
 * Any id-shaped token in a "Depends on" cell counts as a dependency, so prose cells such as
 * `— (OA-5: …)` or `T22 and T27a for their laws` parse; `DR-…` and `OA-…` ids and the done todo
 * T01 are ignored. Ranges such as `T32–T35` or `T36a–T40` expand to every defined id of that
 * prefix between the two ends. On success it prints the 0.1 critical path.
 *
 * Plain Node (>= 22.18 strips the types); no dependencies.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const IGNORED = new Set(["T01"]);
const GATES = new Set(["REL02"]);

type Todo = { id: string; milestone: number; milestoneName: string; row: number; deps: string[]; line: number };
type Pr = { id: string; row: number; todos: string[]; deps: string[]; group: number; days: number; line: number };

const planPath = resolve(process.argv[2] ?? "docs/plans/2026-12-11-rebuild-plan.md");
const threadsDir = join(dirname(planPath), "threads", "0.1");
const lines = readFileSync(planPath, "utf8").split("\n");
const errors: string[] = [];
const where = (line: number) => `${relative(process.cwd(), planPath)}:${line}`;

const cells = (line: string) =>
	line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((c) => c.trim());

/** Id-shaped tokens of a cell, ranges kept as `A–B` (en dash or hyphen between two ids). */
const ID = String.raw`[A-Z]+\d+[a-z]?`;
const TOKEN = new RegExp(String.raw`(?<![\w-])(${ID})(?:\s*[–-]\s*(${ID}))?(?![\w-])`, "g");
const tokens = (cell: string): Array<[string, string | undefined]> =>
	[...cell.matchAll(TOKEN)].map((m) => [m[1]!, m[2]]);

const parseId = (id: string) => {
	const m = /^([A-Z]+)(\d+)([a-z]?)$/.exec(id)!;
	return { prefix: m[1]!, num: Number(m[2]), suffix: m[3]! };
};
const cmpId = (a: string, b: string) => {
	const x = parseId(a);
	const y = parseId(b);
	return x.num - y.num || x.suffix.localeCompare(y.suffix);
};

/** Reads the table starting at `start` (its header row); returns its data rows with line numbers. */
const readTable = (start: number) => {
	const rows: Array<{ cells: string[]; line: number }> = [];
	for (let i = start + 2; i < lines.length && lines[i]!.trim().startsWith("|"); i++) {
		rows.push({ cells: cells(lines[i]!), line: i + 1 });
	}
	return rows;
};

// ── Parse ────────────────────────────────────────────────────────────────────────────────────

const todos = new Map<string, Todo>();
const rawTodoDeps = new Map<string, Array<[string, string | undefined]>>();
const milestones: string[] = [];
const prs = new Map<string, Pr>();
const rawPrDeps = new Map<string, string[]>();
let section = "";
let prTableSeen = false;

for (let i = 0; i < lines.length; i++) {
	const line = lines[i]!;
	if (line.startsWith("## ")) section = line.slice(3).trim();
	if (line.trim() === "### Index") {
		let h = i + 1;
		while (h < lines.length && !lines[h]!.trim().startsWith("|")) h++;
		const header = cells(lines[h]!);
		const dep = header.indexOf("Depends on");
		if (header[0] !== "Id" || dep < 0) {
			errors.push(`${where(h + 1)}: the index table of "${section}" has no Id / Depends on columns`);
			continue;
		}
		milestones.push(section);
		readTable(h).forEach(({ cells: c, line: ln }, row) => {
			const id = c[0]!;
			if (todos.has(id)) errors.push(`${where(ln)}: ${id} is defined twice`);
			todos.set(id, { id, milestone: milestones.length - 1, milestoneName: section, row, deps: [], line: ln });
			rawTodoDeps.set(id, tokens(c[dep] ?? ""));
		});
	}
	if (section === "0.1 PR sequence" && line.trim().startsWith("| PR |") && !prTableSeen) {
		prTableSeen = true;
		const header = cells(line);
		const col = (name: string) => header.indexOf(name);
		const [cTodos, cDeps, cGroup, cSize] = [col("Todos"), col("Depends on"), col("Group"), col("Size")];
		if ([cTodos, cDeps, cGroup, cSize].some((c) => c < 0)) {
			errors.push(`${where(i + 1)}: the PR table needs Todos / Depends on / Group / Size columns`);
			continue;
		}
		readTable(i).forEach(({ cells: c, line: ln }, row) => {
			const id = c[0]!;
			if (prs.has(id)) errors.push(`${where(ln)}: ${id} is listed twice`);
			const size = /\(([\d½]+)\s*d\)/.exec(c[cSize] ?? "")?.[1] ?? "";
			const days = size === "½" ? 0.5 : Number(size.replace("½", "")) + (size.endsWith("½") ? 0.5 : 0);
			if (!size) errors.push(`${where(ln)}: ${id} has no size in days`);
			prs.set(id, { id, row, todos: [], deps: [], group: Number(c[cGroup]), days, line: ln });
			rawPrDeps.set(id, [...(c[cDeps] ?? "").matchAll(/\bPR\d+\b/g)].map((m) => m[0]));
			prs.get(id)!.todos = tokens(c[cTodos] ?? "").flatMap(([a, b]) => (b ? [a, b] : [a]));
		});
	}
}

if (milestones.length === 0) errors.push(`${where(1)}: no "### Index" table found`);
if (!prTableSeen) errors.push(`${where(1)}: no PR table found in "0.1 PR sequence"`);

const expand = (from: string, to: string | undefined, at: string): string[] => {
	if (to === undefined) return [from];
	const a = parseId(from);
	const b = parseId(to);
	if (a.prefix !== b.prefix || cmpId(from, to) > 0) {
		errors.push(`${at}: range ${from}–${to} is not a range of one prefix`);
		return [from, to];
	}
	const inside = [...todos.keys()].filter(
		(id) => parseId(id).prefix === a.prefix && cmpId(id, from) >= 0 && cmpId(id, to) <= 0,
	);
	return [...new Set([from, ...inside, to])];
};

for (const [id, raw] of rawTodoDeps) {
	const t = todos.get(id)!;
	t.deps = [...new Set(raw.flatMap(([a, b]) => expand(a, b, where(t.line))))].filter((d) => !IGNORED.has(d));
}
for (const [id, deps] of rawPrDeps) prs.get(id)!.deps = [...new Set(deps)];

// ── Todo checks ──────────────────────────────────────────────────────────────────────────────

for (const t of todos.values()) {
	for (const d of t.deps) {
		const dep = todos.get(d);
		if (!dep) {
			errors.push(`${where(t.line)}: ${t.id} depends on ${d}, which no index table defines`);
			continue;
		}
		if (d === t.id) errors.push(`${where(t.line)}: ${t.id} depends on itself`);
		else if (dep.milestone > t.milestone)
			errors.push(
				`${where(t.line)}: ${t.id} (${t.milestoneName}) depends on ${d}, which sits in a later milestone (${dep.milestoneName})`,
			);
		else if (dep.milestone === t.milestone && dep.row > t.row)
			errors.push(`${where(t.line)}: ${t.id} depends on ${d}, listed below it in the same table (line ${dep.line})`);
	}
}

const findCycle = <T extends { id: string }>(nodes: Map<string, T>, next: (n: T) => string[]) => {
	const state = new Map<string, 1 | 2>();
	const stack: string[] = [];
	const visit = (id: string): string[] | undefined => {
		state.set(id, 1);
		stack.push(id);
		for (const d of next(nodes.get(id)!)) {
			if (!nodes.has(d)) continue;
			if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
			if (!state.has(d)) {
				const c = visit(d);
				if (c) return c;
			}
		}
		stack.pop();
		state.set(id, 2);
		return undefined;
	};
	for (const id of nodes.keys()) {
		if (!state.has(id)) {
			const c = visit(id);
			if (c) return c;
		}
	}
	return undefined;
};

const todoCycle = findCycle(todos, (t) => t.deps);
if (todoCycle) errors.push(`todo cycle: ${todoCycle.join(" → ")}`);

// ── PR checks ────────────────────────────────────────────────────────────────────────────────

const threadFiles = existsSync(threadsDir) ? readdirSync(threadsDir) : [];
const covered = new Set<string>();
for (const p of prs.values()) {
	for (const t of p.todos) {
		const todo = todos.get(t);
		if (!todo) errors.push(`${where(p.line)}: ${p.id} covers ${t}, which no index table defines`);
		else if (todo.milestone !== 0) errors.push(`${where(p.line)}: ${p.id} covers ${t}, which is not a 0.1 todo`);
		covered.add(t);
	}
	for (const d of p.deps) {
		const dep = prs.get(d);
		if (!dep) errors.push(`${where(p.line)}: ${p.id} depends on ${d}, which is not a row of the PR table`);
		else if (d === p.id) errors.push(`${where(p.line)}: ${p.id} depends on itself`);
		else if (dep.row > p.row) errors.push(`${where(p.line)}: ${p.id} depends on ${d}, listed below it`);
	}
	if (!threadFiles.some((f) => f.startsWith(`${p.id}-`) && f.endsWith(".md")))
		errors.push(`${where(p.line)}: ${p.id} has no thread brief ${relative(process.cwd(), threadsDir)}/${p.id}-*.md`);
}
for (const t of todos.values()) {
	if (t.milestone === 0 && !covered.has(t.id) && !GATES.has(t.id))
		errors.push(`${where(t.line)}: 0.1 todo ${t.id} is not covered by any PR row`);
}

const prCycle = findCycle(prs, (p) => p.deps);
if (prCycle) errors.push(`PR cycle: ${prCycle.join(" → ")}`);

if (!prCycle) {
	const group = new Map<string, number>();
	const groupOf = (id: string): number => {
		if (!group.has(id)) {
			const deps = prs.get(id)!.deps.filter((d) => prs.has(d));
			group.set(id, 1 + Math.max(0, ...deps.map(groupOf)));
		}
		return group.get(id)!;
	};
	for (const p of prs.values()) {
		const g = groupOf(p.id);
		if (p.group !== g) errors.push(`${where(p.line)}: ${p.id} is in group ${p.group}; its dependencies put it in ${g}`);
	}
}

// ── Report ───────────────────────────────────────────────────────────────────────────────────

if (errors.length > 0) {
	console.error(`plan-graph: ${errors.length} problem(s) in ${relative(process.cwd(), planPath)}`);
	for (const e of errors) console.error(`  ${e}`);
	process.exit(1);
}

// Critical path: the longest chain of PRs by size in days.
const best = new Map<string, { days: number; path: string[] }>();
const longest = (id: string): { days: number; path: string[] } => {
	if (!best.has(id)) {
		const p = prs.get(id)!;
		const before = p.deps
			.map(longest)
			.reduce((a, b) => (b.days > a.days || (b.days === a.days && b.path.length > a.path.length) ? b : a), {
				days: 0,
				path: [] as string[],
			});
		best.set(id, { days: before.days + p.days, path: [...before.path, id] });
	}
	return best.get(id)!;
};
const critical = [...prs.keys()]
	.map(longest)
	.reduce((a, b) => (b.days > a.days || (b.days === a.days && b.path.length > a.path.length) ? b : a));
const total = [...prs.values()].reduce((s, p) => s + p.days, 0);

console.log(
	`plan-graph: ok — ${todos.size} todos in ${milestones.length} index tables, ${prs.size} PRs (${total} agent-days), ${Math.max(...[...prs.values()].map((p) => p.group))} groups`,
);
console.log(`0.1 critical path: ${critical.path.length} PRs, ${critical.days} agent-days`);
console.log(`  ${critical.path.join(" → ")}`);
