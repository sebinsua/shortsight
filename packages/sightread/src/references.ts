// Find every compiler-resolved use of a graph symbol in the project's real files.
import { isAbsolute, relative, resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { API, type Snapshot, SymbolFlags } from "typescript/async";
import {
	getTouchingPropertyName,
	isCallExpression,
	isConstructorDeclaration,
	isExportAssignment,
	isExportDeclaration,
	isImportDeclaration,
	isNewExpression,
	isPropertyAccessExpression,
	isQualifiedName,
	isSourceFile,
	isTypeNode,
	SyntaxKind,
	type Node,
	type SourceFile,
} from "typescript/ast";
import { fromHandle, toHandle, type GraphNode, type GraphResult } from "./model.ts";
import type { PathMapper } from "./paths.ts";
import { APIExitError, closeAPI, processOf, untilExit } from "./api.ts";
import { configFiles, pickConfig, sourceFileNames, type ParsedConfig, type Project } from "./project.ts";
import {
	graphKind,
	indexDeclarations,
	inObjectLiteral,
	type DeclarationIndex,
	type DeclarationKind,
	type Declared,
} from "./naming.ts";

export interface ReferenceIndex {
	query(request: Record<string, unknown>, paths: PathMapper): Promise<GraphResult>;
	/** Every use of the symbol `handle` names, imports and re-exports of it left out. */
	uses(handle: string, paths: PathMapper): Promise<GraphNode[]>;
	/**
	 * Where what `file` exports as `name` is declared, project-relative, when it re-exports it from elsewhere; or
	 * the module `name` is, for a namespace re-export such as `export * as Accordion from "./parts"`.
	 */
	reexport(file: string, name: string): Promise<{ file: string; name: string } | { namespace: string } | undefined>;
	/**
	 * Every file the project's program loads outside node_modules, and its config's options. `candidates` are files the
	 * program may not know exist yet, such as one created after the import that names it.
	 */
	program(candidates: string[]): Promise<{ files: Set<string>; options: ParsedConfig["options"] }>;
	/** Choose between configs as {@link pickConfig} does, without loading the project. */
	choose(leaves: string[], cwd: string): Promise<string>;
	close(): Promise<void>;
}

interface Container {
	handle: string;
	name: string;
	kind: string;
	start: number;
	end: number;
	exported?: true;
}

interface Found {
	file: string;
	line: number;
	col: number;
	endCol: number;
	endLine?: number;
	text: string;
	container?: Container;
	call?: { line: number; col: number; endLine: number; endCol: number; arguments: Range[] };
	inType?: true;
	/** It's in an import or a re-export, which only names it. */
	imported?: true;
}

interface Range {
	line: number;
	col: number;
	endLine: number;
	endCol: number;
}

// The declaration whose own name `node` is, or whose `default` it is when the declaration has no name.
function declarationNamed(node: Node, index: DeclarationIndex): Declared | undefined {
	const parent = node.parent;
	if (!parent) return undefined;
	const name = (parent as { name?: Node }).name;
	return (name ? name === node : node.kind === SyntaxKind.DefaultKeyword) ? index.of(parent) : undefined;
}

// The declaration a handle names, by its full name or else the graph's, preferring one of its kind, since a type and
// a value can share a name. A name the graph gives several declarations names none of them.
function findDeclaration(index: DeclarationIndex, name: string, kind: string): Node | undefined {
	const of = (named: Declared[]) =>
		(named.find((declaration) => graphKind(declaration.kind) === graphKind(kind as DeclarationKind)) ?? named[0])?.node;
	return (
		of(index.declarations.filter((declaration) => declaration.name === name)) ??
		of(index.declarations.filter((declaration) => !declaration.unindexed && declaration.graphName === name))
	);
}

// The call or `new` a reference is the callee of, so a call split over lines can be shown whole.
function enclosingCall(reference: Node): Node | undefined {
	let callee = reference;
	if (callee.parent && isPropertyAccessExpression(callee.parent) && callee.parent.name === callee)
		callee = callee.parent;
	const call = callee.parent;
	return call && (isCallExpression(call) || isNewExpression(call)) && call.expression === callee ? call : undefined;
}

// A use in a type, as `Color.Red` in `type Only = Color.Red` or `"onChange"` in `Props["onChange"]`, which the graph
// calls a type reference. An expression a type holds, such as a computed key, is a value's use.
function inType(reference: Node): boolean {
	let node = reference;
	while (node.parent && isQualifiedName(node.parent)) node = node.parent;
	return !!node.parent && isTypeNode(node.parent);
}

// An import, `export { a }` or `export default a`, which passes a symbol on without using it.
function onlyNames(reference: Node): boolean {
	if (isExportAssignment(reference.parent!)) return true;
	for (let node: Node | undefined = reference.parent; node && !isSourceFile(node); node = node.parent)
		if (isImportDeclaration(node) || isExportDeclaration(node)) return true;
	return false;
}

// The innermost declaration the graph has a node for that a reference sits in: a member, a function or a
// variable holding one, or a top-level declaration. Imports, re-exports and module-level statements have none.
function containerOf(
	reference: Node,
	source: SourceFile,
	index: DeclarationIndex,
	file: string,
): Container | undefined {
	for (let node = reference.parent; node && !isSourceFile(node); node = node.parent) {
		const declaration = index.of(node);
		if (!declaration || declaration.unindexed) continue;
		const line = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
		const { extent } = declaration;
		const graphName = declaration.graphName!;
		const kind = graphKind(declaration.kind);
		return {
			handle: toHandle(file, graphName, kind),
			name: graphName,
			kind,
			start: line(extent.getStart(source)),
			end: line(Math.max(extent.getStart(source), extent.end - 1)),
			...(declaration.exported ? { exported: true as const } : {}),
		};
	}
	return undefined;
}

// A found reference as a node of an answer.
const nodeOf = (name: string, { container, imported: _imported, ...item }: Found): GraphNode => ({
	handle: `${item.file}#reference:${item.line}:${item.col}:${item.endCol}`,
	name,
	...item,
	...(container ? { in: container } : {}),
	ranges: null,
});
// Each file's mtime and size, which change when it does.
async function stampsOf(files: Iterable<string>): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	await Promise.all(
		[...files].map(async (file) => {
			const metadata = await stat(file).catch(() => undefined);
			if (metadata) found.set(file, `${metadata.mtimeMs}:${metadata.size}`);
		}),
	);
	return found;
}

/** Keep one TypeScript language service for a daemon's lifetime, brought up to date before each query. */
export function createReferenceIndex(project: Project): ReferenceIndex {
	let api = new API({ cwd: project.root });
	const stamps = new Map<string, string>();
	// Every file the program has loaded, so one only imported is seen when it changes, goes or comes back. A file
	// outside the config's roots that an import couldn't resolve until it was created isn't, unless `program` names it.
	const known = new Set<string>();
	let loaded = new Set<string>();
	let options: ParsedConfig["options"] = {};
	let snapshot: Snapshot | undefined;
	let sequence: Promise<unknown> = Promise.resolve();
	let closed = false;
	// Requests asked so far, and the last of them that the snapshot is recent enough for.
	let asked = 0;
	let checked = 0;

	// Compare the size and mtime of the config's roots and every file the program has loaded with the last query's,
	// and send TypeScript only what changed. One check does for every request asked before it began, as a batch's are.
	const refresh = async (request: number): Promise<Snapshot> => {
		if (closed) throw new Error("Reference index is closed");
		if (snapshot && request <= checked) return snapshot;
		const latest = asked;
		const parsed = await api.parseConfigFile(project.tsconfig);
		options = parsed.options;
		const roots = configFiles(parsed);
		const current = await stampsOf(new Set([...roots, ...known]));
		const created = [...current.keys()].filter((file) => !stamps.has(file));
		const changed = [...current.keys()].filter((file) => stamps.has(file) && stamps.get(file) !== current.get(file));
		const deleted = [...stamps.keys()].filter((file) => !current.has(file));
		const previous = snapshot;
		if (previous && !created.length && !changed.length && !deleted.length) {
			checked = latest;
			return previous;
		}
		snapshot = previous
			? await previous.update({
					// A root is opened; a file only imported, back again, is resolved through what imports it.
					openFiles: created.filter((file) => roots.has(file)),
					closeFiles: deleted,
					fileNotifications: { changed, created, deleted },
					// Without this a changed project keeps serving its old program.
					ensurePrograms: true,
				})
			: await api.createSnapshot({
					openProjects: [project.tsconfig],
					openFiles: created.filter((file) => roots.has(file)),
				});
		// Record the files only once TypeScript has them, so a failed update is retried next time: those compared now,
		// and any the program has just started loading.
		loaded = await sourceFileNames(snapshot);
		for (const file of loaded) known.add(file);
		const added = await stampsOf([...loaded].filter((file) => !current.has(file)));
		stamps.clear();
		for (const [file, stamp] of [...current, ...added]) stamps.set(file, stamp);
		checked = latest;
		// An update that changes nothing can return the snapshot it was given.
		if (previous && previous !== snapshot) {
			api.clearSourceFileCache();
			await previous.dispose();
		}
		return snapshot;
	};

	// One query at a time. A process that exits under one would leave it waiting forever, so each is raced against
	// that, and the next query starts a new process from nothing.
	const restart = () => {
		api = new API({ cwd: project.root });
		snapshot = undefined;
		checked = 0;
		stamps.clear();
		known.clear();
	};
	// A process that exited between queries fails the next request at once, as a closed connection rather than an
	// exit, so it's checked before each query and after any failure.
	const gone = () => {
		const child = processOf(api);
		return !!child && (child.exitCode !== null || child.signalCode !== null);
	};
	const serially = <T>(task: (request: number) => Promise<T>): Promise<T> => {
		const request = ++asked;
		const result = sequence.then(() => {
			if (gone() && !closed) restart();
			return untilExit(api, task(request)).catch((error: unknown) => {
				if ((error instanceof APIExitError || gone()) && !closed) restart();
				throw error;
			});
		});
		sequence = result.catch(() => undefined);
		return result;
	};

	// Each file is named once while TypeScript keeps it as it is, however many references are in it.
	const indexes = new WeakMap<SourceFile, DeclarationIndex>();
	const indexOf = (sourceFile: SourceFile) => {
		let index = indexes.get(sourceFile);
		if (!index) indexes.set(sourceFile, (index = indexDeclarations(sourceFile)));
		return index;
	};

	// Every reference TypeScript resolves to the symbol `handle` names, with where it sits and the call it makes.
	const collect = async (handle: string, includeDeclaration: boolean, paths: PathMapper, request: number) => {
		const ref = fromHandle(handle);
		if (!ref) throw new Error(`${handle} not found`);
		const active = await refresh(request);
		// The graph covers files anywhere in the repository, sibling packages included, so references do too.
		const inRepository = (absolute: string) => {
			// Compare resolved paths: the project's may run through a symlink (`/var` on macOS), the repository's doesn't.
			let actual = absolute;
			try {
				actual = realpathSync(absolute);
			} catch {
				// A file that doesn't exist yet can't be referenced anyway; compare it as given.
			}
			const path = relative(paths.repository, actual);
			return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
		};
		const file = resolve(project.root, ref.file);
		const local = relative(project.root, file);
		if (!inRepository(file)) throw new Error(`${handle} not found`);
		const home = await active.getDefaultProjectForFile(file);
		const source = await home?.program.getSourceFile(file);
		const declaration = source && findDeclaration(indexOf(source), ref.name, ref.kind);
		if (!home || !source || !declaration) throw new Error(`${handle} not found`);
		// Its overloads and merged declarations share its full name.
		const own = indexOf(source).of(declaration)!.name;
		const start = declaration.getStart(source);
		// Ask from the declaration's name, or for an anonymous default export its `default` keyword: its start is a
		// modifier such as `export`, which names nothing.
		const named =
			(declaration as { name?: Node }).name ??
			(declaration as { modifiers?: readonly Node[] }).modifiers?.find(
				(modifier) => modifier.kind === SyntaxKind.DefaultKeyword,
			);
		const place = named?.getStart(source) ?? start;
		const subject = isConstructorDeclaration(declaration) ? declaration : getTouchingPropertyName(source, place);
		const entries = await home.languageService.getReferencedSymbolsForNode(subject, place);
		const found: Found[] = [];
		const seen = new Set<string>();
		const lines = new Map<string, string[]>();
		const text = (origin: SourceFile) => {
			if (!lines.has(origin.fileName)) lines.set(origin.fileName, origin.text.split(/\r\n|\n|\r/));
			return lines.get(origin.fileName)!;
		};
		for (const entry of entries.flatMap((item) => item.references)) {
			// A constructor's own entry is an empty placeholder, which is no occurrence and doesn't resolve.
			if (entry.index === 0) continue;
			const reference = await entry.resolve(home);
			if (!reference || reference.end <= reference.pos) continue;
			const origin = reference.getSourceFile();
			const offset = reference.getStart(origin);
			// Another symbol's declaration is left out, except an object literal's member: writing it uses its type's.
			const declared = declarationNamed(reference, indexOf(origin));
			if (declared && (declared.name === own ? !includeDeclaration : !inObjectLiteral(reference.parent!))) continue;
			if (!inRepository(origin.fileName)) continue;
			const path = relative(project.root, origin.fileName);
			const key = `${origin.fileName}:${offset}:${reference.end}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const position = (at: number) => origin.getLineAndCharacterOfPosition(at);
			const range = (node: Node): Range => {
				const from = position(node.getStart(origin));
				const to = position(node.end);
				return { line: from.line + 1, col: from.character + 1, endLine: to.line + 1, endCol: to.character + 1 };
			};
			const { line, character } = position(offset);
			const call = enclosingCall(reference);
			const last = call ? position(call.end).line : line;
			const outputFile = paths.toRepositoryPath(path.split(sep).join("/"));
			const container = containerOf(reference, origin, indexOf(origin), outputFile);
			found.push({
				file: outputFile,
				line: line + 1,
				col: character + 1,
				endCol: position(reference.end).character + 1,
				...(last > line ? { endLine: last + 1 } : {}),
				text: text(origin)
					.slice(line, last + 1)
					.join("\n"),
				...(container ? { container } : {}),
				...(inType(reference) ? { inType: true as const } : {}),
				...(onlyNames(reference) ? { imported: true as const } : {}),
				...(call
					? {
							call: {
								...range(call),
								arguments: [...((call as unknown as { arguments?: readonly Node[] }).arguments ?? [])].map(range),
							},
						}
					: {}),
			});
		}
		found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col);
		const declared = source.getLineAndCharacterOfPosition(start).line;
		return {
			name: ref.name,
			found,
			declaration: {
				file: paths.toRepositoryPath(local.split(sep).join("/")),
				line: declared + 1,
				text: text(source)[declared]?.trim() ?? "",
			},
		};
	};

	return {
		uses: (handle, paths) =>
			serially(async (asking) => {
				const { name, found } = await collect(handle, false, paths, asking);
				return found.filter(({ imported }) => !imported).map((item) => nodeOf(name, item));
			}),
		query: (request, paths) =>
			serially(async (asking) => {
				if (typeof request.symbol !== "string")
					throw new Error(`request.symbol must be string (got ${JSON.stringify(request.symbol) ?? "undefined"})`);
				if (request.includeDeclaration !== undefined && typeof request.includeDeclaration !== "boolean")
					throw new Error(
						`request.includeDeclaration must be boolean (got ${JSON.stringify(request.includeDeclaration)})`,
					);
				const { name, found, declaration } = await collect(
					request.symbol,
					request.includeDeclaration === true,
					paths,
					asking,
				);
				const nodes = found.map((item) => nodeOf(name, item));
				return {
					type: "references",
					shown: nodes.length,
					nodes,
					edges: [],
					sections: { symbol: name, declaration },
				};
			}),
		program: (candidates) =>
			serially(async (asking) => {
				// One not looked at before needs a check of its own.
				if (candidates.some((file) => !known.has(file))) checked = 0;
				for (const file of candidates) known.add(file);
				await refresh(asking);
				return { files: loaded, options };
			}),
		choose: (leaves, cwd) => serially(() => pickConfig(leaves, cwd, (file) => api.parseConfigFile(file))),
		reexport: (file, name) =>
			serially(async (asking) => {
				const active = await refresh(asking);
				const absolute = resolve(project.root, file);
				const home = await active.getDefaultProjectForFile(absolute);
				const source = await home?.program.getSourceFile(absolute);
				if (!home || !source) return undefined;
				const root = realpathSync(project.root);
				const where = async (symbol: Awaited<ReturnType<typeof home.checker.getAliasedSymbol>>) => {
					const node = symbol.declarations[0] && (await symbol.declarations[0].resolve());
					return node && relative(root, realpathSync(node.getSourceFile().fileName));
				};
				// Walk the name a part at a time: each part is an export of the module before it, and `export * as ns`
				// makes a part a module itself, as in `src/index.ts#Accordion.Root`.
				const parts = name.split(".");
				let module = await home.checker.getSymbolAtLocation(source);
				let used = 0;
				while (module) {
					const exported = await home.checker.getMemberInModuleExports(module, parts[used]!);
					if (!exported) return undefined;
					used++;
					// A re-export is an alias; follow it through barrels to the declaration.
					const target = exported.flags & SymbolFlags.Alias ? await home.checker.getAliasedSymbol(exported) : exported;
					const isFile = target.declarations[0]?.kind === SyntaxKind.SourceFile;
					if (isFile && used < parts.length) {
						module = target;
						continue;
					}
					const declaring = await where(target);
					if (!declaring) return undefined;
					if (isFile) return { namespace: declaring };
					if (used === 1 && declaring === relative(root, realpathSync(absolute))) return undefined;
					return { file: declaring, name: [target.name, ...parts.slice(used)].join(".") };
				}
				return undefined;
			}),
		// Closed first, so a query waiting on a process that has stopped answering is released.
		close: async () => {
			closed = true;
			await closeAPI(api);
			await sequence;
		},
	};
}
