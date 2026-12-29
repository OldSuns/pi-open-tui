import assert from "node:assert/strict";
import fs, { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultResourceLoader, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { extensionEvents } from "./fixtures/events.ts";
import { visibleWidth, type Component, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { CURSOR_STYLES, DEFAULT_CONFIG, loadConfig, saveConfig, type OpenTuiConfig } from "../extensions/open-tui/config.ts";
import { installEditor } from "../extensions/open-tui/editor.ts";
import { registerSettingsCommand } from "../extensions/open-tui/settings-command.ts";
import { agentDirectory, cursorTui, mouseEvent, plainTheme as theme, temporaryDirectory } from "./fixtures/test-helpers.ts";
import {
	getAvailableThemesWithPaths, getThemeByName, initTheme, setRegisteredThemes, setTheme, theme as piTheme,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { stripAnsi } from "../extensions/open-tui/utils.ts";

type SettingsComponent = Component & { handleInput(data: string): void };

function openSettings(config = structuredClone(DEFAULT_CONFIG), onChange?: (config: OpenTuiConfig) => void, activeTheme = theme) {
	let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void> | void) | undefined;
	let component: SettingsComponent | undefined;
	let closed = false, overlayClosed = false;
	const pi = {
		registerCommand: (_: string, options: { handler: typeof commandHandler }) => { commandHandler = options.handler; },
	} as unknown as ExtensionAPI;
	registerSettingsCommand(pi, {
		getConfig: () => config,
		onConfigChanged(next) { config = next; onChange?.(next); },
		onOverlayClosed() { overlayClosed = true; },
	});
	const { tui } = cursorTui();
	type Factory = (tui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => SettingsComponent;
	const custom = (factory: Factory) => new Promise<void>((resolve) => {
		component = factory(tui, activeTheme, {} as KeybindingsManager, () => { closed = true; resolve(); });
	});
	const ui = { custom, getAllThemes: getAvailableThemesWithPaths, getTheme: getThemeByName, setTheme };
	const ctx = { hasUI: true, mode: "tui", ui } as unknown as ExtensionContext;
	assert.ok(commandHandler);
	const closePromise = Promise.resolve(commandHandler("", ctx));
	assert.ok(component);
	const mounted = component;

	return {
		component, terminal: tui.terminal, getConfig: () => config, closePromise,
		isClosed: () => closed, isOverlayClosed: () => overlayClosed,
		press(key: string, count = 1) {
			for (let i = 0; i < count; i++) mounted.handleInput(key);
		},
	};
}

function selectedLine(component: SettingsComponent, width = 80): string {
	return component.render(width).find((line) => line.includes("→ ")) ?? "";
}

test("closes cleanly after enabling or disabling the UI", async () => {
	for (const enabled of [true, false]) {
		const settings = openSettings({ ...DEFAULT_CONFIG, enabled });
		settings.press("\r");
		assert.equal(settings.getConfig().enabled, !enabled);
		assert.equal(settings.isClosed(), false);
		assert.equal(settings.isOverlayClosed(), false);
		settings.press("q");
		assert.equal(settings.isClosed(), true);
		await settings.closePromise;
		assert.equal(settings.isOverlayClosed(), true);
	}
});

test("previews cursor styles from the Appearance tab", async () => {
	const { tui: editorTui, writes } = cursorTui();
	const installs: unknown[] = [];
	const editor = installEditor({} as ExtensionAPI, { ui: {
		getEditorComponent: () => installs.at(-1),
		setEditorComponent(factory: unknown) {
			installs.push(factory);
			if (typeof factory === "function") factory(editorTui, { borderColor: (s: string) => s }, { matches: () => false });
		},
	} } as unknown as ExtensionContext);
	const settings = openSettings(undefined, (config) => editor.setCursorStyle(config.cursorStyle));
	settings.press("\t");
	settings.press("\x1b[B", 3);
	for (const [cursorStyle, label] of [
		["bar", "Bar"], ["barBlink", "Bar (blink)"], ["underline", "Underline"],
		["underlineBlink", "Underline (blink)"], ["block", "Block"],
	]) {
		settings.press("\r");
		assert.equal(settings.getConfig().cursorStyle, cursorStyle);
		assert.ok(selectedLine(settings.component).trimEnd().endsWith(label));
		assert.equal(editorTui.getShowHardwareCursor(), cursorStyle !== "block");
	}
	assert.deepEqual(writes, ["\x1b[6 q", "\x1b[5 q", "\x1b[4 q", "\x1b[3 q", "\x1b[0 q"]);
	assert.equal(installs.length, 1);
	assert.equal(settings.isClosed(), false);
	settings.press("q");
	await settings.closePromise;
	editor.cleanup();
});

test("keyboard toggles retain selection across tabs and update only the intended setting", () => {
	const cases: [number, number, RegExp, (config: OpenTuiConfig) => boolean][] = [
		[0, 4, /Copy buttons/, c => c.copyButtons],
		[0, 6, /Embed footer/, c => c.inlineFooter],
		[1, 4, /Completion position/, c => c.floatingAutocomplete],
		[2, 1, /Hostname/, c => c.footerSegments.hostname],
		[2, 3, /Git branch/, c => c.footerSegments.gitBranch],
		[2, 9, /Live speed/, c => c.footerSegments.liveTps],
		[3, 0, /Enable run stats/, c => c.telemetry.enabled],
		[3, 1, /Output speed/, c => c.telemetry.tps],
	];
	for (const [tab, row, label, read] of cases) {
		const { component, press, getConfig } = openSettings();
		press("\t", tab);
		press("\x1b[B", row);
		assert.match(selectedLine(component), label);
		press(tab ? "\r" : " ");
		assert.equal(read(getConfig()), !read(DEFAULT_CONFIG));
		if (tab === 2) assert.equal(getConfig().telemetry.tps, true);
		press("\t", 4);
		assert.match(selectedLine(component), label);
	}
});

test("Pi discovers plugin themes, searches them, and only applies a preview after confirmation", async (t) => {
	const { agentDir } = agentDirectory(t);
	const loader = new DefaultResourceLoader({
		cwd: agentDir, agentDir, additionalExtensionPaths: [process.cwd()],
		noSkills: true, noPromptTemplates: true, noContextFiles: true,
	});
	await loader.reload();
	const { themes, diagnostics } = loader.getThemes();
	assert.deepEqual(diagnostics, []);
	assert.deepEqual(themes.map((item) => item.name).sort(), [
		"open-tui-catppuccin-latte", "open-tui-catppuccin-mocha", "open-tui-dracula",
		"open-tui-everforest-dark", "open-tui-github-dark", "open-tui-github-light",
		"open-tui-gruvbox-dark", "open-tui-nord", "open-tui-one-dark", "open-tui-rose-pine-moon",
		"open-tui-tokyo-night",
	]);
	assert.deepEqual(themes.filter((item) => item.appearance === "light").map((item) => item.name).sort(), [
		"open-tui-catppuccin-latte", "open-tui-github-light",
	]);
	setRegisteredThemes(themes);
	initTheme("dark");
	t.after(() => { setRegisteredThemes([]); initTheme("dark"); });
	const { component, press, terminal } = openSettings({ ...DEFAULT_CONFIG, settingsLanguage: "zh" }, undefined, piTheme);
	const output = () => stripAnsi(component.render(80).join("\n"));
	press("\t");
	assert.match(output(), /全局主题.*图标风格.*补全位置.*预览.*project/s);
	assert.doesNotMatch(output(), /搜索主题/);
	const sample = component.render(80).find((line) => line.includes("project"))!;
	assert.equal(sample.indexOf("\x1b[49m"), sample.length - 5);
	press("\r");
	assert.match(output(), /当前主题.*Dark.*插件主题.*Catppuccin Mocha +■ ■ ■ ■ ■/s);
	assert.doesNotMatch(output(), /跟随 Pi|深浅色配对/);
	assert.match(stripAnsi(component.render(26).join("\n")), /Catppuccin Mocha.*Catppuccin Latte/s);
	press("/");
	for (const character of "github light") press(character);
	assert.match(output(), /搜索主题.*GitHub Light/s);
	assert.doesNotMatch(output(), /Catppuccin Mocha.*Catppuccin Latte/s);
	const githubLight = getThemeByName("open-tui-github-light")!;
	assert.equal(component.render(80)[0], githubLight.bg("customMessageBg", " ".repeat(80)));
	press("\x1b");
	press("/");
	for (const character of "github") press(character);
	press("\r");
	press("\x1b[B");
	press("\x1b[A");
	press("/");
	assert.equal(component.render(80)[0], githubLight.bg("customMessageBg", " ".repeat(80)));
	press("\r");
	assert.equal(component.render(80)[0], githubLight.bg("customMessageBg", " ".repeat(80)));
	press("\x1b");
	assert.doesNotMatch(output(), /搜索主题/);
	press("/");
	for (const character of "github light") press(character);
	press("\x7f", "github light".length);
	assert.doesNotMatch(output(), /搜索主题/);
	press("/");
	for (const character of "github light") press(character);
	press("\r");
	press("\x1b[B");
	press("\r");
	assert.match(output(), /应用主题.*GitHub Light/s);
	press("/");
	press("x");
	press("\x1b");
	assert.match(output(), /搜索主题.*GitHub Light/s);
	press("/");
	for (const character of "zzzz") press(character);
	press("\r");
	assert.match(output(), /没有匹配的主题/s);
	press("\x1b");
	press("\x1b");
	press("\r");
	assert.match(output(), /Catppuccin Mocha.*Catppuccin Latte/s);
	const latteRow = component.render(80).findIndex((line) => line.includes("Catppuccin Latte"));
	assert.ok(latteRow > 0);
	for (const type of ["press", "click"] as const) {
		component.handleMouse?.(mouseEvent(type, 5, latteRow, { width: 80, height: 24 }));
	}
	assert.match(output(), /应用主题 · Catppuccin Latte/);
	assert.equal(piTheme.name, "dark");
	assert.match(stripAnsi(selectedLine(component)), /取消/);
	press("\x1b[A");
	press("\r");
	assert.equal(piTheme.name, "open-tui-catppuccin-latte");
	initTheme("dark");
	press("\x1b", 2);
	press("\r");
	press("\x1b[B");
	assert.equal(piTheme.name, "dark");
	const mocha = getThemeByName("open-tui-catppuccin-mocha")!;
	assert.equal(component.render(80)[0], mocha.bg("customMessageBg", " ".repeat(80)));
	press("\r");
	assert.match(output(), /深浅色配对/);
	assert.equal(piTheme.name, "dark");
	Object.assign(terminal, { rows: 6 });
	assert.ok(component.render(20).length <= 6);
	Object.assign(terminal, { rows: 24 });
	press("\x1b[B");
	assert.ok(component.render(40).every((line) => visibleWidth(line) <= 40));
	assert.match(stripAnsi(selectedLine(component, 40)), /应用主题/);
	press("\r");
	assert.equal(piTheme.name, mocha.name);
	assert.match(output(), /全局主题 +Catppuccin Mocha/);
});

test("icon style and mode preview independently, persist together and tolerate legacy settings", (t) => {
	const { path } = agentDirectory(t);
	writeFileSync(path, JSON.stringify({ icons: { mode: "unicode" } }), "utf8");
	const { component, press, getConfig } = openSettings(loadConfig());
	press("\t");
	assert.match(selectedLine(component), /Global theme/);
	assert.match(component.render(80).join("\n"), /\(main\).*🎯/);
	press("\x1b[B", 2);
	press(" ");
	assert.match(component.render(80).join("\n"), /\(main\).*◎/);
	press("\x1b[A");
	press("\r");
	assert.deepEqual(getConfig().icons, { mode: "ascii", style: "minimal" });
	assert.ok(saveConfig(getConfig()));
	assert.deepEqual(loadConfig().icons, getConfig().icons);
	writeFileSync(path, JSON.stringify({ icons: { mode: "bad", style: "minimal" } }), "utf8");
	assert.deepEqual(loadConfig().icons, { mode: "auto", style: "minimal" });
	writeFileSync(path, JSON.stringify({ icons: { mode: "nerd", style: "bad" } }), "utf8");
	assert.deepEqual(loadConfig().icons, { mode: "nerd", style: "classic" });
});

test("settings preserve JSON-only CWD formats and round-trip cursor styles", (t) => {
	agentDirectory(t);
	for (const [i, cursorStyle] of CURSOR_STYLES.entries()) {
		const footerCwdFormat = (["auto", "basename", "full"] as const)[i % 3];
		assert.ok(saveConfig({ ...DEFAULT_CONFIG, footerCwdFormat, cursorStyle }));
		const { press, getConfig } = openSettings(loadConfig());
		press("\t", 2);
		press(" ");
		assert.ok(saveConfig(getConfig()));
		const loaded = loadConfig();
		assert.equal(loaded.footerCwdFormat, footerCwdFormat);
		assert.equal(loaded.cursorStyle, cursorStyle);
	}
});

test("language, thinking and tool cycles preserve hidden extension options", () => {
	const config = structuredClone(DEFAULT_CONFIG);
	config.toolView.exclude = ["subagent_wait"];
	const { component, press, getConfig } = openSettings(config);
	const output = () => component.render(80).join("\n");
	assert.match(output(), /Open TUI Settings.*General.*Settings language/s);
	press("\x1b[B", 2);
	press(" ");
	assert.equal(getConfig().settingsLanguage, "zh");
	assert.match(output(), /Open TUI 设置.*常规.*界面语言.*简体中文/s);
	press("\x1b[C");
	assert.match(output(), /\[外观\].*图标模式.*光标样式.*补全位置.*下方（默认）/s);
	press("\x1b[B", 3);
	press("\r", 2);
	assert.match(selectedLine(component), /闪烁竖线/);
	press("\x1b[C", 2);
	assert.match(output(), /\[运行统计\].*启用运行统计.*输出速度（TPS）.*首字延迟（TTFT）/s);
	press("\x1b[D", 3);
	assert.match(selectedLine(component), /界面语言/);
	press("\x1b[B");
	for (const count of [2, 0, 1]) {
		press("\r");
		assert.equal(getConfig().thinkingPeek.lines, count);
	}
	press("\x1b[B", 2);
	press(" ");
	press("\x1b[B");
	press(" ");
	press("\x1b[A");
	for (const [mode, label] of [["compact", "精简"], ["minimal", "极简"], ["native", "原生"]]) {
		assert.ok(selectedLine(component).includes(label));
		assert.deepEqual(getConfig().toolView, { mode, extensionTools: true, exclude: ["subagent_wait"] });
		assert.equal(output().includes("包含扩展与 MCP 工具"), mode !== "native");
		press(" ");
	}
});

test("loads a configuration file that starts with a byte order mark or is empty", (t) => {
	const { path } = agentDirectory(t);
	const warnings: string[] = [];

	writeFileSync(path, '\uFEFF{"header": false}');
	assert.equal(loadConfig((message) => warnings.push(message)).header, false);

	for (const text of ["", " \n", "\uFEFF"]) {
		writeFileSync(path, text);
		assert.deepEqual(loadConfig((message) => warnings.push(message)), DEFAULT_CONFIG);
		assert.equal(saveConfig(DEFAULT_CONFIG), true);
	}
	assert.deepEqual(warnings, []);
});

test("does not save over a configuration file that could not be loaded", (t) => {
	const { agentDir, path } = agentDirectory(t);
	const broken = '{"header": false,}';
	const fixed = '{"header": false}';

	// Broken at load time: still refused after the file is fixed, until it is loaded again.
	for (const text of [broken, "[]", "null", "false", "42", '"text"']) {
		writeFileSync(path, text);
		const warnings: string[] = [];
		const config = loadConfig((_, level) => warnings.push(level));
		assert.deepEqual(warnings, ["warning"]);
		assert.deepEqual(config, DEFAULT_CONFIG);
		config.header = false;
		assert.equal(DEFAULT_CONFIG.header, true);
		assert.equal(saveConfig(config), false);
		assert.equal(readFileSync(path, "utf8"), text);
	}
	writeFileSync(path, fixed);
	const otherDir = temporaryDirectory(t, "open-tui-other-");
	process.env.PI_CODING_AGENT_DIR = otherDir;
	writeFileSync(join(otherDir, "open-tui.json"), "{}");
	assert.equal(saveConfig(DEFAULT_CONFIG), true);
	loadConfig();
	process.env.PI_CODING_AGENT_DIR = agentDir;
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(readFileSync(path, "utf8"), fixed);
	loadConfig();
	assert.equal(saveConfig(DEFAULT_CONFIG), true);

	// Broken after a good load.
	writeFileSync(path, broken);
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(readFileSync(path, "utf8"), broken);

	// A deleted file has nothing to protect.
	loadConfig();
	rmSync(path);
	assert.equal(saveConfig(DEFAULT_CONFIG), true);
	assert.equal(saveConfig({ ...DEFAULT_CONFIG, header: false }), true);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).header, false);
});

test("updates the symlink target and protects a dangling config link", (t) => {
	const { path } = agentDirectory(t);
	const target = join(temporaryDirectory(t, "open-tui-dotfiles-"), process.platform === "win32" ? "settings.json" : `${"s".repeat(250)}.json`);
	writeFileSync(target, "{}");
	try {
		fs.symlinkSync(target, path, "file");
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return t.skip("Symlinks unavailable");
		throw err;
	}
	assert.equal(saveConfig({ ...DEFAULT_CONFIG, header: false }), true);
	assert.equal(fs.lstatSync(path).isSymbolicLink(), true);
	assert.equal(JSON.parse(readFileSync(target, "utf8")).header, false);

	rmSync(target);
	const warnings: string[] = [];
	assert.deepEqual(loadConfig((_, level) => warnings.push(level)), DEFAULT_CONFIG);
	assert.deepEqual(warnings, ["warning"]);
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(fs.lstatSync(path).isSymbolicLink(), true);
	writeFileSync(target, "{}");
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	loadConfig();
	assert.equal(saveConfig(DEFAULT_CONFIG), true);
});

test("reloads a concurrently created config file and cleans up a partial default creation", (t) => {
	const { agentDir, path } = agentDirectory(t);
	const write = fs.writeFileSync;

	for (const [code, syscall, data] of [["EEXIST", "open", '{"header": false}'], ["ENOSPC", "write", "{"]]) {
		const failure = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
			if (args[0] !== path) return write(...args);
			write(path, data, { flag: "wx" });
			throw Object.assign(new Error(code), { code, syscall });
		});
		try {
			syncBuiltinESMExports();
			if (code === "EEXIST") {
				assert.equal(loadConfig().header, false);
				rmSync(path);
			} else assert.deepEqual(loadConfig(), DEFAULT_CONFIG);
		} finally {
			failure.mock.restore();
			syncBuiltinESMExports();
		}
	}
	assert.deepEqual(readdirSync(agentDir), []);
});

test("protects settings after directory access is restored and respects file permissions", (t) => {
	if (process.platform === "win32" || process.geteuid?.() === 0) return t.skip("Requires POSIX permission checks");
	const { agentDir, path } = agentDirectory(t);
	const original = '{"header": false}';
	writeFileSync(path, original);
	const warnings: string[] = [];
	chmodSync(agentDir, 0o600);
	try {
		assert.deepEqual(loadConfig((_, level) => warnings.push(level)), DEFAULT_CONFIG);
	} finally {
		chmodSync(agentDir, 0o700);
	}
	assert.deepEqual(warnings, ["warning"]);
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(readFileSync(path, "utf8"), original);
	assert.equal(loadConfig().header, false);

	chmodSync(path, 0o444);
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(readFileSync(path, "utf8"), original);
	assert.equal(fs.statSync(path).mode & 0o777, 0o444);
	chmodSync(path, 0o644);
	assert.equal(saveConfig(DEFAULT_CONFIG), true);
	assert.equal(fs.statSync(path).mode & 0o777, 0o644);
});

test("toggles the header without resetting a disabled slot and warns when persistence fails", async (t) => {
	const { agentDir, path } = agentDirectory(t);
	writeFileSync(path, JSON.stringify({ ...DEFAULT_CONFIG, header: false }));
	let settings: SettingsComponent | undefined;
	const headers: unknown[] = [], notifications: Array<{ message: string; level: string }> = [];
	// Git/runtime probes spawn in cwd; keeping them out of agentDir lets Windows delete it cleanly.
	const events = extensionEvents(tmpdir(), {
		setHeader: (factory: unknown) => headers.push(factory),
		notify: (message: string, level: string) => notifications.push({ message, level }),
		custom: (factory: (tui: TUI, theme: Theme) => SettingsComponent) => { settings = factory(cursorTui().tui, theme); },
	});
	await events.emit("session_start");
	t.after(() => events.emit("session_shutdown"));
	assert.deepEqual(headers, [], "a disabled header must not reset another extension's header");
	void events.settings();
	assert.ok(settings);
	settings.handleInput("\x1b[B");
	assert.match(selectedLine(settings), /Custom header/);
	settings.handleInput(" ");
	assert.equal(notifications.length, 0);
	rmSync(path);
	mkdirSync(path);
	settings.handleInput(" ");
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0]?.level, "warning");
	assert.match(notifications[0]?.message ?? "", /apply for this session but could not be saved/);
	assert.equal(typeof headers[0], "function");
	assert.deepEqual(headers.slice(1), [undefined], "disabling restores Pi's built-in header once");

	rmSync(path, { recursive: true });
	writeFileSync(path, "{,");
	settings.handleInput(" ");
	assert.match(notifications[1]?.message ?? "", /left unchanged\. Fix the file, then run \/reload/);
	settings.handleInput("\x1b[B");
	settings.handleInput(" ");
	assert.match(notifications[2]?.message ?? "", /已保持原样。请修复该文件后执行 \/reload/);
	assert.equal(readFileSync(path, "utf8"), "{,");

	// A partial write must leave the last valid settings intact and allow a retry.
	writeFileSync(path, "{}");
	const write = fs.writeFileSync;
	const failing = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
		const [target] = args;
		if (typeof target !== "string" || !target.startsWith(join(agentDir, ".open-tui.")) || !target.endsWith(".tmp")) return write(...args);
		write(target, "{", { flag: "wx" });
		throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
	});
	try {
		syncBuiltinESMExports();
		settings.handleInput(" ");
		assert.match(notifications[3]?.message ?? "", /Check configuration directory permissions and free space/);
		settings.handleInput(" ");
		assert.match(notifications[4]?.message ?? "", /请检查配置目录权限和可用空间/);
	} finally {
		failing.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(readFileSync(path, "utf8"), "{}");
	assert.deepEqual(readdirSync(agentDir), ["open-tui.json"]);
	settings.handleInput("\x1b[A");
	settings.handleInput(" ");
	assert.equal(notifications.length, 5);
	assert.equal(JSON.parse(readFileSync(path, "utf8")).settingsLanguage, "zh");
});

test("hiding extension statuses preserves the nested option", () => {
	const { component, press, getConfig } = openSettings();
	press("\x1b[C", 2);
	press("\x1b[B", 13);
	press(" ");
	assert.match(selectedLine(component), /Show beside model.*On/);
	press("\x1b[A");
	press(" ");
	assert.equal(getConfig().footerSegments.extensionStatuses, false);
	assert.equal(getConfig().footerSegments.extensionStatusesInMainRow, true);
	assert.doesNotMatch(component.render(80).join("\n"), /Show beside model/);
	press(" ");
	press("\x1b[B");
	assert.match(selectedLine(component), /Show beside model.*On/);
});

test("both languages scroll and retain selected footer values across resizes", () => {
	const options = ["extensionStatuses", "extensionStatusesInMainRow", "extensionSegments", "capitalizeProviderName", "nerdIconSpacing"] as const;
	for (const settingsLanguage of ["en", "zh"] as const) {
		const { component, terminal, press, getConfig } = openSettings({ ...DEFAULT_CONFIG, settingsLanguage });
		press("\t", 2);
		for (let row = 0; row < 17; row++) {
			const id = options[row - 12];
			for (const toggle of id ? [false, true] : [false]) {
				if (toggle) press(" ");
				for (const [columns, rows] of [[80, 12], [24, 12], [36, 12], [48, 12], [60, 12], [80, 24]]) {
					Object.assign(terminal, { columns, rows });
					const lines = component.render(columns);
					assert.ok(lines.length <= rows && lines.every(line => visibleWidth(line) <= columns));
					const line = lines.find(line => line.includes("→ "));
					assert.ok(line);
					if (!id) continue;
					const enabled = getConfig().footerSegments[id];
					const value = settingsLanguage === "en" ? (enabled ? "On" : "Off") : (enabled ? "开启" : "关闭");
					assert.ok(line.trimEnd().endsWith(columns === 80 ? value : ": " + value), line);
					if (settingsLanguage === "en" && row === 15 && columns === 80) assert.match(line, /Capitalize provider name/);
				}
			}
			if (id === "extensionStatuses") press(" ");
			press("\x1b[B");
		}
	}
});

test("normalizes invalid settings values", (t) => {
	const { path } = agentDirectory(t);
	writeFileSync(path, JSON.stringify({
		settingsLanguage: "de", cursorStyle: "invalid", footerCwdFormat: "invalid",
		header: "no", inlineFooter: "yes", floatingAutocomplete: "yes", copyButtons: "no", thinkingPeek: { lines: 9 },
		toolView: { mode: "hidden", extensionTools: "yes", exclude: ["keep", 1, null] },
		footerSegments: { extensionStatusesInMainRow: "yes" },
		fullscreen: { wheelScrollLines: 10 },
	}), "utf8");
	const loaded = loadConfig();
	for (const key of ["settingsLanguage", "cursorStyle", "footerCwdFormat", "header", "inlineFooter", "floatingAutocomplete", "copyButtons", "thinkingPeek"] as const) {
		assert.deepEqual(loaded[key], DEFAULT_CONFIG[key]);
	}
	assert.deepEqual(loaded.toolView, { mode: "native", extensionTools: false, exclude: ["keep"] });
	assert.equal(loaded.footerSegments.extensionStatusesInMainRow, false);
	assert.equal("fullscreen" in loaded, true);
});
