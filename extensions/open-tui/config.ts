import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { IconMode } from "./icons.ts";

export const CWD_FORMATS = ["auto", "basename", "full"] as const;
export type CwdFormat = (typeof CWD_FORMATS)[number];
export const CURSOR_STYLES = ["block", "bar", "barBlink", "underline", "underlineBlink"] as const;
export type CursorStyle = (typeof CURSOR_STYLES)[number];
export const TOOL_VIEW_MODES = ["native", "compact", "minimal"] as const;
export type ToolViewMode = (typeof TOOL_VIEW_MODES)[number];

export type SettingsLanguage = "en" | "zh";
export type ThinkingPeekLines = 0 | 1 | 2;

export type { IconMode } from "./icons.ts";

export interface FooterSegments {
	cwd: boolean;
	hostname: boolean;
	sessionName: boolean;
	gitBranch: boolean;
	gitStatus: boolean;
	gitCommit: boolean;
	runtime: boolean;
	context: boolean;
	/** Context progress bar and its icon; off keeps the percentage and token usage. */
	contextBar: boolean;
	tokens: boolean;
	cost: boolean;
	liveTps: boolean;
	extensionSegments: boolean;
	extensionStatuses: boolean;
	extensionStatusesInMainRow: boolean;
	capitalizeProviderName: boolean;
	nerdIconSpacing: boolean;
}

export interface TelemetryConfig {
	enabled: boolean;
	tps: boolean;
	ttft: boolean;
	duration: boolean;
	tokens: boolean;
	stalls: boolean;
	cost: boolean;
}

export interface ThinkingPeekConfig {
	lines: ThinkingPeekLines;
}

export interface ToolViewConfig {
	mode: ToolViewMode;
	/** In compact and minimal modes, also collapse tools that are not Pi's own built-ins. */
	extensionTools: boolean;
	/** Tool names that always keep their native rendering. */
	exclude: string[];
}

export interface OpenTuiConfig {
	enabled: boolean;
	/** Override Pi's header with the open-tui header. When false, the header slot is left to Pi or another extension. */
	header: boolean;
	inlineFooter: boolean;
	/** Clickable `Copy` labels on code blocks, user messages, and nonempty editor drafts (fullscreen mode only). */
	copyButtons: boolean;
	settingsLanguage: SettingsLanguage;
	cursorStyle: CursorStyle;
	icons: {
		mode: IconMode;
	};
	footerCwdFormat: CwdFormat;
	footerSegments: FooterSegments;
	telemetry: TelemetryConfig;
	thinkingPeek: ThinkingPeekConfig;
	toolView: ToolViewConfig;
}

export const DEFAULT_CONFIG: OpenTuiConfig = {
	enabled: true,
	header: true,
	inlineFooter: false,
	copyButtons: true,
	settingsLanguage: "en",
	cursorStyle: "block",
	icons: {
		mode: "auto",
	},
	footerCwdFormat: "auto",
	footerSegments: {
		cwd: true,
		hostname: false,
		sessionName: false,
		gitBranch: true,
		gitStatus: true,
		gitCommit: false,
		runtime: true,
		context: true,
		contextBar: true,
		tokens: true,
		cost: true,
		liveTps: true,
		extensionSegments: true,
		extensionStatuses: true,
		extensionStatusesInMainRow: false,
		capitalizeProviderName: true,
		nerdIconSpacing: false,
	},
	telemetry: {
		enabled: true,
		tps: true,
		ttft: true,
		duration: true,
		tokens: true,
		stalls: true,
		cost: true,
	},
	thinkingPeek: {
		lines: 1,
	},
	toolView: {
		mode: "native",
		extensionTools: false,
		exclude: [],
	},
};

export function getConfigPath(): string {
	const agentDir = getAgentDir();
	return join(agentDir, "open-tui.json");
}

function normalizeThinkingPeekLines(value: unknown): ThinkingPeekLines {
	return value === 0 || value === 1 || value === 2 ? value : DEFAULT_CONFIG.thinkingPeek.lines;
}

function normalizeToolView(value: unknown): ToolViewConfig {
	const source = typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Partial<Record<keyof ToolViewConfig, unknown>>)
		: {};
	return {
		mode: source.mode === "compact" || source.mode === "minimal" ? source.mode : DEFAULT_CONFIG.toolView.mode,
		extensionTools: source.extensionTools === true,
		exclude: Array.isArray(source.exclude) ? source.exclude.filter((name): name is string => typeof name === "string") : [],
	};
}

const ICON_MODES: IconMode[] = ["auto", "nerd", "unicode", "ascii"];

// Non-boolean flags (e.g. "false" strings) fall back to defaults instead of reading as truthy.
function normalizeFlags<T extends object>(value: unknown, defaults: T): T {
	const source = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
	const result: Record<string, unknown> = { ...source };
	for (const [key, fallback] of Object.entries(defaults)) {
		if (typeof result[key] !== "boolean") result[key] = fallback;
	}
	return result as T;
}

function deepMerge<T>(base: T, override: unknown): T {
	if (typeof base !== "object" || base === null || Array.isArray(base)) {
		return (override as T) ?? base;
	}
	if (typeof override !== "object" || override === null || Array.isArray(override)) {
		return base;
	}
	const result = { ...(base as Record<string, unknown>) };
	const overrideRec = override as Record<string, unknown>;
	for (const key of Object.keys(overrideRec)) {
		const baseVal = (base as Record<string, unknown>)[key];
		const overVal = overrideRec[key];
		if (typeof baseVal === "object" && baseVal !== null && !Array.isArray(baseVal)
			&& typeof overVal === "object" && overVal !== null && !Array.isArray(overVal)) {
			result[key] = deepMerge(baseVal, overVal);
		} else if (overVal !== undefined) {
			result[key] = overVal;
		}
	}
	return result as T;
}

export function ensureConfigExists(): void {
	const path = getConfigPath();
	if (existsSync(path)) return;
	try {
		const agentDir = getAgentDir();
		if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });
		writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
	} catch {
		// ponytail: silent fallback — config creation is best-effort
	}
}

// Set while the running session uses defaults because the file failed to load.
let loadFailed = false;

// Some Windows editors start the file with a byte order mark; an empty file has no overrides.
function readConfigFile(path: string): unknown {
	const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
	return raw.trim() ? JSON.parse(raw) : {};
}

export function loadConfig(notify?: (msg: string, level: "warning" | "info") => void): OpenTuiConfig {
	const path = getConfigPath();
	loadFailed = false;
	if (!existsSync(path)) {
		ensureConfigExists();
		return structuredClone(DEFAULT_CONFIG);
	}

	try {
		const config = deepMerge(DEFAULT_CONFIG, readConfigFile(path));
		if (typeof config.enabled !== "boolean") {
			config.enabled = DEFAULT_CONFIG.enabled;
		}
		if (typeof config.header !== "boolean") {
			config.header = DEFAULT_CONFIG.header;
		}
		if (typeof config.inlineFooter !== "boolean") {
			config.inlineFooter = DEFAULT_CONFIG.inlineFooter;
		}
		if (typeof config.copyButtons !== "boolean") {
			config.copyButtons = DEFAULT_CONFIG.copyButtons;
		}
		if (!CWD_FORMATS.includes(config.footerCwdFormat)) {
			config.footerCwdFormat = DEFAULT_CONFIG.footerCwdFormat;
		}
		config.footerSegments = normalizeFlags(config.footerSegments, DEFAULT_CONFIG.footerSegments);
		config.telemetry = normalizeFlags(config.telemetry, DEFAULT_CONFIG.telemetry);
		if (typeof config.icons !== "object" || config.icons === null || !ICON_MODES.includes(config.icons.mode)) {
			config.icons = structuredClone(DEFAULT_CONFIG.icons);
		}
		if (config.settingsLanguage !== "en" && config.settingsLanguage !== "zh") {
			config.settingsLanguage = DEFAULT_CONFIG.settingsLanguage;
		}
		if (!CURSOR_STYLES.includes(config.cursorStyle)) {
			config.cursorStyle = DEFAULT_CONFIG.cursorStyle;
		}
		if (typeof config.thinkingPeek !== "object" || config.thinkingPeek === null || Array.isArray(config.thinkingPeek)) {
			config.thinkingPeek = structuredClone(DEFAULT_CONFIG.thinkingPeek);
		} else {
			config.thinkingPeek.lines = normalizeThinkingPeekLines(config.thinkingPeek.lines);
		}
		config.toolView = normalizeToolView(config.toolView);
		return config;
	} catch (err) {
		loadFailed = true;
		notify?.(`open-tui config parse error: ${err instanceof Error ? err.message : String(err)}`, "warning");
		return structuredClone(DEFAULT_CONFIG);
	}
}

/** True when saving would replace a file whose settings could not be read. */
export function isConfigUnreadable(): boolean {
	const path = getConfigPath();
	if (!existsSync(path)) return false;
	if (loadFailed) return true;
	try {
		readConfigFile(path);
		return false;
	} catch {
		return true;
	}
}

export function saveConfig(config: OpenTuiConfig): boolean {
	if (isConfigUnreadable()) return false;
	const path = getConfigPath();
	try {
		const agentDir = getAgentDir();
		if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });
		writeFileSync(path, JSON.stringify(config, null, 2) + "\n", "utf8");
		loadFailed = false;
		return true;
	} catch {
		return false;
	}
}
