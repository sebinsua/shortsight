// Exercise complete diff output against disposable nested Git and TypeScript projects.
import { afterAll, afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readGitChanges } from "../src/diff/git.ts";
import { formatNotes } from "../src/diff/notes.ts";
import { renderDiffText } from "../src/diff/render.ts";
import type { Project } from "../src/project.ts";
import { connect, stopAllServers, stopServer } from "../src/server/client.ts";

const runDiff = async (project: Project, base: string | undefined, options: { json: boolean; color: boolean }) =>
	(await connect(project)).diff(base, options);

const originalRuntime = process.env.XDG_RUNTIME_DIR;
// A short, resolved temporary root: macOS links /tmp to /private/tmp, and socket paths have a length limit.
const temporaryRoot = realpathSync("/tmp");
const runtime = mkdtempSync(join(temporaryRoot, "sightread-diff-runtime-"));
process.env.XDG_RUNTIME_DIR = runtime;
const fixtures: Array<{ repo: string; root: string }> = [];
const tsx = readFileSync(new URL("./item-list.tsx.txt", import.meta.url), "utf8");

function git(repo: string, ...args: string[]) {
	return execFileSync("git", ["-c", "core.quotePath=false", "-c", "commit.gpgsign=false", ...args], {
		cwd: repo,
		encoding: "utf8",
	}).trim();
}

function fixture(initial: Record<string, string>) {
	const repo = mkdtempSync(join(temporaryRoot, "sightread-diff-repo-"));
	const root = join(repo, "client");
	mkdirSync(root, { recursive: true });
	const put = (name: string, contents: string) => {
		const file = join(repo, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, contents);
	};
	put("client/tsconfig.json", '{"compilerOptions":{"jsx":"preserve"},"include":["**/*"]}\n');
	put("client/.gitignore", "node_modules/\n");
	for (const [name, contents] of Object.entries(initial)) put(name, contents);
	git(repo, "init", "-q");
	git(repo, "config", "user.email", "sightread@example.test");
	git(repo, "config", "user.name", "Sightread Test");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "base");
	fixtures.push({ repo, root });
	const project = { root, tsconfig: join(root, "tsconfig.json") };
	return {
		repo,
		root,
		project,
		put,
		sha: git(repo, "rev-parse", "HEAD"),
		run: (json = false) => runDiff(project, "HEAD", { json, color: false }),
	};
}

afterEach(async () => {
	for (const { repo, root } of fixtures.splice(0)) {
		await stopServer({ root, tsconfig: join(root, "tsconfig.json") });
		rmSync(repo, { recursive: true, force: true });
	}
});

afterAll(async () => {
	await stopAllServers();
	rmSync(runtime, { recursive: true, force: true });
	if (originalRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
	else process.env.XDG_RUNTIME_DIR = originalRuntime;
});

test("HEAD fallback warns when another local branch contains committed work", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "trunk");
	git(f.repo, "checkout", "-qb", "feature");
	f.put("client/src/api.ts", "export function value() { return 2; }\n");
	git(f.repo, "add", ".");
	git(f.repo, "commit", "-qm", "feature change");
	const note =
		"no default branch found; this compares against HEAD, so committed changes aren't included. Pass a base, like diff trunk, to compare a branch.";
	expect((await readGitChanges(f.root)).baseNote).toBe(note);
	const text = await runDiff(f.project, undefined, { json: false, color: false });
	const json = JSON.parse(await runDiff(f.project, undefined, { json: true, color: false })) as { notes: string[] };
	expect(text).toContain(`notes\n  ${note}`);
	expect(json.notes).toContain(note);
}, 30_000);

test("HEAD fallback is quiet on the sole branch and on main", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "feature");
	expect((await readGitChanges(f.root)).baseNote).toBeUndefined();
	git(f.repo, "branch", "main");
	git(f.repo, "checkout", "-q", "main");
	expect((await readGitChanges(f.root)).baseNote).toBeUndefined();
});

test("a local main warns when origin's known default is trunk but its ref is unavailable", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "trunk");
	git(f.repo, "checkout", "-qb", "main");
	git(f.repo, "branch", "feature");
	git(f.repo, "branch", "-D", "trunk");
	git(f.repo, "remote", "add", "origin", f.repo);
	git(f.repo, "config", "remote.origin.fetch", "+refs/heads/missing/*:refs/remotes/origin/*");
	git(f.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
	f.put("client/src/api.ts", "export function value() { return 2; }\n");
	git(f.repo, "add", ".");
	git(f.repo, "commit", "-qm", "main change");
	const changes = await readGitChanges(f.root);
	expect(changes.baseRef).toBe("HEAD");
	expect(changes.files).toEqual([]);
	expect(changes.baseNote).toContain("committed changes aren't included");
});

test("a known remote default does not use local main as a fallback base", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "trunk");
	git(f.repo, "checkout", "-qb", "feature");
	git(f.repo, "branch", "main");
	git(f.repo, "branch", "-D", "trunk");
	git(f.repo, "remote", "add", "origin", f.repo);
	git(f.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
	f.put("client/src/api.ts", "export function value() { return 2; }\n");
	git(f.repo, "add", ".");
	git(f.repo, "commit", "-qm", "feature change");
	const changes = await readGitChanges(f.root);
	expect(changes.baseRef).toBe("HEAD");
	expect(changes.baseNote).toContain("committed changes aren't included");
});

test("HEAD fallback uses a base placeholder when several other branches exist", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "feature");
	git(f.repo, "branch", "trunk");
	git(f.repo, "branch", "release");
	expect((await readGitChanges(f.root)).baseNote).toContain("like diff <base>, to compare a branch.");
});

test("an untracked realistic TSX component retains its entire range and new-file heading", async () => {
	const f = fixture({ "client/src/stable.ts": "export const stable = 1;\n" });
	f.put("client/src/ItemList.tsx", tsx);
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 4 changed · used by 0 · tested by 0 files`,
			"",
			"client/src/ItemList.tsx  (new file)",
			"    3-3  Item  added",
			"   5-25  ItemList  added",
			"  27-27  Empty  added",
			"  29-31  after  added",
		].join("\n"),
	);
}, 30_000);

test("no changes prints the complete empty result", async () => {
	const f = fixture({ "client/src/View.tsx": tsx });
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: 0 changed · used by 0 · tested by 0 files\n\n(no changes)`,
	);
}, 30_000);

test("deleted function finds a live caller by name", async () => {
	const f = fixture({
		"client/src/api.ts": "export function removed() { return 1; }\n",
		"client/src/use.ts": "import { removed } from './api';\nexport function use() { return removed(); }\n",
	});
	f.put("client/src/api.ts", "\n");
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: removed deleted · used by 1 · tested by 0 files`,
			"",
			"client/src/api.ts",
			"  1-1  removed  deleted (base lines)",
			"  └─ named in client/src/use.ts:2-2  use",
		].join("\n"),
	);
}, 30_000);

test("a deleted source file keeps its declaration and live caller", async () => {
	const f = fixture({
		"client/src/api.ts": "export function removed() { return 1; }\n",
		"client/src/use.ts": "import { removed } from './api';\nexport function use() { return removed(); }\n",
	});
	rmSync(join(f.repo, "client/src/api.ts"));
	const value = JSON.parse(await f.run(true));
	expect(value.changed.map((node: { name: string; status: string }) => [node.name, node.status])).toEqual([
		["removed", "deleted"],
	]);
	expect(value.callers.map((node: { name: string }) => node.name)).toEqual(["use"]);
	expect(value.notes).not.toContain("1 changed declarations outside the graphed project (tsconfig.json)");
}, 30_000);

test("whitespace removed inside a string literal is an edit", async () => {
	const f = fixture({ "client/src/api.ts": 'export function greeting() { return "hello world"; }\n' });
	f.put("client/src/api.ts", 'export function greeting() { return "helloworld"; }\n');
	const changes = await readGitChanges(f.root, "HEAD");
	expect(changes.files.map(({ path, status }) => [path, status])).toEqual([["client/src/api.ts", "edited"]]);
	const value = JSON.parse(await f.run(true));
	expect(value.changed.map((node: { name: string; status: string }) => [node.name, node.status])).toEqual([
		["greeting", "edited"],
	]);
}, 30_000);

test("diff config that changes patch prefixes, paths or colour doesn't hide changes", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	for (const [key, value] of [
		["diff.mnemonicPrefix", "true"],
		["diff.noprefix", "true"],
		["diff.relative", "true"],
		["color.diff", "always"],
	])
		git(f.repo, "config", key, value);
	f.put("client/src/api.ts", "export function value() { return 2; }\n");
	const changes = await readGitChanges(f.root, "HEAD");
	expect(changes.files.map(({ path, hunks }) => [path, hunks.length])).toEqual([["client/src/api.ts", 1]]);
});

test("a given base that has moved on compares from the merge base", async () => {
	const f = fixture({ "client/src/api.ts": "export function value() { return 1; }\n" });
	git(f.repo, "branch", "-m", "trunk");
	git(f.repo, "checkout", "-qb", "feature");
	f.put("client/src/feature.ts", "export function feature() { return 1; }\n");
	git(f.repo, "add", ".");
	git(f.repo, "commit", "-qm", "feature");
	git(f.repo, "checkout", "-q", "trunk");
	f.put("client/src/later.ts", "export function later() { return 1; }\n");
	git(f.repo, "add", ".");
	git(f.repo, "commit", "-qm", "trunk moves on");
	git(f.repo, "checkout", "-q", "feature");
	const changes = await readGitChanges(f.root, "trunk");
	expect(changes.base).toBe(f.sha);
	expect(changes.files.map(({ path, status }) => [path, status])).toEqual([["client/src/feature.ts", "added"]]);
	expect(changes.baseNote).toBe(
		`trunk isn't an ancestor of HEAD; this compares from their merge base, ${f.sha.slice(0, 12)}.`,
	);
	expect((await readGitChanges(f.root, "HEAD~1")).baseNote).toBeUndefined();
});

test("a pure deletion inside a method selects the method", async () => {
	const f = fixture({
		"client/src/box.ts": "export class Box {\n\tvalue() {\n\t\tconst a = 1;\n\t\tconst b = 2;\n\t\treturn a;\n\t}\n}\n",
	});
	f.put("client/src/box.ts", "export class Box {\n\tvalue() {\n\t\tconst a = 1;\n\t\treturn a;\n\t}\n}\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: Box.value edited · used by 0 · tested by 0 files\n\nclient/src/box.ts\n  2-5  Box.value  edited\n  └─ no callers`,
	);
}, 30_000);

test("edited TSX parses the base with its real extension", async () => {
	const f = fixture({ "client/src/ItemList.tsx": tsx });
	f.put("client/src/ItemList.tsx", tsx.replace("No items", "Nothing here"));
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: ItemList edited · used by 0 · tested by 0 files\n\nclient/src/ItemList.tsx\n  5-25  ItemList  edited\n  └─ no callers`,
	);
}, 30_000);

test("spaces, mts, cts, and changed files outside the project have rooted paths", async () => {
	const f = fixture({ "sibling/readme.md": "before\n" });
	f.put("client/src/with space.mts", "export function spaced() { return 1; }\n");
	f.put("client/src/other.cts", "export function other() { return 2; }\n");
	f.put("sibling/readme.md", "after\n");
	f.put("client/public/regions.json", "{}\n");
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 2 changed · used by 0 · tested by 0 files`,
			"",
			"client/src/other.cts  (new file)",
			"  1-1  other  added",
			"",
			"client/src/with space.mts  (new file)",
			"  1-1  spaced  added",
			"",
			"notes",
			"  1 non-TypeScript file changed: client/public/regions.json",
			"  1 file changed outside the project: sibling/readme.md",
		].join("\n"),
	);
}, 30_000);

test("a rename labels the file and emits one note", async () => {
	const f = fixture({
		"client/src/old.ts": "export function renamed() {\n\tconst value = 1;\n\treturn value + 1;\n}\n",
	});
	git(f.repo, "mv", "client/src/old.ts", "client/src/new.ts");
	f.put("client/src/new.ts", "export function renamed() {\n\tconst value = 1;\n\treturn value + 2;\n}\n");
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: renamed moved · used by 0 · tested by 0 files`,
			"",
			"client/src/new.ts  (renamed from client/src/old.ts)",
			"  1-4  renamed  moved (from client/src/old.ts)",
			"  └─ no callers",
			"",
			"notes",
			"  client/src/old.ts → client/src/new.ts: file rename",
		].join("\n"),
	);
}, 30_000);

test("a pure rename marks its declaration moved and finds old-path importers", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() { return 1; }\n",
		"client/src/use.ts": "import { target } from './api';\nexport function use() { return target(); }\n",
		"client/src/fresh.ts": "import { target } from './new';\nexport function fresh() { return target(); }\n",
		"client/src/View.tsx": tsx,
	});
	git(f.repo, "mv", "client/src/api.ts", "client/src/new.ts");
	const value = JSON.parse(await f.run(true));
	expect(value.changed).toEqual([
		{
			handle: "client/src/new.ts#target:function",
			name: "target",
			kind: "function",
			file: "client/src/new.ts",
			ranges: [{ start: 1, end: 1 }],
			status: "moved",
			oldPath: "client/src/api.ts",
		},
	]);
	expect(value.callers.map((node: { name: string }) => node.name)).toEqual(["fresh", "use"]);
	expect(
		value.chains.some(
			(chain: { byName?: boolean; handles: string[] }) =>
				chain.byName && chain.handles[0] === "client/src/use.ts#use:function",
		),
	).toBe(true);
	expect(
		value.chains.some(
			(chain: { byName?: boolean; handles: string[] }) =>
				!chain.byName && chain.handles[0] === "client/src/fresh.ts#fresh:function",
		),
	).toBe(true);
	expect(await f.run()).toContain("moved (from client/src/api.ts)");
}, 30_000);

test("a symlinked project root maps changed paths inside the project", async () => {
	const f = fixture({ "client/src/api.ts": "export function target() { return 1; }\n", "client/src/View.tsx": tsx });
	f.put("client/src/api.ts", "export function target() { return 2; }\n");
	const link = join(f.repo, "linked-client");
	symlinkSync(f.root, link, "dir");
	const output = await runDiff({ root: link, tsconfig: join(link, "tsconfig.json") }, "HEAD", {
		json: true,
		color: false,
	});
	const value = JSON.parse(output);
	expect(value.project).toBe("client");
	expect(value.changed.map((node: { handle: string }) => node.handle)).toEqual(["client/src/api.ts#target:function"]);
}, 30_000);

test("deleted symbol finds a caller through a tsconfig path alias", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() { return 1; }\n",
		"client/src/use.ts": "import { target } from '@api';\nexport function use() { return target(); }\n",
		"client/src/View.tsx": tsx,
		"client/tsconfig.base.json": '{"compilerOptions":{"baseUrl":".","paths":{"@api":["src/api.ts"]}}}\n',
	});
	f.put(
		"client/tsconfig.json",
		'{"extends":"./tsconfig.base.json","compilerOptions":{"jsx":"preserve"},"include":["**/*"]}\n',
	);
	f.put("client/src/api.ts", "\n");
	const value = JSON.parse(await f.run(true));
	expect(value.callers.map((node: { name: string }) => node.name)).toEqual(["use"]);
	expect(value.chains[0].byName).toBe(true);
}, 30_000);

test("a dollar sign in a deleted name is searched literally", async () => {
	const f = fixture({
		"client/src/api.ts": "export function make$() { return 1; }\n",
		"client/src/use.ts": "import { make$ } from './api';\nexport function use() { return make$(); }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api.ts", "\n");
	const value = JSON.parse(await f.run(true));
	expect(value.changed[0].name).toBe("make$");
	expect(value.callers.map((node: { name: string }) => node.name)).toEqual(["use"]);
}, 30_000);

test("a tab in a tracked filename survives NUL-delimited git paths", async () => {
	const f = fixture({ "client/src/a\tb.ts": "export function target() { return 1; }\n", "client/src/View.tsx": tsx });
	f.put("client/src/a\tb.ts", "export function target() { return 2; }\n");
	const value = JSON.parse(await f.run(true));
	expect(value.changed.map((node: { file: string }) => node.file)).toEqual(["client/src/a\tb.ts"]);
}, 30_000);

test("with no other branch the default base is HEAD, and explicit HEAD works", async () => {
	const f = fixture({ "client/src/View.tsx": tsx });
	f.put("client/src/View.tsx", tsx.replace("No items", "Nothing here"));
	expect(await runDiff(f.project, undefined, { json: false, color: false })).toStartWith(
		`diff against HEAD (${f.sha.slice(0, 12)}) in client: ItemList edited`,
	);
	f.put("client/src/View.tsx", tsx);
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: 0 changed · used by 0 · tested by 0 files\n\n(no changes)`,
	);
}, 30_000);

test("one server answers before and after a source edit", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() { return 1; }\n",
		"client/src/api.test.ts": "import { target } from './api';\nexport function check() { return 1; }\n",
	});
	f.put("client/src/api.ts", "export function target() { return 2; }\n");
	const first = await f.run();
	expect(first).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: target edited · used by 0 · tested by 0 files\n\nclient/src/api.ts\n  1-1  target  edited\n  └─ no callers`,
	);
	const one = await connect(f.project);
	expect(await f.run()).toBe(first);
	expect((await connect(f.project)).pid).toBe(one.pid);
	f.put("client/src/api.test.ts", "import { target } from './api';\nexport function check() { return target(); }\n");
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 2 changed · used by 0 · tested by 1 file`,
			"",
			"client/src/api.ts",
			"  1-1  target  edited",
			"  └─ no callers",
			"",
			"client/src/api.test.ts",
			"  2-2  check  edited",
			"  └─ no callers",
			"",
			"tests",
			"client/src/api.test.ts",
			"  target on line 2",
		].join("\n"),
	);
	expect((await connect(f.project)).pid).toBe(one.pid);
}, 30_000);

test("a sibling file created after the import that names it is part of the project", async () => {
	const f = fixture({ "client/src/a.ts": "export const a = 1;\n" });
	f.put("client/src/a.ts", 'import { shared } from "../../lib/shared";\nexport const a = shared();\n');
	expect(await f.run()).not.toContain("lib/shared.ts");
	f.put("lib/shared.ts", "export function shared() { return 1; }\n");
	expect(await f.run()).toContain("lib/shared.ts  (new file)\n  1-1  shared  added");
}, 30_000);

test("a line full of escapes doesn't stall a diff", async () => {
	const escapes = `const pattern = /'${"\\\\d".repeat(40)}/; render();\n`;
	const f = fixture({
		"client/src/api.ts": "export function render() { return 1; }\n",
		"client/src/use.test.ts": `import { render } from "./api";\n${escapes}`,
	});
	f.put("client/src/api.ts", "export function render() { return 2; }\n");
	expect(await f.run()).toContain("render on line 2");
}, 30_000);

test("a name that only appears once a line's strings are removed is no test site", async () => {
	const f = fixture({
		"client/src/api.ts": "export function render() { return 1; }\nexport function getUser() { return 1; }\n",
		"client/src/api.test.ts":
			'import { render } from "./api";\nexpect(render()).toMatch(/get" "User/);\nexpect("").not.toMatch(/\\"render\\"/);\n',
	});
	f.put("client/src/api.ts", "export function render() { return 2; }\nexport function getUser() { return 2; }\n");
	const output = await f.run();
	expect(output).toContain("render on line 2");
	expect(output).not.toContain("getUser on line");
	expect(output).not.toContain("line 3");
}, 30_000);

test("edited overloads and merged interfaces each keep every range", async () => {
	const base =
		[
			"export function call(x: string): string;",
			"export function call(x: number): number;",
			"export function call(x: string | number) { return x; }",
			"export interface Item {",
			"\ta: string;",
			"}",
			"export interface Item {",
			"\tb: number;",
			"}",
		].join("\n") + "\n";
	const f = fixture({ "client/src/types.ts": base });
	f.put(
		"client/src/types.ts",
		base
			.replace("return x;", "return String(x);")
			.replace("export interface Item {\n\tb", "export interface Item { // expanded\n\tb"),
	);
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 2 changed · used by 0 · tested by 0 files`,
			"",
			"client/src/types.ts",
			"  1-1, 2-2, 3-3  call  edited",
			"  └─ no callers",
			"       4-6, 7-9  Item  edited",
			"  └─ no callers",
		].join("\n"),
	);
}, 30_000);

test("insert, method edit, import note, and removal render once and match full JSON", async () => {
	const f = fixture({
		"client/src/a.ts":
			"import { thing } from './dep';\nexport function old() { return 1; }\nexport class Row {\n\tget() { return 1; }\n}\n",
		"client/src/dep.ts": "export const thing = 1;\nexport const other = 2;\n",
	});
	f.put(
		"client/src/a.ts",
		"import { other } from './dep';\nexport class Row {\n\tget() { return 2; }\n}\nexport function added() { return 3; }\n",
	);
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 3 changed · used by 0 · tested by 0 files`,
			"",
			"client/src/a.ts",
			"  2-2  old  deleted (base lines)",
			"  └─ no callers",
			"  3-3  Row.get  edited",
			"  └─ no callers",
			"  5-5  added  added",
			"",
			"notes",
			"  client/src/a.ts: imports or top-level code changed",
		].join("\n"),
	);
	expect(JSON.parse(await f.run(true))).toEqual({
		base: f.sha,
		project: "client",
		tsconfig: "tsconfig.json",
		changed: [
			{
				handle: "client/src/a.ts#old:function",
				name: "old",
				kind: "function",
				file: "client/src/a.ts",
				ranges: [{ start: 2, end: 2 }],
				status: "deleted",
				baseRanges: [{ start: 2, end: 2 }],
			},
			{
				handle: "client/src/a.ts#Row.get:method",
				name: "Row.get",
				kind: "method",
				file: "client/src/a.ts",
				ranges: [{ start: 3, end: 3 }],
				status: "edited",
			},
			{
				handle: "client/src/a.ts#added:function",
				name: "added",
				kind: "function",
				file: "client/src/a.ts",
				ranges: [{ start: 5, end: 5 }],
				status: "added",
			},
		],
		callers: [],
		chains: [],
		tests: [],
		notes: ["client/src/a.ts: imports or top-level code changed"],
	});
}, 30_000);

test("a direct test call appears under tests", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() { return 1; }\n",
		"client/src/api.test.ts": "import { target } from './api';\nexport function testTarget() { return target(); }\n",
	});
	f.put("client/src/api.ts", "export function target() { return 2; }\n");
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: target edited · used by 0 · tested by 1 file`,
			"",
			"client/src/api.ts",
			"  1-1  target  edited",
			"  └─ no callers",
			"",
			"tests",
			"client/src/api.test.ts",
			"  target on line 2",
		].join("\n"),
	);
}, 30_000);

test("30-symbol cap orders production symbols before test-file symbols", async () => {
	const f = fixture({});
	f.put(
		"client/src/z.ts",
		Array.from({ length: 30 }, (_, index) => `export const p${String(index).padStart(2, "0")} = ${index};`).join("\n") +
			"\n",
	);
	f.put("client/src/a.test.ts", "export const testItem = 1;\n");
	const rows = Array.from(
		{ length: 30 },
		(_, index) => `  ${`${index + 1}-${index + 1}`.padStart(5)}  p${String(index).padStart(2, "0")}  added`,
	);
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 31 changed (30 analysed) · used by 0 · tested by 0 files`,
			"",
			"client/src/z.ts  (new file)",
			...rows,
			"",
			"notes",
			"  1 omitted (cap 30): 1 added",
		].join("\n"),
	);
}, 30_000);

test("deleted locals do not search unrelated files or appear as changes", async () => {
	const f = fixture({
		"client/src/api.ts": "export function removed() {\n\tconst result = 1;\n\treturn result;\n}\n",
		"client/src/other.ts": "export function unrelated() { const result = 2; return result; }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api.ts", "\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: removed deleted · used by 0 · tested by 0 files\n\nclient/src/api.ts\n  1-4  removed  deleted (base lines)\n  └─ no callers`,
	);
}, 30_000);

test("a deleted module-level function finds only an importing caller and a same-file caller", async () => {
	const f = fixture({
		"client/src/api.ts": "export function removed() { return 1; }\nexport function own() { return removed(); }\n",
		"client/src/use.ts": "import { removed } from './api.js';\nexport function use() { return removed(); }\n",
		"client/src/decoy.ts": "export function decoy() { return removed(); }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api.ts", "export function own() { return removed(); }\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: removed deleted · used by 2 · tested by 0 files\n\nclient/src/api.ts\n  1-1  removed  deleted (base lines)\n  ├─ named in client/src/api.ts:1-1  own\n  └─ named in client/src/use.ts:2-2  use`,
	);
}, 30_000);

test("an edited local marks its enclosing function", async () => {
	const f = fixture({
		"client/src/api.ts": "export function calculate() {\n\tconst result = 1;\n\treturn result;\n}\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api.ts", "export function calculate() {\n\tconst result = 2;\n\treturn result;\n}\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: calculate edited · used by 0 · tested by 0 files\n\nclient/src/api.ts\n  1-4  calculate  edited\n  └─ no callers`,
	);
}, 30_000);

test("test callback calls are found through a relative import", async () => {
	const f = fixture({
		"client/src/api/index.ts": "export function target() { return 1; }\n",
		"client/src/api.test.ts":
			"import { test } from 'bun:test';\nimport { target } from './api';\ntest('target', () => {\n\ttarget();\n});\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api/index.ts", "export function target() { return 2; }\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: target edited · used by 0 · tested by 1 file\n\nclient/src/api/index.ts\n  1-1  target  edited\n  └─ no callers\n\ntests\nclient/src/api.test.ts\n  target on line 4`,
	);
	expect(JSON.parse(await f.run(true)).tests).toEqual([
		{
			handle: "client/src/api.test.ts#target:site:4-4",
			name: "target",
			file: "client/src/api.test.ts",
			ranges: null,
			site: { start: 4, end: 4 },
		},
	]);
}, 30_000);

test("a longer caller chain removes its contiguous tail", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() { return 1; }\n",
		"client/src/middle.ts": "import { target } from './api';\nexport function middle() { return target(); }\n",
		"client/src/outer.ts": "import { middle } from './middle';\nexport function outer() { return middle(); }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/api.ts", "export function target() { return 2; }\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: target edited · used by 2 · tested by 0 files\n\nclient/src/api.ts\n  1-1  target  edited\n  └─ called by client/src/middle.ts:2-2  middle\n     └─ called by client/src/outer.ts:2-2  outer`,
	);
}, 30_000);

test("the cap selects edited production code before added symbols", async () => {
	const f = fixture({
		"client/src/z.ts": "export function edited() { return 1; }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/z.ts", "export function edited() { return 2; }\n");
	f.put(
		"client/src/a.ts",
		Array.from({ length: 30 }, (_, index) => `export const a${index} = ${index};`).join("\n") + "\n",
	);
	expect(await f.run()).toBe(
		[
			`diff against ${f.sha.slice(0, 12)} in client: 31 changed (30 analysed) · used by 0 · tested by 0 files`,
			"",
			"client/src/z.ts",
			"  1-1  edited  edited",
			"  └─ no callers",
			"",
			"client/src/a.ts  (new file)",
			...Array.from({ length: 29 }, (_, index) => `  ${`${index + 1}-${index + 1}`.padStart(5)}  a${index}  added`),
			"",
			"notes",
			"  1 omitted (cap 30): 1 added",
		].join("\n"),
	);
}, 30_000);

test("type reference hops are labelled in complete text and JSON chains", async () => {
	const f = fixture({
		"client/src/model.ts": "export interface ChangedSymbol { value: number }\n",
		"client/src/impact.ts":
			"import type { ChangedSymbol } from './model';\nexport interface Impact { changed: ChangedSymbol[] }\nexport function collectImpact(): Impact { return { changed: [] }; }\nexport function runDiff() { return collectImpact(); }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/model.ts", "export interface ChangedSymbol { value: string }\n");
	const output = await f.run();
	expect(output).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: ChangedSymbol edited · used by 4 · tested by 0 files\n\nclient/src/model.ts\n  1-1  ChangedSymbol  edited\n  ├─ used as a type by client/src/impact.ts:2-2  Impact\n  │  └─ used as a type by client/src/impact.ts:3-3  collectImpact\n  │     └─ called by client/src/impact.ts:4-4  runDiff\n  └─ used as a type by client/src/impact.ts:2-2  Impact.changed`,
	);
	expect(JSON.parse(await f.run(true)).chains).toEqual([
		{
			handles: [
				"client/src/impact.ts#runDiff:function",
				"client/src/impact.ts#collectImpact:function",
				"client/src/impact.ts#Impact:interface",
				"client/src/model.ts#ChangedSymbol:interface",
			],
			hops: [
				{
					from: "client/src/impact.ts#runDiff:function",
					to: "client/src/impact.ts#collectImpact:function",
					kind: "calls",
				},
				{
					from: "client/src/impact.ts#collectImpact:function",
					to: "client/src/impact.ts#Impact:interface",
					kind: "type_ref",
				},
				{
					from: "client/src/impact.ts#Impact:interface",
					to: "client/src/model.ts#ChangedSymbol:interface",
					kind: "type_ref",
				},
			],
		},
		{
			handles: ["client/src/impact.ts#Impact.changed:variable", "client/src/model.ts#ChangedSymbol:interface"],
			hops: [
				{
					from: "client/src/impact.ts#Impact.changed:variable",
					to: "client/src/model.ts#ChangedSymbol:interface",
					kind: "type_ref",
				},
			],
		},
	]);
}, 30_000);

test("added and deleted containers stand for their members", async () => {
	const f = fixture({
		"client/src/old.ts":
			"export class Old {\n\tmethod() { return 1; }\n}\nexport interface Gone {\n\tvalue: number;\n}\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/old.ts", "\n");
	f.put(
		"client/src/new.ts",
		"export class New {\n\tmethod() { return 1; }\n}\nexport interface Fresh {\n\tvalue: number;\n}\nexport type Shape = {\n\tside: number;\n};\nexport const tools = {\n\tmeasure() { return 1; },\n};\n",
	);
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: 6 changed · used by 0 · tested by 0 files\n\nclient/src/old.ts\n  1-3  Old  deleted (base lines)\n  └─ no callers\n  4-6  Gone  deleted (base lines)\n  └─ no callers\n\nclient/src/new.ts  (new file)\n    1-3  New  added\n    4-6  Fresh  added\n    7-9  Shape  added\n  10-12  tools  added`,
	);
}, 30_000);

const named = (kind: "other-language" | "toplevel" | "truncated" | "outside", ...names: string[]) =>
	names.map((name) => ({ kind, name }));

test("repeated notes coalesce and appear in a fixed order", () => {
	const notes = formatNotes([
		...named("other-language", "a.md", "b.md", "c.md", "d.md"),
		...named("toplevel", "z.ts", "y.ts", "x.ts", "w.ts"),
		...named("truncated", "A", "B", "C", "D", "E", "F"),
		{ kind: "omitted", text: "3 omitted (cap 30): 3 added" },
		...named("outside", "client/src/out.ts"),
	]);
	expect(
		renderDiffText(
			{ base: "123456789012", project: "client", changed: [], callers: [], chains: [], tests: [], notes },
			new Map(),
			false,
		),
	).toBe(
		"diff against 123456789012 in client: 0 changed · used by 0 · tested by 0 files\n\nnotes\n  3 omitted (cap 30): 3 added\n  impact truncated for 6 symbols (A, B, C, D, E, … (1 more)); reverse trace used\n  imports or top-level code changed in 4 files: w.ts, x.ts, y.ts, … (1 more)\n  4 non-TypeScript files changed: a.md, b.md, c.md, … (1 more)\n  1 file changed outside the project: client/src/out.ts",
	);
});

test("changed declarations outside the graphed config are coalesced", async () => {
	const f = fixture({
		"client/src/api.ts": "export function included() { return 1; }\n",
		"client/src/node/__tests__/fixtures/with space/main.ts": "export function main() { return 1; }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/tsconfig.json", '{"compilerOptions":{"jsx":"preserve"},"include":["src/api.ts","src/View.tsx"]}\n');
	git(f.repo, "add", "client/tsconfig.json");
	git(f.repo, "commit", "-qm", "restrict project");
	f.put("client/src/node/__tests__/fixtures/with space/main.ts", "export function main() { return 2; }\n");
	expect(await f.run()).toBe(
		`diff against ${git(f.repo, "rev-parse", "HEAD").slice(0, 12)} in client: 0 changed · used by 0 · tested by 0 files\n\nnotes\n  1 changed declarations outside the graphed project (tsconfig.json)`,
	);
}, 30_000);

test("a graph handle with spaces round-trips to its caller", async () => {
	const f = fixture({
		"client/src/with space/api.ts": "export function target() { return 1; }\n",
		"client/src/use.ts": "import { target } from './with space/api';\nexport function use() { return target(); }\n",
		"client/src/View.tsx": tsx,
	});
	f.put("client/src/with space/api.ts", "export function target() { return 2; }\n");
	expect(await f.run()).toBe(
		`diff against ${f.sha.slice(0, 12)} in client: target edited · used by 1 · tested by 0 files\n\nclient/src/with space/api.ts\n  1-1  target  edited\n  └─ called by client/src/use.ts:2-2  use`,
	);
}, 30_000);

const testSite = (file: string, line: number) => ({
	handle: `${file}#target:site:${line}-${line}`,
	name: "target",
	file,
	ranges: null,
	site: { start: line, end: line },
	byName: true as const,
});

test("uses of one name across a test file render as one row of line runs", () => {
	const tests = [
		...[4, 5, 6, 9, 12, 13].map((line) => testSite("client/src/api.test.ts", line)),
		testSite("client/src/other.test.ts", 7),
	];
	expect(
		renderDiffText(
			{ base: "123456789012", project: "client", changed: [], callers: [], chains: [], tests, notes: [] },
			new Map(),
			false,
		),
	).toBe(
		"diff against 123456789012 in client: 0 changed · used by 0 · tested by 2 files\n\ntests\nclient/src/api.test.ts\n  target on lines 4-6, 9, 12-13  (by name)\nclient/src/other.test.ts\n  target on line 7  (by name)",
	);
});

test("caller count includes callers omitted from capped chains", () => {
	const changed = {
		handle: "src/api.ts#target:function",
		name: "target",
		kind: "function",
		file: "src/api.ts",
		ranges: [{ start: 1, end: 1 }],
		status: "edited" as const,
	};
	const callers = Array.from({ length: 7 }, (_, index) => ({
		handle: `src/use.ts#caller${index}:function`,
		name: `caller${index}`,
		kind: "function",
		file: "src/use.ts",
		ranges: [{ start: index + 2, end: index + 2 }],
	}));
	const chains = callers.slice(0, 5).map((caller) => ({
		handles: [caller.handle, changed.handle],
		hops: [{ from: caller.handle, to: changed.handle, kind: "calls" }],
	}));
	const text = renderDiffText(
		{ base: "123456789012", project: ".", changed: [changed], callers, chains, tests: [], notes: [] },
		new Map(),
		false,
	);
	expect(text).toContain("used by 7");
	expect(text).toContain("other callers\nsrc/use.ts\n  7-7  caller5\n  8-8  caller6");
});

test("test sites with and without name matching have separate rows", () => {
	const tests = [testSite("src/api.test.ts", 4), { ...testSite("src/api.test.ts", 8), byName: undefined }];
	const text = renderDiffText(
		{ base: "123456789012", project: ".", changed: [], callers: [], chains: [], tests, notes: [] },
		new Map(),
		false,
	);
	expect(text).toContain("tests\nsrc/api.test.ts\n  target on line 4  (by name)\n  target on line 8");
});

test("declarations sharing a changed line are each attributed, since lines can't tell them apart", async () => {
	const f = fixture({
		"client/src/values.ts": "export const a = 1, b = 2;\nexport function useB() {\n\treturn b;\n}\n",
	});
	f.put("client/src/values.ts", "export const a = 1, b = 3;\nexport function useB() {\n\treturn b;\n}\n");
	const output = await f.run();
	expect(output).toStartWith(`diff against ${f.sha.slice(0, 12)} in client: 2 changed · used by 1`);
	expect(output).toContain("1-1  a  edited");
	expect(output).toContain("1-1  b  edited\n  └─ accessed by client/src/values.ts:2-4  useB");
}, 30_000);

test("a file the project's roots import is in the project", async () => {
	const f = fixture({
		"client/src/main.ts": 'import { impl } from "./impl.ts";\nexport const main = () => impl();\n',
		"client/src/impl.ts": "export function impl() {\n\treturn 1;\n}\n",
	});
	f.put(
		"client/tsconfig.json",
		'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true},"files":["src/main.ts"]}\n',
	);
	git(f.repo, "add", "client/tsconfig.json");
	git(f.repo, "commit", "-qm", "only main is a root");
	f.put("client/src/impl.ts", "export function impl() {\n\treturn 2;\n}\n");
	const output = await f.run();
	expect(output).not.toContain("outside the graphed project");
	expect(output).toContain("1-3  impl  edited\n  └─ called by client/src/main.ts:2-2  main");
}, 30_000);

test("an overload taken out edits the function it belonged to", async () => {
	const f = fixture({
		"client/src/format.ts":
			"export function a() {}\nexport function f(x: string): string;\nexport function f(x: string | number) {\n\treturn x;\n}\n",
	});
	f.put("client/src/format.ts", "export function a() {}\nexport function f(x: string | number) {\n\treturn x;\n}\n");
	const output = await f.run();
	expect(output).toStartWith(`diff against ${f.sha.slice(0, 12)} in client: f edited`);
	expect(output).not.toContain("  a  ");
}, 30_000);

test("a changed line belongs to every declaration on it, of whatever length", async () => {
	const f = fixture({
		"client/src/pair.ts": "export function a() { return 1; } export function b(x: number) {\n\treturn x;\n}\n",
	});
	f.put("client/src/pair.ts", "export function a() { return 1; } export function b(x: string) {\n\treturn x;\n}\n");
	const output = await f.run();
	expect(output).toContain("  a  edited");
	expect(output).toContain("  b  edited");
}, 30_000);

test("a sibling package's file the project imports is diffed, with callers in other packages", async () => {
	const f = fixture({
		"lib/shared.ts": "export function shared() {\n\treturn 1;\n}\n",
		"other/use.ts": 'import { shared } from "../lib/shared.ts";\nexport function viaOther() {\n\treturn shared();\n}\n',
		"client/src/app.ts": 'import { viaOther } from "../../other/use.ts";\nexport const app = () => viaOther();\n',
	});
	f.put(
		"client/tsconfig.json",
		'{"compilerOptions":{"allowImportingTsExtensions":true,"noEmit":true,"module":"nodenext"},"include":["src"]}\n',
	);
	git(f.repo, "add", "client/tsconfig.json");
	git(f.repo, "commit", "-qm", "only src is a root");
	f.put("lib/shared.ts", "export function shared() {\n\treturn 2;\n}\n");
	const output = await f.run();
	expect(output).not.toContain("outside the project");
	expect(output).toContain(
		"lib/shared.ts\n  1-3  shared  edited\n  └─ called by other/use.ts:2-4  viaOther\n     └─ called by client/src/app.ts:2-2  app",
	);
}, 30_000);

test("callers the graph leaves out through a dispatch to 12 or more implementations are noted", async () => {
	const implementations = Array.from({ length: 12 }, (_, index) => index);
	const f = fixture({
		"client/src/shape.ts": `export interface Shape {\n\tarea(): number;\n}\n${implementations
			.map((index) => `export class Shape${index} implements Shape {\n\tarea() {\n\t\treturn ${index};\n\t}\n}\n`)
			.join("")}`,
		"client/src/use.ts":
			'import type { Shape } from "./shape.ts";\nexport function total(shape: Shape) {\n\treturn shape.area();\n}\n',
	});
	const changed = (await Bun.file(join(f.root, "src/shape.ts")).text()).replace("return 3;", "return 33;");
	f.put("client/src/shape.ts", changed);
	expect(await f.run()).toContain("Shape3.area: callers through a dispatch to 12 or more implementations left out");
}, 30_000);

test("a textconv filter doesn't change the lines a diff attributes", async () => {
	const f = fixture({
		"client/src/values.ts": "export function a() {\n\treturn 1;\n}\nexport function b() {\n\treturn 2;\n}\n",
	});
	// A filter that drops every `export` line, so its hunks would put b's change on a's lines.
	f.put("client/.gitattributes", "*.ts diff=dropper\n");
	git(f.repo, "config", "diff.dropper.textconv", "grep -v export");
	git(f.repo, "add", "client/.gitattributes");
	git(f.repo, "commit", "-qm", "attributes");
	f.put("client/src/values.ts", "export function a() {\n\treturn 1;\n}\nexport function b() {\n\treturn 3;\n}\n");
	const output = await f.run();
	expect(output).toContain("4-6  b  edited");
	expect(output).not.toContain("  a  edited");
}, 30_000);

test("a Git that fails isn't read as a file the base doesn't have", async () => {
	const f = fixture({ "client/src/a.ts": "export function a() {\n\treturn 1;\n}\n" });
	f.put("client/src/a.ts", "export function a() {\n\treturn 2;\n}\n");
	// A git whose `show` writes more than diff reads, as one that fails would.
	const bin = mkdtempSync(join(temporaryRoot, "sightread-git-"));
	const real = Bun.which("git")!;
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh\nfor arg in "$@"; do [ "$arg" = show ] && exec head -c 40000000 /dev/zero; done\nexec ${real} "$@"\n`,
		{ mode: 0o755 },
	);
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		expect(
			await f.run().then(
				() => "ran",
				(error: Error) => error.message,
			),
		).not.toBe("ran");
	} finally {
		process.env.PATH = path;
		rmSync(bin, { recursive: true, force: true });
	}
}, 30_000);

test("a base that doesn't exist is named in the error", async () => {
	const f = fixture({ "client/src/a.ts": "export const a = 1;\n" });
	const failed = runDiff(f.project, "no-such-branch", { json: false, color: false });
	await expect(failed).rejects.toThrow("no-such-branch isn't a branch or commit in this repository");
});

test("a caller that changed too is shown, and its own callers under it alone", async () => {
	const f = fixture({
		"client/src/save.ts": "export function save() { return 1; }\n",
		"client/src/handler.ts": 'import { save } from "./save";\nexport function handler() {\n\treturn save() + 1;\n}\n',
		"client/src/route.ts": 'import { handler } from "./handler";\nexport function route() {\n\treturn handler();\n}\n',
	});
	f.put("client/src/save.ts", "export function save() { return 2; }\n");
	f.put(
		"client/src/handler.ts",
		'import { save } from "./save";\nexport function handler() {\n\treturn save() + 2;\n}\n',
	);
	const text = await f.run();
	expect(text).toContain("save  edited\n  └─ called by client/src/handler.ts:2-4  handler  (changed too)");
	expect(text).toContain("handler  edited\n  └─ called by client/src/route.ts:2-4  route");
	expect(text).toContain("used by 1 ");
}, 30_000);

test("a diff finds calls at a file's top level and tests that import through a barrel or another name", async () => {
	const f = fixture({
		"client/src/price.ts": "export function price() { return 1; }\n",
		"client/src/index.ts": 'export { price } from "./price";\n',
		"client/src/main.ts": 'import { price } from "./price";\nprice();\n',
		"client/src/barrel.test.ts": 'import { price } from "./index";\n[1].map(() => {\n\tprice();\n});\n',
		"client/src/renamed.test.ts": 'import { price as cost } from "./price";\ncost();\n',
	});
	f.put("client/src/price.ts", "export function price() { return 2; }\n");
	const text = await f.run();
	expect(text).toContain("used by 1 · tested by 2 files");
	expect(text).toContain("└─ called by client/src/main.ts:2-2  top level");
	expect(text).toContain("client/src/barrel.test.ts\n  price on line 3");
	expect(text).toContain("client/src/renamed.test.ts\n  price on line 2");
}, 30_000);

test("a test the project's config leaves out is still found by name", async () => {
	const f = fixture({
		"client/tsconfig.json": '{"include":["src"]}\n',
		"client/src/price.ts": "export function price() { return 1; }\n",
		"client/test/price.test.ts": 'import { price } from "../src/price";\nprice();\n',
	});
	f.put("client/src/price.ts", "export function price() { return 2; }\n");
	expect(await f.run()).toContain("client/test/price.test.ts\n  price on line 2  (by name)");
}, 30_000);

test("a moved symbol's tests are found where they still import its old path", async () => {
	const f = fixture({
		"client/src/api.ts": "export function target() {\n\treturn 1;\n}\n",
		"client/src/api.test.ts": 'import { target } from "./api";\ntarget();\n',
	});
	git(f.repo, "mv", "client/src/api.ts", "client/src/fresh.ts");
	expect(await f.run()).toContain("client/src/api.test.ts\n  target on line 2  (by name)");
}, 30_000);

const caller = (name: string, plus: number) =>
	`import { shared } from "./shared";\nexport function ${name}() {\n\treturn shared() + ${plus};\n}\n`;

test("callers that changed too don't take the place of one that didn't", async () => {
	const names = ["a", "b", "c", "d", "e", "f"];
	const f = fixture({
		"client/src/shared.ts": "export function shared() { return 1; }\n",
		"client/src/z.ts": caller("untouched", 1),
		...Object.fromEntries(names.map((name) => [`client/src/${name}.ts`, caller(name, 1)])),
	});
	f.put("client/src/shared.ts", "export function shared() { return 2; }\n");
	for (const name of names) f.put(`client/src/${name}.ts`, caller(name, 2));
	const text = await f.run();
	expect(text).toContain("called by client/src/z.ts:2-4  untouched");
	expect(text).toContain("(changed too)");
}, 30_000);
