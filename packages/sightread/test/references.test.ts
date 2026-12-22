// Exercise compiler-resolved references through the CLI and a real graph server.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GraphResult } from "../src/model.ts";
import { createPaths } from "../src/paths.ts";
import { createReferenceIndex } from "../src/references.ts";
import { renderText } from "../src/render.ts";
import { createFixtureProject } from "./fixture.ts";

const repository = mkdtempSync(join(realpathSync("/tmp"), "sr-ref-"));
const root = join(repository, "client");
const runtime = mkdtempSync(join(realpathSync("/tmp"), "sr-run-"));
const cli = join(import.meta.dir, "../src/cli.ts");
const files: Record<string, string> = {
	"tsconfig.json":
		'{"compilerOptions":{"strict":true,"jsx":"react-jsx","module":"nodenext","moduleResolution":"nodenext"}}',
	"src/row.ts": [
		"export interface Getter { get(i: number): number; }",
		"export class Row implements Getter {",
		"  get(i: number) { return i; }",
		"}",
	].join("\n"),
	"src/barrel.ts": 'export { Row as ExportedRow } from "./row.ts";\n',
	"src/rows.ts": 'export * as Rows from "./row.ts";\n',
	"src/use.ts": [
		'import { Row as TableRow, type Getter } from "./row.ts";',
		'import { ExportedRow } from "./barrel.ts";',
		"const row = new TableRow();",
		"export function twice() { return row.get(1) + row.get(2); }",
		"export function multiline() { return row",
		"  .get(",
		"    3,",
		"  ); }",
		"export function optional() { return row?.get(0); }",
		"export function throughInterface(value: Getter) { return value.get(4); }",
		"export function throughExport() { return new ExportedRow().get(5); }",
		"class Cache { get(i: number) { return i; } }",
		"const get = (i: number) => i;",
		"export const decoys = new Cache().get(6) + get(7) + '.get('.length;",
	].join("\n"),
	"src/View.tsx": [
		'import { Row } from "./row.ts";',
		"type Item<T> = { id: string; value: T };",
		"export function View<T>({ items }: { items: Item<T>[] }) {",
		"  const row = new Row();",
		"  return <main data-count={row.get(8)}><header><h1>Rows</h1></header><section>",
		"    {items.map((item) => <article key={item.id}><h2>{item.id}</h2><p>{String(item.value)}</p></article>)}",
		"  </section></main>;",
		"}",
	].join("\n"),
	"src/containers.ts": [
		"export function target() { return 1; }",
		"export class Base {}",
		"export class Holder {",
		"  field = target;",
		"  constructor() { target(); }",
		"}",
		"export interface Face {",
		"  prop: typeof target;",
		"  method(): typeof target;",
		"}",
		"export namespace N { export function inner() { target(); } }",
	].join("\n"),
	"src/default-function.ts": 'import { target } from "./containers.ts";\nexport default function() { target(); }',
	"src/default-class.ts":
		'import { Base, target } from "./containers.ts";\nexport default class extends Base { method() { target(); } }',
	"src/overloads.ts": [
		"export function overloaded(value: string): string;",
		"export function overloaded(value: number): number;",
		"export function overloaded(value: string | number) { return value; }",
		"export interface Merged { first: string; }",
		"export interface Merged { second: number; }",
	].join("\n"),
};
mkdirSync(root);
for (const [name, contents] of Object.entries(files)) {
	const path = join(root, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${contents}\n`);
}

function run(...args: string[]) {
	return runIn(root, ...args);
}

function runIn(directory: string, ...args: string[]) {
	const child = Bun.spawnSync([process.execPath, cli, "--cwd", directory, ...args], {
		env: { ...Bun.env, XDG_RUNTIME_DIR: runtime },
	});
	return { code: child.exitCode, out: child.stdout.toString().trimEnd(), err: child.stderr.toString().trimEnd() };
}

const fresh = join(repository, "fresh");
mkdirSync(join(fresh, "src"), { recursive: true });
writeFileSync(join(fresh, "tsconfig.json"), '{"compilerOptions":{"strict":true,"module":"nodenext"}}\n');
writeFileSync(join(fresh, "src/row.ts"), "export class Row { get(i: number) { return i; } }\n");

afterAll(() => {
	run("stop");
	runIn(fresh, "stop");
	runIn(wide, "stop");
	rmSync(repository, { recursive: true, force: true });
	rmSync(runtime, { recursive: true, force: true });
});

test("references include each resolved occurrence and its source line", () => {
	const output = run("--json", JSON.stringify({ type: "references", symbol: "Row.get" }));
	expect(output.code).toBe(0);
	const [result] = JSON.parse(output.out) as Array<{
		type: string;
		shown: number;
		nodes: Array<{ file: string; line: number; col: number; endCol: number; text: string }>;
	}>;
	expect(result.type).toBe("references");
	expect(result.shown).toBe(7);
	expect(result.nodes.map(({ file, line, col, endCol, text }) => ({ file, line, col, endCol, text }))).toEqual([
		{
			file: "src/use.ts",
			line: 4,
			col: 38,
			endCol: 41,
			text: "export function twice() { return row.get(1) + row.get(2); }",
		},
		{
			file: "src/use.ts",
			line: 4,
			col: 51,
			endCol: 54,
			text: "export function twice() { return row.get(1) + row.get(2); }",
		},
		{ file: "src/use.ts", line: 6, col: 4, endCol: 7, text: "  .get(\n    3,\n  ); }" },
		{ file: "src/use.ts", line: 9, col: 42, endCol: 45, text: "export function optional() { return row?.get(0); }" },
		{
			file: "src/use.ts",
			line: 10,
			col: 64,
			endCol: 67,
			text: "export function throughInterface(value: Getter) { return value.get(4); }",
		},
		{
			file: "src/use.ts",
			line: 11,
			col: 60,
			endCol: 63,
			text: "export function throughExport() { return new ExportedRow().get(5); }",
		},
		{
			file: "src/View.tsx",
			line: 5,
			col: 32,
			endCol: 35,
			text: "  return <main data-count={row.get(8)}><header><h1>Rows</h1></header><section>",
		},
	]);
	expect(run(JSON.stringify({ type: "references", symbol: "Row.get" })).out).toBe(
		[
			"references to Row.get: 7 in 2 files",
			"declared at src/row.ts:3  get(i: number) { return i; }",
			"",
			"src/use.ts",
			"   4:38  in twice  export function twice() { return row.get(1) + row.get(2); }",
			"   4:51  in twice  export function twice() { return row.get(1) + row.get(2); }",
			"    6:4  in multiline  .get(",
			`${" ".repeat(25)}3,`,
			`${" ".repeat(23)}); }`,
			"   9:42  in optional  export function optional() { return row?.get(0); }",
			"  10:64  in throughInterface  export function throughInterface(value: Getter) { return value.get(4); }",
			"  11:60  in throughExport  export function throughExport() { return new ExportedRow().get(5); }",
			"",
			"src/View.tsx",
			"  5:32  in View  return <main data-count={row.get(8)}><header><h1>Rows</h1></header><section>",
		].join("\n"),
	);
});

test("declarations are included only when requested", () => {
	const [result] = JSON.parse(
		run(
			"--json",
			JSON.stringify({
				type: "references",
				symbol: "Row.get",
				includeDeclaration: true,
			}),
		).out,
	) as Array<{ nodes: Array<{ file: string; line: number; col: number; endCol: number; text: string }> }>;
	expect(
		result.nodes
			.filter(({ file }) => file === "src/row.ts")
			.map(({ file, line, col, endCol, text }) => ({ file, line, col, endCol, text })),
	).toEqual([{ file: "src/row.ts", line: 3, col: 3, endCol: 6, text: "  get(i: number) { return i; }" }]);
});

test("names, errors, help, and batches use the references request", () => {
	const help = run("--help");
	expect(help.out).toContain("references\n  symbol*");
	expect(help.out).toContain("  includeDeclaration");
	const missing = run(JSON.stringify({ type: "references", symbol: "Row.noSuchMethod" }));
	expect(missing.code).toBe(1);
	expect(missing.err).toContain("Row.noSuchMethod not found");
	const ambiguous = run(JSON.stringify({ type: "references", symbol: "get" }));
	expect(ambiguous.code).toBe(1);
	expect(ambiguous.err).toContain("get is ambiguous; use a handle:");
	const handle = run("--json", JSON.stringify({ type: "references", symbol: "src/row.ts#Row.get:method" }));
	expect((JSON.parse(handle.out) as Array<{ shown: number }>)[0].shown).toBe(7);
	const batch = run(
		"--json",
		JSON.stringify([
			{ type: "references", symbol: "Row.get" },
			{ type: "trace", from: "Row.get", direction: "reverse" },
		]),
	);
	expect(batch.code).toBe(0);
	const results = JSON.parse(batch.out) as Array<{ type: string; nodes: unknown[] }>;
	expect(results.map(({ type }) => type)).toEqual(["references", "trace"]);
	expect(results[0].nodes).toHaveLength(7);
	expect(results[1].nodes.length).toBeGreaterThan(0);
});

test("references follow edits, new files and deleted files between queries", () => {
	const write = (name: string, lines: string[]) => writeFileSync(join(fresh, name), `${lines.join("\n")}\n`);
	const sites = () =>
		(
			JSON.parse(runIn(fresh, "--json", JSON.stringify({ type: "references", symbol: "Row.get" })).out) as Array<{
				nodes: Array<{ file: string; line: number; col: number; text: string }>;
			}>
		)[0].nodes.map(({ file, line, col, text }) => `${file}:${line}:${col} ${text}`);
	write("src/a.ts", ['import { Row } from "./row.ts";', "export const a = (row: Row) => row.get(1);"]);
	write("src/b.ts", ['import { Row } from "./row.ts";', "export const b = (row: Row) => row.get(2);"]);
	expect(sites()).toEqual([
		"src/a.ts:2:36 export const a = (row: Row) => row.get(1);",
		"src/b.ts:2:36 export const b = (row: Row) => row.get(2);",
	]);
	write("src/a.ts", ['import { Row } from "./row.ts";', "", "export const a = (row: Row) => row.get(1) + row.get(3);"]);
	write("src/c.ts", ['import { Row } from "./row.ts";', "export const c = (row: Row) => row.get(4);"]);
	unlinkSync(join(fresh, "src/b.ts"));
	expect(sites()).toEqual([
		"src/a.ts:3:36 export const a = (row: Row) => row.get(1) + row.get(3);",
		"src/a.ts:3:49 export const a = (row: Row) => row.get(1) + row.get(3);",
		"src/c.ts:2:36 export const c = (row: Row) => row.get(4);",
	]);
	write("src/c.ts", ["export const c = 4;"]);
	expect(sites()).toEqual([
		"src/a.ts:3:36 export const a = (row: Row) => row.get(1) + row.get(3);",
		"src/a.ts:3:49 export const a = (row: Row) => row.get(1) + row.get(3);",
	]);
});

test("colour dims each line and keeps its own reference bright", () => {
	const text = "\treturn row.get(1) + row.get(2);";
	const node = (col: number) => ({
		handle: `src/a.ts#reference:4:${col}`,
		name: "Row.get",
		file: "src/a.ts",
		line: 4,
		col,
		endCol: col + 3,
		text,
		ranges: null,
	});
	const result: GraphResult = {
		type: "references",
		shown: 2,
		nodes: [node(13), node(26)],
		edges: [],
		sections: { symbol: "Row.get" },
	};
	const [bold, dim, reset] = ["\u001b[1m", "\u001b[2m", "\u001b[0m"];
	expect(renderText(result, { color: true }).split("\n")).toEqual([
		"references to Row.get: 2 in 1 file",
		"",
		`${bold}src/a.ts${reset}`,
		`  ${dim}4:13${reset}  ${dim}return row.${reset}${bold}get${reset}${dim}(1) + row.get(2);${reset}`,
		`  ${dim}4:26${reset}  ${dim}return row.get(1) + row.${reset}${bold}get${reset}${dim}(2);${reset}`,
	]);
	expect(renderText(result, { color: false }).split("\n").slice(2)).toEqual([
		"src/a.ts",
		"  4:13  return row.get(1) + row.get(2);",
		"  4:26  return row.get(1) + row.get(2);",
	]);
});

test("a single symbol, qualified by its file, works in details and trace", () => {
	const output = run(
		"--json",
		JSON.stringify([
			{ type: "details", symbol: "src/row.ts#Row.get" },
			{ type: "trace", symbol: "src/row.ts#Row.get", direction: "reverse" },
			{ type: "references", symbol: "src/row.ts#Row.get" },
		]),
	);
	expect(output.code).toBe(0);
	const [details, trace, references] = JSON.parse(output.out) as Array<{
		type: string;
		nodes: Array<{ handle: string; exported?: true; line?: number; endLine?: number }>;
	}>;
	expect(details.type).toBe("details");
	expect(details.nodes.map(({ handle }) => handle)).toContain("src/row.ts#Row.get:method");
	expect(trace.type).toBe("trace");
	expect(references.nodes.find(({ line }) => line === 6)?.endLine).toBe(8);
	const missing = run(JSON.stringify({ type: "details", symbol: "src/use.ts#Row.get" }));
	expect(missing.code).toBe(1);
	expect(missing.err).toContain("src/use.ts#Row.get not found");
});

test("a name qualified by a barrel that re-exports it resolves to its declaration", () => {
	const output = run(
		"--json",
		JSON.stringify([
			{ type: "details", symbol: "src/barrel.ts#ExportedRow" },
			{ type: "references", symbol: "src/barrel.ts#ExportedRow.get" },
		]),
	);
	expect(output.code).toBe(0);
	const [details, references] = JSON.parse(output.out) as Array<{
		nodes: Array<{ handle: string; line?: number }>;
		sections: { declaration?: string };
	}>;
	expect(details.nodes.map(({ handle }) => handle)).toContain("src/row.ts#Row:class");
	expect(references.nodes.some(({ handle }) => handle.startsWith("src/use.ts#reference:"))).toBe(true);
	// `export * as Rows` makes Rows a namespace: its members resolve, and it alone says what it is.
	const namespaced = run("--json", JSON.stringify({ type: "details", symbol: "src/rows.ts#Rows.Row" }));
	expect(namespaced.code).toBe(0);
	expect(
		(JSON.parse(namespaced.out) as Array<{ nodes: Array<{ handle: string }> }>)[0].nodes.map(({ handle }) => handle),
	).toContain("src/row.ts#Row:class");
	const namespace = run(JSON.stringify({ type: "details", symbol: "src/rows.ts#Rows" }));
	expect(namespace.code).toBe(1);
	expect(namespace.err).toContain("src/rows.ts#Rows is a namespace, the exports of src/row.ts");
	// Importing a name isn't exporting it, so a file that only imports Row still doesn't have it.
	const imported = run(JSON.stringify({ type: "details", symbol: "src/use.ts#Row" }));
	expect(imported.code).toBe(1);
	expect(imported.err).toContain("src/use.ts#Row not found");
});

test("each reference names the declaration it sits in and the call it makes", () => {
	const [result] = JSON.parse(run("--json", JSON.stringify({ type: "references", symbol: "Row.get" })).out) as Array<{
		nodes: Array<{
			line: number;
			col: number;
			in?: { handle: string; name: string; kind: string; start: number; end: number; exported?: true };
			call?: {
				line: number;
				col: number;
				endLine: number;
				endCol: number;
				arguments: Array<{ line: number; col: number; endLine: number; endCol: number }>;
			};
		}>;
		sections: { declaration: { file: string; line: number; text: string } };
	}>;
	expect(result.sections.declaration).toEqual({ file: "src/row.ts", line: 3, text: "get(i: number) { return i; }" });
	const at = (line: number, col: number) => result.nodes.find((node) => node.line === line && node.col === col)!;
	expect(at(4, 38).in).toEqual({
		handle: "src/use.ts#twice:function",
		name: "twice",
		kind: "function",
		start: 4,
		end: 4,
		exported: true,
	});
	expect(at(4, 38).call).toEqual({
		line: 4,
		col: 34,
		endLine: 4,
		endCol: 44,
		arguments: [{ line: 4, col: 42, endLine: 4, endCol: 43 }],
	});
	expect(at(6, 4).call).toEqual({
		line: 5,
		col: 38,
		endLine: 8,
		endCol: 4,
		arguments: [{ line: 7, col: 5, endLine: 7, endCol: 6 }],
	});
});

const wide = join(repository, "wide");
const wideFiles: Record<string, string> = {
	"tsconfig.json": '{"compilerOptions":{"strict":true,"module":"nodenext"}}\n',
	"src/target.ts": "export function target() { return 1; }\n",
	"src/hub.ts": `${Array.from({ length: 40 }, (_, index) => `import { direct${index} } from "./direct${index}.ts";`).join("\n")}\nexport function hub() { return ${Array.from({ length: 40 }, (_, index) => `direct${index}()`).join(" + ")}; }\n`,
	"src/special.ts":
		'import { direct0 } from "./direct0.ts";\nimport { direct1 } from "./direct1.ts";\nexport function createRouterInner() { function step() { direct0(); } return step; }\nexport class Base { run() { direct1(); } }\nexport class Child extends Base { override run() { return super.run(); } }\n',
};
for (let index = 0; index < 40; index++) {
	wideFiles[`src/direct${index}.ts`] =
		`import { target } from "./target.ts";\nexport function direct${index}() { ${index === 0 ? 'const label = "💡"; ' : ""}return target(); }\n`;
	wideFiles[`src/outer${index}.ts`] =
		`import { direct${index} } from "./direct${index}.ts";\n${index % 2 ? "" : "export "}function outer${index}() { return direct${index}(); }\nexport const use${index} = outer${index};\n`;
}
for (const [name, contents] of Object.entries(wideFiles)) {
	mkdirSync(dirname(join(wide, name)), { recursive: true });
	writeFileSync(join(wide, name), contents);
}

test("a reverse trace past 32 symbols follows every caller from its hub, in one graph request", () => {
	const output = runIn(
		wide,
		"--json",
		JSON.stringify({ type: "trace", from: "target", direction: "reverse", maxDepth: 3 }),
	);
	expect(output.code).toBe(0);
	const [result] = JSON.parse(output.out) as Array<{
		shown: number;
		raise?: string;
		note?: string;
		nodes: Array<{ name: string; handle: string; exported?: true }>;
		edges: Array<{ from: string; to: string; kind: string; at?: { file: string; line: number; col?: number } }>;
	}>;
	const names = new Set(result.nodes.map(({ name }) => name));
	expect(result.raise).toBeUndefined();
	expect(result.note).toBeUndefined();
	expect(result.shown).toBeGreaterThanOrEqual(83);
	for (let index = 0; index < 40; index++)
		for (const name of [`direct${index}`, `outer${index}`]) expect(names.has(name)).toBe(true);
	expect(names.has("hub")).toBe(true);
	expect(result.nodes.map(({ handle }) => handle)).toContain("src/special.ts#createRouterInner.step:function");
	expect(result.nodes.map(({ handle }) => handle)).toContain("src/special.ts#Child.run:method");
	expect(result.edges).toContainEqual(
		expect.objectContaining({
			from: "src/special.ts#Child.run:method",
			to: "src/special.ts#Base.run:method",
			kind: "overrides",
		}),
	);
	expect(result.edges.find(({ from }) => from === "src/direct0.ts#direct0:function")?.at?.col).toBe(
		'export function direct0() { const label = "💡"; return target(); }'.indexOf("target()") + 1,
	);
	expect(result.nodes.find(({ name }) => name === "outer1")?.exported).toBeUndefined();
	expect(result.nodes.find(({ name }) => name === "outer0")?.exported).toBe(true);
	const text = runIn(wide, JSON.stringify({ type: "trace", from: "target", direction: "reverse", maxDepth: 3 })).out;
	expect(text).toStartWith(
		`trace reverse from target: ${result.shown} shown in 82 files; 40 at depth 1, 44 at depth 2, 41 at depth 3\n`,
	);
	expect(text).toContain(
		"  5-5  Child.run               method             calls Base.run :5; overrides Base.run :5\n",
	);
	expect(text).not.toContain("note:");
});

test("a reverse trace from a hub shows its direct users unless asked to go deeper", () => {
	const [result] = JSON.parse(
		runIn(wide, "--json", JSON.stringify({ type: "trace", from: "target", direction: "reverse" })).out,
	) as Array<{ nodes: Array<{ name: string }>; note?: string }>;
	const names = new Set(result.nodes.map(({ name }) => name));
	for (let index = 0; index < 40; index++) {
		expect(names.has(`direct${index}`)).toBe(true);
		expect(names.has(`outer${index}`)).toBe(false);
	}
	expect(result.note).toBe(
		"only direct users are shown, since there are more than 32; pass maxDepth to follow their users too",
	);
});

test("a reverse trace from a class keeps every use of it, typed ones included", () => {
	const fixture = createFixtureProject({
		"src/Widget.ts": "export class Widget {}\n",
		"src/uses.ts": [
			'import { Widget } from "./Widget.ts";',
			...Array.from({ length: 40 }, (_, index) => `export function create${index}() { return new Widget(); }`),
			...Array.from({ length: 40 }, (_, index) => `export function typed${index}(value: Widget) { return value; }`),
		].join("\n"),
	});
	const trace = (from: string) =>
		JSON.parse(runIn(fixture.root, "--json", JSON.stringify({ type: "trace", from, direction: "reverse" })).out)[0] as {
			shown: number;
			nodes: Array<{ name: string }>;
			edges: Array<{ kind: string }>;
		};
	try {
		// The graph's own trace follows type references, so the class's typed uses are callers too.
		const widget = trace("src/Widget.ts#Widget:class");
		expect(widget.shown).toBe(80);
		expect(widget.nodes.map(({ name }) => name)).toEqual(expect.arrayContaining(["create0", "typed0"]));
		expect(widget.edges.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["instantiates", "type_ref"]));
	} finally {
		runIn(fixture.root, "stop");
		fixture.cleanup();
	}
});

test("a nested project keeps repository handles through the complete graph walk", () => {
	const repo = mkdtempSync(join(realpathSync("/tmp"), "sr-nested-"));
	const client = join(repo, "client");
	const nestedFiles: Record<string, string> = {
		"tsconfig.json": "{}\n",
		"src/target.ts": "export function target() {}\n",
		"src/callers.ts": [
			'import { target } from "./target.ts";',
			...Array.from({ length: 40 }, (_, index) => `export function direct${index}() { target(); }`),
			"export function outer() { direct0(); }",
		].join("\n"),
	};
	for (const [name, contents] of Object.entries(nestedFiles)) {
		mkdirSync(dirname(join(client, name)), { recursive: true });
		writeFileSync(join(client, name), contents);
	}
	Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
	try {
		const output = runIn(
			client,
			"--json",
			JSON.stringify({ type: "trace", from: "target", direction: "reverse", maxDepth: 2 }),
		);
		expect(output.code).toBe(0);
		const [result] = JSON.parse(output.out) as Array<{ nodes: Array<{ handle: string }> }>;
		expect(result.nodes.map(({ handle }) => handle)).toContain("client/src/callers.ts#outer:function");
	} finally {
		runIn(client, "stop");
		rmSync(repo, { recursive: true, force: true });
	}
});

const wideTrace = (maxNodes: number) =>
	(
		JSON.parse(
			runIn(wide, "--json", JSON.stringify({ type: "trace", from: "hub", direction: "forward", maxNodes })).out,
		) as Array<{ nodes: unknown[]; raise?: string; note?: string }>
	)[0]!;

test("a forward trace past 32 symbols gets as many as it asks for, and is told to raise maxNodes for more", () => {
	// hub, its 40 direct callees and the target they call.
	const all = wideTrace(100);
	expect(all.nodes.length).toBe(42);
	expect(all.raise).toBeUndefined();
	expect(all.note).toBeUndefined();
	const some = wideTrace(35);
	expect(some.nodes.length).toBe(36);
	expect(some.raise).toBe("trace.maxNodes");
});

test("reference containers use the graph's class and interface member handles", () => {
	const [references] = JSON.parse(
		run("--json", JSON.stringify({ type: "references", symbol: "src/containers.ts#target:function" })).out,
	) as Array<{ nodes: Array<{ line: number; in?: { handle: string } }> }>;
	for (const [line, name] of [
		[4, "Holder.field"],
		[8, "Face.prop"],
		[9, "Face.method"],
	] as const) {
		const [lookup] = JSON.parse(
			run("--json", JSON.stringify({ type: "lookup", query: name, limit: 20 })).out,
		) as Array<{
			nodes: Array<{ handle: string; name: string }>;
		}>;
		const handle = lookup.nodes.find((node) => node.name === name)?.handle;
		expect(handle).toBeDefined();
		expect(references.nodes.find((node) => node.line === line)?.in?.handle).toBe(handle);
	}
});

test("anonymous default declarations are containers with graph handles", () => {
	const [functionReferences] = JSON.parse(
		run("--json", JSON.stringify({ type: "references", symbol: "src/containers.ts#target:function" })).out,
	) as Array<{ nodes: Array<{ file: string; in?: { handle: string } }> }>;
	const [classReferences] = JSON.parse(
		run("--json", JSON.stringify({ type: "references", symbol: "src/containers.ts#Base:class" })).out,
	) as Array<{ nodes: Array<{ file: string; in?: { handle: string } }> }>;
	for (const [file, kind] of [
		["src/default-function.ts", "function"],
		["src/default-class.ts", "class"],
	] as const) {
		const [lookup] = JSON.parse(
			run("--json", JSON.stringify({ type: "lookup", query: "default", limit: 20 })).out,
		) as Array<{
			nodes: Array<{ handle: string }>;
		}>;
		const handle = `${file}#default:${kind}`;
		expect(lookup.nodes.map((node) => node.handle)).toContain(handle);
		const references = kind === "class" ? classReferences : functionReferences;
		expect(references.nodes.find((node) => node.file === file && node.in)?.in?.handle).toBe(handle);
	}
});

test("namespace function containers use the graph's qualified handle", () => {
	const [lookup] = JSON.parse(run("--json", JSON.stringify({ type: "lookup", query: "N.inner" })).out) as Array<{
		nodes: Array<{ handle: string; name: string }>;
	}>;
	const handle = lookup.nodes.find((node) => node.name === "N.inner")?.handle;
	expect(handle).toBe("src/containers.ts#N.inner:function");
	const [references] = JSON.parse(
		run("--json", JSON.stringify({ type: "references", symbol: "src/containers.ts#target:function" })).out,
	) as Array<{ nodes: Array<{ line: number; in?: { handle: string } }> }>;
	expect(references.nodes.find((node) => node.line === 11)?.in?.handle).toBe(handle);
});

test("includeDeclaration includes every overload of the same symbol", () => {
	const [result] = JSON.parse(
		run(
			"--json",
			JSON.stringify({ type: "references", symbol: "src/overloads.ts#overloaded:function", includeDeclaration: true }),
		).out,
	) as Array<{ nodes: Array<{ file: string; line: number }> }>;
	expect(result.nodes.filter((node) => node.file === "src/overloads.ts").map((node) => node.line)).toEqual([1, 2, 3]);
	const [merged] = JSON.parse(
		run(
			"--json",
			JSON.stringify({ type: "references", symbol: "src/overloads.ts#Merged:interface", includeDeclaration: true }),
		).out,
	) as Array<{ nodes: Array<{ file: string; line: number }> }>;
	expect(merged.nodes.filter((node) => node.file === "src/overloads.ts").map((node) => node.line)).toEqual([4, 5]);
});

test("a completed trace from a hub stops at its direct users unless maxDepth says how deep", () => {
	const fixture = createFixtureProject({
		"src/target.ts": "export function target() {}\n",
		"src/callers.ts": [
			'import { target } from "./target.ts";',
			...Array.from({ length: 40 }, (_, index) => `export function direct${index}() { target(); }`),
			"export function second() { direct0(); }",
			"export function third() { second(); }",
			"export function fourth() { third(); }",
		].join("\n"),
	});
	const names = (request: Record<string, unknown>) =>
		(
			JSON.parse(
				runIn(
					fixture.root,
					"--json",
					JSON.stringify({ type: "trace", from: "target", direction: "reverse", ...request }),
				).out,
			)[0] as { nodes: Array<{ name: string }> }
		).nodes.map(({ name }) => name);
	try {
		const standard = names({});
		expect(standard).toContain("direct0");
		expect(standard).not.toContain("second");
		const three = names({ maxDepth: 3 });
		expect(three).toEqual(expect.arrayContaining(["direct0", "second", "third"]));
		expect(three).not.toContain("fourth");
		expect(names({ maxDepth: 4 })).toContain("fourth");
	} finally {
		runIn(fixture.root, "stop");
		fixture.cleanup();
	}
});

test("references follow an edit to a file the project only imports", () => {
	// The config's roots are src/; lib/ is in the program only because src/ imports it.
	const project = join(repository, "imports-lib");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "lib"), { recursive: true });
	writeFileSync(
		join(project, "tsconfig.json"),
		'{"compilerOptions":{"strict":true,"module":"nodenext"},"include":["src"]}\n',
	);
	writeFileSync(
		join(project, "src/app.ts"),
		'import { shared } from "../lib/shared.js";\nexport const app = () => shared();\n',
	);
	const library = (body: string) =>
		writeFileSync(
			join(project, "lib/shared.ts"),
			`export function shared() { return 1; }\nexport function caller() { return ${body}; }\n`,
		);
	library("shared()");
	const lines = () =>
		(
			JSON.parse(
				runIn(project, "--json", JSON.stringify({ type: "references", symbol: "lib/shared.ts#shared:function" })).out,
			) as Array<{
				nodes: Array<{ file: string; line: number }>;
			}>
		)[0]!.nodes.map(({ file, line }) => `${file}:${line}`);
	try {
		expect(lines()).toContain("lib/shared.ts:2");
		library("0");
		expect(lines()).not.toContain("lib/shared.ts:2");
		// Gone and back again, it's seen once more.
		unlinkSync(join(project, "lib/shared.ts"));
		expect(
			runIn(project, JSON.stringify({ type: "references", symbol: "lib/shared.ts#shared:function" })).code,
		).not.toBe(0);
		library("shared()");
		expect(lines()).toContain("lib/shared.ts:2");
	} finally {
		runIn(project, "stop");
	}
});

test("the reference index starts again when its process exits between queries", async () => {
	const project = join(repository, "restart-index");
	mkdirSync(project, { recursive: true });
	writeFileSync(
		join(project, "tsconfig.json"),
		'{"compilerOptions":{"strict":true,"module":"nodenext"},"include":["*.ts"]}\n',
	);
	writeFileSync(join(project, "a.ts"), "export function target() { return 1; }\nexport const use = () => target();\n");
	const index = createReferenceIndex({ root: project, tsconfig: join(project, "tsconfig.json") });
	const paths = createPaths(project);
	const lines = async () =>
		(await index.query({ type: "references", symbol: "a.ts#target:function" }, paths)).nodes.map(({ line }) => line);
	try {
		expect(await lines()).toEqual([2]);
		const pid = Number(
			Bun.spawnSync(["pgrep", "-n", "-P", String(process.pid), "-f", "tsc --api --async --cwd"])
				.stdout.toString()
				.trim(),
		);
		// A failed lookup would be 0, which signals the whole process group.
		expect(Number.isInteger(pid) && pid > 0).toBe(true);
		process.kill(pid, "SIGKILL");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await lines()).toEqual([2]);
	} finally {
		await index.close();
	}
}, 30_000);

test("a batch of references checks the project's files once, and the next one sees an edit", async () => {
	const project = join(repository, "batch");
	mkdirSync(join(project, "src"), { recursive: true });
	const config = join(project, "tsconfig.json");
	const file = join(project, "src/a.ts");
	writeFileSync(config, '{"include":["src"]}\n');
	writeFileSync(file, "export function a() {}\nexport function b() { a(); }\n");
	const index = createReferenceIndex({ root: project, tsconfig: config });
	const paths = createPaths(project, repository);
	const uses = () => index.uses("src/a.ts#a:function", paths).then((nodes) => nodes.map(({ line }) => line));
	try {
		expect(await Promise.all([uses(), uses(), uses()])).toEqual([[2], [2], [2]]);
		writeFileSync(file, "export function a() {}\nexport function b() { a(); }\nexport function c() { a(); }\n");
		expect(await Promise.all([uses(), uses()])).toEqual([
			[2, 3],
			[2, 3],
		]);
		// One asked while an earlier batch is still being answered sees an edit made in between.
		const before = uses();
		const after = before.then(() => {
			writeFileSync(file, "export function a() {}\n");
			return uses();
		});
		expect([await before, await after]).toEqual([[2, 3], []]);
	} finally {
		await index.close();
	}
}, 30_000);

test("details lists everything a symbol calls and whatever implements it, and says when a limit cut it", () => {
	const project = join(repository, "wide-details");
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(join(project, "tsconfig.json"), '{"include":["src"]}\n');
	const names = ["one", "two", "three", "four", "five", "six"];
	writeFileSync(
		join(project, "src/a.ts"),
		[
			...names.map((name) => `export function ${name}() {}`),
			`export function all() { ${names.map((name) => `${name}();`).join(" ")} }`,
			"export interface Shape { area: number }",
			...names.map((name) => `export class C${name} implements Shape { area = 1; }`),
		].join("\n"),
	);
	const ask = (request: Record<string, unknown>) =>
		(JSON.parse(runIn(project, "--json", JSON.stringify({ type: "details", ...request })).out) as GraphResult[])[0]!;
	try {
		// The graph answers for the `one` it has in another file, which another handle asked about is in.
		const mixed = ask({ handles: ["src/old.ts#one:function", "src/a.ts#two:function"] });
		expect(mixed.sections.unknown).toEqual(["src/old.ts#one:function"]);
		expect(mixed.nodes.map(({ name }) => name)).toEqual(["two"]);
		const all = ask({ handles: ["all"] });
		expect([(all.sections.calls as unknown[]).length, all.raise]).toEqual([6, undefined]);
		const some = ask({ handles: ["all"], dependencyLimit: 5 });
		expect([(some.sections.calls as unknown[]).length, some.raise]).toEqual([5, "details.dependencyLimit"]);
		expect((ask({ handles: ["Shape"] }).sections.implementedBy as unknown[]).length).toBe(6);
	} finally {
		runIn(project, "stop");
	}
}, 30_000);

test("a trace says when its symbol isn't there, or is only used outside any declaration", () => {
	const project = join(repository, "nothing-shown");
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(join(project, "tsconfig.json"), '{"include":["src"]}\n');
	writeFileSync(join(project, "src/a.ts"), "export function a() {}\nexport function quiet() {}\na();\n");
	const trace = (from: string) => runIn(project, JSON.stringify({ type: "trace", from, direction: "reverse" }));
	try {
		expect(trace("a").out).toContain("note: used 1 time in 1 file outside any declaration");
		expect(runIn(project, '{"type":"trace","from":"a","direction":"reverse","complete":true}').out).toContain(
			"note: used 1 time",
		);
		expect(trace("quiet").out).not.toContain("note:");
		expect(trace("src/a.ts#gone:function").err).toContain("src/a.ts#gone:function not found");
		// The graph would answer for the `a` it has elsewhere.
		expect(trace("src/old.ts#a:function").err).toContain("not found; nearest: src/a.ts#a:function");
	} finally {
		runIn(project, "stop");
	}
}, 30_000);
