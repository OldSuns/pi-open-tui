import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AssistantMessageComponent, initTheme, UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createAssistantFrame } from "../extensions/open-tui/assistant-frame.ts";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { installToolGrouping } from "../extensions/open-tui/tool-group.ts";
import { stripAnsi, visibleWidth } from "../extensions/open-tui/utils.ts";
import { mouseEvent } from "./fixtures/test-helpers.ts";

initTheme();

const MUTED = "\x1b[90m";
const SUCCESS = "\x1b[32m";

// Every theme token paints a distinguishable SGR code so assertions can tell the border colors apart.
function ansiTheme(): Theme {
	const codes: Record<string, string> = { borderMuted: MUTED, success: SUCCESS };
	return {
		colors: {},
		fg: (color: string, text: string) => `${codes[color] ?? ""}${text}\x1b[0m`,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
	} as unknown as Theme;
}

type Message = Parameters<AssistantMessageComponent["updateContent"]>[0];

function makeAssistant(content: Message["content"], stopReason = "stop") {
	const component = new AssistantMessageComponent(undefined, true, undefined, "Thinking...", 1);
	component.updateContent({ role: "assistant", content, stopReason } as Message);
	return component;
}

function boxRanges(plain: readonly string[]) {
	const ranges: { start: number; end: number }[] = [];
	for (let i = 0; i < plain.length; i++) {
		if (!plain[i].startsWith("╭")) continue;
		const end = plain.findIndex((line, index) => index > i && line.startsWith("╰"));
		assert.ok(end > i, `unclosed frame at line ${i}`);
		ranges.push({ start: i, end });
		i = end;
	}
	return ranges;
}

function makeChat(t: TestContext, options: { working?: () => boolean; framing?: () => boolean } = {}) {
	const chat = new Container();
	const document = new Container();
	document.addChild(new Container()); // Header
	document.addChild(new Container()); // Loaded resources
	document.addChild(chat);
	const root = new Container();
	root.addChild(document);
	const tui = Object.assign(root, { requestRender() {} }) as unknown as TUI;
	const grouping = installToolGrouping({
		getTui: () => tui,
		getTheme: () => ansiTheme(),
		getGlyphs: () => resolveGlyphs("unicode"),
		isEnabled: () => true,
		isAgentWorking: () => options.working?.() ?? false,
		getToolsExpanded: () => false,
		isMessageFrameEnabled: options.framing ?? (() => true),
	});
	t.after(grouping.cleanup);
	return { chat, rendering: (width = 60) => chat.render(width) };
}

test("assistant frame draws a rounded border around the child at the reduced width", () => {
	const widths: number[] = [];
	const child: Component = {
		render: (width) => {
			widths.push(width);
			return [`child ${width}`, "second line"];
		},
		invalidate() {},
	};
	const frame = createAssistantFrame(child, () => ansiTheme());
	frame.update("final");
	const lines = frame.render(20);
	assert.deepEqual(widths, [16]);
	const plain = lines.map(stripAnsi);
	assert.equal(plain.length, 4);
	assert.equal(plain[0], `╭${"─".repeat(18)}╮`);
	assert.equal(plain[3], `╰${"─".repeat(18)}╯`);
	assert.match(plain[1], /^│ child 16 +│$/);
	assert.match(plain[2], /^│ second line +│$/);
	for (const line of plain) assert.equal(visibleWidth(line), 20);
	assert.ok(lines[0].startsWith(`${SUCCESS}╭`) && lines[3].startsWith(`${SUCCESS}╰`));
	frame.update("intermediate");
	const intermediate = frame.render(20);
	assert.ok(intermediate[0].startsWith(`${MUTED}╭`) && intermediate[3].startsWith(`${MUTED}╰`));
});

test("assistant frame forwards clicks inside the border with shifted coordinates", () => {
	const events: TuiMouseEvent[] = [];
	const child: Component = {
		render: () => ["one", "two"],
		invalidate() {},
		handleMouse: (event) => {
			events.push(event);
			return { handled: true };
		},
	};
	const frame = createAssistantFrame(child, () => ansiTheme());
	frame.render(30);
	assert.equal(frame.handleMouse(mouseEvent("click", 0, 0)), undefined);
	assert.equal(frame.handleMouse(mouseEvent("click", 1, 1)), undefined);
	assert.deepEqual(frame.handleMouse(mouseEvent("click", 5, 2)), { handled: true });
	assert.equal(events.length, 1);
	assert.equal(events[0].x, 3);
	assert.equal(events[0].y, 1);
	assert.equal(events[0].width, 26);
	assert.equal(events[0].height, 2);
	assert.equal(frame.handleMouse(mouseEvent("click", 5, 3)), undefined);
});

test("assistant frame leaves image lines and narrow widths unframed", () => {
	const imageLine = "\x1b_Gf=32;AAAA\x1b\\";
	const widths: number[] = [];
	const forwarded: TuiMouseEvent[] = [];
	const child: Component = {
		render: (width) => {
			widths.push(width);
			return width < 10 ? ["narrow"] : [imageLine];
		},
		invalidate() {},
		handleMouse: (event) => {
			forwarded.push(event);
			return { handled: true };
		},
	};
	const frame = createAssistantFrame(child, () => ansiTheme());
	assert.deepEqual(frame.render(20), [imageLine]);
	assert.deepEqual(widths, [16, 20]);
	assert.deepEqual(frame.render(6), ["narrow"]);
	assert.deepEqual(widths, [16, 20, 6]);
	frame.render(20);
	const event = mouseEvent("click", 4, 2, { width: 20, height: 1 });
	assert.deepEqual(frame.handleMouse(event), { handled: true });
	assert.equal(forwarded[0], event);
});

test("assistant frame keeps OSC 133 markers at line starts and reuses unchanged lines", () => {
	const source = ["\x1b]133;A\x07first", "middle", "\x1b]133;B\x07\x1b]133;C\x07last"];
	let renders = 0;
	const child: Component = {
		render: () => {
			renders++;
			return source;
		},
		invalidate() {},
	};
	const frame = createAssistantFrame(child, (() => {
		const theme = ansiTheme();
		return () => theme;
	})());
	const first = frame.render(20);
	assert.ok(first[1].startsWith("\x1b]133;A\x07"));
	assert.ok(stripAnsi(first[1]).startsWith("│ first"));
	assert.ok(first[3].startsWith("\x1b]133;B\x07\x1b]133;C\x07"));
	assert.equal(frame.render(20), first);
	assert.equal(renders, 2);
	frame.update("final");
	assert.notEqual(frame.render(20), first);
});

test("assistant frame trims Pi's leading spacer and moves the zone start to the first text line", () => {
	const child: Component = {
		render: () => ["\x1b]133;A\x07", "first", "last"],
		invalidate() {},
	};
	const frame = createAssistantFrame(child, () => ansiTheme());
	const lines = frame.render(20).map(stripAnsi);
	assert.deepEqual(lines, [
		`╭${"─".repeat(18)}╮`,
		`│ ${"first".padEnd(16)} │`,
		`│ ${"last".padEnd(16)} │`,
		`╰${"─".repeat(18)}╯`,
	]);
	const raw = frame.render(20);
	assert.ok(raw[1].startsWith("\x1b]133;A\x07"));
});

test("minimal tool view frames intermediate narration muted and the final reply green", (t) => {
	const { chat, rendering } = makeChat(t);
	chat.addChild(makeAssistant([
		{ type: "text", text: "Root cause is A." },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
	] as Message["content"]));
	chat.addChild(makeAssistant([{ type: "text", text: "Not A after all." }]));
	const raw = rendering();
	const plain = raw.map(stripAnsi);
	const boxes = boxRanges(plain);
	assert.equal(boxes.length, 2);
	assert.ok(raw[boxes[0].start].startsWith(`${MUTED}╭`));
	assert.ok(raw[boxes[0].end].startsWith(`${MUTED}╰`));
	assert.ok(raw[boxes[1].start].startsWith(`${SUCCESS}╭`));
	assert.ok(raw[boxes[1].end].startsWith(`${SUCCESS}╰`));
	const muted = plain.findIndex((line) => line.includes("Root cause is A."));
	const accent = plain.findIndex((line) => line.includes("Not A after all."));
	assert.ok(muted > boxes[0].start && muted < boxes[0].end);
	assert.ok(accent > boxes[1].start && accent < boxes[1].end);
	assert.equal(muted, boxes[0].start + 1);
	assert.equal(accent, boxes[1].start + 1);
	for (const line of plain) assert.ok(visibleWidth(line) <= 60);
});

test("a streaming reply stays muted until it settles without tool calls", (t) => {
	let working = true;
	const { chat, rendering } = makeChat(t, { working: () => working });
	const content = [{ type: "text" as const, text: "Streaming answer." }];
	const message = { role: "assistant", content, stopReason: "stop" } as Message;
	const reply = makeAssistant([]);
	chat.addChild(reply);
	reply.updateContent(message, true);
	const borderOf = () => {
		const raw = rendering();
		const boxes = boxRanges(raw.map(stripAnsi));
		assert.equal(boxes.length, 1);
		return raw[boxes[0].start];
	};
	assert.ok(borderOf().startsWith(`${MUTED}╭`));
	working = false;
	reply.updateContent(message, false);
	assert.ok(borderOf().startsWith(`${SUCCESS}╭`));
});

test("error, truncated and aborted endings keep the muted frame", (t) => {
	const { chat, rendering } = makeChat(t);
	for (const stopReason of ["error", "aborted", "length"]) {
		chat.addChild(makeAssistant([{ type: "text", text: `stopped by ${stopReason}` }], stopReason));
	}
	const raw = rendering();
	const boxes = boxRanges(raw.map(stripAnsi));
	assert.equal(boxes.length, 3);
	for (const box of boxes) assert.ok(raw[box.start].startsWith(`${MUTED}╭`), raw[box.start]);
});

test("user messages stay unframed and the setting turns framing off", (t) => {
	const { chat, rendering } = makeChat(t);
	chat.addChild(new UserMessageComponent("please check the logs"));
	chat.addChild(makeAssistant([{ type: "text", text: "Done." }]));
	const plain = rendering().map(stripAnsi);
	const question = plain.findIndex((line) => line.includes("please check the logs"));
	assert.ok(question > 0);
	assert.equal(plain[question - 1].startsWith("╭"), false);
	assert.equal(boxRanges(plain).length, 1);
	assert.ok(boxRanges(plain)[0].start > question);

	const off = makeChat(t, { framing: () => false });
	off.chat.addChild(makeAssistant([{ type: "text", text: "Done." }]));
	const unframed = off.rendering().map(stripAnsi);
	assert.equal(unframed.some((line) => line.startsWith("╭")), false);
	assert.ok(unframed.some((line) => line.includes("Done.")));
});
