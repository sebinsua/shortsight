// Run one working-tree diff inside the project's server.
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { createPaths } from "../paths.ts";
import { matchChanges } from "./changes.ts";
import { readGitChanges } from "./git.ts";
import { collectImpact, type DiffContext } from "./impact.ts";
import { formatNotes } from "./notes.ts";
import { renderDiffText, type DiffResult } from "./render.ts";

const realOrSelf = (file: string) => {
	try {
		return realpathSync(file);
	} catch {
		return file;
	}
};

/** Compare the chosen commit with disk and return complete text or JSON output. */
export async function runDiff(
	context: DiffContext,
	base: string | undefined,
	options: { json: boolean; color: boolean },
): Promise<string> {
	const { project, ranges, references } = context;
	const git = await readGitChanges(project.root, base);
	const paths = createPaths(project.root, git.repository);
	// Every file the compiler loads for the project, not only its config's roots: an imported file is in it too, a
	// sibling package's included.
	const { files, options: config } = await references.program(
		git.files.map(({ path }) =>
			resolve(project.root, relative(realpathSync(project.root), resolve(git.repository, path))),
		),
	);
	// Git names files by their real paths; the program may name them through a symlink, as /tmp on macOS.
	let real: Set<string> | undefined;
	const matched = await matchChanges(git, project.root, ranges, (absolute) =>
		(real ??= new Set([...files].map(realOrSelf))).has(realOrSelf(absolute)),
	);
	const inProject = ({ node, file }: (typeof matched.changed)[number]) =>
		(files.has(resolve(project.root, node.file)) && !/\.d\.[cm]?ts$/.test(node.file)) ||
		// A deleted file isn't on disk to check against the config, so count it if it was inside the project.
		(file.status === "deleted" &&
			!node.file.startsWith("../") &&
			!isAbsolute(node.file) &&
			!node.file.split("/").includes("node_modules"));
	const outside = matched.changed.filter((change) => !inProject(change));
	matched.changed = matched.changed.filter(inProject);
	if (outside.length)
		matched.notes.push({
			kind: "other",
			text: `${outside.length} changed declarations outside the graphed project (${project.tsconfig.slice(project.root.length + 1).replaceAll("\\", "/")})`,
		});
	const impact = matched.changed.length ? await collectImpact(git, context, paths, config, matched) : undefined;
	const result: DiffResult = {
		base: git.base,
		baseRef: git.baseRef,
		project: git.project,
		tsconfig: project.tsconfig.slice(project.root.length + 1).replaceAll("\\", "/"),
		...(impact && impact.totalChanged > impact.changed.length ? { totalChanged: impact.totalChanged } : {}),
		changed: (impact?.changed ?? []).map(({ node }) => ({
			...node,
			file: paths.toRepositoryPath(node.file),
			handle: paths.toRepositoryHandle(node.handle),
		})),
		callers: (impact?.callers ?? []).map((node) => ({
			...node,
			file: paths.toRepositoryPath(node.file),
			handle: paths.toRepositoryHandle(node.handle),
		})),
		chains: (impact?.chains ?? []).map((chain) => ({
			...chain,
			handles: chain.handles.map(paths.toRepositoryHandle),
			hops: chain.hops.map((hop) => ({
				...hop,
				from: paths.toRepositoryHandle(hop.from),
				to: paths.toRepositoryHandle(hop.to),
			})),
		})),
		tests: (impact?.tests ?? []).map((node) => ({
			...node,
			file: paths.toRepositoryPath(node.file),
			handle: paths.toRepositoryHandle(node.handle),
		})),
		notes: formatNotes([
			...(git.baseNote ? [{ kind: "base" as const, text: git.baseNote }] : []),
			...(impact?.notes ?? matched.notes),
		]),
	};
	return options.json
		? JSON.stringify(result)
		: renderDiffText(
				result,
				new Map([...matched.files].map(([file, info]) => [paths.toRepositoryPath(file), info])),
				options.color,
			);
}
