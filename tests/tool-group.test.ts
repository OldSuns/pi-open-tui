import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, Text, TuiAltScreen, VStack, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { installToolGrouping } from "../extensions/open-tui/tool-group.ts";
import { createCompactRenderers } from "../extensions/open-tui/tool-view.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import { mouseEvent, plainTheme } from "./fixtures/test-helpers.ts";

initTheme();

const unicodeGlyphs = () => resolveGlyphs("unicode");
const asciiGlyphs = () => resolveGlyphs("ascii");
type Options = Partial<Parameters<typeof installToolGrouping>[0]>;

function install(tui: TUI, options: Options = {}) {
	return installToolGrouping({
		getTui: () => tui, getTheme: () => plainTheme, getGlyphs: unicodeGlyphs,
		isEnabled: () => true, isAgentWorking: () => false, getToolsExpanded: () => false, pulseIntervalMs: 25,
		...options,
	});
}

function documentLayout() {
	const chat = new Container(), document = new Container();
	for (const child of [new Container(), new Container(), chat]) document.addChild(child);
	return { document, chat };
}

function setup(t: TestContext, options: Options = {}) {
	const { document, chat } = documentLayout();
	const root = new Container();
	root.addChild(document);
	root.addChild(new Container());
	let requests = 0;
	const tui = Object.assign(root, { requestRender() { requests++; } }) as unknown as TUI;
	const originalMouse = chat.handleMouse;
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
	return { tui, chat, grouping, originalMouse, getRenderRequests: () => requests, lines, view, click };
}

function output(text: string) {
	return { content: [{ type: "text" as const, text }], isError: false };
}

type Result = Parameters<ToolExecutionComponent["updateResult"]>[0];

function makeTool(
	tui: TUI, name: string, id: string, args: Record<string, unknown>,
	options: { managed?: boolean; executionStarted?: boolean; finalResult?: Result } = {},
) {
	const native: ToolRenderers = {
		renderCall: () => new Text(`NATIVE:${name}`, 0, 0),
		renderResult: () => new Text(`NATIVE-RESULT:${name}`, 0, 0),
	};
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
		const index = lines.findIndex((line, i) => i > previous && line.includes(label));
		assert.ok(index > previous, `expected ${labels.join(" before ")}:\n${lines.join("\n")}`);
		previous = index;
	}
}

test("folding a live group preserves Pi children and resets expansion on session reset", (t) => {
	let working = true;
	const { tui, chat, grouping, lines, view, click } = setup(t, { isAgentWorking: () => working });
	const edit = makeTool(tui, "edit", "edit", { path: "a" }, { executionStarted: true });
	const children = [read(tui, "a"), read(tui, "b"), edit];
	for (const child of children) chat.addChild(child);
	const original = chat.children;
	assertOrder(lines(), "● Working · 3 calls", "Read(a)", "Edit(a)");
	edit.updateResult({ ...output("Edited"), details: { diff: "-2 old\n+2 new1\n+3 new2" } });
	working = false;
	assert.match(view(), /▸ Worked · 2 reads · 1 edit \(\+2 −1\)/);
	click("▸ Worked");
	assertOrder(lines(), "▾ Worked", "Read(a)", "Read(b)", "Edit(a)");
	assert.equal(chat.children, original);
	assert.deepEqual(original, children);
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
});

test("live and settled snapshots track reused results, deferred args and in-place image changes", (t) => {
	const { tui, chat, view } = setup(t);
	const args = { command: "old" };
	const shell = makeTool(tui, "bash", "live", args, { executionStarted: true });
	const result = output("first");
	shell.updateResult(result, true);
	chat.addChild(shell);
	assert.match(view(), /Bash\(old\)[\s\S]*first/);
	args.command = "complete";
	shell.updateArgs(args);
	shell.setArgsComplete();
	result.content[0].text = "second";
	assert.match(view(), /Bash\(complete\)[\s\S]*second/);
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
	text.text = "stream one";
	reply.updateContent(message, true);
	footer.setText("after");
	assertOrder(view().split("\n"), "▸ Read 1 file", "stream one", "▸ Read 1 file", "after");
	text.text = "";
	reply.updateContent(message, false);
	assert.match(view(), /▸ Read 2 files/);
});

test("Ctrl+T splits timed groups and preserves expansion on merge", (t) => {
	const { tui, chat, lines, click } = setup(t);
	const a = read(tui, "a.ts");
	const thought = makeAssistant([{ type: "thinking", thinking: "Next step" }]);
	const b = makeTool(tui, "bash", "b", { command: "ls" }, { finalResult: output("ok") });
	setTiming(a, 1000, 2000);
	setTiming(b, 5000, 6000);
	for (const child of [a, thought, b]) chat.addChild(child);
	assertOrder(lines(), "▸ Worked · 1 read · 1 shell · 5.0s");
	thought.setHideThinkingBlock(false);
	assertOrder(lines(), "▸ Read 1 file · 1.0s", "Next step", "▸ Ran 1 command · 1.0s");
	click("▸ Ran 1 command");
	thought.setHideThinkingBlock(true);
	assertOrder(lines(), "▾ Worked", "Read(a.ts)", "Bash(ls)");
});

test("local thinking follows group clicks and Ctrl+T releases globally visible thoughts on collapse", (t) => {
	const { tui, chat, lines, click } = setup(t);
	const thoughts = ["First thought", "Second thought"].map((thinking, i) => {
		const thought = makeAssistant([{ type: "thinking", thinking }]);
		chat.addChild(thought);
		chat.addChild(read(tui, i + ".ts"));
		return thought;
	});
	click("▸ Read 2 files");
	click("Thinking...", 2);
	click("Thinking...", 2);
	assertOrder(lines(), "▾ Read 2 files", "First thought", "Second thought");
	for (const thought of thoughts) thought.setHideThinkingBlock(false);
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

test("cleanup restores unwrapped methods, preserves later wrappers and requests a redraw", (t) => {
	const { tui, chat, grouping, getRenderRequests, originalMouse } = setup(t);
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

test("reusing a tool call ID keeps only the new preview in the live group", (t) => {
	for (const initiallyEnabled of [true, false]) {
		let enabled = initiallyEnabled, working = false;
		const { tui, chat, grouping, lines, view } = setup(t, { isEnabled: () => enabled, isAgentWorking: () => working });
		chat.addChild(makeTool(tui, "bash", "call_0", { command: "sleep 10" }));
		assert.doesNotMatch(view(), /Working/);
		working = true;
		grouping.beginRun();
		chat.addChild(new UserMessageComponent("Next task"));
		grouping.noteRunToolCall("call_0");
		chat.addChild(makeTool(tui, "read", "call_0", { path: "preview.ts" }));
		enabled = true;
		grouping.ensureAttached();
		assert.equal(view().match(/Working/g)?.length, 1);
		assertOrder(lines(), "Bash(sleep 10)", "Next task", "● Working · 1 call", "Read(preview.ts)");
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
	await delay(60);
	assert.ok(live.getRenderRequests() > liveRequests);
	assert.equal(ended.getRenderRequests(), endedRequests);
	write.updateResult(output("ok"));
	assert.match(live.view(), /▾ Working · 1 call/);
	working = false;
	assert.match(live.view(), /▾ Wrote 1 file/);
});

function fullscreen(t: TestContext, options: Options = {}) {
	const tui = new TuiAltScreen({ columns: 80, rows: 12, write() {} } as unknown as Terminal, false, undefined, { copyOnSelect: false });
	tui.requestRender = () => {};
	Object.assign(tui, { stopped: false, altScreenActive: true });
	const { document, chat } = documentLayout();
	const scroll = new ScrollView(document, { follow: "end", primary: true });
	const dock = new VStack([{ component: new Text("dock", 0, 0), shrink: 1 }]);
	const stack = new VStack([
		{ component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);
	tui.setLayoutRoot(stack);
	t.after(install(tui, options).cleanup);
	for (let i = 0; i < 12; i++) chat.addChild(new UserMessageComponent("Prompt " + i));
	return { tui, chat, scroll };
}

test("fullscreen TuiAltScreen routes scrolled clicks to folded group headers", (t) => {
	const { tui, chat, scroll } = fullscreen(t);
	for (const path of ["a.ts", "b.ts"]) chat.addChild(read(tui, path));
	tui.renderNow();
	assert.ok(scroll.scrollTop > 0);
	const y = tui.getScreenLines().map(stripAnsi).findIndex(line => line.includes("▸ Read 2 files"));
	assert.ok(y >= 0);
	const native = tui as unknown as {
		handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
	};
	for (const release of [false, true]) native.handleMouseEvent({ button: 0, x: 4, y, release });
	tui.renderNow();
	assertOrder(tui.getScreenLines().map(stripAnsi), "▾ Read 2 files", "Read(a.ts)", "Read(b.ts)");
});

test("live minimal groups reserve thinking space without shifting scroll and release on settlement", (t) => {
	for (const peekLines of [0, 1, 2] as const) {
		let working = true;
		const { tui, chat: chatContainer, scroll } = fullscreen(t, {
			isAgentWorking: () => working, getThinkingPeekLines: () => peekLines,
		});
		chatContainer.addChild(makeAssistant([{ type: "thinking", thinking: "plan" }]));
		for (const file of ["1.ts", "2.ts", "3.ts", "4.ts"]) chatContainer.addChild(read(tui, file));
		tui.renderNow();
		const top = scroll.scrollTop;
		assert.ok(top > 0);
		const check = () => { tui.renderNow(); assert.equal(scroll.scrollTop, top); };
		const next = makeAssistant([]);
		chatContainer.addChild(next);
		check();
		next.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "a" }], stopReason: "stop" } as Message, true);
		for (const label of ["~ think ⠋ a", peekLines === 2 ? "~ think ⠙ a\n          b" : "~ think ✓"]) {
			next.setHiddenThinkingLabel(label);
			check();
		}
		chatContainer.addChild(read(tui, "5.ts"));
		check();
		working = false;
		tui.renderNow();
		assert.match(chatContainer.render(80).map(stripAnsi).at(-1)!, /▸ Read 5 files/);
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
