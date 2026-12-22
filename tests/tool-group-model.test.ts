import assert from "node:assert/strict";
import test from "node:test";
import {
	buildGroupSummary,
	formatElapsedCompact,
	partitionTranscript,
	selectLiveWindow,
	summarizeGroupCounts,
	type PartitionOptions,
	type TranscriptItemSnapshot,
	type TranscriptSegment,
} from "../extensions/open-tui/tool-group-model.ts";
import { assistant, tool } from "./fixtures/tool-group.ts";

const idle: PartitionOptions = { isAgentWorking: false, toolsExpanded: false, expandedGroups: new WeakSet() };
const working = { ...idle, isAgentWorking: true };

function expandedAt(anchor: TranscriptItemSnapshot, ...members: TranscriptItemSnapshot[]): PartitionOptions {
	return {
		...idle, expandedGroups: new WeakSet([anchor.ref]),
		expandedMembers: new WeakSet(members.map(({ ref }) => ref)),
	};
}

function group(segment: TranscriptSegment) {
	assert.equal(segment.kind, "group");
	return segment;
}

function passthrough(...items: TranscriptItemSnapshot[]) {
	return items.map(({ ref }) => ({ kind: "passthrough", ref }));
}

test("empty and streaming assistants bridge tools, but trailing thinking stays outside", () => {
	const first = tool();
	const last = tool("bash", { isPartial: true });
	const members = [
		assistant({ hasHiddenThinking: true }), first, assistant(),
		assistant({ hasHiddenThinking: true, isStreaming: true }), last,
	];
	const trailing = assistant({ hasHiddenThinking: true });
	const [segment, ...rest] = partitionTranscript([...members, trailing], working);
	const run = group(segment);
	assert.equal(run.key, first.ref);
	assert.equal(run.state, "live");
	assert.deepEqual(run.members, members.map(({ ref }) => ref));
	assert.deepEqual(run.tools, [first, last]);
	assert.equal(run.hiddenThinkingCount, 2);
	assert.deepEqual(rest, passthrough(trailing));
});

test("visible messages, unknown components, images, and native or expanded tools break groups", () => {
	const boundaries: TranscriptItemSnapshot[] = [
		assistant({ hasVisibleText: true, hasHiddenThinking: true }),
		assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: true }),
		assistant({ hasErrorStop: true }),
		{ kind: "other", ref: {} },
		tool("read", { hasImages: true }),
		tool("edit", { expanded: true }),
		tool("write", { managed: false }),
	];
	const hidden = assistant({ hasHiddenThinking: true });
	const last = tool();
	for (const boundary of boundaries) {
		const segments = partitionTranscript([tool(), hidden, boundary, last], working);
		assert.equal(group(segments[0]).state, "folded");
		assert.deepEqual(segments.slice(1, -1), passthrough(hidden, boundary));
		assert.equal(group(segments.at(-1)!).key, last.ref);
	}
});

test("a completed call stays live between requests until visible text or settlement", () => {
	const call = tool();
	const thought = assistant({ hasHiddenThinking: true, isStreaming: true });
	const [segment, ...rest] = partitionTranscript([call, thought], working);
	assert.equal(group(segment).state, "live");
	assert.deepEqual(rest, passthrough(thought));
	const text = assistant({ isStreaming: true, hasVisibleText: true });
	assert.equal(group(partitionTranscript([call, text], working)[0]).state, "folded");
	assert.equal(group(partitionTranscript([call], idle)[0]).settled, true);
});

test("unfinished calls stay live across boundaries and manual expansion survives settlement", () => {
	const first = tool();
	const text = assistant({ hasVisibleText: true });
	const options = expandedAt(first);
	for (const call of [tool("bash", { isPartial: true }), tool("bash", { hasResult: false })]) {
		const items = [first, call, text];
		assert.equal(group(partitionTranscript(items, idle)[0]).state, "live");
		const expanded = group(partitionTranscript(items, options)[0]);
		assert.equal(expanded.state, "expanded");
		assert.equal(expanded.settled, false);
	}
	const finished = group(partitionTranscript([first, tool(), text], options)[0]);
	assert.equal(finished.state, "expanded");
	assert.equal(finished.settled, true);
});

test("only pending calls from the active turn can join a live group", () => {
	const pending = { isPartial: true, hasResult: false, executionStarted: false };
	const orphan = tool("bash", pending);
	const boundary = { kind: "other" as const, ref: {} };
	const fresh = tool("read", pending);
	assert.deepEqual(partitionTranscript([orphan], idle), passthrough(orphan));
	const segments = partitionTranscript([orphan, boundary, fresh], working);
	assert.deepEqual(segments.slice(0, 2), passthrough(orphan, boundary));
	assert.equal(group(segments[2]).state, "live");
	const stale = tool("bash", { ...pending, inCurrentRun: false });
	assert.deepEqual(partitionTranscript([stale], working), passthrough(stale));
});

test("a trailing expansion includes earlier native details until the group folds", () => {
	const first = tool("read", { expanded: true });
	const thought = assistant({ hasHiddenThinking: true });
	const last = tool("bash");
	const items = [first, thought, last];
	const merged = group(partitionTranscript(items, expandedAt(last))[0]);
	assert.equal(merged.key, first.ref);
	assert.equal(merged.state, "expanded");
	assert.deepEqual(merged.members, items.map(({ ref }) => ref));
	const [released, folded] = partitionTranscript(items, idle);
	assert.deepEqual([released], passthrough(first));
	assert.deepEqual(group(folded).tools, [last]);
});

test("local thinking folds with tools while global thinking needs expanded membership", () => {
	const local = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: false });
	const global = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: true });
	const first = tool(), last = tool("bash");
	const items = [local, first, global, last];
	const split = partitionTranscript(items, expandedAt(last, last));
	assert.deepEqual(group(split[0]).members, [local.ref, first.ref]);
	assert.equal(group(split[0]).state, "folded");
	assert.deepEqual([split[1]], passthrough(global));
	assert.equal(group(split[2]).state, "expanded");
	const merged = group(partitionTranscript(items, expandedAt(first, ...items))[0]);
	assert.deepEqual(merged.members, items.map(({ ref }) => ref));
	assert.deepEqual(partitionTranscript(items, { ...working, toolsExpanded: true }), passthrough(...items));
});

test("live windows keep the newest completions and preserve transcript order", () => {
	const done = [tool(), tool(), tool(), tool()];
	assert.deepEqual(selectLiveWindow(done), { visible: done.slice(1), hiddenEarlier: 1, hiddenRunning: 0, hiddenQueued: 0 });
	const pending = tool("bash", { hasResult: false });
	const partial = tool("bash", { isPartial: true });
	assert.deepEqual(selectLiveWindow([pending, ...done, partial]), {
		visible: [pending, done[3], partial], hiddenEarlier: 3, hiddenRunning: 0, hiddenQueued: 0,
	});
});

test("running calls take priority over the front of the queue and expand the window to five", () => {
	const queue = Array.from({ length: 5 }, () => tool("bash", { executionStarted: false, hasResult: false }));
	const running = Array.from({ length: 6 }, () => tool("bash", { isPartial: true }));
	assert.deepEqual(selectLiveWindow([tool(), running[0], ...queue]), {
		visible: [running[0], queue[0], queue[1]], hiddenEarlier: 1, hiddenRunning: 0, hiddenQueued: 3,
	});
	assert.deepEqual(selectLiveWindow([...queue, ...running, tool()]), {
		visible: running.slice(1), hiddenEarlier: 1, hiddenRunning: 1, hiddenQueued: 5,
	});
});

test("completed failures and warnings count once per tool, with outer errors taking precedence", () => {
	const calls = [
		tool("bash", { isError: true }),
		tool("codemode", { isError: true, isCancelled: true, hasNestedFailure: true }),
		tool("codemode", { isCancelled: true, hasNestedFailure: true }),
		tool("codemode", { isPartial: true, hasNestedFailure: true }),
	];
	assert.deepEqual(group(partitionTranscript(calls, idle)[0]).tools, calls);
	const counts = summarizeGroupCounts(calls);
	assert.equal(counts.failed, 2);
	assert.equal(counts.warnings, 1);
	assert.equal(buildGroupSummary([tool("write", { isError: true })]).headline, "1 write");
	assert.equal(buildGroupSummary([tool("read", { isError: true })]).headline, "1 read");
	assert.equal(buildGroupSummary([tool("read"), tool("grep", { isError: true })]).headline, "Worked");
});

test("single-kind summaries use natural headlines and a compact fallback", () => {
	for (const [name, singular, plural] of [
		["read", "Read 1 file", "Read 2 files"],
		["bash", "Ran 1 command", "Ran 2 commands"],
		["edit", "Edited 1 file", "Edited 2 files"],
		["write", "Wrote 1 file", "Wrote 2 files"],
		["codemode", "Ran 1 script", "Ran 2 scripts"],
	]) {
		const one = buildGroupSummary([tool(name)]);
		assert.equal(one.headline, singular);
		assert.equal(one.compactHeadline, "1 call");
		assert.deepEqual(one.details, []);
		assert.equal(buildGroupSummary([tool(name), tool(name)]).headline, plural);
	}
});

test("exploration and mixed summaries distinguish built-ins, FFF searches and same-name extensions", () => {
	const searches = [tool("ls"), tool("grep"), tool("find"),
		tool("fff", { generic: true, fffKind: "find" }), tool("fff", { generic: true, fffKind: "grep" })];
	assert.deepEqual(buildGroupSummary(searches).details, ["5 searches"]);
	const explored = buildGroupSummary([tool(), ...searches]);
	assert.equal(explored.headline, "Explored");
	assert.deepEqual(explored.details, ["1 read", "5 searches"]);
	const mixed = buildGroupSummary([
		tool("read", { generic: true }), tool("powershell"), tool("tool_search"), tool("codemode"), tool("edit"),
		tool("write"), tool(), tool("bash", { detail: "ls" }), tool("find"),
	]);
	assert.equal(mixed.headline, "Worked");
	assert.equal(mixed.compactHeadline, "9 calls");
	assert.deepEqual(mixed.details, ["1 read", "1 search", "2 shells", "1 edit", "1 write", "1 script", "1 tool search", "1 tool"]);
});

test("only successful built-in edits with valid diff counts contribute to totals", () => {
	const summary = buildGroupSummary([
		tool("edit", { diffAdded: 3, diffRemoved: 0 }),
		tool("edit", { diffAdded: 2, diffRemoved: 4 }),
		tool("edit", { isError: true, diffAdded: 10, diffRemoved: 2 }),
	]);
	assert.equal(summary.headline, "3 edits");
	assert.equal(summary.failedCount, 1);
	assert.equal(summary.diffAdded, 5);
	assert.equal(summary.diffRemoved, 4);
	const invalid = summarizeGroupCounts([
		tool("write", { diffAdded: 99, diffRemoved: 0 }),
		tool("edit", { diffAdded: 5 }), tool("edit", { diffAdded: -1, diffRemoved: 2 }),
		tool("edit", { diffAdded: 4, diffRemoved: NaN }), tool("edit", { generic: true, diffAdded: 9, diffRemoved: 1 }),
	]);
	assert.equal(invalid.hasDiff, false);
	assert.equal(invalid.diffAdded, 0);
	assert.equal(invalid.diffRemoved, 0);
});

test("compact durations switch units at one second and one minute", () => {
	assert.equal(formatElapsedCompact(12.6), "13ms");
	assert.equal(formatElapsedCompact(1000), "1.0s");
	assert.equal(formatElapsedCompact(4240), "4.2s");
	assert.equal(formatElapsedCompact(60_000), "1m 0s");
	assert.equal(formatElapsedCompact(135_900), "2m 15s");
});
