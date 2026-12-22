// Resolve request names to graph handles in one lookup batch.
import { fromHandle } from "./model.ts";
import type { PathMapper } from "./paths.ts";
import { handleFor, type Declaration } from "./ranges.ts";
import { hitsOf } from "./response.ts";
import type { GraphClient } from "./upstream.ts";

const fields: Record<string, string[]> = { details: ["handles"], trace: ["from", "to"], references: ["symbol"] };

const segments = (name: string) =>
	name
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.split(/[.\s_]+/)
		.map((word) => word.toLowerCase())
		.filter((word) => word.length >= 3);

function closeName(wanted: string, candidate: string): boolean {
	const left = wanted.split(".").at(-1)!.toLowerCase();
	const right = candidate.split(".").at(-1)!.toLowerCase();
	if (segments(wanted).some((word) => segments(candidate).includes(word))) return true;
	const limit = Math.floor(left.length / 3);
	if (Math.abs(left.length - right.length) > limit) return false;
	let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
	for (let row = 1; row <= left.length; row++) {
		const next = [row];
		for (let column = 1; column <= right.length; column++)
			next[column] = Math.min(
				next[column - 1] + 1,
				previous[column] + 1,
				previous[column - 1] + Number(left[row - 1] !== right[column - 1]),
			);
		previous = next;
	}
	return previous[right.length] <= limit;
}

const symbolField: Record<string, string> = { details: "handles", trace: "from", references: "symbol" };

// Each type names its symbol differently, so take `symbol` everywhere, and name the right field when a request
// borrows another type's.
function withAliases(request: Record<string, unknown>): Record<string, unknown> | Error {
	const type = String(request.type);
	const field = symbolField[type];
	if (!field) return request;
	const { symbol, ...rest } = request;
	const value = rest[field] ?? symbol;
	if (value === undefined) {
		const borrowed = Object.values(symbolField).find((name) => request[name] !== undefined);
		return borrowed
			? new Error(`${type} takes ${field === "symbol" ? "symbol" : `${field} or symbol`}, not ${borrowed}`)
			: request;
	}
	if (field === "handles") return { ...rest, handles: Array.isArray(value) ? value : [value] };
	if (!Array.isArray(value)) return { ...rest, [field]: value };
	return value.length === 1
		? { ...rest, [field]: value[0] }
		: new Error(`${type} takes one symbol; got ${value.length}`);
}

/** Whether a handle's symbol is `wanted`, or a member named its last part. */
const named = (wanted: string) => (handle: string) => {
	const parsed = fromHandle(handle);
	return parsed?.name === wanted || parsed?.name.split(".").at(-1) === wanted;
};

/**
 * The handles whose symbol is exactly `wanted`, when there are any, rather than members merely named its last part:
 * `src/hash.ts#hashPassword` is the function, not also `Other.hashPassword`. Otherwise that handle, which an
 * ambiguity error offers, would be just as ambiguous.
 */
export function preferFullName(handles: string[], wanted: string): string[] {
	const full = handles.filter((handle) => fromHandle(handle)?.name === wanted);
	return full.length ? full : handles;
}

const withoutKind = (handle: string) => handle.slice(0, handle.lastIndexOf(":"));

// A name may carry its file, `src/lib/pricing.ts#applyDiscount`, to choose among same-named symbols. The file
// ends at its extension, since a private member's name has a `#` of its own (`src/row.ts#Row.#count`).
function qualified(value: string): [file: string, name: string] | undefined {
	const match = /^(.+?\.[cm]?[jt]sx?)#(.+)$/.exec(value);
	return match && !fromHandle(value) ? [match[1], match[2]] : undefined;
}

// The handles a lookup found.
const handlesIn = (value: unknown) => hitsOf(value).flatMap(({ id }) => (fromHandle(id) ? [id] : []));

/** Replace bare names in handle fields before sending requests upstream. */
export async function resolveNamesSettled(
	client: GraphClient,
	original: Record<string, unknown>[],
	paths?: PathMapper,
	/** Where what `file` exports as `name` is declared, when it re-exports it from another file. */
	reexport?: (
		file: string,
		name: string,
	) => Promise<{ file: string; name: string } | { namespace: string } | undefined>,
	/** A project file's parsed declarations, which name members the graph keeps no node for. */
	declarations?: (file: string) => Promise<Declaration[] | undefined>,
): Promise<Array<{ request: Record<string, unknown> } | { error: string }>> {
	const aliased = original.map(withAliases);
	const requests = aliased.map((request) => (request instanceof Error ? {} : request));
	const settle = (request: Record<string, unknown>, index: number) => {
		const alias = aliased[index];
		return alias instanceof Error ? { error: alias.message } : { request: convertHandles(request, paths) };
	};
	const names = [
		...new Set(
			requests.flatMap((request) =>
				(fields[String(request.type)] ?? []).flatMap((field) => {
					const value = request[field];
					return (Array.isArray(value) ? value : [value]).filter(
						(item): item is string => typeof item === "string" && !fromHandle(item),
					);
				}),
			),
		),
	];
	if (!names.length) return requests.map(settle);
	const qualifiedQueries = new Set(
		names.flatMap((given) => {
			const name = qualified(given)?.[1];
			if (!name) return [];
			const last = name.split(".").at(-1)!;
			return [given, name, last, last.slice(0, 3)];
		}),
	);
	const lookups = new Map<string, string[]>();
	const lookUp = async (queries: string[]) => {
		const wanted = [...new Set(queries)].filter((query) => !lookups.has(query));
		if (!wanted.length) return;
		const answers = await client.batch(
			wanted.map((query) => ({ type: "lookup", query, limit: qualifiedQueries.has(query) ? 200 : 10 })),
		);
		for (const [index, query] of wanted.entries()) lookups.set(query, handlesIn(answers[index].value));
	};
	const hitsFor = (query: string) => lookups.get(query) ?? [];
	const matches = (given: string) => {
		const [file, name]: [string | undefined, string] = qualified(given) ?? [undefined, given];
		const inFile = (handle: string) =>
			file === undefined ||
			fromHandle(paths?.toRepositoryHandle(handle) ?? handle)?.file === file ||
			fromHandle(handle)?.file === file;
		const handles = hitsFor(given).filter(inFile);
		// A bare name stays ambiguous between a function and members named like it; `file#name` means the former.
		const candidates = handles.filter(named(name));
		return { file, name, inFile, handles, exact: file === undefined ? candidates : preferFullName(candidates, name) };
	};
	await lookUp(names);
	const matched = new Map(names.map((given) => [given, matches(given)]));
	// Only a name nothing matched needs what it's a member of, and names like it to suggest.
	await lookUp(
		[...matched.values()]
			.filter(({ exact }) => !exact.length)
			.flatMap(({ name }) => {
				const parts = name.split(".");
				const last = parts.at(-1)!;
				return [name, last, last.slice(0, 3), ...(parts.length > 1 ? [parts[0]] : [])];
			}),
	);
	const resolved = new Map<string, string | Error>();
	// Each name resolves on its own, together, so the graph checks for changes once for the lookups a re-export needs.
	await Promise.all(
		names.map(async (given) => {
			const match = matched.get(given)!;
			const { file, name, inFile, handles } = match;
			let { exact } = match;
			// `src/lib/index.ts#formatAmount` names what a barrel re-exports, perhaps renamed or through a namespace
			// (`src/index.ts#Accordion.Root`): use its declaration.
			let namespace: string | undefined;
			if (!exact.length && file !== undefined && reexport) {
				const declared = await reexport(file, name).catch(() => undefined);
				if (declared && "namespace" in declared) namespace = declared.namespace;
				else if (declared) {
					// Qualify the query by file, so a common name's other hits can't crowd the declaration out.
					const query = `${paths?.toProjectPath(declared.file) ?? declared.file}#${declared.name}`;
					const [lookup] = await client.batch([{ type: "lookup", query, limit: 200 }]);
					exact = handlesIn(lookup.value).filter(
						(handle) =>
							named(declared.name)(handle) &&
							(fromHandle(paths?.toRepositoryHandle(handle) ?? handle)?.file === declared.file ||
								fromHandle(handle)?.file === declared.file),
					);
				}
			}
			// A name the graph doesn't use is found in the file of what it's declared in: a member the graph keeps no node
			// for, such as an enum's (`Color.Red`).
			if (!exact.length && namespace === undefined && declarations && name.includes(".")) {
				const owner = name.slice(0, name.indexOf("."));
				const files =
					file !== undefined
						? [paths?.inputToProjectPath(file) ?? file]
						: hitsFor(owner).flatMap((handle) => {
								const parsed = fromHandle(handle);
								return parsed && (parsed.name === owner || parsed.name.startsWith(`${owner}.`)) ? [parsed.file] : [];
							});
				const found = await Promise.all(
					[...new Set(files)].map(async (path) =>
						((await declarations(path)) ?? [])
							.filter((declaration) => declaration.name === name)
							.map((declaration) => handleFor(path, declaration)),
					),
				);
				exact = [...new Set(found.flat())];
			}
			if (exact.length > 1) {
				const listed = exact.map((id) => paths?.toRepositoryHandle(id) ?? id);
				// `file#name` resolves too, and is what gets copied into the next request, so offer it where it's unique.
				const shortest = (handle: string) =>
					listed.filter((other) => withoutKind(other) === withoutKind(handle)).length > 1
						? handle
						: withoutKind(handle);
				resolved.set(
					given,
					new Error(`${given} is ambiguous; use a handle: ${listed.slice(0, 10).map(shortest).join(", ")}`),
				);
			} else if (namespace !== undefined) {
				resolved.set(
					given,
					new Error(`${given} is a namespace, the exports of ${namespace}; name one of them, as ${given}.Name`),
				);
			} else if (!exact.length) {
				const last = name.split(".").at(-1)!;
				const candidates =
					[
						handles,
						hitsFor(name).filter(inFile),
						hitsFor(last).filter(inFile),
						hitsFor(last.slice(0, 3)).filter(inFile),
					].find((items) => items.length) ?? (hitsFor(last).length ? hitsFor(last) : hitsFor(last.slice(0, 3)));
				const nearest = candidates.filter((id) => closeName(name, fromHandle(id)!.name));
				resolved.set(
					given,
					new Error(
						`${given} not found${
							nearest.length
								? `; nearest: ${nearest
										.slice(0, 10)
										.map((id) => paths?.toRepositoryHandle(id) ?? id)
										.join(", ")}`
								: ""
						}`,
					),
				);
			} else resolved.set(given, exact[0]);
		}),
	);
	return requests.map((request, index) => {
		const copy = { ...request };
		for (const field of fields[String(request.type)] ?? []) {
			const value = copy[field];
			const entries = Array.isArray(value) ? value : [value];
			const error = entries.map((item) => resolved.get(item)).find((item) => item instanceof Error);
			if (error instanceof Error) return { error: error.message };
			// A resolved name is already the graph's own handle; only what was given is converted to the project's terms.
			const project = (item: string) =>
				(resolved.get(item) as string | undefined) ?? paths?.inputToProjectHandle(item) ?? item;
			if (typeof value === "string") copy[field] = project(value);
			else if (Array.isArray(value))
				copy[field] = value.map((item) => (typeof item === "string" ? project(item) : item));
		}
		const alias = aliased[index];
		return alias instanceof Error ? { error: alias.message } : { request: copy };
	});
}

function convertHandles(request: Record<string, unknown>, paths?: PathMapper): Record<string, unknown> {
	if (!paths) return request;
	const copy = { ...request };
	for (const field of fields[String(request.type)] ?? []) {
		const value = copy[field];
		if (typeof value === "string") copy[field] = paths.inputToProjectHandle(value);
		else if (Array.isArray(value))
			copy[field] = value.map((item) => (typeof item === "string" ? paths.inputToProjectHandle(item) : item));
	}
	return copy;
}

export async function resolveNames(
	client: GraphClient,
	requests: Record<string, unknown>[],
	paths?: PathMapper,
): Promise<Record<string, unknown>[]> {
	const settled = await resolveNamesSettled(client, requests, paths);
	return settled.map((item) => {
		if ("error" in item) throw new Error(item.error);
		return item.request;
	});
}
