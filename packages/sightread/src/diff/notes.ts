// What a diff couldn't show, kept as data and put into words once.

/** A note about one of possibly many files or symbols, which are named together, or one in words of its own. */
export type Note =
	| { kind: "truncated" | "toplevel" | "other-language" | "outside"; name: string }
	| { kind: "base" | "omitted" | "unindexed" | "rename" | "other"; text: string };

const some = (items: string[], limit = 3) =>
	`${items.slice(0, limit).join(", ")}${items.length > limit ? `, … (${items.length - limit} more)` : ""}`;

/** Put notes into words in reading order, those of one kind together. */
export function formatNotes(notes: Note[]): string[] {
	const named = (kind: Note["kind"]) =>
		notes.flatMap((note) => ("name" in note && note.kind === kind ? [note.name] : []));
	const texts = (kind: Note["kind"]) =>
		notes.flatMap((note) => ("text" in note && note.kind === kind ? [note.text] : []));
	const truncated = named("truncated");
	const toplevel = named("toplevel").toSorted();
	const languages = named("other-language");
	const outside = named("outside");
	return [
		...texts("base"),
		...texts("omitted"),
		...(truncated.length
			? [
					`impact truncated for ${truncated.length} ${truncated.length === 1 ? "symbol" : "symbols"} (${some(truncated, 5)}); reverse trace used`,
				]
			: []),
		...texts("unindexed"),
		...texts("rename"),
		...texts("other"),
		...(toplevel.length > 3
			? [`imports or top-level code changed in ${toplevel.length} files: ${some(toplevel)}`]
			: toplevel.map((file) => `${file}: imports or top-level code changed`)),
		...(languages.length
			? [`${languages.length} non-TypeScript ${languages.length === 1 ? "file" : "files"} changed: ${some(languages)}`]
			: []),
		...(outside.length
			? [`${outside.length} ${outside.length === 1 ? "file" : "files"} changed outside the project: ${some(outside)}`]
			: []),
	];
}
