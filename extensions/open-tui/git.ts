import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 2000;

export interface GitCommitInfo {
	oid: string | null;
	detached: boolean;
	tag: string | null;
}

export interface GitStatus {
	branch: string | undefined;
	ahead: number;
	behind: number;
	modified: number;
	untracked: number;
	staged: number;
	stashed: number;
	conflicted: number;
	renamed: number;
	deleted: number;
	commit: GitCommitInfo | null;
}

export function emptyGitStatus(): GitStatus {
	return {
		branch: undefined,
		ahead: 0,
		behind: 0,
		modified: 0,
		untracked: 0,
		staged: 0,
		stashed: 0,
		conflicted: 0,
		renamed: 0,
		deleted: 0,
		commit: null,
	};
}

async function gitExec(args: string[], cwd: string, maxBuffer = 1024 * 1024): Promise<{ stdout: string | null; fallback?: boolean }> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			timeout: GIT_TIMEOUT_MS,
			maxBuffer,
		});
		return { stdout };
	} catch (error) {
		const err = error as NodeJS.ErrnoException & { stderr?: string };
		const fallback = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
			|| (typeof err.stderr === "string" && /unknown option|porcelain|show-stash/i.test(err.stderr));
		return { stdout: null, fallback };
	}
}

function parsePorcelainV1(stdout: string, readCounts: boolean): GitStatus {
	const status = emptyGitStatus();
	for (const line of stdout.split("\n")) {
		if (line.startsWith("## ")) {
			const branchPart = line.slice(3);
			if (branchPart.startsWith("HEAD (no branch)")) {
				status.commit = { oid: null, detached: true, tag: null };
			} else {
				const branchMatch = branchPart.match(/^(\S+?)(?:\.\.\.(\S+))?(?:\s+\[(.*)\])?$/);
				if (branchMatch) {
					status.branch = branchMatch[1];
					const ahead = branchMatch[3]?.match(/\bahead (\d+)\b/);
					const behind = branchMatch[3]?.match(/\bbehind (\d+)\b/);
					if (ahead) status.ahead = parseInt(ahead[1]!, 10);
					if (behind) status.behind = parseInt(behind[1]!, 10);
				}
			}
			continue;
		}
		if (!readCounts || line.length < 3) continue;
		const x = line[0]!;
		const y = line[1]!;
		if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) status.conflicted++;
		else if (x === "?" && y === "?") status.untracked++;
		else if (x === "R") {
			status.renamed++;
			if (y === "M") status.modified++;
			else if (y === "D") status.deleted++;
		} else if (x === "D" || y === "D") status.deleted++;
		else {
			if (x !== " " && x !== "?") status.staged++;
			if (y === "M") status.modified++;
		}
	}
	return status;
}

export async function readGitStatus(
	cwd: string,
	options: { readCommit?: boolean; readTag?: boolean; readCounts?: boolean } = {},
): Promise<GitStatus> {
	const readCounts = options.readCounts !== false;
	const v2Args = ["status", "--porcelain=v2", "--branch", ...(readCounts ? ["--show-stash"] : ["-uno"])];
	const v2 = await gitExec(v2Args, cwd, 4 * 1024 * 1024);

	let fallbackToV1 = v2.fallback === true;
	if (v2.stdout !== null) {
		const status = emptyGitStatus();
		let oid: string | null = null;
		let unborn = false;
		let detachedHead = false;
		for (const rawLine of v2.stdout.split("\n")) {
			const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			if (line.startsWith("# ")) {
				if (line.startsWith("# branch.oid ")) {
					const value = line.slice(13);
					if (value === "(initial)") unborn = true;
					else if (value) oid = value;
				} else if (line.startsWith("# branch.head ")) {
					const head = line.slice(14);
					if (head === "(detached)") {
						detachedHead = true;
					} else if (/\s/.test(head)) {
						fallbackToV1 = true;
						break;
					} else if (head && !unborn) {
						status.branch = head;
					}
				} else if (line.startsWith("# branch.upstream ")) {
					if (/\s/.test(line.slice(18))) {
						fallbackToV1 = true;
						break;
					}
				} else if (line.startsWith("# branch.ab ")) {
					const ab = line.slice(12).match(/^\+(\d+) -(\d+)/);
					if (ab) {
						status.ahead = parseInt(ab[1]!, 10);
						status.behind = parseInt(ab[2]!, 10);
					}
				} else if (readCounts && line.startsWith("# stash ")) {
					const count = parseInt(line.slice(8), 10);
					if (Number.isFinite(count) && count > 0) status.stashed = count;
				}
				continue;
			}
			if (!readCounts || line.length < 3) continue;
			const kind = line[0]!;
			if (kind === "?") {
				status.untracked++;
			} else if (kind === "u") {
				status.conflicted++;
			} else if (kind === "1" || kind === "2") {
				const x = line[2]!;
				const y = line[3]!;
				if (kind === "2" && x === "R") {
					status.renamed++;
					if (y === "M") status.modified++;
					else if (y === "D") status.deleted++;
				} else if (x === "D" || y === "D") {
					status.deleted++;
				} else {
					if (x !== ".") status.staged++;
					if (y === "M") status.modified++;
				}
			}
		}
		if (!fallbackToV1) {
			if (detachedHead) {
				// --short may add "heads/" when a tag shares the literal branch name.
				const sym = await gitExec(["symbolic-ref", "-q", "HEAD"], cwd);
				const ref = sym.stdout?.replace(/\r?\n$/, "");
				if (ref) {
					if (!unborn) status.branch = ref.replace(/^refs\/heads\//, "");
				} else {
					status.commit = { oid: options.readCommit ? oid : null, detached: true, tag: null };
					if (options.readCommit && options.readTag) {
						const tag = await gitExec(["describe", "--tags", "--exact-match", "HEAD"], cwd);
						if (tag.stdout) status.commit.tag = tag.stdout.trim();
					}
				}
			}
			return status;
		}
	}

	if (!fallbackToV1) return emptyGitStatus();
	const v1 = await gitExec(["status", "--porcelain=v1", "--branch"], cwd);
	if (v1.stdout === null) return emptyGitStatus();
	const status = parsePorcelainV1(v1.stdout, readCounts);
	if (readCounts) {
		const stash = await gitExec(["stash", "list", "--format=%H"], cwd);
		if (stash.stdout !== null) {
			status.stashed = stash.stdout.split("\n").filter((line) => line.trim() !== "").length;
		}
	}
	if (options.readCommit && status.commit?.detached) {
		const rev = await gitExec(["rev-parse", "HEAD"], cwd);
		if (rev.stdout) status.commit.oid = rev.stdout.trim();
		if (options.readTag) {
			const tag = await gitExec(["describe", "--tags", "--exact-match", "HEAD"], cwd);
			if (tag.stdout) status.commit.tag = tag.stdout.trim();
		}
	}
	return status;
}
