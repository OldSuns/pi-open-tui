import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, UserMessageComponent, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, visibleWidth, type Terminal, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { AssistantMessageComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/assistant-message.js";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { findChatContainer, formatGroupHeaderLine, installToolGrouping } from "../extensions/open-tui/tool-group.ts";
import { buildGroupSummary } from "../extensions/open-tui/tool-group-model.ts";
import { createCompactRenderers } from "../extensions/open-tui/tool-view.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";

initTheme();

const plainTheme = {
	colors: {},
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
} as unknown as Theme;

const unicodeGlyphs = () => resolveGlyphs("unicode");
const asciiGlyphs = () => resolveGlyphs("ascii");

function createFakeTui(fullscreen = false): {
	tui: TUI;
	chatContainer: Container;
	getRenderRequests(): number;
} {
	const headerContainer = new Container();
	const loadedResourcesContainer = new Container();
	const chatContainer = new Container();
	const documentContainer = new Container();
	documentContainer.addChild(headerContainer);
	documentContainer.addChild(loadedResourcesContainer);
	documentContainer.addChild(chatContainer);

	let renderRequests = 0;
	const root = new Container();
	if (fullscreen) {
		const scroll = new ScrollView(documentContainer, { follow: "end", primary: true });
		const dock = new VStack([{ component: new Text("dock", 0, 0), shrink: 1 }]);
		root.addChild(new VStack([
			{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]));
	} else {
		root.addChild(documentContainer);
		root.addChild(new Container());
	}

	const tui = Object.assign(root, {
		requestRender() {
			renderRequests++;
		},
	}) as unknown as TUI;

	return {
		tui,
		chatContainer,
		getRenderRequests: () => renderRequests,
	};
}

function makeNativeStub(label: string): ToolRenderers {
	return {
		renderCall: () => new Text(`NATIVE:${label}`, 0, 0),
		renderResult: () => new Text(`NATIVE-RESULT:${label}`, 0, 0),
	};
}

function makeTool(
	tui: TUI,
	toolName: string,
	id: string,
	args: Record<string, unknown>,
	options: {
		managed?: boolean;
		generic?: boolean;
		executionStarted?: boolean;
		partialResult?: { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details?: unknown };
		finalResult?: { content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; details?: unknown; isError?: boolean; durationMs?: number };
		glyphs?: typeof unicodeGlyphs;
	} = {},
): ToolExecutionComponent {
	const managed = options.managed !== false;
	const def = managed
		? createCompactRenderers(toolName, makeNativeStub(toolName), options.glyphs ?? unicodeGlyphs, undefined, options.generic ?? false)
		: makeNativeStub(toolName);
	const component = new ToolExecutionComponent(
		toolName,
		id,
		args,
		{ showImages: false, outputPad: 1 },
		def,
		tui,
		"/repo",
	);
	if (options.executionStarted) component.markExecutionStarted();
	if (options.partialResult) component.updateResult({ ...options.partialResult, isError: false }, true);
	if (options.finalResult) component.updateResult({ ...options.finalResult, isError: options.finalResult.isError ?? false }, false);
	return component;
}

function makeAssistant(
	content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string } | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }>,
	options: { hideThinking?: boolean; isStreaming?: boolean; stopReason?: string } = {},
): AssistantMessageComponent {
	const component = new AssistantMessageComponent(
		undefined,
		options.hideThinking ?? true,
		undefined,
		"Thinking...",
		1,
	);
	component.updateContent({
		role: "assistant",
		content,
		stopReason: options.stopReason ?? "stop",
	} as never, options.isStreaming ?? false);
	return component;
}

function clickAt(x: number, y: number, width: number, height: number): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

test("findChatContainer locates Pi's chatContainer in both inline and fullscreen layouts when empty", () => {
	const inline = createFakeTui(false);
	assert.equal(findChatContainer(inline.tui), inline.chatContainer);

	const fullscreen = createFakeTui(true);
	assert.equal(findChatContainer(fullscreen.tui), fullscreen.chatContainer);
});

test("minimal mode folds intermediate thinking and tools into one line and expands on click without mutating Pi children", () => {
	const { tui, chatContainer } = createFakeTui(true);
	let working = false;
	let toolsExpanded = false;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => working,
		getToolsExpanded: () => toolsExpanded,
	});

	const user = new UserMessageComponent("Fix the issue");
	const thinking1 = makeAssistant([
		{ type: "thinking", thinking: "Inspecting files first" },
		{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/repo/a.ts" } },
	], { hideThinking: true });
	const read1 = makeTool(tui, "read", "t1", { path: "/repo/a.ts" }, {
		finalResult: { content: [{ type: "text", text: "line1\nline2" }] },
	});
	const read2 = makeTool(tui, "read", "t2", { path: "/repo/b.ts" }, {
		finalResult: { content: [{ type: "text", text: "line1" }] },
	});
	const grep1 = makeTool(tui, "grep", "t3", { pattern: "foo", path: "/repo/src" }, {
		finalResult: { content: [{ type: "text", text: "src/a.ts:1: foo" }] },
	});
	const bash1 = makeTool(tui, "bash", "t4", { command: "npm test" }, {
		finalResult: { content: [{ type: "text", text: "ok\n" }], durationMs: 1200 },
	});
	const edit1 = makeTool(tui, "edit", "t5", { path: "/repo/a.ts" }, {
		finalResult: {
			content: [{ type: "text", text: "Edited" }],
			details: { diff: " 1 a\n-2 old\n+2 new1\n+3 new2" },
		},
	});
	const finalReply = makeAssistant([{ type: "text", text: "All tests pass." }], { hideThinking: true });

	const originalChildren = [user, thinking1, read1, read2, grep1, bash1, edit1, finalReply];
	for (const child of originalChildren) chatContainer.addChild(child);

	const foldedLines = chatContainer.render(100).map(stripAnsi);
	// Pi's original children array is untouched.
	assert.deepEqual(chatContainer.children, originalChildren);
	const headerRow = foldedLines.findIndex((line) => line.includes("▸ Worked"));
	assert.ok(headerRow > 0, `expected folded group header, got:\n${foldedLines.join("\n")}`);
	assert.match(foldedLines[headerRow]!, /▸ Worked · 2 reads · 1 search · 1 shell · 1 edit \(\+2 −1\)/);
	assert.ok(foldedLines.some((line) => line.includes("All tests pass.")));
	assert.ok(!foldedLines.some((line) => line.includes("Thinking...")), "hidden thinking should be absorbed");
	assert.ok(!foldedLines.some((line) => line.includes("Read(a.ts)")), "folded tools should not render compact rows");
	// Resumed/historical tools (never observed live) omit duration.
	assert.doesNotMatch(foldedLines[headerRow]!, /\d+(?:\.\d+)?(?:ms|s)/);

	// Clicking the blank row right above the header does NOT expand.
	const miss = chatContainer.handleMouse(clickAt(4, headerRow - 1, 100, foldedLines.length));
	assert.equal(miss, undefined);

	// Clicking the folded header row expands to Compact rows + native edit diff preview.
	const hit = chatContainer.handleMouse(clickAt(4, headerRow, 100, foldedLines.length));
	assert.equal(hit?.handled, true);
	const expandedLines = chatContainer.render(100).map(stripAnsi);
	assert.ok(expandedLines.some((line) => line.includes("▾ Worked")));
	assert.ok(expandedLines.some((line) => line.includes("Read(a.ts)")));
	assert.ok(expandedLines.some((line) => line.includes("Edit(a.ts)")));

	// Clicking an individual compact tool inside the expanded group still triggers Pi's native expansion
	// while keeping the surrounding group and sibling tools expanded.
	const readRow = expandedLines.findIndex((line) => line.includes("Read(a.ts)"));
	assert.ok(readRow >= 0);
	const toolClick = chatContainer.handleMouse(clickAt(4, readRow, 100, expandedLines.length));
	assert.equal(toolClick?.handled, true);
	const afterToolExpand = chatContainer.render(100).map(stripAnsi);
	assert.ok(afterToolExpand.some((line) => line.includes("NATIVE:read")));
	assert.ok(afterToolExpand.some((line) => line.includes("▾ Worked")));
	assert.ok(afterToolExpand.some((line) => line.includes("Read(b.ts)")), "sibling tools must stay expanded");
	assert.ok(afterToolExpand.some((line) => line.includes("Edit(a.ts)")), "sibling edit must stay expanded");
	assert.ok(!afterToolExpand.some((line) => line.includes("▸ Worked")), "sibling tools must not auto-collapse");

	// Ctrl+O global expansion bypasses grouping completely.
	toolsExpanded = true;
	const globalLines = chatContainer.render(100).map(stripAnsi);
	assert.ok(!globalLines.some((line) => line.includes("▾ Worked") || line.includes("▸ Worked")));
	toolsExpanded = false;

	grouping.cleanup();
});

test("live rolling window shows 3 recent calls, expands up to 5 when concurrent, sanitizes controls, and folds on settle", () => {
	const { tui, chatContainer } = createFakeTui(false);
	let working = true;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => working,
		getToolsExpanded: () => false,
	});

	const tools = [
		makeTool(tui, "read", "c1", { path: "/repo/1.ts" }, { executionStarted: true, finalResult: { content: [{ type: "text", text: "a" }] } }),
		makeTool(tui, "read", "c2", { path: "/repo/2.ts" }, { executionStarted: true, finalResult: { content: [{ type: "text", text: "b" }] } }),
		makeTool(tui, "grep", "c3", { pattern: "auth\x1b]52;c;evil\x07" }, { executionStarted: true, finalResult: { content: [{ type: "text", text: "x.ts:1: auth" }] } }),
		makeTool(tui, "bash", "c4", { command: "npm test" }, {
			executionStarted: true,
			partialResult: { content: [{ type: "text", text: "l1\nl2\nl3\nl4\n" }] },
		}),
	];
	for (const tool of tools) chatContainer.addChild(tool);

	const liveLines = chatContainer.render(100).map(stripAnsi);
	const joined = liveLines.join("\n");
	assert.match(joined, /● Working · 4 calls/);
	assert.match(joined, /… 1 earlier call/);
	assert.match(joined, /Read\(2\.ts\)/);
	assert.match(joined, /Grep\(\/auth\/\)/);
	assert.doesNotMatch(joined, /evil|52;c/);
	assert.match(joined, /Bash\(npm test\)/);
	assert.match(joined, /l2/);
	assert.match(joined, /l4/);
	assert.ok(!joined.includes("Read(1.ts)"), "earliest completed call should be behind earlier count");

	// Add 5 more concurrent running calls -> total 6 running -> window caps at 5 running + "1 more running".
	for (let i = 5; i <= 9; i++) {
		chatContainer.addChild(makeTool(tui, "bash", `c${i}`, { command: `cmd-${i}` }, {
			executionStarted: true,
			partialResult: { content: [{ type: "text", text: "" }] },
		}));
	}
	const concurrentLines = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(concurrentLines, /… 3 earlier calls · 1 more running/);
	assert.match(concurrentLines, /cmd-5/);
	assert.match(concurrentLines, /cmd-9/);

	// Finish all running tools and settle -> folds to 1 line with wall-clock duration.
	for (const child of chatContainer.children) {
		if (child instanceof ToolExecutionComponent && (child as unknown as { isPartial: boolean }).isPartial) {
			child.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
		}
	}
	// While still working (between message_end and next tool call), group stays live (no flicker).
	const stillLive = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(stillLive, /● Working · 9 calls/);

	working = false;
	const settled = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(settled, /▸ Worked · 2 reads · 1 search · 6 shells · \d+/);

	grouping.cleanup();
});

test("errors, images, unmanaged tools, visible thinking, and write tools preserve safety boundaries", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});

	const okRead = makeTool(tui, "read", "s1", { path: "/repo/a.ts" }, {
		finalResult: { content: [{ type: "text", text: "ok" }] },
	});
	const errBash = makeTool(tui, "bash", "s2", { command: "false" }, {
		finalResult: { content: [{ type: "text", text: "boom\n\nCommand exited with code 1" }], isError: true },
	});
	const imgRead = makeTool(tui, "read", "s3", { path: "/repo/pic.png" }, {
		finalResult: { content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
	});
	const excluded = makeTool(tui, "read", "s4", { path: "/repo/raw.ts" }, {
		managed: false,
		finalResult: { content: [{ type: "text", text: "raw" }] },
	});
	const visibleThinking = makeAssistant([{ type: "thinking", thinking: "Visible thought" }], { hideThinking: false });
	const writeTool = makeTool(tui, "write", "s5", { path: "/repo/out.ts", content: "a\nb\nc\n" }, {
		finalResult: { content: [{ type: "text", text: "Wrote" }] },
	});

	for (const c of [okRead, errBash, imgRead, excluded, visibleThinking, writeTool]) chatContainer.addChild(c);

	const rendered = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(rendered, /▸ Read 1 file/);
	assert.match(rendered, /Bash\(false\)/);
	assert.match(rendered, /Exited with code 1/);
	assert.match(rendered, /Read\(pic\.png\)/);
	assert.match(rendered, /NATIVE:read/);
	assert.match(rendered, /Visible thought/);
	assert.match(rendered, /▸ Wrote 1 file/);
	assert.doesNotMatch(rendered, /Wrote 1 file \(\+/);

	grouping.cleanup();
});

test("narrow header formatting prioritizes total calls and edit diff stats and respects ASCII icons", () => {
	const summary = buildGroupSummary([
		{ kind: "tool", ref: {}, toolName: "read", toolCallId: "1", managed: true, generic: false, expanded: false, isPartial: false, executionStarted: false, hasResult: true, isError: false, isCancelled: false, hasImages: false, detail: "a.ts", summary: "10 lines", liveTail: [] },
		{ kind: "tool", ref: {}, toolName: "read", toolCallId: "2", managed: true, generic: false, expanded: false, isPartial: false, executionStarted: false, hasResult: true, isError: false, isCancelled: false, hasImages: false, detail: "b.ts", summary: "10 lines", liveTail: [] },
		{ kind: "tool", ref: {}, toolName: "grep", toolCallId: "3", managed: true, generic: false, expanded: false, isPartial: false, executionStarted: false, hasResult: true, isError: false, isCancelled: false, hasImages: false, detail: "/x/", summary: "1 match", liveTail: [] },
		{ kind: "tool", ref: {}, toolName: "bash", toolCallId: "4", managed: true, generic: false, expanded: false, isPartial: false, executionStarted: false, hasResult: true, isError: false, isCancelled: false, hasImages: false, detail: "npm test", summary: "Done", liveTail: [] },
		{ kind: "tool", ref: {}, toolName: "edit", toolCallId: "5", managed: true, generic: false, expanded: false, isPartial: false, executionStarted: false, hasResult: true, isError: false, isCancelled: false, hasImages: false, detail: "a.ts", summary: "+12 −3", liveTail: [], diffAdded: 12, diffRemoved: 3 },
	]);

	const wide = stripAnsi(formatGroupHeaderLine(summary, plainTheme, unicodeGlyphs(), false, 100, 1, "4.2s"));
	assert.equal(wide, " ▸ Worked · 2 reads · 1 search · 1 shell · 1 edit (+12 −3) · 4.2s");

	const narrow = stripAnsi(formatGroupHeaderLine(summary, plainTheme, unicodeGlyphs(), false, 34, 1, "4.2s"));
	assert.ok(visibleWidth(narrow) <= 34);
	assert.match(narrow, /▸ 5 calls · 1 edit \(\+12 −3\)/);

	const ascii = stripAnsi(formatGroupHeaderLine(summary, plainTheme, asciiGlyphs(), true, 100, 1));
	assert.match(ascii, /^ v Worked/);
});

test("cleanup restores chatContainer methods, preserves later wrappers, and requests a final redraw", () => {
	const { tui, chatContainer, getRenderRequests } = createFakeTui(false);
	const originalRender = chatContainer.render;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});
	assert.notEqual(chatContainer.render, originalRender);

	// Wrap after open-tui; cleanup should leave the outer wrapper intact and make ours a passthrough.
	let outerCalls = 0;
	const wrapped = chatContainer.render;
	const outerRender: typeof chatContainer.render = function (this: Container, width: number) {
		outerCalls++;
		return wrapped.call(this, width);
	};
	chatContainer.render = outerRender;

	const rendersBeforeCleanup = getRenderRequests();
	grouping.cleanup();
	assert.ok(getRenderRequests() > rendersBeforeCleanup, "cleanup should trigger a redraw");
	assert.equal(chatContainer.render, outerRender);
	chatContainer.addChild(makeTool(tui, "read", "r1", { path: "/repo/a.ts" }, {
		finalResult: { content: [{ type: "text", text: "ok" }] },
	}));
	const lines = chatContainer.render(80).map(stripAnsi).join("\n");
	assert.equal(outerCalls, 1);
	assert.match(lines, /Read\(a\.ts\)/);
	assert.doesNotMatch(lines, /▸ Read 1 file/);
});

test("ensureAttached stays detached while disabled and runtime mode switching uses recorded tool end times", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const originalRender = chatContainer.render;
	let enabled = false;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => enabled,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});
	// Must not patch chatContainer when mode is native/compact.
	assert.equal(grouping.ensureAttached(), false);
	assert.equal(chatContainer.render, originalRender);

	// Tool ran 5 minutes ago for 1.5s while in compact mode.
	const pastStart = Date.now() - 300_000;
	const tool = makeTool(tui, "bash", "past-1", { command: "echo hi" }, {
		executionStarted: true,
		finalResult: { content: [{ type: "text", text: "hi\n" }], durationMs: 1500 },
	});
	const state = (tool as unknown as { rendererState: Record<string, unknown> }).rendererState;
	state.startedAt = pastStart;
	state.endedAt = pastStart + 1500;
	chatContainer.addChild(tool);

	enabled = true;
	grouping.refresh();
	const grouped = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(grouped, /▸ Ran 1 command · 1\.5s/);
	assert.doesNotMatch(grouped, /5m/);

	// Switching back off clears shadow cache, and re-enabling + clicking before render works cleanly.
	enabled = false;
	grouping.refresh();
	const compact = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(compact, /Bash\(echo hi\)/);

	enabled = true;
	grouping.refresh();
	const clickBeforeRender = chatContainer.handleMouse(clickAt(4, 1, 100, 2));
	assert.equal(clickBeforeRender?.handled, true);
	const expanded = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(expanded, /▾ Ran 1 command · 1\.5s/);
	assert.match(expanded, /Bash\(echo hi\)/);

	grouping.cleanup();
});

test("idle resumed orphaned pending tool stays passthrough without pulsing, and Ctrl+T reveals thinking", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});

	const orphaned = makeTool(tui, "bash", "orphan-1", { command: "sleep 10" }, {
		executionStarted: false,
	});
	const hiddenThinking = makeAssistant([
		{ type: "thinking", thinking: "Step by step reasoning" },
		{ type: "toolCall", id: "ok-1", name: "read", arguments: { path: "/repo/a.ts" } },
	], { hideThinking: true });
	const okRead = makeTool(tui, "read", "ok-1", { path: "/repo/a.ts" }, {
		finalResult: { content: [{ type: "text", text: "content" }] },
	});
	chatContainer.addChild(orphaned);
	chatContainer.addChild(hiddenThinking);
	chatContainer.addChild(okRead);

	const initial = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.doesNotMatch(initial, /● Working/);
	assert.match(initial, /Bash\(sleep 10\)/);
	assert.match(initial, /▸ Read 1 file/);
	assert.doesNotMatch(initial, /Step by step reasoning/);

	// Ctrl+T flips hideThinkingBlock -> thinking surfaces above the folded tool group.
	hiddenThinking.setHideThinkingBlock(false);
	const afterCtrlT = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(afterCtrlT, /Step by step reasoning/);
	assert.match(afterCtrlT, /▸ Read 1 file/);

	// Starting a new run must NOT turn the earlier historical orphaned tool into a live card.
	grouping.beginRun();
	chatContainer.addChild(new UserMessageComponent("Next task"));
	const nextTool = makeTool(tui, "read", "next-1", { path: "/repo/b.ts" }, {
		executionStarted: false,
	});
	grouping.noteRunToolCall("next-1");
	chatContainer.addChild(nextTool);
	const afterNextStart = chatContainer.render(100).map(stripAnsi);
	const orphanIndex = afterNextStart.findIndex((line) => line.includes("Bash(sleep 10)"));
	const nextTaskIndex = afterNextStart.findIndex((line) => line.includes("Next task"));
	assert.ok(orphanIndex >= 0 && orphanIndex < nextTaskIndex, "historical orphan should stay passthrough before the new prompt");
	assert.ok(afterNextStart.slice(nextTaskIndex).some((line) => line.includes("● Working · 1 call")));

	grouping.cleanup();
});

test("splitting and merging via Ctrl+T recomputes exact group durations and preserves expanded trailing groups", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});

	const t0 = 1_000_000;
	const a = makeTool(tui, "read", "a", { path: "/repo/a.ts" }, {
		executionStarted: true,
		finalResult: { content: [{ type: "text", text: "a" }] },
	});
	Object.assign((a as unknown as { rendererState: Record<string, unknown> }).rendererState, {
		startedAt: t0,
		endedAt: t0 + 1000,
	});
	const thought = makeAssistant([
		{ type: "thinking", thinking: "Between A and B" },
		{ type: "toolCall", id: "b", name: "bash", arguments: { command: "echo b" } },
	], { hideThinking: true });
	const b = makeTool(tui, "bash", "b", { command: "echo b" }, {
		executionStarted: true,
		finalResult: { content: [{ type: "text", text: "b\n" }], durationMs: 1000 },
	});
	Object.assign((b as unknown as { rendererState: Record<string, unknown> }).rendererState, {
		startedAt: t0 + 4000,
		endedAt: t0 + 5000,
	});

	for (const c of [a, thought, b]) chatContainer.addChild(c);

	// Merged [A, B]: span is 5.0s.
	const merged1 = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(merged1, /▸ Worked · 1 read · 1 shell · 5\.0s/);

	// Ctrl+T shows thinking -> splits into [A] (1.0s) and [B] (1.0s).
	thought.setHideThinkingBlock(false);
	const splitLines = chatContainer.render(100).map(stripAnsi);
	const splitJoined = splitLines.join("\n");
	assert.match(splitJoined, /▸ Read 1 file · 1\.0s/);
	assert.match(splitJoined, /▸ Ran 1 command · 1\.0s/);

	// Manually expand B while split.
	const bRow = splitLines.findIndex((line) => line.includes("▸ Ran 1 command"));
	assert.ok(bRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, bRow, 100, splitLines.length))?.handled, true);
	assert.match(chatContainer.render(100).map(stripAnsi).join("\n"), /▾ Ran 1 command · 1\.0s/);

	// Ctrl+T hides thinking again -> [A, B] merges with 5.0s span AND inherits B's expanded state.
	thought.setHideThinkingBlock(true);
	const mergedExpandedLines = chatContainer.render(100).map(stripAnsi);
	const mergedExpanded = mergedExpandedLines.join("\n");
	assert.match(mergedExpanded, /▾ Worked · 1 read · 1 shell · 5\.0s/);
	assert.match(mergedExpanded, /Bash\(echo b\)/);

	// Clicking the merged ▾ header collapses both A and B cleanly.
	const mergedHeaderRow = mergedExpandedLines.findIndex((line) => line.includes("▾ Worked"));
	assert.ok(mergedHeaderRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, mergedHeaderRow, 100, mergedExpandedLines.length))?.handled, true);
	const reFolded = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.match(reFolded, /▸ Worked · 1 read · 1 shell · 5\.0s/);
	assert.doesNotMatch(reFolded, /Bash\(echo b\)/);

	grouping.cleanup();
});

test("codemode with caught nested error stays visible as compact warning instead of folding", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});

	const cm = makeTool(tui, "codemode", "cm-1", { code: "try { await bash({ command: 'false' }); } catch {}" }, {
		finalResult: {
			content: [{ type: "text", text: "caught" }],
			details: {
				calls: [{ name: "bash", args: "{\"command\":\"false\"}", status: "error", durationMs: 25 }],
			},
			isError: false,
		},
	});
	chatContainer.addChild(cm);

	const rendered = chatContainer.render(100).map(stripAnsi).join("\n");
	assert.doesNotMatch(rendered, /▸ Ran 1 script/);
	assert.match(rendered, /Codemode\(/);
	assert.match(rendered, /1 failed/);

	grouping.cleanup();
});

test("fullscreen TuiAltScreen ScrollView routes scrolled mouse clicks to folded group headers accurately", () => {
	const terminal = { columns: 80, rows: 12, write() {} } as unknown as Terminal;
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	tui.requestRender = () => {};
	const native = tui as unknown as {
		stopped: boolean;
		altScreenActive: boolean;
		handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
	};
	native.stopped = false;
	native.altScreenActive = true;

	const headerContainer = new Container();
	const loadedResourcesContainer = new Container();
	const chatContainer = new Container();
	const documentContainer = new Container();
	documentContainer.addChild(headerContainer);
	documentContainer.addChild(loadedResourcesContainer);
	documentContainer.addChild(chatContainer);
	const scroll = new ScrollView(documentContainer, { follow: "end", primary: true });
	const dock = new VStack([{ component: new Text("dock", 0, 0), shrink: 1 }]);
	const layoutRoot = new VStack([
		{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);
	tui.setLayoutRoot(layoutRoot);

	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => false,
		getToolsExpanded: () => false,
	});

	// Fill enough lines above the group so the ScrollView actually scrolls to a non-zero offset.
	for (let i = 0; i < 12; i++) {
		chatContainer.addChild(new UserMessageComponent(`Earlier prompt ${i}`));
	}
	chatContainer.addChild(makeTool(tui, "read", "fs-1", { path: "/repo/a.ts" }, {
		finalResult: { content: [{ type: "text", text: "a" }] },
	}));
	chatContainer.addChild(makeTool(tui, "read", "fs-2", { path: "/repo/b.ts" }, {
		finalResult: { content: [{ type: "text", text: "b" }] },
	}));

	tui.renderNow();
	assert.ok(scroll.scrollTop > 0, "ScrollView should be scrolled past top");
	const screenLines = tui.getScreenLines().map(stripAnsi);
	const headerRow = screenLines.findIndex((line) => line.includes("▸ Read 2 files"));
	assert.ok(headerRow >= 0, `expected folded header in scrolled viewport, got:\n${screenLines.join("\n")}`);

	native.handleMouseEvent({ button: 0, x: 4, y: headerRow, release: false });
	native.handleMouseEvent({ button: 0, x: 4, y: headerRow, release: true });
	tui.renderNow();
	const afterClick = tui.getScreenLines().map(stripAnsi).join("\n");
	assert.match(afterClick, /▾ Read 2 files/);
	assert.match(afterClick, /Read\(a\.ts\)/);
	assert.match(afterClick, /Read\(b\.ts\)/);

	grouping.cleanup();
});

test("live group shares the 3-line shell tail budget across concurrent running shells", () => {
	const { tui, chatContainer } = createFakeTui();
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => true,
		getToolsExpanded: () => false,
	});
	grouping.beginRun();

	for (let i = 1; i <= 5; i++) {
		grouping.noteRunToolCall(`sh-${i}`);
		chatContainer.addChild(makeTool(tui, "bash", `sh-${i}`, { command: `cmd-${i}` }, {
			executionStarted: true,
			partialResult: { content: [{ type: "text", text: `s${i}-a\ns${i}-b\ns${i}-c\n` }] },
		}));
	}

	const lines = chatContainer.render(100).map(stripAnsi);
	const outputLines = lines.filter((line) => /\bs[1-5]-[a-c]\b/.test(line));
	assert.equal(outputLines.length, 3, `expected at most 3 live shell tail lines across group, got:\n${lines.join("\n")}`);
	assert.ok(outputLines.some((line) => line.includes("s5-c")));
	assert.ok(outputLines.some((line) => line.includes("s4-c")));
	assert.ok(outputLines.some((line) => line.includes("s3-c")));

	// With 2 concurrent shells (3 lines each), the newest gets 2 lines and the earlier gets its latest 1 line.
	chatContainer.children.length = 0;
	for (let i = 1; i <= 2; i++) {
		grouping.noteRunToolCall(`two-${i}`);
		chatContainer.addChild(makeTool(tui, "bash", `two-${i}`, { command: `two-${i}` }, {
			executionStarted: true,
			partialResult: { content: [{ type: "text", text: `t${i}-1\nt${i}-2\nt${i}-3\n` }] },
		}));
	}
	const twoLines = chatContainer.render(100).map(stripAnsi);
	const twoOutput = twoLines.filter((line) => /\bt[12]-[123]\b/.test(line));
	assert.equal(twoOutput.length, 3);
	assert.ok(twoOutput.some((line) => line.includes("t1-3")));
	assert.ok(twoOutput.some((line) => line.includes("t2-2")));
	assert.ok(twoOutput.some((line) => line.includes("t2-3")));

	grouping.cleanup();
});

test("settled group mixing untimed historical tools with timed live tools omits duration", () => {
	const { tui, chatContainer } = createFakeTui();
	let working = false;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => plainTheme,
		getGlyphs: unicodeGlyphs,
		isEnabled: () => true,
		isAgentWorking: () => working,
		getToolsExpanded: () => false,
	});

	// Historical completed tool (no startedAt/endedAt).
	const historical = makeTool(tui, "read", "hist-1", { path: "/repo/old.ts" }, {
		finalResult: { content: [{ type: "text", text: "old" }] },
	});
	chatContainer.addChild(historical);
	chatContainer.render(100);

	// Continuation run appends a live timed tool without a user message boundary.
	working = true;
	grouping.beginRun();
	grouping.noteRunToolCall("live-1");
	const live = makeTool(tui, "bash", "live-1", { command: "echo ok" }, {
		executionStarted: true,
		partialResult: { content: [{ type: "text", text: "running\n" }] },
	});
	chatContainer.addChild(live);
	chatContainer.render(100);

	live.updateResult({ content: [{ type: "text", text: "ok\n" }], isError: false, durationMs: 1200 } as never, false);
	working = false;
	const settled = chatContainer.render(100).map(stripAnsi);
	const header = settled.find((line) => line.includes("▸ Worked"));
	assert.ok(header, `expected folded mixed group header, got:\n${settled.join("\n")}`);
	assert.match(header, /▸ Worked · 1 read · 1 shell/);
	assert.doesNotMatch(header, /\d+(?:\.\d+)?(?:ms|s)/, "mixed historical + live group should not report partial span");

	grouping.cleanup();
});
