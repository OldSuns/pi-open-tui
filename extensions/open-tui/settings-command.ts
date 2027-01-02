import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	Box,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Key,
	matchesKey,
	SelectList,
	sliceByColumn,
	type SelectItem,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { CURSOR_STYLES, TOOL_VIEW_MODES, type OpenTuiConfig, type SettingsLanguage, type ThinkingPeekLines } from "./config.ts";
import { resolveFooterGlyphs } from "./footer.ts";
import { branchLabel, ICON_MODES, iconPrefix } from "./icons.ts";
import { sanitizeTerminalText } from "./utils.ts";

interface SettingItem {
	id: string;
	label: string;
	currentValue: string;
	swatch?: string;
}

interface SettingGroup {
	label?: string;
	items: SettingItem[];
}

type SettingRow =
	| { kind: "header"; label: string }
	| { kind: "setting"; item: SettingItem };

type Tab = "features" | "icons" | "segments" | "telemetry";

const TABS: Tab[] = ["features", "icons", "segments", "telemetry"];

const COPY = {
	en: {
		title: "Open TUI Settings",
		tabs: { features: "General", icons: "Appearance", segments: "Footer", telemetry: "Run stats" },
		sections: {
			extension: "Extension",
			interface: "Interface",
			messages: "Messages & tools",
			footer: "Footer",
			theme: "Theme",
			icons: "Icons",
			editor: "Editor",
			location: "Basics",
			git: "Git",
			runtime: "Live status",
			usage: "Usage",
			other: "Other",
			measurements: "Metrics",
		},
		hint: "Tab/←/→: tabs · ↑/↓: select · Enter/Space: toggle · Esc/q: close",
		labels: {
			enabled: "Enable Open TUI",
			header: "Custom header",
			inlineFooter: "Embed footer in border",
			copyButtons: "Copy buttons (fullscreen)",
			thinkingPeek: "Thinking peek",
			toolView: "Tool style",
			extensionTools: "Extension & MCP tools",
			language: "Settings language",
			cursorStyle: "Cursor style",
			floatingAutocomplete: "Completion position",
			iconMode: "Icon mode",
			iconStyle: "Icon style",
			theme: "Global theme",
			cwd: "Working directory",
			hostname: "Hostname",
			sessionName: "Session name",
			gitBranch: "Git branch",
			gitStatus: "Git status",
			gitCommit: "Detached HEAD tag",
			runtime: "Project runtime",
			context: "Context usage",
			contextBar: "Context bar",
			quota: "Subscription quota",
			tokens: "Session tokens",
			cost: "Session cost",
			extensionStatuses: "Extension statuses",
			extensionStatusesInMainRow: "Show beside model",
			extensionSegments: "Extension custom items",
			capitalizeProviderName: "Capitalize provider name",
			nerdIconSpacing: "Space after Nerd icons",
			liveTps: "Live speed (TPS)",
			telemetryEnabled: "Enable run stats",
			tps: "Output speed (TPS)",
			ttft: "First token (TTFT)",
			totalDuration: "Total duration",
			tokenCounts: "Run tokens",
			stallDetails: "Stream stalls",
			costRate: "Effective rate ($/M)",
		},
		values: {
			on: "On",
			off: "Off",
			thinkingPeek: { off: "Off", one: "1 line", two: "2 lines" },
			toolView: { native: "Native", compact: "Compact", minimal: "Minimal" },
			languages: { en: "English", zh: "简体中文" },
			cursorStyles: { block: "Block", bar: "Bar", barBlink: "Bar (blink)", underline: "Underline", underlineBlink: "Underline (blink)" },
			completionPosition: { below: "Below (default)", above: "Above" },
			icons: { auto: "Auto", nerd: "Nerd", unicode: "Unicode", ascii: "ASCII" },
			styles: { classic: "Classic", minimal: "Minimal" },
		},
		preview: "Preview",
		themeTitle: "Select global theme",
		searchThemes: "Search themes",
		searchPlaceholder: "Type a theme name and press Enter",
		searchHint: "Type to filter · Enter browse · Esc back",
		noThemes: "No matching themes",
		currentTheme: "Current theme",
		pluginThemes: "Plugin themes",
		otherThemes: "Other themes",
		themeHint: "↑/↓ Preview · Enter Select · / Search · Esc Back",
		themeWarning: "This changes Pi globally and replaces any light/dark pair.",
		shortWarning: "Replaces light/dark pair",
		apply: "Apply theme",
		cancel: "Cancel",
		themeError: "Cannot load theme",
	},
	zh: {
		title: "Open TUI 设置",
		tabs: { features: "常规", icons: "外观", segments: "底栏", telemetry: "运行统计" },
		sections: {
			extension: "总开关",
			interface: "界面",
			messages: "消息与工具",
			footer: "底栏",
			theme: "配色",
			icons: "图标",
			editor: "输入框",
			location: "基础信息",
			git: "Git",
			runtime: "运行状态",
			usage: "用量",
			other: "其他",
			measurements: "统计项",
		},
		hint: "Tab/←/→：切换分页 · ↑/↓：选择 · Enter/Space：切换 · Esc/q：关闭",
		labels: {
			enabled: "启用 Open TUI",
			header: "自定义顶部栏",
			inlineFooter: "底栏嵌入边框",
			copyButtons: "复制按钮（全屏）",
			thinkingPeek: "思考预览",
			toolView: "工具显示样式",
			extensionTools: "包含扩展与 MCP 工具",
			language: "界面语言",
			cursorStyle: "光标样式",
			floatingAutocomplete: "补全位置",
			iconMode: "图标模式",
			iconStyle: "图标风格",
			theme: "全局主题",
			cwd: "当前目录",
			hostname: "主机名",
			sessionName: "会话名称",
			gitBranch: "Git 分支",
			gitStatus: "Git 状态",
			gitCommit: "游离 HEAD 标签",
			runtime: "项目运行环境",
			context: "上下文用量",
			contextBar: "上下文进度条",
			quota: "订阅额度",
			tokens: "会话 Token",
			cost: "会话费用",
			extensionStatuses: "其他扩展状态",
			extensionStatusesInMainRow: "显示在模型旁",
			extensionSegments: "扩展自定义信息",
			capitalizeProviderName: "服务商首字母大写",
			nerdIconSpacing: "Nerd 图标后加空格",
			liveTps: "实时速度（TPS）",
			telemetryEnabled: "启用运行统计",
			tps: "输出速度（TPS）",
			ttft: "首字延迟（TTFT）",
			totalDuration: "总耗时",
			tokenCounts: "本轮 Token",
			stallDetails: "输出卡顿",
			costRate: "综合费率（$/M）",
		},
		values: {
			on: "开启",
			off: "关闭",
			thinkingPeek: { off: "关闭", one: "单行", two: "双行" },
			toolView: { native: "原生", compact: "精简", minimal: "极简" },
			languages: { en: "English", zh: "简体中文" },
			cursorStyles: { block: "方块", bar: "竖线", barBlink: "闪烁竖线", underline: "下划线", underlineBlink: "闪烁下划线" },
			completionPosition: { below: "下方（默认）", above: "上方" },
			icons: { auto: "自动", nerd: "Nerd", unicode: "Unicode", ascii: "ASCII" },
			styles: { classic: "经典", minimal: "极简" },
		},
		preview: "预览",
		themeTitle: "选择全局主题",
		searchThemes: "搜索主题",
		searchPlaceholder: "输入主题名称后按 Enter",
		searchHint: "输入筛选 · Enter 浏览结果 · Esc 返回",
		noThemes: "没有匹配的主题",
		currentTheme: "当前主题",
		pluginThemes: "插件主题",
		otherThemes: "其他主题",
		themeHint: "↑/↓ 预览 · Enter 选择 · / 搜索 · Esc 返回",
		themeWarning: "将更改 Pi 全局主题，并替换已有的深浅色配对。",
		shortWarning: "替换深浅色配对",
		apply: "应用主题",
		cancel: "取消",
		themeError: "无法加载主题",
	},
} as const;

type SettingsCopy = (typeof COPY)[SettingsLanguage];
type LabelKey = keyof SettingsCopy["labels"];
type SectionKey = keyof SettingsCopy["sections"];
type SegmentKey = keyof OpenTuiConfig["footerSegments"];
type TelemetryKey = keyof OpenTuiConfig["telemetry"];

const PEEK_LINES_ORDER: readonly ThinkingPeekLines[] = [0, 1, 2];

function cycleValue<T>(list: readonly T[], current: T): T {
	return list[(list.indexOf(current) + 1) % list.length]!;
}

const SEGMENT_GROUPS: readonly { section: SectionKey; keys: readonly SegmentKey[] }[] = [
	{ section: "location", keys: ["cwd", "hostname", "sessionName"] },
	{ section: "git", keys: ["gitBranch", "gitStatus", "gitCommit"] },
	{ section: "runtime", keys: ["runtime", "context", "contextBar", "liveTps"] },
	{ section: "usage", keys: ["tokens", "cost", "quota"] },
	{ section: "other", keys: ["extensionStatuses", "extensionStatusesInMainRow", "extensionSegments", "capitalizeProviderName", "nerdIconSpacing"] },
];

const TELEMETRY_KEYS: readonly [TelemetryKey, LabelKey][] = [
	["tps", "tps"],
	["ttft", "ttft"],
	["duration", "totalDuration"],
	["tokens", "tokenCounts"],
	["stalls", "stallDetails"],
	["cost", "costRate"],
];

function buildGroups(tab: Tab, config: OpenTuiConfig, copy: SettingsCopy, themeName: string): SettingGroup[] {
	const flag = (value: boolean) => value ? copy.values.on : copy.values.off;
	const peekLabels = [copy.values.thinkingPeek.off, copy.values.thinkingPeek.one, copy.values.thinkingPeek.two];
	switch (tab) {
		case "features":
			return [
				{ label: copy.sections.extension, items: [{ id: "enabled", label: copy.labels.enabled, currentValue: flag(config.enabled) }] },
				{
					label: copy.sections.interface,
					items: [
						{ id: "header", label: copy.labels.header, currentValue: flag(config.header) },
						{ id: "settingsLanguage", label: copy.labels.language, currentValue: copy.values.languages[config.settingsLanguage] },
					],
				},
				{
					label: copy.sections.messages,
					items: [
						{ id: "thinkingPeek", label: copy.labels.thinkingPeek, currentValue: peekLabels[config.thinkingPeek.lines] ?? peekLabels[0]! },
						{ id: "copyButtons", label: copy.labels.copyButtons, currentValue: flag(config.copyButtons) },
						{ id: "toolView", label: copy.labels.toolView, currentValue: copy.values.toolView[config.toolView.mode] },
						...(config.toolView.mode !== "native"
							? [{ id: "extensionTools", label: `  ${copy.labels.extensionTools}`, currentValue: flag(config.toolView.extensionTools) }]
							: []),
					],
				},
				{ label: copy.sections.footer, items: [{ id: "inlineFooter", label: copy.labels.inlineFooter, currentValue: flag(config.inlineFooter) }] },
			];
		case "icons":
			return [
				{ label: copy.sections.theme, items: [{ id: "theme", label: copy.labels.theme, currentValue: themeName || "" }] },
				{ label: copy.sections.icons, items: [
					{ id: "mode", label: copy.labels.iconMode, currentValue: copy.values.icons[config.icons.mode] },
					{ id: "style", label: copy.labels.iconStyle, currentValue: copy.values.styles[config.icons.style] },
				] },
				{ label: copy.sections.editor, items: [
					{ id: "cursorStyle", label: copy.labels.cursorStyle, currentValue: copy.values.cursorStyles[config.cursorStyle] },
					{
						id: "floatingAutocomplete",
						label: copy.labels.floatingAutocomplete,
						currentValue: config.floatingAutocomplete ? copy.values.completionPosition.above : copy.values.completionPosition.below,
					},
				] },
			];
		case "segments":
			return SEGMENT_GROUPS.map(({ section, keys }) => ({
				label: copy.sections[section],
				items: keys.flatMap((key) => key === "extensionStatusesInMainRow" && !config.footerSegments.extensionStatuses
					? []
					: [{
						id: key,
						label: key === "extensionStatusesInMainRow" ? `  ${copy.labels[key]}` : copy.labels[key],
						currentValue: flag(config.footerSegments[key]),
					}]),
			}));
		case "telemetry":
			return [
				{ items: [{ id: "enabled", label: copy.labels.telemetryEnabled, currentValue: flag(config.telemetry.enabled) }] },
				{
					label: copy.sections.measurements,
					items: TELEMETRY_KEYS.map(([id, labelKey]) => ({ id, label: copy.labels[labelKey], currentValue: flag(config.telemetry[id]) })),
				},
			];
	}
}

function buildItems(groups: SettingGroup[]): SettingRow[] {
	return groups.flatMap<SettingRow>((group) => [
		...(group.label ? [{ kind: "header" as const, label: group.label }] : []),
		...group.items.map((item) => ({ kind: "setting" as const, item })),
	]);
}

function handleSettingChange(tab: Tab, itemId: string, config: OpenTuiConfig): OpenTuiConfig {
	switch (tab) {
		case "features":
			if (itemId === "enabled" || itemId === "header" || itemId === "inlineFooter" || itemId === "copyButtons") {
				return { ...config, [itemId]: !config[itemId] };
			}
			if (itemId === "settingsLanguage") return { ...config, settingsLanguage: config.settingsLanguage === "en" ? "zh" : "en" };
			if (itemId === "thinkingPeek") return { ...config, thinkingPeek: { lines: cycleValue(PEEK_LINES_ORDER, config.thinkingPeek.lines) } };
			if (itemId === "toolView") return { ...config, toolView: { ...config.toolView, mode: cycleValue(TOOL_VIEW_MODES, config.toolView.mode) } };
			if (itemId === "extensionTools") return { ...config, toolView: { ...config.toolView, extensionTools: !config.toolView.extensionTools } };
			return config;
		case "icons":
			if (itemId === "mode") return { ...config, icons: { ...config.icons, mode: cycleValue(ICON_MODES, config.icons.mode) } };
			if (itemId === "style") return { ...config, icons: { ...config.icons, style: config.icons.style === "classic" ? "minimal" : "classic" } };
			if (itemId === "cursorStyle") return { ...config, cursorStyle: cycleValue(CURSOR_STYLES, config.cursorStyle) };
			if (itemId === "floatingAutocomplete") return { ...config, floatingAutocomplete: !config.floatingAutocomplete };
			return config;
		case "segments": {
			const key = itemId as SegmentKey;
			return { ...config, footerSegments: { ...config.footerSegments, [key]: !config.footerSegments[key] } };
		}
		case "telemetry": {
			const key = itemId as TelemetryKey;
			return { ...config, telemetry: { ...config.telemetry, [key]: !config.telemetry[key] } };
		}
	}
}

function sectionLine(theme: Theme, label: string, width: number): string {
	const title = truncateToWidth(`  ── ${label} `, width, "");
	return theme.fg("dim", title + "─".repeat(Math.max(0, width - visibleWidth(title))));
}

// SelectList only receives actual settings. This component inserts section rows
// into its rendered output and scrolls in display rows, including the headers.
class SectionedSettingsList {
	readonly capturesViewportInput = true;
	onSelect?: (item: SelectItem) => void;
	onCancel?: () => void;
	onSelectionChange?: (item: SelectItem) => void;
	private readonly selectList: SelectList;
	private readonly items: SelectItem[];
	private readonly rows: SettingRow[];
	private readonly theme: Theme;
	private readonly visibleRows: number;
	private readonly showScrollInfo: boolean;
	private pressedItemId: string | undefined;

	constructor(
		rows: SettingRow[],
		availableRows: number,
		width: number,
		theme: Theme,
	) {
		this.rows = rows;
		this.theme = theme;
		const compact = width <= 60;
		this.items = rows.flatMap<SelectItem>((row) => {
			if (row.kind !== "setting") return [];
			const item = row.item;
			return [{
				value: item.id,
				// Reserve Box padding (2), SelectList prefix/safety (4), and ": " (2).
				label: item.swatch ? fitThemeName(item.label, width - 6) : compact && item.currentValue
					? `${truncateToWidth(item.label, Math.max(0, width - 8 - visibleWidth(item.currentValue)))}: ${item.currentValue}`
					: item.label,
				description: compact ? undefined : item.currentValue,
			}];
		});
		// Reserve the scroll indicator when there is room for it and a setting.
		this.showScrollInfo = rows.length > availableRows && availableRows > 1;
		this.visibleRows = Math.max(1, availableRows - (this.showScrollInfo ? 1 : 0));
		this.selectList = new SelectList(this.items, this.items.length, {
			selectedPrefix: (t) => theme.fg("accent", t),
			selectedText: (t) => theme.fg("accent", t),
			description: (t) => theme.fg("muted", t),
			scrollInfo: (t) => theme.fg("dim", t),
			noMatch: (t) => theme.fg("warning", t),
		});
		this.selectList.onSelect = (item) => this.onSelect?.(item);
		this.selectList.onCancel = () => this.onCancel?.();
		this.selectList.onSelectionChange = (item) => this.onSelectionChange?.(item);
	}

	getSelectedItem(): SelectItem | null {
		return this.selectList.getSelectedItem();
	}

	selectItem(itemId: string | undefined): void {
		const index = this.items.findIndex((item) => item.value === itemId);
		if (index >= 0) this.selectList.setSelectedIndex(index);
	}

	private selectedRowIndex(): number {
		const selected = this.getSelectedItem();
		return this.rows.findIndex((row) => row.kind === "setting" && row.item.id === selected?.value);
	}

	private visibleRange(): { start: number; end: number } {
		const start = Math.max(0, Math.min(
			this.selectedRowIndex() - Math.floor(this.visibleRows / 2),
			this.rows.length - this.visibleRows,
		));
		return { start, end: Math.min(start + this.visibleRows, this.rows.length) };
	}

	render(width: number): string[] {
		const settingLines = this.selectList.render(width);
		let itemIndex = 0;
		const lines = this.rows.map((row) => {
			if (row.kind === "header") return sectionLine(this.theme, row.label, width);
			const line = this.theme.fg("text", settingLines[itemIndex++]!);
			const swatch = row.item.swatch;
			if (!swatch) return line;
			const space = width - visibleWidth(swatch) - 2;
			const gap = space - visibleWidth(line);
			return gap > 0 ? line + " ".repeat(gap) + swatch : line;
		});
		const { start, end } = this.visibleRange();
		const visible = lines.slice(start, end);
		if (this.showScrollInfo) {
			visible.push(this.theme.fg("dim", truncateToWidth(
				`  (${this.selectedRowIndex() + 1}/${this.rows.length})`, width, "",
			)));
		}
		return visible;
	}

	handleInput(data: string): void {
		this.pressedItemId = undefined;
		const kb = getKeybindings();
		const pageIndex = getSelectPageIndex(kb, data, this.selectedRowIndex(), this.rows.length, this.visibleRows);
		if (pageIndex === undefined) {
			this.selectList.handleInput(data);
			return;
		}
		const direction = kb.matches(data, "tui.select.pageUp") ? -1 : 1;
		let index = pageIndex;
		while (index >= 0 && index < this.rows.length && this.rows[index]?.kind !== "setting") index += direction;
		if (index < 0 || index >= this.rows.length) {
			index = pageIndex;
			while (index >= 0 && index < this.rows.length && this.rows[index]?.kind !== "setting") index -= direction;
		}
		const row = this.rows[index];
		if (row?.kind === "setting") {
			this.selectItem(row.item.id);
			const selected = this.getSelectedItem();
			if (selected) this.onSelectionChange?.(selected);
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.pressedItemId = undefined;
			return this.selectList.handleMouse(event);
		}
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		const { start, end } = this.visibleRange();
		const rowIndex = start + event.y;
		const row = rowIndex >= start && rowIndex < end ? this.rows[rowIndex] : undefined;
		if (row?.kind !== "setting") {
			this.pressedItemId = undefined;
			return { handled: true, render: false };
		}
		const itemId = event.type === "click" ? this.pressedItemId ?? row.item.id : row.item.id;
		this.pressedItemId = event.type === "press" ? itemId : undefined;
		// A new preview rebuilds this list. Keep the pressed row until the click lands.
		if (event.type === "press" && row.item.swatch) return { handled: true, render: false };
		this.selectItem(itemId);
		const selected = this.getSelectedItem();
		if (selected) {
			if (!row.item.swatch) this.onSelectionChange?.(selected);
			if (event.type === "click") this.onSelect?.(selected);
		}
		return { handled: true, focus: true, render: true };
	}

	invalidate(): void {
		this.selectList.invalidate();
	}
}

// Preserve the variant at the end of names like Catppuccin Latte and Catppuccin Mocha.
function fitThemeName(name: string, width: number): string {
	const size = visibleWidth(name);
	if (size <= width) return name;
	if (width <= 1) return "…";
	return "…" + sliceByColumn(name, size - width + 1, width - 1, true);
}

function themeLabel(name: string): string {
	const safe = sanitizeTerminalText(name);
	const words = safe.replace(/^open-tui-/, "").replace(/^catppuccin-tui-/, "catppuccin-").split(/[-_ ]+/);
	return words.map((word) => {
		if (word === "frappe") return "Frappé";
		if (word === "rose") return "Rosé";
		if (word === "github") return "GitHub";
		return word.charAt(0).toUpperCase() + word.slice(1);
	}).join(" ").trim() || safe;
}

function appearanceSample(theme: Theme, config: OpenTuiConfig, width: number): string {
	const glyphs = resolveFooterGlyphs(config.icons, config.footerSegments.nerdIconSpacing);
	const text = [
		theme.fg("accent", iconPrefix(glyphs.cwd) + "project"),
		theme.fg("mdLink", branchLabel(glyphs, "main")),
		theme.fg("success", `${glyphs.cacheHit} 86.0%`),
		theme.fg("warning", "$0.12"),
		theme.fg("thinkingHigh", iconPrefix(glyphs.thinking) + "high"),
	].join("  ");
	return truncateToWidth(text, Math.max(1, width - 4), "");
}

const PLUGIN_THEMES = [
	"open-tui-catppuccin-mocha", "open-tui-catppuccin-latte", "open-tui-tokyo-night",
	"open-tui-nord", "open-tui-gruvbox-dark", "open-tui-dracula",
	"open-tui-rose-pine-moon", "open-tui-everforest-dark", "open-tui-github-light",
	"open-tui-github-dark", "open-tui-one-dark",
];

function themeChoices(
	ui: ExtensionContext["ui"],
	current: string | undefined,
	copy: SettingsCopy,
	query = "",
	preferred?: string,
) {
	const themes = new Map<string, Theme>();
	const active: SettingItem[] = [], plugins: SettingItem[] = [], other: SettingItem[] = [];
	const normalizedQuery = query.trim().toLocaleLowerCase();
	for (const { name } of ui.getAllThemes()) {
		// SelectList falls back to the raw value when the display label is empty.
		if (!name.trim() || sanitizeTerminalText(name) !== name) continue;
		const theme = ui.getTheme(name);
		if (!theme) continue;
		themes.set(name, theme);
		if (normalizedQuery && !themeLabel(name).toLocaleLowerCase().includes(normalizedQuery)) continue;
		const swatch = (["accent", "success", "warning", "error", "thinkingHigh"] as const)
			.map((token) => theme.fg(token, "■")).join(" ");
		const items = name === current ? active : PLUGIN_THEMES.includes(name) ? plugins : other;
		items.push({ id: name, label: themeLabel(name), currentValue: "", swatch: name === current ? "✓" : swatch });
	}
	plugins.sort((a, b) => PLUGIN_THEMES.indexOf(a.id) - PLUGIN_THEMES.indexOf(b.id));
	const groups = [
		{ label: copy.currentTheme, items: active },
		{ label: copy.pluginThemes, items: plugins },
		{ label: copy.otherThemes, items: other },
	].filter((group) => group.items.length);
	const visibleItems = groups.flatMap((group) => group.items);
	const selected = visibleItems.find((item) => item.id === preferred)?.id
		?? visibleItems.find((item) => item.id === current)?.id
		?? visibleItems[0]?.id
		?? (current && themes.has(current) ? current : themes.keys().next().value);
	return selected ? { themes, groups, selected, confirmation: "", query, searching: false } : undefined;
}

interface SettingsUiHandle {
	render: (width: number) => readonly string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
	handleMouse: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;
}

class SettingsUi implements SettingsUiHandle {
	private picker?: ReturnType<typeof themeChoices>;
	private themeSearch?: Input;
	private themeSearchFocused = false;
	private readonly ui: ExtensionContext["ui"];
	private tab: Tab = "features";
	private config: OpenTuiConfig;
	private selectList!: SectionedSettingsList;
	private readonly selectedItemByTab: Partial<Record<Tab, string>> = {};
	private readonly container: Box;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly onChange: (config: OpenTuiConfig) => void;
	private readonly onClose: () => void;
	private layoutWidth: number | undefined;
	private layoutRows: number | undefined;
	private cachedLines: readonly string[] | undefined;

	constructor(
		tui: TUI,
		theme: Theme,
		config: OpenTuiConfig,
		onChange: (config: OpenTuiConfig) => void,
		onClose: () => void,
		ui: ExtensionContext["ui"],
	) {
		this.ui = ui;
		this.tui = tui;
		this.theme = theme;
		this.config = config;
		this.onChange = onChange;
		this.onClose = onClose;
		this.container = new Box(1, 1, (s: string) => this.previewTheme().bg("customMessageBg", s));
		this.rebuild();
	}

	private previewTheme(): Theme {
		return this.picker?.themes.get(this.picker.selected) ?? this.theme;
	}

	private beginThemeSearch(): void {
		if (!this.picker) return;
		const copy = COPY[this.config.settingsLanguage];
		this.picker.searching = true;
		this.themeSearchFocused = true;
		this.themeSearch = new Input({ prompt: "  ", placeholder: copy.searchPlaceholder, placeholderStyle: (text) => this.theme.fg("dim", text) });
		this.themeSearch.setValue(this.picker.query);
		this.themeSearch.onSubmit = (value) => {
			this.themeSearchFocused = false;
			this.refreshThemeSearch(value);
		};
		this.themeSearch.onEscape = () => {
			this.exitThemeSearch();
		};
		this.rebuild();
	}

	private refreshThemeSearch(query: string): void {
		if (!this.picker) return;
		if (!query.trim()) {
			this.exitThemeSearch();
			return;
		}
		const copy = COPY[this.config.settingsLanguage];
		const next = themeChoices(this.ui, this.theme.name, copy, query, this.picker.selected);
		if (!next) return;
		next.searching = true;
		this.picker = next;
		this.rebuild();
	}

	private exitThemeSearch(): void {
		if (!this.picker) return;
		this.picker.searching = false;
		this.picker.query = "";
		this.themeSearch = undefined;
		this.themeSearchFocused = false;
		this.picker = themeChoices(this.ui, this.theme.name, COPY[this.config.settingsLanguage], "") ?? this.picker;
		this.rebuild();
	}

	private applySetting(itemId: string): void {
		this.selectedItemByTab[this.tab] = itemId;
		if (this.tab === "icons" && itemId === "theme") {
			const copy = COPY[this.config.settingsLanguage];
			this.picker = themeChoices(this.ui, this.theme.name, copy);
			if (!this.picker) this.ui.notify(copy.themeError, "error");
			this.rebuild();
			return;
		}
		this.config = handleSettingChange(this.tab, itemId, this.config);
		this.onChange(this.config);
		this.rebuild(itemId);
	}

	private finishTheme(apply = false): void {
		if (!this.picker) return;
		if (apply) {
			const name = this.picker.selected;
			const result = this.ui.getTheme(name) && this.ui.setTheme(name);
			if (!result?.success) {
				const message = result?.error ?? name;
				this.ui.notify(`${COPY[this.config.settingsLanguage].themeError}: ${sanitizeTerminalText(message)}`, "error");
				return;
			}
		} else if (this.picker.confirmation) {
			this.picker.confirmation = "";
			this.rebuild();
			return;
		}
		this.picker = undefined;
		this.themeSearch = undefined;
		this.themeSearchFocused = false;
		this.rebuild();
	}

	private switchTab(offset: number): void {
		const idx = TABS.indexOf(this.tab);
		this.tab = TABS[(idx + offset + TABS.length) % TABS.length]!;
		this.rebuild();
	}

	private addPreview(theme: Theme, copy: SettingsCopy, width: number): void {
		this.container.addChild(new Text(sectionLine(theme, copy.preview, Math.max(1, width - 2)), 0, 0));
		this.container.addChild(new Text(appearanceSample(theme, this.config, width), 1, 0));
	}

	private renderPicker(copy: SettingsCopy, width: number, rows: number): void {
		const picker = this.picker!;
		if (picker.searching && this.themeSearch && !picker.confirmation) {
			const theme = this.previewTheme();
			this.container.addChild(new Text(theme.bold(theme.fg("accent", copy.searchThemes)), 1, 0));
			this.container.addChild(new Text(theme.fg("dim", this.themeSearchFocused ? copy.searchHint : copy.themeHint), 1, 0));
			this.container.addChild(new Text(this.themeSearch.render(Math.max(1, width - 2)).join("\n"), 1, 0));
			const groups = picker.groups;
			if (picker.query && !groups.some((group) => group.items.length)) {
				this.container.addChild(new Text(theme.fg("warning", copy.noThemes), 1, 0));
			}
			const available = rows - this.container.render(width).length;
			this.selectList = new SectionedSettingsList(buildItems(groups), available, width, theme);
			this.selectList.selectItem(picker.selected);
			const preview = (item: SelectItem, confirm: boolean) => {
				picker.selected = item.value;
				picker.confirmation = confirm ? "cancel" : "";
				this.rebuild();
			};
			this.selectList.onSelectionChange = (item) => preview(item, false);
			this.selectList.onSelect = (item) => preview(item, true);
			this.selectList.onCancel = () => this.finishTheme();
			this.container.addChild(this.selectList);
			return;
		}
		const theme = this.previewTheme();
		const compact = rows < 10 || width < 32;
		const name = themeLabel(picker.selected);
		const title = picker.confirmation
			? fitThemeName(compact ? name : `${copy.apply} · ${name}`, width - 4)
			: truncateToWidth(copy.themeTitle, Math.max(1, width - 4), "");
		this.container.addChild(new Text(theme.bold(theme.fg("accent", title)), 1, 0));
		const showWarning = picker.confirmation && rows >= 8;
		if (showWarning) {
			this.container.addChild(new Text(theme.fg("warning", compact ? copy.shortWarning : copy.themeWarning), 1, 0));
		} else if (!compact) {
			this.container.addChild(new Text(theme.fg("dim", copy.themeHint), 1, 0));
		}
		if (rows - this.container.render(width).length >= 5) this.addPreview(theme, copy, width);
		const groups = picker.confirmation ? [{ items: [
			{ id: "apply", label: copy.apply, currentValue: "" },
			{ id: "cancel", label: copy.cancel, currentValue: "" },
		] }] : picker.groups;
		const available = rows - this.container.render(width).length;
		this.selectList = new SectionedSettingsList(buildItems(groups), available, width, theme);
		if (picker.confirmation) {
			this.selectList.selectItem(picker.confirmation);
			this.selectList.onSelectionChange = (item) => { picker.confirmation = item.value; };
			this.selectList.onSelect = (item) => this.finishTheme(item.value === "apply");
		} else {
			this.selectList.selectItem(picker.selected);
			// Pi's global theme and light/dark tracking stay untouched until confirmation.
			const preview = (item: SelectItem, confirm: boolean) => {
				picker.selected = item.value;
				picker.confirmation = confirm ? "cancel" : "";
				this.rebuild();
			};
			this.selectList.onSelectionChange = (item) => preview(item, false);
			this.selectList.onSelect = (item) => preview(item, true);
		}
		this.selectList.onCancel = () => this.finishTheme();
		this.container.addChild(this.selectList);
	}

	private rebuild(
		preferredItemId = this.selectedItemByTab[this.tab],
		width = this.layoutWidth ?? Math.min(80, this.tui.terminal.columns),
	): void {
		this.layoutWidth = width;
		this.layoutRows = this.tui.terminal.rows;
		const copy = COPY[this.config.settingsLanguage];
		this.container.clear();
		this.cachedLines = undefined;
		if (this.picker) {
			this.renderPicker(copy, width, this.layoutRows);
			return;
		}
		this.container.addChild(new Text(this.theme.bold(this.theme.fg("accent", copy.title)), 1, 0));

		const tabBar = TABS.map((tab) => {
			const active = tab === this.tab;
			const label = active ? `[${copy.tabs[tab]}]` : ` ${copy.tabs[tab]} `;
			return active ? this.theme.fg("accent", label) : this.theme.fg("dim", label);
		}).join(" ");
		this.container.addChild(new Text(tabBar, 1, 0));
		this.container.addChild(new Text(this.theme.fg("dim", copy.hint), 1, 0));

		const availableRows = this.layoutRows - this.container.render(width).length;
		const preview = this.tab === "icons" && availableRows >= 5;
		const groups = buildGroups(this.tab, this.config, copy, themeLabel(this.theme.name ?? ""));
		this.selectList = new SectionedSettingsList(buildItems(groups), availableRows - (preview ? 2 : 0), width, this.theme);
		this.selectList.selectItem(preferredItemId);
		this.selectedItemByTab[this.tab] = this.selectList.getSelectedItem()?.value;
		this.selectList.onSelectionChange = (item) => {
			this.selectedItemByTab[this.tab] = item.value;
		};
		this.selectList.onSelect = (item) => {
			this.applySetting(item.value);
		};
		this.selectList.onCancel = () => {
			this.onClose();
		};
		this.container.addChild(this.selectList);
		if (preview) this.addPreview(this.theme, copy, width);
	}

	handleInput(data: string): void {
		if (this.picker) {
			if (this.picker.searching && this.themeSearch && this.themeSearchFocused && !this.picker.confirmation) {
				const search = this.themeSearch;
				const before = search.getValue();
				search.handleInput(data);
				if (this.themeSearch !== search) {
					this.invalidate();
					return;
				}
				const after = search.getValue();
				if (after !== before) this.refreshThemeSearch(after);
				this.invalidate();
				return;
			}
			if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
				if (this.picker.confirmation) this.finishTheme();
				else if (this.picker.searching) this.exitThemeSearch();
				else this.finishTheme();
			}
			else if (data === "/" && !this.picker.confirmation) this.beginThemeSearch();
			else this.selectList.handleInput(data);
			this.invalidate();
			return;
		}
		if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
			this.switchTab(1);
			this.invalidate();
			return;
		}
		if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
			this.switchTab(-1);
			this.invalidate();
			return;
		}
		if (matchesKey(data, Key.escape) || matchesKey(data, "q")) {
			this.onClose();
			return;
		}
		if (matchesKey(data, Key.space) || data === " ") {
			const selected = this.selectList.getSelectedItem();
			if (selected) this.applySetting(selected.value);
		} else {
			this.selectList.handleInput?.(data);
		}
		this.invalidate();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const result = this.container.handleMouse(event);
		if (result?.handled && result.render !== false) this.invalidate();
		// Keep keyboard focus on SettingsUi so tab switching and close shortcuts
		// still run here after clicking a setting inside the nested Box.
		return result ? { handled: result.handled, render: result.render } : undefined;
	}

	render(width: number): readonly string[] {
		if (width !== this.layoutWidth || this.tui.terminal.rows !== this.layoutRows) {
			this.rebuild(undefined, width);
		}
		if (this.cachedLines) return this.cachedLines;
		this.cachedLines = this.container.render(width);
		return this.cachedLines;
	}

	invalidate(): void {
		this.cachedLines = undefined;
		this.container.invalidate();
	}
}

export function registerSettingsCommand(
	pi: ExtensionAPI,
	hooks: {
		getConfig: () => OpenTuiConfig;
		onConfigChanged: (config: OpenTuiConfig) => void;
		onOverlayClosed?: () => void;
	},
): void {
	pi.registerCommand("open-tui", {
		description: "Open the open-tui settings UI",
		handler: async (_args, ctx: ExtensionContext) => {
			if (!ctx.hasUI) return;
			await ctx.ui.custom<void>((tui: TUI, theme, _kb, done) => {
				const ui = new SettingsUi(
					tui,
					theme,
					hooks.getConfig(),
					(config) => hooks.onConfigChanged(config),
					() => done(undefined),
					ctx.ui,
				);
				return {
					capturesViewportInput: true,
					render: (w: number) => ui.render(w),
					invalidate: () => ui.invalidate(),
					handleInput: (data: string) => {
						ui.handleInput(data);
						tui.requestRender();
					},
					handleMouse: (event: TuiMouseEvent) => {
						const result = ui.handleMouse(event);
						if (result?.handled && result.render !== false) tui.requestRender();
						return result;
					},
				};
			}, { overlay: true });
			// Overlay is closed and focus is back on the editor. Deferred UI changes
			// (e.g. toggling the extension) run here, so pi core's focus restore
			// cannot strand the overlay without keyboard input.
			hooks.onOverlayClosed?.();
		},
	});
}
