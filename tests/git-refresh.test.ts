import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { emptyGitStatus, type GitStatus } from "../extensions/open-tui/git.ts";
import { GitStatusRefresher } from "../extensions/open-tui/git-refresh.ts";
import { refreshRepository } from "./fixtures/git.ts";
import { preserveEnvironment, temporaryDirectory } from "./fixtures/test-helpers.ts";

const options = { readCommit: true, readTag: true, readCounts: true };

function observe(t: TestContext) {
	const updates: GitStatus[] = [];
	const refresher = new GitStatusRefresher((status) => updates.push(status), 50);
	t.after(() => refresher.reset());
	const wait = async (ready: () => boolean) => {
		const deadline = performance.now() + 10_000;
		while (!ready()) {
			assert.ok(performance.now() < deadline, JSON.stringify(updates));
			await delay(5);
		}
	};
	return { refresher, updates, wait };
}

test("continuous tool activity publishes updates and retains the final change", async (t) => {
	const { cwd, commit } = refreshRepository(t);
	const { refresher, updates, wait } = observe(t);
	writeFileSync(join(cwd, "tracked"), "before");
	commit();
	writeFileSync(join(cwd, "tracked"), "after");
	let files = 0;
	const tick = () => {
		writeFileSync(join(cwd, `file-${++files}`), "new");
		refresher.request(cwd, options);
	};
	const timer = setInterval(tick, 10);
	try { await wait(() => updates.length >= 2); } finally { clearInterval(timer); }
	tick();
	await wait(() => updates.at(-1)?.untracked === files);
	assert.equal(updates.at(-1)?.modified, 1);
});

test("same-branch commit clears cached counts and stops polling", async (t) => {
	const { cwd, commit } = refreshRepository(t);
	const { refresher, updates, wait } = observe(t);
	writeFileSync(join(cwd, "tracked"), "before");
	commit();
	writeFileSync(join(cwd, "tracked"), "after");
	writeFileSync(join(cwd, "extra"), "new");
	refresher.request(cwd, options);
	await wait(() => updates.length === 1);
	assert.equal(updates[0].modified, 1);
	assert.equal(updates[0].untracked, 1);
	commit();
	refresher.request(cwd, options);
	await wait(() => updates.length === 2);
	await delay(120);
	assert.equal(updates.length, 2);
	assert.deepEqual(updates[1], { ...emptyGitStatus(), branch: "main" });
});

for (const flush of [false, true]) {
	test(`in-flight requests coalesce into one serial trailing read (flush=${flush})`, async (t) => {
		const { cwd } = refreshRepository(t);
		const trace = join(temporaryDirectory(t, "git-trace-"), "events.jsonl");
		preserveEnvironment(t, ["GIT_TRACE2_EVENT"]);
		process.env.GIT_TRACE2_EVENT = trace;
		const { refresher, updates, wait } = observe(t);
		refresher.request(cwd, options);
		writeFileSync(join(cwd, "new"), "during read");
		for (let i = 0; i < 20; i++) refresher.request(cwd, options, !flush);
		if (flush) refresher.flush();
		await wait(() => updates.length >= 2);
		refresher.flush();
		await delay(120);
		assert.equal(updates.length, 2);
		assert.equal(updates[1].untracked, 1);
		const events = readFileSync(trace, "utf8").trim().split("\n").map((line) =>
			JSON.parse(line) as { event: string; sid: string; argv?: string[] });
		const queries = events.filter((e) => e.event === "start" && e.argv?.[1] === "status");
		assert.equal(queries.length, 2);
		assert.deepEqual(events.filter((e) => queries.some((q) => q.sid === e.sid) && ["start", "exit"].includes(e.event))
			.map((e) => e.event), ["start", "exit", "start", "exit"]);
	});
}

test("reset discards pending and in-flight work, snapshots options, and recovers after failure", async (t) => {
	const { cwd } = refreshRepository(t);
	const previous = refreshRepository(t, "previous");
	const { refresher, updates, wait } = observe(t);
	writeFileSync(join(cwd, "untracked"), "new");
	refresher.request(previous.cwd, options);
	refresher.request(previous.cwd, options);
	refresher.reset();
	const branchOnly = { readCounts: false };
	refresher.request(cwd, branchOnly, true);
	branchOnly.readCounts = true;
	await wait(() => updates.length > 0);
	refresher.request(cwd, options);
	refresher.reset();
	refresher.flush();
	await delay(120);
	assert.deepEqual(updates, [{ ...emptyGitStatus(), branch: "main" }]);
	refresher.request(temporaryDirectory(t, "non-repository-"), options, true);
	await wait(() => updates.length >= 2);
	assert.deepEqual(updates[1], emptyGitStatus());
	refresher.request(cwd, options, true);
	await wait(() => updates.length >= 3);
	assert.equal(updates[2].untracked, 1);
});

test("detached commit refreshes hash and drops the former exact tag", async (t) => {
	const { cwd, git, commit } = refreshRepository(t);
	const { refresher, updates, wait } = observe(t);
	git("tag", "before");
	git("checkout", "--detach");
	for (const tag of ["before", null]) {
		if (!tag) commit();
		refresher.request(cwd, options);
		await wait(() => updates.length >= (tag ? 1 : 2));
		assert.deepEqual(updates.at(-1)?.commit, { detached: true, tag, oid: git("rev-parse", "HEAD").trim() });
	}
});
