// Query graph impact and add syntax-backed callers, chains, and direct test sites.
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fromHandle, traceCut, useKind, type GraphNode } from "../model.ts";
import type { PathMapper } from "../paths.ts";
import type { ParsedConfig, Project } from "../project.ts";
import { handleFor, indexedDeclarations, type Declaration, type Parser } from "../ranges.ts";
import type { ReferenceIndex } from "../references.ts";
import { traceOf, type Hop, type Trace } from "../response.ts";
import type { GraphClient } from "../upstream.ts";
import type { ChangedSymbol, MatchedChanges } from "./changes.ts";
import type { GitChanges } from "./git.ts";
import type { Note } from "./notes.ts";

/** What a diff uses of the server it runs in. */
export interface DiffContext {
	project: Project;
	client: GraphClient;
	ranges: Parser;
	references: Pick<ReferenceIndex, "program" | "uses">;
}

export interface Impact {
	changed: ChangedSymbol[];
	totalChanged: number;
	callers: GraphNode[];
	chains: Array<{ handles: string[]; hops: Array<{ from: string; to: string; kind: string }>; byName?: true }>;
	tests: Array<GraphNode & { byName?: true }>;
	notes: Note[];
}

// The graph caps a trace at the symbols asked for and twice as many hops. Within that, an impact trace holds every
// caller three levels up; past it, the nearest callers come from a reverse trace too.
const IMPACT_LIMIT = 200;
const REVERSE_LIMIT = 24;
const testFile = (file: string) => /\.test\.|\.spec\.|(?:^|\/)__tests__\//.test(file);
const trace = (symbol: ChangedSymbol, direction: "impact" | "reverse", maxNodes: number) => ({
	type: "trace",
	from: symbol.node.handle,
	direction,
	maxDepth: 3,
	maxNodes,
});
// Its budget, not its depth, cut the walk.
const capped = (value: Trace) => traceCut(value, IMPACT_LIMIT, 3) === "maxNodes";

function searchable(item: ChangedSymbol, declarations: Declaration[]): boolean {
	const indexed = indexedDeclarations(declarations);
	return (
		indexed.some((declaration) => declaration.name === item.node.name) &&
		!declarations.some(
			(declaration) => declaration.kind === "interface" && item.node.name.startsWith(`${declaration.name}.`),
		)
	);
}

interface ImportPaths {
	root: string;
	baseUrl?: string;
	pathsBasePath?: string;
	paths: Record<string, string[]>;
}

function importPaths(project: Project, parsed: ParsedConfig["options"]): ImportPaths {
	// TypeScript still reports these two, but leaves them out of its types.
	const options: typeof parsed & { baseUrl?: unknown; pathsBasePath?: unknown } = parsed;
	const paths = options.paths;
	return {
		root: project.root,
		baseUrl: typeof options.baseUrl === "string" ? options.baseUrl : undefined,
		pathsBasePath: typeof options.pathsBasePath === "string" ? options.pathsBasePath : dirname(project.tsconfig),
		paths:
			paths && typeof paths === "object" && !Array.isArray(paths)
				? Object.fromEntries(
						Object.entries(paths).filter(
							(entry): entry is [string, string[]] =>
								Array.isArray(entry[1]) && entry[1].every((part) => typeof part === "string"),
						),
					)
				: {},
	};
}

function matchesModule(resolved: string, target: string): boolean {
	if (resolved === target) return true;
	if (
		[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].some(
			(extension) => resolved + extension === target || resolved + "/index" + extension === target,
		)
	)
		return true;
	const sourceExtension = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
	return Object.entries(sourceExtension).some(
		([extension, replacements]) =>
			resolved.endsWith(extension) &&
			replacements.some((replacement) => resolved.slice(0, -extension.length) + replacement === target),
	);
}

function importsFile(source: string, importer: string, target: string, config: ImportPaths): boolean {
	const statements = /\b(?:import|export)\b[^;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]/g;
	for (const match of source.matchAll(statements)) {
		const specifier = match[1] ?? match[2];
		if (specifier.startsWith(".")) {
			if (matchesModule(posix.normalize(posix.join(dirname(importer), specifier)), target)) return true;
			continue;
		}
		for (const [pattern, replacements] of Object.entries(config.paths)) {
			const wildcard = pattern.indexOf("*");
			const captured =
				wildcard < 0
					? specifier === pattern
						? ""
						: undefined
					: specifier.startsWith(pattern.slice(0, wildcard)) && specifier.endsWith(pattern.slice(wildcard + 1))
						? specifier.slice(wildcard, specifier.length - (pattern.length - wildcard - 1))
						: undefined;
			if (captured === undefined) continue;
			for (const replacement of replacements) {
				const mapped = replacement.replace("*", captured);
				const local = relative(config.root, resolve(config.baseUrl ?? config.pathsBasePath ?? config.root, mapped))
					.split(sep)
					.join("/");
				if (matchesModule(local, target)) return true;
			}
		}
		if (config.baseUrl) {
			const local = relative(config.root, resolve(config.baseUrl, specifier)).split(sep).join("/");
			if (matchesModule(local, target)) return true;
		}
	}
	return false;
}

// A file's path relative to the project: `../` for a sibling package's that the program loads, or undefined for one
// outside it.
function projectFile(git: GitChanges, project: Project, file: string, inProgram: (absolute: string) => boolean) {
	const local = git.projectPath(file);
	if (!local.outside) return local.path;
	const absolute = resolve(git.repository, file);
	return inProgram(absolute) ? relative(realpathSync(project.root), absolute).split(sep).join("/") : undefined;
}

// A string ends at its first quote that isn't escaped, or where they all are, as in a regular expression, at the last.
// Each character matches one way only, so a long run of escapes can't make this take exponential time.
const strings = /(['"`])(?:(?:\\.|(?!\1)[^\\\r\n])*\1|.*\1)/g;
const lastPart = (name: string) => name.split(".").at(-1)!;

/** A line of the project's code that holds a changed symbol's name. */
interface Site {
	file: string;
	line: number;
	text: string;
	/** Its whole file. */
	source: string;
}

// Every line that may name a changed symbol, other than imports, found once for them all.
async function findSites(
	git: GitChanges,
	project: Project,
	changed: ChangedSymbol[],
	inProgram: (absolute: string) => boolean,
	wanted: (file: string) => boolean,
): Promise<Site[]> {
	const sites: Site[] = [];
	for (const [path, lines] of await git.grep(changed.map(({ node }) => lastPart(node.name)))) {
		const file = projectFile(git, project, path, inProgram);
		if (!file || !wanted(file)) continue;
		const source = await readFile(join(project.root, file), "utf8").catch(() => undefined);
		if (source === undefined) continue;
		const texts = source.split("\n");
		for (const line of lines) {
			const text = texts[line - 1] ?? "";
			if (/^\s*(?:import\b|export\b[^\n]*\bfrom\b)/.test(text)) continue;
			sites.push({ file, line, text, source });
		}
	}
	return sites;
}

// The sites that name one symbol, in files that import its own.
function relevantHits(
	git: GitChanges,
	item: ChangedSymbol,
	includeOwnFile: boolean,
	config: ImportPaths,
	sites: Site[],
): Site[] {
	const name = lastPart(item.node.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const word = new RegExp(`(?<![\\w$])${name}(?![\\w$])`);
	// Without its strings, a line can hold a name it never did, as `"get" + "User"` does, so the line itself has to too.
	const written = new RegExp(`(?<!\\w)${name}(?!\\w)`);
	const target =
		item.node.status === "moved" && item.file.oldPath
			? (git.projectPath(item.file.oldPath).path ?? item.node.file)
			: item.node.file;
	const imports = new Map<string, boolean>();
	return sites.filter(({ file, text, source }) => {
		if (!written.test(text)) return false;
		if (file === item.node.file) {
			if (!includeOwnFile) return false;
		} else {
			if (!imports.has(file)) imports.set(file, importsFile(source, file, target, config));
			if (!imports.get(file)) return false;
		}
		return word.test(text.replace(strings, ""));
	});
}

type Lookup = {
	getDeclarations(file: string): Promise<Declaration[]>;
	nodeFor(handle: string): Promise<GraphNode | undefined>;
};

function selectChanges(matched: MatchedChanges) {
	const ordered = matched.changed.toSorted(
		(a, b) =>
			Number(a.node.status === "added") - Number(b.node.status === "added") ||
			Number(testFile(a.node.file)) - Number(testFile(b.node.file)) ||
			a.node.file.localeCompare(b.node.file) ||
			(a.node.ranges?.[0]?.start ?? 0) - (b.node.ranges?.[0]?.start ?? 0),
	);
	const changed = ordered.slice(0, 30);
	const notes = [...matched.notes];
	if (ordered.length > 30) {
		const omitted = ordered.slice(30);
		const counts = (["edited", "deleted", "moved", "added"] as const)
			.map((status) => ({ status, count: omitted.filter((item) => item.node.status === status).length }))
			.filter(({ count }) => count)
			.map(({ status, count }) => `${count} ${status}`);
		notes.push({ kind: "omitted", text: `${omitted.length} omitted (cap 30): ${counts.join(", ")}` });
	}
	return { ordered, changed, notes };
}

interface Traced {
	item: ChangedSymbol;
	/** Undefined when the graph didn't answer with a trace. */
	impact?: Trace;
	/** The nearest callers, asked for when the impact trace was cut short. */
	reverse?: Trace;
}

async function traceAll(client: GraphClient, items: ChangedSymbol[], direction: "impact" | "reverse", limit: number) {
	return (await client.batch(items.map((item) => trace(item, direction, limit)))).map(({ value }) => traceOf(value));
}

// The graph checks the files for changes on every request, so its answer is for the files as they are now. One saved
// between being parsed here and traced there can still differ, and is left out.
async function queryGraph(client: GraphClient, changed: ChangedSymbol[]) {
	const active = changed.filter(({ node }) => node.status !== "deleted");
	const impacts = await traceAll(client, active, "impact", IMPACT_LIMIT);
	const traced: Traced[] = [];
	const notes: Note[] = [];
	for (const [index, item] of active.entries()) {
		const impact = impacts[index];
		const line = impact?.start?.sourceSpan?.startLine ?? impact?.start?.line;
		if (line !== undefined && !item.codeStarts.includes(line))
			notes.push({ kind: "other", text: `${item.node.handle}: graph disagrees with the file; skipped` });
		else traced.push({ item, impact });
	}
	const cut = traced.filter(({ impact }) => impact && capped(impact));
	const reverses = await traceAll(
		client,
		cut.map(({ item }) => item),
		"reverse",
		REVERSE_LIMIT,
	);
	for (const [index, entry] of cut.entries()) entry.reverse = reverses[index];
	return { traced, notes };
}

function createLookup(git: GitChanges, project: Project, parser: Parser, matched: MatchedChanges): Lookup {
	const declarations = matched.current;
	const getDeclarations = async (file: string): Promise<Declaration[]> => {
		const cached = declarations.get(file);
		if (cached) return cached;
		try {
			const parsed = indexedDeclarations(await parser.parse(file, await readFile(join(project.root, file), "utf8")));
			declarations.set(file, parsed);
			return parsed;
		} catch {
			return [];
		}
	};
	const nodeFor = async (handle: string): Promise<GraphNode | undefined> => {
		const ref = fromHandle(handle);
		// A caller in a sibling package is the graph's too, as `../lib/shared.ts`; one outside the repository isn't.
		if (!ref || relative(git.repository, resolve(realpathSync(project.root), ref.file)).startsWith(".."))
			return undefined;
		const items = (await getDeclarations(ref.file)).filter((item) => handleFor(ref.file, item) === handle);
		return {
			handle,
			name: ref.name,
			kind: ref.kind,
			file: ref.file,
			ranges: items.length ? items.map(({ start, end }) => ({ start, end })) : null,
		};
	};
	return { getDeclarations, nodeFor };
}

type Chain = Impact["chains"][number];
type ChainHop = Chain["hops"][number];

function incomingEdges(item: ChangedSymbol, edges: Hop[], testMap: Map<string, GraphNode & { byName?: true }>) {
	const incoming = new Map<string, ChainHop[]>();
	for (const edge of edges) {
		const { evidence } = edge;
		if (evidence && testFile(evidence.file) && edge.to === item.node.handle) {
			const line = evidence.startLine;
			testMap.set(`${evidence.file}:${line}:${item.node.name}`, {
				handle: `${evidence.file}#${item.node.name}:site:${line}-${line}`,
				name: item.node.name,
				file: evidence.file,
				ranges: null,
				site: { start: line, end: line },
			});
		}
		const existing = incoming.get(edge.to) ?? [];
		if (!existing.some((hop) => hop.from === edge.from && hop.kind === edge.kind))
			existing.push({ from: edge.from, to: edge.to, kind: edge.kind });
		incoming.set(edge.to, existing);
	}
	return incoming;
}

function findChains(item: ChangedSymbol, incoming: Map<string, ChainHop[]>, changedHandles: Set<string>): Chain[] {
	const found: Chain[] = [];
	const visit = (target: string, tail: Chain, seen: Set<string>) => {
		if (tail.handles.length > 3) return;
		for (const hop of incoming.get(target) ?? []) {
			const caller = hop.from;
			const ref = fromHandle(caller);
			if (!ref || testFile(ref.file) || seen.has(caller)) continue;
			// New code using new code says nothing about what the change affects.
			if (item.node.status === "added" && changedHandles.has(caller)) continue;
			const chain = { handles: [caller, ...tail.handles], hops: [hop, ...tail.hops] };
			found.push(chain);
			// One that changed too has its own callers traced.
			if (!changedHandles.has(caller)) visit(caller, chain, new Set([...seen, caller]));
		}
	};
	visit(item.node.handle, { handles: [item.node.handle], hops: [] }, new Set([item.node.handle]));
	return found.toSorted(
		(a, b) =>
			Number(fromHandle(a.handles[0])?.file === item.node.file) -
				Number(fromHandle(b.handles[0])?.file === item.node.file) || b.handles.length - a.handles.length,
	);
}

async function recordChains(
	found: Chain[],
	nodeFor: Lookup["nodeFor"],
	callerMap: Map<string, GraphNode>,
	chains: Impact["chains"],
	changedHandles: Set<string>,
) {
	const indexed: Chain[] = [];
	for (const chain of found) {
		const { handles } = chain;
		const nodes = await Promise.all(handles.slice(0, -1).map(nodeFor));
		if (nodes.some((node) => !node?.ranges?.length)) continue;
		indexed.push(chain);
		for (const node of nodes) if (node && !changedHandles.has(node.handle)) callerMap.set(node.handle, node);
	}
	const seenOuter = new Set<string>();
	const drawn = { changed: 0, unchanged: 0 };
	for (const chain of indexed) {
		const { handles } = chain;
		const outer = handles[0];
		// Counted apart, so callers that changed too don't take the place of those that didn't.
		const kind = changedHandles.has(outer) ? "changed" : "unchanged";
		if (seenOuter.has(outer) || drawn[kind] >= 5) continue;
		drawn[kind]++;
		seenOuter.add(outer);
		chains.push(chain);
	}
}

async function graphChains(input: {
	traced: Traced[];
	changed: ChangedSymbol[];
	notes: Note[];
	callerMap: Map<string, GraphNode>;
	testMap: Map<string, GraphNode & { byName?: true }>;
	chains: Impact["chains"];
	nodeFor: Lookup["nodeFor"];
}) {
	const { traced, changed, notes, callerMap, testMap, chains, nodeFor } = input;
	const changedHandles = new Set(changed.map(({ node }) => node.handle));
	for (const { item, impact, reverse } of traced) {
		if (!impact?.start) {
			notes.push({
				kind: "unindexed",
				text: `${item.node.name}: not indexed: outside tsconfig or unsupported declaration`,
			});
			continue;
		}
		const edges = [...impact.hops, ...(reverse?.hops ?? [])];
		const cut = traceCut(impact, IMPACT_LIMIT, 3);
		if (cut === "maxNodes") {
			notes.push({ kind: "truncated", name: item.node.name });
			if (reverse && traceCut(reverse, REVERSE_LIMIT, 3) === "maxNodes")
				notes.push({
					kind: "other",
					text: `${item.node.name}: callers truncated at ${REVERSE_LIMIT} in the reverse trace too`,
				});
		}
		// The graph leaves out a dispatch to 12 or more implementations, so callers through it aren't shown.
		if (cut === "complete")
			notes.push({
				kind: "other",
				text: `${item.node.name}: callers through a dispatch to 12 or more implementations left out`,
			});
		const incoming = incomingEdges(item, edges, testMap);
		await recordChains(findChains(item, incoming, changedHandles), nodeFor, callerMap, chains, changedHandles);
	}
}

async function deletedCallers(input: {
	git: GitChanges;
	/** The deleted and moved symbols to look for. */
	gone: ChangedSymbol[];
	changed: ChangedSymbol[];
	getDeclarations: Lookup["getDeclarations"];
	nodeFor: Lookup["nodeFor"];
	callerMap: Map<string, GraphNode>;
	chains: Impact["chains"];
	config: ImportPaths;
	sites: Site[];
}) {
	const { git, gone, changed, getDeclarations, nodeFor, callerMap, chains, config, sites } = input;
	const changedHandles = new Set(changed.map(({ node }) => node.handle));
	for (const item of gone) {
		const found = new Set<string>();
		for (const hit of relevantHits(git, item, nodeStatusOwnFile(item), config, sites)) {
			const local = { path: hit.file };
			const decl = (await getDeclarations(local.path))
				.filter(({ start, end }) => start <= hit.line && hit.line <= end)
				.toSorted((a, b) => a.end - a.start - (b.end - b.start))[0];
			if (!decl) continue;
			const handle = handleFor(local.path, decl);
			if (found.has(handle) || found.size >= 5) continue;
			found.add(handle);
			const node = await nodeFor(handle);
			if (node && !changedHandles.has(handle)) callerMap.set(handle, node);
			chains.push({
				handles: [handle, item.node.handle],
				hops: [{ from: handle, to: item.node.handle, kind: "by_name" }],
				byName: true,
			});
		}
	}
}

function nodeStatusOwnFile(item: ChangedSymbol): boolean {
	return item.node.status === "deleted" && !item.node.name.includes(".");
}

// What the compiler's references add to the graph, which follows declarations: uses in tests, and at a file's top level,
// which is in none.
function referenceSites(input: {
	/** Each changed symbol's uses, for those TypeScript knows. */
	uses: Map<ChangedSymbol, GraphNode[]>;
	paths: PathMapper;
	testMap: Map<string, GraphNode & { byName?: true }>;
	callerMap: Map<string, GraphNode>;
	chains: Impact["chains"];
}) {
	const { uses, paths, testMap, callerMap, chains } = input;
	for (const [item, nodes] of uses) {
		const { name, handle: target } = item.node;
		const topLevel = new Map<string, GraphNode[]>();
		for (const use of nodes) {
			const file = paths.inputToProjectPath(use.file);
			const line = use.line!;
			if (testFile(file)) {
				const key = `${file}:${line}:${name}`;
				if (!testMap.has(key))
					testMap.set(key, {
						handle: `${file}#${name}:site:${line}-${line}`,
						name,
						file,
						ranges: null,
						site: { start: line, end: line },
					});
			} else if (!use.in) topLevel.set(file, [...(topLevel.get(file) ?? []), use]);
		}
		for (const [index, [file, sites]] of [...topLevel].entries()) {
			const lines = [...new Set(sites.map(({ line }) => line!))];
			const handle = `${file}#top level:site:${lines[0]}-${lines.at(-1)}`;
			callerMap.set(handle, {
				handle,
				name: "top level",
				file,
				ranges: lines.map((line) => ({ start: line, end: line })),
			});
			// The rest are listed as other callers.
			if (index < 5)
				chains.push({ handles: [handle, target], hops: [{ from: handle, to: target, kind: useKind(sites[0]!) }] });
		}
	}
}

// Tests outside the compiler's program, or of a symbol it doesn't know, by name.
function testSites(input: {
	/** Whether the compiler has already answered for a symbol's uses in a file. */
	answered: (item: ChangedSymbol, file: string) => boolean;
	git: GitChanges;
	changed: ChangedSymbol[];
	testMap: Map<string, GraphNode & { byName?: true }>;
	config: ImportPaths;
	sites: Site[];
}) {
	const { answered, git, changed, testMap, config, sites } = input;
	for (const item of changed) {
		for (const hit of relevantHits(git, item, false, config, sites)) {
			const local = { path: hit.file };
			if (!testFile(local.path) || answered(item, local.path)) continue;
			const key = `${local.path}:${hit.line}:${item.node.name}`;
			if (testMap.has(key)) continue;
			testMap.set(key, {
				handle: `${local.path}#${item.node.name}:site:${hit.line}-${hit.line}`,
				name: item.node.name,
				file: local.path,
				ranges: null,
				site: { start: hit.line, end: hit.line },
				byName: true,
			});
		}
	}
}

/** Collect capped changes, fresh graph impact, fallback callers, and test sites. */
export async function collectImpact(
	git: GitChanges,
	{ project, client, ranges: parser, references }: DiffContext,
	paths: PathMapper,
	options: ParsedConfig["options"],
	matched: MatchedChanges,
): Promise<Impact> {
	const { ordered, changed, notes } = selectChanges(matched);
	const queried = await queryGraph(client, changed);
	notes.push(...queried.notes);
	const { getDeclarations, nodeFor } = createLookup(git, project, parser, matched);
	const callerMap = new Map<string, GraphNode>();
	const testMap = new Map<string, GraphNode & { byName?: true }>();
	const chains: Impact["chains"] = [];
	const config = importPaths(project, options);
	await graphChains({ traced: queried.traced, changed, notes, callerMap, testMap, chains, nodeFor });
	const { inProgram } = matched;
	const searchableBefore = async (item: ChangedSymbol) => {
		const old = await git.baseText(item.file.oldPath ?? item.file.path);
		return !!old && searchable(item, await parser.parse(item.node.file, old));
	};
	const gone: ChangedSymbol[] = [];
	const tested: ChangedSymbol[] = [];
	for (const item of changed) {
		const { status, file } = item.node;
		const before = (status === "deleted" || status === "moved") && (await searchableBefore(item));
		if (before) gone.push(item);
		if (status === "deleted" ? before : searchable(item, await getDeclarations(file))) tested.push(item);
	}
	// Asked together, so they share one check of the project's files.
	const uses = new Map<ChangedSymbol, GraphNode[]>();
	await Promise.all(
		changed.map(async (item) => {
			if (item.node.status === "deleted") return;
			const found = await references.uses(item.node.handle, paths).catch(() => undefined);
			if (found) uses.set(item, found);
		}),
	);
	referenceSites({ uses, paths, testMap, callerMap, chains });
	// One that moved can still be imported from where it was, which the compiler no longer resolves.
	const answered = (item: ChangedSymbol, file: string) =>
		item.node.status !== "moved" && uses.has(item) && inProgram(resolve(realpathSync(project.root), file));
	const wanted = (file: string) => gone.length > 0 || (testFile(file) && tested.some((item) => !answered(item, file)));
	const sites = await findSites(git, project, [...gone, ...tested], inProgram, wanted);
	await deletedCallers({ git, gone, changed, getDeclarations, nodeFor, callerMap, chains, config, sites });
	testSites({ answered, git, changed: tested, testMap, config, sites });
	const tests = [...testMap.values()].toSorted((a, b) => a.file.localeCompare(b.file) || a.site!.start - b.site!.start);
	if (tests.length > 200) notes.push({ kind: "other", text: `... ${tests.length - 200} more direct test sites` });
	return {
		changed,
		totalChanged: ordered.length,
		callers: [...callerMap.values()].toSorted(
			(a, b) => a.file.localeCompare(b.file) || (a.ranges?.[0]?.start ?? 0) - (b.ranges?.[0]?.start ?? 0),
		),
		chains: chains.filter(
			(chain, index) =>
				!chains.some(
					(other, otherIndex) =>
						index !== otherIndex &&
						other.handles.length > chain.handles.length &&
						other.handles.slice(-chain.handles.length).every((handle, position) => handle === chain.handles[position]),
				),
		),
		tests: tests.slice(0, 200),
		notes,
	};
}
