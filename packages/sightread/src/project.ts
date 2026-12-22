// Find the nearest TypeScript project and suggest nearby projects when none contains the start directory.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { API, Snapshot } from "typescript/async";
import { closeAPI, untilExit } from "./api.ts";
import { parseJSONC } from "./runtime.ts";

export type ParsedConfig = Awaited<ReturnType<API["parseConfigFile"]>>;

export interface Project {
	/** Absolute directory containing the tsconfig. */
	root: string;
	/** Absolute path of that tsconfig.json. */
	tsconfig: string;
}

/** Has something with TypeScript already running make {@link pickConfig}'s choice, or answers undefined. */
export type AskConfig = (root: string, leaves: string[], cwd: string) => Promise<string | undefined>;

export class DiscoveryError extends Error {}

const skipped = new Set([".llm-ephemeral", "node_modules", ".bare", ".git", "dist", "build"]);

const isSource = (name: string) => /\.(?:ts|tsx|mts|cts)$/.test(name) && !/\.d\.(?:ts|mts|cts)$/.test(name);

/** The source files a parsed config names. */
export function configFiles(parsed: ParsedConfig): Set<string> {
	return new Set(parsed.fileNames.filter(isSource).map((name) => resolve(name)));
}

// Loaded only when needed: every command finds its project, and few need TypeScript to.
async function startAPI(cwd: string): Promise<API> {
	const { API } = await import("typescript/async");
	return new API({ cwd });
}

/** Every file a TypeScript program for the project loads outside node_modules: its roots and what they import. */
export async function sourceFileNames(snapshot: Snapshot): Promise<Set<string>> {
	const files = new Set<string>();
	for (const opened of snapshot.getProjects())
		for (const name of await opened.program.getSourceFileNames())
			if (!name.split(/[\\/]/).includes("node_modules")) files.add(resolve(name));
	return files;
}

/** List nearby tsconfig directories below the graphed config, up to three levels deep. */
export function nestedProjects(project: Project): string[] {
	const root = dirname(project.tsconfig);
	const found: string[] = [];
	let level = [root];
	for (let depth = 1; depth <= 3 && level.length; depth++) {
		const next: string[] = [];
		for (const parent of level) {
			let entries;
			try {
				// Sorted, because filesystems list entries in different orders and output must be deterministic.
				entries = readdirSync(parent, { withFileTypes: true }).toSorted((a, b) => (a.name < b.name ? -1 : 1));
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || skipped.has(entry.name)) continue;
				const child = join(parent, entry.name);
				if (hasTsconfig(child)) found.push(child);
				if (depth < 3) next.push(child);
			}
		}
		level = next;
	}
	return found;
}

const manifest = (directory: string): Record<string, unknown> => {
	try {
		return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Record<string, unknown>;
	} catch {
		return {};
	}
};

/**
 * The repository's other TypeScript projects whose package depends on this project's, so may use its code: a
 * program holds what a project imports, not what imports it.
 */
export function dependentProjects(project: Project, repository: string): string[] {
	const { name } = manifest(project.root);
	if (typeof name !== "string") return [];
	return nestedProjects({ root: repository, tsconfig: join(repository, "tsconfig.json") }).filter((directory) => {
		if (directory === project.root) return false;
		const { dependencies, devDependencies, peerDependencies } = manifest(directory);
		return [dependencies, devDependencies, peerDependencies].some(
			(listed) => !!listed && typeof listed === "object" && Object.hasOwn(listed, name),
		);
	});
}

function hasTsconfig(directory: string): boolean {
	try {
		return statSync(join(directory, "tsconfig.json")).isFile();
	} catch {
		return false;
	}
}

function configReferences(file: string): string[] {
	const value: unknown = parseJSONC(readFileSync(file, "utf8"));
	if (!value || typeof value !== "object") return [];
	const config = value as { files?: unknown; include?: unknown; references?: unknown };
	if (!Array.isArray(config.references) || config.references.length === 0) return [];
	if (Array.isArray(config.files) ? config.files.length > 0 : config.include !== undefined) return [];
	return config.references.flatMap((entry: unknown) => {
		if (!entry || typeof entry !== "object" || !("path" in entry) || typeof entry.path !== "string") return [];
		const target = resolve(dirname(file), entry.path);
		try {
			return [statSync(target).isDirectory() ? join(target, "tsconfig.json") : target];
		} catch {
			return [target];
		}
	});
}

/**
 * The project to graph when the nearest tsconfig.json is a solution config: one that lists no files
 * of its own and only `references` others. That's the default layout of a Vite app
 * (`tsconfig.app.json` and `tsconfig.node.json`) and of project-reference monorepos, and graphing the
 * solution itself would find nothing.
 *
 * References are followed through nested solution configs. The chosen project is the one whose
 * source files include the current directory; at the root, where none does, it's the one with the
 * most TypeScript source files.
 */
async function chosenConfig(solution: string, cwd: string, ask?: AskConfig): Promise<string> {
	const seen = new Set<string>();
	const leaves: string[] = [];
	function visit(file: string) {
		if (seen.has(file)) return;
		seen.add(file);
		const references = configReferences(file);
		if (references.length === 0) leaves.push(file);
		else for (const reference of references) visit(reference);
	}
	visit(solution);
	if (leaves.length < 2) return leaves[0] ?? solution;
	const asked = await ask?.(dirname(solution), leaves, cwd);
	if (asked) return asked;
	const api = await startAPI(dirname(solution));
	try {
		return await pickConfig(leaves, cwd, (file) => untilExit(api, api.parseConfigFile(file)));
	} finally {
		await closeAPI(api);
	}
}

/** The config, of several a solution references, whose files include `cwd`, or else the one with the most. */
export async function pickConfig(
	leaves: string[],
	cwd: string,
	parse: (file: string) => Promise<ParsedConfig>,
): Promise<string> {
	let best = leaves[0];
	let bestContains = false;
	let bestCount = -1;
	for (const file of leaves) {
		const files = (await parse(file)).fileNames.filter(isSource);
		const contains = files.some((name) => {
			const path = relative(cwd, name);
			return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
		});
		if ((contains && !bestContains) || (contains === bestContains && files.length > bestCount)) {
			best = file;
			bestContains = contains;
			bestCount = files.length;
		}
	}
	return best;
}

function suggestion(start: string, candidate: string): string {
	const path = relative(start, candidate);
	return /\s/.test(path) ? `"${path}"` : path;
}

/** Walk up from `start` to the nearest tsconfig.json; otherwise search below for suggestions. */
export async function findProject(start: string, ask?: AskConfig): Promise<Project> {
	const initial = resolve(start);
	let directory = initial;
	while (true) {
		if (hasTsconfig(directory)) {
			const solution = join(directory, "tsconfig.json");
			return {
				root: directory,
				tsconfig: configReferences(solution).length ? await chosenConfig(solution, initial, ask) : solution,
			};
		}
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}

	const candidates: string[] = [];
	let level = [initial];
	for (let depth = 1; depth <= 3 && candidates.length < 10 && level.length > 0; depth++) {
		const next: string[] = [];
		for (const parent of level) {
			if (candidates.length === 10) break;
			let entries;
			try {
				entries = readdirSync(parent, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name));
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || skipped.has(entry.name)) continue;
				const child = join(parent, entry.name);
				if (hasTsconfig(child)) candidates.push(child);
				if (depth < 3) next.push(child);
				if (candidates.length === 10) break;
			}
		}
		level = next.toSorted();
	}
	const nearby = candidates;
	if (nearby.length === 0) throw new DiscoveryError("no tsconfig.json above this directory or up to 3 levels below it");
	const [nearest, ...rest] = nearby;
	throw new DiscoveryError(
		`no tsconfig.json above this directory; try --cwd ${suggestion(initial, nearest)}${rest.length ? ` (nearby: ${rest.map((path) => suggestion(initial, path)).join(", ")})` : ""}`,
	);
}
