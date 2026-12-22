// Tell when the graph answered for another symbol than the one asked for.
import { posix } from "node:path";
import { fromHandle } from "./model.ts";
import type { PathMapper } from "./paths.ts";
import type { GraphSymbol } from "./response.ts";

/** Whether `found` is what `handle` names. The graph answers for a same-named symbol elsewhere when there's none. */
export function isNamed(handle: string, found: { id: string } | undefined): boolean {
	const asked = fromHandle(handle);
	const got = found && fromHandle(found.id);
	if (!asked || !got) return !!found;
	return posix.normalize(asked.file) === got.file && (asked.name === got.name || got.name === "default");
}

/** Throw unless the graph answered for the symbol `handle` names, offering what it found in its place. */
export function checkFound(
	handle: unknown,
	found: GraphSymbol | undefined,
	candidates: GraphSymbol[] = [],
	paths?: PathMapper,
): void {
	if (typeof handle !== "string" || isNamed(handle, found)) return;
	const shown = (id: string) => paths?.toRepositoryHandle(id) ?? id;
	const nearest = (found ? [found] : candidates).map(({ id }) => shown(id));
	throw new Error(`${shown(handle)} not found${nearest.length ? `; nearest: ${nearest.join(", ")}` : ""}`);
}
