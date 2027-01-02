import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { copyFileSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createEventBus, Theme, type ExtensionContext, type ReadonlyFooterDataProvider } from "@earendil-works/pi-coding-agent";
import { createFooterSegments, type FooterStateMessage } from "../extensions/open-tui/footer-segments.ts";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../extensions/open-tui/config.ts";
import { installFooter, shortHostname } from "../extensions/open-tui/footer.ts";
import type { LiveTps } from "../extensions/open-tui/telemetry.ts";
import { emptyGitStatus } from "../extensions/open-tui/git.ts";
import { detectNerdFont, resolveGlyphs, resolveIconMode, runtimeSymbol } from "../extensions/open-tui/icons.ts";
import { clearRuntimeCache, readRuntimeInfo } from "../extensions/open-tui/runtime.ts";
import { getModelMeta, getUsageTotals, invalidateUsageCache, type FooterState } from "../extensions/open-tui/state.ts";
import {
	basenamePath, fitSegmentsByPriority, sanitizeStatus, sanitizeStatusPreservingStyles,
	sanitizeTerminalText, stripAnsi, truncateBranch, truncatePath,
} from "../extensions/open-tui/utils.ts";
import { plainTheme as theme, preserveEnvironment, temporaryDirectory } from "./fixtures/test-helpers.ts";

test("invalid messages are atomic and valid updates copy fields and replace old overrides", () => {
	const events = createEventBus();
	let redraws = 0;
	const registry = createFooterSegments(events, () => redraws++);
	let lifecycle = "";
	events.on("open-tui:footer:state", (value) => {
		const state = value as FooterStateMessage;
		if (state.available) lifecycle = state.lifecycle;
	});
	registry.activate();
	const original = {
		lifecycle, key: "system:host", position: { row: 1, side: "right" },
		text: hostname(), compactText: "\x1b[32mhost\x1b]52;c;secret\x07\r", order: 3, priority: 7,
	};
	events.emit("open-tui:footer:set", original);
	original.position.side = "left";
	original.text = "changed after publication";
	const saved = registry.getSegments();
	assert.equal(saved[0]?.text, hostname());
	assert.equal(saved[0]?.compactText, "\x1b[32mhost");
	assert.deepEqual(saved[0]?.position, { row: 1, side: "right", edge: "end" });
	for (const invalid of [
		null, [], "text", {},
		...[{ lifecycle: "obsolete" }, { key: " " }, { text: 42 }, { compactText: null },
			{ order: NaN }, { priority: Infinity }, { priority: "4" }].map((patch) => ({ ...original, ...patch })),
		...[{ row: 3, side: "left" }, { row: 1, side: "center" }, { row: 1, side: "left", edge: "middle" },
			{ before: "cost", after: "tokens" }, { before: "cost", row: 1 }, { after: "cost", side: "right" },
			{ before: "missing" }].map((position) => ({ ...original, position })),
	]) {
		events.emit("open-tui:footer:set", invalid);
		assert.equal(registry.getSegments(), saved, `invalid message changed the registry: ${JSON.stringify(invalid)}`);
	}
	assert.equal(redraws, 1, "invalid updates do not request a redraw");
	events.emit("open-tui:footer:set", {
		lifecycle, key: original.key, position: { after: "cost" }, text: hostname(), futureField: true,
	});
	assert.deepEqual(registry.getSegments(), [{
		key: original.key, position: { after: "cost" }, text: hostname(), compactText: undefined, order: 0, priority: -1,
	}]);
	assert.equal(redraws, 2);
	for (let index = 0; index < 2; index++) events.emit("open-tui:footer:remove", { key: original.key, lifecycle });
	assert.deepEqual(registry.getSegments(), []);
	assert.equal(redraws, 3, "removing a missing entry does not request a redraw");
});

test("fitting counts actual surviving separators and compacts by priority across both sides", () => {
	const compacted = fitSegmentsByPriority([
		{ text: "important model", compactText: "model", priority: 3 },
		{ text: "system memory usage", compactText: "mem", priority: -1 },
	], 19, "...", { compactOrder: "priority" });
	assert.deepEqual(compacted, ["important model", "mem"]);
	const parts = [
		{ text: "left", priority: 4 },
		{ text: "low priority contribution", priority: -1 },
		{ text: "统计", priority: 2 },
		{ text: "费用", priority: 1 },
	];
	const fit = (width: number) => fitSegmentsByPriority(parts, width, "...", {
		gapWidth: (previous, next) => previous < 1 && next >= 1 ? 1 : 3,
	});
	assert.deepEqual(fit(16), ["left", "", "统计", "费用"]);
	for (let width = 0; width <= 60; width++) {
		const fitted = fit(width);
		const left = fitted[0]!;
		const right = fitted.slice(1).filter(Boolean).join(" | ");
		assert.ok(visibleWidth(left) + visibleWidth(right) + (left && right ? 1 : 0) <= width);
	}
});

test("native paths preserve roots, branch prefixes and sanitized text within the budget", () => {
	assert.equal(truncateBranch("fix/cwd-footer-truncation", 20), "fix/cwd-footer-tr...");
	for (const [style, value, expected] of [
		[posix, "/", "/"], [posix, "~", "~"], [posix, "/work/project\\draft/", "project\\draft"],
		[win32, "C:\\", "C:\\"], [win32, "C:\\work\\project\\", "project"],
		[win32, "C:/work/project/", "project"], [win32, "\\\\server\\share\\", "share"],
	] as const) {
		assert.equal(basenamePath(value, style), expected);
	}
	assert.equal(truncatePath("/long-parent/project\\draft", 24, posix), "/.../project\\draft");
	assert.equal(truncatePath("C:\\long-parent\\project", 18, win32), "C:\\...\\project");
	assert.equal(truncatePath("~/projects/pi-open-tui", 18), "~/.../pi-open-tui");
	const windows = "C:\\long\x1b[31m-parent\\my  \x9b2A项目\x7f\uFFF9\x07";
	assert.equal(truncatePath(windows, 60, win32), "C:\\long-parent\\my  项目");
	assert.equal(truncatePath(windows, 16, win32), "C:\\...\\my  项目");
	assert.equal(truncatePath(windows, 12, win32), "C:\\...\\my...");
	assert.equal(truncatePath("/work/\x1b]0;TITLE\x07app\x00", 20, posix), "/work/app");
});

test("footer layout terminates even when truncation cannot shrink", () => {
	// Keep the timeout outside the render thread so a livelock fails the suite.
	const url = pathToFileURL(join(import.meta.dirname, "../extensions/open-tui/utils.ts")).href;
	const script = `
		import assert from "node:assert/strict";
		import { fitSegmentsByPriority as fit, truncatePath, visibleWidth } from ${JSON.stringify(url)};
		const fitted = fit([
			{ text: "示例项目", priority: 0, truncate: (text, width) => truncatePath(text, width) },
			{ text: "ctx", priority: 4 },
		], 10);
		assert.ok(visibleWidth(fitted.join(" ")) <= 10);
		assert.deepEqual(fit([
			{ text: "wide-----segment", priority: 0, truncate: text => text },
			{ text: "keep", priority: 4 },
		], 12), ["", "keep"]);
	`;
	execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 15_000 });
});

function footerFixture(options: {
	cwd?: () => string; sessionName?: string; mode?: "nerd" | "ascii";
	contextTokens?: number; onContextUsage?: () => void; contextWindow?: number;
	sessionId?: string; entries?: Array<{ id: string }>;
	effort?: string; provider?: string; model?: string;
	state?: Partial<FooterState>; theme?: Theme; statuses?: () => Map<string, string>;
	hooks?: Partial<Parameters<typeof installFooter>[4]>;
} = {}) {
	let footerFactory: NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]> | undefined;
	const ctx = {
		model: { provider: "openai", contextWindow: 1_000 },
		ui: { setFooter(factory: typeof footerFactory) { footerFactory = factory; } },
		sessionManager: {
			getCwd: options.cwd ?? (() => "/work/project"),
			getSessionId: () => options.sessionId ?? "session",
			getLeafId: () => options.entries?.at(-1)?.id ?? null,
			getEntries: () => options.entries ?? [],
			getSessionName: () => options.sessionName,
		},
		getContextUsage: () => {
			options.onContextUsage?.();
			const contextWindow = options.contextWindow ?? ctx.model?.contextWindow ?? 1_000;
			return { tokens: options.contextTokens ?? 0, contextWindow, percent: ((options.contextTokens ?? 0) / contextWindow) * 100 };
		},
	} as unknown as ExtensionContext;
	const config = structuredClone(DEFAULT_CONFIG);
	config.icons.mode = options.mode ?? "ascii";
	const state: FooterState = { git: emptyGitStatus(), runtime: null, quota: null, workingSince: undefined, lastDoneIn: undefined, ...options.state };
	const handle = installFooter(
		ctx, () => state, () => config,
		() => ({ provider: options.provider ?? "OpenAI", model: options.model ?? "gpt-5", effort: Object.hasOwn(options, "effort") ? options.effort : "off" }),
		{ setRequestRender() {}, scheduleGitRefresh() {}, ...options.hooks },
	);
	assert.ok(footerFactory);
	const footerData = {
		onBranchChange: () => () => {},
		getExtensionStatuses: options.statuses ?? (() => new Map()),
	} as unknown as ReadonlyFooterDataProvider;
	const component = footerFactory({ requestRender() {} } as TUI, options.theme ?? theme, footerData) as Component;
	return { component, config, state, handle, ctx };
}

function thinkingTheme(includeMax = true): Theme {
	return new Theme({
		accent: "", border: "", borderAccent: "", borderMuted: "", success: "", error: "", warning: "", muted: "",
		dim: "", text: "", thinkingText: "", userMessageText: "", customMessageText: "", customMessageLabel: "",
		toolTitle: "", toolOutput: "", mdHeading: "", mdLink: "", mdLinkUrl: "", mdCode: "", mdCodeBlock: "",
		mdCodeBlockBorder: "", mdQuote: "", mdQuoteBorder: "", mdHr: "", mdListBullet: "",
		toolDiffAdded: "", toolDiffRemoved: "", toolDiffContext: "", syntaxComment: "", syntaxKeyword: "",
		syntaxFunction: "", syntaxVariable: "", syntaxString: "", syntaxNumber: "", syntaxType: "", syntaxOperator: "", syntaxPunctuation: "",
		thinkingOff: "#808080", thinkingMinimal: "#708090", thinkingLow: "#0000ff", thinkingMedium: "#6666ff",
		thinkingHigh: "#9900ff", thinkingXhigh: "#ff00ff", ...(includeMax ? { thinkingMax: "#ff0000" } : {}),
		bashMode: "",
	}, {
		selectedBg: "", userMessageBg: "", customMessageBg: "", toolPendingBg: "", toolSuccessBg: "", toolErrorBg: "",
	}, "truecolor");
}

test("thinking levels, provider casing and theme fallback match Pi in both layouts", (t) => {
	const ctx = { model: { provider: "openAI", id: "gpt-5", reasoning: false } } as ExtensionContext;
	const meta = getModelMeta(ctx, () => "max", true);
	assert.equal(meta.effort, undefined);
	assert.equal(meta.provider, "OpenAI");
	assert.equal(getModelMeta(ctx, () => "off", false).provider, "openAI");
	for (const includeMax of [true, false]) {
		const theme = thinkingTheme(includeMax);
		for (const effort of ["max", "future-level", "off", "", meta.effort]) {
			const { handle, component } = footerFixture({ effort, theme });
			t.after(() => handle.cleanup());
			const { left, right } = handle.renderInline(160)!.bottom;
			const label: string = "~ " + effort;
			const expected = theme.getThinkingBorderColor(effort === "max" ? "max" : "off")(label);
			if (effort === "max") assert.equal(expected !== theme.fg("thinkingXhigh", label), includeMax);
			for (const row of [component.render(160)[1], left + right]) {
				assert.match(stripAnsi(row), /gpt-5/);
				if (!effort || effort === "off") assert.doesNotMatch(stripAnsi(row), /~|\boff\b|\bundefined\b/);
				else assert.ok(row.includes(expected), row);
			}
		}
	}
});

function topRows(fixture: ReturnType<typeof footerFixture>, width: number): string[] {
	const { left, right } = fixture.handle.renderInline(width)!.top;
	return [fixture.component.render(width)[0]!, [left, right].filter(Boolean).join(" ")]
		.map((row) => stripAnsi(row).trimEnd());
}

test("Git fitting reserves status before branch identity and keeps brackets balanced", () => {
	const branch = "feature/a-long-branch-name-for-status-fitting";
	const fixture = footerFixture({ state: { git: { ...emptyGitStatus(), branch, modified: 2, staged: 3 } } });
	fixture.config.footerSegments.cwd = false;
	fixture.config.footerSegments.context = false;
	for (const row of topRows(fixture, 36)) assert.ok(row.includes(`${truncateBranch(branch, 20)} [!2 A3]`), row);
	for (const row of topRows(fixture, 22)) assert.match(row, /^\* feat.*\.\.\. \[!2 A3\]$/);
	for (const row of topRows(fixture, 12)) assert.equal(row, "[!2 A3]");
	for (const row of topRows(fixture, 6)) assert.match(row, /^\[.*\]$/);
	fixture.config.footerSegments.gitBranch = false;
	for (const row of topRows(fixture, 120)) assert.equal(row, "[!2 A3]");
	fixture.config.footerSegments.gitBranch = true;
	fixture.config.footerSegments.gitStatus = false;
	for (const row of topRows(fixture, 22)) assert.match(row, /^\* feature\/[^[]*\.\.\.$/);
	fixture.config.footerSegments.gitStatus = true;
	fixture.state.git = {
		...emptyGitStatus(), modified: 2,
		commit: { detached: true, oid: "123456789abcdef", tag: "release-with-a-long-tag" },
	};
	for (const row of topRows(fixture, 120)) assert.ok(row.includes("HEAD 1234567 release-with-a-long-tag [!2]"), row);
	for (const row of topRows(fixture, 24)) assert.equal(row, "* HEAD 1234567 [!2]");
	for (const row of topRows(fixture, 16)) assert.equal(row, "[!2]");
	fixture.config.footerSegments.gitStatus = false;
	for (const row of topRows(fixture, 10)) assert.equal(row, "* HEAD");
});

test("CWD switches between full paths and basenames in both layouts", () => {
	const cwd = resolve("long-parent-directory", "project");
	const fixture = footerFixture({ cwd: () => cwd });
	fixture.config.footerSegments.context = false;
	for (const format of ["auto", "basename", "full"] as const) {
		fixture.config.footerCwdFormat = format;
		for (const row of topRows(fixture, 30)) assert.match(row, format === "full" ? /\.\.\./ : /^@ project$/);
	}
	for (const row of topRows(fixture, 240)) assert.equal(row, "@ " + cwd);
});

test("Unicode paths and Git identities remain bounded across every narrow width", () => {
	const branch = `feature/${"示例😀".repeat(20)}`;
	const fixture = footerFixture({
		cwd: () => resolve("很长的父目录", "项目😀".repeat(12)),
		state: { git: { ...emptyGitStatus(), branch, modified: 123, untracked: 456 } },
	});
	for (let width = 0; width <= 120; width++) {
		const shortened = truncateBranch(branch, width);
		assert.ok(visibleWidth(shortened) <= width);
		assert.doesNotMatch(shortened, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
		for (const format of ["auto", "basename", "full"] as const) {
			fixture.config.footerCwdFormat = format;
			for (const line of fixture.component.render(width)) assert.ok(visibleWidth(line) <= width);
			const { top, bottom } = fixture.handle.renderInline(width)!;
			for (const { left, right } of [top, bottom]) assert.ok(visibleWidth([left, right].filter(Boolean).join(" ")) <= width);
		}
	}
});

test("narrow plain and inline footers keep cwd before runtime and context", () => {
	const { component, handle } = footerFixture({
		cwd: () => "/work/projects/app",
		state: { git: { ...emptyGitStatus(), branch: "main" }, runtime: { name: "nodejs", version: "24.6.0" } },
	});
	assert.match(component.render(16)[0], /^@ app \* main +$/);
	const { left, right } = handle.renderInline(16)!.top;
	assert.deepEqual([left, right], ["* main", "@ app"]);
});

test("footer renders reuse context usage until the session leaf or model changes", (t) => {
	const entries = [{ id: "a" }, { id: "b" }];
	let reads = 0;
	const fixture = {
		entries, contextTokens: 250, onContextUsage: () => { reads++; },
		sessionId: "session-1", contextWindow: undefined as number | undefined,
	};
	const { component, ctx, config } = footerFixture(fixture);
	const physicalModel = ctx.model;
	t.after(invalidateUsageCache);
	config.footerSegments.contextBar = false;
	assert.match(component.render(20)[0], /25\.0%/);
	assert.doesNotMatch(component.render(20)[0], /250\/1\.0k|#/);
	config.footerSegments.contextBar = true;
	const render = (expected: number) => {
		const lines = component.render(120);
		assert.equal(reads, expected);
		return lines;
	};
	const first = render(1);
	assert.match(first[0], /\[.*25\.0% · 250\/1\.0k/);
	assert.deepEqual(render(1), first);
	entries.push({ id: "c" });
	render(2);
	entries.pop();
	assert.deepEqual(render(3), first);
	fixture.sessionId = "session-2";
	render(4);
	ctx.model = Object.assign({}, physicalModel, { contextWindow: 2_000 });
	assert.match(render(5)[0], /12\.5% · 250\/2\.0k/);
	ctx.model = physicalModel;
	assert.deepEqual(render(6), first);
	ctx.model = Object.assign({}, physicalModel, { api: "pi-virtual" });
	fixture.contextWindow = 4_000;
	assert.match(render(7)[0], /6\.3% · 250\/4\.0k/);
	fixture.contextWindow = 8_000;
	assert.match(render(8)[0], /3\.1% · 250\/8\.0k/);
	render(9);
	ctx.model = physicalModel;
	assert.deepEqual(render(9), first);
	ctx.sessionManager = { ...ctx.sessionManager } as typeof ctx.sessionManager;
	render(10);
	invalidateUsageCache();
	render(11);
});

test("provides inline footer content without duplicating native rows", () => {
	let canEmbed = true;
	const { component, config, handle } = footerFixture({
		sessionName: "session-title", state: { git: { ...emptyGitStatus(), branch: "main" } },
		statuses: () => new Map([["cache", "59m"]]), hooks: { canEmbedInEditor: () => canEmbed },
	});
	config.footerSegments.sessionName = true;
	const { top } = handle.renderInline(100)!;
	assert.match(top.left, /session-title · .*main/);
	assert.match(top.right, /project · .*0\.0%/);
	const { left, right } = handle.renderInline(30)!.bottom;
	assert.match(stripAnsi(right), /\$/);
	assert.match(stripAnsi(left), /\.\.\.$/);
	assert.equal(visibleWidth(handle.renderInline(visibleWidth(right) + 1)!.bottom.left), 0);
	config.inlineFooter = true;
	assert.deepEqual(component.render(100), ["& 59m"]);
	config.footerSegments.extensionStatusesInMainRow = true;
	assert.match(handle.renderInline(100)!.bottom.left, /gpt-5 · 59m/);
	assert.deepEqual(component.render(40), []);
	canEmbed = false;
	const fallback = component.render(100).map(stripAnsi);
	assert.equal(fallback.length, 2);
	assert.match(fallback[0]!, /main/);
	assert.match(fallback[1]!, /gpt-5 · 59m/);
	canEmbed = true;
	assert.deepEqual(component.render(100), []);
});

// Icon modes and runtime detection.
test("auto icon detection respects terminal, locale and SSH without overriding explicit modes", (t) => {
	const keys = ["SSH_CONNECTION", "SSH_TTY", "TERM", "LC_ALL", "LC_CTYPE", "LANG"];
	preserveEnvironment(t, keys);
	for (const key of keys) delete process.env[key];
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	t.after(() => {
		if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	});
	for (const [isTTY, term, lang, nerd] of [
		[false, "xterm", "C.UTF-8", false], [true, "dumb", "C.UTF-8", false],
		[true, "xterm", "C", false], [true, "xterm", "C.UTF-8", true],
	] as const) {
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
		process.env.TERM = term;
		process.env.LANG = lang;
		assert.equal(detectNerdFont(), nerd);
		assert.equal(resolveIconMode("auto"), nerd ? "nerd" : "ascii");
	}
	process.env.SSH_TTY = "/dev/pts/4";
	assert.equal(resolveIconMode("auto"), "unicode");
	for (const mode of ["nerd", "unicode", "ascii"] as const) {
		assert.equal(resolveIconMode(mode), mode);
		for (const glyph of Object.values(resolveGlyphs(mode))) assert.ok(glyph);
	}
	assert.equal(runtimeSymbol("nodejs", "nerd"), "\uE718");
	assert.equal(runtimeSymbol("bun", "nerd"), "\uE76F");
	assert.equal(runtimeSymbol("bun", "ascii"), "bun");
	assert.equal(runtimeSymbol("bun", "unicode"), "bun");
	for (const glyph of Object.values(resolveGlyphs("unicode"))) assert.doesNotMatch(glyph, /[\uE000-\uF8FF\u{F0000}-\u{10FFFF}]/u);
	assert.equal(resolveGlyphs("unicode").cwd, "\u{1F4C1}");
});

test("Bun lockfiles override the Node fallback until removed", async (t) => {
	const cwd = temporaryDirectory(t, "open-tui-runtime-");
	t.after(clearRuntimeCache);
	writeFileSync(join(cwd, "package.json"), "{}");
	for (const file of ["bun.lock", "bun.lockb"]) {
		assert.equal((await readRuntimeInfo(cwd))?.name, "nodejs");
		writeFileSync(join(cwd, file), "");
		assert.equal((await readRuntimeInfo(cwd))?.name, "bun");
		rmSync(join(cwd, file));
	}
});

test("Python runtime reads virtual environments without spawning and caches the PATH fallback", async (t) => {
	let python: string | undefined;
	for (const command of process.platform === "win32" ? ["python", "python3"] : ["python3", "python"]) {
		try {
			const executable = execFileSync(command, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", timeout: 5000 }).trim();
			if (isAbsolute(executable)) { python = executable; break; }
		} catch { /* Try the next installed interpreter. */ }
	}
	if (!python) return t.skip("Python unavailable");
	const root = temporaryDirectory(t, "open-tui-python-");
	const cwd = join(root, "project with spaces");
	const active = join(root, "active environment");
	const project = join(cwd, ".venv");
	const savedProject = join(root, "saved project environment");
	const projectConfig = join(project, "pyvenv.cfg");
	const readTrusted = () => readRuntimeInfo(cwd, true);
	const noVersion = { name: "python", version: undefined };
	const executableIn = (directory: string) => process.platform === "win32"
		? join(directory, "Scripts", "python.exe") : join(directory, "bin", "python");
	mkdirSync(cwd);
	writeFileSync(join(cwd, "pyproject.toml"), "[project]\nname = 'runtime-test'\nversion = '0.0.0'\n");
	for (const path of [active, project]) execFileSync(python, ["-m", "venv", "--without-pip", path], { timeout: 15_000 });
	renameSync(project, savedProject);
	const activePython = executableIn(active);
	if (process.platform === "win32") copyFileSync(activePython, join(dirname(activePython), "python3.exe"));
	const version = execFileSync(activePython, ["--version"], { encoding: "utf8" }).match(/Python\s+(\d+\.\d+\.\d+)/)?.[1];
	assert.ok(version);
	const tempKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
	preserveEnvironment(t, ["PATH", "VIRTUAL_ENV", tempKey]);
	t.after(clearRuntimeCache);
	let spawned = 0;
	const onSpawn = () => { spawned++; };
	const processes = channel("child_process");
	processes.subscribe(onSpawn);
	t.after(() => processes.unsubscribe(onSpawn));
	process.env.PATH = dirname(activePython);
	delete process.env.VIRTUAL_ENV;
	assert.deepEqual(await readRuntimeInfo(cwd, false), noVersion, "untrusted projects cannot probe PATH");
	assert.equal(spawned, 0);
	assert.deepEqual(await readTrusted(), { name: "python", version }, "PATH supplies a version without a virtual environment");
	process.env.VIRTUAL_ENV = "";
	assert.deepEqual(await readTrusted(), { name: "python", version }, "an empty VIRTUAL_ENV is treated as unset");
	assert.equal(spawned, 1, "reuse the cached PATH version");

	process.env.VIRTUAL_ENV = join(root, "missing active environment");
	assert.deepEqual(await readTrusted(), noVersion, "a set but unusable VIRTUAL_ENV blocks PATH fallback");
	process.env.VIRTUAL_ENV = active;
	assert.deepEqual(await readTrusted(), { name: "python", version });
	renameSync(savedProject, project);
	assert.deepEqual(await readTrusted(), { name: "python", version }, "read CPython's venv metadata");
	writeFileSync(projectConfig, "uv = 0.11.0\r\nversion_info = 3.42.7\r\n", "utf8");
	const detected = await readTrusted();
	assert.deepEqual(detected, { name: "python", version: "3.42.7" }, "project metadata wins over the active environment");
	for (const trusted of [false, undefined]) assert.deepEqual(await readRuntimeInfo(cwd, trusted), noVersion);
	const { component, handle } = footerFixture({ state: { runtime: detected } });
	assert.ok(component.render(160)[0]!.includes("py 3.42.7"));
	assert.ok(handle.renderInline(160)!.top.right.includes("py 3.42.7"));

	writeFileSync(projectConfig, "version_info = 3.42\n", "utf8");
	assert.deepEqual(await readTrusted(), { name: "python", version: "3.42" }, "keep the precision recorded by uv");
	writeFileSync(projectConfig, "version = 3.42.7 garbage\n", "utf8");
	assert.deepEqual(await readTrusted(), noVersion, "unparseable metadata does not select another environment");
	rmSync(projectConfig);
	assert.deepEqual(await readTrusted(), noVersion, "an interpreter without metadata is not executed");

	renameSync(project, savedProject);
	assert.deepEqual(await readTrusted(), { name: "python", version }, "removing the project environment restores the active environment");
	delete process.env.VIRTUAL_ENV;
	mkdirSync(project);
	assert.deepEqual(await readTrusted(), noVersion, "an empty .venv still blocks PATH fallback");
	if (process.platform !== "win32") {
		const projectPython = executableIn(project);
		mkdirSync(dirname(projectPython), { recursive: true });
		symlinkSync(join(root, "missing python"), projectPython);
		assert.deepEqual(await readTrusted(), noVersion, "a dangling interpreter still selects the project environment");
		writeFileSync(projectConfig, "version_info = 3.42.7\n", "utf8");
		assert.deepEqual(await readTrusted(), noVersion, "stale metadata cannot supply a version for a dangling interpreter");
	}
	assert.equal(spawned, 1, "the fallback is the only Python process started by detection");

	renameSync(project, join(root, "incomplete project environment"));
	process.env[tempKey] = join(root, "missing temporary directory");
	assert.deepEqual(await readTrusted(), noVersion, "fallback cannot start when the temporary cwd is missing, even though the project cwd exists");
});

test("detects runtime suffixes and Java versions on either output stream", (t) => {
	const root = temporaryDirectory(t, "open-tui-runtime-");
	const script = `
		import assert from "node:assert/strict";
		import childProcess from "node:child_process";
		import { syncBuiltinESMExports } from "node:module";
		import { mkdirSync, writeFileSync } from "node:fs";
		import { join } from "node:path";
		import { promisify } from "node:util";
		let stdout = "";
		let stderr = "";
		let fail = false;
		childProcess.execFile = Object.assign(() => {}, {
			[promisify.custom]: async () => {
				if (fail) throw new Error("version command failed");
				return { stdout, stderr };
			},
		});
		syncBuiltinESMExports();
		const { readRuntimeInfo, clearRuntimeCache } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "..", "extensions", "open-tui", "runtime.ts")).href)});
		const root = ${JSON.stringify(root)};
		for (const key of ["MESON_DEVENV", "IN_NIX_SHELL", "GUIX_ENVIRONMENT", "CONDA_DEFAULT_ENV", "PIXI_ENVIRONMENT_NAME", "SPACK_ENV"]) delete process.env[key];
		for (const [marker, name] of [
			["app.csproj", "dotnet"], ["app.fsproj", "dotnet"],
			["app.nimble", "nim"], ["app.Rproj", "r"],
			["app.cabal", "haskell"], ["app.opam", "ocaml"], ["main.scala", "scala"],
			["CMakeLists.txt", "cpp"], ["Makefile", "cpp"],
		]) {
			const cwd = join(root, marker);
			mkdirSync(cwd);
			writeFileSync(join(cwd, marker), "", "utf8");
			assert.equal((await readRuntimeInfo(cwd))?.name, name, marker);
		}
		const cwd = join(root, "java");
		mkdirSync(cwd);
		writeFileSync(join(cwd, "pom.xml"), "", "utf8");
		for (const stream of ["stdout", "stderr"]) {
			stdout = stream === "stdout" ? 'openjdk version "21.0.2"' : "launcher notice\\n";
			stderr = stream === "stderr" ? 'openjdk version "21.0.2"' : "";
			clearRuntimeCache();
			assert.deepEqual(await readRuntimeInfo(cwd), { name: "java", version: "21.0.2" });
		}
		fail = true;
		clearRuntimeCache();
		assert.deepEqual(await readRuntimeInfo(cwd), { name: "java", version: undefined });
	`;
	execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 15_000 });
});

const usageEntry = {
	id: "usage-1", type: "message", message: {
		role: "assistant", usage: { input: 90, output: 12, cacheRead: 5000, cacheWrite: 27009, cost: { total: 0.01 } },
	},
};

test("usage normalizes invalid numbers and counts writes, tool results and summaries", (t) => {
	t.after(invalidateUsageCache);
	const usage = { input: Infinity, output: undefined, cacheRead: 100, cacheWrite: null, cost: { total: NaN } };
	const invalid = { id: "bad", type: "message", message: { role: "assistant", usage } };
	assert.deepEqual(getUsageTotals(footerFixture({ entries: [invalid] }).ctx), {
		input: 0, output: 0, cacheRead: 100, cacheWrite: 0, cost: 0, latestCacheHitRate: 100,
	});
	const entries = [
		usageEntry,
		{ id: "b", type: "message", message: { role: "toolResult", usage: { input: 40, output: 8, cacheRead: 100, cacheWrite: 20, cost: { total: 0.02 } } } },
		{ id: "c", type: "compaction", usage: { input: 7, output: 3, cacheRead: 200, cacheWrite: 5, cost: { total: 0.03 } } },
		{ id: "d", type: "branch_summary", usage: { input: 11, output: 4, cacheRead: 300, cacheWrite: 9, cost: { total: 0.04 } } },
	];
	const { ctx } = footerFixture({ entries });
	assert.deepEqual(getUsageTotals(ctx), {
		input: 27_191, output: 27, cacheRead: 5_600, cacheWrite: 27_043, cost: 0.1,
		latestCacheHitRate: (5000 / 32_099) * 100,
	});
});

test("usage prewarming preserves assistant cache-hit rate and avoids repeated entry reads", (t) => {
	t.after(invalidateUsageCache);
	const warm = {
		id: "warm-1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
		type: "usage", kind: "cache_warm", provider: "openai", model: "gpt-5",
		usage: { input: 2, output: 0, cacheRead: 100, cacheWrite: 8, cost: { total: 0.125 } },
	};
	const entries: unknown[] = [warm];
	let leafId: string | null = warm.id;
	let reads = 0;
	const ctx = { sessionManager: { getLeafId: () => leafId, getEntries: () => { reads++; return entries.slice(); } } } as unknown as ExtensionContext;
	const initial = getUsageTotals(ctx);
	assert.deepEqual(initial, { input: 10, output: 0, cacheRead: 100, cacheWrite: 8, cost: 0.125, latestCacheHitRate: undefined });
	assert.strictEqual(getUsageTotals(ctx), initial);
	assert.equal(reads, 1);
	leafId = null;
	assert.deepEqual(getUsageTotals(ctx), initial);
	assert.equal(reads, 2);
	leafId = "assistant";
	const usage = { input: 10, output: 3, cacheRead: 40, cacheWrite: 30, cost: { total: 0.25 } };
	entries.push({ id: leafId, type: "message", message: { role: "assistant", usage } });
	assert.equal(getUsageTotals(ctx).latestCacheHitRate, 50);
	leafId = "warm-2";
	entries.push({ ...warm, id: leafId, parentId: "assistant" });
	const total = getUsageTotals(ctx);
	assert.deepEqual(total, { input: 60, output: 3, cacheRead: 240, cacheWrite: 46, cost: 0.5, latestCacheHitRate: 50 });
	assert.strictEqual(getUsageTotals(ctx), total);
	assert.equal(reads, 4);
});

test("ASCII footer renders icons as semantic labels", () => {
	let extensionStatusReads = 0;
	const { component, config, handle } = footerFixture({
		entries: [usageEntry], contextTokens: 250, effort: "high",
		state: {
			git: { ...emptyGitStatus(), branch: "main", modified: 2 },
			runtime: { name: "nodejs", version: "24.6.0" },
			workingSince: Date.now() - 2_000,
		},
		statuses: () => { extensionStatusReads++; return new Map([["goal", "goal active"]]); },
	});
	const output = component.render(160).join("\n");
	for (const expected of [
		"@", "* main", "!2", "node 24.6.0", "o working", "#", "M", "~ high",
		"↑ 32k (U 27k + R 5.0k)", "↓ 12", "CH 15.6%", "$0.0100", "& goal active",
	]) assert.ok(output.includes(expected), `missing ${expected}\n${output}`);
	assert.equal(extensionStatusReads, 1);

	config.footerSegments.extensionStatuses = false;
	for (const inMainRow of [false, true]) {
		config.footerSegments.extensionStatusesInMainRow = inMainRow;
		assert.doesNotMatch(component.render(160).join(""), /goal active/);
		assert.doesNotMatch(handle.renderInline(160)!.bottom.left, /goal active/);
	}
	assert.equal(extensionStatusReads, 1);
});

test("icon styles refresh both layouts and fit branch delimiters and cache markers", () => {
	const fixture = footerFixture({
		entries: [usageEntry], effort: "high", state: { git: { ...emptyGitStatus(), branch: "main" }, lastDoneIn: 3000 },
	});
	const { config, component, handle } = fixture;
	for (const [mode, style, branch, cache] of [
		["nerd", "classic", " main", ""], ["nerd", "minimal", " main", ""],
		["unicode", "classic", "(main)", "🎯"], ["unicode", "minimal", "(main)", "◎"],
		["ascii", "classic", "* main", "CH"], ["ascii", "minimal", "(main)", "CH"],
	] as const) {
		config.icons = { mode, style };
		for (const line of topRows(fixture, 120)) {
			assert.ok(line.includes(branch), line);
			assert.equal(line.includes("done"), style === "classic");
			assert.doesNotMatch(line, /^ /);
		}
		const { left, right } = handle.renderInline(120)!.bottom;
		for (const line of [component.render(120)[1], left + " " + right]) {
			assert.ok(line.includes(cache + " 15.6%"), line);
			assert.doesNotMatch(line, /^ · |\$ \$/);
		}
		const narrow = handle.renderInline(68)!.bottom;
		for (const line of [component.render(68)[1], narrow.left + " " + narrow.right]) {
			assert.ok(line.includes("gpt-5") && line.includes(cache + " 15.6%"), line);
			assert.doesNotMatch(line, /\(U /);
		}
		for (const width of [14, 35, 68]) {
			for (const line of component.render(width)) assert.ok(visibleWidth(line) <= width);
		}
	}
	config.icons.mode = "unicode";
	fixture.state.git.branch = "feature/a-very-long-name";
	Object.assign(config.footerSegments, { cwd: false, context: false });
	fixture.state.lastDoneIn = undefined;
	for (const row of topRows(fixture, 16)) assert.match(row, /^\(feat.*\.\.\.\)$/);
	for (const row of topRows(fixture, 5)) assert.equal(row, "");
	fixture.state.git = { ...emptyGitStatus(), commit: { detached: true, oid: "abcdef123", tag: null } };
	for (const row of topRows(fixture, 6)) assert.equal(row, "(HEAD)");
	for (const row of topRows(fixture, 5)) assert.equal(row, "");
});

test("plain and inline footers distinguish tiny costs from zero and keep amounts intact", (t) => {
	for (const [total, amount] of [
		[0, "$0.0000"],
		[0.000017677, "<$0.0001"],
		[0.00005, "$0.0001"],
		[0.000176767, "$0.0002"],
	] as const) {
		const entry = structuredClone(usageEntry);
		entry.message.usage.cost.total = total;
		const { component, handle, config } = footerFixture({ entries: [entry] });
		t.after(() => handle.cleanup());
		for (const width of [amount.length - 1, amount.length, 16, 48, 49, 160]) {
			const { left, right } = handle.renderInline(width)!.bottom;
			for (const row of [component.render(width)[1]!, [left, right].filter(Boolean).join(" ")]) {
				assert.ok(visibleWidth(row) <= width);
				const text = stripAnsi(row).trimEnd();
				if (width < amount.length) assert.doesNotMatch(text, /[<$]/);
				else assert.equal(text.slice(text.search(/[<$]/)), amount);
			}
		}
		config.footerSegments.cost = false;
		assert.doesNotMatch(component.render(48)[1]!, /[<$]/);
	}
});

test("a contributed footer row drops the whole cost before truncating tokens", (t) => {
	const { component, handle, config } = footerFixture({
		entries: [usageEntry], statuses: () => new Map([["goal", "active"]]),
	});
	t.after(() => handle.cleanup());
	config.footerSegments.extensionStatusesInMainRow = true;
	for (const row of [component.render(32)[1]!, handle.renderInline(32)!.bottom.right]) {
		assert.match(stripAnsi(row), /CH 15\.6%$/);
		assert.doesNotMatch(row, /\$/);
	}
});

test("host and session labels follow visibility, glyph and spacing settings", () => {
	assert.deepEqual(["mba.example.com", "OldSun_Laptop", ""].map(shortHostname), ["mba", "OldSun_Laptop", ""]);
	for (const mode of ["nerd", "ascii"] as const) {
		const { component, config } = footerFixture({ mode, sessionName: "my-session" });
		const { host, session } = resolveGlyphs(mode);
		const row = () => component.render(200)[0];
		const hostnameLabel = host + " " + shortHostname(hostname());
		Object.assign(config.footerSegments, { sessionName: true, hostname: true, nerdIconSpacing: true });
		assert.ok(row().includes(session + (mode === "nerd" ? "  " : " ") + "my-session"));
		config.footerSegments.nerdIconSpacing = false;
		assert.ok(row().includes(session + " my-session"));
		assert.ok(row().includes(hostnameLabel));
		Object.assign(config.footerSegments, { sessionName: false, hostname: false });
		assert.ok(!row().includes(hostnameLabel) && !row().includes("my-session"));
	}
});

// Real SGR codes keep the width maths honest: visibleWidth() must ignore them.
const styledTheme = {
	fg: (color: string, text: string) => {
		const codes: Record<string, string> = { mdLink: "36", dim: "90", muted: "37" };
		return `\x1b[${codes[color] ?? "39"}m${text}\x1b[39m`;
	},
} as Theme;

test("status sanitising keeps supported SGR colors and rejects other controls", () => {
	assert.equal(sanitizeStatusPreservingStyles("\x1b[32mok\x1b[39m"), "\x1b[32mok\x1b[39m");
	assert.equal(sanitizeStatusPreservingStyles("\x1b[38;5;123mcolor\x1b[0m"), "\x1b[38;5;123mcolor\x1b[0m");
	for (const control of ["\x1b[>4;2m", "\x1b[?4m", "\x1b[0 m"]) {
		assert.equal(sanitizeStatusPreservingStyles(control + "private"), "private");
	}
	for (const sanitize of [sanitizeStatus, sanitizeStatusPreservingStyles]) {
		assert.equal(sanitize("a\uFFF9b\uFFFAc\uFFFBd"), "a b c d");
	}
	assert.equal(sanitizeStatusPreservingStyles("\x1b]0;title\x9b31m\x07visible"), "visible");
	assert.equal(sanitizeStatusPreservingStyles("a\tb\nc"), "a b c");
	assert.equal(sanitizeStatusPreservingStyles("a   b"), "a b");
	assert.equal(sanitizeStatusPreservingStyles("\x1b[?25lhidden"), "hidden");
	assert.equal(sanitizeStatusPreservingStyles("\x1b]0;title\x07visible"), "visible");
	for (const control of [
		"\x1bPpayload\x1b\\", "\x90payload\x9c", "\x1bXpayload\x1b\\", "\x98payload\x9c",
		"\x1b^payload\x1b\\", "\x9epayload\x9c", "\x1b_payload\x1b\\", "\x9fpayload\x9c",
		"\x1b]0;title\x07", "\x1b]0;title\x1b\\", "\x9d0;title\x07", "\x9d0;title\x9c",
	]) {
		assert.equal(sanitizeStatusPreservingStyles(`before${control}after`), "before after");
	}
	assert.equal(sanitizeStatusPreservingStyles("before\x1bPunterminated"), "before");
	assert.equal(sanitizeStatusPreservingStyles("\x1bc\x1bP+q544e\x1b\\ok"), "ok");
	assert.equal(sanitizeStatusPreservingStyles("\x1b\x1b[32m[2Aok\x1b[0m"), "\x1b[32m[2Aok\x1b[0m");
	// 8-bit SGR (C1 CSI 0x9B) is normalized to 7-bit ESC [ so pi-tui width/truncation never splits it.
	const normalizedSgr = sanitizeStatusPreservingStyles("\x9b32mgreen status\x9b0m");
	assert.equal(normalizedSgr, "\x1b[32mgreen status\x1b[0m");
	assert.equal(/[\x80-\x9f]/.test(normalizedSgr), false);
	assert.equal(visibleWidth(normalizedSgr), "green status".length);
	const truncatedSgr = truncateToWidth(normalizedSgr, 8, "...");
	assert.equal(/[\x80-\x9f]/.test(truncatedSgr), false);
	assert.equal(stripAnsi(truncatedSgr), "green...");
});

test("footer sanitizes git branch, tag, cwd, session, runtime, and model across wide, narrow, and inline renders", (t) => {
	// The fixture theme adds no styles. Only pi-tui's truncation resets are expected.
	const hasUnsafeControl = (value: string) => /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/.test(value.replace(/\x1b\[0m/g, ""));
	assert.equal(sanitizeTerminalText("my  dir\x1b]0;title\x07\x9b2A\x7f\uFFF9"), "my  dir");

	// Wide, narrow, and inline renders with crafted branch (including Git-valid C1 bytes), cwd with spaces, session, runtime.
	preserveEnvironment(t, ["HOME", "USERPROFILE"]);
	delete process.env.HOME;
	delete process.env.USERPROFILE;
	const { component, config, handle, state } = footerFixture({
		cwd: () => "/work/my  dir/\x1b[31m\x1b]0;PWN\x07app\x9b2A",
		sessionName: "sess\x9b31m\x9d0;TITLE\x9c\x7fname",
		state: {
			git: { ...emptyGitStatus(), branch: "feat/\x9d0;TITLE\x9c\x1b\x1b[0m[2A\x1b[31mvery-long-branch-name-for-truncation" },
			runtime: { name: "node", version: "24.0\x1bc\x9b2A\x1b[31m" },
		},
	});
	config.footerSegments.sessionName = true;
	config.footerCwdFormat = "full";
	for (const width of [180, 60, 35]) {
		const rawLines = component.render(width);
		const { top, bottom } = handle.renderInline(width)!;
		for (const line of [...rawLines, top.left, top.right, bottom.left, bottom.right]) {
			assert.equal(hasUnsafeControl(line), false, `control leaked at width ${width}: ${JSON.stringify(line)}`);
			assert.doesNotMatch(line, /PWN|TITLE/, `escape payload leaked at width ${width}: ${JSON.stringify(line)}`);
		}
		if (width === 180) {
			for (const expected of ["/work/my  dir/app", "feat/very-long-branch-name-for-truncation", "sessname", "24.0"]) {
				assert.ok(rawLines[0].includes(expected), rawLines[0]);
			}
		}
	}
	for (const format of ["auto", "basename"] as const) {
		config.footerCwdFormat = format;
		const expected = format === "auto" ? "/work/my  dir/app" : "app";
		for (const row of [component.render(180)[0]!, handle.renderInline(180)!.top.right]) {
			assert.ok(row.includes("@ " + expected), row);
			assert.equal(hasUnsafeControl(row), false);
			assert.doesNotMatch(row, /PWN|TITLE/);
		}
	}
	// A slash inside an OSC payload must not become the basename separator.
	const pathFixture = footerFixture({ cwd: () => "/work/\x1b]0;foo/LABEL\x07app" });
	t.after(() => pathFixture.handle.cleanup());
	pathFixture.config.footerSegments.context = false;
	for (const [format, width] of [["basename", 80], ["auto", 10]] as const) {
		pathFixture.config.footerCwdFormat = format;
		for (const row of [pathFixture.component.render(width)[0]!, pathFixture.handle.renderInline(width)!.top.right]) {
			assert.match(row, /^@ app *$/);
		}
	}
	Object.assign(config.footerSegments, { cwd: false, sessionName: false, runtime: false, context: false });
	for (const width of [24, 16]) {
		for (const row of [component.render(width)[0]!, handle.renderInline(width)!.top.left]) {
			assert.match(row.trimEnd(), /^\* feat\/very.*\.\.\.$/);
			assert.equal(hasUnsafeControl(row), false);
			assert.doesNotMatch(row, /TITLE/);
			assert.ok(visibleWidth(row) <= width);
		}
	}
	state.git.branch = "\x9b31m";
	assert.equal(component.render(80)[0]!.trim(), "");
	assert.equal(handle.renderInline(80)!.top.left, "");

	// Detached HEAD tag and crafted model/provider metadata are also sanitized in raw rendered output.
	const { ctx, component: detachedComponent } = footerFixture({
		provider: "OpenAI\x9b2A\x1b[31m", model: "gpt-5\x1b]0;M\x07\x9b31m", effort: "high\x1bc",
		state: {
			git: { ...emptyGitStatus(), commit: { oid: "\x9b2Aabcdef1", detached: true, tag: "v1.0\x1b[31m\x9d0;TAG\x9c\x7f" } },
		},
	});
	ctx.model = Object.assign({}, ctx.model, { provider: "openai\x1b[2A" });
	const detachedRaw = detachedComponent.render(160);
	for (const line of detachedRaw) {
		assert.equal(hasUnsafeControl(line), false, `detached/model control leaked: ${JSON.stringify(line)}`);
		assert.doesNotMatch(line, /TAG|0;M/, `detached/model payload leaked: ${JSON.stringify(line)}`);
	}
	assert.ok(detachedRaw[0]!.includes("HEAD abcdef1 v1.0"), `detached tag lost: ${detachedRaw[0]}`);
	assert.ok(detachedRaw[1]!.includes("OpenAI"), `provider lost: ${detachedRaw[1]}`);
	assert.ok(detachedRaw[1]!.includes("gpt-5"), `model lost: ${detachedRaw[1]}`);
	assert.ok(detachedRaw[1]!.includes("high"), `effort lost: ${detachedRaw[1]}`);
});

test("stripAnsi and truncateBranch neutralize nested CSI, 8-bit C1, DCS/SOS/PM/APC/OSC, and ESC sequences", () => {
	const hasRawEscapeOrC1 = (value: string) => /[\x1b\x7f-\x9f]/.test(value);
	for (const prefix of [
		"\x1b\x1b[0m[2A", "\x1b[31\x1b[0mm", "\x9b\x9b0m2A",
		"\x9d0;MARKER\x9c", "\x9d0;MARKER\x07", "\x90+q544e\x9c",
		"\x98sos payload\x9c", "\x9epm payload\x9c", "\x9fapc payload\x9c",
		"\x1bc\x1bP+q544e\x1b\\", "\x1bXsos\x1b\\\x1b^pm\x1b\\\x1b_apc\x1b\\", "\x1b_pi:c\x07",
	]) assert.equal(stripAnsi(prefix + "ok"), "ok");
	for (const [input, expected] of [
		["\x1b7\x1b(Bhello\t世界\nline2", "hello\t世界\nline2"],
		["orphan\x1b\x80\x85\x9aend", "orphanend"],
		["before\x9funterminated", "before"],
	]) {
		const stripped = stripAnsi(input);
		assert.equal(stripped, expected, `stripAnsi(${JSON.stringify(input)})`);
		assert.equal(hasRawEscapeOrC1(stripped), false, `raw escape/C1 leaked from ${JSON.stringify(input)}`);
	}

	// Adversarially deep nested CSI must converge in bounded linear time with no raw ESC/C1 bytes.
	const deepNested = `${"\x1b".repeat(5000)}${"[0m".repeat(5000)}ok`;
	const deepStripped = stripAnsi(deepNested);
	assert.equal(hasRawEscapeOrC1(deepStripped), false);
	assert.ok(deepStripped.endsWith("ok"));

	// truncateBranch strips escape sequences, C0, DEL, and C1 controls before measuring width.
	assert.equal(truncateBranch("\x1b\x1b[0m[2Afeat/test", 40), "feat/test");
	assert.equal(truncateBranch("\x9d0;MARKER\x9cfeat/\x07\x7ftest\x85", 40), "feat/test");
	assert.equal(truncateBranch("\x1bc\x1bP+q544e\x1b\\fix/中文分支名稱", 10), "fix/中...");
	for (const branch of ["\x1b\x1b[0m[2Afeat/test", "\x9b\x9b0m2Afeat/test", "\x9d0;MARKER\x9cfeat/test", "a\x00\x07\x1f\x7f\x80\x9fb"]) {
		const truncated = truncateBranch(branch, 20);
		assert.equal(hasRawEscapeOrC1(truncated), false);
		assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(truncated), false);
	}
});

test("status rows ignore empty entries and isolate styled text in the model row", () => {
	const statuses = new Map([["a", "\x1b[31m\x1b[0m"], ["b", " \n\t "]]);
	const { component, config } = footerFixture({ statuses: () => statuses, theme: styledTheme });
	assert.equal(component.render(160).length, 2);
	statuses.set("z", "idle");
	statuses.set("c", "\x1b[35mready\x1b[2J");
	assert.equal(stripAnsi(component.render(160)[2]), "& ready | idle");
	config.footerSegments.extensionStatusesInMainRow = true;
	const rows = component.render(160);
	assert.equal(rows.length, 2);
	assert.match(stripAnsi(rows[1]!), /gpt-5 · ready · idle +↑/);
	assert.match(rows[1]!, /\x1b\[35mready\x1b\[0m/);
	assert.ok(!rows[1]!.includes("\x1b[2J"));
});

test("status colors survive, reset before separators and reject cursor and OSC writes", () => {
	const statuses = new Map([
		["memory", "\x1b[35mMemory\x1b[39m"], ["plain", "goal active"], ["bold", "\x1b[1mworking"], ["next", "idle"],
		["mcp", "\x1b[?25lconn\x1b]0;evil\x07ected \x1b[32mdone\x1b[39m"],
	]);
	const { component } = footerFixture({ statuses: () => statuses, theme: styledTheme });
	const out = component.render(160).slice(2).join("\n");
	assert.ok(out.includes("\x1b[35mMemory\x1b[39m"), `extension colour dropped\n${out}`);
	assert.ok(out.includes("\x1b[37mgoal active\x1b[39m"), `muted fallback missing\n${out}`);
	assert.ok(!out.includes("\x1b[37mMemory"), `status must not be repainted muted\n${out}`);
	assert.ok(out.includes("\x1b[1mworking\x1b[0m \x1b[90m|"), out);
	assert.match(stripAnsi(out), /conn ected done/);
	assert.doesNotMatch(out, /\x1b\[\?25l|\x1b\]0;/);
	statuses.set("long", `\x1b[31m${"x".repeat(120)}\x1b[39m`);
	const lines = component.render(40).slice(2);
	assert.ok(lines.length > 1 && lines.every(line => visibleWidth(line) <= 40));
});

test("working timer shows live TPS gated by its footer setting and sheds it first", () => {
	let liveTps: LiveTps | null = { tps: 53.5, stale: false };
	const tpsTheme = { fg: (color: string, text: string) => text.includes("tok/s") ? `<${color}>${text}` : text } as Theme;
	const { component, config, state } = footerFixture({
		state: { workingSince: Date.now() }, theme: tpsTheme, hooks: { getLiveTps: () => liveTps },
	});
	const line = (width = 120) => component.render(width)[0]!;
	assert.match(line(), /o working \S+ · <accent>> ~54 tok\/s/);
	liveTps = { tps: 53.5, stale: true };
	assert.match(line(), /o working \S+ · <dim>> ~54 tok\/s/);
	assert.match(line(60), /working/);
	assert.doesNotMatch(line(60), /tok\/s/);
	config.footerSegments.liveTps = false;
	assert.doesNotMatch(line(), /tok\/s/);
	config.footerSegments.liveTps = true;
	config.telemetry.enabled = false;
	assert.match(line(), /~54 tok\/s/);
	liveTps = { tps: 53.5, stale: false };
	state.workingSince = undefined;
	state.lastDoneIn = 1_000;
	assert.doesNotMatch(line(), /tok\/s/);
});

test("quota renders on row 2 before tokens, collapses (U + R) first, degrades smoothly, and hides on mismatch or toggle", () => {
	const now = Date.now();
	const statuses = new Map<string, string>();
	let extSegments: readonly import("../extensions/open-tui/footer-segments.ts").RegisteredFooterSegment[] = [];
	const fixture = footerFixture({
		cwd: () => "/work/deep/worktree/pi-open-tui/feature-add-progress-bar-for-the-5-hour-usage-li",
		mode: "ascii",
		contextTokens: 284,
		contextWindow: 1_000,
		provider: "Anthropic",
		model: "claude-sonnet-4-5",
		effort: "high",
		statuses: () => statuses,
		hooks: { getExtensionSegments: () => extSegments },
		entries: [{
			id: "m1",
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 4_400, output: 3_400, cacheRead: 12_300, cacheWrite: 0, cost: { total: 0.1234 } },
			},
		} as unknown as { id: string }],
		state: {
			git: { ...emptyGitStatus(), branch: "OldSuns/feature-add-progress-bar-for-the-5-hour-usage-li", modified: 13, untracked: 2 },
			quota: {
				provider: "anthropic",
				label: "Claude",
				fiveHour: { usedPercent: 48, resetsAt: now + 134 * 60_000 },
				sevenDay: { usedPercent: 21, resetsAt: now + 76 * 3_600_000 },
				fetchedAt: now,
			},
		},
	});
	fixture.ctx.model = { provider: "anthropic", contextWindow: 1_000 } as ExtensionContext["model"];

	const row1 = (width: number) => stripAnsi(fixture.component.render(width)[0]!).trimEnd();
	const row2 = (width: number) => stripAnsi(fixture.component.render(width)[1]!).trimEnd();

	// Row 1 stays dedicated to workspace/git/context with no quota interference.
	assert.doesNotMatch(row1(150), /Claude|5h|7d/);

	// Wide row 2 keeps full 6-cell quota AND (U + R) input breakdown.
	const wide = row2(165);
	assert.ok(wide.includes("Claude 5h ===--- 48% 2h14m  7d =----- 21% 3d4h | ↑ 17k (U 4.4k + R 12k)"), wide);

	// Narrower width collapses (U + R) first so full 6-cell quota survives intact.
	const collapseBreakdown = row2(142);
	assert.ok(!collapseBreakdown.includes("(U 4.4k + R 12k)"), collapseBreakdown);
	assert.ok(collapseBreakdown.includes("Claude 5h ===--- 48% 2h14m  7d =----- 21% 3d4h | ↑ 17k"), collapseBreakdown);

	// Tighter widths degrade quota tiers step by step (bar4 -> noLabel4 -> noReset4 -> pctOnly -> hidden) while keeping model & tokens/cost.
	const bar4 = row2(124);
	assert.ok(bar4.includes("Claude 5h ==-- 48% 2h14m  7d =--- 21% 3d4h | ↑ 17k"), bar4);
	const noLabel = row2(118);
	assert.ok(!noLabel.includes("Claude 5h") && noLabel.includes("5h ==-- 48% 2h14m  7d =--- 21% 3d4h | ↑ 17k"), noLabel);
	const noReset = row2(106);
	assert.ok(noReset.includes("5h ==-- 48% 7d =--- 21% | ↑ 17k") && !noReset.includes("2h14m"), noReset);
	const pctOnly = row2(96);
	assert.ok(pctOnly.includes("5h 48% 7d 21% | ↑ 17k") && !pctOnly.includes("=="), pctOnly);
	const hidden = row2(84);
	assert.ok(!hidden.includes("5h") && hidden.includes("claude-sonnet-4-5") && hidden.includes("$0.1234"), hidden);

	// Inline bottom border shares the same layout and stays within budget.
	const inlineBottom = fixture.handle.renderInline(118)!.bottom;
	const inlineLine = stripAnsi([inlineBottom.left, inlineBottom.right].filter(Boolean).join(" "));
	assert.ok(visibleWidth(inlineLine) <= 118 && inlineLine.includes("5h ==-- 48% 2h14m"), inlineLine);

	// Contributed row 2 (e.g. extensionStatusesInMainRow) also collapses (U + R) first and keeps full/intermediate quota bars.
	statuses.set("s", "x");
	fixture.config.footerSegments.extensionStatusesInMainRow = true;
	const contributed142 = row2(142);
	assert.ok(!contributed142.includes("(U 4.4k + R 12k)"), contributed142);
	assert.ok(contributed142.includes("· x") && contributed142.includes("Claude 5h ===--- 48% 2h14m  7d =----- 21% 3d4h | ↑ 17k"), contributed142);
	fixture.config.footerSegments.extensionStatusesInMainRow = false;
	statuses.clear();

	// Lower-priority compactable row-2 contribution shrinks before degrading quota bars.
	extSegments = [{
		key: "ext:long", position: { after: "model" }, text: "X".repeat(100), compactText: "x", order: 0, priority: -1,
	}];
	const compactContrib142 = row2(142);
	assert.ok(compactContrib142.includes("· x") && compactContrib142.includes("Claude 5h ===--- 48% 2h14m  7d =----- 21% 3d4h | ↑ 17k"), compactContrib142);
	extSegments = [];

	// Switching to a different provider or toggling footerSegments.quota hides quota immediately.
	fixture.ctx.model = { provider: "openai", contextWindow: 1_000 } as ExtensionContext["model"];
	assert.doesNotMatch(row2(165), /Claude 5h|5h|7d/);
	fixture.ctx.model = { provider: "anthropic", contextWindow: 1_000 } as ExtensionContext["model"];
	fixture.config.footerSegments.quota = false;
	assert.doesNotMatch(row2(165), /Claude 5h|5h|7d/);
});
