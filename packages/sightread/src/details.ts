// Complete what the graph's details list, which it cuts to four of each at most without saying so.
import { traceBound } from "./model.ts";
import { isNamed } from "./found.ts";
import type { RangeIndex } from "./ranges.ts";
import { detailsOf, traceOf, type Details, type GraphSymbol, type Hop } from "./response.ts";
import { withUnindexed } from "./unindexed.ts";
import type { GraphClient } from "./upstream.ts";

// The graph's own groups of relations.
const execution = new Set(["calls", "instantiates", "accesses", "renders"]);
const types = new Set(["type_ref", "extends", "implements", "overrides"]);
const implementation = new Set(["implements", "overrides"]);

const MOST = 1000;
// A symbol's users are as many as it's popular, so without a limit of the request's own, this many are listed.
const USERS = 32;

type Neighbour = GraphSymbol & { relation: string; evidence?: Hop["evidence"] };

/** A details answer with each symbol's whole lists, in place of the graph's samples, and any limit that cut them. */
export async function completeDetails(
	{ client, ranges }: { client: GraphClient; ranges: RangeIndex },
	request: Record<string, unknown>,
	value: unknown,
): Promise<{ value: unknown; note?: string; raise?: string }> {
	const result = detailsOf(value);
	if (!result) return { value };
	const handles = (Array.isArray(request.handles) ? request.handles : []).filter((item) => typeof item === "string");
	// Without what the graph found in place of a handle it has nothing for.
	result.nodes = result.nodes.filter((node) => handles.some((handle) => isNamed(handle, node)));
	for (const handle of handles)
		if (!result.unknown.includes(handle) && !result.nodes.some((node) => isNamed(handle, node)))
			result.unknown.push(handle);

	const dependencyLimit = traceBound(request.dependencyLimit, Infinity);
	const neighborLimit = traceBound(request.neighborLimit, USERS);
	let raise: string | undefined;
	const sampled: string[] = [];
	const cut = (list: Neighbour[], limit: number, field: string) => {
		if (list.length > limit) raise ??= `details.${field}`;
		return list.slice(0, limit);
	};
	const beside = async (node: Details["nodes"][number], direction: "forward" | "reverse") => {
		const { value: answer } = await client.query({
			type: "trace",
			from: node.id,
			direction,
			maxDepth: 1,
			maxNodes: MOST,
			...(request.includeExternal === undefined ? {} : { includeExternal: request.includeExternal }),
		});
		const trace = traceOf(answer);
		if (!trace) return undefined;
		const symbols = new Map([...trace.reached, node].map((symbol) => [symbol.id, symbol]));
		const found = new Map<string, Neighbour>();
		for (const hop of trace.hops) {
			const [near, far] = direction === "forward" ? [hop.from, hop.to] : [hop.to, hop.from];
			const symbol = symbols.get(far);
			if (near !== node.id || !symbol || found.has(`${hop.kind} ${far}`)) continue;
			const { id, name, kind, file, line } = symbol;
			found.set(`${hop.kind} ${far}`, { id, name, kind, file, line, relation: hop.kind, evidence: hop.evidence });
		}
		return [...found.values()];
	};
	await Promise.all(
		result.nodes.map(async (node) => {
			const [uses, users] = await Promise.all([
				beside(node, "forward"),
				node.implementedBy?.length || request.neighbors === true ? beside(node, "reverse") : undefined,
			]);
			if (uses) {
				for (const [key, kinds] of [
					["calls", execution],
					["types", types],
				] as const) {
					const list = uses.filter(({ relation }) => kinds.has(relation));
					if (list.length) node[key] = cut(list, dependencyLimit, "dependencyLimit");
				}
				if (request.neighbors === true) node.dependsOn = cut(uses, neighborLimit, "neighborLimit");
			}
			if (users) {
				// The graph leaves implementations out of a trace when there are a dozen or more, but not out of its sample.
				const implementers = users.filter(({ relation }) => implementation.has(relation));
				const sample = node.implementedBy?.length ?? 0;
				if (implementers.length < sample) sampled.push(node.name);
				else if (sample) node.implementedBy = cut(implementers, dependencyLimit, "dependencyLimit");
				if (request.neighbors === true) node.dependedOnBy = cut(users, neighborLimit, "neighborLimit");
			}
		}),
	);
	const { note: unplaced } = await withUnindexed(ranges, value);
	const some = sampled.length
		? `${sampled.join(", ")} ${sampled.length === 1 ? "has" : "have"} a dozen or more implementations, and only some are listed; ask references for all`
		: "";
	const note = [unplaced, some].filter(Boolean).join("; ");
	return { value, ...(note ? { note } : {}), ...(raise ? { raise } : {}) };
}
