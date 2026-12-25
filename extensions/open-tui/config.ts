import {
	accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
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

export type MessageFrameMode = "each" | "group" | "final-only";
export const MESSAGE_FRAME_MODES: MessageFrameMode[] = ["each", "group", "final-only"];

export interface MessageFrameConfig {
	/** Frame assistant messages: muted while narration continues into tool work, green for the reply that ends the turn. */
	enabled: boolean;
	/** each frames every message, group combines intermediate work into one box, final-only frames just the reply. */
	mode: MessageFrameMode;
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
	messageFrame: MessageFrameConfig;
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
	messageFrame: {
		enabled: false,
		mode: "each",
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
function normalizeMessageFrame(value: unknown): MessageFrameConfig {
	const source = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Partial<MessageFrameConfig> : {};
	return {
		enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CONFIG.messageFrame.enabled,
		mode: MESSAGE_FRAME_MODES.includes(source.mode as MessageFrameMode) ? source.mode as MessageFrameMode : DEFAULT_CONFIG.messageFrame.mode,
	};
}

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

function createDefaultConfig(path: string): "created" | "exists" | "error" {
	try {
		mkdirSync(dirname(path), { recursive: true });
	} catch {
		return "error";
	}
	try {
		writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
		return "created";
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
		if ((err as NodeJS.ErrnoException).syscall !== "open") {
			try { unlinkSync(path); } catch { /* best effort */ }
		}
		return "error";
	}
}

export function ensureConfigExists(): void {
	createDefaultConfig(getConfigPath());
}

// Protect a repaired file until its settings have been loaded.
let unreadablePath: string | undefined;
let tmpSeq = 0;

// Some Windows editors start the file with a byte order mark; an empty file has no overrides.
function readConfigFile(path: string): unknown {
	const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
	if (!raw.trim()) return {};
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected a JSON object");
	}
	return parsed;
}

export function loadConfig(notify?: (msg: string, level: "warning" | "info") => void): OpenTuiConfig {
	const path = getConfigPath();
	if (unreadablePath === path) unreadablePath = undefined;
	for (let attempt = 0; ; attempt++) {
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
			config.messageFrame = normalizeMessageFrame(config.messageFrame);
			return config;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				try {
					if (!lstatSync(path, { throwIfNoEntry: false })) {
						if (attempt === 0 && createDefaultConfig(path) === "exists") continue;
						return structuredClone(DEFAULT_CONFIG);
					}
				} catch { /* Report the original read failure. */ }
			}
			unreadablePath = path;
			notify?.(`open-tui config load error: ${err instanceof Error ? err.message : String(err)}`, "warning");
			return structuredClone(DEFAULT_CONFIG);
		}
	}
}

export function trySaveConfig(config: OpenTuiConfig): "saved" | "unreadable" | "error" {
	const path = getConfigPath();
	let target = path;
	let mode: number | undefined;
	try {
		let stat = lstatSync(path, { throwIfNoEntry: false });
		if (stat?.isSymbolicLink()) {
			target = realpathSync(path);
			stat = statSync(target);
		}
		if (stat) {
			if (unreadablePath === path) return "unreadable";
			readConfigFile(target);
			mode = stat.mode & 0o777;
		}
	} catch {
		return "unreadable";
	}

	let output: string | undefined;
	try {
		if (mode === undefined) mkdirSync(dirname(path), { recursive: true });
		else accessSync(target, constants.W_OK);
		const contents = JSON.stringify(config, null, 2) + "\n";
		output = mode === undefined ? path : join(dirname(target), `.open-tui.${process.pid}.${++tmpSeq}.tmp`);
		writeFileSync(output, contents, { flag: "wx", mode: mode ?? 0o600 });
		if (mode !== undefined) {
			// Creation applies the process umask even with an explicit mode.
			if (process.platform !== "win32") chmodSync(output, mode);
			renameSync(output, target);
		}
		if (unreadablePath === path) unreadablePath = undefined;
		return "saved";
	} catch (err) {
		// A failed exclusive open may refer to someone else's file.
		if (output && (err as NodeJS.ErrnoException).syscall !== "open") {
			try { unlinkSync(output); } catch { /* best effort */ }
		}
		return "error";
	}
}

export function saveConfig(config: OpenTuiConfig): boolean {
	return trySaveConfig(config) === "saved";
}
