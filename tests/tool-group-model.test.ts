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

test("absorbs only assistants leading to a tool, including empty messages with thinking off", () => {
	const before = assistant({ hasHiddenThinking: true });
	const first = tool();
	const between = assistant({ hasHiddenThinking: true });
	const empty = assistant();
	const last = tool("bash");
	const trailing = assistant({ hasHiddenThinking: true });
	const items = [before, first, between, empty, last, trailing];
	const segments = partitionTranscript(items, idle);
	assert.equal(segments.length, 2);
	const run = group(segments[0]);
	assert.equal(run.key, first.ref);
	assert.deepEqual(run.members, [before.ref, first.ref, between.ref, empty.ref, last.ref]);
	assert.deepEqual(run.tools, [first, last]);
	assert.equal(run.hiddenThinkingCount, 2);
	assert.deepEqual(segments[1], { kind: "passthrough", ref: trailing.ref });
	assert.deepEqual(partitionTranscript([before, empty], idle), [
		{ kind: "passthrough", ref: before.ref },
		{ kind: "passthrough", ref: empty.ref },
	]);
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
	const first = tool();
	const hidden = assistant({ hasHiddenThinking: true });
	const last = tool();
	for (const boundary of boundaries) {
		const segments = partitionTranscript([first, hidden, boundary, last], working);
		assert.equal(segments.length, 4);
		assert.equal(group(segments[0]).state, "folded");
		assert.deepEqual(segments[1], { kind: "passthrough", ref: hidden.ref });
		assert.deepEqual(segments[2], { kind: "passthrough", ref: boundary.ref });
		assert.equal(group(segments[3]).key, last.ref);
	}
});

test("one completed call stays live between requests until visible text or settlement", () => {
	const call = tool();
	for (const tail of [[], [assistant()], [assistant({ hasHiddenThinking: true })],
		[assistant({ hasHiddenThinking: true, isStreaming: true })]]) {
		const segments = partitionTranscript([call, ...tail], working);
		assert.equal(group(segments[0]).state, "live");
		assert.equal(group(segments[0]).settled, false);
		assert.deepEqual(segments.slice(1), tail.map(({ ref }) => ({ kind: "passthrough", ref })));
	}
	const text = assistant({ isStreaming: true, hasVisibleText: true });
	assert.equal(group(partitionTranscript([call, text], working)[0]).state, "folded");
	const finished = group(partitionTranscript([call], idle)[0]);
	assert.equal(finished.state, "folded");
	assert.equal(finished.settled, true);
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

test("clicking an individual tool inside a manually expanded group keeps siblings expanded", () => {
	const before = assistant({ hasHiddenThinking: true });
	const first = tool("read", { expanded: true });
	const second = tool("grep");
	const third = tool("bash", { expanded: true });
	const expanded = expandedAt(first);

	const segments = partitionTranscript([before, first, second, third], expanded);
	assert.equal(segments.length, 1);
	const run = group(segments[0]);
	assert.equal(run.state, "expanded");
	assert.equal(run.key, first.ref);
	assert.deepEqual(run.tools, [first, second, third]);

	// Re-folding releases still-expanded tools so nothing expanded is hidden.
	const collapsed = partitionTranscript([before, first, second, third], idle);
	assert.deepEqual(collapsed.map((s) => s.kind), ["passthrough", "passthrough", "group", "passthrough"]);
	assert.equal(group(collapsed[2]).key, second.ref);
});

test("multi-turn streaming assistant bridges adjacent tool calls without splitting or folding", () => {
	const a1 = assistant({ hasHiddenThinking: true });
	const t1 = tool("read");
	const a2 = assistant({ hasHiddenThinking: true, isStreaming: true });
	const t2 = tool("bash", { isPartial: true, hasResult: false });

	const segments = partitionTranscript([a1, t1, a2, t2], working);
	assert.equal(segments.length, 1);
	const run = group(segments[0]);
	assert.equal(run.key, t1.ref);
	assert.equal(run.state, "live");
	assert.equal(run.settled, false);
	assert.deepEqual(run.tools, [t1, t2]);
	assert.deepEqual(run.members, [a1.ref, t1.ref, a2.ref, t2.ref]);
});

test("orphaned pending tools stay passthrough in idle sessions and when a later turn starts", () => {
	const orphaned = tool("bash", { isPartial: true, hasResult: false, executionStarted: false });
	assert.deepEqual(partitionTranscript([orphaned], idle), [{ kind: "passthrough", ref: orphaned.ref }]);

	// Even after a new turn starts (isAgentWorking=true), an earlier orphaned tool before a boundary stays passthrough.
	const userBoundary: TranscriptItemSnapshot = { kind: "other", ref: { role: "user" } };
	const fresh = tool("read", { isPartial: true, hasResult: false, executionStarted: false });
	const segments = partitionTranscript([orphaned, userBoundary, fresh], working);
	assert.deepEqual(segments.slice(0, 2), [
		{ kind: "passthrough", ref: orphaned.ref },
		{ kind: "passthrough", ref: userBoundary.ref },
	]);
	assert.equal(group(segments[2]).state, "live");
	assert.equal(group(segments[2]).key, fresh.ref);

	// Explicit inCurrentRun=false keeps an orphaned tail tool passthrough even without an intervening boundary.
	const staleTail = tool("bash", { isPartial: true, hasResult: false, executionStarted: false, inCurrentRun: false });
	assert.deepEqual(partitionTranscript([staleTail], working), [{ kind: "passthrough", ref: staleTail.ref }]);
});

test("failed, cancelled, and nested-failure calls stay grouped with mutually exclusive summary counts", () => {
	const before = tool("read");
	const failedBash = tool("bash", { isError: true });
	const failedCodemode = tool("codemode", { isError: true, isCancelled: true, hasNestedFailure: true });
	const warnedCodemode = tool("codemode", { isCancelled: true, hasNestedFailure: true });
	const runningCodemode = tool("codemode", { isPartial: true, hasNestedFailure: true });
	const after = tool("read");

	const segments = partitionTranscript([before, failedBash, failedCodemode, warnedCodemode, after], idle);
	assert.equal(segments.length, 1);
	const run = group(segments[0]);
	assert.deepEqual(run.tools, [before, failedBash, failedCodemode, warnedCodemode, after]);

	// Top-level isError counts once as failed; outer success with nested error/cancel counts once as warning; running calls don't count yet.
	const counts = summarizeGroupCounts([before, failedBash, failedCodemode, warnedCodemode, runningCodemode]);
	assert.equal(counts.failed, 2);
	assert.equal(counts.warnings, 1);

	// Single-kind edit/write/read groups with failures avoid claiming success and ignore failed edit diffs.
	const failedEdit = buildGroupSummary([
		tool("edit", { isError: true, diffAdded: 10, diffRemoved: 2 }),
		tool("edit", { diffAdded: 3, diffRemoved: 1 }),
	]);
	assert.equal(failedEdit.headline, "2 edits");
	assert.equal(failedEdit.failedCount, 1);
	assert.equal(failedEdit.diffAdded, 3);
	assert.equal(failedEdit.diffRemoved, 1);
	assert.equal(buildGroupSummary([tool("write", { isError: true })]).headline, "1 write");
	assert.equal(buildGroupSummary([tool("read", { isError: true })]).headline, "1 read");
	assert.equal(buildGroupSummary([tool("read"), tool("grep", { isError: true })]).headline, "Worked");
});

test("local visible thinking stays in group while global visible thinking stays only for expanded members", () => {
	const a1 = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: false });
	const t1 = tool("read");
	const a2 = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: false });
	const t2 = tool("bash");

	// Locally clicked thinking stays in group both expanded and folded.
	const localExpanded = partitionTranscript([a1, t1, a2, t2], expandedAt(t1));
	assert.equal(localExpanded.length, 1);
	assert.deepEqual(group(localExpanded[0]).members, [a1.ref, t1.ref, a2.ref, t2.ref]);
	const localFolded = partitionTranscript([a1, t1, a2, t2], idle);
	assert.equal(localFolded.length, 1);
	assert.equal(group(localFolded[0]).state, "folded");

	// Globally visible thinking stays inside only when recorded in expandedMembers, so expanding group B never swallows group A.
	const g1 = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: true });
	const g2 = assistant({ hasVisibleThinking: true, hasGlobalVisibleThinking: true });
	const keptInExpanded = partitionTranscript([g1, t1, g2, t2], expandedAt(t1, g1, t1, g2, t2));
	assert.equal(keptInExpanded.length, 1);
	assert.equal(group(keptInExpanded[0]).state, "expanded");
	assert.deepEqual(group(keptInExpanded[0]).members, [g1.ref, t1.ref, g2.ref, t2.ref]);

	const expandBOnly = partitionTranscript([g1, t1, g2, t2], expandedAt(t2, t2));
	assert.deepEqual(expandBOnly.map((s) => s.kind), ["passthrough", "group", "passthrough", "group"]);
	assert.equal(group(expandBOnly[1]).state, "folded");
	assert.equal(group(expandBOnly[3]).state, "expanded");
	assert.deepEqual(group(expandBOnly[3]).members, [t2.ref]);
});

test("merging an expanded trailing group after hiding thinking preserves its expanded state", () => {
	const a = tool("read");
	const thought = assistant({ hasHiddenThinking: true });
	const b = tool("bash");
	const expanded = expandedAt(b);

	const merged = partitionTranscript([a, thought, b], expanded);
	assert.equal(merged.length, 1);
	const run = group(merged[0]);
	assert.equal(run.key, a.ref);
	assert.equal(run.state, "expanded");
	assert.deepEqual(run.tools, [a, b]);
});

test("a trailing anchor keeps the first native detail below the group header after a boundary", () => {
	const a = tool("read", { expanded: true });
	const thought = assistant({ hasHiddenThinking: true });
	const b = tool("bash");
	const expanded = expandedAt(b);
	for (const boundary of [assistant({ hasVisibleText: true }), tool("read", { hasImages: true })]) {
		const segments = partitionTranscript([boundary, a, thought, b], expanded);
		assert.equal(segments.length, 2);
		assert.deepEqual(segments[0], { kind: "passthrough", ref: boundary.ref });
		const run = group(segments[1]);
		assert.equal(run.key, a.ref);
		assert.equal(run.state, "expanded");
		assert.deepEqual(run.members, [a.ref, thought.ref, b.ref]);
	}

	const released = partitionTranscript([a, b], idle);
	assert.deepEqual(released[0], { kind: "passthrough", ref: a.ref });
	assert.deepEqual(group(released[1]).tools, [b]);
});

test("global tool expansion passes every original component through in order", () => {
	const items = [assistant({ hasHiddenThinking: true }), tool(), tool("bash", { isPartial: true })];
	assert.deepEqual(partitionTranscript(items, { ...working, toolsExpanded: true }),
		items.map(({ ref }) => ({ kind: "passthrough", ref })));
});

test("live window fills three rows with recent completions while keeping running calls in order", () => {
	const done = [tool(), tool(), tool(), tool()];
	assert.deepEqual(selectLiveWindow(done), { visible: done.slice(1), hiddenEarlier: 1, hiddenRunning: 0, hiddenQueued: 0 });
	const pending = tool("bash", { hasResult: false });
	const partial = tool("bash", { isPartial: true });
	assert.deepEqual(selectLiveWindow([pending, ...done, partial]), {
		visible: [pending, done[3], partial], hiddenEarlier: 3, hiddenRunning: 0, hiddenQueued: 0,
	});
	assert.deepEqual(selectLiveWindow([pending, done[0]]).visible, [pending, done[0]]);
});

test("running calls take priority over the front of the queue, then recent completions", () => {
	const active = tool("bash", { isPartial: true });
	const queue = Array.from({ length: 5 }, () => tool("bash", { executionStarted: false, isPartial: true, hasResult: false }));
	const done = [tool(), tool()];
	assert.deepEqual(selectLiveWindow([...done, active, ...queue]), {
		visible: [active, queue[0], queue[1]], hiddenEarlier: 2, hiddenRunning: 0, hiddenQueued: 3,
	});
	assert.deepEqual(selectLiveWindow([...done, active, queue[0]]).visible, [done[1], active, queue[0]]);
	const running = Array.from({ length: 6 }, () => tool("bash", { isPartial: true }));
	assert.deepEqual(selectLiveWindow([...queue, ...running]), {
		visible: running.slice(1), hiddenEarlier: 0, hiddenRunning: 1, hiddenQueued: 5,
	});
});

test("concurrent calls grow the window to five, counting excess runners separately", () => {
	const running = Array.from({ length: 7 }, () => tool("bash", { isPartial: true }));
	for (const count of [3, 4, 5]) {
		const calls = running.slice(0, count);
		assert.deepEqual(selectLiveWindow([tool(), ...calls, tool()]), {
			visible: calls, hiddenEarlier: 2, hiddenRunning: 0, hiddenQueued: 0,
		});
	}
	assert.deepEqual(selectLiveWindow([...running, tool()]), {
		visible: running.slice(2), hiddenEarlier: 1, hiddenRunning: 2, hiddenQueued: 0,
	});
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

test("only complete, valid edit diff counts contribute to totals", () => {
	const write = tool("write", { diffAdded: 99, diffRemoved: 0 });
	assert.equal(buildGroupSummary([write]).hasDiff, false);
	const summary = buildGroupSummary([
		write, tool("edit", { diffAdded: 3, diffRemoved: 0 }), tool("edit", { diffAdded: 2, diffRemoved: 4 }),
	]);
	assert.equal(summary.editCount, 2);
	assert.equal(summary.writeCount, 1);
	assert.equal(summary.hasDiff, true);
	assert.equal(summary.diffAdded, 5);
	assert.equal(summary.diffRemoved, 4);
	const invalid = summarizeGroupCounts([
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
