import assert from "node:assert/strict";
import test from "node:test";
import {
	buildGroupSummary, formatElapsedCompact, partitionTranscript, selectLiveWindow, summarizeGroupCounts,
	type PartitionOptions, type TranscriptItemSnapshot, type TranscriptSegment,
} from "../extensions/open-tui/tool-group-model.ts";
import { assistant, tool } from "./fixtures/tool-group.ts";

const idle: PartitionOptions = { isAgentWorking: false, toolsExpanded: false, expandedGroups: new WeakSet() };
const working = { ...idle, isAgentWorking: true };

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
	const members = [assistant({ hasHiddenThinking: true }), first, assistant(), assistant({ hasHiddenThinking: true, isStreaming: true }), last];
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
		assistant({ hasErrorStop: true }), { kind: "other", ref: {} }, tool("read", { hasImages: true }),
		tool("edit", { expanded: true }), tool("write", { managed: false }),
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

test("unfinished calls stay live across boundaries and manual expansion survives settlement", () => {
	const first = tool();
	const text = assistant({ hasVisibleText: true });
	const options = { ...idle, expandedGroups: new WeakSet([first.ref]) };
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

test("live windows prioritize running tools, then queued calls and recent completions", () => {
	const done = [tool(), tool(), tool(), tool()];
	const pending = tool("bash", { hasResult: false });
	const queue = Array.from({ length: 5 }, () => tool("bash", { executionStarted: false, hasResult: false }));
	const running = Array.from({ length: 6 }, () => tool("bash", { isPartial: true }));
	for (const [items, visible, hiddenEarlier, hiddenRunning, hiddenQueued] of [
		[done, done.slice(1), 1, 0, 0],
		[[pending, ...done, running[0]], [pending, done[3], running[0]], 3, 0, 0],
		[[tool(), running[0], ...queue], [running[0], queue[0], queue[1]], 1, 0, 3],
		[[...queue, ...running, tool()], running.slice(1), 1, 1, 5],
	] as const) assert.deepEqual(selectLiveWindow(items), { visible, hiddenEarlier, hiddenRunning, hiddenQueued });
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
	assert.deepEqual([counts.failed, counts.warnings], [2, 1]);
	assert.equal(buildGroupSummary([tool("read")]).compactHeadline, "1 call");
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
	assert.deepEqual([summary.headline, summary.failedCount, summary.diffAdded, summary.diffRemoved], ["3 edits", 1, 5, 4]);
	const invalid = summarizeGroupCounts([
		tool("write", { diffAdded: 99, diffRemoved: 0 }),
		tool("edit", { diffAdded: 5 }), tool("edit", { diffAdded: -1, diffRemoved: 2 }),
		tool("edit", { diffAdded: 4, diffRemoved: NaN }), tool("edit", { generic: true, diffAdded: 9, diffRemoved: 1 }),
	]);
	assert.deepEqual([invalid.hasDiff, invalid.diffAdded, invalid.diffRemoved], [false, 0, 0]);
});

test("compact durations switch units at one second and one minute", () => {
	assert.deepEqual([12.6, 1000, 4240, 60_000, 135_900].map(formatElapsedCompact), ["13ms", "1.0s", "4.2s", "1m 0s", "2m 15s"]);
});
