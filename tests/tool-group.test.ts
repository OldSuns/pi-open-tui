import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, visibleWidth, type Terminal, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { findChatContainer, formatGroupHeaderLine, installToolGrouping, renderLiveGroupLines } from "../extensions/open-tui/tool-group.ts";
import { buildGroupSummary } from "../extensions/open-tui/tool-group-model.ts";
import { createCompactRenderers } from "../extensions/open-tui/tool-view.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import { mouseEvent } from "./fixtures/test-helpers.ts";
import { tool } from "./fixtures/tool-group.ts";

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

function install(tui: TUI, options: Partial<Parameters<typeof installToolGrouping>[0]> = {}) {
	return installToolGrouping({
		getTui: () => tui, getTheme: () => plainTheme, getGlyphs: unicodeGlyphs,
		isEnabled: () => true, isAgentWorking: () => false, getToolsExpanded: () => false,
		...options,
	});
}

function documentLayout() {
	const headerContainer = new Container();
	const loadedResourcesContainer = new Container();
	const chatContainer = new Container();
	const documentContainer = new Container();
	documentContainer.addChild(headerContainer);
	documentContainer.addChild(loadedResourcesContainer);
	documentContainer.addChild(chatContainer);
	return { documentContainer, chatContainer };
}

function fullscreenLayout(documentContainer: Container) {
	const scroll = new ScrollView(documentContainer, { follow: "end", primary: true });
	const dock = new VStack([{ component: new Text("dock", 0, 0), shrink: 1 }]);
	const stack = new VStack([
		{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);
	return { scroll, stack };
}

function createFakeTui(fullscreen = false): {
	tui: TUI;
	chatContainer: Container;
	getRenderRequests(): number;
} {
	const { documentContainer, chatContainer } = documentLayout();

	let renderRequests = 0;
	const root = new Container();
	if (fullscreen) {
		root.addChild(fullscreenLayout(documentContainer).stack);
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

function output(text: string) {
	return { content: [{ type: "text" as const, text }] };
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

function render(chat: Container, width = 100) {
	return chat.render(width).map(stripAnsi);
}

function assertOrder(lines: string[], ...labels: string[]) {
	let previous = -1;
	for (const label of labels) {
		const index = lines.findIndex((line) => line.includes(label));
		assert.ok(index > previous, `expected ${labels.join(" before ")}:\n${lines.join("\n")}`);
		previous = index;
	}
}

function clickAt(x: number, y: number, width: number, height: number): TuiMouseEvent {
	return mouseEvent("click", x, y, { width, height });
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
	const grouping = install(tui, { isAgentWorking: () => working, getToolsExpanded: () => toolsExpanded });

	const user = new UserMessageComponent("Fix the issue");
	const thinking1 = makeAssistant([
		{ type: "thinking", thinking: "Inspecting files first" },
		{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/repo/a.ts" } },
	], { hideThinking: true });
	const read1 = makeTool(tui, "read", "t1", { path: "/repo/a.ts" }, { finalResult: output("line1\nline2") });
	const read2 = makeTool(tui, "read", "t2", { path: "/repo/b.ts" }, { finalResult: output("line1") });
	const grep1 = makeTool(tui, "grep", "t3", { pattern: "foo", path: "/repo/src" }, { finalResult: output("src/a.ts:1: foo") });
	const bash1 = makeTool(tui, "bash", "t4", { command: "npm test" }, {
		finalResult: { ...output("ok\n"), durationMs: 1200 },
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

	const foldedLines = render(chatContainer);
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
	const expandedLines = render(chatContainer);
	assert.ok(expandedLines.some((line) => line.includes("▾ Worked")));
	assert.ok(expandedLines.some((line) => line.includes("Read(a.ts)")));
	assert.ok(expandedLines.some((line) => line.includes("Edit(a.ts)")));

	// Clicking an individual compact tool inside the expanded group still triggers Pi's native expansion
	// while keeping the surrounding group and sibling tools expanded.
	const readRow = expandedLines.findIndex((line) => line.includes("Read(a.ts)"));
	assert.ok(readRow >= 0);
	const toolClick = chatContainer.handleMouse(clickAt(4, readRow, 100, expandedLines.length));
	assert.equal(toolClick?.handled, true);
	const afterToolExpand = render(chatContainer);
	assert.ok(afterToolExpand.some((line) => line.includes("NATIVE:read")));
	assert.ok(afterToolExpand.some((line) => line.includes("▾ Worked")));
	assert.ok(afterToolExpand.some((line) => line.includes("Read(b.ts)")), "sibling tools must stay expanded");
	assert.ok(afterToolExpand.some((line) => line.includes("Edit(a.ts)")), "sibling edit must stay expanded");
	assert.ok(!afterToolExpand.some((line) => line.includes("▸ Worked")), "sibling tools must not auto-collapse");

	// Ctrl+O global expansion bypasses grouping completely.
	toolsExpanded = true;
	const globalLines = render(chatContainer);
	assert.ok(!globalLines.some((line) => line.includes("▾ Worked") || line.includes("▸ Worked")));
	toolsExpanded = false;

	grouping.resetSession();
	read1.setExpanded(false);
	assert.match(render(chatContainer).join("\n"), /▸ Worked/);
	grouping.cleanup();
});

test("live rolling window shows 3 recent calls, expands up to 5 when concurrent, sanitizes controls, and folds on settle", () => {
	const { tui, chatContainer } = createFakeTui(false);
	let working = true;
	const grouping = install(tui, { isAgentWorking: () => working });

	const tools = [
		makeTool(tui, "read", "c1", { path: "/repo/1.ts" }, { executionStarted: true, finalResult: output("a") }),
		makeTool(tui, "read", "c2", { path: "/repo/2.ts" }, { executionStarted: true, finalResult: output("b") }),
		makeTool(tui, "grep", "c3", { pattern: "auth\x1b]52;c;evil\x07" }, { executionStarted: true, finalResult: output("x.ts:1: auth") }),
		makeTool(tui, "bash", "c4", { command: "npm test" }, {
			executionStarted: true,
			partialResult: output("l1\nl2\n\t  l3   value  \n\x1b\x1b[0m[2A\x9d0;evil\nhidden\x9cl4\x01\x7f\x85\uFFF9\uFFFA\uFFFB\n"),
		}),
	];
	for (const tool of tools) chatContainer.addChild(tool);

	const liveLines = chatContainer.render(100).map((line) => {
		const plain = line.replace(/\x1b\[[0-9;:]*m/g, "");
		assert.doesNotMatch(plain, /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/);
		return plain;
	});
	const joined = liveLines.join("\n");
	assert.match(joined, /● Working · 4 calls/);
	assert.match(joined, /… 1 earlier call/);
	assert.match(joined, /Read\(2\.ts\)/);
	assert.match(joined, /Grep\(\/auth\/\)/);
	assert.doesNotMatch(joined, /evil|52;c/);
	assert.match(joined, /Bash\(npm test\)/);
	const gutter = " ".repeat(8);
	assert.deepEqual(liveLines.slice(-3), [gutter + "l2", gutter + "     l3   value  ", gutter + "l4"]);
	assert.ok(!joined.includes("Read(1.ts)"), "earliest completed call should be behind earlier count");

	// Add 5 more concurrent running calls -> total 6 running -> window caps at 5 running + "1 more running".
	for (let i = 5; i <= 9; i++) {
		chatContainer.addChild(makeTool(tui, "bash", `c${i}`, { command: `cmd-${i}` }, {
			executionStarted: true,
			partialResult: output(""),
		}));
	}
	const concurrentLines = render(chatContainer).join("\n");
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
	const stillLive = render(chatContainer).join("\n");
	assert.match(stillLive, /● Working · 9 calls/);

	working = false;
	const settled = render(chatContainer).join("\n");
	assert.match(settled, /▸ Worked · 2 reads · 1 search · 6 shells · \d+/);

	grouping.cleanup();
});

test("a serial batch keeps the executing shell and its output ahead of queued calls", (t) => {
	const { tui, chatContainer } = createFakeTui();
	const grouping = install(tui, { isAgentWorking: () => true });
	t.after(grouping.cleanup);
	grouping.beginRun();
	const shells = Array.from({ length: 6 }, (_, i) => {
		const id = "cmd" + i;
		grouping.noteRunToolCall(id);
		const shell = makeTool(tui, "bash", id, { command: id });
		shell.setArgsComplete();
		chatContainer.addChild(shell);
		return shell;
	});
	shells[0].markExecutionStarted();
	shells[0].updateResult({ ...output("active output"), isError: false }, true);
	const first = render(chatContainer);
	assertOrder(first, "3 more queued", "Bash(cmd0)", "active output", "Bash(cmd1)", "Bash(cmd2)");
	assert.doesNotMatch(first.join("\n"), /cmd[3-5]|more running/);

	shells[0].updateResult({ ...output("done"), isError: false });
	shells[1].markExecutionStarted();
	shells[1].updateResult({ ...output("next output"), isError: false }, true);
	const next = render(chatContainer);
	assertOrder(next, "1 earlier call · 2 more queued", "Bash(cmd1)", "next output", "Bash(cmd2)", "Bash(cmd3)");
	assert.doesNotMatch(next.join("\n"), /cmd[045]|active output/);
});

test("live and settled snapshots track reused results, deferred args and in-place image changes", (t) => {
	const { tui, chatContainer } = createFakeTui();
	const grouping = install(tui);
	t.after(grouping.cleanup);
	const args = { command: "old" };
	const shell = makeTool(tui, "bash", "live", args, { executionStarted: true });
	const result = { ...output("first"), isError: false };
	shell.updateResult(result, true);
	chatContainer.addChild(shell);
	const view = () => render(chatContainer).join("\n");
	assert.match(view(), /Bash\(old\)[\s\S]*first/);
	args.command = "updated";
	shell.updateArgs(args);
	assert.match(view(), /Bash\(updated\)/);
	args.command = "complete";
	shell.updateArgs(args);
	shell.setArgsComplete();
	assert.match(view(), /Bash\(complete\)/);
	result.content[0].text = "second";
	assert.match(view(), /Bash\(complete\)[\s\S]*second/);
	result.content[0] = { type: "text", text: "third" };
	assert.match(view(), /third/);
	result.content = output("fourth").content;
	assert.match(view(), /fourth/);
	shell.updateResult(result, false);
	assert.match(view(), /▸ Ran 1 command/);
	result.isError = true;
	assert.match(view(), /▸ Ran 1 command · 1 failed/);
	result.content[0].text = "image";
	assert.match(view(), /▸ Ran 1 command · 1 failed/);
	Object.assign(result.content[0], { type: "image", data: "AA==", mimeType: "image/png" });
	assert.doesNotMatch(view(), /▸ Ran/);
	result.content = output("ok").content;
	assert.match(view(), /▸ Ran 1 command · 1 failed/);
});

test("streamed text, thinking overrides and passthrough rows update without replacing children", (t) => {
	const { tui, chatContainer } = createFakeTui();
	const grouping = install(tui);
	t.after(grouping.cleanup);
	const message = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" };
	const reply = makeAssistant([], { isStreaming: true });
	const thought = makeAssistant([{ type: "thinking", thinking: "Inspect" }], { hideThinking: false });
	const footer = new Text("before", 0, 0);
	chatContainer.addChild(makeTool(tui, "read", "a", { path: "a" }, { finalResult: output("a") }));
	chatContainer.addChild(reply);
	chatContainer.addChild(thought);
	chatContainer.addChild(makeTool(tui, "read", "b", { path: "b" }, { finalResult: output("b") }));
	chatContainer.addChild(footer);
	const view = () => render(chatContainer).join("\n");
	const overrides = (thought as unknown as { thinkingVisibilityOverrides: Map<number, boolean> }).thinkingVisibilityOverrides;
	overrides.set(0, true);
	reply.updateContent(message as never, true);
	assert.match(view(), /▸ Read 2 files/);
	overrides.set(0, false);
	assert.match(view(), /▸ Read 1 file[\s\S]*Inspect[\s\S]*▸ Read 1 file/);
	thought.setHideThinkingBlock(true);
	assert.match(view(), /▸ Read 2 files/);
	message.content[0].text = "stream one";
	reply.updateContent(message as never, true);
	assert.match(view(), /▸ Read 1 file[\s\S]*stream one[\s\S]*▸ Read 1 file/);
	message.content[0].text = "stream two";
	reply.updateContent(message as never, false);
	assert.match(view(), /stream two/);
	footer.setText("after");
	assert.match(view(), /after/);
	message.content[0].text = "";
	reply.updateContent(message as never, false);
	assert.match(view(), /▸ Read 2 files/);
});

test("images, unmanaged tools, visible thinking, and write tools preserve boundaries while errors fold in-group", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = install(tui);

	const okRead = makeTool(tui, "read", "s1", { path: "/repo/a.ts" }, { finalResult: output("ok") });
	const errBash = makeTool(tui, "bash", "s2", { command: "false" }, {
		finalResult: { ...output("boom\n\nCommand exited with code 1"), isError: true },
	});
	const imgRead = makeTool(tui, "read", "s3", { path: "/repo/pic.png" }, {
		finalResult: { content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
	});
	const excluded = makeTool(tui, "read", "s4", { path: "/repo/raw.ts" }, {
		managed: false,
		finalResult: output("raw"),
	});
	const visibleThinking = makeAssistant([{ type: "thinking", thinking: "Visible thought" }], { hideThinking: false });
	const writeTool = makeTool(tui, "write", "s5", { path: "/repo/out.ts", content: "a\nb\nc\n" }, { finalResult: output("Wrote") });

	for (const c of [okRead, errBash, imgRead, excluded, visibleThinking, writeTool]) chatContainer.addChild(c);

	const foldedLines = render(chatContainer);
	const rendered = foldedLines.join("\n");
	// Read + failed Bash fold into one group with an error count; images, unmanaged tools, and global visible thinking stay outside.
	assert.match(rendered, /▸ Worked · 1 read · 1 shell · 1 failed/);
	assert.doesNotMatch(rendered, /Bash\(false\)/);
	assert.match(rendered, /Read\(pic\.png\)/);
	assert.match(rendered, /NATIVE:read/);
	assert.match(rendered, /Visible thought/);
	assert.match(rendered, /▸ Wrote 1 file/);
	assert.doesNotMatch(rendered, /Wrote 1 file \(\+/);

	// Expanding the group reveals the failed compact row in place.
	const groupRow = foldedLines.findIndex((line) => line.includes("▸ Worked · 1 read · 1 shell · 1 failed"));
	assert.ok(groupRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, groupRow, 100, foldedLines.length))?.handled, true);
	const expanded = render(chatContainer).join("\n");
	assert.match(expanded, /▾ Worked · 1 read · 1 shell · 1 failed/);
	assert.match(expanded, /Bash\(false\)/);
	assert.match(expanded, /Exited with code 1/);

	grouping.cleanup();
});

test("narrow header formatting prioritizes total calls and edit diff stats and respects ASCII icons", () => {
	const summary = buildGroupSummary([
		tool("read", { executionStarted: false, detail: "a.ts", summary: "10 lines" }),
		tool("read", { executionStarted: false, detail: "b.ts", summary: "10 lines" }),
		tool("grep", { executionStarted: false, detail: "/x/", summary: "1 match" }),
		tool("bash", { executionStarted: false, detail: "npm test", summary: "Done" }),
		tool("edit", { executionStarted: false, detail: "a.ts", summary: "+12 −3", diffAdded: 12, diffRemoved: 3 }),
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
	const grouping = install(tui);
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
	chatContainer.addChild(makeTool(tui, "read", "r1", { path: "/repo/a.ts" }, { finalResult: output("ok") }));
	const lines = render(chatContainer, 80).join("\n");
	assert.equal(outerCalls, 1);
	assert.match(lines, /Read\(a\.ts\)/);
	assert.doesNotMatch(lines, /▸ Read 1 file/);
});

test("ensureAttached stays detached while disabled and runtime mode switching uses recorded tool end times", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const originalRender = chatContainer.render;
	let enabled = false;
	const grouping = install(tui, { isEnabled: () => enabled });
	// Must not patch chatContainer when mode is native/compact.
	assert.equal(grouping.ensureAttached(), false);
	assert.equal(chatContainer.render, originalRender);

	// Tool ran 5 minutes ago for 1.5s while in compact mode.
	const pastStart = Date.now() - 300_000;
	const tool = makeTool(tui, "bash", "past-1", { command: "echo hi" }, {
		executionStarted: true,
		finalResult: { ...output("hi\n"), durationMs: 1500 },
	});
	const state = (tool as unknown as { rendererState: Record<string, unknown> }).rendererState;
	state.startedAt = pastStart;
	state.endedAt = pastStart + 1500;
	chatContainer.addChild(tool);

	enabled = true;
	grouping.refresh();
	const grouped = render(chatContainer).join("\n");
	assert.match(grouped, /▸ Ran 1 command · 1\.5s/);
	assert.doesNotMatch(grouped, /5m/);

	// Switching back off clears shadow cache, and re-enabling + clicking before render works cleanly.
	enabled = false;
	grouping.refresh();
	const compact = render(chatContainer).join("\n");
	assert.match(compact, /Bash\(echo hi\)/);

	enabled = true;
	grouping.refresh();
	const clickBeforeRender = chatContainer.handleMouse(clickAt(4, 1, 100, 2));
	assert.equal(clickBeforeRender?.handled, true);
	const expanded = render(chatContainer).join("\n");
	assert.match(expanded, /▾ Ran 1 command · 1\.5s/);
	assert.match(expanded, /Bash\(echo hi\)/);

	grouping.cleanup();
});

test("idle resumed orphaned pending tool stays passthrough without pulsing, and Ctrl+T reveals thinking", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = install(tui);

	const orphaned = makeTool(tui, "bash", "orphan-1", { command: "sleep 10" }, {
		executionStarted: false,
	});
	const hiddenThinking = makeAssistant([
		{ type: "thinking", thinking: "Step by step reasoning" },
		{ type: "toolCall", id: "ok-1", name: "read", arguments: { path: "/repo/a.ts" } },
	], { hideThinking: true });
	const okRead = makeTool(tui, "read", "ok-1", { path: "/repo/a.ts" }, { finalResult: output("content") });
	chatContainer.addChild(orphaned);
	chatContainer.addChild(hiddenThinking);
	chatContainer.addChild(okRead);

	const initial = render(chatContainer).join("\n");
	assert.doesNotMatch(initial, /● Working/);
	assert.match(initial, /Bash\(sleep 10\)/);
	assert.match(initial, /▸ Read 1 file/);
	assert.doesNotMatch(initial, /Step by step reasoning/);

	// Ctrl+T flips hideThinkingBlock -> thinking surfaces above the folded tool group.
	hiddenThinking.setHideThinkingBlock(false);
	const afterCtrlT = render(chatContainer).join("\n");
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
	const afterNextStart = render(chatContainer);
	const orphanIndex = afterNextStart.findIndex((line) => line.includes("Bash(sleep 10)"));
	const nextTaskIndex = afterNextStart.findIndex((line) => line.includes("Next task"));
	assert.ok(orphanIndex >= 0 && orphanIndex < nextTaskIndex, "historical orphan should stay passthrough before the new prompt");
	assert.ok(afterNextStart.slice(nextTaskIndex).some((line) => line.includes("● Working · 1 call")));

	grouping.cleanup();
});

test("ending a run releases an unexecuted preview, folds finished tools and stops the pulse", async (t) => {
	const { tui, chatContainer, getRenderRequests } = createFakeTui();
	let working = true;
	const grouping = install(tui, { isAgentWorking: () => working });
	t.after(grouping.cleanup);
	grouping.beginRun();
	grouping.noteRunToolCall("");
	chatContainer.addChild(makeTool(tui, "read", "", { path: "preview.ts" }));
	grouping.noteRunToolCall("final");
	chatContainer.addChild(makeTool(tui, "read", "final", { path: "final.ts" }, {
		executionStarted: true, finalResult: output("done"),
	}));
	assert.match(render(chatContainer).join("\n"), /Working · 2 calls/);

	working = false;
	grouping.endRun();
	grouping.refresh();
	const settled = render(chatContainer);
	assertOrder(settled, "Read(preview.ts)", "▸ Read 1 file");
	assert.doesNotMatch(settled.join("\n"), /Working|Read\(final\.ts\)/);
	const requests = getRenderRequests();
	await delay(1100);
	assert.equal(getRenderRequests(), requests);
});

test("splitting and merging via Ctrl+T recomputes exact group durations and preserves expanded trailing groups", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = install(tui);

	const t0 = 1_000_000;
	const a = makeTool(tui, "read", "a", { path: "/repo/a.ts" }, {
		executionStarted: true,
		finalResult: output("a"),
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
		finalResult: { ...output("b\n"), durationMs: 1000 },
	});
	Object.assign((b as unknown as { rendererState: Record<string, unknown> }).rendererState, {
		startedAt: t0 + 4000,
		endedAt: t0 + 5000,
	});

	for (const c of [a, thought, b]) chatContainer.addChild(c);

	// Merged [A, B]: span is 5.0s.
	const merged1 = render(chatContainer).join("\n");
	assert.match(merged1, /▸ Worked · 1 read · 1 shell · 5\.0s/);

	// Ctrl+T shows thinking -> splits into [A] (1.0s) and [B] (1.0s).
	thought.setHideThinkingBlock(false);
	const splitLines = render(chatContainer);
	const splitJoined = splitLines.join("\n");
	assert.match(splitJoined, /▸ Read 1 file · 1\.0s/);
	assert.match(splitJoined, /▸ Ran 1 command · 1\.0s/);

	// Manually expand B while split.
	const bRow = splitLines.findIndex((line) => line.includes("▸ Ran 1 command"));
	assert.ok(bRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, bRow, 100, splitLines.length))?.handled, true);
	assert.match(render(chatContainer).join("\n"), /▾ Ran 1 command · 1\.0s/);

	// Ctrl+T hides thinking again -> [A, B] merges with 5.0s span AND inherits B's expanded state.
	thought.setHideThinkingBlock(true);
	const mergedExpandedLines = render(chatContainer);
	const mergedExpanded = mergedExpandedLines.join("\n");
	assert.match(mergedExpanded, /▾ Worked · 1 read · 1 shell · 5\.0s/);
	assert.match(mergedExpanded, /Bash\(echo b\)/);

	// Clicking the merged ▾ header collapses both A and B cleanly.
	const mergedHeaderRow = mergedExpandedLines.findIndex((line) => line.includes("▾ Worked"));
	assert.ok(mergedHeaderRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, mergedHeaderRow, 100, mergedExpandedLines.length))?.handled, true);
	const reFolded = render(chatContainer).join("\n");
	assert.match(reFolded, /▸ Worked · 1 read · 1 shell · 5\.0s/);
	assert.doesNotMatch(reFolded, /Bash\(echo b\)/);

	grouping.cleanup();
});

test("codemode with caught nested error folds with warning count and expands to compact warning", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = install(tui);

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

	const foldedLines = render(chatContainer);
	const folded = foldedLines.join("\n");
	assert.match(folded, /▸ Ran 1 script · 1 warning/);
	assert.doesNotMatch(folded, /Codemode\(/);

	const headerRow = foldedLines.findIndex((line) => line.includes("▸ Ran 1 script"));
	assert.ok(headerRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, headerRow, 100, foldedLines.length))?.handled, true);
	const expanded = render(chatContainer).join("\n");
	assert.match(expanded, /▾ Ran 1 script · 1 warning/);
	assert.match(expanded, /Codemode\(/);
	assert.match(expanded, /1 failed/);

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

	const { documentContainer, chatContainer } = documentLayout();
	const { scroll, stack } = fullscreenLayout(documentContainer);
	tui.setLayoutRoot(stack);

	const grouping = install(tui);

	// Fill enough lines above the group so the ScrollView actually scrolls to a non-zero offset.
	for (let i = 0; i < 12; i++) {
		chatContainer.addChild(new UserMessageComponent(`Earlier prompt ${i}`));
	}
	chatContainer.addChild(makeTool(tui, "read", "fs-1", { path: "/repo/a.ts" }, { finalResult: output("a") }));
	chatContainer.addChild(makeTool(tui, "read", "fs-2", { path: "/repo/b.ts" }, { finalResult: output("b") }));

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
	const grouping = install(tui, { isAgentWorking: () => true });
	grouping.beginRun();

	for (let i = 1; i <= 5; i++) {
		grouping.noteRunToolCall(`sh-${i}`);
		chatContainer.addChild(makeTool(tui, "bash", `sh-${i}`, { command: `cmd-${i}` }, {
			executionStarted: true,
			partialResult: { content: [{ type: "text", text: `s${i}-a\ns${i}-b\ns${i}-c\n` }] },
		}));
	}

	const lines = render(chatContainer);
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
	const twoLines = render(chatContainer);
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
	const grouping = install(tui, { isAgentWorking: () => working });

	// Historical completed tool (no startedAt/endedAt).
	const historical = makeTool(tui, "read", "hist-1", { path: "/repo/old.ts" }, { finalResult: output("old") });
	chatContainer.addChild(historical);
	chatContainer.render(100);

	// Continuation run appends a live timed tool without a user message boundary.
	working = true;
	grouping.beginRun();
	grouping.noteRunToolCall("live-1");
	const live = makeTool(tui, "bash", "live-1", { command: "echo ok" }, {
		executionStarted: true,
		partialResult: output("running\n"),
	});
	chatContainer.addChild(live);
	chatContainer.render(100);

	live.updateResult({ content: [{ type: "text", text: "ok\n" }], isError: false, durationMs: 1200 } as never, false);
	working = false;
	const settled = render(chatContainer);
	const header = settled.find((line) => line.includes("▸ Worked"));
	assert.ok(header, `expected folded mixed group header, got:\n${settled.join("\n")}`);
	assert.match(header, /▸ Worked · 1 read · 1 shell/);
	assert.doesNotMatch(header, /\d+(?:\.\d+)?(?:ms|s)/, "mixed historical + live group should not report partial span");

	grouping.cleanup();
});

test("expanding thinking inside an expanded group keeps header above thinking on local click and Ctrl+T", () => {
	const { tui, chatContainer } = createFakeTui(false);
	const grouping = install(tui);

	const a1 = makeAssistant([
		{ type: "thinking", thinking: "First internal thought" },
		{ type: "toolCall", id: "th-1", name: "read", arguments: { path: "/repo/a.ts" } },
	], { hideThinking: true });
	const t1 = makeTool(tui, "read", "th-1", { path: "/repo/a.ts" }, { finalResult: output("a") });
	const a2 = makeAssistant([
		{ type: "thinking", thinking: "Second internal thought" },
		{ type: "toolCall", id: "th-2", name: "bash", arguments: { command: "echo hi" } },
	], { hideThinking: true });
	const t2 = makeTool(tui, "bash", "th-2", { command: "echo hi" }, { finalResult: output("hi\n") });
	const reply = makeAssistant([{ type: "text", text: "Middle reply." }], { hideThinking: true });
	const a3 = makeAssistant([
		{ type: "thinking", thinking: "Folded group thought" },
		{ type: "toolCall", id: "th-3", name: "read", arguments: { path: "/repo/c.ts" } },
	], { hideThinking: true });
	const t3 = makeTool(tui, "read", "th-3", { path: "/repo/c.ts" }, { finalResult: output("c") });
	for (const c of [a1, t1, a2, t2, reply, a3, t3]) chatContainer.addChild(c);

	// Expand the first group.
	const foldedLines = render(chatContainer);
	const groupRow = foldedLines.findIndex((line) => line.includes("▸ Worked · 1 read · 1 shell"));
	assert.ok(groupRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, groupRow, 100, foldedLines.length))?.handled, true);

	// Click both Thinking... labels inside the expanded group (first and middle assistant).
	for (const expectedThought of ["First internal thought", "Second internal thought"]) {
		const lines = render(chatContainer);
		const thinkingRow = lines.findIndex((line) => line.includes("Thinking..."));
		assert.ok(thinkingRow > 0, `expected Thinking... row, got:\n${lines.join("\n")}`);
		assert.equal(chatContainer.handleMouse(clickAt(2, thinkingRow, 100, lines.length))?.handled, true);
		const afterClick = render(chatContainer);
		assertOrder(afterClick, "▾ Worked · 1 read · 1 shell", expectedThought);
	}

	// Collapsing ▾ Worked folds locally expanded thinking cleanly without leaving it dangling outside.
	const expandedLines = render(chatContainer);
	const expandedHeaderRow = expandedLines.findIndex((line) => line.includes("▾ Worked · 1 read · 1 shell"));
	assert.equal(chatContainer.handleMouse(clickAt(4, expandedHeaderRow, 100, expandedLines.length))?.handled, true);
	const reFoldedLines = render(chatContainer);
	const reFolded = reFoldedLines.join("\n");
	assert.match(reFolded, /▸ Worked · 1 read · 1 shell/);
	assert.doesNotMatch(reFolded, /First internal thought|Second internal thought/);

	// Re-expanding restores the locally expanded thinking still underneath ▾ Worked.
	const reFoldedRow = reFoldedLines.findIndex((line) => line.includes("▸ Worked · 1 read · 1 shell"));
	assert.equal(chatContainer.handleMouse(clickAt(4, reFoldedRow, 100, reFoldedLines.length))?.handled, true);
	const reExpanded = render(chatContainer);
	assertOrder(reExpanded, "▾ Worked · 1 read · 1 shell", "First internal thought", "Second internal thought");

	// Global Ctrl+T keeps thinking in place inside the ALREADY-expanded group while revealing thinking on the folded group.
	for (const a of [a1, a2, a3]) a.setHideThinkingBlock(false);
	const ctrlTLines = render(chatContainer);
	const ctrlTHeaderIdx = ctrlTLines.findIndex((line) => line.includes("▾ Worked · 1 read · 1 shell"));
	assertOrder(ctrlTLines, "▾ Worked · 1 read · 1 shell", "First internal thought", "Second internal thought");
	assertOrder(ctrlTLines, "Folded group thought", "▸ Read 1 file");

	// Collapsing the expanded group while Ctrl+T is ON releases its globally visible thinking.
	assert.equal(chatContainer.handleMouse(clickAt(4, ctrlTHeaderIdx, 100, ctrlTLines.length))?.handled, true);
	const afterCollapseUnderCtrlT = render(chatContainer);
	assertOrder(afterCollapseUnderCtrlT, "First internal thought", "▸ Read 1 file");

	grouping.cleanup();
});

test("an expanded write keeps its working header and timer until settlement", async (t) => {
	const { tui, chatContainer, getRenderRequests } = createFakeTui();
	let working = true;
	let glyphs = unicodeGlyphs;
	const grouping = install(tui, { getGlyphs: () => glyphs(), isAgentWorking: () => working });
	t.after(() => grouping.cleanup());
	const write = makeTool(tui, "write", "w1", { path: "/repo/a.ts", content: "ok" }, { executionStarted: true });
	chatContainer.addChild(write);
	const live = render(chatContainer, 80);
	const header = live.findIndex((line) => line.includes("● Working"));
	assert.ok(header >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, header, 80, live.length))?.handled, true);
	const expanded = render(chatContainer, 80);
	assert.match(expanded[header]!, /▾ Working · 1 call · /);
	assert.doesNotMatch(expanded.join("\n"), /Wrote 1 file/);

	const before = getRenderRequests();
	const deadline = Date.now() + 2500;
	while (getRenderRequests() <= before && Date.now() < deadline) await delay(50);
	assert.ok(getRenderRequests() > before, "the expanded group should still request timer redraws");
	glyphs = asciiGlyphs;
	const tick = render(chatContainer, 80);
	assert.match(tick[header]!, /v Working · 1 call · \d+\.\ds/);

	write.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
	glyphs = unicodeGlyphs;
	assert.match(render(chatContainer, 80)[header]!, /▾ Working · 1 call/);
	working = false;
	assert.match(render(chatContainer, 80)[header]!, /▾ Wrote 1 file/);
});

test("in-group errors surface in live header after scrolling out, trim long args, and survive narrow headers", () => {
	const { tui, chatContainer } = createFakeTui(false);
	let working = true;
	const grouping = install(tui, { isAgentWorking: () => working });
	grouping.beginRun();

	const longCmd = "echo " + "x".repeat(80) + " && exit 1";
	grouping.noteRunToolCall("e1");
	const failedBash = makeTool(tui, "bash", "e1", { command: longCmd }, {
		executionStarted: true,
		finalResult: { ...output("expected failure\n\nCommand exited with code 1"), isError: true },
	});
	chatContainer.addChild(failedBash);

	// Narrow live render keeps the error reason visible by trimming the long command argument first.
	const narrowLive = render(chatContainer, 52).join("\n");
	assert.match(narrowLive, /● Working · 1 call · 1 failed/);
	assert.match(narrowLive, /✗ Bash\(/);
	assert.match(narrowLive, /Exited with code 1/);

	// Add 4 more calls so the failed call scrolls out of the 3-row live window; Working header still reports 1 failed.
	for (let i = 2; i <= 5; i++) {
		grouping.noteRunToolCall(`e${i}`);
		chatContainer.addChild(makeTool(tui, "read", `e${i}`, { path: `/repo/f${i}.ts` }, {
			executionStarted: true,
			finalResult: output("ok"),
		}));
	}
	const scrolledLive = render(chatContainer, 80).join("\n");
	assert.match(scrolledLive, /● Working · 5 calls · 1 failed/);
	assert.match(scrolledLive, /… 2 earlier calls/);

	// Settle -> folded header retains failure count even on narrow widths (and ASCII uses xN).
	working = false;
	const settled = render(chatContainer).join("\n");
	assert.match(settled, /▸ Worked · 4 reads · 1 shell · 1 failed/);

	const warnSummary = buildGroupSummary([
		tool("bash", { isError: true, detail: "false", summary: "Exited with code 1" }),
		tool("codemode", { hasNestedFailure: true, detail: "run()", summary: "Done" }),
		tool("read", { detail: "a.ts", summary: "5 lines" }),
	]);
	const narrowHeader = stripAnsi(formatGroupHeaderLine(warnSummary, plainTheme, unicodeGlyphs(), false, 18, 1));
	assert.ok(visibleWidth(narrowHeader) <= 18);
	assert.match(narrowHeader, /✗1 !1/);
	const asciiNarrowHeader = stripAnsi(formatGroupHeaderLine(warnSummary, plainTheme, asciiGlyphs(), false, 18, 1));
	assert.ok(visibleWidth(asciiNarrowHeader) <= 18);
	assert.match(asciiNarrowHeader, /x1 !1/);

	// Ultra-narrow live Working header (14 cols) preserves both failure and warning counts in Unicode and ASCII.
	const liveSegment = {
		kind: "group" as const,
		key: {},
		state: "live" as const,
		settled: false,
		hiddenThinkingCount: 0,
		members: [],
		tools: [
			tool("bash", { isError: true, detail: "false", summary: "Exited with code 1" }),
			tool("codemode", { isCancelled: true, detail: "await bash({ command: '" + "y".repeat(40) + "' })", summary: "Done · 1 call · 1 cancelled" }),
		],
	};
	const tinyUnicode = renderLiveGroupLines(liveSegment, plainTheme, unicodeGlyphs(), 14, 1, true, "1.2s").map(stripAnsi);
	assert.ok(visibleWidth(tinyUnicode[1]!) <= 14);
	assert.match(tinyUnicode[1]!, /● ✗1 !1/);
	const tinyAscii = renderLiveGroupLines(liveSegment, plainTheme, asciiGlyphs(), 14, 1, true, "1.2s").map(stripAnsi);
	assert.ok(visibleWidth(tinyAscii[1]!) <= 14);
	assert.match(tinyAscii[1]!, /\* x1 !1/);
	// When the full warning summary fits at 52 cols, keep "1 cancelled" intact by trimming long codemode args.
	const warningAscii = renderLiveGroupLines(liveSegment, plainTheme, asciiGlyphs(), 52, 1, true, "1.2s").map(stripAnsi).join("\n");
	assert.match(warningAscii, /! Codemode.*Done · 1 call · 1 cancelled/);

	grouping.cleanup();
});

test("opening the first tool after merging into a trailing anchor keeps the header above it", (t) => {
	const { tui, chatContainer } = createFakeTui();
	const grouping = install(tui);
	t.after(() => grouping.cleanup());
	const result = { content: [{ type: "text" as const, text: "ok" }] };
	chatContainer.addChild(makeAssistant([
		{ type: "text", text: "Checking files." },
		{ type: "toolCall", id: "a", name: "read", arguments: { path: "a.ts" } },
	]));
	chatContainer.addChild(makeTool(tui, "read", "a", { path: "a.ts" }, { finalResult: result }));
	const between = makeAssistant([{ type: "thinking", thinking: "Next step" }], { hideThinking: false });
	chatContainer.addChild(between);
	chatContainer.addChild(makeTool(tui, "bash", "b", { command: "ls" }, { finalResult: result }));

	const clickRow = (label: string) => {
		const lines = render(chatContainer);
		const row = lines.findIndex((line) => line.includes(label));
		assert.ok(row >= 0, label);
		assert.equal(chatContainer.handleMouse(clickAt(4, row, 100, lines.length))?.handled, true);
	};
	clickRow("▸ Ran 1 command");
	between.setHideThinkingBlock(true);
	clickRow("Read(a.ts)");
	const merged = render(chatContainer).join("\n");
	assert.match(merged, /Checking files\.[\s\S]*▾ Worked · 1 read · 1 shell[\s\S]*NATIVE:read[\s\S]*Bash\(ls\)/);
});

test("expanded group splits, merged trailing anchor clicks, Ctrl+O round-trip, and failed edit/codemode stay accurate", () => {
	const { tui, chatContainer } = createFakeTui(false);
	let toolsExpanded = false;
	const grouping = install(tui, { getToolsExpanded: () => toolsExpanded });

	// 1. With Ctrl+T ON, expanding only group 3 does not swallow groups 1 or 2; merging then clicking tool 2 keeps the whole expanded group intact.
	const calls = [1, 2, 3].map((i) => {
		const id = `m${i}`, args = { path: `/repo/${i}.ts` };
		const assistant = makeAssistant([
			{ type: "thinking", thinking: `T${i}` },
			{ type: "toolCall", id, name: "read", arguments: args },
		], { hideThinking: false });
		const read = makeTool(tui, "read", id, args, { finalResult: output(String(i)) });
		chatContainer.addChild(assistant);
		chatContainer.addChild(read);
		return { assistant, read };
	});
	const t2 = calls[1].read;

	const splitCtrlT = render(chatContainer);
	let thirdGroupRow = -1;
	for (let i = splitCtrlT.length - 1; i >= 0; i--) {
		if (splitCtrlT[i]!.includes("▸ Read 1 file")) {
			thirdGroupRow = i;
			break;
		}
	}
	assert.ok(thirdGroupRow >= 0);
	assert.equal(chatContainer.handleMouse(clickAt(4, thirdGroupRow, 100, splitCtrlT.length))?.handled, true);
	const onlyThirdExpanded = render(chatContainer).join("\n");
	assert.equal(onlyThirdExpanded.match(/▸ Read 1 file/g)?.length, 2, "groups 1 and 2 must remain folded");
	assert.match(onlyThirdExpanded, /▾ Read 1 file/);

	// Hide thinking (Ctrl+T OFF) -> merges into one expanded group; expand t2 natively -> must NOT collapse [a1, t1].
	for (const { assistant } of calls) assistant.setHideThinkingBlock(true);
	assert.match(render(chatContainer).join("\n"), /▾ Read 3 files/);
	t2.setExpanded(true);
	const afterTool2Expand = render(chatContainer).join("\n");
	assert.match(afterTool2Expand, /▾ Read 3 files/);
	assert.doesNotMatch(afterTool2Expand, /▸ Read 1 file/);

	// Ctrl+T ON keeps all 3 thinking blocks inside the expanded group, and Ctrl+O ON -> OFF preserves that state.
	for (const { assistant } of calls) assistant.setHideThinkingBlock(false);
	assertOrder(render(chatContainer), "▾ Read 3 files", "T1");

	toolsExpanded = true;
	assert.doesNotMatch(render(chatContainer).join("\n"), /▾ Read 3 files/);
	toolsExpanded = false;
	assertOrder(render(chatContainer), "▾ Read 3 files", "T1");

	// 2. If a middle tool completes with an inline image and splits an expanded group, stale expandedMembers must NOT swallow T1 into the newly folded leading group under Ctrl+T.
	t2.setExpanded(false);
	t2.updateResult({ content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false }, false);
	const afterImageSplit = render(chatContainer);
	assertOrder(afterImageSplit, "T1", "▸ Read 1 file");
	assertOrder(afterImageSplit, "▾ Read 1 file", "T3");

	// 3. Real failed edit (with diff details) reports neutral "1 edit · 1 failed" with no diff badge, and failed codemode reports its error.
	chatContainer.children.length = 0;
	chatContainer.addChild(makeTool(tui, "edit", "fe-1", { path: "/repo/a.ts" }, {
		finalResult: { ...output("match failed"), details: { diff: "-1 a\n+1 b" }, isError: true },
	}));
	const failedEditOut = render(chatContainer).join("\n");
	assert.match(failedEditOut, /▸ 1 edit · 1 failed/);
	assert.doesNotMatch(failedEditOut, /Edited|\+1/);

	const script = makeTool(tui, "codemode", "fe-2", { code: "await bash()" });
	const call = { name: "bash", args: "{}", status: "ok" };
	const result = { ...output("finished"), details: { calls: [call] }, isError: false };
	script.updateResult(result);
	chatContainer.addChild(script);
	assert.doesNotMatch(render(chatContainer).join("\n"), /warning/);
	call.status = "error";
	assert.match(render(chatContainer).join("\n"), /1 failed · 1 warning/);
	result.isError = true;
	assert.match(render(chatContainer).join("\n"), /2 failed/);

	grouping.cleanup();
});
