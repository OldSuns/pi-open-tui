import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, visibleWidth, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { findChatContainer, installToolGrouping } from "../extensions/open-tui/tool-group.ts";
import { createCompactRenderers } from "../extensions/open-tui/tool-view.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import { mouseEvent } from "./fixtures/test-helpers.ts";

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
type Options = Partial<Parameters<typeof installToolGrouping>[0]>;

function install(tui: TUI, options: Options = {}) {
	return installToolGrouping({
		getTui: () => tui, getTheme: () => plainTheme, getGlyphs: unicodeGlyphs,
		isEnabled: () => true, isAgentWorking: () => false, getToolsExpanded: () => false,
		...options,
	});
}

function documentLayout() {
	const chatContainer = new Container();
	const documentContainer = new Container();
	documentContainer.addChild(new Container()); // Header
	documentContainer.addChild(new Container()); // Loaded resources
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

function createFakeTui(fullscreen = false) {
	const { documentContainer, chatContainer } = documentLayout();
	const root = new Container();
	root.addChild(fullscreen ? fullscreenLayout(documentContainer).stack : documentContainer);
	if (!fullscreen) root.addChild(new Container());
	let requests = 0;
	const tui = Object.assign(root, { requestRender() { requests++; } }) as unknown as TUI;
	return { tui, chatContainer, getRenderRequests: () => requests };
}

function setup(t: TestContext, options: Options = {}) {
	const { tui, chatContainer: chat, getRenderRequests } = createFakeTui();
	const grouping = install(tui, options);
	t.after(grouping.cleanup);
	const lines = (width = 100) => chat.render(width).map(stripAnsi);
	const view = (width?: number) => lines(width).join("\n");
	function click(label: string, x = 4) {
		const rows = lines();
		const y = rows.findIndex((line) => line.includes(label));
		assert.ok(y >= 0, `missing ${label} in:\n${rows.join("\n")}`);
		assert.equal(chat.handleMouse(mouseEvent("click", x, y, { width: 100, height: rows.length }))?.handled, true);
	}
	return { tui, chat, grouping, getRenderRequests, lines, view, click };
}

function makeNativeStub(label: string): ToolRenderers {
	return {
		renderCall: () => new Text(`NATIVE:${label}`, 0, 0),
		renderResult: () => new Text(`NATIVE-RESULT:${label}`, 0, 0),
	};
}

function output(text: string) {
	return { content: [{ type: "text" as const, text }], isError: false };
}

type Result = Parameters<ToolExecutionComponent["updateResult"]>[0];

function makeTool(
	tui: TUI, name: string, id: string, args: Record<string, unknown>,
	options: { managed?: boolean; executionStarted?: boolean; finalResult?: Result } = {},
) {
	const native = makeNativeStub(name);
	const renderers = options.managed === false ? native : createCompactRenderers(name, native, unicodeGlyphs);
	const component = new ToolExecutionComponent(name, id, args, { showImages: false, outputPad: 1 }, renderers, tui, "/repo");
	if (options.executionStarted) component.markExecutionStarted();
	if (options.finalResult) component.updateResult(options.finalResult);
	return component;
}

function read(tui: TUI, path: string) {
	return makeTool(tui, "read", path, { path }, { finalResult: output("ok") });
}

function setTiming(tool: ToolExecutionComponent, startedAt: number, endedAt: number) {
	Object.assign((tool as unknown as { rendererState: object }).rendererState, { startedAt, endedAt });
}

type Message = Parameters<AssistantMessageComponent["updateContent"]>[0];

function makeAssistant(content: Message["content"], hideThinking = true) {
	const component = new AssistantMessageComponent(undefined, hideThinking, undefined, "Thinking...", 1);
	component.updateContent({ role: "assistant", content, stopReason: "stop" } as Message);
	return component;
}

function assertOrder(lines: string[], ...labels: string[]) {
	let previous = -1;
	for (const label of labels) {
		const index = lines.findIndex((line) => line.includes(label));
		assert.ok(index > previous, `expected ${labels.join(" before ")}:\n${lines.join("\n")}`);
		previous = index;
	}
}

test("findChatContainer locates empty inline and fullscreen chats", () => {
	for (const fullscreen of [false, true]) {
		const { tui, chatContainer } = createFakeTui(fullscreen);
		assert.equal(findChatContainer(tui), chatContainer);
	}
});

test("minimal mode folds live calls, routes clicks and resets expansion without changing Pi children", (t) => {
	let working = true;
	const { tui, chat, grouping, lines, view, click } = setup(t, { isAgentWorking: () => working });
	const thought = makeAssistant([
		{ type: "thinking", thinking: "Inspecting files" },
		{ type: "toolCall", id: "a.ts", name: "read", arguments: { path: "a.ts" } },
	]);
	const edit = makeTool(tui, "edit", "edit", { path: "a.ts" }, { executionStarted: true });
	const children = [new UserMessageComponent("Fix the issue"), thought, read(tui, "a.ts"), read(tui, "b.ts"), edit];
	for (const child of children) chat.addChild(child);
	const original = chat.children;
	assertOrder(lines(), "Fix the issue", "● Working · 3 calls", "Read(a.ts)", "Edit(a.ts)");
	edit.updateResult({ ...output("Edited"), details: { diff: " 1 a\n-2 old\n+2 new1\n+3 new2" } });
	assert.match(view(), /● Working · 3 calls/);

	working = false;
	const folded = lines();
	const header = folded.findIndex((line) => line.includes("▸ Worked · 2 reads · 1 edit (+2 −1)"));
	assert.ok(header > 0);
	assert.doesNotMatch(folded.join("\n"), /Thinking\.\.\.|Read\(|Edit\(/);
	// History mixed with timed calls has no reliable duration.
	assert.doesNotMatch(folded[header], /\d+(?:\.\d+)?(?:ms|s)/);
	const narrow = lines(30)[header];
	assert.match(narrow, /▸ 3 calls · 1 edit \(\+2 −1\)/);
	assert.ok(visibleWidth(narrow) <= 30);
	assert.deepEqual(chat.children, children);

	assert.equal(chat.handleMouse(mouseEvent("click", 4, header - 1, { width: 100, height: folded.length })), undefined);
	click("▸ Worked");
	assertOrder(lines(), "▾ Worked", "Read(a.ts)", "Read(b.ts)", "Edit(a.ts)");
	click("▾ Worked");
	assert.doesNotMatch(view(), /Read\(|Edit\(/);
	click("▸ Worked");
	assert.equal(chat.children, original);
	assert.deepEqual(chat.children, children);
	grouping.resetSession();
	assert.match(view(), /▸ Worked/);
});

test("live rows allow only SGR controls and preserve indentation within the shared three-line shell tail", (t) => {
	const { tui, chat, lines } = setup(t);
	chat.addChild(read(tui, "1.ts"));
	chat.addChild(read(tui, "2.ts"));
	chat.addChild(makeTool(tui, "grep", "grep", { pattern: "auth\x1b]52;c;evil\x07" }, { finalResult: output("auth") }));
	const shell = makeTool(tui, "bash", "shell", { command: "npm test" }, { executionStarted: true });
	shell.updateResult(output("l1\nl2\n\t  l3   value  \n\x1b\x1b[0m[2A\x9d0;evil\nhidden\x9cl4\x01\x7f\x85\uFFF9\uFFFA\uFFFB\n"), true);
	chat.addChild(shell);

	const raw = chat.render(100).map((line) => {
		const plain = line.replace(/\x1b\[[0-9;:]*m/g, "");
		assert.doesNotMatch(plain, /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/);
		return plain;
	});
	assertOrder(raw, "● Working · 4 calls", "… 1 earlier call", "Read(2.ts)", "Grep(/auth/)", "Bash(npm test)");
	assert.doesNotMatch(raw.join("\n"), /evil|52;c|Read\(1\.ts\)/);
	const gutter = " ".repeat(8);
	assert.deepEqual(raw.slice(-3), [gutter + "l2", gutter + "     l3   value  ", gutter + "l4"]);

	const tails = (rows: string[]) => rows.flatMap((line) => line.match(/l\d|cmd\d-[abc]/g) ?? []);
	for (let i = 1; i <= 5; i++) {
		const id = "cmd" + i;
		const next = makeTool(tui, "bash", id, { command: id }, { executionStarted: true });
		next.updateResult(output(id + "-a\n" + id + "-b\n" + id + "-c"), true);
		chat.addChild(next);
		if (i === 1) assert.deepEqual(tails(lines()), ["l4", "cmd1-b", "cmd1-c"]);
	}
	const concurrent = lines();
	assertOrder(concurrent, "… 3 earlier calls · 1 more running", ...[1, 2, 3, 4, 5].map((i) => "Bash(cmd" + i + ")"));
	assert.deepEqual(tails(concurrent), ["cmd3-c", "cmd4-c", "cmd5-c"]);
});

test("a serial batch keeps the executing shell and its output ahead of queued calls", (t) => {
	const { tui, chat, grouping, lines } = setup(t, { isAgentWorking: () => true });
	grouping.beginRun();
	const shells = Array.from({ length: 6 }, (_, i) => {
		const id = "cmd" + i;
		grouping.noteRunToolCall(id);
		const shell = makeTool(tui, "bash", id, { command: id });
		shell.setArgsComplete();
		chat.addChild(shell);
		return shell;
	});
	shells[0].markExecutionStarted();
	shells[0].updateResult(output("active output"), true);
	const first = lines();
	assertOrder(first, "3 more queued", "Bash(cmd0)", "active output", "Bash(cmd1)", "Bash(cmd2)");
	assert.doesNotMatch(first.join("\n"), /cmd[3-5]|more running/);

	shells[0].updateResult(output("done"));
	shells[1].markExecutionStarted();
	shells[1].updateResult(output("next output"), true);
	const next = lines();
	assertOrder(next, "1 earlier call · 2 more queued", "Bash(cmd1)", "next output", "Bash(cmd2)", "Bash(cmd3)");
	assert.doesNotMatch(next.join("\n"), /cmd[045]|active output/);
});

test("live and settled snapshots track reused results, deferred args and in-place image changes", (t) => {
	const { tui, chat, view } = setup(t);
	const args = { command: "old" };
	const shell = makeTool(tui, "bash", "live", args, { executionStarted: true });
	const result = output("first");
	shell.updateResult(result, true);
	chat.addChild(shell);
	assert.match(view(), /Bash\(old\)[\s\S]*first/);
	args.command = "updated";
	shell.updateArgs(args);
	assert.match(view(), /Bash\(updated\)/);
	args.command = "complete";
	shell.updateArgs(args);
	shell.setArgsComplete();
	result.content[0].text = "second";
	assert.match(view(), /Bash\(complete\)[\s\S]*second/);
	result.content[0] = { type: "text", text: "third" };
	assert.match(view(), /third/);
	result.content = output("fourth").content;
	assert.match(view(), /fourth/);
	shell.updateResult(result);
	assert.match(view(), /▸ Ran 1 command/);
	result.isError = true;
	assert.match(view(), /▸ Ran 1 command · 1 failed/);
	Object.assign(result.content[0], { type: "image", data: "AA==", mimeType: "image/png" });
	assert.doesNotMatch(view(), /▸ Ran/);
	result.content = output("ok").content;
	assert.match(view(), /▸ Ran 1 command · 1 failed/);
});

test("streamed text, thinking overrides and passthrough rows update without replacing children", (t) => {
	const { tui, chat, view } = setup(t);
	const text = { type: "text" as const, text: "" };
	const message = { role: "assistant", content: [text], stopReason: "stop" } as Message;
	const reply = makeAssistant([]);
	const thought = makeAssistant([{ type: "thinking", thinking: "Inspect" }], false);
	const footer = new Text("before", 0, 0);
	for (const child of [read(tui, "a"), reply, thought, read(tui, "b"), footer]) chat.addChild(child);
	const overrides = (thought as unknown as { thinkingVisibilityOverrides: Map<number, boolean> }).thinkingVisibilityOverrides;
	overrides.set(0, true);
	reply.updateContent(message, true);
	assert.match(view(), /▸ Read 2 files/);
	overrides.set(0, false);
	assert.match(view(), /▸ Read 1 file[\s\S]*Inspect[\s\S]*▸ Read 1 file/);
	thought.setHideThinkingBlock(true);
	assert.match(view(), /▸ Read 2 files/);
	text.text = "stream one";
	reply.updateContent(message, true);
	assert.match(view(), /▸ Read 1 file[\s\S]*stream one[\s\S]*▸ Read 1 file/);
	text.text = "stream two";
	reply.updateContent(message, false);
	assert.match(view(), /stream two/);
	footer.setText("after");
	assert.match(view(), /after/);
	text.text = "";
	reply.updateContent(message, false);
	assert.match(view(), /▸ Read 2 files/);
});

test("Ctrl+T splits timed groups and merging keeps the trailing expansion above native details", (t) => {
	const { tui, chat, lines, click, view } = setup(t);
	const a = read(tui, "a.ts");
	const thought = makeAssistant([{ type: "thinking", thinking: "Next step" }]);
	const b = makeTool(tui, "bash", "b", { command: "ls" }, { finalResult: output("ok") });
	setTiming(a, 1000, 2000);
	setTiming(b, 5000, 6000);
	chat.addChild(makeAssistant([{ type: "text", text: "Checking files." }]));
	for (const child of [a, thought, b]) chat.addChild(child);

	const merged = "Worked · 1 read · 1 shell · 5.0s";
	assertOrder(lines(), "Checking files.", "▸ " + merged);
	thought.setHideThinkingBlock(false);
	assertOrder(lines(), "▸ Read 1 file · 1.0s", "Next step", "▸ Ran 1 command · 1.0s");
	click("▸ Ran 1 command");
	assertOrder(lines(), "▸ Read 1 file", "Next step", "▾ Ran 1 command · 1.0s");
	thought.setHideThinkingBlock(true);
	click("Read(a.ts)");
	assertOrder(lines(), "Checking files.", "▾ " + merged, "NATIVE:read", "Bash(ls)");
	a.setExpanded(false);
	click("▾ Worked");
	assert.ok(view().includes("▸ " + merged));
	assert.doesNotMatch(view(), /Bash\(|Read\(/);
});

test("local thinking follows group clicks and Ctrl+T releases globally visible thoughts on collapse", (t) => {
	const { tui, chat, lines, click, view } = setup(t);
	const thoughts = ["First thought", "Second thought", "Other thought"].map((thinking, i) => {
		if (i === 2) chat.addChild(makeAssistant([{ type: "text", text: "Middle reply." }]));
		const thought = makeAssistant([{ type: "thinking", thinking }]);
		chat.addChild(thought);
		chat.addChild(read(tui, i + ".ts"));
		return thought;
	});
	click("▸ Read 2 files");
	click("Thinking...", 2);
	click("Thinking...", 2);
	assertOrder(lines(), "▾ Read 2 files", "First thought", "Second thought");
	click("▾ Read 2 files");
	assert.doesNotMatch(view(), /First thought|Second thought/);
	click("▸ Read 2 files");
	assertOrder(lines(), "▾ Read 2 files", "First thought", "Second thought");

	for (const thought of thoughts) thought.setHideThinkingBlock(false);
	assertOrder(lines(), "▾ Read 2 files", "First thought", "Second thought", "Middle reply.", "Other thought", "▸ Read 1 file");
	click("▾ Read 2 files");
	assertOrder(lines(), "First thought", "▸ Read 1 file", "Second thought");
});

test("Ctrl+O bypass preserves expanded members until an image splits the group", (t) => {
	let toolsExpanded = false;
	const { tui, chat, lines, view, click } = setup(t, { getToolsExpanded: () => toolsExpanded });
	const middle = read(tui, "b.ts");
	const calls = [read(tui, "a.ts"), middle, makeTool(tui, "bash", "c", { command: "ls" }, { finalResult: output("ok") })];
	const thoughts = calls.map((call, i) => {
		const thought = makeAssistant([{ type: "thinking", thinking: "Thought " + i }], false);
		chat.addChild(thought);
		chat.addChild(call);
		return thought;
	});
	click("▸ Ran 1 command");
	assert.equal(view().match(/▸ Read 1 file/g)?.length, 2);
	for (const thought of thoughts) thought.setHideThinkingBlock(true);
	click("Read(b.ts)");
	assertOrder(lines(), "▾ Worked", "Read(a.ts)", "NATIVE:read", "Bash(ls)");

	for (const thought of thoughts) thought.setHideThinkingBlock(false);
	assertOrder(lines(), "▾ Worked", "Thought 0", "Thought 1", "Thought 2");
	toolsExpanded = true;
	assert.doesNotMatch(view(), /[▾▸] Worked/);
	assertOrder(lines(), "Thought 0", "Read(a.ts)", "NATIVE:read", "Bash(ls)");
	toolsExpanded = false;
	assertOrder(lines(), "▾ Worked", "Thought 0", "Thought 1", "Thought 2");

	middle.setExpanded(false);
	middle.updateResult({ content: [{ type: "image", data: "AA==", mimeType: "image/png" }], isError: false });
	assertOrder(lines(), "Thought 0", "▸ Read 1 file", "Read(b.ts)", "▾ Ran 1 command", "Thought 2");
});

test("excluded tools stay native and failed edits omit diff stats as codemode results change", (t) => {
	const { tui, chat, lines, view } = setup(t);
	chat.addChild(read(tui, "a.ts"));
	chat.addChild(makeTool(tui, "read", "raw", { path: "raw.ts" }, { managed: false, finalResult: output("raw") }));
	chat.addChild(makeTool(tui, "edit", "edit", { path: "a.ts" }, {
		finalResult: { ...output("match failed"), details: { diff: "-1 a\n+1 b" }, isError: true },
	}));
	assertOrder(lines(), "▸ Read 1 file", "NATIVE:read", "▸ 1 edit · 1 failed");
	assert.doesNotMatch(view(), /Edited|\+1/);

	const call = { name: "bash", args: "{}", status: "ok" };
	const result = { ...output("finished"), details: { calls: [call] } };
	chat.addChild(makeTool(tui, "codemode", "script", { code: "await bash()" }, { finalResult: result }));
	assert.doesNotMatch(view(), /warning/);
	call.status = "error";
	assert.match(view(), /1 failed · 1 warning/);
	result.isError = true;
	assert.match(view(), /2 failed/);
	assert.doesNotMatch(view(), /warning/);
});

test("failures and cancellations stay visible in narrow live and folded headers", (t) => {
	let working = true;
	let glyphs = unicodeGlyphs;
	const { tui, chat, lines, view, click } = setup(t, { isAgentWorking: () => working, getGlyphs: () => glyphs() });
	chat.addChild(makeTool(tui, "bash", "error", { command: "echo " + "x".repeat(80) }, {
		finalResult: { ...output("expected failure\n\nCommand exited with code 1"), isError: true },
	}));
	assert.match(view(52), /✗ Bash\(.*Exited with code 1/);
	const call = { name: "bash", args: "{}", status: "cancelled" };
	const script = makeTool(tui, "codemode", "script", { code: "await " + "x".repeat(80) });
	const result = { ...output("caught"), details: { calls: [call] } };
	script.updateResult(result);
	chat.addChild(script);
	assert.match(view(52), /! Codemode.*1 cancelled/);
	for (const path of ["a", "b", "c"]) chat.addChild(read(tui, path));
	assertOrder(lines(), "● Working · 5 calls · 1 failed · 1 warning", "… 2 earlier calls", "Read(a)");
	for (const live of [true, false]) {
		working = live;
		glyphs = unicodeGlyphs;
		assert.match(view(14), /✗1 !1/);
		glyphs = asciiGlyphs;
		assert.match(view(14), /x1 !1/);
	}
	call.status = "error";
	script.updateResult(result);
	glyphs = unicodeGlyphs;
	assert.match(view(), /▸ Worked .*1 failed · 1 warning/);
	click("▸ Worked");
	assert.match(view(), /▾ Worked.*Bash\(.*Exited with code 1.*Codemode\(.*1 failed/s);
});

test("cleanup restores unwrapped methods, preserves later wrappers and requests a redraw", () => {
	const { tui, chatContainer: chat, getRenderRequests } = createFakeTui();
	const originalMouse = chat.handleMouse;
	const grouping = install(tui);
	assert.notEqual(chat.handleMouse, originalMouse);
	const wrapped = chat.render.bind(chat);
	const outer = (width: number) => wrapped(width);
	chat.render = outer;
	const before = getRenderRequests();
	grouping.cleanup();
	assert.ok(getRenderRequests() > before);
	assert.equal(chat.handleMouse, originalMouse);
	assert.equal(chat.render, outer);
	chat.addChild(read(tui, "a.ts"));
	const lines = chat.render(80).map(stripAnsi).join("\n");
	assert.match(lines, /Read\(a\.ts\)/);
	assert.doesNotMatch(lines, /▸ Read 1 file/);
});

test("runtime mode changes respect recorded end times and allow clicks before repaint", (t) => {
	const { tui, chatContainer: chat } = createFakeTui();
	const originalRender = chat.render;
	let enabled = false;
	const grouping = install(tui, { isEnabled: () => enabled });
	t.after(grouping.cleanup);
	assert.equal(grouping.ensureAttached(), false);
	assert.equal(chat.render, originalRender);

	const shell = makeTool(tui, "bash", "past", { command: "echo hi" }, { executionStarted: true, finalResult: output("hi") });
	setTiming(shell, 1000, 2500);
	chat.addChild(shell);
	const view = () => chat.render(100).map(stripAnsi).join("\n");
	enabled = true;
	grouping.refresh();
	assert.match(view(), /▸ Ran 1 command · 1\.5s/);
	enabled = false;
	grouping.refresh();
	assert.match(view(), /Bash\(echo hi\)/);
	enabled = true;
	grouping.refresh();
	assert.equal(chat.handleMouse(mouseEvent("click", 4, 1, { width: 100, height: 2 }))?.handled, true);
	assert.match(view(), /▾ Ran 1 command · 1\.5s[\s\S]*Bash\(echo hi\)/);
});

test("reusing a tool call ID keeps only the new preview in the live group", (t) => {
	for (const initiallyEnabled of [true, false]) {
		const { tui, chatContainer } = createFakeTui();
		let enabled = initiallyEnabled;
		let working = false;
		const grouping = install(tui, { isEnabled: () => enabled, isAgentWorking: () => working });
		t.after(grouping.cleanup);
		chatContainer.addChild(makeTool(tui, "bash", "call_0", { command: "sleep 10" }));
		const idle = chatContainer.render(100).map(stripAnsi).join("\n");
		assert.match(idle, /Bash\(sleep 10\)/);
		assert.doesNotMatch(idle, /Working/);

		working = true;
		grouping.beginRun();
		chatContainer.addChild(new UserMessageComponent("Next task"));
		grouping.noteRunToolCall("call_0");
		chatContainer.addChild(makeTool(tui, "read", "call_0", { path: "preview.ts" }));
		enabled = true;
		grouping.ensureAttached();

		const lines = chatContainer.render(100).map(stripAnsi);
		assert.equal(lines.filter((line) => line.includes("Working")).length, 1);
		assertOrder(lines, "Bash(sleep 10)", "Next task", "● Working · 1 call", "Read(preview.ts)");
	}
});

test("expanded writes keep pulsing while ended runs release previews and stop redrawing", async (t) => {
	let working = true;
	const live = setup(t, { isAgentWorking: () => working });
	const write = makeTool(live.tui, "write", "w", { path: "a.ts", content: "ok" }, { executionStarted: true });
	live.chat.addChild(write);
	live.click("● Working");
	assert.match(live.view(), /▾ Working · 1 call · \d+/);
	assert.doesNotMatch(live.view(), /Wrote 1 file/);

	const ended = setup(t);
	ended.grouping.beginRun();
	ended.grouping.noteRunToolCall("");
	ended.chat.addChild(makeTool(ended.tui, "read", "", { path: "preview.ts" }));
	ended.chat.addChild(read(ended.tui, "final.ts"));
	assert.match(ended.view(), /Working · 2 calls/);
	ended.grouping.endRun();
	ended.grouping.refresh();
	assertOrder(ended.lines(), "Read(preview.ts)", "▸ Read 1 file");
	assert.doesNotMatch(ended.view(), /Working|Read\(final\.ts\)/);

	// Observe both sessions over the same pulse, without assuming a particular elapsed-time unit.
	const liveRequests = live.getRenderRequests();
	const endedRequests = ended.getRenderRequests();
	await delay(1100);
	assert.ok(live.getRenderRequests() > liveRequests);
	assert.equal(ended.getRenderRequests(), endedRequests);
	write.updateResult(output("ok"));
	assert.match(live.view(), /▾ Working · 1 call/);
	working = false;
	assert.match(live.view(), /▾ Wrote 1 file/);
});

test("fullscreen TuiAltScreen routes scrolled clicks to folded group headers", (t) => {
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

	t.after(install(tui).cleanup);

	// Fill enough lines above the group so the ScrollView actually scrolls to a non-zero offset.
	for (let i = 0; i < 12; i++) {
		chatContainer.addChild(new UserMessageComponent(`Earlier prompt ${i}`));
	}
	chatContainer.addChild(read(tui, "a.ts"));
	chatContainer.addChild(read(tui, "b.ts"));

	tui.renderNow();
	assert.ok(scroll.scrollTop > 0, "ScrollView should be scrolled past top");
	const screenLines = tui.getScreenLines().map(stripAnsi);
	const headerRow = screenLines.findIndex((line) => line.includes("▸ Read 2 files"));
	assert.ok(headerRow >= 0, `expected folded header in scrolled viewport, got:\n${screenLines.join("\n")}`);

	native.handleMouseEvent({ button: 0, x: 4, y: headerRow, release: false });
	native.handleMouseEvent({ button: 0, x: 4, y: headerRow, release: true });
	tui.renderNow();
	assertOrder(tui.getScreenLines().map(stripAnsi), "▾ Read 2 files", "Read(a.ts)", "Read(b.ts)");
});

test("live minimal groups reserve thinking space without shifting scroll and release on settlement", (t) => {
	for (const peekLines of [0, 1, 2] as const) {
		const tui = new TuiAltScreen({ columns: 80, rows: 12, write() {} } as unknown as Terminal, false, undefined, { copyOnSelect: false });
		tui.requestRender = () => {};
		Object.assign(tui, { stopped: false, altScreenActive: true });
		const { documentContainer, chatContainer } = documentLayout();
		const { scroll, stack } = fullscreenLayout(documentContainer);
		tui.setLayoutRoot(stack);
		let working = true;
		t.after(install(tui, { isAgentWorking: () => working, getThinkingPeekLines: () => peekLines }).cleanup);
		for (let i = 0; i < 12; i++) chatContainer.addChild(new UserMessageComponent(`Prompt ${i}`));
		chatContainer.addChild(makeAssistant([{ type: "thinking", thinking: "plan" }]));
		for (const file of ["1.ts", "2.ts", "3.ts", "4.ts"]) chatContainer.addChild(read(tui, file));
		tui.renderNow();
		const top = scroll.scrollTop;
		assert.ok(top > 0);
		const check = () => { tui.renderNow(); assert.equal(scroll.scrollTop, top); };
		const next = makeAssistant([]);
		chatContainer.addChild(next);
		check();
		next.setHiddenThinkingLabel("~ think ⠋ a");
		next.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "a" }], stopReason: "stop" } as Message, true);
		check();
		if (peekLines === 2) { next.setHiddenThinkingLabel("~ think ⠙ a\n          b"); check(); }
		next.setHiddenThinkingLabel("~ think ✓");
		check();
		chatContainer.addChild(read(tui, "5.ts"));
		check();
		working = false;
		tui.renderNow();
		assert.match(chatContainer.render(80).map(stripAnsi).at(-1)!, /▸ Read 5 files/);
		chatContainer.addChild(makeAssistant([{ type: "text", text: "Done." }]));
		tui.renderNow();
		const tail = chatContainer.render(80).map(stripAnsi).slice(-3);
		assert.match(tail[0]!, /▸ Read 5 files/);
		assert.equal(tail[1], "");
		assert.match(tail[2]!, /Done\./);
	}
});

test("thinking reservation keeps clicks and wrapping intact, and skips non-thinking or released states", (t) => {
	let peekLines = 2;
	const { tui, chat, lines, click } = setup(t, { isAgentWorking: () => true, getThinkingPeekLines: () => peekLines });
	const assistants = () => chat.children.filter((c): c is AssistantMessageComponent => c instanceof AssistantMessageComponent);
	chat.addChild(read(tui, "a.ts"));
	assert.notEqual(lines().at(-1), "");

	chat.addChild(makeAssistant([{ type: "thinking", thinking: "Deep analysis" }]));
	const base = lines();
	assert.equal(base.at(-2)?.trim(), "Thinking...");
	assert.equal(base.at(-1), "");
	assert.equal(chat.handleMouse(mouseEvent("click", 4, base.length - 1, { width: 100, height: base.length })), undefined);
	click("Thinking...", 2);
	assert.equal(lines().length, base.length);
	click("Deep analysis", 2);
	assert.equal(lines().at(-2)?.trim(), "Thinking...");
	click("Thinking...", 2);
	chat.addChild(read(tui, "b.ts"));
	const absorbed = lines();
	assert.deepEqual(absorbed.slice(-3), ["", "", ""]);
	const second = makeAssistant([{ type: "thinking", thinking: "Next" }]);
	chat.addChild(second);
	assert.equal(lines().length, absorbed.length);

	second.setHiddenThinkingLabel("one two three four five six seven eight");
	assert.ok(lines(12).some((line) => line.includes("eight")));

	chat.addChild(read(tui, "c.ts"));
	peekLines = 0;
	for (const a of assistants()) a.setHiddenThinkingLabel("");
	assert.notEqual(lines().at(-1), "");
	for (const a of assistants()) a.setHiddenThinkingLabel("Thinking...");
	assert.deepEqual(lines().slice(-2), ["", ""]);
	for (const a of assistants()) a.setHideThinkingBlock(false);
	assert.notEqual(lines().at(-1), "");
	for (const a of assistants()) a.setHideThinkingBlock(true);
	click("● Working");
	assert.notEqual(lines().at(-1), "");
});
