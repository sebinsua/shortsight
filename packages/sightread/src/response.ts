// The graph's answers that sightread reads itself, typed where they arrive. @ttsc/graph doesn't export these types.
// Answers only shown, not read, go to normalizeResult as they came.

/** Lines and UTF-8 byte columns, both from 1, with an exclusive end. */
export interface Evidence {
	file: string;
	startLine: number;
	startCol?: number;
	endLine?: number;
	endCol?: number;
}

export interface GraphSymbol {
	id: string;
	name: string;
	kind: string;
	file: string;
	line?: number;
	sourceSpan?: Evidence;
	/** Its distance from a trace's start. */
	depth?: number;
}

export interface Hop {
	from: string;
	to: string;
	kind: string;
	depth: number;
	evidence?: Evidence;
}

export interface Trace {
	type: "trace";
	/** Missing when the graph has no node for what was asked. */
	start?: GraphSymbol;
	direction: string;
	hops: Hop[];
	reached: GraphSymbol[];
	truncated: boolean;
	steps?: string[];
	/** A path's end. */
	target?: GraphSymbol;
	/** What an end that names several symbols could be. */
	candidates?: GraphSymbol[];
}

export interface Details {
	type: "details";
	nodes: Array<
		GraphSymbol & Partial<Record<"calls" | "types" | "implementedBy" | "dependsOn" | "dependedOnBy", unknown[]>>
	>;
	/** Handles the graph has no node for. */
	unknown: string[];
}

export function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** An answer without the audit and next step the graph wraps it in. */
export function resultOf(value: unknown): Record<string, unknown> | undefined {
	return object(object(value)?.result) ?? object(value);
}

function withLists<T>(value: unknown, ...lists: Array<keyof T & string>): T | undefined {
	const result = resultOf(value);
	return result && lists.every((list) => Array.isArray(result[list])) ? (result as T) : undefined;
}

export const traceOf = (value: unknown) => withLists<Trace>(value, "hops", "reached");
export const detailsOf = (value: unknown) => withLists<Details>(value, "nodes", "unknown");
export const hitsOf = (value: unknown): GraphSymbol[] => withLists<{ hits: GraphSymbol[] }>(value, "hits")?.hits ?? [];
