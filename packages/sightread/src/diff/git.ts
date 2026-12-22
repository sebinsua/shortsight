// Read working-tree changes and base content with repository-root path coordinates.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { relative, resolve, sep } from "node:path";

const runFile = promisify(execFile);
const types = ["*.ts", "*.tsx", "*.mts", "*.cts"];
// User config can change prefixes, paths and colour in diff output, or hand it to another program; pin what the parser reads.
// A textconv filter would turn the files into other text, so hunks wouldn't match their lines; it's left out too.
const plainDiff = [
	"--no-ext-diff",
	"--no-textconv",
	"--no-color",
	"--no-relative",
	"--src-prefix=a/",
	"--dst-prefix=b/",
];
export const isTypeScript = (file: string) => /\.(?:ts|tsx|mts|cts)$/.test(file);

// Git can run what the repository's config names, such as a filter, so a command that doesn't finish is stopped.
const GIT_TIMEOUT = 60_000;

async function git(cwd: string, args: string[], maxBuffer = 32 * 1024 * 1024): Promise<string> {
	try {
		const { stdout } = await runFile("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			encoding: "utf8",
			maxBuffer,
			timeout: GIT_TIMEOUT,
			killSignal: "SIGKILL",
		});
		return stdout;
	} catch (error) {
		if ((error as { killed?: boolean }).killed)
			throw new Error(`git ${args[0]} didn't finish in ${GIT_TIMEOUT / 1000}s`, { cause: error });
		throw error;
	}
}

function path(value: string): string {
	if (value.startsWith('"') || /[\r\n]/.test(value)) throw new Error("unsupported quoted git path");
	return value;
}

function patchPath(value: string): string {
	const clean = value.split("\t", 1)[0];
	const decoded = clean.startsWith('"') ? (JSON.parse(clean) as string) : clean;
	return path(decoded.startsWith("b/") ? decoded.slice(2) : decoded);
}

export interface GitFile {
	path: string;
	oldPath?: string;
	status: "added" | "deleted" | "edited" | "renamed" | "untracked";
	hunks: Array<{ oldStart: number; oldCount: number; newStart: number; newCount: number }>;
}

export interface GitChanges {
	repository: string;
	base: string;
	baseRef?: string;
	baseNote?: string;
	project: string;
	files: GitFile[];
	baseText(file: string): Promise<string | undefined>;
	/** The lines of each file, by path from the repository root, that hold any of `names` as a word. */
	grep(names: string[]): Promise<Map<string, Set<number>>>;
	projectPath(file: string): { path?: string; outside: boolean };
}

/**
 * Where the current branch left the default branch, when no base is given.
 *
 * Tries `origin/HEAD`, then the branch `origin/HEAD` names (from the ref, or offline from
 * `git remote show -n origin`), then a local `main`, then `master`, skipping the current branch. With
 * none of those, the base is `HEAD`, so the diff is the uncommitted changes.
 * The fallbacks exist because a bare clone has no `refs/remotes/origin/*`, so worktrees made from
 * one never have `origin/HEAD`.
 */
async function defaultBase(repository: string): Promise<{ revision: string; ref: string; note?: string }> {
	let remoteBranch: string | undefined;
	try {
		remoteBranch = (await git(repository, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
	} catch {
		try {
			const offline = await git(repository, ["remote", "show", "-n", "origin"]);
			const branch = /^\s*HEAD branch:\s*(\S+)\s*$/m.exec(offline)?.[1];
			if (branch && branch !== "(unknown)") remoteBranch = `origin/${branch}`;
		} catch {
			// A repository without origin can still have a local default branch.
		}
	}
	const ownBranch = (await git(repository, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
	for (const candidate of ["origin/HEAD", remoteBranch, ...(remoteBranch ? [] : ["main", "master"])]) {
		if (!candidate || candidate === ownBranch || candidate === `origin/${ownBranch}`) continue;
		if (candidate === "origin/HEAD" && remoteBranch === `origin/${ownBranch}`) continue;
		try {
			await git(repository, ["rev-parse", "--verify", `${candidate}^{commit}`]);
			return { revision: (await git(repository, ["merge-base", "HEAD", candidate])).trim(), ref: candidate };
		} catch {
			// Try the next local or offline ref.
		}
	}
	const branches = (await git(repository, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]))
		.trim()
		.split("\n")
		.filter(Boolean);
	const other = branches.filter((branch) => branch !== ownBranch);
	const onDefault = remoteBranch
		? remoteBranch === `origin/${ownBranch}`
		: ownBranch === "main" || ownBranch === "master";
	const example = other.length === 1 ? `diff ${other[0]}` : "diff <base>";
	const note =
		other.length && !onDefault
			? `no default branch found; this compares against HEAD, so committed changes aren't included. Pass a base, like ${example}, to compare a branch.`
			: undefined;
	return { revision: (await git(repository, ["rev-parse", "HEAD"])).trim(), ref: "HEAD", note };
}

/**
 * Compare from where HEAD and the given base diverged, like `git diff <base>...`, so commits the base gained
 * since the branch left it don't show as changes here.
 */
async function givenBase(
	repository: string,
	base: string,
): Promise<{ revision: string; ref: undefined; note?: string }> {
	const tip = (
		await git(repository, ["rev-parse", "--verify", `${base}^{commit}`]).catch((error: unknown) => {
			if (typeof (error as { code?: unknown }).code !== "number") throw error;
			throw new Error(`${base} isn't a branch or commit in this repository`, { cause: error });
		})
	).trim();
	const revision = (await git(repository, ["merge-base", "HEAD", tip]).catch(() => tip)).trim();
	const note =
		revision === tip
			? undefined
			: `${base} isn't an ancestor of HEAD; this compares from their merge base, ${revision.slice(0, 12)}.`;
	return { revision, ref: undefined, note };
}

/** Resolve the revision and enumerate all paths, including untracked and renamed files. */
export async function readGitChanges(projectRoot: string, base?: string): Promise<GitChanges> {
	const repository = await realpath((await git(projectRoot, ["rev-parse", "--show-toplevel"])).trim());
	const root = await realpath(projectRoot);
	const {
		revision,
		ref: baseRef,
		note: baseNote,
	} = base ? await givenBase(repository, base) : await defaultBase(repository);
	const project = relative(repository, root).replaceAll(sep, "/") || ".";
	const projectPath = (file: string) => {
		const absolute = resolve(repository, file);
		const local = relative(root, absolute).replaceAll(sep, "/");
		return local === ".." || local.startsWith("../") || local.startsWith("/")
			? { outside: true }
			: { path: local, outside: false };
	};
	const [named, untracked, patch] = await Promise.all([
		git(repository, ["diff", ...plainDiff, "--name-status", "-z", "-M", revision, "--"]),
		git(repository, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"]),
		git(repository, ["diff", ...plainDiff, "-U0", "-M", revision, "--", ...types]),
	]);
	const names = named.split("\0");
	const files: GitFile[] = [];
	for (let index = 0; index < names.length && names[index];) {
		const status = names[index++];
		const old = path(names[index++] ?? "");
		if (status.startsWith("R"))
			files.push({ path: path(names[index++] ?? ""), oldPath: old, status: "renamed", hunks: [] });
		else files.push({ path: old, status: status === "A" ? "added" : status === "D" ? "deleted" : "edited", hunks: [] });
	}
	const tracked = new Set(files.map((file) => file.path));
	for (const file of untracked.split("\0")) {
		if (file && !tracked.has(file)) files.push({ path: path(file), status: "untracked", hunks: [] });
	}
	let current: GitFile | undefined;
	for (const line of patch.split("\n")) {
		if (line.startsWith("+++ b/") || line.startsWith('+++ "b/'))
			current = files.find((file) => file.path === patchPath(line.slice(4)));
		else if (line.startsWith("+++ /dev/null")) current = undefined;
		else if (line.startsWith("@@ ")) {
			const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
			if (match && current)
				current.hunks.push({
					oldStart: +match[1],
					oldCount: +(match[2] ?? 1),
					newStart: +match[3],
					newCount: +(match[4] ?? 1),
				});
		}
	}
	const readBase = async (file: string) => {
		try {
			return await git(repository, ["show", `${revision}:${file}`]);
		} catch (error) {
			// Git exiting with an error means the base doesn't have the file. A Git that was stopped, overflowed its
			// output or never ran isn't an answer of absence.
			if (typeof (error as { code?: unknown }).code === "number") return undefined;
			throw error;
		}
	};
	const baseTexts = new Map<string, Promise<string | undefined>>();
	return {
		repository,
		base: revision,
		baseRef,
		baseNote,
		project,
		files,
		projectPath,
		baseText(file) {
			let text = baseTexts.get(file);
			if (!text) baseTexts.set(file, (text = readBase(file)));
			return text;
		},
		async grep(wanted) {
			const found = new Map<string, Set<number>>();
			if (!wanted.length) return found;
			try {
				const words = [...new Set(wanted)].flatMap((name) => ["-e", name]);
				// One search stands for up to 30, so it may write as much as they would.
				const args = ["grep", "-n", "-z", "-F", "-w", "--untracked", ...words, "--", ...types];
				const output = await git(repository, args, 256 * 1024 * 1024);
				for (const entry of output.split("\n")) {
					const [file, line] = entry.split("\0", 2);
					if (!file || !line) continue;
					const lines = found.get(path(file)) ?? new Set();
					found.set(file, lines.add(Number(line)));
				}
				return found;
			} catch (error) {
				// git grep exits 1 when nothing matches; anything else is a failure, not an answer of none.
				if ((error as { code?: unknown }).code === 1) return found;
				throw error;
			}
		},
	};
}
