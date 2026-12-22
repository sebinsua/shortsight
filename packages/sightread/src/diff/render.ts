// Render the stable diff result as aligned text or a single JSON object.
import { bold, dim, range } from "../layout.ts";
import { fromHandle, type GraphNode } from "../model.ts";
import type { GitFile } from "./git.ts";

export interface DiffResult {
	base: string;
	baseRef?: string;
	project: string;
	tsconfig?: string;
	totalChanged?: number;
	changed: Array<
		GraphNode & {
			status: "edited" | "added" | "deleted" | "moved";
			baseRanges?: { start: number; end: number }[];
			oldPath?: string;
		}
	>;
	callers: GraphNode[];
	chains: Array<{ handles: string[]; hops: Array<{ from: string; to: string; kind: string }>; byName?: true }>;
	tests: Array<GraphNode & { byName?: true }>;
	notes: string[];
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const relation: Record<string, string> = {
	calls: "called by",
	accesses: "accessed by",
	instantiates: "instantiated by",
	type_ref: "used as a type by",
	doc_ref: "linked from the docs of",
	extends: "extended by",
	implements: "implemented by",
	overrides: "overridden by",
	dispatches: "dispatched to by",
	renders: "rendered by",
	by_name: "named in",
};
const maxChildren = 8;

// Join sorted line numbers into runs: 10-18, 22-28, 32.
function lineRuns(lines: number[]): string {
	const runs: Array<{ start: number; end: number }> = [];
	for (const line of [...new Set(lines)].toSorted((a, b) => a - b)) {
		const last = runs.at(-1);
		if (last && line <= last.end + 1) last.end = line;
		else runs.push({ start: line, end: line });
	}
	return runs.map(({ start, end }) => (start === end ? `${start}` : `${start}-${end}`)).join(", ");
}

// Draw what reaches each changed declaration as a tree. A caller is expanded the first time it
// appears and marked "shown above" after that, so shared callers are drawn once.
function impactTrees(
	value: DiffResult,
	files: Map<string, GitFile>,
	color: boolean,
): { rows: string[]; shown: Set<string> } {
	const nodes = new Map([...value.changed, ...value.callers].map((node) => [node.handle, node]));
	const callersOf = new Map<string, Map<string, string>>();
	for (const { handles, hops } of value.chains)
		for (let index = 1; index < handles.length; index++) {
			const target = handles[index];
			const callers = callersOf.get(target) ?? new Map<string, string>();
			if (!callers.has(handles[index - 1])) callers.set(handles[index - 1], hops[index - 1]?.kind ?? "calls");
			callersOf.set(target, callers);
		}
	const shown = new Set<string>();
	const changedHere = new Set(value.changed.map((node) => node.handle));
	const describe = (handle: string) => {
		const node = nodes.get(handle);
		const ref = fromHandle(handle);
		const file = node?.file ?? ref?.file ?? handle;
		const where = node && (node.site || node.ranges?.length) ? `${file}:${range(node).replaceAll(", ", ",")}` : file;
		return `${where}  ${bold(node?.name ?? ref?.name ?? handle, color)}`;
	};
	const rows: string[] = [];
	const branch = (handle: string, prefix: string) => {
		const callers = [...(callersOf.get(handle) ?? [])];
		const visible = callers.slice(0, maxChildren);
		visible.forEach(([caller, kind], index) => {
			const last = index === visible.length - 1 && callers.length <= maxChildren;
			// One that changed too has a tree of its own.
			const own = changedHere.has(caller);
			const repeat = !own && shown.has(caller);
			shown.add(caller);
			rows.push(
				`${prefix}${dim(last ? "└─ " : "├─ ", color)}${dim(relation[kind] ?? `${kind} by`, color)} ${describe(caller)}${own ? dim("  (changed too)", color) : repeat ? dim("  (shown above)", color) : ""}`,
			);
			if (!repeat && !own) branch(caller, `${prefix}${last ? "   " : dim("│  ", color)}`);
		});
		if (callers.length > maxChildren)
			rows.push(
				`${prefix}${dim("└─ ", color)}${dim(`… ${plural(callers.length - maxChildren, "more caller")}`, color)}`,
			);
	};
	for (const file of new Set(value.changed.map((node) => node.file))) {
		const info = files.get(file);
		const label =
			info?.status === "untracked" || info?.status === "added"
				? "  (new file)"
				: info?.status === "deleted"
					? "  (deleted file)"
					: info?.oldPath
						? `  (renamed from ${info.oldPath})`
						: "";
		rows.push("", `${bold(file, color)}${label}`);
		const changed = value.changed.filter((node) => node.file === file);
		const width = Math.max(...changed.map((node) => range(node).length));
		for (const node of changed) {
			const status =
				node.status === "deleted"
					? "deleted (base lines)"
					: node.status === "moved"
						? `moved (from ${node.oldPath})`
						: node.status;
			rows.push(`  ${dim(range(node).padStart(width), color)}  ${bold(node.name, color)}  ${status}`);
			shown.add(node.handle);
			if (callersOf.has(node.handle)) branch(node.handle, "  ");
			else if (node.status !== "added") rows.push(`  ${dim("└─ no callers", color)}`);
		}
	}
	return { rows, shown };
}

function otherCallerRows(callers: DiffResult["callers"], shown: Set<string>, color: boolean): string[] {
	const files = new Map<string, DiffResult["callers"]>();
	for (const caller of callers) {
		if (shown.has(caller.handle)) continue;
		const group = files.get(caller.file) ?? [];
		group.push(caller);
		files.set(caller.file, group);
	}
	return [...files].flatMap(([file, nodes]) => [
		bold(file, color),
		...nodes.map((node) => `  ${dim(range(node), color)}  ${bold(node.name, color)}`),
	]);
}

// Each test file, then one row per name it uses, with the lines.
function testRows(value: DiffResult, color: boolean): string[] {
	const files = new Map<string, Map<string, { name: string; lines: number[]; byName: boolean }>>();
	for (const node of value.tests) {
		const names = files.get(node.file) ?? new Map<string, { name: string; lines: number[]; byName: boolean }>();
		const key = JSON.stringify([node.name, !!node.byName]);
		const group = names.get(key) ?? { name: node.name, lines: [], byName: !!node.byName };
		if (node.site) group.lines.push(node.site.start);
		names.set(key, group);
		files.set(node.file, names);
	}
	return [...files].flatMap(([file, names]) => [
		bold(file, color),
		...[...names.values()].map(
			({ name, lines, byName }) =>
				`  ${bold(name, color)}${lines.length ? ` on ${lines.length === 1 ? "line" : "lines"} ${lineRuns(lines)}` : ""}${byName ? dim("  (by name)", color) : ""}`,
		),
	]);
}

/** Show counts, then each change with what reaches it, the tests that use it, and bounded notes. */
export function renderDiffText(value: DiffResult, files: Map<string, GitFile>, color: boolean): string {
	const testCount = new Set(value.tests.map(({ file }) => file)).size;
	const total = value.totalChanged ?? value.changed.length;
	const what =
		total === 1 && value.changed.length === 1
			? `${value.changed[0].name} ${value.changed[0].status}`
			: `${total} changed${value.totalChanged === undefined ? "" : ` (${value.changed.length} analysed)`}`;
	const lines = [
		`diff against ${value.baseRef ? `${value.baseRef} (${value.base.slice(0, 12)})` : value.base.slice(0, 12)}${value.project === "." ? "" : ` in ${value.project}`}${value.tsconfig && value.tsconfig !== "tsconfig.json" ? ` using ${value.tsconfig}` : ""}: ${what} · used by ${value.callers.length} · tested by ${plural(testCount, "file")}`,
	];
	const section = (title: string, rows: string[]) => {
		if (rows.length) lines.push("", title, ...rows);
	};
	const trees = impactTrees(value, files, color);
	lines.push(...trees.rows);
	section("other callers", otherCallerRows(value.callers, trees.shown, color));
	section("tests", testRows(value, color));
	section(
		"notes",
		value.notes.slice(0, 40).map((note) => `  ${note}`),
	);
	if (lines.length === 1) lines.push("", "(no changes)");
	return lines.join("\n");
}
