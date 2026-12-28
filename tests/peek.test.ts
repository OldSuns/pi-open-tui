import assert from "node:assert/strict";
import test from "node:test";
import { setCapabilityOverrides, Text, visibleWidth } from "@earendil-works/pi-tui";
import {
	buildPeekLabel,
	clipTail,
	collectPeekParts,
	createPeekState,
	peekTail,
	reducePeek,
} from "../extensions/open-tui/peek.ts";
import type { IconGlyphs } from "../extensions/open-tui/icons.ts";
import { sanitizeStatus, stripAnsi } from "../extensions/open-tui/utils.ts";

// Chalk detects color support at import time, including in non-TTY test runs.
const { FORCE_COLOR, NO_COLOR } = process.env;
delete process.env.NO_COLOR;
process.env.FORCE_COLOR = "1";
const { initTheme, theme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
if (FORCE_COLOR === undefined) delete process.env.FORCE_COLOR;
else process.env.FORCE_COLOR = FORCE_COLOR;
if (NO_COLOR !== undefined) process.env.NO_COLOR = NO_COLOR;
initTheme("dark");

const glyphs = { thinking: "~", done: "+" } as IconGlyphs;

function preview(tail: string, lines = 1, width = 80): string {
	return buildPeekLabel({ phase: "thinking", tail }, 0, glyphs, width, lines, theme);
}

// Content collection.
test("collectPeekParts joins thinking and answer text, ignoring other parts", () => {
	const parts = collectPeekParts([
		{ type: "thinking", thinking: "alpha" },
		{ type: "text", text: "answer" },
		{ type: "toolCall", id: "x", name: "read", arguments: {} },
		{ type: "thinking", thinking: " beta" },
	]);
	assert.deepEqual(parts, { thinking: "alpha\n\nbeta", text: "answer" });
});

test("collectPeekParts tolerates non-array content", () => {
	assert.deepEqual(collectPeekParts(undefined), { thinking: "", text: "" });
	assert.deepEqual(collectPeekParts("nope"), { thinking: "", text: "" });
});

test("collectPeekParts ignores non-string fields without coercing or throwing", () => {
	assert.deepEqual(
		collectPeekParts([
			{ type: "thinking", thinking: Symbol("invalid"), text: "fallback" },
			{ type: "thinking", thinking: { invalid: true }, text: " next" },
			{ type: "text", text: { invalid: true } },
			{ type: "text", text: Symbol("invalid") },
		]),
		{ thinking: "fallback\n\nnext", text: "" },
	);
});

test("cumulative updates extend one thought and keep independent titles separated", () => {
	const first = { type: "thinking", thinking: "**Title" };
	let state = reducePeek(createPeekState(), collectPeekParts([first]));
	assert.equal(state.tail, "**Title");
	first.thinking += " A**";
	state = reducePeek(state, collectPeekParts([first, { type: "thinking", thinking: "  " }]));
	assert.equal(state.tail, "**Title A**");
	const parts = collectPeekParts([first, { type: "thinking", thinking: "**Title B**" }]);
	assert.equal(parts.thinking, "**Title A**\n\n**Title B**");
	state = reducePeek(state, parts);
	assert.equal(stripAnsi(preview(state.tail)), "~ think ⠋ Title B");
	assert.equal(stripAnsi(preview(state.tail, 2)), "~ think ⠋ Title A\n          Title B");
});

// Logical tails and display-width clipping.
for (const [name, source, count, expected] of [
	["last logical line", "first line\nsecond line here", 1, "second line here"],
	["last two nonempty lines preserve a paragraph break", "first\nsecond\n\nthird", 2, "second\n\nthird"],
	["collapsed whitespace", "  padded   text  \n", 1, "padded text"],
	["blank input", "   ", 1, ""],
	["empty input", "", 1, ""],
] as const) {
	test(`peekTail: ${name}`, () => assert.equal(peekTail(source, count), expected));
}

test("peekTail keeps the full tail; width bounding is clipTail's job", () => {
	assert.equal(peekTail("x".repeat(500)).length, 500);
});

test("clipTail keeps the end of long text within budget", () => {
	const tail = clipTail("x".repeat(500), 10);
	assert.equal(tail, "…" + "x".repeat(9));
});

test("clipTail truncates wide CJK text by visible width, not code points", () => {
	const tail = clipTail("思".repeat(100), 10);
	// budget 10 → 1 col for "…" + 4 wide chars (8 cols) = 9 visible columns
	assert.equal(tail, "…" + "思".repeat(4));
	assert.ok(visibleWidth(tail) <= 10);
});

for (const [name, source, budget, expected] of [
	["fitting Latin text", "short", 10, "short"],
	["fitting CJK text", "思思", 4, "思思"],
	["zero-width prefix with Latin", "\u200babc", 3, "\u200babc"],
	["zero-width prefix with CJK", "\u200b思", 2, "\u200b思"],
	["zero budget", "abc", 0, ""],
	["negative budget", "abc", -5, ""],
	["empty input", "", 5, ""],
	["ellipsis-only budget", "abcdef", 1, "…"],
] as const) {
	test(`clipTail: ${name}`, () => assert.equal(clipTail(source, budget), expected));
}

test("clipTail preserves complete graphemes at the tail boundary", () => {
	for (const grapheme of ["😀", "👩‍💻", "e\u0301"]) {
		const tail = clipTail(grapheme.repeat(50), 5);
		assert.equal(tail, "…" + grapheme.repeat(Math.floor(4 / visibleWidth(grapheme))));
		assert.ok(visibleWidth(tail) <= 5);
	}
});

test("clipTail preserves ANSI styles across wide chars and falls back when styles split a grapheme", () => {
	const styled = theme.bold("abc思考");
	assert.equal(clipTail(styled, 4), "…" + theme.bold("考"));
	assert.equal(clipTail(styled, 5), "…" + theme.bold("思考"));

	const split = "abc👩" + theme.bold("\u200d💻") + "z";
	assert.equal(clipTail(split, 6), "abc👩‍💻z");
	for (const [budget, expected] of [[1, "…"], [2, "…z"], [4, "…👩‍💻z"]] as const) {
		assert.equal(clipTail(split, budget), expected);
	}
	const single = preview("abc👩`\u200d💻`z", 1, 16);
	assert.equal(stripAnsi(single), "~ think ⠋ abc👩‍💻z");
	assert.ok(visibleWidth(single) <= 16);
	const rows = preview("abc👩`\u200d💻`z", 2, 13).split("\n");
	assert.deepEqual(rows.map(stripAnsi), ["~ think ⠋ abc", "          👩‍💻z"]);
	assert.ok(rows.every((row) => visibleWidth(row) <= 13));
});

test("peek renders native Markdown styles, keeps unfinished emphasis, and strips link OSC 8", () => {
	const bold = preview("中文**“加粗”**测试");
	assert.equal(stripAnsi(bold), "~ think ⠋ 中文“加粗”测试");
	assert.ok(bold.includes("\x1b[1m"));
	assert.ok(preview("`code`").includes(theme.fg("mdCode", "code")));
	assert.ok(preview("# Heading").includes(theme.underline("Heading")));
	assert.ok(preview("~~old~~").includes("\x1b[9m"));
	assert.equal(stripAnsi(preview("**Assessing")), "~ think ⠋ **Assessing");

	try {
		for (const hyperlinks of [true, false]) {
			setCapabilityOverrides({ hyperlinks });
			const label = preview("左[链接](https://example.org)右");
			assert.equal(stripAnsi(label), "~ think ⠋ 左链接右");
			assert.ok(!label.includes("\x1b]"));
		}
	} finally {
		setCapabilityOverrides({});
	}
});

test("peek isolates blocks and fences without Setext, continuation or closed-fence leaks", () => {
	assert.equal(stripAnsi(preview("```js\n**literal**", 2)), "~ think ⠋   **literal**");
	assert.equal(stripAnsi(preview("foo\n```")), "~ think ⠋ foo");
	assert.equal(stripAnsi(preview("```\n**next**")), "~ think ⠋ next");

	const closed = reducePeek(createPeekState(), { thinking: "```js\ncode\n```\n**next**", text: "" });
	for (const lines of [1, 2]) {
		const label = buildPeekLabel(closed, 0, glyphs, 80, lines, theme);
		assert.equal(stripAnsi(label), lines === 1 ? "~ think ⠋ next" : "~ think ⠋ code\n          next");
		assert.ok(label.includes("\x1b[1m"));
	}

	const splitBlocks = reducePeek(createPeekState(), collectPeekParts([
		{ type: "thinking", thinking: "```js" },
		{ type: "thinking", thinking: "**b**" },
	]));
	assert.equal(stripAnsi(preview(splitBlocks.tail, 2)), "~ think ⠋ b");

	for (const [first, second] of [
		["test", "---"],
		["test", "==="],
		["> a", "b"],
		["- a", "b"],
		["a|b", "---|---"],
	]) {
		const rows = stripAnsi(preview(first + "\n" + second, 2)).split("\n");
		assert.equal(rows[0], stripAnsi(preview(first)));
		assert.equal(rows[1], stripAnsi(preview(second)).replace("~ think ⠋ ", "          "));
	}
});

test("peek bounds prefixes, horizontal rules, deep nesting, oversized lines, and styled deltas", () => {
	assert.equal(stripAnsi(preview(">abcdefghijklmnop", 1, 22)), "~ think ⠋ …fghijklmnop");
	assert.equal(stripAnsi(preview("test\n\n---", 2, 22)), "~ think ⠋ test\n          " + "─".repeat(12));
	assert.equal(stripAnsi(preview("test\n\n> ---", 2, 22)), "~ think ⠋ test\n          │ " + "─".repeat(10));

	for (const nested of [">".repeat(500) + "ok", "- " + ">".repeat(300) + "ok", "\x1b[31m" + ">".repeat(1998) + "ok\x1b[0m"]) {
		assert.equal(preview(nested, 1, 22), "~ think ⠋ …>>>>>>>>>ok");
	}

	const limit = "x".repeat(1994) + "**OK**";
	const [parsed, plain] = stripAnsi(preview(limit + "\n" + "x" + limit, 2, 2030)).split("\n");
	assert.ok(parsed.endsWith("OK") && plain.endsWith("**OK**"));

	for (const lines of [1, 2]) {
		for (const width of [8, 12, 30]) {
			const label = preview("**" + "思考".repeat(60) + "NEW_DELTA**", lines, width);
			const rows = label.split("\n");
			assert.ok(rows.length <= lines && rows.every((row) => visibleWidth(row) <= width));
			if (width >= 30) assert.ok(stripAnsi(label).endsWith("NEW_DELTA"));
		}
	}
});

test("peek isolates multi-row SGR in native Text and strips multi-line terminal sequences", () => {
	const rows = new Text(theme.italic(theme.fg("thinkingText", preview("**A**\n…B", 2))), 0, 0).render(80);
	assert.equal(rows.length, 2);
	assert.ok(rows[0].includes("\x1b[1m") && rows[0].includes("\x1b[0m"));
	const beforeIndent = rows[1].slice(0, rows[1].indexOf(" "));
	assert.ok(beforeIndent.includes(theme.getFgAnsi("thinkingText")) && beforeIndent.includes("\x1b[3m"));
	assert.doesNotMatch(beforeIndent, /\x1b\[1[;m]/);
	assert.equal(stripAnsi(rows[1]).trim(), "…B");

	const dirty = "previous\n\x1b]0;hidden\nsecret\x07\x1b[2J\x9b31m**safe**\x1b[0m\x00end";
	const state = reducePeek(createPeekState(), { thinking: dirty, text: "" });
	assert.equal(preview(state.tail, 2), preview("previous\n**safe** end", 2));
	assert.equal(preview(dirty, 2), preview("previous\n**safe** end", 2));
});

// Labels and streaming state transitions.
test("buildPeekLabel renders each phase", () => {
	const state = createPeekState();
	assert.equal(buildPeekLabel(state, 0, glyphs, 80), "~ think ·");

	state.phase = "thinking";
	state.tail = "deriving";
	assert.equal(buildPeekLabel(state, 1, glyphs, 80), "~ think ⠙ deriving");

	state.phase = "done";
	assert.equal(buildPeekLabel(state, 2, glyphs, 80), "~ think +");
});

test("buildPeekLabel aligns the latest thought with the previous thought", () => {
	const label = buildPeekLabel(
		{ phase: "thinking", tail: "previous thought\nlatest thought" },
		0,
		glyphs,
		80,
		2,
	);
	const [previous, latest] = label.split("\n");
	assert.ok(previous !== undefined && latest !== undefined);
	assert.equal(previous.indexOf("previous thought"), latest.indexOf("latest thought"));
});

test("buildPeekLabel wraps an overflowing latest thought instead of keeping the previous one", () => {
	const label = buildPeekLabel(
		{ phase: "thinking", tail: "previous thought\nabcdefghijklmnopqrstuvwxyz" },
		0,
		glyphs,
		30,
		2,
	);
	const [first, second] = label.split("\n");
	assert.ok(first !== undefined && second !== undefined);
	assert.ok(!label.includes("previous thought"));
	assert.match(first, /~ think ⠋ abcdefghijklmnopqrst/);
	assert.match(second, /uvwxyz$/);
	assert.equal(first.indexOf("abcdefghijklmnopqrst"), second.indexOf("uvwxyz"));
});

test("buildPeekLabel follows new deltas after a long thought fills both rows", () => {
	for (const thought of ["word ".repeat(200), "思考".repeat(500), "x".repeat(1000)]) {
		const before = buildPeekLabel({ phase: "thinking", tail: thought }, 0, glyphs, 30, 2);
		for (const delta of ["NEW", "NEW_DELTA"]) {
			const after = buildPeekLabel({ phase: "thinking", tail: thought + delta }, 0, glyphs, 30, 2);
			assert.notEqual(after, before);
			assert.ok(after.endsWith(delta), "the latest delta must be visible with a fixed spinner frame");
			const rows = after.split("\n");
			assert.equal(rows.length, 2);
			assert.ok(rows.every((row) => visibleWidth(row) <= 30));
		}
	}
});

test("buildPeekLabel never exceeds the label width, even on narrow terminals", () => {
	const state = { phase: "thinking" as const, tail: "思".repeat(200) };
	for (const width of [80, 40, 8, 200]) {
		assert.ok(visibleWidth(buildPeekLabel(state, 0, glyphs, width)) <= width);
	}
	for (const line of buildPeekLabel({ phase: "thinking", tail: "前一行\n最新一行" }, 0, glyphs, 40, 2).split("\n")) {
		assert.ok(visibleWidth(line) <= 40);
	}
});

test("buildPeekLabel fills wide terminals instead of a fixed cap", () => {
	const state = { phase: "thinking" as const, tail: "x".repeat(500) };
	const line = buildPeekLabel(state, 0, glyphs, 200);
	assert.ok(visibleWidth(line) > 92, "wide terminals must see more than the old 92-col cap");
});

test("reducePeek: spinner starts on thinking, stops when answer text arrives", () => {
	const idle = createPeekState();
	const t = reducePeek(idle, { thinking: "reasoning", text: "" });
	assert.equal(t.phase, "thinking");
	assert.equal(t.tail, "reasoning");

	const done = reducePeek(t, { thinking: "reasoning more", text: "answer" });
	assert.equal(done.phase, "done");

	// Cumulative thinking keeps arriving after the answer starts: stay done.
	const after = reducePeek(done, { thinking: "reasoning more", text: "answer more" });
	assert.equal(after.phase, "done");
	assert.equal(after.tail, "reasoning more");
});

test("reducePeek keeps two thinking lines for the double-line label", () => {
	const next = reducePeek(createPeekState(), { thinking: "previous\nlatest", text: "" });
	assert.equal(next.phase, "thinking");
	assert.equal(next.tail, "previous\nlatest");
});

test("reducePeek: a mixed thinking+text first update never spins", () => {
	const next = reducePeek(createPeekState(), { thinking: "short", text: "hi" });
	assert.equal(next.phase, "done");
});

test("reducePeek: text-only updates stay idle", () => {
	const next = reducePeek(createPeekState(), { thinking: "", text: "plain answer" });
	assert.equal(next.phase, "idle");
});

test("buildPeekLabel neutralizes terminal control sequences in thinking text", () => {
	const dirty = "\x1b]0;pwned\x07\x1b[31mred\x1b[0m\x1b[2J\x1b[?25l tail";
	const line = buildPeekLabel({ phase: "thinking", tail: dirty }, 0, glyphs, 80);
	assert.equal(line, "~ think ⠋ red tail");
	assert.ok(!line.includes("\x1b[31m"), "injected SGR must be removed");
	assert.ok(!line.includes("\x1b]"), "injected OSC must be removed");
	assert.ok(!line.includes("\x1b"), "no raw control sequences may remain");
});

test("sanitizeStatus preserves text around unsupported CSI sequences", () => {
	assert.equal(sanitizeStatus("\x1b[?25lvisible\x1b[31m text"), "visible text");
});
