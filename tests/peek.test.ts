import assert from "node:assert/strict";
import test from "node:test";
import { setCapabilityOverrides, Text, visibleWidth } from "@earendil-works/pi-tui";
import { buildPeekLabel, clipTail, collectPeekParts, createPeekState, peekTail, reducePeek } from "../extensions/open-tui/peek.ts";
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

test("content collection ignores malformed values and non-text parts", () => {
	assert.deepEqual(collectPeekParts(undefined), { thinking: "", text: "" });
	assert.deepEqual(collectPeekParts([
		{ type: "thinking", thinking: "alpha" }, { type: "toolCall", id: "x" },
		{ type: "thinking", thinking: Symbol(), text: " beta" }, { type: "text", text: {} },
		{ type: "text", text: "answer" },
	]), { thinking: "alpha\n\nbeta", text: "answer" });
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

test("logical tails and clipping preserve text within the column budget", () => {
	assert.equal(peekTail("first\nsecond\n\nthird", 2), "second\n\nthird");
	assert.equal(peekTail("  padded   text  \n"), "padded text");
	assert.equal(peekTail("x".repeat(500)).length, 500);
	for (const [text, budget, expected] of [
		["x".repeat(500), 10, "…" + "x".repeat(9)], ["思".repeat(100), 10, "…思思思思"],
		["\u200b思", 2, "\u200b思"], ["abc", 0, ""], ["abc", -5, ""], ["abcdef", 1, "…"],
	] as const) assert.equal(clipTail(text, budget), expected);
	for (const grapheme of ["😀", "👩‍💻", "e\u0301"]) {
		const tail = clipTail(grapheme.repeat(50), 5);
		assert.equal(tail, "…" + grapheme.repeat(Math.floor(4 / visibleWidth(grapheme))));
		assert.ok(visibleWidth(tail) <= 5);
	}
});

test("clipTail preserves ANSI styles across wide chars and falls back when styles split a grapheme", () => {
	const styled = theme.bold("abc思考");
	const split = "abc👩" + theme.bold("\u200d💻") + "z";
	assert.equal(clipTail(styled, 5), "…" + theme.bold("思考"));
	for (const [budget, expected] of [[1, "…"], [2, "…z"], [4, "…👩‍💻z"], [6, "abc👩‍💻z"]] as const) {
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

	const splitBlocks = reducePeek(createPeekState(), collectPeekParts(["```js", "**b**"].map(thinking => ({ type: "thinking", thinking }))));
	assert.equal(stripAnsi(preview(splitBlocks.tail, 2)), "~ think ⠋ b");

	for (const [first, second] of [["test", "---"], ["test", "==="], ["> a", "b"], ["- a", "b"], ["a|b", "---|---"]]) {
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

	for (const tail of ["word ".repeat(200), "**" + "思考".repeat(60), "x".repeat(1000)]) {
		for (const width of [8, 12, 30, 200]) for (const lines of [1, 2]) {
			const label = stripAnsi(preview(tail + "NEW_DELTA" + (tail.startsWith("**") ? "**" : ""), lines, width));
			const rows = label.split("\n");
			assert.ok(rows.length <= lines && rows.every(row => visibleWidth(row) <= width));
			if (width >= 30) assert.ok(label.endsWith("NEW_DELTA"));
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

test("thinking starts the spinner and answers stop it, including a mixed first update", () => {
	const idle = createPeekState();
	assert.equal(reducePeek(idle, { thinking: "", text: "answer" }).phase, "idle");
	const live = reducePeek(idle, { thinking: "deriving", text: "" });
	assert.equal(buildPeekLabel(live, 1, glyphs, 80), "~ think ⠙ deriving");
	for (const start of [idle, live]) {
		const done = reducePeek(start, { thinking: "next", text: "answer" });
		assert.equal(buildPeekLabel(done, 2, glyphs, 80), "~ think +");
		assert.equal(reducePeek(done, { thinking: "more", text: "answer..." }).phase, "done");
	}
	const label = buildPeekLabel({ phase: "thinking", tail: "previous\nabcdefghijklmnopqrstuvwxyz" }, 0, glyphs, 30, 2);
	assert.equal(label, "~ think ⠋ abcdefghijklmnopqrst\n          uvwxyz");
});

test("buildPeekLabel neutralizes terminal control sequences in thinking text", () => {
	const dirty = "\x1b]0;pwned\x07\x1b[31mred\x1b[0m\x1b[2J\x1b[?25l tail";
	const line = buildPeekLabel({ phase: "thinking", tail: dirty }, 0, glyphs, 80);
	assert.equal(line, "~ think ⠋ red tail");
	assert.ok(!line.includes("\x1b"), "no raw control sequences may remain");
	assert.equal(sanitizeStatus("\x1b[?25lvisible\x1b[31m text"), "visible text");
});
