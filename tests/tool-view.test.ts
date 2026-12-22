import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
	createAgentSession,
	createCodemodeExtension,
	createEditTool,
	createEditToolDefinition,
	createGrepTool,
	createReadTool,
	createReadToolDefinition,
	createToolSearchExtension,
	createWriteTool,
	createWriteToolDefinition,
	DefaultResourceLoader,
	generateDiffString,
	initTheme,
	keyHint,
	keyText,
	SessionManager,
	SettingsManager,
	type SourceInfo,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { theme as piTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { backgroundAnsi, getCapabilities, ProcessTerminal, resetCapabilitiesCache, rgbColor, setCapabilities, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { codeLines, prepareToolPreview } from "../extensions/open-tui/tool-preview.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import type { Component } from "@earendil-works/pi-tui";
import type { ToolViewConfig } from "../extensions/open-tui/config.ts";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import {
	callDetail,
	createCompactRenderers,
	displayPath,
	fffKind,
	firstLine,
	genericDetail,
	registerToolView,
	stripNotice,
	summarizeError,
	summarizeGeneric,
	summarizeResult,
	tailLines,
	tailResultLines,
	textOutput,
} from "../extensions/open-tui/tool-view.ts";

test("home paths shorten only inside the home directory", () => {
	const home = resolve("/home/sam");
	const cwd = resolve("/work/repo");
	assert.equal(displayPath(join(home, "x", "a.ts"), cwd, home), "~/x/a.ts");
	assert.equal(displayPath(home, cwd, home), "~");
	const sibling = resolve("/home/sam-old/file.ts");
	assert.equal(displayPath(sibling, cwd, home), sibling);
});

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;
const glyphs = () => resolveGlyphs("unicode");

const text = (value: string, details?: unknown): ToolResult => ({ content: [{ type: "text", text: value }], details });

function context(overrides: Partial<RenderContext> = {}): RenderContext {
	const keybindingHints = { keyText, keyHint };
	return {
		...keybindingHints,
		args: {},
		toolCallId: "call-1",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: "/repo",
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		durationMs: undefined,
		outputPad: 1,
		...overrides,
	};
}

function fakeNative(renderShell?: "self") {
	const seen: Array<{ slot: string; state: unknown }> = [];
	const component = (label: string): Component => ({ render: () => [label], invalidate() {} });
	const renderers: ToolRenderers = {
		renderShell,
		renderCall(_args, _theme, ctx) {
			seen.push({ slot: "call", state: ctx.state });
			return component("NATIVE CALL");
		},
		renderResult(_result, _options, _theme, ctx) {
			seen.push({ slot: "result", state: ctx.state });
			return component("NATIVE RESULT");
		},
	};
	return { renderers, seen };
}

// Summaries, notices, and call details.
test("summaries describe each built-in tool in one line", () => {
	const cases: Array<[string, ToolResult, Record<string, unknown>, string]> = [
		["read", text("a\nb\nc"), {}, "3 lines"],
		["read", text("a\nb\n\n[Showing lines 1-2 of 9. Use offset=3 to continue.]", { truncation: { truncated: true } }), {}, "2 lines · truncated"],
		["read", { content: [{ type: "image", data: "", mimeType: "image/png" }], details: undefined }, {}, "image"],
		["read", text("a\nb\n\n[40 more lines in file. Use offset=3 to continue.]"), { limit: 2 }, "2 lines · more"],
		["bash", text("one\ntwo\n"), {}, "Done · 2 lines"],
		["bash", text("(no output)"), {}, "Done · no output"],
		["bash", text("tail", { truncation: { truncated: true, totalLines: 131 } }), {}, "Done · 131 lines · truncated"],
		["edit", text("ok", { diff: " 1 a\n-2 b\n+2 c\n+3 d" }), {}, "+2 −1"],
		["write", text("Successfully wrote"), { content: "x\ny\n" }, "2 lines written"],
		["grep", text("a.ts:1: x\na.ts-2- ctx\nb.ts:9: y\n\n[100 matches limit reached. Use limit=200 for more, or refine pattern]", { matchLimitReached: 100 }), {}, "2 matches in 2 files · limit reached"],
		["grep", text("No matches found"), {}, "No matches"],
		["find", text("a.ts\nb.ts"), {}, "2 files"],
		["find", text("a.ts\nb.ts\n\n[2 results limit reached]", { resultLimitReached: 2 }), {}, "2 files · limit reached"],
		["ls", text("a/\n\n[50KB limit reached]", { truncation: { truncated: true } }), {}, "1 entry · truncated"],
		["ls", text("a/\nb/\n\n[2 entries limit reached. Use limit=4 for more]", { entryLimitReached: 2 }), {}, "2 entries · limit reached"],
		["ls", text("(empty directory)"), {}, "Empty"],
		["ls", text("a/\nb.ts"), {}, "2 entries"],
	];
	for (const [tool, result, args, expected] of cases) {
		assert.equal(summarizeResult(tool, result, args), expected, `${tool}: ${expected}`);
	}
});

test("only the current tool's confirmed Pi notices are removed", () => {
	const notices: Array<[string, string]> = [
		["read", "Showing lines 1-2 of 9. Use offset=3 to continue."],
		["read", "Showing lines 1-2 of 9 (50.0KB limit). Use offset=3 to continue."],
		["read", "40 more lines in file. Use offset=3 to continue."],
		["bash", "Showing lines 2-3 of 3. Full output: /tmp/o"],
		["bash", "Showing lines 2-3 of 3 (50.0KB limit). Full output: /tmp/o"],
		["powershell", "Showing last 50.0KB of line 1 (line is 1.2MB). Full output: C:/tmp/o"],
		["grep", "100 matches limit reached. Use limit=200 for more, or refine pattern"],
		["grep", "Some lines truncated to 500 chars. Use read tool to see full lines"],
		["grep", "100 matches limit reached. Use limit=200 for more, or refine pattern. 50.0KB limit reached. Some lines truncated to 500 chars. Use read tool to see full lines"],
		["find", "2 results limit reached"],
		["find", "2 results limit reached. Use limit=4 for more, or refine pattern. 50.0KB limit reached"],
		["ls", "2 entries limit reached. Use limit=4 for more. 50.0KB limit reached"],
	];
	for (const [toolName, notice] of notices) {
		assert.equal(stripNotice(toolName, `body\n\n[${notice}]\n`), "body", `${toolName}: ${notice}`);
	}
	for (const toolName of ["read", "bash", "powershell", "grep", "find", "ls", "edit", "write"]) {
		assert.equal(stripNotice(toolName, "body\n\n[first]\n"), "body\n\n[first]");
		assert.equal(stripNotice(toolName, "body\n\n[Showing lines of real content]"), "body\n\n[Showing lines of real content]");
	}
	assert.equal(stripNotice("bash", "body\n\n[2 results limit reached]"), "body\n\n[2 results limit reached]");
	assert.equal(summarizeResult("read", text("body\n\n[first]"), {}), "3 lines");
	assert.equal(summarizeResult("find", text("body\n\n[first]"), {}), "3 files");
	assert.equal(summarizeResult("ls", text("body\n\n[first]"), {}), "3 entries");
	assert.equal(summarizeError("bash", text("body\n\n[first]\n\nCommand exited with code 1")),
		"Exited with code 1 · 3 lines · [first]");
	assert.equal(summarizeError("read", text("[first]\nmore")), "[first]");
});

test("grep long-line truncation is visible without byte truncation", () => {
	const output = text("a.ts:1: long\n\n[Some lines truncated to 500 chars. Use read tool to see full lines]", {
		linesTruncated: true,
	});
	assert.equal(summarizeResult("grep", output, {}), "1 match in 1 file · truncated");
	assert.equal(summarizeResult("grep", text("a.ts:1: x", { linesTruncated: false }), {}), "1 match in 1 file");
	assert.equal(summarizeResult("grep", text("a.ts:1: x", {
		linesTruncated: true, truncation: { truncated: true },
	}), {}), "1 match in 1 file · truncated");
});

test("output cleaning preserves text between CSI sequences and the latest CR frame", () => {
	const output = "\x1b[2~first\x1b[31m red\x1b[0m\r\nold\r\x9b2~latest\x1b[0m\x1b]52;c;Y2xpcA==\x07";
	assert.equal(textOutput(text(output)), "first red\nlatest");
	assert.deepEqual(tailLines(output, 3), ["first red", "latest"]);
	assert.equal(summarizeError("read", text(output)), "first red");
	assert.equal(textOutput(text("old\rnew\r\r")), "new");
});

test("output and notice cleaning handle long CR and LF runs without quadratic backtracking", () => {
	const lines = "\n".repeat(100_000);
	const frames = "\r".repeat(100_000);
	// A non-matching suffix makes an unanchored run followed by $ retry at each position.
	const start = performance.now();
	assert.equal(stripNotice("bash", lines + "latest" + lines), lines + "latest");
	assert.equal(textOutput(text(frames + "latest" + frames)), "latest");
	assert.ok(performance.now() - start < 2_000, "cleaning two 200K strings took over two seconds");
});

test("tool output cleaning blocks nested CSI, 8-bit C1, DCS/OSC/APC/PM/SOS, RIS, and DEL across helpers and generic cards", () => {
	const hasRawEscapeOrC1 = (value: string) => /[\x1b\x7f-\x9f]/.test(value);
	const payloads = [
		"\x1b\x1b[0m[2Aok",
		"\x9b\x9b0m2Aok",
		"\x9d0;MARKER\x9cok",
		"\x90+q544e\x9cok",
		"\x98sos\x9cok",
		"\x9epm\x9cok",
		"\x9fapc\x9cok",
		"\x1bc\x1bP+q544e\x1b\\ok",
		"\x7f\x80\x85\x9aok",
	];
	for (const payload of payloads) {
		assert.equal(textOutput(text(payload)), "ok", `textOutput(${JSON.stringify(payload)})`);
		assert.equal(hasRawEscapeOrC1(textOutput(text(payload))), false);
		assert.deepEqual(tailLines(`line1\n${payload}`, 2), ["line1", "ok"]);
		assert.equal(hasRawEscapeOrC1(tailLines(`line1\n${payload}`, 2).join("\n")), false);
		const errorSummary = summarizeError("bash", text(`${payload} error\n\nCommand exited with code 1`));
		assert.equal(hasRawEscapeOrC1(errorSummary), false);
		assert.ok(errorSummary.includes("ok error"));
	}

	// Preserve printable Unicode, tabs, and newlines in textOutput.
	assert.equal(textOutput(text("col1\t中文\nline2\x7f\x9d0;title\x9c")), "col1\t中文\nline2");

	// Expanded genericCall and genericResult cards also sanitize through cleanOutput.
	const compact = createCompactRenderers("custom_tool", undefined, glyphs, undefined, true);
	const callRendered = compact.renderCall!(
		{ query: "\x1b\x1b[0m[2Asearch\x9d0;MARKER\x9c\x7f" },
		theme,
		context({ expanded: true }),
	).render(120).join("\n");
	assert.equal(hasRawEscapeOrC1(callRendered), false);
	assert.ok(callRendered.includes("search"));

	const resultRendered = compact.renderResult!(
		text("\x9b\x9b0m2Aresult\x1bc\x1bP+q544e\x1b\\\x7f"),
		{ expanded: true, isPartial: false },
		theme,
		context({ expanded: true }),
	).render(120).join("\n");
	assert.equal(hasRawEscapeOrC1(resultRendered), false);
	assert.ok(resultRendered.includes("result"));

	// Unterminated string controls in one content block do not swallow subsequent blocks.
	const multiBlock = textOutput({
		content: [
			{ type: "text", text: "first\x1b]0;unterminated" },
			{ type: "image", data: "", mimeType: "image/png" },
			{ type: "text", text: "second\x1bPunterminated" },
			{ type: "text", text: "third" },
		],
		details: undefined,
	});
	assert.equal(multiBlock, "first\n\nsecond\nthird");

	// Expanded genericResult sanitizes imageFallback MIME labels without breaking fallback display.
	const savedCaps = getCapabilities();
	setCapabilities({ ...savedCaps, images: null });
	try {
		const imageRendered = compact.renderResult!(
			{ content: [{ type: "image", data: "", mimeType: "image/png\x1b]52;c;Y2xpcA==\x07\x9b2A\x7f" }], details: undefined },
			{ expanded: true, isPartial: false },
			theme,
			context({ expanded: true, showImages: false }),
		).render(120).join("\n");
		assert.equal(hasRawEscapeOrC1(imageRendered), false);
		assert.ok(imageRendered.includes("[Image: [image/png]]"));
	} finally {
		setCapabilities(savedCaps);
	}
});

test("live tails skip empty frames, cross text and image blocks and preserve progress updates", () => {
	const result: ToolResult = {
		content: [
			{ type: "text", text: "dropped\n  first  \r\n\x1b[33m\x1b[0m\n" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
			{ type: "text", text: "\nold\rnew\r\r\n\t \n" },
			{ type: "text", text: "\x01\n\x1b[32mlast\x1b[0m\r\n\n" },
		],
		details: undefined,
	};
	assert.deepEqual(tailResultLines(result, 3), ["  first  ", "new", "last"]);
	assert.deepEqual(tailResultLines(result, 1), ["last"]);
	assert.deepEqual(tailResultLines(text("\r\r\n\x1b[0m\n  "), 3), []);
	assert.deepEqual(tailResultLines(text("a\nbefore\x1b]52;c;hidden\npayload\x07after\nb"), 3), ["a", "beforeafter", "b"]);
	const split = { ...text(""), content: [...text("pre\x1b[31").content, ...text("mred").content] };
	assert.deepEqual(tailResultLines(split, 2), ["pre[31", "mred"]);
	assert.deepEqual(tailResultLines(split, 1), ["mred"]);
	const unterminatedAcrossBlocks: ToolResult = {
		content: [
			{ type: "text", text: "first\x1b]0;unterminated" },
			{ type: "image", data: "AA==", mimeType: "image/png" },
			{ type: "text", text: "second\nthird" },
		],
		details: undefined,
	};
	assert.deepEqual(tailResultLines(unterminatedAcrossBlocks, 3), ["first", "second", "third"]);
	assert.deepEqual(tailResultLines(text("old" + "\r".repeat(20_000) + "last\r\r"), 1), ["last"]);
});

test("live tails preserve slice semantics for counts outside the positive safe integers", () => {
	const input = "first\n \nold\rsecond\n\x1b[32mthird\x1b[0m\n";
	const result = text(input);
	const lines = textOutput(result).split("\n").filter((line) => line.trim());
	for (const count of [0, -1, 0.5, 1.5, -1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		const expected = lines.slice(-count);
		assert.deepEqual(tailResultLines(result, count), expected, `tailResultLines count=${count}`);
		assert.deepEqual(tailLines(input, count), expected, `tailLines count=${count}`);
	}
});

test("live tails match textOutput across multiline string controls, nested escapes, and malformed blocks", () => {
	const cases: Array<[ToolResult, number, string[]]> = [
		[text("pre\x1b[31\n\tmred\nx\ny"), 4, ["pre[31", "\tmred", "x", "y"]],
		[text("pre\x1b_hidden\npayload\x1b\\red\nx\ny"), 3, ["prered", "x", "y"]],
		[text("pre\x1bPhidden\npayload\x1b\\red\nx\ny"), 3, ["prered", "x", "y"]],
		[text("pre\x9d0;hidden\npayload\x9cred\nx\ny"), 3, ["prered", "x", "y"]],
		[text("head\n\x1b]0;unterminated\nline2\nline3\nline4"), 3, ["head"]],
		[text("head\n\x1b\x1b[0m]0;unterminated\nline2\nline3\nline4"), 3, ["head"]],
		[text("head\n\x90unterminated\nline2\nline3\nline4"), 3, ["head"]],
		[{
			content: [
				{ type: "text", text: null },
				{ type: "text", text: "ok1\nok2" },
				{ type: "text", text: 42 },
			] as unknown as ToolResult["content"],
			details: undefined,
		}, 3, ["ok1", "ok2"]],
	];
	for (const [input, count, expected] of cases) {
		assert.deepEqual(tailResultLines(input, count), expected);
		assert.deepEqual(tailResultLines(input, count), textOutput(input).split("\n").filter((line) => line.trim()).slice(-count));
	}
	// Smuggled C1 controls cannot re-form CSI sequences after C0 removal, while valid C1 CSI and indentation stay clean.
	assert.deepEqual(
		tailResultLines(text("\t  kept\n\x9b\x0131mhello\n\x9b32mclean\x9b0m\n\x7f\x9b\x9d\n"), 3),
		["\t  kept", "31mhello", "clean"],
	);
	assert.equal(textOutput(text("\x9b\x0131mhello\n\x9b32mclean\x9b0m")), "31mhello\nclean");
});

test("call details are sanitized before coloring without changing native arguments", () => {
	const unsafe = "\uFFF9\uFFFA\uFFFBfirst\x1b]52;c;Y2xpcA==\x07\x1b]52;c;Y2xpcA==\x1b\\\nsecond";
	for (const [toolName, args] of [
		["read", { path: unsafe }], ["edit", { path: unsafe }], ["write", { path: unsafe }],
		["ls", { path: unsafe }], ["grep", { pattern: unsafe }], ["find", { pattern: unsafe }],
		["bash", { command: unsafe }], ["powershell", { command: unsafe }],
	] as const) {
		let nativeArgs: unknown;
		const native: ToolRenderers = { renderCall: (value) => { nativeArgs = value; return { render: () => [], invalidate() {} }; } };
		const compact = createCompactRenderers(toolName, native, glyphs);
		const checkedTheme = {
			...theme,
			fg: (_color: string, value: string) => {
				assert.doesNotMatch(value, /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/, toolName);
				return value;
			},
		} as unknown as Theme;
		const rendered = compact.renderCall!(args, checkedTheme, context()).render(200);
		if (toolName === "write") {
			assert.equal(nativeArgs, undefined, "collapsed writes defer native full-content highlighting");
			compact.renderCall!(args, checkedTheme, context({ expanded: true }));
		}
		assert.equal(nativeArgs, args);
		assert.equal(rendered.length, 1);
		assert.match(rendered[0]!, toolName === "bash" || toolName === "powershell" ? /first … \(\+1 lines\)/ : /first second/);
		assert.doesNotMatch(rendered[0]!, /52;c|Y2xpcA/);
	}
});

test("call details show the key argument", () => {
	assert.equal(callDetail("read", { path: "/repo/src/a.ts", offset: 10, limit: 5 }, "/repo"), "src/a.ts:10-14");
	assert.equal(callDetail("bash", { command: "npm test\nnpm run typecheck" }, "/repo"), "npm test … (+1 lines)");
	assert.equal(callDetail("grep", { pattern: "renderInline", path: "src" }, "/repo"), "/renderInline/ in src");
	assert.equal(firstLine("  echo hi  "), "echo hi");
	assert.deepEqual(tailLines("a\r\nb\r\n\r\nc\r\nd\r\n", 3), ["b", "c", "d"]);
});

test("builtin codemode and tool_search collapse without the extension-tool opt-in", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-codemode-view-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const view: ToolViewConfig = { mode: "compact", extensionTools: false, exclude: [] };
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: ["builtin:codemode", "builtin:tool-search"],
		extensionFactories: [
			{ name: "codemode", factory: createCodemodeExtension(), builtin: true },
			{ name: "tool-search", factory: createToolSearchExtension(), builtin: true },
			(pi) => {
				registerToolView(pi, () => view, glyphs);
				for (const name of ["browser_snapshot", "browser_click", "browser_screenshot", "browser_tabs"]) {
					pi.registerTool({ ...createReadToolDefinition(cwd), name, description: "Browser automation", exposure: "deferred", defaultActive: false });
				}
			},
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
		tools: ["+codemode", "+tool_search"],
	});
	t.after(() => session.dispose());
	assert.equal(session.getAllTools().find((tool) => tool.name === "codemode")?.sourceInfo.source, "builtin");
	const native = session.getToolDefinition("codemode")!;
	const compact = session.extensionRunner.resolveToolRenderers("codemode", () => native)!;
	assert.equal(compact.renderShell, "self");
	assert.notEqual(compact, native);
	initTheme("dark");
	const args = { code: '// @options: {"max_output_tokens": 2000}\ntext("hello");\nreturn 42;' };
	const ctx = context({ cwd, args, executionStarted: false, durationMs: 1200 });
	const updates: ToolResult[] = [];
	const toolContext = session.extensionRunner.createToolContext("codemode-test", undefined);
	const result = await native.execute("codemode-test", args, undefined, (update) => updates.push(update), toolContext);
	assert.ok(updates.length > 0);
	const call = compact.renderCall!(args, piTheme, ctx);
	const rows = compact.renderResult!(result, { expanded: false, isPartial: false }, piTheme, ctx).render(100);
	assert.match(plain(call.render(100)).join("\n"), /Codemode\(text\("hello"\); … \(\+1 lines\)\)/);
	assert.equal(rows.length, 2);
	assert.match(plain(rows)[0]!, /Done · 1\.2s/);
	assert.equal(plain(rows)[1]!.trim(), "hello");
	assert.doesNotMatch(plain(rows).join("\n"), /Script completed|Wall time|Output:/);
	assert.equal((ctx.state as { nativeCall?: Component }).nativeCall, undefined, "collapsed scripts skip native highlighting and timers");
	const expanded = { ...ctx, expanded: true };
	const nativeCall = compact.renderCall!(args, piTheme, expanded).render(100);
	const nativeResult = compact.renderResult!(result, { expanded: true, isPartial: false }, piTheme, expanded).render(100);
	assert.match(plain(nativeCall).join("\n"), /return 42;/);
	assert.match(plain(nativeResult).join("\n"), /hello/);
	assert.match(plain(nativeResult).join("\n"), /42/);
	assert.deepEqual(compact.renderResult!(result, { expanded: false, isPartial: false }, piTheme, ctx).render(100), rows);
	await createWriteTool(cwd).execute("codemode-fixture", { path: "input.txt", content: "hello from read" });
	const nestedArgs = { code: 'text(await tools.read({ path: "input.txt" }));' };
	session.sessionManager.appendMessage({
		role: "assistant", content: [{ type: "toolCall", id: "codemode-test", name: "codemode", arguments: nestedArgs }],
		api: "openai-responses", provider: "openai", model: "gpt-5", stopReason: "toolUse", timestamp: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	session.refreshContext();
	const nested = await native.execute("codemode-test", nestedArgs, undefined, undefined, toolContext);
	assert.equal(summarizeResult("codemode", nested, {}), "Done · 1 call", textOutput(nested));
	const nestedRows = plain(compact.renderResult!(nested, { expanded: false, isPartial: false }, piTheme,
		context({ cwd, args: nestedArgs, executionStarted: false })).render(100));
	assert.match(nestedRows[0]!, /├  ✓ Read\(input.txt\)/);
	assert.equal(nestedRows.at(-1)!.trim(), "hello from read");
	const failed = await native.execute("codemode-error", { code: 'text("partial output"); throw new Error("boom");' }, undefined, undefined, toolContext);
	const errorRows = compact.renderResult!(failed, { expanded: false, isPartial: false }, piTheme,
		context({ cwd, isError: true, executionStarted: false, durationMs: 1200 })).render(100);
	assert.match(plain(errorRows)[0]!, /Failed · 1\.2s/);
	assert.equal(plain(errorRows)[1]!.trim(), "Error: boom");
	assert.doesNotMatch(plain(errorRows).join("\n"), /Script failed|partial output/);
	const search = session.getToolDefinition("tool_search")!;
	assert.equal(session.getAllTools().find((tool) => tool.name === "tool_search")?.sourceInfo.source, "builtin");
	const searchView = session.extensionRunner.resolveToolRenderers("tool_search", () => undefined)!;
	assert.equal(searchView.renderShell, "self", "tool_search has no native renderers to wrap");
	const searchArgs = { query: "browser", limit: 4 };
	const searchResult = await search.execute("search-test", searchArgs, undefined, undefined, toolContext);
	const searchContext = context({ cwd, args: searchArgs, durationMs: 24, executionStarted: false });
	assert.match(plain(searchView.renderCall!(searchArgs, piTheme, searchContext).render(100))[0]!, /Tool Search\(browser\)/);
	const searchRows = plain(searchView.renderResult!(searchResult, { expanded: false, isPartial: false }, piTheme, searchContext).render(180));
	assert.match(searchRows[0]!, /Loaded 4 tools · 24ms/);
	assert.match(searchRows[1]!, /browser_snapshot · browser_click · browser_screenshot · \+1 more/);
	assert.doesNotMatch(searchRows[1]!, /browser_tabs/);
	assert.ok(session.getActiveToolNames().includes("browser_tabs"), "real search loads the tools");
	const fullSearch = { ...searchContext, expanded: true };
	searchView.renderCall!(searchArgs, piTheme, fullSearch);
	assert.match(plain(searchView.renderResult!(searchResult, { expanded: true, isPartial: false }, piTheme, fullSearch).render(180)).join("\n"), /browser_tabs/);
	const noMatches = await search.execute("search-again", searchArgs, undefined, undefined, toolContext);
	assert.equal(summarizeResult("tool_search", noMatches, searchArgs), "No matching tools");
	await assert.rejects(() => search.execute("search-invalid", { query: " " }, undefined, undefined, toolContext), /query must not be empty/);
	view.extensionTools = true;
	const optedIn = session.extensionRunner.resolveToolRenderers("codemode", () => native)!;
	assert.deepEqual(optedIn.renderResult!(result, { expanded: false, isPartial: false }, piTheme,
		context({ cwd, args, executionStarted: false, durationMs: 1200 })).render(100), rows);
	view.exclude = ["codemode", "tool_search"];
	assert.equal(session.extensionRunner.resolveToolRenderers("tool_search", () => undefined), undefined);
	assert.equal(session.extensionRunner.resolveToolRenderers("codemode", () => native), native);
	view.exclude = [];
	view.mode = "native";
	assert.equal(session.extensionRunner.resolveToolRenderers("codemode", () => native), native);
});

test("codemode summaries retain nested status, output, images, truncation and errors", () => {
	const calls = [
		{ id: "c/1", name: "read", args: "{}", status: "ok" },
		{ id: "c/2", name: "bash", args: "{}", status: "error" },
		{ id: "c/3", name: "read", args: "{}", status: "cancelled" },
	];
	const result: ToolResult = {
		content: [
			{ type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
			{ type: "text", text: "actual output\nsecond line" },
			{ type: "image", data: "", mimeType: "image/png" },
		],
		details: { calls, fullOutputPath: "/tmp/full-output.txt" },
	};
	assert.equal(summarizeResult("codemode", result, {}), "Done · 3 calls · 1 failed · 1 cancelled · 1 image · truncated");
	const compact = createCompactRenderers("codemode", undefined, glyphs);
	const ctx = context({ isPartial: true });
	assert.match(compact.renderCall!({ code: "await work();" }, theme, ctx).render(100).join("\n"), /Running…/);
	const progress = text("", { calls: [...calls, { name: "read", args: "{}", status: "running" }] });
	const progressRows = compact.renderResult!(progress, { expanded: false, isPartial: true }, theme, ctx).render(100);
	assert.equal(progressRows.length, 5);
	assert.match(progressRows[0]!, /1 earlier call/);
	assert.match(progressRows.at(-1)!, /Running….*4 calls · 1 running · 1 failed · 1 cancelled/);
	for (const malformed of [undefined, null, {}, [null, 1, {}, { status: "unknown" }]]) {
		assert.equal(summarizeResult("codemode", text("plain output", { calls: malformed }), {}), "Done");
	}
	assert.equal(summarizeResult("codemode", text("Script completed\nWall time 0.1 seconds\nOutput:\n", { calls: [] }), {}), "Done");
	assert.equal(summarizeError("codemode", text("Invalid options: unknown field"), " · 20ms"), "Invalid options: unknown field · 20ms");
	assert.equal(summarizeError("codemode", text("Script failed\nWall time 0.1 seconds\nOutput:\n")), "Failed");
	assert.equal(summarizeError("codemode", text("Script error:\nboom", { calls }), " · 1.2s"), "boom · 3 calls · 1 failed · 1 cancelled · 1.2s");
	assert.equal(callDetail("codemode", { code: "// @options: {}\r\nreturn 1;" }, "/repo"), "return 1;");
	for (const width of [0, 1, 6, 20, 80]) {
		const rows = compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context()).render(width);
		assert.ok(rows.every((line) => visibleWidth(line) <= width));
	}
});

test("codemode previews skip saved-output truncation headers and preserve warnings otherwise", () => {
	const warning = "Warning: truncated output (original token count: 1000)";
	const header = `${warning}\nTotal output lines: 200\n\n`;
	const output = `${header}==> text 1/2 <==\nactual output\n…900 tokens truncated…tail`;
	const compact = createCompactRenderers("codemode", undefined, glyphs);
	const render = (value: string, fullOutputPath?: unknown) => {
		const result = text(value, { calls: [], fullOutputPath });
		return compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context()).render(160).map(stripAnsi);
	};
	const saved = render(output, "/tmp/full-output.txt");
	assert.match(saved[0]!, /Done · truncated/);
	assert.equal(saved[1]!.trim(), "actual output");
	assert.equal(render(`${output}\n[Could not save the full output: disk full]`)[1]!.trim(), warning);
	assert.equal(render(output, 123)[1]!.trim(), warning);
	assert.equal(render("Warning: truncated output is user text\nkeep it", "/tmp/full-output.txt")[1]!.trim(),
		"Warning: truncated output is user text");
	assert.equal(render("<console_output>\nconsole message\n</console_output>")[1]!.trim(), "console message");
});

test("failed codemode summaries retain images alongside call counts, duration and truncation", () => {
	for (const count of [0, 1, 2]) {
		const result: ToolResult = {
			content: [
				{ type: "text", text: "Script failed\nWall time 1.2 seconds\nOutput:\n" },
				{ type: "text", text: "partial output\nScript error:\nError: boom" },
				...Array.from({ length: count }, () => ({ type: "image" as const, data: "", mimeType: "image/png" })),
			],
			details: { calls: [{ name: "read", args: "{}", status: "error" }], fullOutputPath: "/tmp/full-output.txt" },
		};
		const images = count ? ` · ${count} image${count === 1 ? "" : "s"}` : "";
		assert.equal(summarizeError("codemode", result, " · 1.2s"), `Error: boom · 1 call · 1 failed · 1.2s${images} · truncated`);
		const compact = createCompactRenderers("codemode", undefined, glyphs);
		const rows = compact.renderResult!(result, { expanded: false, isPartial: false }, theme,
			context({ isError: true, durationMs: 1200 })).render(160).map(stripAnsi);
		assert.equal(rows[1]!.trim(), `└  Failed · 1 call · 1 failed · 1.2s${images} · truncated`);
		assert.equal(rows[2]!.trim(), "Error: boom");
	}
});

test("codemode rows bound call previews and preserve statuses through real component updates", () => {
	initTheme("dark");
	const calls = [
		{ name: "read", args: '{"path":"hidden.txt"}', status: "ok", durationMs: 1 },
		{ name: "read", args: '{"path":"src/config.ts"}', status: "ok", durationMs: 12 },
		{ name: "bash", args: '{"command":"npm test"}', status: "error", durationMs: 1200 },
		{ name: "external_tool", args: '{"query":"truncated', status: "cancelled", durationMs: -1 },
	];
	const result = text("actual\x1b[2~ output\t中文\nsecond line", { calls });
	const args = { code: "await work();" };
	const compact = createCompactRenderers("codemode", undefined, glyphs);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("codemode", "nested-preview", args, { showImages: false }, compact, tui, "/repo");
	row.updateResult({ ...result, isError: false });
	const completed = plain(row.render(140)).filter((line) => line.trim());
	assert.equal(completed.length, 7, "title, hidden count, three calls, status, output");
	assert.match(completed[1]!, /1 earlier call/);
	assert.match(completed[2]!, /✓ Read\(src\/config.ts\) · 12ms/);
	assert.match(completed[3]!, /✗ Bash\(npm test\) · 1\.2s/);
	assert.match(completed[4]!, /⊘ external_tool/);
	assert.doesNotMatch(completed.join("\n"), /hidden.txt|-1ms|second line/);
	assert.equal(completed.at(-1)!.trim(), "actual output 中文");
	assert.deepEqual(plain(row.render(140)).filter((line) => line.trim()), completed);
	row.updateResult({ ...text("", { calls: [...calls, { name: "read", args: "{}", status: "running" }] }), isError: false }, true);
	assert.match(plain(row.render(140)).join("\n"), /… Read.*\n.*Running….*5 calls · 1 running/);
	row.updateResult({ ...text("Script error:\nboom", { calls }), isError: true });
	const failed = plain(row.render(140)).join("\n");
	assert.match(failed, /Failed · 4 calls · 1 failed · 1 cancelled/);
	assert.match(failed, /\n +boom/);
	for (const mode of ["unicode", "ascii", "nerd"] as const) {
		const renderer = createCompactRenderers("codemode", undefined, () => resolveGlyphs(mode));
		const component = renderer.renderResult!(result, { expanded: false, isPartial: false }, theme, context());
		const wide = component.render(140).join("\n");
		assert.match(wide, mode === "ascii" ? /\|-.*\+ Read/ : /Read\(src\/config.ts\)/);
		assert.doesNotMatch(wide, /\x1b|\t|\r/);
		for (const width of [0, 1, 8, 20, 80]) assert.ok(component.render(width).every((line) => visibleWidth(line) <= width));
	}
	assert.equal(summarizeError("codemode", text("Script error:\nprinted text\nScript error:\nactual failure")), "actual failure");
});

test("tool_search summaries validate loaded names and preserve generic fallback", () => {
	const compact = createCompactRenderers("tool_search", undefined, glyphs);
	for (const loaded of [null, {}, [1], [""], [" "]]) {
		assert.equal(summarizeResult("tool_search", text("Unexpected result", { loaded }), {}), "1 line · Unexpected result");
	}
	const result = text("loaded", { loaded: ["one\x1b[2~", "two\nname", "three", "four"] });
	const rows = compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context()).render(140);
	assert.equal(rows[0]!.trim(), "└  Loaded 4 tools");
	assert.equal(rows[1]!.trim(), "one · two name · three · +1 more (ctrl+o to expand)");
	for (const width of [0, 1, 8, 20, 80]) {
		assert.ok(compact.renderResult!(result, { expanded: false, isPartial: false }, theme, context()).render(width)
			.every((line) => visibleWidth(line) <= width));
	}
	const failed = compact.renderResult!(text("query must not be empty"), { expanded: false, isPartial: false }, theme, context({ isError: true })).render(100);
	assert.equal(failed.length, 1);
	assert.match(failed[0]!, /query must not be empty/);
});

// Registration, native rendering, and scroll caches.
test("real extension registration preserves native and third-party tools and cleans up pulses", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-tool-view-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	let mode: "native" | "compact" = "native";
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			registerToolView(pi, () => ({ mode, extensionTools: false, exclude: [] }), glyphs);
			pi.registerTool({ ...createWriteToolDefinition(cwd), name: "write" });
		}],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
	});
	t.after(() => session.dispose());
	const runner = session.extensionRunner;
	const native = createEditToolDefinition(cwd) as ToolRenderers;
	assert.equal(runner.resolveToolRenderers("edit", () => native), native);
	mode = "compact";
	const thirdParty = session.getToolDefinition("write")!;
	assert.equal(runner.resolveToolRenderers("write", () => thirdParty), thirdParty);
	assert.equal(runner.resolveToolRenderers("unregistered", () => native), native);
	assert.equal(runner.resolveToolRenderers("edit", () => undefined), undefined);
	const compact = runner.resolveToolRenderers("edit", () => native)!;
	assert.equal(compact.renderShell, "self");
	initTheme("dark");
	let redraws = 0;
	const ctx = context({ cwd, args: { path: "a.ts" }, isPartial: true, invalidate() { redraws++; } });
	const render = () => compact.renderCall!(ctx.args, piTheme, ctx).render(80)[0]!;
	const history = render();
	await new Promise((resolve) => setTimeout(resolve, 1050));
	assert.equal(redraws, 0, "export-like partial context has no execution event and no timer");
	await runner.emit({ type: "tool_execution_start", toolName: "edit", toolCallId: ctx.toolCallId, args: ctx.args });
	const bright = render();
	assert.equal(bright, history);
	await new Promise((resolve) => setTimeout(resolve, 1050));
	assert.ok(redraws >= 1);
	assert.notEqual(render(), bright, "only the dot switches to dim on the next tick");
	await runner.emit({ type: "tool_execution_end", toolName: "edit", toolCallId: ctx.toolCallId, result: {}, isError: false });
	const stopped = redraws;
	await new Promise((resolve) => setTimeout(resolve, 1050));
	assert.equal(redraws, stopped);
	await runner.emit({ type: "tool_execution_start", toolName: "edit", toolCallId: ctx.toolCallId, args: ctx.args });
	render();
	await runner.emit({ type: "session_shutdown", reason: "reload" });
	await new Promise((resolve) => setTimeout(resolve, 1050));
	assert.equal(redraws, stopped, "reload stops outstanding timers");
});

test("extension tool opt-in wraps every tool except exclusions and keeps built-ins specific", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-tool-view-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const view: ToolViewConfig = { mode: "compact", extensionTools: true, exclude: [] };
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		extensionFactories: [(pi) => {
			registerToolView(pi, () => view, glyphs);
			pi.registerTool({ ...createWriteToolDefinition(cwd), name: "write" });
			pi.registerTool({ ...createWriteToolDefinition(cwd), name: "codemode" });
			pi.registerTool({ ...createWriteToolDefinition(cwd), name: "tool_search" });
		}],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
	});
	t.after(() => session.dispose());
	const runner = session.extensionRunner;
	const replacement = session.getToolDefinition("write")!;
	const resolved = runner.resolveToolRenderers("write", () => replacement)!;
	assert.equal(resolved.renderShell, "self");
	const ctx = context({ args: { path: "a.ts", content: "x" } });
	assert.deepEqual(
		resolved.renderResult!(text("Wrote it"), { expanded: false, isPartial: false }, theme, ctx).render(80),
		["   └  1 line · Wrote it"],
		"replacements with built-in names are not summarized as the built-in",
	);

	const edit = createEditToolDefinition(cwd) as ToolRenderers;
	const builtin = runner.resolveToolRenderers("edit", () => edit)!;
	assert.deepEqual(
		builtin.renderResult!(text("x"), { expanded: false, isPartial: false }, theme, context()).render(80),
		["   └  Edited"],
		"built-ins keep their specific summaries",
	);

	const unregistered = runner.resolveToolRenderers("mcp__late", () => undefined);
	assert.equal(unregistered?.renderShell, "self", "tools not registered yet still collapse");

	view.exclude = ["mcp__late", "edit"];
	assert.equal(runner.resolveToolRenderers("mcp__late", () => undefined), undefined);
	assert.equal(runner.resolveToolRenderers("edit", () => edit), edit);

	const codemodeReplacement = session.getToolDefinition("codemode")!;
	const genericCodemode = runner.resolveToolRenderers("codemode", () => codemodeReplacement)!;
	assert.equal(plain(genericCodemode.renderResult!(text("Script completed"), { expanded: false, isPartial: false }, theme, context()).render(100))[0]!.trim(),
		"└  1 line · Script completed", "same-name replacements keep generic output handling");
	const searchReplacement = session.getToolDefinition("tool_search")!;
	const genericSearch = runner.resolveToolRenderers("tool_search", () => searchReplacement)!;
	assert.equal(plain(genericSearch.renderResult!(text("Custom search result", { loaded: ["custom"] }), { expanded: false, isPartial: false }, theme, context()).render(100))[0]!.trim(),
		"└  1 line · Custom search result");
	view.exclude = [];
	view.extensionTools = false;
	assert.equal(runner.resolveToolRenderers("tool_search", () => searchReplacement), searchReplacement);
	assert.equal(runner.resolveToolRenderers("codemode", () => codemodeReplacement), codemodeReplacement);
	assert.equal(runner.resolveToolRenderers("write", () => replacement), replacement);
	view.extensionTools = true;
	view.mode = "native";
	assert.equal(runner.resolveToolRenderers("write", () => replacement), replacement);
});

test("FFF recognizes official Git sources and entry paths for prefixed and override tools", () => {
	const sources = [
		"git:github.com/dmtrKovalenko/fff@v0.11.0",
		"github.com/dmtrKovalenko/fff",
		"https://github.com/dmtrKovalenko/fff.git",
		"git:https://github.com/dmtrKovalenko/fff.git@main",
		"ssh://git@github.com/dmtrKovalenko/fff.git",
		"git@github.com:dmtrKovalenko/fff.git#95fd777",
	];
	const paths = [
		"/agent/git/fff/packages/pi-fff/src/index.ts",
		"C:\\agent\\git\\fff\\packages\\pi-fff\\src\\index.ts",
	];
	const tools: Array<[string, "grep" | "find"]> = [
		["ffgrep", "grep"], ["fffind", "find"], ["fff-multi-grep", "grep"],
		["grep", "grep"], ["find", "find"], ["multi_grep", "grep"],
	];
	for (const source of sources) {
		for (const path of paths) {
			const info: SourceInfo = { source, path, scope: "user", origin: "package" };
			for (const [name, kind] of tools) {
				assert.equal(fffKind(name, info), kind, `${name}: ${source} at ${path}`);
			}
		}
	}
});

test("FFF Git recognition preserves npm packages and local npm entry paths", () => {
	const entries = [
		{ source: "npm:@ff-labs/pi-fff", path: "/agent/npm/pi-fff/src/index.ts" },
		{ source: "npm:@ff-labs/pi-fff@0.11.0", path: "/agent/npm/pi-fff/src/index.ts" },
		{ source: "local", path: "/agent/node_modules/@ff-labs/pi-fff/src/index.ts" },
		{ source: "local", path: "C:\\agent\\node_modules\\@ff-labs\\pi-fff\\src\\index.ts" },
	];
	for (const entry of entries) {
		const info: SourceInfo = { ...entry, scope: "project", origin: "package" };
		assert.equal(fffKind("ffgrep", info), "grep", entry.source);
		assert.equal(fffKind("fffind", info), "find", entry.source);
	}
});

test("FFF rejects lookalike sources, incorrect Git entry paths, and unrelated tool names", () => {
	const official: SourceInfo = {
		source: "git:github.com/dmtrKovalenko/fff@v0.11.0",
		path: "/agent/git/fff/packages/pi-fff/src/index.ts",
		scope: "user", origin: "package",
	};
	const sources = [
		"local", "builtin", "npm:@ff-labs/pi-fff-wrapper",
		"git:github.com/another-owner/fff",
		"git:github.com/dmtrKovalenko/fff-wrapper",
		"https://github.com.example.org/dmtrKovalenko/fff.git",
	];
	const paths = [
		"/agent/git/fff/src/index.ts",
		"/agent/git/fff/packages/pi-fff-wrapper/src/index.ts",
		"/agent/git/fff/packages/pi-fff/src/index.ts.bak",
		"C:\\agent\\git\\fff\\packages\\another-plugin\\src\\index.ts",
	];
	for (const source of sources) {
		assert.equal(fffKind("ffgrep", { ...official, source }), undefined, source);
		assert.equal(fffKind("grep", { ...official, source }), undefined, source);
	}
	for (const path of paths) {
		assert.equal(fffKind("ffgrep", { ...official, path }), undefined, path);
		assert.equal(fffKind("fffind", { ...official, path }), undefined, path);
	}
	assert.equal(fffKind("ffgrep", undefined), undefined);
	assert.equal(fffKind("grep", { ...official, source: "builtin", path: "builtin:grep" }), undefined);
	for (const name of ["bash", "fff-mode", "fff-grep", "ffgrep-wrapper"]) {
		assert.equal(fffKind(name, official), undefined, name);
	}
});

test("real builtin grep keeps its display with extension tools enabled and no FFF", async (t) => {
	initTheme("dark");
	const cwd = await mkdtemp(join(tmpdir(), "pi-builtin-grep-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const settingsManager = SettingsManager.inMemory();
	const view: ToolViewConfig = { mode: "compact", extensionTools: false, exclude: [] };
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		extensionFactories: [(pi) => registerToolView(pi, () => view, glyphs)],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
		tools: ["grep"],
	});
	t.after(() => session.dispose());
	assert.equal(session.getAllTools().find((tool) => tool.name === "grep")?.sourceInfo.source, "builtin");
	assert.ok(!session.getAllTools().some((tool) => tool.name === "ffgrep"));
	await createWriteTool(cwd).execute("grep-fixture", { path: "rows.txt", content: "alpha\nbeta\ngamma\n" });
	const native = session.getToolDefinition("grep")!;
	const grep = createGrepTool(cwd);
	const cases: Array<[string, string]> = [["^(beta|gamma)$", "2 matches in 1 file"], ["absent", "No matches"]];
	for (const [pattern, expected] of cases) {
		const args = { pattern, path: "rows.txt" };
		const result = await grep.execute("grep-search", args);
		const render = (expanded: boolean) => {
			const resolved = session.extensionRunner.resolveToolRenderers("grep", () => native)!;
			return resolved.renderResult!(result, { expanded, isPartial: false }, piTheme,
				context({ cwd, args, expanded, executionStarted: false })).render(100);
		};
		view.extensionTools = false;
		const collapsed = render(false);
		const expanded = render(true);
		assert.equal(plain(collapsed).join("\n").trim(), `└  ${expected}`);
		view.extensionTools = true;
		assert.deepEqual(render(false), collapsed);
		assert.deepEqual(render(true), expanded);
		assert.notDeepEqual(plain(expanded), plain(collapsed));
	}
	view.exclude = ["grep"];
	assert.equal(session.extensionRunner.resolveToolRenderers("grep", () => native), native);
});

test("generic details prefer the identifying argument and stay bounded", () => {
	assert.equal(genericDetail({ db: "mysql", sql: "select 1\nfrom t" }, "/repo"), "select 1 … (+1 lines)");
	assert.equal(genericDetail({ limit: 3, path: "/repo/src/a.ts" }, "/repo"), "src/a.ts");
	assert.equal(genericDetail({ a: 1, b: { c: true }, d: null, e: "x", f: "y" }, "/repo"), 'a=1, b={"c":true}, e=x');
	assert.equal(genericDetail({ a: "z".repeat(200) }, "/repo"), `a=${"z".repeat(80)}`);
	assert.equal(genericDetail({}, "/repo"), "");
});

test("generic summaries parse nothing and keep the first line last", () => {
	assert.equal(summarizeGeneric(text("a\uFFF9b\uFFFAc\uFFFBd")), "1 line · abcd");
	assert.equal(summarizeGeneric(text("### Title\n\nbody\n"), " · 1.0s"), "2 lines · 1.0s · Title");
	assert.equal(summarizeGeneric(text("file.ts:1: hit")), "1 line · file.ts:1: hit");
	assert.equal(summarizeGeneric(text("")), "Done");
	assert.equal(summarizeGeneric(text("10%\r20%\r100%\ndone")), "2 lines · 100%", "progress frames are not lines");
	assert.equal(summarizeGeneric(text("\x1b[31mred\x1b[0m\tx")), "1 line · red x");
	assert.equal(summarizeGeneric(text("a", { truncation: { truncated: true, totalLines: 500 } })), "500 lines · truncated · a");
	assert.equal(summarizeGeneric({ content: [{ type: "image", data: "", mimeType: "image/png" }], details: undefined }), "1 image");
	assert.equal(
		summarizeGeneric({ content: [{ type: "text", text: "a" }, { type: "image", data: "", mimeType: "image/png" }], details: undefined }),
		"1 line · 1 image · a",
	);
});

test("generic rows run native renderers only when expanded", () => {
	const { renderers, seen } = fakeNative();
	const compact = createCompactRenderers("wiki_lookup", renderers, glyphs, undefined, true);
	const args = { query: "How\ndoes it work" };
	const ctx = context({ args, durationMs: 1500 });
	assert.deepEqual(compact.renderCall!(args, theme, ctx).render(80), [" ● wiki_lookup(How … (+1 lines))"]);
	assert.deepEqual(compact.renderResult!(text("a\nb"), { expanded: false, isPartial: false }, theme, ctx).render(80), [
		"   └  2 lines · 1.5s · a",
	]);
	assert.equal(seen.length, 0, "collapsed rows do not touch third-party renderers");

	const expanded = { ...ctx, expanded: true };
	const call = compact.renderCall!(args, theme, expanded);
	const result = compact.renderResult!(text("a\nb"), { expanded: true, isPartial: false }, theme, expanded);
	assert.deepEqual([...call.render(40), ...result.render(40)].map((line) => line.trim()), ["", "NATIVE CALL", "NATIVE RESULT", ""]);
	assert.equal(seen.length, 2);
	assert.notEqual(seen[0]!.state, ctx.state, "native renderers get their own state slot");

	seen.length = 0;
	compact.renderCall!(args, theme, ctx);
	compact.renderResult!(text("a"), { expanded: false, isPartial: false }, theme, ctx);
	assert.equal(seen.length, 2, "a row collapsed mid-run still lets its renderer see the call finish");

	const self = createCompactRenderers("wiki_lookup", fakeNative("self").renderers, glyphs, undefined, true);
	assert.deepEqual(self.renderCall!(args, theme, expanded).render(40), ["NATIVE CALL"]);
});

test("generic rows skip hidden progress but stay fed for completion and errors", () => {
	const { renderers, seen } = fakeNative();
	const compact = createCompactRenderers("slow_tool", renderers, glyphs, undefined, true);
	const state = {};
	compact.renderCall!({}, theme, context({ state, isPartial: true, expanded: true }));
	seen.length = 0;

	const running = context({ state, isPartial: true });
	for (let i = 0; i < 50; i++) {
		compact.renderCall!({}, theme, running);
		compact.renderResult!(text("progress"), { expanded: false, isPartial: true }, theme, running);
	}
	assert.equal(seen.length, 0, "a collapsed row does no renderer work for progress");

	const failing = context({ state, isPartial: true, isError: true });
	compact.renderCall!({}, theme, failing);
	compact.renderResult!(text("boom"), { expanded: false, isPartial: true }, theme, failing);
	assert.equal(seen.length, 2, "errors reach the renderer");

	seen.length = 0;
	const finished = context({ state });
	compact.renderCall!({}, theme, finished);
	compact.renderResult!(text("done"), { expanded: false, isPartial: false }, theme, finished);
	assert.equal(seen.length, 2, "completion reaches the renderer");
});

test("generic rows show live elapsed time, errors, and identifying details", () => {
	const compact = createCompactRenderers("slow_tool", undefined, glyphs, undefined, true);
	const ctx = context({ args: {}, isPartial: true });
	compact.renderCall!({}, theme, ctx);
	assert.match(compact.renderResult!(text(""), { expanded: false, isPartial: true }, theme, ctx).render(80)[0]!, /Running… \d+ms$/);
	const failed = context({ args: {}, isError: true });
	assert.deepEqual(compact.renderResult!(text("boom\nstack"), { expanded: false, isPartial: false }, theme, failed).render(80), [
		"   └  boom",
	]);

	const replaced = createCompactRenderers("read", undefined, glyphs, undefined, true);
	assert.deepEqual(replaced.renderCall!({ path: "/repo/a.ts" }, theme, context()).render(80), [" ● Read(a.ts)"]);
	assert.deepEqual(replaced.renderCall!({ target: "a.ts" }, theme, context()).render(80), [" ● Read(target=a.ts)"]);
});

test("replacements with built-in names never use built-in call or error parsing", () => {
	const ls = createCompactRenderers("ls", undefined, glyphs, undefined, true);
	assert.deepEqual(ls.renderCall!({ query: "files" }, theme, context()).render(80), [" ● LS(files)"]);
	assert.deepEqual(ls.renderCall!({}, theme, context()).render(80), [" ● LS"]);

	const read = createCompactRenderers("read", undefined, glyphs, undefined, true);
	assert.deepEqual(read.renderCall!({ path: "/repo/a.ts", offset: 5, limit: 2 }, theme, context()).render(80), [" ● Read(a.ts)"]);

	const bash = createCompactRenderers("bash", undefined, glyphs, undefined, true);
	const failed = context({ args: {}, isError: true });
	assert.deepEqual(bash.renderResult!(text("real first line\nmore\n\nCommand not valid"), { expanded: false, isPartial: false }, theme, failed).render(80), [
		"   └  real first line",
	]);

	const builtin = createCompactRenderers("bash", undefined, glyphs);
	assert.deepEqual(builtin.renderResult!(text("out\n\nCommand exited with code 2"), { expanded: false, isPartial: false }, theme, failed).render(80), [
		"   └  Exited with code 2 · 1 line · out",
	]);
});

test("completed generic rows are not reparsed while scrolling through the real component", () => {
	initTheme("dark");
	let reads = 0;
	const body = { type: "text" as const, get text() { reads++; return "one\ntwo"; } };
	const { renderers, seen } = fakeNative();
	const compact = createCompactRenderers("wiki_lookup", renderers, glyphs, undefined, true);
	const row = new ToolExecutionComponent("wiki_lookup", "call-1", { query: "q" }, {}, compact as never, { requestRender() {} } as never, "/repo");
	row.updateResult({ content: [body], details: undefined, isError: false }, false);
	const settled = reads;
	const first = row.render(60);
	for (let i = 0; i < 100; i++) assert.deepEqual(row.render(60), first);
	assert.equal(reads, settled, "repeated renders reuse the prepared summary");
	assert.equal(seen.length, 0);
});

test("tools without renderers expand into Pi's generic layout through the real component", () => {
	initTheme("dark");
	const compact = createCompactRenderers("plain_tool", undefined, glyphs, undefined, true);
	const ui = { requestRender() {} } as never;
	const row = new ToolExecutionComponent("plain_tool", "call-1", { query: "q", n: 1 }, {}, compact as never, ui, "/repo");
	row.markExecutionStarted();
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "text", text: "\x1b[31mone\x1b[0m\ttab\ntwo" }], details: undefined, isError: false }, false);
	const shown = () => plain(row.render(60)).map((line) => line.trim()).filter(Boolean);
	assert.deepEqual(shown(), ["● plain_tool(q)", "└  2 lines · one tab"]);
	row.setExpanded(true);
	assert.deepEqual(shown(), ["plain_tool", "query: q", "n: 1", "one   tab", "two"]);
	row.setExpanded(false);
	assert.deepEqual(shown(), ["● plain_tool(q)", "└  2 lines · one tab"]);
});

test("malformed result fields keep real generic rows on the sanitized rendering path", () => {
	initTheme("dark");
	const compact = createCompactRenderers("plain_tool", undefined, glyphs, undefined, true);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("plain_tool", "call-1", { "ke\uFFF9y": "v\uFFFAalu\uFFFBe" },
		{ showImages: false }, compact, tui, "/repo");
	const content = [
		{ type: "text", text: null },
		{ type: "text" },
		{ type: "text", text: 42 },
		{ type: "text", text: "first\x1b]0;HIDDEN\x07\x9b2A\nsecond" },
		{ type: "image", data: "" },
		{ type: "image", data: 42, mimeType: "image/png" },
		{ type: "image", data: "", mimeType: "image/jpeg\x1b]0;HIDDEN\x07\x9b2A" },
	] as unknown as Parameters<ToolExecutionComponent["updateResult"]>[0]["content"];
	row.updateResult({ content, isError: false }, false);
	const rendered = () => row.render(120).map((line) => {
		const plain = line.replace(/\x1b\[[0-9;:]*m/g, "");
		assert.doesNotMatch(plain, /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]|HIDDEN/);
		return plain.trim();
	}).filter(Boolean);
	assert.deepEqual(rendered().slice(1), ["└  2 lines · 3 images · first"]);
	row.setExpanded(true);
	assert.deepEqual(rendered(), [
		"plain_tool", "ke y: value", "first", "second",
		"[Image: [image/unknown]]", "[Image: [image/png]]", "[Image: [image/jpeg]]",
	]);
});

test("collapsed generic rows still show inline images because Pi draws them after self-rendered content", (t) => {
	initTheme("dark");
	setCapabilities({ ...getCapabilities(), images: "kitty" });
	t.after(resetCapabilitiesCache);
	const isImageLine = (line: string) => line.includes("\x1b_G");
	// 1x1 PNG
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const compact = createCompactRenderers("plain_tool", undefined, glyphs, undefined, true);
	const row = new ToolExecutionComponent("plain_tool", "call-1", { query: "q" }, {}, compact as never, { requestRender() {} } as never, "/repo");
	row.markExecutionStarted();
	row.setArgsComplete();
	row.updateResult({ content: [{ type: "image", data: png, mimeType: "image/png" }], details: undefined, isError: false }, false);
	const lines = row.render(60);
	assert.deepEqual(plain(lines.filter((line) => !isImageLine(line))).map((line) => line.trim()).filter(Boolean), ["● plain_tool(q)", "└  1 image"]);
	assert.ok(lines.some(isImageLine), "Pi appends the image even though the row is collapsed");
});

test("collapsed rows are compact while native renderers keep their own state", () => {
	const { renderers, seen } = fakeNative();
	const compact = createCompactRenderers("bash", renderers, glyphs);
	const ctx = context({ args: { command: "npm test" }, durationMs: 6400 });

	assert.deepEqual(compact.renderCall!({ command: "npm test" }, theme, ctx).render(80), [" ● Bash(npm test)"]);
	assert.deepEqual(compact.renderResult!(text("a\nb"), { expanded: false, isPartial: false }, theme, ctx).render(80), [
		"   └  Done · 2 lines · 6.4s",
	]);
	assert.equal(seen.length, 2);
	assert.notEqual(seen[0]!.state, ctx.state, "native renderers get their own state slot");
	assert.equal(seen[0]!.state, seen[1]!.state);
});

test("running shell rows show a bounded live tail", () => {
	const { renderers } = fakeNative();
	const compact = createCompactRenderers("bash", renderers, glyphs);
	const ctx = context({ isPartial: true });
	compact.renderCall!({ command: "npm test" }, theme, ctx);
	const rendered = compact.renderResult!(text("1\n2\n3\n4\n5"), { expanded: false, isPartial: true }, theme, ctx).render(80);

	assert.equal(rendered.length, 4);
	assert.deepEqual(rendered.slice(0, 3), ["   └  3", "      4", "      5"]);
	assert.match(rendered[3]!, /^ {6}Running… \d+ms$/);
});

test("scroll cache avoids rereading completed output through real Pi tool components", async () => {
	initTheme("dark", false);
	const cwd = process.cwd();
	const args = { path: "extensions/open-tui/footer.ts" };
	const result = await createReadTool(cwd).execute("scroll-read", args, undefined);
	const block = result.content.find((block) => block.type === "text");
	assert.ok(block?.type === "text");
	const output = block.text;
	let reads = 0;
	// Observe access to the real tool output without changing its value or the renderer.
	Object.defineProperty(block, "text", { enumerable: true, get() { reads++; return output; } });
	const native = createReadToolDefinition(cwd) as ToolRenderers;
	let icons = resolveGlyphs("ascii");
	const compact = createCompactRenderers("read", native, () => icons);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("read", "scroll-read", args, { showImages: false }, compact, tui, cwd);
	row.updateResult({ ...result, isError: false });
	const first = row.render(199);
	assert.deepEqual(row.render(199), first);
	reads = 0;
	for (const width of [199, 199, 80, 8, 1, 199]) {
		assert.ok(row.render(width).every((line) => visibleWidth(line) <= width));
	}
	icons = resolveGlyphs("unicode");
	assert.ok(row.render(199).some((line) => line.includes(icons.toolResult)));
	assert.equal(reads, 0, "scrolling, resizing, and icon changes must not reparse completed output");
});

test("scroll cache follows real tool updates, expansion, and theme invalidation", async () => {
	initTheme("dark", false);
	const cwd = process.cwd();
	const args = { path: "extensions/open-tui/footer.ts", limit: 3 };
	const native = createReadToolDefinition(cwd) as ToolRenderers;
	const compact = createCompactRenderers("read", native, glyphs);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("read", "scroll-update", args, { showImages: false }, compact, tui, cwd);
	const result = await createReadTool(cwd).execute("scroll-update", args, undefined);
	row.updateResult({ ...result, isError: false }, true);
	assert.match(plain(row.render(80)).join("\n"), /Running…/);
	row.updateResult({ ...result, isError: false });
	const dark = row.render(80);
	assert.match(plain(dark).join("\n"), /3 lines · more/);
	assert.deepEqual(row.render(80), dark);
	row.setOutputPad(3);
	const padded = row.render(80);
	assert.notDeepEqual(padded, dark);
	assert.ok(plain(padded).filter((line) => line.trim()).every((line) => line.startsWith("   ")));
	row.setOutputPad(1);
	assert.deepEqual(row.render(80), dark);
	try {
		initTheme("light", false);
		const recolored = row.render(80);
		assert.notDeepEqual(recolored, dark);
		assert.deepEqual(plain(recolored), plain(dark));
		row.invalidate();
		const light = row.render(80);
		assert.deepEqual(light, recolored);
		row.setExpanded(true);
		assert.match(plain(row.render(80)).join("\n"), /import type/);
		row.setExpanded(false);
		assert.deepEqual(plain(row.render(80)), plain(dark));
		const updatedArgs = { ...args, limit: 5 };
		row.updateArgs(updatedArgs);
		const updated = await createReadTool(cwd).execute("scroll-update", updatedArgs, undefined);
		row.updateResult({ ...updated, isError: false });
		assert.match(plain(row.render(80)).join("\n"), /5 lines · more/);
	} finally {
		initTheme("dark", false);
	}
});

test("failed rows stay compact with a red summary", () => {
	const tagged = { ...theme, fg: (color: string, value: string) => `<${color}>${value}` } as unknown as Theme;
	const { renderers } = fakeNative();
	const compact = createCompactRenderers("bash", renderers, glyphs);
	const ctx = context({ isError: true, durationMs: 1200 });
	assert.deepEqual(compact.renderCall!({ command: "npm test" }, tagged, ctx).render(80), [
		" <error>● <toolTitle>Bash<muted>(npm test)",
	]);
	assert.deepEqual(
		compact.renderResult!(text("a\nFAIL b.test.ts\n\nCommand exited with code 1"), { expanded: false, isPartial: false }, tagged, ctx).render(80),
		["   <dim>└  <error>Exited with code 1 · 2 lines · 1.2s · FAIL b.test.ts"],
	);

	assert.equal(summarizeError("bash", text("Command aborted")), "Aborted · no output");
	assert.equal(
		summarizeError("bash", text("x\n\n[Showing lines 2-3 of 3. Full output: /tmp/o]\n\nCommand timed out after 30 seconds", {
			truncation: { truncated: true, totalLines: 3 },
		})),
		"Timed out after 30 seconds · 3 lines · truncated · x",
	);
	assert.equal(summarizeError("edit", text("Could not edit file: a.ts. Not found.\nmore")), "Could not edit file: a.ts. Not found.");
	assert.equal(summarizeError("read", text("")), "Failed");
});

test("expanded rows hand off to Pi's native card", () => {
	{
		const { renderers } = fakeNative();
		const compact = createCompactRenderers("bash", renderers, glyphs);
		const ctx = context({ expanded: true, isError: true });
		const call = compact.renderCall!({ command: "npm test" }, theme, ctx);
		const result = compact.renderResult!(text("x"), { expanded: ctx.expanded, isPartial: false }, theme, ctx);
		// Default-shell tools are wrapped in a padded card: blank, call, result, blank.
		assert.deepEqual([...call.render(40), ...result.render(40)].map((line) => line.trim()), [
			"",
			"NATIVE CALL",
			"NATIVE RESULT",
			"",
		]);
	}

	const { renderers } = fakeNative("self");
	const compact = createCompactRenderers("edit", renderers, glyphs);
	const ctx = context({ expanded: true });
	assert.deepEqual(compact.renderCall!({ path: "a.ts" }, theme, ctx).render(40), ["NATIVE CALL"]);
});

// Code previews and real write/edit execution.
function plain(rows: readonly string[]): string[] {
	return rows.map(stripAnsi);
}

function band(r: number, g: number, b: number): string {
	return backgroundAnsi(rgbColor(r, g, b), piTheme.getColorMode());
}

test("code previews keep blank lines, normalize CRLF and filter controls before coloring", () => {
	assert.deepEqual(codeLines(""), []);
	assert.deepEqual(codeLines("\n"), [""]);
	assert.deepEqual(codeLines("one\r\n\r\n\ttwo\r\n\r\n"), ["one", "", "   two", ""]);
	assert.deepEqual(codeLines("\x1b[2~const\x1b]52;c;Y2xpcA==\x07\t值 = 1;\x00\x7f\x9f\uFFF9"), ["const   值 = 1;"]);
	// Terminated multiline string sequences collapse cleanly; unterminated ones fail closed without leaking escapes.
	assert.deepEqual(codeLines("head\n\x1bPmulti\nline\x1b\\tail"), ["head", "tail"]);
	assert.deepEqual(codeLines("head\n\x1b]0;unterminated\nsecret"), ["head"]);
	// Write line counts reflect raw source lines even when the file contains an unterminated escape sequence.
	assert.equal(summarizeResult("write", text("ok"), { content: "\x1b]0;unterminated\nline2\nline3\n" }), "3 lines written");
});

test("write preview is neutral, numbered, and capped at 16 body rows", () => {
	initTheme("dark");
	for (const count of [0, 1, 15, 16, 17, 24, 25, 80]) {
		const source = Array.from({ length: count }, (_, i) => `const value${i + 1} = ${i + 1};`).join("\r\n");
		const render = prepareToolPreview("write", source, "new.ts", piTheme);
		const rows = render(80, "      ");
		const shown = Math.min(count, 16);
		assert.equal(rows.length, shown + (count > 16 ? 1 : 0));
		if (count > 0) {
			assert.match(plain(rows)[0]!, /^ +1 const value1 = 1;/);
			assert.doesNotMatch(rows.join("\n"), /\x1b\[48[;:]/, "write never adds a background");
		}
		if (count > 16) assert.match(plain(rows).at(-1)!, new RegExp(`\\+${count - 16} lines \\(ctrl\\+o to expand\\)`));
	}
	const unknown = prepareToolPreview("write", "ordinary prose", "file.unknown", piTheme)(80, "")[0]!;
	assert.ok(unknown.includes(piTheme.fg("toolOutput", "ordinary prose")));
	assert.equal(summarizeResult("write", text("ok"), { content: "a\r\n\r\n" }), "2 lines written");
});

test("edit preview uses real Pi diffs, separate syntax contexts, and light/dark bands", () => {
	const diff = generateDiffString("const label = 1;\nreturn label;", "const label = 2;\nreturn label;").diff;
	for (const appearance of ["dark", "light"]) {
		initTheme(appearance);
		assert.equal(piTheme.appearance, appearance);
		const rows = prepareToolPreview("edit", diff, "a.ts", piTheme)(80, "      ");
		assert.equal(rows.length, 3);
		assert.match(plain(rows)[0]!, /-1 const label = 1;/);
		assert.match(plain(rows)[1]!, /\+1 const label = 2;/);
		assert.match(plain(rows)[2]!, / 2 return label;/);
		const removed = appearance === "dark" ? band(70, 30, 32) : band(255, 230, 230);
		const added = appearance === "dark" ? band(26, 55, 40) : band(229, 245, 232);
		const removedWord = appearance === "dark" ? band(124, 42, 48) : band(255, 188, 188);
		const addedWord = appearance === "dark" ? band(32, 96, 59) : band(174, 226, 185);
		assert.ok(rows[0]!.includes(removed));
		assert.ok(rows[0]!.includes(removedWord));
		assert.ok(rows[1]!.includes(added));
		assert.ok(rows[1]!.includes(addedWord));
		assert.equal(visibleWidth(rows[0]!), 78, "band ends two columns before right edge");
		assert.doesNotMatch(rows[2]!, /\x1b\[48[;:]/);
	}
	initTheme("dark");
	const syntax = prepareToolPreview("edit", "-1 /* old comment\n+1 const answer = 42;\n 2 unchanged", "a.ts", piTheme)(80, "");
	assert.ok(syntax[1]!.includes(piTheme.fg("syntaxKeyword", "const")), "deleted comment does not color the new file");
});

test("word pairing stays in adjacent runs and falls back for unrelated or oversized lines", () => {
	initTheme("dark");
	const strong = band(32, 96, 59);
	const unicode = prepareToolPreview("edit", "-1 const 标签 = '👩‍💻 old';\n+1 const 标签 = '👩‍💻 new';", "a.ts", piTheme)(100, "");
	assert.match(stripAnsi(unicode[1]!), /👩‍💻 new/);
	assert.ok(unicode[1]!.includes(`${strong}n`), "word offsets follow source units, not CJK/emoji display columns");
	assert.ok(unicode[1]!.includes(`${strong}new${band(26, 55, 40)}`), "only the changed word gets the stronger background");
	assert.ok(unicode[0]!.includes(`${band(124, 42, 48)}old${band(70, 30, 32)}`));
	for (const count of [16, 17, 24, 25]) {
		const rows = prepareToolPreview("edit", Array.from({ length: count }, (_, i) => `+${i + 1} value`).join("\n"), "a.txt", piTheme)(80, "");
		assert.equal(rows.length, count === 16 ? 16 : 17);
		if (count > 16) assert.match(plain(rows).at(-1)!, new RegExp(`\\+${count - 16} lines`));
	}
	for (const diff of [
		"-1 abc\n+1 xyz",
		"-1 const label = 1;\n    ...\n+1 const label = 2;",
		`-1 ${"a".repeat(5000)}1\n+1 ${"a".repeat(5000)}2`,
		"+1 only added",
		"-1 only removed",
	]) {
		const rows = prepareToolPreview("edit", diff, "plain.unknown", piTheme)(80, "");
		assert.ok(rows.length > 0);
		assert.ok(!rows.join("").includes(strong));
	}
	const diff = [
		...Array.from({ length: 20 }, (_, i) => `-${i + 1} const label${i} = 1;`),
		...Array.from({ length: 20 }, (_, i) => `+${i + 1} const label${i} = 2;`),
	].join("\n");
	const rows = prepareToolPreview("edit", diff, "a.ts", piTheme)(80, "");
	assert.equal(rows.length, 17);
	assert.ok(rows[0]!.includes(band(124, 42, 48)), "pairing reaches additions beyond the visible cutoff");
	assert.match(plain(rows).at(-1)!, /\+24 lines/);
	for (const invalid of ["", "not a diff", "+no number", " 1 only context", "-1 valid\nmalformed"]) {
		assert.deepEqual(prepareToolPreview("edit", invalid, "a.ts", piTheme)(80, ""), []);
	}
});

test("short word diffs preserve exact bands through the 512 source-unit boundary", () => {
	for (const appearance of ["dark", "light"]) {
		initTheme(appearance);
		const added = appearance === "dark" ? band(26, 55, 40) : band(229, 245, 232);
		const addedWord = appearance === "dark" ? band(32, 96, 59) : band(174, 226, 185);
		const removed = appearance === "dark" ? band(70, 30, 32) : band(255, 230, 230);
		const removedWord = appearance === "dark" ? band(124, 42, 48) : band(255, 188, 188);
		for (const length of [64, 512]) {
			const oldText = "const 标签 = '👩‍💻 old'; const count = 1;".padEnd(length, " ");
			const newText = "const 标签 = '👩‍💻 new'; const count = 2;".padEnd(length, " ");
			assert.equal(oldText.length, length);
			assert.equal(newText.length, length);
			const rows = prepareToolPreview("edit", `-1 ${oldText}\n+1 ${newText}`, "plain.unknown", piTheme)(600, "");
			assert.ok(stripAnsi(rows[0]!).startsWith(`-1 ${oldText}`));
			assert.ok(stripAnsi(rows[1]!).startsWith(`+1 ${newText}`));
			assert.ok(rows[0]!.includes(`${removedWord}old${removed}`));
			assert.ok(rows[0]!.includes(`${removedWord}1${removed}`));
			assert.ok(rows[1]!.includes(`${addedWord}new${added}`));
			assert.ok(rows[1]!.includes(`${addedWord}2${added}`));
		}
	}
});

test("short word diffs fall back when their edit distance exceeds 256", () => {
	initTheme("dark");
	const shared = `标签 👩‍💻 ${"x".repeat(170)} `;
	for (const count of [128, 129]) {
		const oldText = shared + "!".repeat(count) + ";";
		const newText = shared + "#".repeat(count) + ";";
		assert.ok(Math.max(oldText.length, newText.length) <= 512);
		const rows = prepareToolPreview("edit", `-1 ${oldText}\n+1 ${newText}`, "plain.unknown", piTheme)(600, "");
		assert.ok(stripAnsi(rows[0]!).startsWith(`-1 ${oldText}`));
		assert.ok(stripAnsi(rows[1]!).startsWith(`+1 ${newText}`));
		assert.ok(rows[0]!.includes(band(70, 30, 32)));
		assert.ok(rows[1]!.includes(band(26, 55, 40)));
		if (count === 128) {
			assert.ok(rows[0]!.includes(`${band(124, 42, 48)}${"!".repeat(count)}${band(70, 30, 32)}`));
			assert.ok(rows[1]!.includes(`${band(32, 96, 59)}${"#".repeat(count)}${band(26, 55, 40)}`));
		} else {
			assert.ok(!rows[0]!.includes(band(124, 42, 48)));
			assert.ok(!rows[1]!.includes(band(32, 96, 59)));
		}
	}
});

test("code rows truncate without wrapping, including ANSI, tabs, wide and combining characters", () => {
	initTheme("dark");
	for (const kind of ["write", "edit"] as const) {
		const code = "\tconst 消息 = '👩‍💻 é 中文 " + "x".repeat(200) + "';";
		const render = prepareToolPreview(kind, kind === "edit" ? `+1 ${code}` : code, "a.ts", piTheme);
		for (const width of [0, 1, 2, 6, 8, 12, 24, 48, 80]) {
			const rows = render(width, "      ");
			assert.equal(rows.length, 1);
			assert.doesNotMatch(rows[0]!, /\n|\t/);
			assert.ok(visibleWidth(rows[0]!) <= width);
			if (width >= 12) assert.match(stripAnsi(rows[0]!), /…/);
		}
	}
});

test("real write/edit execution supplies previews while native expansion remains intact", async (t) => {
	initTheme("dark");
	const cwd = await mkdtemp(join(tmpdir(), "pi-code-preview-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const write = createWriteToolDefinition(cwd) as ToolRenderers;
	const args = { path: "demo.ts", content: "const label = 1;\nreturn label;\n" };
	const result = await createWriteTool(cwd).execute("write-1", args, undefined);
	assert.equal(await readFile(join(cwd, args.path), "utf8"), args.content);
	const compactWrite = createCompactRenderers("write", write, glyphs);
	const ctx = context({ cwd, args, executionStarted: false });
	compactWrite.renderCall!(args, piTheme, ctx);
	const collapsed = compactWrite.renderResult!(result, { expanded: false, isPartial: false }, piTheme, ctx).render(80);
	assert.equal(collapsed.length, 3);
	assert.match(plain(collapsed)[0]!, /2 lines written/);
	assert.doesNotMatch(collapsed.join(""), /\x1b\[48[;:]/);
	const expanded = compactWrite.renderCall!(args, piTheme, { ...ctx, expanded: true }).render(80);
	assert.match(plain(expanded).join("\n"), /const label = 1;/);
	assert.notDeepEqual(plain(expanded), plain(collapsed));
	const hugeArgs = { path: "long.ts", content: `const value = '${"x".repeat(100_000)}';` };
	const hugeCtx = context({ cwd, args: hugeArgs, executionStarted: false });
	assert.equal(compactWrite.renderCall!(hugeArgs, piTheme, hugeCtx).render(40).length, 1);
	const huge = compactWrite.renderResult!(result, { expanded: false, isPartial: false }, piTheme, hugeCtx).render(40);
	assert.equal(huge.length, 2);
	assert.ok(huge.every((line) => visibleWidth(line) <= 40));
	assert.match(stripAnsi(huge[1]!), /…$/);
	const overwrittenArgs = { ...args, content: "replacement\n" };
	const overwritten = await createWriteTool(cwd).execute("write-2", overwrittenArgs, undefined);
	const overwriteCtx = context({ cwd, args: overwrittenArgs, executionStarted: false });
	const overwriteRows = compactWrite.renderResult!(overwritten, { expanded: false, isPartial: false }, piTheme, overwriteCtx).render(80);
	assert.doesNotMatch(overwriteRows.join(""), /\x1b\[48[;:]/);
	assert.match(plain(overwriteRows)[1]!, /1 replacement/);
	await createWriteTool(cwd).execute("write-3", args, undefined);

	const edit = createEditToolDefinition(cwd) as ToolRenderers;
	const editArgs = { path: args.path, edits: [{ oldText: "const label = 1;", newText: "const label = 2;" }] };
	const edited = await createEditTool(cwd).execute("edit-1", editArgs, undefined);
	assert.match(await readFile(join(cwd, args.path), "utf8"), /const label = 2;/);
	const compactEdit = createCompactRenderers("edit", edit, glyphs);
	const editCtx = context({ cwd, args: editArgs, executionStarted: false });
	compactEdit.renderCall!(editArgs, piTheme, editCtx);
	const rows = compactEdit.renderResult!(edited, { expanded: false, isPartial: false }, piTheme, editCtx).render(80);
	assert.match(plain(rows)[0]!, /\+1 −1/);
	assert.ok(rows.some((line) => line.includes(band(32, 96, 59))));
	const failed = compactEdit.renderResult!(text("Cannot edit"), { expanded: false, isPartial: false }, piTheme, { ...editCtx, isError: true }).render(80);
	assert.equal(failed.length, 1);
	assert.match(stripAnsi(failed[0]!), /Cannot edit/);
	const partial = compactEdit.renderResult!(edited, { expanded: false, isPartial: true }, piTheme, { ...editCtx, isPartial: true }).render(80);
	assert.equal(partial.length, 1);
	assert.match(stripAnsi(partial[0]!), /Running…/);
});
