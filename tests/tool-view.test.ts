import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	createAgentSession, createCodemodeExtension, createEditTool, createEditToolDefinition, createGrepTool,
	createReadTool, createReadToolDefinition, createToolSearchExtension, createWriteTool, createWriteToolDefinition,
	DefaultResourceLoader, generateDiffString, initTheme, keyHint, keyText, SessionManager, SettingsManager,
	type SourceInfo, type Theme, type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { theme as piTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { ToolExecutionComponent } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/tool-execution.js";
import { backgroundAnsi, getCapabilities, ProcessTerminal, resetCapabilitiesCache, rgbColor, setCapabilities, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { codeLines, prepareToolPreview } from "../extensions/open-tui/tool-preview.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import type { ToolViewConfig } from "../extensions/open-tui/config.ts";
import { resolveGlyphs } from "../extensions/open-tui/icons.ts";
import { plainTheme as theme, temporaryDirectory } from "./fixtures/test-helpers.ts";
import {
	createCompactRenderers, displayPath, fffKind, genericDetail, registerToolView, stripNotice,
	summarizeError, summarizeGeneric, summarizeResult, tailLines, tailResultLines, textOutput,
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

const glyphs = () => resolveGlyphs("unicode");

const text = (value: string, details?: unknown): ToolResult => ({ content: [{ type: "text", text: value }], details });

function context(overrides: Partial<RenderContext> = {}): RenderContext {
	return {
		keyText, keyHint, args: {}, toolCallId: "call-1", invalidate() {}, lastComponent: undefined,
		state: {}, cwd: "/repo", executionStarted: true, argsComplete: true, isPartial: false, expanded: false,
		showImages: false, isError: false, durationMs: undefined, outputPad: 1, ...overrides,
	};
}

function resultRows(renderer: ToolRenderers, result: ToolResult, ctx = context(), width = 100, palette = theme) {
	const { expanded, isPartial } = ctx;
	return renderer.renderResult!(result, { expanded, isPartial }, palette, ctx).render(width);
}

// Summaries, notices, and call details.
test("built-in summaries and tool-specific limits distinguish notices from literal output", () => {
	const cases: Array<[string, ToolResult, Record<string, unknown>, string]> = [
		["read", text("a\nb\n\n[Showing lines 1-2 of 9. Use offset=3 to continue.]", { truncation: { truncated: true } }), {}, "2 lines · truncated"],
		["read", { content: [{ type: "image", data: "", mimeType: "image/png" }], details: undefined }, {}, "image"],
		["read", text("a\nb\n\n[40 more lines in file. Use offset=3 to continue.]"), { limit: 2 }, "2 lines · more"],
		["bash", text("tail", { truncation: { truncated: true, totalLines: 131 } }), {}, "Done · 131 lines · truncated"],
		["edit", text("ok", { diff: " 1 a\n-2 b\n+2 c\n+3 d" }), {}, "+2 −1"],
		["write", text("Successfully wrote"), { content: "x\ny\n" }, "2 lines written"],
		["grep", text("a.ts:1: x\na.ts-2- ctx\nb.ts:9: y\n\n[100 matches limit reached. Use limit=200 for more, or refine pattern]", { matchLimitReached: 100 }), {}, "2 matches in 2 files · limit reached"],
		["find", text("a.ts\nb.ts\n\n[2 results limit reached]", { resultLimitReached: 2 }), {}, "2 files · limit reached"],
		["ls", text("a/\n\n[50KB limit reached]", { truncation: { truncated: true } }), {}, "1 entry · truncated"],
		["ls", text("a/\nb/\n\n[2 entries limit reached. Use limit=4 for more]", { entryLimitReached: 2 }), {}, "2 entries · limit reached"],
		["grep", text("a.ts:1: x", { linesTruncated: true }), {}, "1 match in 1 file · truncated"],
	];
	for (const [tool, result, args, expected] of cases) assert.equal(summarizeResult(tool, result, args), expected, tool);
	assert.equal(stripNotice("powershell", "body\n\n[Showing last 50.0KB of line 1 (line is 1.2MB). Full output: C:/tmp/o]"), "body");
	assert.equal(stripNotice("bash", "body\n\n[2 results limit reached]"), "body\n\n[2 results limit reached]");
	for (const name of ["read", "bash", "grep", "find", "ls"]) assert.equal(stripNotice(name, "body\n\n[first]\n"), "body\n\n[first]");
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
	for (const payload of [
		"\x1b\x1b[0m[2Aok", "\x9b\x9b0m2Aok", "\x9d0;MARKER\x9cok",
		"\x90+q544e\x9cok", "\x98sos\x9cok", "\x9epm\x9cok",
		"\x9fapc\x9cok", "\x1bc\x1bP+q544e\x1b\\ok", "\x7f\x80\x85\x9aok",
	]) {
		assert.equal(textOutput(text(payload)), "ok", `textOutput(${JSON.stringify(payload)})`);
		assert.equal(hasRawEscapeOrC1(textOutput(text(payload))), false);
		assert.deepEqual(tailLines(`line1\n${payload}`, 2), ["line1", "ok"]);
		assert.equal(hasRawEscapeOrC1(tailLines(`line1\n${payload}`, 2).join("\n")), false);
		const errorSummary = summarizeError("bash", text(`${payload} error\n\nCommand exited with code 1`));
		assert.equal(hasRawEscapeOrC1(errorSummary), false);
		assert.ok(errorSummary.includes("ok error"));
	}
	assert.equal(textOutput(text("col1\t中文\nline2\x7f\x9d0;title\x9c")), "col1\t中文\nline2");
	const compact = createCompactRenderers("custom_tool", undefined, glyphs, undefined, true);
	const expanded = context({ expanded: true });
	const args = { query: "\x1b\x1b[0m[2Asearch\x9d0;MARKER\x9c\x7f" };
	const call = compact.renderCall!(args, theme, expanded).render(120).join("");
	const output = resultRows(compact, text("\x9b\x9b0m2Aresult\x1bc\x1bP+q544e\x1b\\\x7f"), expanded).join("");
	assert.equal(hasRawEscapeOrC1(call + output), false);
	assert.ok(call.includes("search") && output.includes("result"));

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
		const image = { content: [{ type: "image", data: "", mimeType: "image/png\x1b]52;c;Y2xpcA==\x07\x9b2A\x7f" }], details: undefined } as ToolResult;
		const imageRendered = resultRows(compact, image, expanded).join("");
		assert.equal(hasRawEscapeOrC1(imageRendered), false);
		assert.ok(imageRendered.includes("[Image: [image/png]]"));
	} finally {
		setCapabilities(savedCaps);
	}
});

test("live tails skip empty frames and preserve indentation and progress across blocks", () => {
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
	assert.deepEqual(tailResultLines(text("a\nb"), 0), ["a", "b"]);
	assert.deepEqual(tailLines("a\nb\nc", -1), ["b", "c"]);
});

test("live tails match textOutput for multiline, nested and C1 escapes cleaned per block", () => {
	const blocks = (...values: unknown[]): ToolResult => ({
		content: values.map((value) => ({ type: "text", text: value })) as ToolResult["content"],
		details: undefined,
	});
	const cases: Array<[ToolResult, string[]]> = [
		[blocks("pre\x1b[31", "mred"), ["pre[31", "mred"]],
		[blocks("first\x1b]0;unterminated", "second\nthird"), ["first", "second", "third"]],
		[blocks(null, "ok1\nok2", 42), ["ok1", "ok2"]],
		[text("pre\x1b[31\n\tmred\nx"), ["pre[31", "\tmred", "x"]],
		[text("a\nbefore\x1b]52;c;hidden\npayload\x07after\nb"), ["a", "beforeafter", "b"]],
		[text("pre\x1b_hidden\npayload\x1b\\red\nx\ny"), ["prered", "x", "y"]],
		[text("pre\x1bPhidden\npayload\x1b\\red\nx\ny"), ["prered", "x", "y"]],
		[text("pre\x9d0;hidden\npayload\x9cred\nx\ny"), ["prered", "x", "y"]],
		[text("head\n\x1b]0;unterminated\nline2\nline3\nline4"), ["head"]],
		[text("head\n\x1b\x1b[0m]0;unterminated\nline2\nline3\nline4"), ["head"]],
		[text("head\n\x90unterminated\nline2\nline3\nline4"), ["head"]],
		// Removing C0 must not turn a smuggled C1 prefix into a valid CSI.
		[text("\t  kept\n\x9b\x0131mhello\n\x9b32mclean\x9b0m\n\x7f\x9b\x9d\n"), ["\t  kept", "31mhello", "clean"]],
	];
	for (const [input, expected] of cases) {
		assert.deepEqual(textOutput(input).split("\n").filter((line) => line.trim()).slice(-3), expected);
		assert.deepEqual(tailResultLines(input, 3), expected);
	}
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

async function withToolSession(t: TestContext, scenario: "builtin" | "override" | "grep") {
	const cwd = temporaryDirectory(t, "pi-tool-view-");
	const settingsManager = SettingsManager.inMemory();
	const view: ToolViewConfig = { mode: "compact", extensionTools: false, exclude: [] };
	const builtin = scenario === "builtin";
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager,
		noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
		additionalExtensionPaths: builtin ? ["builtin:codemode", "builtin:tool-search"] : [],
		extensionFactories: [
			...(builtin ? [
				{ name: "codemode", factory: createCodemodeExtension(), builtin: true },
				{ name: "tool-search", factory: createToolSearchExtension(), builtin: true },
			] : []),
			(pi) => {
				registerToolView(pi, () => view, glyphs, 25);
				if (scenario === "override") {
					for (const name of ["write", "codemode", "tool_search"]) pi.registerTool({ ...createWriteToolDefinition(cwd), name });
				}
				if (builtin) for (const name of ["browser_snapshot", "browser_click", "browser_screenshot", "browser_tabs"]) {
					pi.registerTool({ ...createReadToolDefinition(cwd), name, description: "Browser automation", exposure: "deferred", defaultActive: false });
				}
			},
		],
	});
	await resourceLoader.reload();
	assert.deepEqual(resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
		tools: builtin ? ["+codemode", "+tool_search"] : scenario === "grep" ? ["grep"] : undefined,
	});
	t.after(() => session.dispose());
	initTheme("dark");
	return { cwd, session, view, runner: session.extensionRunner };
}

test("real codemode and tool search collapse by default and expand natively", async (t) => {
	const { cwd, session, runner, view } = await withToolSession(t, "builtin");
	const native = session.getToolDefinition("codemode")!;
	const compact = runner.resolveToolRenderers("codemode", () => native)!;
	const toolContext = runner.createToolContext("codemode-test", undefined);
	const args = { code: '// @options: {"max_output_tokens": 2000}\ntext("hello");\nreturn 42;' };
	const ctx = context({ cwd, args, executionStarted: false, durationMs: 1200 });
	const result = await native.execute("codemode-test", args, undefined, undefined, toolContext);
	const render = (expanded: boolean) => {
		const current = { ...ctx, expanded };
		const call = compact.renderCall!(args, piTheme, current).render(100);
		return plain([...call, ...resultRows(compact, result, current, 100, piTheme)]).join("\n");
	};
	const collapsed = render(false);
	assert.match(collapsed, /Codemode\(text\("hello"\); … \(\+1 lines\)\).*Done · 1\.2s.*hello/s);
	assert.doesNotMatch(collapsed, /Script completed|Wall time|Output:|return 42/);
	assert.match(render(true), /return 42;.*hello.*42/s);
	assert.equal(render(false), collapsed);
	const failed = await native.execute("codemode-error", { code: 'text("partial output"); throw new Error("boom");' }, undefined, undefined, toolContext);
	const failure = plain(resultRows(compact, failed, { ...ctx, state: {}, isError: true }, 100, piTheme)).join("\n");
	assert.match(failure, /Failed · 1\.2s.*Error: boom/s);
	assert.doesNotMatch(failure, /Script failed|partial output/);
	const search = session.getToolDefinition("tool_search")!;
	const searchView = runner.resolveToolRenderers("tool_search", () => undefined)!;
	const searchArgs = { query: "browser", limit: 4 };
	const searchResult = await search.execute("search-test", searchArgs, undefined, undefined, toolContext);
	const searchContext = context({ cwd, args: searchArgs, durationMs: 24, executionStarted: false });
	const rows = (expanded: boolean) => {
		const current = { ...searchContext, expanded };
		searchView.renderCall!(searchArgs, piTheme, current);
		return plain(resultRows(searchView, searchResult, current, 180, piTheme)).join("\n");
	};
	assert.match(rows(false), /Loaded 4 tools · 24ms.*browser_snapshot · browser_click · browser_screenshot · \+1 more/s);
	assert.doesNotMatch(rows(false), /browser_tabs/);
	assert.match(rows(true), /browser_tabs/);
	assert.ok(session.getActiveToolNames().includes("browser_tabs"));
	view.exclude = ["codemode", "tool_search"];
	assert.equal(runner.resolveToolRenderers("tool_search", () => undefined), undefined);
	assert.equal(runner.resolveToolRenderers("codemode", () => native), native);
});

test("compact codemode keeps each edit, sums successful changes and expands saved diffs", async (t) => {
	const { cwd, session, runner, view } = await withToolSession(t, "builtin");
	const native = session.getToolDefinition("codemode")!;
	const compact = runner.resolveToolRenderers("codemode", () => native)!;
	const id = "parent";
	const args = { code: [
		'await tools.write({ path: "sample.ts", content: "start" });',
		'await tools.edit({ path: "sample.ts", edits: [{ oldText: "start", newText: "first\\nsecond" }] });',
		'try { await tools.edit({ path: "sample.ts", edits: [{ oldText: "missing", newText: "unused" }] }); } catch {}',
		'await tools.edit({ path: "sample.ts", edits: [{ oldText: "second", newText: "last" }] });',
		'for (let i = 0; i < 4; i++) await tools.read({ path: "sample.ts" });',
		'text("script output");',
	].join("\n") };
	session.agent.state.messages.push({
		role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: args }],
		api: "openai-responses", provider: "openai", model: "test", stopReason: "toolUse", timestamp: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	await runner.emit({ type: "tool_execution_start", toolName: "codemode", toolCallId: id, args });
	const result = await native.execute(id, args, undefined, undefined, runner.createToolContext(id, undefined));
	assert.ok(!result.isError, JSON.stringify(result.content));
	assert.equal(await readFile(join(cwd, "sample.ts"), "utf8"), "first\nlast");
	const patch = await runner.emitToolResult({ type: "tool_result", toolName: "codemode", toolCallId: id,
		input: args, content: result.content, details: result.details, isError: false });
	const saved = JSON.parse(JSON.stringify({ ...result, ...patch }));
	assert.deepEqual(saved.content, result.content);
	await runner.emit({ type: "tool_execution_end", toolName: "codemode", toolCallId: id, result: saved, isError: false });
	const ctx = context({ args, cwd, durationMs: 5300, executionStarted: false });
	const rows = resultRows(compact, saved, ctx, 160, piTheme);
	const shown = plain(rows).join("\n");
	assert.match(shown, /Edit\(sample\.ts\).*\+2 -1.*-1 start.*\+2 second.*Edit\(sample\.ts\).*\+1 -1.*-2 second.*\+2 last/s);
	assert.match(shown, /Done · 8 calls · 1 failed · 5\.3s · \+3 -2/);
	assert.match(shown, /script output/);
	assert.match(shown, /✗ Edit\(sample\.ts\)/);
	assert.equal(shown.match(/Read\(sample\.ts\)/g)?.length, 3);
	assert.ok(rows.some(line => line.includes(piTheme.fg("toolDiffAdded", "+3")) && line.includes(piTheme.fg("toolDiffRemoved", "-2"))));
	const expanded = plain(resultRows(compact, saved, { ...ctx, expanded: true }, 160, piTheme)).join("\n");
	assert.match(expanded, /script output/);
	assert.match(expanded, /-1 start.*\+2 last/s);
	for (const width of [1, 8, 36]) assert.ok(resultRows(compact, saved, ctx, width, piTheme).every(line => visibleWidth(line) <= width));
	view.mode = "minimal";
	const minimal = runner.resolveToolRenderers("codemode", () => native)!;
	assert.doesNotMatch(plain(resultRows(minimal, saved, context(), 160, piTheme)).join("\n"), /\+3 -2|\+2 last/);
});

test("codemode edit history isolates concurrent parents, caps diff text and keeps exact counts", async (t) => {
	const { runner, session, view } = await withToolSession(t, "builtin");
	const native = session.getToolDefinition("codemode")!;
	const compact = runner.resolveToolRenderers("codemode", () => native)!;
	const start = (id: string) => runner.emit({ type: "tool_execution_start", toolName: "codemode", toolCallId: id, args: {} });
	const edit = async (parentToolCallId: string, id: string, diff: string) => {
		const call = { toolName: "edit", parentToolCallId, toolCallId: id };
		await runner.emit({ ...call, type: "tool_execution_start", args: { path: id + ".txt" } });
		await runner.emit({ ...call, type: "tool_execution_end", result: text("ok", { diff }), isError: false });
	};
	const finish = (id: string, children: string[]) => runner.emitToolResult({
		type: "tool_result", toolCallId: id, toolName: "codemode", input: {}, content: [], isError: false,
		details: { calls: children.map(child => ({ id: child, name: "edit", status: "ok", args: "{}" })) },
	});
	await start("a");
	await start("b");
	await edit("a", "a/2", "-1 original\n+1 second");
	await edit("b", "b/1", "+1 unrelated");
	const long = Array.from({ length: 20 }, (_, i) => "+" + (i + 1) + " row" + (i + 1)).join("\n");
	await edit("a", "a/1", long + "\n+21 " + "x".repeat(70_000));
	const a = text("", (await finish("a", ["a/1", "a/2"]))?.details);
	const b = text("", (await finish("b", ["b/1"]))?.details);
	const render = (result: ToolResult, expanded = false) => plain(resultRows(compact, result, context({ expanded }), 150, piTheme)).join("\n");
	assert.match(render(a), /a\/1\.txt.*row16.*4 lines.*diff truncated.*a\/2\.txt.*Done · 2 calls · \+22 -1/s);
	assert.doesNotMatch(render(a), /row17|unrelated/);
	assert.match(render(a, true), /row20.*diff truncated.*original/s);
	assert.match(render(b), /unrelated.*Done · 1 call · \+1 -0/s);
	assert.ok(JSON.stringify(a).length < 2000);
	await runner.emit({ type: "tool_execution_end", toolName: "codemode", toolCallId: "a", result: a, isError: false });
	assert.equal(await finish("a", ["a/1"]), undefined);
	await runner.emit({ type: "session_shutdown", reason: "reload" });
	assert.equal(await finish("b", ["b/1"]), undefined);
	view.exclude = ["edit"];
	await start("excluded");
	await edit("excluded", "excluded/1", "+1 omitted");
	assert.equal(await finish("excluded", ["excluded/1"]), undefined);
});

test("codemode previews skip saved-output truncation headers and preserve warnings otherwise", () => {
	const warning = "Warning: truncated output (original token count: 1000)";
	const header = `${warning}\nTotal output lines: 200\n\n`;
	const output = `${header}==> text 1/2 <==\nactual output\n…900 tokens truncated…tail`;
	const compact = createCompactRenderers("codemode", undefined, glyphs);
	const render = (value: string, fullOutputPath?: unknown) =>
		plain(resultRows(compact, text(value, { calls: [], fullOutputPath }), context(), 160));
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
		const rows = plain(resultRows(compact, result, context({ isError: true, durationMs: 1200 }), 160));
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
	const completed = plain(row.render(140)).filter(line => line.trim()).join("\n");
	assert.match(completed, /1 earlier call.*✓ Read\(src\/config.ts\) · 12ms.*✗ Bash\(npm test\) · 1\.2s.*⊘ external_tool.*actual output 中文/s);
	assert.doesNotMatch(completed, /hidden.txt|-1ms|second line/);
	row.updateResult({ ...text("", { calls: [...calls, { name: "read", args: "{}", status: "running" }] }), isError: false }, true);
	assert.match(plain(row.render(140)).join("\n"), /… Read.*\n.*Running….*5 calls · 1 running/);
	row.updateResult({ ...text("Script error:\nboom", { calls }), isError: true });
	const failed = plain(row.render(140)).join("\n");
	assert.match(failed, /Failed · 4 calls · 1 failed · 1 cancelled/);
	assert.match(failed, /\n +boom/);
	for (const width of [1, 8, 20, 80]) assert.ok(row.render(width).every(line => visibleWidth(line) <= width));
	assert.equal(summarizeError("codemode", text("Script error:\nprinted text\nScript error:\nactual failure")), "actual failure");
});

test("tool_search summaries validate loaded names and preserve generic fallback", () => {
	const compact = createCompactRenderers("tool_search", undefined, glyphs);
	for (const loaded of [null, {}, [1], [""], [" "]]) {
		assert.equal(summarizeResult("tool_search", text("Unexpected result", { loaded }), {}), "1 line · Unexpected result");
	}
	const result = text("loaded", { loaded: ["one\x1b[2~", "two\nname", "three", "four"] });
	assert.match(resultRows(compact, result, context(), 140)[1], /one · two name · three · \+1 more/);
});

// Registration, native rendering, and scroll caches.
test("registration respects native renderers, opt-in, exclusions and execution lifecycle", async (t) => {
	const { cwd, session, runner, view } = await withToolSession(t, "override");
	view.mode = "native";
	const native = createEditToolDefinition(cwd) as ToolRenderers;
	assert.equal(runner.resolveToolRenderers("edit", () => native), native);
	view.mode = "compact";
	const thirdParty = session.getToolDefinition("write")!;
	assert.equal(runner.resolveToolRenderers("write", () => thirdParty), thirdParty);
	assert.equal(runner.resolveToolRenderers("unregistered", () => native), native);
	assert.equal(runner.resolveToolRenderers("edit", () => undefined), undefined);
	const compact = runner.resolveToolRenderers("edit", () => native)!;
	assert.equal(compact.renderShell, "self");
	const frames: string[] = [];
	const ctx = context({ cwd, args: { path: "a.ts" }, isPartial: true, invalidate() { frames.push(render()); } });
	const render = (): string => compact.renderCall!(ctx.args, piTheme, ctx).render(80)[0]!;
	const history = render();
	await delay(60);
	assert.equal(frames.length, 0, "history does not start a timer");
	const start = () => runner.emit({ type: "tool_execution_start", toolName: "edit", toolCallId: ctx.toolCallId, args: ctx.args });
	await start();
	assert.equal(render(), history);
	const deadline = performance.now() + 5000;
	while (!frames.length && performance.now() < deadline) await delay(5);
	assert.ok(frames.length);
	assert.notEqual(frames[0], history, "first pulse dims the dot");
	await runner.emit({ type: "tool_execution_end", toolName: "edit", toolCallId: ctx.toolCallId, result: {}, isError: false });
	const stopped = frames.length;
	await delay(60);
	assert.equal(frames.length, stopped);
	view.extensionTools = true;
	for (const name of ["write", "codemode", "tool_search"]) {
		const replacement = session.getToolDefinition(name)!;
		const renderer = runner.resolveToolRenderers(name, () => replacement)!;
		assert.deepEqual(resultRows(renderer, text("Custom", { loaded: ["custom"] })), ["   └  1 line · Custom"], name);
		view.extensionTools = false;
		assert.equal(runner.resolveToolRenderers(name, () => replacement), replacement);
		view.extensionTools = true;
	}
	assert.equal(runner.resolveToolRenderers("mcp__late", () => undefined)?.renderShell, "self");
	view.exclude = ["mcp__late", "edit"];
	assert.equal(runner.resolveToolRenderers("mcp__late", () => undefined), undefined);
	assert.equal(runner.resolveToolRenderers("edit", () => native), native);
	await start();
	render();
	await runner.emit({ type: "session_shutdown", reason: "reload" });
	await delay(60);
	assert.equal(frames.length, stopped);
});

test("FFF requires both an official source and a matching entry path", () => {
	const git = "git:github.com/dmtrKovalenko/fff@v0.11.0";
	const entry = "/agent/git/fff/packages/pi-fff/src/index.ts";
	const info = (source: string, path = entry): SourceInfo => ({ source, path, scope: "user", origin: "package" });
	for (const source of [
		info(git), info("https://github.com/dmtrKovalenko/fff.git", entry.replaceAll("/", "\\")),
		info("git@github.com:dmtrKovalenko/fff.git#95fd777"), info("npm:@ff-labs/pi-fff@0.11.0", "/agent/npm/pi-fff/src/index.ts"),
		info("local", "C:\\agent\\node_modules\\@ff-labs\\pi-fff\\src\\index.ts"),
	]) {
		assert.equal(fffKind("ffgrep", source), "grep");
		assert.equal(fffKind("fffind", source), "find");
	}
	for (const name of ["grep", "fff-multi-grep", "multi_grep"]) assert.equal(fffKind(name, info(git)), "grep");
	assert.equal(fffKind("find", info(git)), "find");
	for (const source of [
		undefined, info("local"), info("builtin", "builtin:grep"), info("npm:@ff-labs/pi-fff-wrapper"),
		info("git:github.com/another-owner/fff"), info(git + "-wrapper", "/agent/git/fff/src/index.ts"),
		info("git:github.com/dmtrKovalenko/fff-wrapper"), info("https://github.com.example.org/dmtrKovalenko/fff.git"),
		info(git, entry + ".bak"), info(git, "/agent/git/fff/packages/pi-fff-wrapper/src/index.ts"),
		info(git, "C:\\agent\\git\\fff\\packages\\another-plugin\\src\\index.ts"),
	]) for (const name of ["grep", "ffgrep", "fffind"]) assert.equal(fffKind(name, source), undefined);
	for (const name of ["bash", "fff-mode", "fff-grep", "ffgrep-wrapper"]) assert.equal(fffKind(name, info(git)), undefined);
});

test("extension-tool opt-in leaves built-in grep unchanged", async (t) => {
	const { cwd, session, runner, view } = await withToolSession(t, "grep");
	const native = session.getToolDefinition("grep")!;
	await createWriteTool(cwd).execute("grep-fixture", { path: "rows.txt", content: "alpha\nbeta\ngamma\n" });
	const args = { pattern: "^(beta|gamma)$", path: "rows.txt" };
	const result = await createGrepTool(cwd).execute("grep-search", args);
	const rows = (expanded: boolean) => resultRows(runner.resolveToolRenderers("grep", () => native)!, result,
		context({ cwd, args, expanded, executionStarted: false }), 100, piTheme);
	const collapsed = rows(false), expanded = rows(true);
	assert.match(stripAnsi(collapsed.join("")), /2 matches in 1 file/);
	view.extensionTools = true;
	assert.deepEqual(rows(false), collapsed);
	assert.deepEqual(rows(true), expanded);
	assert.notDeepEqual(plain(expanded), plain(collapsed));
});

test("generic summaries keep identifying details, bounds and sanitized text", () => {
	assert.equal(genericDetail({ db: "mysql", sql: "select 1\nfrom t" }, "/repo"), "select 1 … (+1 lines)");
	assert.equal(genericDetail({ limit: 3, path: "/repo/src/a.ts" }, "/repo"), "src/a.ts");
	assert.equal(summarizeGeneric(text("a\uFFF9b\uFFFAc\uFFFBd")), "1 line · abcd");
	assert.equal(summarizeGeneric(text("10%\r20%\r100%\ndone")), "2 lines · 100%", "progress frames are not lines");
	assert.equal(summarizeGeneric(text("\x1b[31mred\x1b[0m\tx")), "1 line · red x");
});

test("generic tools delegate expansion, errors and completion while keeping partial rows compact", () => {
	let calls = 0;
	const native = () => { calls++; return { render: () => ["native"], invalidate() {} }; };
	const compact = createCompactRenderers("wiki_lookup", { renderCall: native, renderResult: native }, glyphs, undefined, true);
	const state = {};
	for (const [expanded, isPartial, isError, count] of [
		[false, true, false, 0], [true, false, false, 2], [false, true, false, 0], [false, true, true, 2], [false, false, false, 2],
	] as const) {
		calls = 0;
		const ctx = context({ state, expanded, isPartial, isError });
		compact.renderCall!({}, theme, ctx).render(40);
		resultRows(compact, text("progress"), ctx);
		assert.equal(calls, count);
	}
});

test("built-in name replacements use generic call and error parsing", () => {
	const generic = (name: string) => createCompactRenderers(name, undefined, glyphs, undefined, true);
	const args = { path: "/repo/a.ts", offset: 5, limit: 2 };
	assert.deepEqual(generic("read").renderCall!(args, theme, context()).render(80), [" ● Read(a.ts)"]);
	const failed = resultRows(generic("bash"), text("real first line\nmore\n\nCommand not valid"), context({ isError: true }));
	assert.deepEqual(failed, ["   └  real first line"]);
});

test("malformed result fields keep real generic rows on the sanitized rendering path", () => {
	initTheme("dark");
	const compact = createCompactRenderers("plain_tool", undefined, glyphs, undefined, true);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("plain_tool", "call-1", { "ke\uFFF9y": "v\uFFFAalu\uFFFBe" },
		{ showImages: false }, compact, tui, "/repo");
	const content = [
		{ type: "text", text: null }, { type: "text" }, { type: "text", text: 42 },
		{ type: "text", text: "first\x1b]0;HIDDEN\x07\x9b2A\nsecond" },
		{ type: "image", data: "" }, { type: "image", data: 42, mimeType: "image/png" },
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

test("real tool scroll cache tracks icons, theme, expansion, padding and result changes", async () => {
	initTheme("dark", false);
	const cwd = process.cwd();
	const args = { path: "extensions/open-tui/footer.ts", limit: 3 };
	const native = createReadToolDefinition(cwd) as ToolRenderers;
	let icons = resolveGlyphs("ascii");
	const compact = createCompactRenderers("read", native, () => icons);
	const tui = new TuiAltScreen(new ProcessTerminal(), false);
	const row = new ToolExecutionComponent("read", "scroll-update", args, { showImages: false }, compact, tui, cwd);
	const result = await createReadTool(cwd).execute("scroll-update", args, undefined);
	const block = result.content.find((block) => block.type === "text");
	assert.ok(block?.type === "text");
	const output = block.text;
	let reads = 0;
	// Observe access to the real tool output without changing its value or the renderer.
	Object.defineProperty(block, "text", { enumerable: true, get() { reads++; return output; } });
	row.updateResult({ ...result, isError: false }, true);
	assert.match(plain(row.render(80)).join("\n"), /Running…/);
	row.updateResult({ ...result, isError: false });
	const dark = row.render(80);
	assert.match(plain(dark).join("\n"), /3 lines · more/);
	assert.deepEqual(row.render(80), dark);
	reads = 0;
	for (const width of [199, 80, 8, 1]) assert.ok(row.render(width).every(line => visibleWidth(line) <= width));
	icons = resolveGlyphs("unicode");
	assert.ok(row.render(80).some(line => line.includes(icons.toolResult)));
	icons = resolveGlyphs("unicode", "minimal");
	assert.ok(row.render(80).some(line => line.includes("›")));
	assert.equal(reads, 0);
	icons = resolveGlyphs("ascii");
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

test("codemode scroll cache refreshes when a mode changes non-gutter glyphs", () => {
		const calls = [{ name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 1 }];
		let icons = resolveGlyphs("unicode");
		const compact = createCompactRenderers("codemode", undefined, () => icons);
		const tui = new TuiAltScreen(new ProcessTerminal(), false);
		const row = new ToolExecutionComponent("codemode", "icon-refresh", { code: "await work();" }, { showImages: false }, compact, tui, "/repo");
		row.updateResult({ ...text("done", { calls }), isError: false });
		const unicode = plain(row.render(100)).join("\n");
		assert.match(unicode, /✓ Read/);
		icons = resolveGlyphs("nerd");
		const nerd = plain(row.render(100)).join("\n");
		assert.match(nerd, / Read/);
		assert.notEqual(nerd, unicode);
});

test("shell errors retain exit, abort and timeout details", () => {
	assert.equal(summarizeError("bash", text("out\n\nCommand exited with code 2")), "Exited with code 2 · 1 line · out");
	assert.equal(summarizeError("bash", text("Command aborted")), "Aborted · no output");
	assert.equal(
		summarizeError("bash", text("x\n\n[Showing lines 2-3 of 3. Full output: /tmp/o]\n\nCommand timed out after 30 seconds", {
			truncation: { truncated: true, totalLines: 3 },
		})),
		"Timed out after 30 seconds · 3 lines · truncated · x",
	);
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
		const rows = prepareToolPreview("edit", diff, "a.ts", piTheme)(80, "      ");
		assert.match(plain(rows).join("\n"), /-1 const label = 1;.*\+1 const label = 2;.* 2 return label;/s);
		const removed = appearance === "dark" ? band(70, 30, 32) : band(255, 230, 230);
		const added = appearance === "dark" ? band(26, 55, 40) : band(229, 245, 232);
		const removedWord = appearance === "dark" ? band(124, 42, 48) : band(255, 188, 188);
		const addedWord = appearance === "dark" ? band(32, 96, 59) : band(174, 226, 185);
		for (const [line, base, word] of [[rows[0], removed, removedWord], [rows[1], added, addedWord]]) {
			assert.ok(line.includes(base) && line.includes(word));
		}
		assert.equal(visibleWidth(rows[0]!), 78, "band ends two columns before right edge");
		assert.doesNotMatch(rows[2]!, /\x1b\[48[;:]/);
		for (const length of [64, 512]) {
			const oldText = "const 标签 = '👩‍💻 old'; const count = 1;".padEnd(length, " ");
			const newText = "const 标签 = '👩‍💻 new'; const count = 2;".padEnd(length, " ");
			const rows = prepareToolPreview("edit", `-1 ${oldText}\n+1 ${newText}`, "plain.unknown", piTheme)(600, "");
			assert.ok(stripAnsi(rows[0]!).startsWith(`-1 ${oldText}`));
			assert.ok(stripAnsi(rows[1]!).startsWith(`+1 ${newText}`));
			assert.ok(rows[0].includes(`${removedWord}old${removed}`));
			assert.ok(rows[1].includes(`${addedWord}new${added}`));
		}
	}
	initTheme("dark");
	const syntax = prepareToolPreview("edit", "-1 /* old comment\n+1 const answer = 42;\n 2 unchanged", "a.ts", piTheme)(80, "");
	assert.ok(syntax[1]!.includes(piTheme.fg("syntaxKeyword", "const")), "deleted comment does not color the new file");
});

test("word pairing stays in adjacent runs and falls back for unrelated or oversized lines", () => {
	initTheme("dark");
	const strong = band(32, 96, 59);
	for (const diff of [
		"-1 abc\n+1 xyz",
		"-1 const label = 1;\n    ...\n+1 const label = 2;",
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

test("short word diffs fall back when their edit distance exceeds 256", () => {
	initTheme("dark");
	const shared = `标签 👩‍💻 ${"x".repeat(170)} `;
	for (const count of [128, 129]) {
		const oldText = shared + "!".repeat(count) + ";";
		const newText = shared + "#".repeat(count) + ";";
		assert.ok(Math.max(oldText.length, newText.length) <= 512);
		const rows = prepareToolPreview("edit", `-1 ${oldText}\n+1 ${newText}`, "plain.unknown", piTheme)(600, "");
		assert.equal(rows[0].includes(band(124, 42, 48)), count === 128);
		assert.equal(rows[1].includes(band(32, 96, 59)), count === 128);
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
	const cwd = temporaryDirectory(t, "pi-code-preview-");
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
	const hugeArgs = { path: "long.ts", content: `const value = '${"x".repeat(100_000)}';` };
	const hugeCtx = context({ cwd, args: hugeArgs, executionStarted: false });
	assert.equal(compactWrite.renderCall!(hugeArgs, piTheme, hugeCtx).render(40).length, 1);
	const huge = compactWrite.renderResult!(result, { expanded: false, isPartial: false }, piTheme, hugeCtx).render(40);
	assert.equal(huge.length, 2);
	assert.ok(huge.every((line) => visibleWidth(line) <= 40));
	assert.match(stripAnsi(huge[1]!), /…$/);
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
	for (const [partial, expected] of [[false, /Cannot edit/], [true, /Running…/]] as const) {
		const output = resultRows(compactEdit, partial ? edited : text("Cannot edit"), { ...editCtx, isError: !partial, isPartial: partial }, 80, piTheme);
		assert.equal(output.length, 1);
		assert.match(stripAnsi(output[0]), expected);
	}
});
