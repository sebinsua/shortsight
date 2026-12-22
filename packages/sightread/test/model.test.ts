// Check generic normalisation of fields, symbols, edges, and source ranges.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeResult, omittedKeys } from "../src/model.ts";
import { preferFullName, resolveNames, resolveNamesSettled } from "../src/names.ts";
import { createPaths } from "../src/paths.ts";
import { createRangeIndex, type RangeIndex } from "../src/ranges.ts";
import { renderText } from "../src/render.ts";
import { startGraphClient, type GraphClient } from "../src/upstream.ts";
import { createFixtureProject } from "./fixture.ts";

const fixture = createFixtureProject({
	"app/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "preserve" } }),
	"app/src/x.ts": "export function greet() {}\nexport class A { sayHello() {} }\nexport class B { sayHello() {} }",
	"app/src/View.tsx": [
		"type Row<T> = { id: string; value: T };",
		"export function View<T>({ rows }: { rows: Row<T>[] }) {",
		"  return <main><h1>Rows</h1><section>{rows.map((row) =>",
		"    <article key={row.id}><p>{String(row.value)}</p></article>",
		"  )}</section></main>;",
		"}",
	].join("\n"),
});
const root = join(fixture.root, "app");
let client: GraphClient;
let ranges: RangeIndex;

beforeAll(async () => {
	client = await startGraphClient({ root, tsconfig: join(root, "tsconfig.json") });
	ranges = createRangeIndex(root);
});

afterAll(async () => {
	await ranges?.close();
	await client?.close();
	fixture.cleanup();
});

test("unknown symbol lists and scalar fields survive without request-specific mapping", async () => {
	const result = await normalizeResult(
		{ type: "experimental" },
		{
			result: {
				type: "experimental",
				extraSymbols: [
					{ name: "greet", kind: "function", file: "src/x.ts", line: 1 },
					{ name: "View", kind: "function", file: "src/View.tsx", line: 2 },
				],
				unknownScalar: "survives",
				empty: [],
				audit: "omit",
			},
		},
		ranges,
	);
	expect(result.sections.extraSymbols).toEqual(["src/x.ts#greet:function", "src/View.tsx#View:function"]);
	expect(result.sections.unknownScalar).toBe("survives");
	expect(result.sections).not.toHaveProperty("empty");
	expect(result.sections).not.toHaveProperty("audit");
	expect(result.nodes.find(({ name }) => name === "View")?.ranges).toEqual([{ start: 2, end: 6 }]);
	expect(omittedKeys).toContain("sourceSpan");
});

test("handle-only symbols, sites, edges, and empty fields normalise", async () => {
	const result = await normalizeResult(
		{ type: "trace", from: "greet" },
		{
			result: {
				type: "trace",
				start: { id: "src/x.ts#greet:function", name: "greet" },
				hops: [
					{
						from: "src/x.ts#A.sayHello:method",
						to: "src/x.ts#greet:function",
						kind: "calls",
						evidence: { file: "src/x.ts", startLine: 2, startCol: 10, endLine: 2, endCol: 18 },
					},
				],
				sites: [{ name: "greet", file: "src/x.ts", startLine: 2, endLine: 2 }],
				steps: ["duplicate"],
				unknown: {},
			},
		},
		ranges,
	);
	expect(result.nodes.map(({ handle }) => handle)).toContain("src/x.ts#A.sayHello:method");
	expect(result.nodes.find(({ site }) => site)?.site).toEqual({ start: 2, end: 2 });
	expect(result.edges).toEqual([
		{
			from: "src/x.ts#A.sayHello:method",
			to: "src/x.ts#greet:function",
			kind: "calls",
			at: { file: "src/x.ts", line: 2 },
		},
	]);
	expect(result.sections.hops).toEqual([0]);
	expect(result.sections).not.toHaveProperty("steps");
	expect(result.sections).not.toHaveProperty("unknown");
});

test("tour steps become edges only when both declaration names resolve uniquely", async () => {
	const request = { type: "tour", reinterpretations: ["greet"] };
	const result = await normalizeResult(
		request,
		{
			result: {
				type: "tour",
				entrypoints: [{ id: "src/x.ts#greet:function", name: "greet", file: "src/x.ts" }],
				nearby: [{ id: "src/x.ts#A.sayHello:method", name: "A.sayHello", file: "src/x.ts" }],
				primaryFlow: [
					{
						steps: [
							"A.sayHello -[calls at src/x.ts:2]-> greet",
							"unknown -[calls at src/x.ts:2]-> greet",
							"malformed step",
						],
					},
				],
			},
		},
		ranges,
	);
	expect(result.edges).toEqual([
		{
			from: "src/x.ts#A.sayHello:method",
			to: "src/x.ts#greet:function",
			kind: "calls",
			at: { file: "src/x.ts", line: 2 },
		},
	]);
	expect((result.sections.primaryFlow as { steps: unknown[] }[])[0].steps).toEqual([
		0,
		"unknown -[calls at src/x.ts:2]-> greet",
		"malformed step",
	]);
	expect(renderText(result, { color: false })).toContain("A.sayHello → greet  calls at x.ts:2");
	expect(renderText(result, { color: false })).toContain("unknown -[calls at src/x.ts:2]-> greet");
});

const neighbour = (id: string, name: string, kind: string, relation: string, line: number) => ({
	id,
	name,
	kind,
	file: "src/x.ts",
	relation,
	line,
	evidence: { file: "src/x.ts", startLine: line, startCol: 1, endLine: line, endCol: 2 },
});

test("details keeps what a method calls and accesses, what uses it, and its class's members once each", async () => {
	const result = await normalizeResult(
		{ type: "details", handles: ["src/x.ts#A:class", "src/x.ts#A.sayHello:method"] },
		{
			result: {
				type: "details",
				nodes: [
					{
						id: "src/x.ts#A:class",
						name: "A",
						kind: "class",
						file: "src/x.ts",
						line: 2,
						members: [
							{ name: "A.sayHello", kind: "method", line: 2 },
							{ name: "A.count", kind: "property", line: 2 },
						],
					},
					{
						id: "src/x.ts#A.sayHello:method",
						name: "A.sayHello",
						kind: "method",
						file: "src/x.ts",
						line: 2,
						calls: [
							neighbour("src/x.ts#greet:function", "greet", "function", "calls", 1),
							neighbour("src/x.ts#A.count:variable", "A.count", "property", "accesses", 2),
						],
						dependedOnBy: [neighbour("src/x.ts#B.sayHello:method", "B.sayHello", "method", "calls", 3)],
					},
				],
			},
		},
		ranges,
	);
	const edges = (key: string) =>
		(result.sections[key] as number[]).map((index) => {
			const { from, to, kind } = result.edges[index];
			return `${from} -${kind}-> ${to}`;
		});
	expect(edges("calls")).toEqual([
		"src/x.ts#A.sayHello:method -calls-> src/x.ts#greet:function",
		"src/x.ts#A.sayHello:method -accesses-> src/x.ts#A.count:variable",
	]);
	expect(edges("dependedOnBy")).toEqual(["src/x.ts#B.sayHello:method -calls-> src/x.ts#A.sayHello:method"]);
	expect(result.sections.members).toEqual(["src/x.ts#A.sayHello:method", "src/x.ts#A.count:variable"]);
	expect(result.nodes.filter(({ name }) => name === "A.count")).toHaveLength(1);
});

test("names resolve in one live lookup batch; ambiguous and unknown names suggest handles", async () => {
	let batches = 0;
	const counted: GraphClient = {
		...client,
		batch: async (requests) => {
			batches++;
			return client.batch(requests);
		},
	};
	const resolved = await resolveNames(counted, [
		{ type: "details", handles: ["greet"] },
		{ type: "trace", from: "greet", to: "src/x.ts#A.sayHello:method" },
	]);
	expect(batches).toBe(1);
	expect(resolved[0].handles).toEqual(["src/x.ts#greet:function"]);
	expect(resolved[1].from).toBe("src/x.ts#greet:function");
	expect(resolved[1].to).toBe("src/x.ts#A.sayHello:method");
	expect(await resolveNames(counted, [{ type: "trace", from: "src/x.ts#greet:function" }])).toEqual([
		{ type: "trace", from: "src/x.ts#greet:function" },
	]);
	await expect(resolveNames(client, [{ type: "trace", from: "sayHello" }])).rejects.toThrow(
		"sayHello is ambiguous; use a handle: src/x.ts#A.sayHello, src/x.ts#B.sayHello",
	);
	await expect(resolveNames(client, [{ type: "trace", from: "gret" }])).rejects.toThrow(
		"gret not found; nearest: src/x.ts#greet:function",
	);
	await expect(resolveNames(client, [{ type: "trace", from: "Missing.greet" }])).rejects.toThrow(
		"Missing.greet not found; nearest: src/x.ts#greet:function",
	);
});

test("symbol names the target of every request type; another type's field says which it expected", async () => {
	const settled = await resolveNamesSettled(client, [
		{ type: "details", symbol: ["greet"] },
		{ type: "trace", symbol: "greet" },
		{ type: "references", symbol: ["greet"] },
		{ type: "references", from: "greet" },
		{ type: "details", from: "greet" },
		{ type: "trace", symbol: ["greet", "greet"] },
	]);
	expect(settled).toEqual([
		{ request: { type: "details", handles: ["src/x.ts#greet:function"] } },
		{ request: { type: "trace", from: "src/x.ts#greet:function" } },
		{ request: { type: "references", symbol: "src/x.ts#greet:function" } },
		{ error: "references takes symbol, not from" },
		{ error: "details takes handles or symbol, not from" },
		{ error: "trace takes one symbol; got 2" },
	]);
});

test("unknown names in an empty project have no empty nearest suffix", async () => {
	const empty = createFixtureProject({
		"client/tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "preserve" } }),
		"client/src/View.tsx": "export {};",
	});
	const project = join(empty.root, "client");
	const graph = await startGraphClient({ root: project, tsconfig: join(project, "tsconfig.json") });
	try {
		await expect(resolveNames(graph, [{ type: "trace", from: "DefinitelyMissing" }])).rejects.toThrow(
			/^DefinitelyMissing not found$/,
		);
	} finally {
		await graph.close();
		empty.cleanup();
	}
});

test("file-qualified names resolve past ten matches and suggest from their own file", async () => {
	const files: Record<string, string> = {};
	for (let index = 0; index < 15; index++)
		files[`src/${index.toString().padStart(2, "0")}.ts`] = "export class C { get() {} }\n";
	files["src/14.ts"] = "export class C { get() {} getter() {} }\n";
	const wide = createFixtureProject(files);
	const graph = await startGraphClient({ root: wide.root, tsconfig: join(wide.root, "tsconfig.json") });
	try {
		expect((await resolveNames(graph, [{ type: "trace", from: "src/14.ts#C.get" }]))[0].from).toBe(
			"src/14.ts#C.get:method",
		);
		await expect(resolveNames(graph, [{ type: "trace", from: "src/14.ts#C.gett" }])).rejects.toThrow(
			"nearest: src/14.ts#C.get:method",
		);
	} finally {
		await graph.close();
		wide.cleanup();
	}
});

test("repository lookup has exact full text", async () => {
	const repo = join(import.meta.dir, "../../..");
	const project = { root: repo, tsconfig: join(repo, "tsconfig.json") };
	const live = await startGraphClient(project);
	const index = createRangeIndex(repo);
	try {
		const request = { type: "lookup", query: "createDeclarationParser", limit: 1 };
		const value = (await live.query(request)).value;
		const result = await normalizeResult(request, value, index);
		expect(renderText(result, { color: false })).toMatch(
			/^lookup for createDeclarationParser: 1 shown\n\nhits\n  = createDeclarationParser  exported function  packages\/sightread\/src\/ranges\.ts:\d+-\d+\n\nnote: more symbols matched; ask for something more specific$/,
		);
	} finally {
		await index.close();
		await live.close();
	}
}, 30_000);

test("a name that is a symbol's full name doesn't also match members named its last part", () => {
	const handles = ["src/hash.ts#hashPassword:function", "src/hash.ts#Other.hashPassword:method"];
	expect(preferFullName(handles, "hashPassword")).toEqual(["src/hash.ts#hashPassword:function"]);
	expect(preferFullName(handles.slice(1), "hashPassword")).toEqual(["src/hash.ts#Other.hashPassword:method"]);
});

const truncatedPath = (reason: string) =>
	normalizeResult(
		{ type: "trace", from: "a", to: "b" },
		{ next: { action: "inspect", reason }, result: { type: "trace", path: [], truncated: true } },
		ranges,
	);

test("a truncated path names the bound the graph says stopped it", async () => {
	expect(
		(await truncatedPath("Re-run with a larger `maxDepth` or `complete: true` to search the entire admitted graph."))
			.raise,
	).toBe("trace.maxDepth");
	expect(
		(
			await truncatedPath(
				"No path was found, but the walk did not follow a dispatch fanout of 12 or more implementations.",
			)
		).raise,
	).toBe("trace.complete");
});

test("in a nested project, a resolved name keeps the graph's handle, though the repository has a file at that path", async () => {
	const repository = mkdtempSync(join(realpathSync("/tmp"), "sr-nested-names-"));
	try {
		for (const file of ["src/a.ts", "client/src/a.ts"]) {
			mkdirSync(join(repository, file, ".."), { recursive: true });
			writeFileSync(join(repository, file), "export function target() { return 1; }\n");
		}
		execFileSync("git", ["init", "-q"], { cwd: repository });
		const graph: GraphClient = {
			requestTypes: () => [],
			query: async () => ({
				value: { result: { type: "lookup", hits: [{ id: "src/a.ts#target:function" }] } },
				isError: false,
			}),
			batch: async (requests) => Promise.all(requests.map((request) => graph.query(request))),
			close: async () => {},
		};
		const [resolved] = await resolveNamesSettled(
			graph,
			[{ type: "trace", from: "target" }],
			createPaths(join(repository, "client")),
		);
		expect(resolved).toEqual({ request: { type: "trace", from: "src/a.ts#target:function" } });
	} finally {
		rmSync(repository, { recursive: true, force: true });
	}
});

test("evidence from a sibling package's file keeps its columns", async () => {
	const repository = mkdtempSync(join(realpathSync("/tmp"), "sr-sibling-evidence-"));
	try {
		mkdirSync(join(repository, "app/src"), { recursive: true });
		mkdirSync(join(repository, "lib"), { recursive: true });
		writeFileSync(
			join(repository, "lib/shared.ts"),
			"export function shared() { return 1; }\nexport const use = () => shared();\n",
		);
		execFileSync("git", ["init", "-q"], { cwd: repository });
		const model = await normalizeResult(
			{ type: "trace", from: "a", direction: "reverse" },
			{
				result: {
					type: "trace",
					start: {
						id: "../../lib/shared.ts#shared:function",
						name: "shared",
						kind: "function",
						file: "../../lib/shared.ts",
						line: 1,
					},
					reached: [
						{
							id: "../../lib/shared.ts#use:variable",
							name: "use",
							kind: "variable",
							file: "../../lib/shared.ts",
							line: 2,
						},
					],
					hops: [
						{
							from: "../../lib/shared.ts#use:variable",
							to: "../../lib/shared.ts#shared:function",
							kind: "calls",
							evidence: { file: "../../lib/shared.ts", startLine: 2, startCol: 20, endLine: 2, endCol: 26 },
						},
					],
				},
			},
			ranges,
			createPaths(join(repository, "app/src")),
		);
		expect(model.edges[0]?.at).toEqual(expect.objectContaining({ line: 2, col: 20, endCol: 26 }));
	} finally {
		rmSync(repository, { recursive: true, force: true });
	}
});
