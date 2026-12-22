// Parse syntax ranges for graph symbols without loading the target project.
import { realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { API } from "typescript/async";
import type { Node, SourceFile } from "typescript/ast";
import { APIExitError, closeAPI, processOf, untilExit } from "./api.ts";
import { toHandle } from "./model.ts";
import { graphKind, indexDeclarations, type DeclarationKind, type Unindexed } from "./naming.ts";

export interface Declaration {
	/** Qualified by everything it's declared in, as `NS.helper`. */
	name: string;
	kind: DeclarationKind;
	start: number;
	end: number;
	codeStart: number;
	/** A top-level declaration the module exports, by an `export` modifier or its own export list. */
	exported?: true;
	/** Declared inside a function. */
	local?: true;
	/** The graph's name for it where that differs: `default` for a default-exported function or class. */
	graphName?: string;
	/** Why the graph has no node of its own for it, when it has none. */
	unindexed?: Unindexed;
}

/** The graph's name for a declaration's node, if it has one. */
export function graphNameOf(declaration: Declaration): string | undefined {
	return declaration.unindexed ? undefined : (declaration.graphName ?? declaration.name);
}

/** The graph's handle for a declaration, or for one it has no node for, the same form with its full name. */
export function handleFor(file: string, declaration: Declaration): string {
	return toHandle(file, graphNameOf(declaration) ?? declaration.name, graphKind(declaration.kind));
}

/** The declarations a diff reports on its own: graph nodes, other than locals, which belong to their function. */
export function indexedDeclarations(items: Declaration[]): Declaration[] {
	return items.filter((item) => !item.local && !item.unindexed);
}

export interface SymbolRef {
	file: string;
	name: string;
	kind: string;
	line?: number;
}

export interface Parser {
	parse(fileName: string, text: string): Promise<Declaration[]>;
}

export interface RangeIndex extends Parser {
	declarations(file: string): Promise<Declaration[] | undefined>;
	rangesFor(ref: SymbolRef): Promise<Array<{ start: number; end: number }> | undefined>;
	exportedFor(ref: SymbolRef): Promise<boolean>;
	close(): Promise<void>;
}

export interface DeclarationParser extends Parser {
	close(): Promise<void>;
}

/** One TypeScript API process reused across parses. Close it when done. */
export function createDeclarationParser(): DeclarationParser {
	let api = new API({ cwd: "/" });
	let exited = false;
	let watched: ChildProcess | undefined;
	let sequence: Promise<unknown> = Promise.resolve();
	let closed = false;

	const parse = (fileName: string, text: string): Promise<Declaration[]> => {
		const task = sequence.then(async () => {
			if (closed) throw new Error("Range index is closed");
			if (exited) {
				await closeAPI(api);
				api = new API({ cwd: "/" });
				watched = undefined;
				exited = false;
				throw new Error("TypeScript parser process exited");
			}
			// The process can exit under a parse in flight too, which the API would leave waiting forever.
			return untilExit(api, parseWith(api, fileName, text)).catch((error: unknown) => {
				// A parse that closing cut off.
				if (closed) throw new Error("Range index is closed");
				if (!(error instanceof APIExitError)) throw error;
				exited = true;
				throw new Error("TypeScript parser process exited");
			});
		});
		sequence = task.catch(() => undefined);
		return task;
	};

	const parseWith = async (current: API, fileName: string, text: string): Promise<Declaration[]> => {
		const parsed = await current.createSourceFile(`source${extname(fileName) || ".ts"}`, text);
		const child = processOf(current);
		if (child && child !== watched) {
			watched = child;
			child.once("exit", () => {
				exited = true;
			});
		}
		try {
			return collectDeclarations(parsed.sourceFile);
		} finally {
			await parsed.dispose();
		}
	};

	return {
		parse,
		async close() {
			closed = true;
			// Closed first, so a parse waiting on a process that has stopped answering is released.
			await closeAPI(api);
			await sequence;
		},
	};
}

// A declaration's own doc comments belong to it; a file's leading `@module` comment does not.
const fileDoc = /@(?:module|packageDocumentation|file|fileoverview)\b/;
function documentedStart(sourceFile: SourceFile, node: Node): number {
	const code = node.getStart(sourceFile);
	const documented = node.getStart(sourceFile, true);
	let start = documented;
	for (const block of sourceFile.text.slice(documented, code).matchAll(/\/\*\*[\s\S]*?\*\//g)) {
		if (!fileDoc.test(block[0])) break;
		const after = documented + block.index + block[0].length;
		const next = sourceFile.text.slice(after, code).search(/\S/);
		start = next === -1 ? code : after + next;
	}
	return start;
}

function collectDeclarations(sourceFile: SourceFile): Declaration[] {
	const line = (position: number) => sourceFile.getLineAndCharacterOfPosition(position).line + 1;
	return indexDeclarations(sourceFile).declarations.map(
		({ name, kind, graphName, unindexed, local, exported, extent }) => ({
			name,
			kind,
			start: line(documentedStart(sourceFile, extent)),
			end: line(Math.max(extent.getStart(sourceFile), extent.end - 1)),
			codeStart: line(extent.getStart(sourceFile)),
			...(exported ? { exported: true as const } : {}),
			...(local ? { local: true as const } : {}),
			...(graphName === undefined || graphName === name ? {} : { graphName }),
			...(unindexed ? { unindexed } : {}),
		}),
	);
}

/** Parse source held in memory, using its extension to select TypeScript's script kind. */
export async function parseDeclarations(fileName: string, text: string): Promise<Declaration[]> {
	const parser = createDeclarationParser();
	try {
		return await parser.parse(fileName, text);
	} finally {
		await parser.close();
	}
}

/** Cache project files by disk metadata and reuse one TypeScript API process. */
/** Paths resolve from `root`; files must lie within `within` (default `root`), such as the repository. */
export function createRangeIndex(root: string, options: { maxFiles?: number; within?: string } = {}): RangeIndex {
	const absoluteRoot = resolve(root);
	// Express `within` in the same spelling as `root`, which may run through a symlink (`/var` on macOS).
	const absoluteWithin = options.within
		? resolve(absoluteRoot, relative(realpathSync(absoluteRoot), realpathSync(options.within)))
		: absoluteRoot;
	const cache = new Map<string, { mtimeMs: number; size: number; declarations: Declaration[] }>();
	// By their text: a diff parses the same base versions, and mostly the same files, as the one before it.
	const parsedTexts = new Map<string, Declaration[]>();
	const inFlight = new Map<string, Promise<Declaration[] | undefined>>();
	const maxFiles = Math.max(0, options.maxFiles ?? 2048);
	let parser: DeclarationParser | undefined;
	let closed = false;
	const insideRoot = (file: string) => {
		const path = relative(absoluteWithin, file);
		return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
	};
	const readDeclarations = async (absolute: string, file: string): Promise<Declaration[] | undefined> => {
		try {
			const actualRoot = await realpath(absoluteWithin);
			const actualFile = await realpath(absolute);
			const path = relative(actualRoot, actualFile);
			if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) return undefined;
			const metadata = await stat(absolute);
			if (!metadata.isFile()) return undefined;
			const cached = cache.get(absolute);
			if (cached?.mtimeMs === metadata.mtimeMs && cached.size === metadata.size) return cached.declarations;
			const text = await readFile(absolute, "utf8");
			// Once closing, no new parser starts.
			if (closed) return undefined;
			parser ??= createDeclarationParser();
			const parsed = await parser.parse(file, text);
			cache.delete(absolute);
			if (maxFiles > 0) {
				cache.set(absolute, { mtimeMs: metadata.mtimeMs, size: metadata.size, declarations: parsed });
				if (cache.size > maxFiles) cache.delete(cache.keys().next().value!);
			}
			return parsed;
		} catch (error) {
			if (["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
				return undefined;
			console.error(`sightread parser: ${error instanceof Error ? error.message : String(error)}`);
			const failed = parser;
			parser = undefined;
			await failed?.close().catch(() => undefined);
			return undefined;
		}
	};
	const declarations = async (file: string): Promise<Declaration[] | undefined> => {
		// `..` is allowed: a sibling package's file resolves outside the project, and is checked to be within bounds.
		if (closed || isAbsolute(file) || file.includes("\\")) return undefined;
		const absolute = resolve(absoluteRoot, file);
		if (!insideRoot(absolute)) return undefined;
		const pending = inFlight.get(absolute);
		if (pending) return pending;
		const task = readDeclarations(absolute, file);
		inFlight.set(absolute, task);
		try {
			return await task;
		} finally {
			inFlight.delete(absolute);
		}
	};
	return {
		async parse(fileName, text) {
			if (closed) throw new Error("Range index is closed");
			const key = `${extname(fileName)}\0${text}`;
			let parsed = parsedTexts.get(key);
			if (!parsed) {
				parser ??= createDeclarationParser();
				parsed = await parser.parse(fileName, text);
			}
			// Last again, so the ones used longest ago go first.
			parsedTexts.delete(key);
			parsedTexts.set(key, parsed);
			if (parsedTexts.size > 256) parsedTexts.delete(parsedTexts.keys().next().value!);
			return parsed;
		},
		declarations,
		async rangesFor(ref) {
			const matches = await matching(ref);
			if (!matches.length) return undefined;
			const mergeable = ["function", "interface", "method", "enum"].includes(ref.kind);
			const onLine = ref.line === undefined ? [] : matches.filter((declaration) => declaration.codeStart === ref.line);
			return (mergeable || !onLine.length ? matches : onLine).map(({ start, end }) => ({ start, end }));
		},
		async exportedFor(ref) {
			return (await matching(ref)).some((declaration) => declaration.exported);
		},
		async close() {
			closed = true;
			// The parser closes first, so a read waiting on a process that has stopped answering is released, not waited
			// for until its request times out.
			await parser?.close();
			await Promise.allSettled(inFlight.values());
			cache.clear();
			parsedTexts.clear();
		},
	};

	async function matching(ref: SymbolRef): Promise<Declaration[]> {
		const parsed = await declarations(ref.file);
		if (!parsed) return [];
		return parsed.filter(
			(declaration) =>
				(declaration.name === ref.name || graphNameOf(declaration) === ref.name) &&
				graphKind(declaration.kind) === graphKind(ref.kind as DeclarationKind),
		);
	}
}
