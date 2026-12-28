import path, { isAbsolute, relative, resolve, sep } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

export { truncateToWidth, visibleWidth };

// Shared grammar for 7-bit and 8-bit ANSI escape sequences:
// CSI, string-terminated DCS/SOS/PM/APC and OSC, plus nF and 2-byte ESC forms
// (e.g. RIS \x1bc, DECSC \x1b7, charset \x1b(B). Bare \x1b[ is excluded from the
// final branch so nested CSI reconstructions collapse cleanly across passes.
const TERMINAL_ESCAPE_SEQUENCE_SOURCE = [
	String.raw`(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]`,
	String.raw`(?:\x1bP|\x90|\x1bX|\x98|\x1b\^|\x9e)[\s\S]*?(?:\x1b\\|\x9c|$)`,
	String.raw`(?:\x1b\]|\x9d|\x1b_|\x9f)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)`,
	String.raw`\x1b(?:[ -/]+[0-~]|[0-Z\\-~])`,
].join("|");
const TERMINAL_ESCAPE_SEQUENCE = new RegExp(TERMINAL_ESCAPE_SEQUENCE_SOURCE, "g");
const HAS_ESCAPE_OR_C1 = /[\x1b\x80-\x9f]/;
const ORPHAN_ESCAPE_OR_C1 = /[\x1b\x80-\x9f]/g;
const TERMINAL_CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]/g;
const MAX_STRIP_PASSES = 16;

export function stripAnsi(text: string): string {
	if (!HAS_ESCAPE_OR_C1.test(text)) return text;
	let current = text;
	for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
		const next = current.replace(TERMINAL_ESCAPE_SEQUENCE, "");
		if (next === current) break;
		current = next;
	}
	return current.replace(ORPHAN_ESCAPE_OR_C1, "");
}

/** Strip escape sequences and C0/DEL/C1/annotation controls while preserving normal spaces. */
export function sanitizeTerminalText(text: string): string {
	return stripAnsi(text).replace(TERMINAL_CONTROL_CHARS, "");
}

export function formatCwd(cwd: string): string {
	const home = process.env.HOME || process.env.USERPROFILE;
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const insideHome =
		rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!insideHome) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

export function basenamePath(value: string, pathStyle = path): string {
	return pathStyle.basename(value) || pathStyle.parse(value).root || value;
}

function truncatePlainText(text: string, maxLen: number): string {
	// pi-tui can add SGR resets around the ellipsis even for plain input.
	return stripAnsi(truncateToWidth(text, Math.max(0, maxLen), "..."));
}

/** Truncate branch names from the end so prefixes like `fix/` stay visible. */
export function truncateBranch(branch: string, maxLen: number): string {
	return truncatePlainText(sanitizeTerminalText(branch), maxLen);
}

export function truncatePath(value: string, maxLen: number, pathStyle = path): string {
	const sanitized = sanitizeTerminalText(value);
	// `maxLen` is a terminal-column budget, so every comparison here must use
	// display width. Comparing String.length let wide (CJK) paths stay wider than
	// the budget: for a basename of 4 characters but 8 columns, `truncatePath`
	// returned it unchanged, so fitSegmentsByPriority's `while (totalW() > maxW)`
	// loop never made progress and livelocked the renderer at 100% CPU.
	if (visibleWidth(sanitized) <= maxLen) return sanitized;
	if (maxLen <= 3) return "...".slice(0, Math.max(0, maxLen));
	const sepChar = pathStyle.sep === "/" || sanitized.includes("/") ? "/" : "\\";
	const root = pathStyle.parse(sanitized).root;
	const parts = sanitized.slice(root.length).split(pathStyle.sep === "/" ? /\// : /[\\/]/).filter(Boolean);
	if (parts.length <= 1) return truncatePlainText(sanitized, maxLen);
	// Keep first segment (e.g. ~) and as many trailing segments as fit.
	const head = root || `${parts.shift()!}${sepChar}`;
	const prefix = `${head}...${sepChar}`;
	const tailBudget = maxLen - visibleWidth(prefix);
	if (tailBudget <= 3) return truncatePlainText(sanitized, maxLen);
	const tail: string[] = [];
	let tailLen = 0;
	for (let i = parts.length - 1; i >= 0; i--) {
		const seg = parts[i]!;
		const nextLen = tailLen + visibleWidth(seg) + (tail.length > 0 ? 1 : 0);
		if (nextLen > tailBudget) break;
		tail.unshift(seg);
		tailLen = nextLen;
	}
	return prefix + (tail.length > 0 ? tail.join(sepChar) : truncatePlainText(parts.at(-1)!, tailBudget));
}

export function finiteOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function fmtTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (n < 10_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	return `${Math.round(n / 1_000_000)}M`;
}

export function formatInputBreakdown(uncached: number, cacheRead: number): string {
	const total = fmtTokens(uncached + cacheRead);
	return cacheRead > 0
		? `${total} (U ${fmtTokens(uncached)} + R ${fmtTokens(cacheRead)})`
		: total;
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const s = totalSeconds % 60;
	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) return `${totalMinutes}m ${s}s`;
	const m = totalMinutes % 60;
	const h = Math.floor(totalMinutes / 60);
	return `${h}h ${m}m ${s}s`;
}

export function formatModelLabel(model: { provider?: string; id?: string } | null | undefined): string {
	if (!model?.id) return "no-model";
	return model.provider ? `${model.provider}/${model.id}` : model.id;
}

export function formatProviderLabel(provider: string | undefined, capitalize: boolean): string {
	if (!provider) return "Unknown";
	return capitalize ? provider.charAt(0).toUpperCase() + provider.slice(1) : provider;
}

export function alignRight(left: string, right: string, width: number, theme: Theme): string {
	const rightW = visibleWidth(right);
	if (rightW > width) {
		right = truncateToWidth(right, width, theme.fg("dim", "..."));
	}
	const leftW = visibleWidth(left);
	const rightW2 = visibleWidth(right);
	const pad = width - leftW - rightW2;
	if (pad >= 1) {
		return left + " ".repeat(pad) + right;
	}
	const availableForLeft = Math.max(0, width - rightW2 - 1);
	const truncatedLeft =
		availableForLeft > 0 ? truncateToWidth(left, availableForLeft, theme.fg("dim", "...")) : "";
	return truncatedLeft ? truncatedLeft + " " + right : right;
}

export type PrioritizedSegment = {
	text: string;
	priority: number;
	/** Compact form swapped in before any segment is truncated or dropped. */
	compactText?: string;
	/** Segment-aware truncation replacing the generic truncateToWidth. */
	truncate?: (text: string, maxWidth: number, ellipsis: string) => string;
};

export interface SegmentFitOptions {
	/** Gap between adjacent surviving segments, using their original indices. */
	gapWidth?: (previousIndex: number, nextIndex: number) => number;
	/** Keep existing callers' compact order unless the row opts into priorities. */
	compactOrder?: "input" | "priority";
}

/**
 * Pack segments into maxWidth: compact segments first, then shrink/drop the
 * lowest-priority segments (higher priority = survives longer). Returns one
 * text per input segment, preserving positions with empty strings for dropped items.
 */
export function fitSegmentsByPriority(
	segs: readonly PrioritizedSegment[],
	maxW: number,
	ellipsis = "...",
	options: SegmentFitOptions = {},
): string[] {
	const items = segs.map((s, index) => ({
		index,
		text: s.text,
		compactText: s.compactText,
		priority: s.priority,
		truncate: s.truncate,
		w: visibleWidth(s.text),
	}));
	const gapWidth = options.gapWidth;
	const measure = () => {
		let total = 0;
		let prevIndex = -1;
		let worst = -1;
		for (let i = 0; i < items.length; i++) {
			const item = items[i]!;
			if (item.text === "") continue;
			if (prevIndex !== -1) total += gapWidth ? gapWidth(prevIndex, item.index) : 1;
			total += item.w;
			prevIndex = item.index;
			if (worst === -1 || item.priority < items[worst]!.priority) worst = i;
		}
		return { total, worst };
	};
	// Compact (e.g. cwd -> basename) before sacrificing any segment content.
	let { total: nowTotal, worst } = measure();
	if (nowTotal > maxW) {
		const compactItems = options.compactOrder === "priority"
			? [...items].sort((a, b) => a.priority - b.priority || a.index - b.index)
			: items;
		for (const item of compactItems) {
			if (!item.compactText) continue;
			const compactW = visibleWidth(item.compactText);
			if (compactW >= item.w) continue;
			item.text = item.compactText;
			nowTotal -= item.w - compactW;
			item.w = compactW;
			if (nowTotal <= maxW) break;
		}
		({ total: nowTotal, worst } = measure());
	}
	// A segment whose `truncate` cannot actually shrink would otherwise spin here
	// forever and block the render timer. Require each pass to make progress, and
	// drop the worst segment when it does not, so layout always terminates.
	const ellipsisW = visibleWidth(ellipsis);
	let lastTotal = Infinity;
	while (nowTotal > maxW && worst !== -1) {
		const target = items[worst]!;
		if (nowTotal >= lastTotal) {
			target.text = "";
			target.w = 0;
		} else {
			lastTotal = nowTotal;
			const avail = maxW - (nowTotal - target.w);
			if (avail <= ellipsisW) {
				target.text = "";
				target.w = 0;
			} else if (avail < target.w) {
				target.text = target.truncate
					? target.truncate(target.text, avail, ellipsis)
					: truncateToWidth(target.text, avail, ellipsis);
				target.w = visibleWidth(target.text);
			} else {
				break;
			}
		}
		({ total: nowTotal, worst } = measure());
	}
	return items.map((it) => it.text);
}

export function stressColor(value: number, warn = 70, danger = 90): ThemeColor {
	if (value >= danger) return "error";
	if (value >= warn) return "warning";
	return "accent";
}

export function cacheHitColor(value: number): ThemeColor {
	if (value < 30) return "error";
	if (value < 70) return "warning";
	return "success";
}

export function providerColor(provider: string): ThemeColor {
	switch (provider.toLowerCase()) {
		case "anthropic":
			return "accent";
		case "openai":
		case "openai-codex":
			return "success";
		case "google":
		case "google-vertex":
			return "warning";
		case "amazon-bedrock":
			return "thinkingHigh";
		case "github-copilot":
			return "mdLink";
		case "deepseek":
			return "thinkingLow";
		case "xai":
		case "groq":
			return "error";
		default:
			return "muted";
	}
}

export function effortColor(level: ThinkingLevel | string | undefined): ThemeColor {
	switch (level) {
		case "off":
			return "thinkingOff";
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingOff";
	}
}

export function isEditorBorderLine(line: string): boolean {
	if (typeof line !== "string") return false;
	const plain = stripAnsi(line);
	if (/^─+$/.test(plain)) return true;
	if (/^─*\s*[↑↓]\s+\d+\s+more\s*─*$/.test(plain)) return true;
	return false;
}

export function findBottomBorderIndex(lines: readonly string[]): number {
	for (let i = lines.length - 1; i >= 1; i--) {
		const line = lines[i];
		if (line !== undefined && isEditorBorderLine(line)) return i;
	}
	return Math.max(0, lines.length - 1);
}

export function padRight(text: string, width: number, ellipsis = ""): string {
	const clipped = truncateToWidth(text, width, ellipsis);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export function center(text: string, width: number): string {
	if (width <= 0) return "";
	const w = visibleWidth(text);
	if (w >= width) return truncateToWidth(text, width, "...");
	return `${" ".repeat(Math.floor((width - w) / 2))}${text}`;
}

export function sanitizeStatus(text: string): string {
	return stripAnsi(text)
		.replace(TERMINAL_CONTROL_CHARS, " ")
		.replace(/ +/g, " ")
		.trim();
}

// One status token is an SGR sequence, another escape sequence, or one control
// character. SGR carries colours. Everything else moves the cursor or rewrites
// the terminal, so it must never reach the footer row.
const STATUS_TOKEN = new RegExp(`${TERMINAL_ESCAPE_SEQUENCE_SOURCE}|${TERMINAL_CONTROL_CHARS.source}`, "g");
const SGR_TOKEN = /^(?:\x1b\[|\x9b)[0-9;:]*m$/;
const SGR_SEQUENCE = /(?:\x1b\[|\x9b)[0-9;:]*m/;

/** Keep SGR from trusted renderers, removing other terminal controls without changing spacing. */
export function stripNonSgrControls(text: string, replacement = ""): string {
	return text.replace(STATUS_TOKEN, (token) => {
		if (!SGR_TOKEN.test(token)) return replacement;
		// Normalize 8-bit C1 CSI (0x9B) SGR to 7-bit ESC [ so pi-tui's
		// visibleWidth and truncateToWidth measure and slice styles safely.
		return token.startsWith("\x9b") ? `\x1b[${token.slice(1)}` : token;
	});
}

/**
 * Sanitize a status text the same way {@link sanitizeStatus} does, but keep the
 * SGR sequences the extension set. Extensions colour their own status text with
 * `ctx.ui.theme.fg()`. Stripping those codes renders every status grey.
 */
export function sanitizeStatusPreservingStyles(text: string): string {
	return stripNonSgrControls(text, " ").replace(/ {2,}/g, " ").trim();
}

/** True when the text carries SGR colour or style sequences. */
export function hasAnsiStyles(text: string): boolean {
	return SGR_SEQUENCE.test(text);
}

export function formatThinkingLabel(level: string): string {
	if (level === "off") return "thinking off";
	return `${level} effort`;
}

export const PI_BUILTIN_SLASH_COMMAND_NAMES = [
	"settings",
	"model",
	"scoped-models",
	"export",
	"import",
	"share",
	"copy",
	"name",
	"session",
	"changelog",
	"hotkeys",
	"fork",
	"clone",
	"tree",
	"trust",
	"login",
	"logout",
	"new",
	"compact",
	"resume",
	"reload",
	"quit",
] as const;

export function collectPiCommandNames(sessionCommands: readonly { name: string }[]): string[] {
	const names = new Set<string>(PI_BUILTIN_SLASH_COMMAND_NAMES);
	for (const command of sessionCommands) {
		if (command.name) names.add(command.name);
	}
	return [...names];
}

export function pickSlashCommandTips(
	availableNames: readonly string[],
	options: {
		fixed?: readonly string[];
		count?: number;
		exclude?: readonly string[];
		random?: () => number;
	} = {},
): string[] {
	const fixed = [...(options.fixed ?? [])];
	const count = options.count ?? 3;
	const exclude = new Set<string>([...(options.exclude ?? []), ...fixed]);
	const random = options.random ?? Math.random;

	const pool = [...new Set(availableNames.map((n) => n.trim()).filter(Boolean))].filter(
		(name) => !exclude.has(name),
	);

	for (let i = pool.length - 1; i > 0; i--) {
		const j = Math.floor(random() * (i + 1));
		const tmp = pool[i]!;
		pool[i] = pool[j]!;
		pool[j] = tmp;
	}

	const picked = pool.slice(0, Math.max(0, count));
	return [...fixed, ...picked].map((name) => (name.startsWith("/") ? name : `/${name}`));
}

export function patchMethod<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
	const had = Object.prototype.hasOwnProperty.call(target, key);
	const original = target[key];
	target[key] = value;
	return () => {
		// Another extension may have wrapped ours; leave its wrapper in place then.
		if (target[key] !== value) return;
		if (had) target[key] = original;
		else Reflect.deleteProperty(target, key);
	};
}

export const MIN_LEFT_WIDTH = 28;
export const MIN_TIPS_WIDTH = 16;
export const MAX_TIPS_WIDTH = 28;
const COLUMN_GAP = 3;

export function headerColumnWidths(
	innerWidth: number,
	minTipsWidth = MIN_TIPS_WIDTH,
	maxTipsWidth = MAX_TIPS_WIDTH,
	minLeftWidth = MIN_LEFT_WIDTH,
): { leftWidth: number; rightWidth: number; useTips: boolean } {
	if (innerWidth <= 0) {
		return { leftWidth: 0, rightWidth: 0, useTips: false };
	}

	const gap = COLUMN_GAP;
	if (innerWidth < minLeftWidth + gap + minTipsWidth) {
		return { leftWidth: innerWidth, rightWidth: 0, useTips: false };
	}

	let rightWidth = Math.min(maxTipsWidth, Math.max(minTipsWidth, Math.round(innerWidth * 0.28)));
	let leftWidth = innerWidth - gap - rightWidth;

	if (leftWidth < minLeftWidth) {
		leftWidth = minLeftWidth;
		rightWidth = innerWidth - gap - leftWidth;
	}

	if (leftWidth <= rightWidth) {
		leftWidth = Math.ceil((innerWidth - gap) * 0.65);
		rightWidth = innerWidth - gap - leftWidth;
	}

	if (rightWidth < minTipsWidth || leftWidth < minLeftWidth) {
		return { leftWidth: innerWidth, rightWidth: 0, useTips: false };
	}

	return { leftWidth, rightWidth, useTips: true };
}
