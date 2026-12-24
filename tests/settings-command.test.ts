import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component, type KeybindingsManager, type TUI } from "@earendil-works/pi-tui";
import { CURSOR_STYLES, DEFAULT_CONFIG, loadConfig, saveConfig, type OpenTuiConfig } from "../extensions/open-tui/config.ts";
import { installEditor } from "../extensions/open-tui/editor.ts";
import openTui, { getPendingUiChange } from "../extensions/open-tui/index.ts";
import { registerSettingsCommand } from "../extensions/open-tui/settings-command.ts";
import { preserveEnvironment, temporaryDirectory } from "./fixtures/test-helpers.ts";

interface SettingsComponent extends Component {
	handleInput(data: string): void;
}

const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;

async function openSettings(
	initialConfig = structuredClone(DEFAULT_CONFIG),
	onChange?: (config: OpenTuiConfig) => void,
): Promise<{
	component: SettingsComponent;
	terminal: { columns: number; rows: number };
	getConfig: () => OpenTuiConfig;
	isClosed: () => boolean;
	isOverlayClosed: () => boolean;
	waitForClose: () => Promise<void>;
	press: (key: string, count?: number) => void;
}> {
	let commandHandler: ((args: string, ctx: ExtensionContext) => Promise<void> | void) | undefined;
	let component: SettingsComponent | undefined;
	let config = initialConfig;
	let closed = false;
	let overlayClosed = false;

	const pi = {
		registerCommand: (_name: string, options: { handler: typeof commandHandler }) => {
			commandHandler = options.handler;
		},
	} as unknown as ExtensionAPI;

	registerSettingsCommand(pi, {
		getConfig: () => config,
		onConfigChanged: (nextConfig) => {
			config = nextConfig;
			onChange?.(nextConfig);
		},
		onOverlayClosed: () => {
			overlayClosed = true;
		},
	});

	const terminal = { columns: 80, rows: 24 };
	const tui = { terminal, requestRender() {} } as TUI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: (
				factory: (
					tui: TUI,
					theme: Theme,
					keybindings: KeybindingsManager,
					done: (value: void) => void,
				) => Component,
			) => new Promise<void>((resolve) => {
				component = factory(tui, theme, {} as KeybindingsManager, (_value: void) => {
					closed = true;
					resolve();
				}) as SettingsComponent;
			}),
		},
	} as unknown as ExtensionContext;

	assert.ok(commandHandler);
	const closePromise = Promise.resolve(commandHandler("", ctx));
	assert.ok(component);
	const mounted = component;

	return {
		component,
		terminal,
		getConfig: () => config,
		isClosed: () => closed,
		isOverlayClosed: () => overlayClosed,
		waitForClose: () => closePromise,
		press(key, count = 1) {
			for (let i = 0; i < count; i++) mounted.handleInput(key);
		},
	};
}

function selectedLine(component: SettingsComponent, width = 80): string {
	return component.render(width).find((line) => line.includes("→ ")) ?? "";
}

// Configuration persistence.
test("reports whether configuration was saved", (t) => {
	const agentDir = temporaryDirectory(t, "open-tui-save-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const config = structuredClone(DEFAULT_CONFIG);
	config.header = false;
	config.toolView.mode = "minimal";
	assert.equal(saveConfig(config), true);
	const loaded = loadConfig();
	assert.equal(loaded.header, false);
	assert.equal(loaded.toolView.mode, "minimal");
	const configPath = join(agentDir, "open-tui.json");
	rmSync(configPath);
	mkdirSync(configPath);
	assert.equal(saveConfig(config), false);
});

// Navigation and live settings changes.
test("closes cleanly after enabling or disabling the UI", async () => {
	for (const enabled of [true, false]) {
		const config = structuredClone(DEFAULT_CONFIG);
		config.enabled = enabled;
		const settings = await openSettings(config);

		settings.component.handleInput("\r");
		assert.equal(settings.getConfig().enabled, !enabled);
		assert.equal(settings.isClosed(), false);
		assert.equal(settings.isOverlayClosed(), false);

		settings.component.handleInput("q");
		assert.equal(settings.isClosed(), true);
		assert.equal(settings.isOverlayClosed(), false);
		await settings.waitForClose();
		assert.equal(settings.isOverlayClosed(), true);
	}
});

test("leaves fullscreen wheel speed to Pi settings", async () => {
	const settings = await openSettings();
	assert.doesNotMatch(settings.component.render(80).join("\n"), /wheel speed/i);
	assert.equal("fullscreen" in settings.getConfig(), false);
});

test("previews cursor styles from the Appearance tab", async () => {
	const writes: string[] = [];
	let editorInstalls = 0;
	let editorFactory: unknown;
	let hardwareCursor = false;
	const editorTui = {
		terminal: { columns: 80, rows: 24, write: (data: string) => writes.push(data) },
		requestRender() {},
		getShowHardwareCursor: () => hardwareCursor,
		setShowHardwareCursor: (enabled: boolean) => {
			hardwareCursor = enabled;
		},
	} as unknown as TUI;
	const editor = installEditor({} as ExtensionAPI, {
		ui: {
			getEditorComponent: () => editorFactory,
			setEditorComponent: (factory: unknown) => {
				editorFactory = factory;
				editorInstalls++;
				if (typeof factory === "function") {
					factory(editorTui, {
						borderColor: (text: string) => text,
						selectList: {},
					}, { matches: () => false });
				}
			},
		},
	} as unknown as ExtensionContext);
	const settings = await openSettings(undefined, (config) => editor.setCursorStyle(config.cursorStyle));

	settings.component.handleInput("\t");
	settings.component.handleInput("\x1b[B");
	settings.component.handleInput("\r");
	assert.equal(settings.isClosed(), false);
	assert.equal(editorInstalls, 1);
	const cycle = [
		["bar", "Bar", true],
		["barBlink", "Bar (blink)", true],
		["underline", "Underline", true],
		["underlineBlink", "Underline (blink)", true],
		["block", "Block", false],
	] as const;
	for (const [cursorStyle, label, expectedHardwareCursor] of cycle) {
		assert.equal(settings.getConfig().cursorStyle, cursorStyle);
		assert.ok(selectedLine(settings.component).trimEnd().endsWith(label));
		assert.equal(hardwareCursor, expectedHardwareCursor);
		if (cursorStyle !== "block") settings.component.handleInput("\r");
	}
	assert.deepEqual(writes, ["\x1b[6 q", "\x1b[5 q", "\x1b[4 q", "\x1b[3 q", "\x1b[0 q"]);
	assert.equal(editorInstalls, 1);
	assert.match(selectedLine(settings.component), /Cursor style/);
	assert.match(settings.component.render(80).join("\n"), /\[Appearance\].*Icon mode.*Cursor style/s);

	settings.component.handleInput("q");
	await settings.waitForClose();
	assert.equal(settings.isOverlayClosed(), true);
	editor.cleanup();
});

test("reconciles enabled changes with the installed UI", () => {
	assert.equal(getPendingUiChange(true, false), "install");
	assert.equal(getPendingUiChange(false, true), "uninstall");
	assert.equal(getPendingUiChange(true, true), undefined);
	assert.equal(getPendingUiChange(false, false), undefined);
});

test("keeps the changed setting selected", async () => {
	const settings = await openSettings();

	settings.component.handleInput("\t");
	settings.component.handleInput("\t");
	settings.press("\x1b[B", 3);
	assert.match(selectedLine(settings.component), /Git branch/);

	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().footerSegments.gitBranch, false);
	assert.match(selectedLine(settings.component), /Git branch/);
});

test("remembers the selection for each tab", async () => {
	const settings = await openSettings();

	settings.component.handleInput("\t");
	settings.component.handleInput("\t");
	settings.press("\x1b[B", 3);
	settings.component.handleInput("\t");
	settings.component.handleInput("\t");
	settings.component.handleInput("\t");
	settings.component.handleInput("\t");

	assert.match(selectedLine(settings.component), /Git branch/);
});

test("preserves the JSON-only CWD format when changing settings", async (t) => {
	const agentDir = temporaryDirectory(t, "open-tui-cwd-format-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const format of ["auto", "basename", "full"] as const) {
		const config = structuredClone(DEFAULT_CONFIG);
		config.footerCwdFormat = format;
		assert.equal(saveConfig(config), true);
		const settings = await openSettings(loadConfig());
		settings.press("\t", 2);
		settings.press(" ");
		assert.equal(settings.getConfig().footerCwdFormat, format);
		assert.equal(saveConfig(settings.getConfig()), true);
		assert.equal(loadConfig().footerCwdFormat, format);
	}
});

test("toggles live TPS from the Footer tab", async () => {
	const settings = await openSettings();

	settings.press("\t", 2);
	settings.press("\x1b[B", 9);
	assert.match(selectedLine(settings.component), /Live speed \(TPS\)/);

	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().footerSegments.liveTps, false);
	assert.equal(settings.getConfig().telemetry.tps, true);
});

test("configures telemetry from its own tab", async () => {
	const settings = await openSettings();

	settings.press("\t", 3);
	assert.match(selectedLine(settings.component), /Enable run stats/);

	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().telemetry.enabled, false);
	settings.component.handleInput("\x1b[B");
	assert.match(selectedLine(settings.component), /Output speed \(TPS\)/);
	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().telemetry.tps, false);
});

test("supports localized settings and keyboard shortcuts", async () => {
	const settings = await openSettings();
	assert.match(settings.component.render(80).join("\n"), /Open TUI Settings.*General.*Settings language/s);

	settings.press("\x1b[B", 2);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().settingsLanguage, "zh");
	assert.match(settings.component.render(80).join("\n"), /Open TUI 设置.*常规.*界面语言.*简体中文/s);
	assert.match(selectedLine(settings.component), /界面语言/);

	const reopened = await openSettings(structuredClone(settings.getConfig()));
	assert.match(reopened.component.render(80).join("\n"), /Open TUI 设置.*简体中文/s);

	reopened.press("\x1b[B", 2);
	reopened.component.handleInput("\x1b[C");
	assert.match(reopened.component.render(80).join("\n"), /\[外观\].*图标模式.*光标样式/s);
	reopened.component.handleInput("\x1b[B");
	reopened.component.handleInput("\r");
	reopened.component.handleInput("\r");
	assert.match(selectedLine(reopened.component), /闪烁竖线/);
	reopened.component.handleInput("\r");
	reopened.component.handleInput("\r");
	assert.match(selectedLine(reopened.component), /闪烁下划线/);
	reopened.component.handleInput("\x1b[C");
	reopened.component.handleInput("\x1b[C");
	assert.match(reopened.component.render(80).join("\n"), /\[运行统计\].*启用运行统计.*输出速度（TPS）.*首字延迟（TTFT）/s);
	reopened.component.handleInput("\x1b[D");
	reopened.component.handleInput("\x1b[D");
	reopened.component.handleInput("\x1b[D");
	assert.match(selectedLine(reopened.component), /界面语言/);
	reopened.component.handleInput("q");
	assert.equal(reopened.isClosed(), true);
});

test("configures inline footer from General settings", async () => {
	const settings = await openSettings();
	// Headers are skipped: Enable Open TUI → Custom header → Settings language → Thinking peek → Copy buttons → Tool style → Embed footer in border.
	settings.press("\x1b[B", 6);
	assert.match(selectedLine(settings.component), /Embed footer in border/);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().inlineFooter, true);
});

test("toggles copy buttons from General settings", async () => {
	const settings = await openSettings();
	assert.equal(settings.getConfig().copyButtons, true);
	// Enable Open TUI → Custom header → Settings language → Thinking peek → Copy buttons (fullscreen)
	settings.press("\x1b[B", 4);
	assert.match(selectedLine(settings.component), /Copy buttons \(fullscreen\)/);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().copyButtons, false);
});

test("cycles tool styles and keeps extension settings when the native style hides them", async () => {
	const config = structuredClone(DEFAULT_CONFIG);
	config.toolView.exclude = ["subagent_wait"];
	const settings = await openSettings(config);
	// Enable Open TUI → Custom header → Settings language → Thinking peek → Copy buttons (fullscreen) → Tool style
	settings.press("\x1b[B", 5);
	assert.match(selectedLine(settings.component), /Tool style.*Native/);
	settings.press(" ");
	assert.match(selectedLine(settings.component), /Compact/);
	settings.press("\x1b[B");
	assert.match(selectedLine(settings.component), /Extension & MCP tools/);
	settings.press(" ");
	const options = { extensionTools: true, exclude: ["subagent_wait"] };
	assert.deepEqual(settings.getConfig().toolView, { mode: "compact", ...options });
	settings.press("\x1b[A");
	settings.press(" ");
	assert.match(selectedLine(settings.component), /Minimal/);
	assert.deepEqual(settings.getConfig().toolView, { mode: "minimal", ...options });
	assert.match(settings.component.render(80).join("\n"), /Extension & MCP tools/);
	settings.press(" ");
	assert.match(selectedLine(settings.component), /Native/);
	assert.doesNotMatch(settings.component.render(80).join("\n"), /Extension & MCP tools/);
	assert.deepEqual(settings.getConfig().toolView, { mode: "native", ...options });

	const zhConfig = structuredClone(DEFAULT_CONFIG);
	zhConfig.settingsLanguage = "zh";
	const zhSettings = await openSettings(zhConfig);
	zhSettings.press("\x1b[B", 5);
	assert.match(selectedLine(zhSettings.component), /工具显示样式.*原生/);
	zhSettings.press(" ");
	assert.match(selectedLine(zhSettings.component), /精简/);
	assert.match(zhSettings.component.render(80).join("\n"), /包含扩展与 MCP 工具/);
	zhSettings.press(" ");
	assert.match(selectedLine(zhSettings.component), /极简/);
	assert.match(zhSettings.component.render(80).join("\n"), /包含扩展与 MCP 工具/);
	zhSettings.press(" ");
	assert.match(selectedLine(zhSettings.component), /原生/);
	assert.doesNotMatch(zhSettings.component.render(80).join("\n"), /包含扩展与 MCP 工具/);
});

test("loads a configuration file that starts with a byte order mark or is empty", (t) => {
	const agentDir = temporaryDirectory(t, "open-tui-bom-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const path = join(agentDir, "open-tui.json");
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
	const agentDir = temporaryDirectory(t, "open-tui-broken-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const path = join(agentDir, "open-tui.json");
	const broken = '{"header": false,}';
	const fixed = '{"header": false}';

	// Broken at load time: still refused after the file is fixed, until it is loaded again.
	writeFileSync(path, broken);
	loadConfig();
	assert.equal(saveConfig(DEFAULT_CONFIG), false);
	assert.equal(readFileSync(path, "utf8"), broken);
	writeFileSync(path, fixed);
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

test("toggles the header without resetting a disabled slot and warns when persistence fails", async (t) => {
	const agentDir = temporaryDirectory(t, "pi-open-tui-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(agentDir, "open-tui.json"), JSON.stringify({ ...DEFAULT_CONFIG, header: false }));
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let command: ((args: string, ctx: ExtensionContext) => unknown) | undefined;
	let settings: SettingsComponent | undefined;
	const headers: unknown[] = [];
	let editorFactory: unknown;
	const notifications: Array<{ message: string; level: string }> = [];
	const pi = {
		on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(event, handler),
		events: createEventBus(),
		registerCommand: (_name: string, options: { handler: typeof command }) => (command = options.handler),
		registerToolRenderer() {},
		registerMarkdownTransformer() {},
	} as unknown as ExtensionAPI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		// Git/runtime probes spawn in cwd; keeping them out of agentDir lets Windows delete it.
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		ui: {
			setFooter() {},
			getEditorComponent: () => editorFactory,
			setEditorComponent(factory: unknown) { editorFactory = factory; },
			setHeader: (factory: unknown) => headers.push(factory),
			notify: (message: string, level: string) => notifications.push({ message, level }),
			custom: (factory: (tui: TUI, theme: Theme) => SettingsComponent) =>
				void (settings = factory({ terminal: { columns: 80, rows: 24 }, requestRender() {} } as TUI, theme)),
		},
	} as unknown as ExtensionContext;
	openTui(pi);
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);
	assert.deepEqual(headers, [], "a disabled header must not reset another extension's header");
	void command?.("", ctx);
	assert.ok(settings);
	settings.handleInput("\x1b[B");
	assert.match(selectedLine(settings), /Custom header/);
	settings.handleInput(" ");
	assert.equal(notifications.length, 0);
	rmSync(join(agentDir, "open-tui.json"));
	mkdirSync(join(agentDir, "open-tui.json"));
	settings.handleInput(" ");
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0]?.level, "warning");
	assert.match(notifications[0]?.message ?? "", /apply for this session but could not be saved/);
	assert.equal(typeof headers[0], "function");
	assert.deepEqual(headers.slice(1), [undefined], "disabling restores Pi's built-in header once");

	rmSync(join(agentDir, "open-tui.json"), { recursive: true });
	writeFileSync(join(agentDir, "open-tui.json"), "{,");
	settings.handleInput(" ");
	assert.match(notifications[1]?.message ?? "", /left unchanged\. Fix the file, then run \/reload/);
	assert.equal(readFileSync(join(agentDir, "open-tui.json"), "utf8"), "{,");

	// A write that fails partway must not be reported as having left the file alone.
	writeFileSync(join(agentDir, "open-tui.json"), "{}");
	await handlers.get("session_start")?.({ type: "session_start" }, ctx);
	const write = fs.writeFileSync;
	const failing = t.mock.method(fs, "writeFileSync", (path: fs.PathOrFileDescriptor) => {
		write(path, "{");
		throw new Error("ENOSPC");
	});
	syncBuiltinESMExports();
	t.after(() => {
		failing.mock.restore();
		syncBuiltinESMExports();
	});
	settings.handleInput(" ");
	assert.match(notifications.at(-1)?.message ?? "", /Check configuration directory permissions and free space/);
});

test("configures the hostname footer segment", async () => {
	const settings = await openSettings();
	settings.component.handleInput("\x1b[C");
	settings.component.handleInput("\x1b[C");
	settings.press("\x1b[B");
	assert.match(selectedLine(settings.component), /Hostname/);

	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().footerSegments.hostname, true);
	assert.match(selectedLine(settings.component), /Hostname/);
});

test("configures the extension status line and model-row option with Space", async () => {
	const settings = await openSettings();
	settings.component.handleInput("\x1b[C");
	settings.component.handleInput("\x1b[C");
	for (let i = 0; i < 12; i++) settings.component.handleInput("\x1b[B");
	assert.match(selectedLine(settings.component), /Extension statuses/);

	settings.component.handleInput("\x1b[B");
	assert.match(selectedLine(settings.component), /Show beside model/);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().footerSegments.extensionStatusesInMainRow, true);
	assert.match(selectedLine(settings.component), /Show beside model.*On/);

	settings.component.handleInput("\x1b[A");
	assert.match(selectedLine(settings.component), /Extension statuses/);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().footerSegments.extensionStatuses, false);
	assert.equal(settings.getConfig().footerSegments.extensionStatusesInMainRow, true);
	assert.doesNotMatch(settings.component.render(80).join("\n"), /Show beside model/);

	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().footerSegments.extensionStatuses, true);
	settings.component.handleInput("\x1b[B");
	assert.match(selectedLine(settings.component), /Show beside model.*On/);
});

// Width, height, and localization.
test("keeps localized settings and values within narrow widths", async () => {
	const config = structuredClone(DEFAULT_CONFIG);
	config.settingsLanguage = "zh";
	const settings = await openSettings(config);

	for (const width of [24, 36, 48]) {
		const lines = settings.component.render(width);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
		}
		const output = lines.join("\n");
		assert.match(output, /开启/);
		settings.press("\x1b[B", 2);
		assert.match(selectedLine(settings.component, width), /简体中文/);
		settings.press("\x1b[A", 2);
	}
});

test("keeps every Footer selection visible in short terminals", async () => {
	for (const language of ["en", "zh"] as const) {
		for (const width of [24, 36, 48, 80]) {
			const config = structuredClone(DEFAULT_CONFIG);
			config.settingsLanguage = language;
			const settings = await openSettings(config);
			settings.terminal.columns = width;
			settings.terminal.rows = 12;
			settings.press("\t", 2);
			for (let i = 0; i < 17; i++) {
				const lines = settings.component.render(width);
				assert.ok(lines.length <= 12, `${language} ${width}x12: ${lines.length} rows`);
				assert.ok(lines.slice(0, 12).some((line) => line.includes("→ ")));
				for (const line of lines) assert.ok(visibleWidth(line) <= width);
				settings.component.handleInput("\x1b[B");
			}
		}
	}
});

test("relayouts on height and width changes without losing the selection", async () => {
	const settings = await openSettings();
	settings.press("\t", 2);
	settings.press("\x1b[B", 15);
	assert.match(selectedLine(settings.component), /Capitalize provider name/);

	for (const [width, rows] of [[80, 12], [80, 24], [48, 12], [24, 12], [36, 12], [80, 24]] as const) {
		settings.terminal.columns = width;
		settings.terminal.rows = rows;
		const lines = settings.component.render(width);
		assert.ok(lines.length <= rows, `${width}x${rows}: ${lines.length} rows`);
		assert.match(lines.join("\n"), /→ .*On/);
	}
	assert.match(selectedLine(settings.component), /Capitalize provider name/);
	settings.component.handleInput(" ");
	assert.equal(settings.getConfig().footerSegments.capitalizeProviderName, false);
});

test("preserves long Footer labels' current values at narrow widths", async () => {
	for (const language of ["en", "zh"] as const) {
		const config = structuredClone(DEFAULT_CONFIG);
		config.settingsLanguage = language;
		const settings = await openSettings(config);
		settings.press("\t", 2);
		settings.press("\x1b[B", 12);
		for (const id of ["extensionStatuses", "extensionStatusesInMainRow", "extensionSegments", "capitalizeProviderName", "nerdIconSpacing"] as const) {
			for (const toggle of [false, true]) {
				if (toggle) settings.component.handleInput(" ");
				const enabled = settings.getConfig().footerSegments[id];
				const value = language === "en" ? (enabled ? "On" : "Off") : (enabled ? "开启" : "关闭");
				for (const width of [24, 36, 48, 60]) {
					const line = selectedLine(settings.component, width);
					assert.ok(line.trimEnd().endsWith(`: ${value}`), line);
					assert.ok(visibleWidth(line) <= width);
				}
			}
			// Re-enable extensionStatuses so its child row stays visible for the next iteration.
			if (id === "extensionStatuses") settings.component.handleInput(" ");
			settings.component.handleInput("\x1b[B");
		}
	}
});

test("normalizes invalid settings values", (t) => {
	const agentDir = temporaryDirectory(t, "pi-open-tui-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	writeFileSync(join(agentDir, "open-tui.json"), JSON.stringify({
		settingsLanguage: "de",
		cursorStyle: "invalid",
		footerCwdFormat: "invalid",
		header: "no",
		inlineFooter: "yes",
		copyButtons: "no",
		thinkingPeek: { lines: 9 },
		toolView: { mode: "hidden", extensionTools: "yes", exclude: ["keep", 1, null] },
		footerSegments: { extensionStatusesInMainRow: "yes" },
		fullscreen: { wheelScrollLines: 10 },
	}), "utf8");
	const loaded = loadConfig();
	assert.equal(loaded.settingsLanguage, "en");
	assert.equal(loaded.cursorStyle, "block");
	assert.equal(loaded.footerCwdFormat, "auto");
	assert.equal(loaded.header, true);
	assert.equal(loaded.inlineFooter, false);
	assert.equal(loaded.copyButtons, true);
	assert.equal(loaded.thinkingPeek.lines, 1);
	assert.deepEqual(loaded.toolView, { mode: "native", extensionTools: false, exclude: ["keep"] });
	assert.equal(loaded.footerSegments.extensionStatusesInMainRow, false);
	assert.equal("fullscreen" in loaded, true);
});

test("loads every supported cursor style", (t) => {
	const agentDir = temporaryDirectory(t, "pi-open-tui-");
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	for (const cursorStyle of CURSOR_STYLES) {
		writeFileSync(join(agentDir, "open-tui.json"), JSON.stringify({ cursorStyle }), "utf8");
		assert.equal(loadConfig().cursorStyle, cursorStyle);
	}
});

test("cycles the thinking peek line count from General settings", async () => {
	const config = structuredClone(DEFAULT_CONFIG);
	const settings = await openSettings(config);
	// Enabled → Header → Language → Thinking peek
	settings.press("\x1b[B", 3);
	assert.match(selectedLine(settings.component), /Thinking peek/);
	assert.match(selectedLine(settings.component), /1 line/);
	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().thinkingPeek.lines, 2);
	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().thinkingPeek.lines, 0);
	settings.component.handleInput("\r");
	assert.equal(settings.getConfig().thinkingPeek.lines, 1);
	settings.component.handleInput("q");
});
