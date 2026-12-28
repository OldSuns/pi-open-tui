import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { emptyGitStatus, readGitStatus } from "../extensions/open-tui/git.ts";
import { gitRepository, refreshRepository } from "./fixtures/git.ts";

test("unborn, literal (detached) branch, detached worktree and shared stash", async (t) => {
	const { cwd, git, commit } = gitRepository(t, "(detached)");
	assert.deepEqual(await readGitStatus(cwd), emptyGitStatus());
	const file = join(cwd, "file");
	writeFileSync(file, "initial\n");
	commit();
	git("tag", "(detached)");
	assert.deepEqual(await readGitStatus(cwd), { ...emptyGitStatus(), branch: "(detached)" });
	for (const text of ["first", "second"]) {
		writeFileSync(file, text);
		git("stash", "push", "-m", "123 is not the stash count");
	}
	assert.equal((await readGitStatus(cwd, { readCounts: false })).stashed, 0);
	const worktree = join(cwd, "linked");
	git("worktree", "add", "-q", "--detach", worktree, "HEAD");
	assert.deepEqual(await readGitStatus(worktree), {
		...emptyGitStatus(), stashed: 2, commit: { oid: null, detached: true, tag: null },
	});
	git("checkout", "-b", "main\u3000");
	assert.equal((await readGitStatus(cwd)).branch, undefined);
});

test("nested directory reports divergence and a deleted upstream", async (t) => {
	const { cwd, git, commit } = refreshRepository(t);
	const nested = join(cwd, "packages", "app");
	mkdirSync(nested, { recursive: true });
	git("checkout", "-b", "upstream");
	commit();
	git("checkout", "main");
	git("branch", "--set-upstream-to=upstream");
	commit();
	commit();
	const base = { ...emptyGitStatus(), branch: "main" };
	assert.deepEqual(await readGitStatus(nested), { ...base, ahead: 2, behind: 1 });
	git("branch", "-D", "upstream");
	assert.deepEqual(await readGitStatus(nested), base);
});

test("MM, RM, RD, copy, special filenames, deletions, and one-character untracked path", async (t) => {
	const { cwd, git, commit } = gitRepository(t);
	const write = (name: string, value = name) => writeFileSync(join(cwd, name), value + "\n");
	for (const file of ["a", "b", "c", "d", "e"]) write(file);
	const copyBody = "unique copy payload\n".repeat(4);
	write("orig file", copyBody);
	commit();
	git("config", "status.renames", "copies");
	write("a", "staged");
	git("add", "a");
	write("a", "modified");
	git("mv", "b", "renamed");
	write("renamed", "changed");
	git("mv", "c", "removed");
	rmSync(join(cwd, "removed"));
	git("rm", "d");
	rmSync(join(cwd, "e"));
	write("orig file", copyBody + "extra");
	write("copied file", copyBody);
	git("add", "orig file", "copied file");
	write("x");
	const lines = git("status", "--porcelain=v1").split("\n");
	for (const entry of ["MM a", "RM b -> renamed", "RD c -> removed", 'C  "orig file" -> "copied file"', "?? x"]) {
		assert.ok(lines.includes(entry), entry);
	}
	assert.deepEqual(await readGitStatus(cwd), {
		...emptyGitStatus(), branch: "main", staged: 3, modified: 2, renamed: 2, deleted: 3, untracked: 1,
	});
});

test("unmerged AA, DD and UU count only as conflicts", async (t) => {
	const { cwd, git } = refreshRepository(t);
	const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: "conflict\n", encoding: "utf8" }).trim();
	const entries = { AA: [2, 3], DD: [1], UU: [1, 2, 3] };
	const input = Object.entries(entries).flatMap(([name, stages]) =>
		stages.map((stage) => `100644 ${oid} ${stage}\t${name}\n`)).join("");
	execFileSync("git", ["update-index", "--index-info"], { cwd, input });
	assert.equal(git("status", "--porcelain=v1"), "AA AA\nDD DD\nUU UU\n");
	assert.deepEqual(await readGitStatus(cwd), { ...emptyGitStatus(), branch: "main", conflicted: 3 });
});
