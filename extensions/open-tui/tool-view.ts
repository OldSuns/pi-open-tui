import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionAPI, SourceInfo, Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Box, type Component, getCapabilities, getImageDimensions, imageFallback, Spacer, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ToolViewConfig } from "./config.ts";
import type { IconGlyphs } from "./icons.ts";
import { codeLines, prepareToolPreview } from "./tool-preview.ts";
import { sanitizeStatus, sanitizeTerminalText, stripAnsi } from "./utils.ts";

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];
type Args = Record<string, unknown>;

const TOOL_LABELS: Record<string, string> = {
	read: "Read",
	bash: "Bash",
	powershell: "PowerShell",
	edit: "Edit",
	write: "Write",
	grep: "Grep",
	find: "Find",
	ls: "LS",
	codemode: "Codemode",
	tool_search: "Tool Search",
};
export const LIVE_TAIL_LINES = 3;
/** Arguments that best identify a call to a tool this view knows nothing else about. */
const GENERIC_DETAIL_KEYS = ["command", "query", "sql", "pattern", "prompt", "task", "url", "path", "file_path"];
const GENERIC_DETAIL_ARGS = 3;
const GENERIC_DETAIL_VALUE_CHARS = 80;
const FFF_TOOLS = new Map<string, "grep" | "find">([
	["ffgrep", "grep"], ["grep", "grep"],
	["fffind", "find"], ["find", "find"],
	["fff-multi-grep", "grep"], ["multi_grep", "grep"],
]);

/** Per-row slots: Pi's native renderers keep their own state and components here. */
interface RowState {
	nativeState: Record<string, unknown>;
	nativeCall?: Component;
	nativeResult?: Component;
	callCard?: Box;
	callCardBottom?: Spacer;
	resultCard?: Box;
	hasResult?: boolean;
	startedAt?: number;
	endedAt?: number;
	pulse?: ReturnType<typeof setInterval>;
	pulseBright?: boolean;
	preview?: {
		source: string;
		path: string;
		colors: Theme["colors"];
		render: ReturnType<typeof prepareToolPreview>;
	};
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

/**
 * Streaming shell output arrives raw: drop escape sequences and control characters as Pi does,
 * and keep only the text after a lone `\r` so progress bars show their latest frame.
 */
function cleanOutput(text: string): string {
	return stripAnsi(text).split("\n").map(cleanLine).join("\n");
}

function cleanLine(line: string): string {
	let end = line.length;
	while (end > 0 && line.charCodeAt(end - 1) === 0x0d) end--;
	const start = end ? line.lastIndexOf("\r", end - 1) + 1 : 0;
	return line.slice(start, end).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, "");
}

export function textOutput(result: ToolResult): string {
	return result.content.map((block) => (block?.type === "text" ? cleanOutput(str(block.text)) : "")).join("\n");
}

const NOTICE_SIZE = String.raw`\d+(?:\.\d+)?(?:B|KB|MB)`;
const BYTE_LIMIT_NOTICE = `${NOTICE_SIZE} limit reached`;
const GREP_LINES_NOTICE = String.raw`Some lines truncated to \d+ chars\. Use read tool to see full lines`;
const SHOWN_LINES_NOTICE = String.raw`Showing lines \d+-\d+ of \d+(?: \(${NOTICE_SIZE} limit\))?`;
// Pi 1.2–1.4 appends these tool-specific notices, not arbitrary bracketed output.
const TOOL_NOTICES: Record<string, RegExp> = {
	read: new RegExp(String.raw`^(?:${SHOWN_LINES_NOTICE}\. Use offset=\d+ to continue\.|\d+ more lines in file\. Use offset=\d+ to continue\.)$`),
	bash: new RegExp(String.raw`^(?:${SHOWN_LINES_NOTICE}|Showing last ${NOTICE_SIZE} of line \d+ \(line is ${NOTICE_SIZE}\))\. Full output: [^\n]+$`),
	grep: new RegExp(String.raw`^(?:\d+ matches limit reached\. Use limit=\d+ for more, or refine pattern(?:\. ${BYTE_LIMIT_NOTICE})?(?:\. ${GREP_LINES_NOTICE})?|${BYTE_LIMIT_NOTICE}(?:\. ${GREP_LINES_NOTICE})?|${GREP_LINES_NOTICE})$`),
	find: new RegExp(String.raw`^(?:\d+ results limit reached(?:\. Use limit=\d+ for more, or refine pattern)?(?:\. ${BYTE_LIMIT_NOTICE})?|${BYTE_LIMIT_NOTICE})$`),
	ls: new RegExp(String.raw`^(?:\d+ entries limit reached\. Use limit=\d+ for more(?:\. ${BYTE_LIMIT_NOTICE})?|${BYTE_LIMIT_NOTICE})$`),
};

/** Drop only a recognized notice for this tool, preserving bracketed content and errors. */
export function stripNotice(toolName: string, text: string): string {
	const notice = /\n\n\[([^\n]+)\]\s*$/.exec(text);
	if (notice && TOOL_NOTICES[toolName === "powershell" ? "bash" : toolName]?.test(notice[1]!)) {
		text = text.slice(0, notice.index);
	}
	let end = text.length;
	while (end > 0 && text.charCodeAt(end - 1) === 0x0a) end--;
	return text.slice(0, end);
}

function countLines(text: string): number {
	return text ? text.split("\n").length : 0;
}

function writtenLineCount(content: string): number {
	if (!content) return 0;
	return content.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
}

export function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

/** First command line, with a `… (+N lines)` hint for multi-line commands. */
export function firstLine(text: string): string {
	const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
	const head = lines[0] ?? "";
	return lines.length > 1 ? `${head} … (+${lines.length - 1} lines)` : head;
}

export function tailLines(text: string, count: number): string[] {
	return tailResultLines({ content: [{ type: "text", text }], details: undefined }, count);
}

// Only DCS/SOS/PM/OSC/APC (7-bit or 8-bit) can cross newlines in stripAnsi,
// directly or after stripping an immediately following nested escape sequence.
const MULTILINE_ESCAPE_RISK = /[\x90\x98\x9d\x9e\x9f]|\x1b[PX^\]_\x1b\x90\x98\x9b\x9d\x9e\x9f]/;

/** Blocks are cleaned independently in textOutput. Clean only the rows needed for the live preview. */
export function tailResultLines(result: ToolResult, count: number): string[] {
	if (!Number.isSafeInteger(count) || count <= 0) {
		return textOutput(result).split("\n").filter((line) => line.trim()).slice(-count);
	}
	const lines: string[] = [];
	for (let i = result.content.length - 1; i >= 0 && lines.length < count; i--) {
		const block = result.content[i];
		if (block?.type !== "text") continue;
		const text = str(block.text);
		if (!text) continue;
		if (MULTILINE_ESCAPE_RISK.test(text)) {
			const cleaned = cleanOutput(text).split("\n");
			for (let j = cleaned.length - 1; j >= 0 && lines.length < count; j--) {
				const line = cleaned[j]!;
				if (line.trim()) lines.push(line);
			}
			continue;
		}
		for (let end = text.length; end > 0 && lines.length < count;) {
			const start = text.lastIndexOf("\n", end - 1) + 1;
			const line = cleanLine(stripAnsi(text.slice(start, end)));
			end = start - 1;
			if (line.trim()) lines.push(line);
		}
	}
	return lines.reverse();
}

/** `rel` when `path` is `base` or inside it; undefined for siblings such as `/home/sam-old`. */
function inside(base: string, path: string): string | undefined {
	const rel = relative(base, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join("/") : undefined;
}

export function displayPath(path: string, cwd: string, home = homedir()): string {
	if (!path || !isAbsolute(path)) return path;
	const inCwd = inside(cwd, path);
	if (inCwd) return inCwd;
	const inHome = inside(home, path);
	return inHome === undefined ? path : inHome ? `~/${inHome}` : "~";
}

function lineRange(offset: unknown, limit: unknown): string {
	if (typeof offset !== "number" && typeof limit !== "number") return "";
	const start = typeof offset === "number" ? offset : 1;
	return typeof limit === "number" ? `:${start}-${start + limit - 1}` : `:${start}`;
}

/** The single key argument shown inside `Tool(...)`. */
export function callDetail(toolName: string, args: Args, cwd: string): string {
	const path = displayPath(str(args.file_path ?? args.path), cwd);
	switch (toolName) {
		case "read":
			return path + lineRange(args.offset, args.limit);
		case "edit":
		case "write":
			return path;
		case "bash":
		case "powershell":
			return firstLine(str(args.command));
		case "tool_search":
			return firstLine(str(args.query));
		case "codemode":
			return firstLine(str(args.code).replace(/^\/\/ @options:[^\n]*\n/, ""));
		case "grep": {
			const pattern = str(args.pattern);
			return pattern ? `/${pattern}/${path ? ` in ${path}` : ""}` : path;
		}
		case "find": {
			const pattern = str(args.pattern);
			return pattern && path ? `${pattern} in ${path}` : pattern || path;
		}
		case "ls":
			return path || ".";
		default:
			return "";
	}
}

/** `Tool(...)` for tools with unknown arguments: the most identifying one, else the first few as `key=value`. */
export function genericDetail(args: Args, cwd: string): string {
	for (const key of GENERIC_DETAIL_KEYS) {
		const value = args[key];
		if (typeof value !== "string" || !value.trim()) continue;
		return key === "path" || key === "file_path" ? displayPath(value, cwd) : firstLine(value);
	}
	return Object.entries(args)
		.filter(([, value]) => value !== undefined && value !== null)
		.slice(0, GENERIC_DETAIL_ARGS)
		.map(([key, value]) => {
			const shown = typeof value === "string" ? firstLine(value) : JSON.stringify(value) ?? String(value);
			return `${key}=${shown.slice(0, GENERIC_DETAIL_VALUE_CHARS)}`;
		})
		.join(", ");
}

function details(result: ToolResult): Record<string, unknown> {
	const value: unknown = result.details;
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function truncation(result: ToolResult): { truncated: boolean; totalLines?: number } {
	const value = details(result).truncation;
	if (typeof value !== "object" || value === null) return { truncated: false };
	const { truncated, totalLines } = value as { truncated?: unknown; totalLines?: unknown };
	return { truncated: truncated === true, totalLines: typeof totalLines === "number" ? totalLines : undefined };
}

/** Keeps the hint that a result is incomplete, which stripNotice drops from the text. */
function incomplete(result: ToolResult): string {
	const info = details(result);
	const limit = ["matchLimitReached", "resultLimitReached", "entryLimitReached"].some((key) => info[key] !== undefined);
	return (limit ? " · limit reached" : "")
		+ (truncation(result).truncated || info.linesTruncated === true ? " · truncated" : "");
}

/** Line count of shell output plus any incomplete-result hint. */
function shellLines(output: string, result: ToolResult): string {
	const text = output.trim();
	const lines = text === "(no output)" ? 0 : truncation(result).totalLines ?? countLines(text);
	return (lines === 0 ? "no output" : plural(lines, "line")) + incomplete(result);
}

/** Pi emits the script status as a separate block; keep it out of output counts and previews. */
function codemodeOutput(result: ToolResult): ToolResult {
	const [first, ...rest] = result.content;
	return first?.type === "text" && /^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n$/.test(str(first.text))
		? { ...result, content: rest } : result;
}

interface NestedEdit {
	path: string;
	added: number;
	removed: number;
	diff: string;
	truncated: boolean;
}

const MAX_EDIT_CHARS = 65_536;

function savedEdit(value: unknown): NestedEdit | undefined {
	if (!value || typeof value !== "object") return;
	const { path, added, removed, diff, truncated } = value as Record<string, unknown>;
	if (typeof path !== "string" || typeof diff !== "string" || diff.length > MAX_EDIT_CHARS || typeof truncated !== "boolean"
		|| typeof added !== "number" || !Number.isSafeInteger(added) || added < 0
		|| typeof removed !== "number" || !Number.isSafeInteger(removed) || removed < 0) return;
	return { path, added, removed, diff, truncated };
}

function editCounts(theme: Theme, { added, removed }: Pick<NestedEdit, "added" | "removed">): string {
	return theme.fg("dim", " · ") + theme.fg("toolDiffAdded", `+${added}`) + " " + theme.fg("toolDiffRemoved", `-${removed}`);
}

interface NestedCall {
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	edit?: NestedEdit;
	error?: string;
}

function codemodeCalls(result: ToolResult, showEdits = false): NestedCall[] {
	const calls = details(result).calls;
	if (!Array.isArray(calls)) return [];
	return calls.flatMap((call: unknown): NestedCall[] => {
		if (typeof call !== "object" || call === null) return [];
		const { name, args, status, durationMs, openTuiEdit, error: message } = call as Record<string, unknown>;
		if (typeof name !== "string" || typeof args !== "string"
			|| (status !== "running" && status !== "ok" && status !== "error" && status !== "cancelled")) return [];
		const edit = showEdits && name === "edit" && status === "ok" ? savedEdit(openTuiEdit) : undefined;
		const error = showEdits && name === "edit" && status === "error" ? firstLine(str(message)) : undefined;
		return [{ name, args, status, edit, error, durationMs: typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined }];
	});
}

function codemodeCounts(calls: NestedCall[]): string {
	if (!calls.length) return "";
	return [plural(calls.length, "call"), ...(["running", "error", "cancelled"] as const).flatMap((status) => {
		const count = calls.filter((call) => call.status === status).length;
		return count ? [`${count} ${status === "error" ? "failed" : status}`] : [];
	})].join(" · ");
}

function codemodeBody(result: ToolResult): string[] {
	let output = textOutput(codemodeOutput(result));
	// Keep the warning visible when Pi could not save the full output.
	if (typeof details(result).fullOutputPath === "string") {
		output = output.replace(/^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/, "");
	}
	return output.split("\n")
		.filter((line) => line.trim() && !/^(?:==> text \d+\/\d+ <==|<\/?console_output>)$/.test(line.trim()));
}

function codemodeError(result: ToolResult): string {
	const output = textOutput(codemodeOutput(result)).trim();
	const marker = "Script error:\n";
	const index = output.lastIndexOf(marker);
	return (index >= 0 ? output.slice(index + marker.length) : output).split("\n").find((line) => line.trim())?.trim() ?? "Failed";
}

function summarizeCodemode(result: ToolResult, duration = "", status = "Done"): string {
	const counts = codemodeCounts(codemodeCalls(result));
	const images = result.content.filter((block) => block?.type === "image").length;
	return status + (counts ? ` · ${counts}` : "") + duration
		+ (images ? ` · ${plural(images, "image")}` : "")
		+ (typeof details(result).fullOutputPath === "string" ? " · truncated" : "");
}

function loadedTools(result: ToolResult): string[] | undefined {
	const loaded = details(result).loaded;
	return Array.isArray(loaded) && loaded.every((name: unknown) => typeof name === "string" && name.trim()) ? loaded : undefined;
}

function nestedCallRows(calls: NestedCall[], theme: Theme, cwd: string, icons: IconGlyphs, width: number): string[] {
	const ascii = icons.toolResult === "`-";
	const visible = calls.filter((call, index) => index >= calls.length - 3 || call.edit || call.error !== undefined);
	const rows = visible.flatMap((call) => {
		let detail = firstLine(call.args);
		try {
			const args: unknown = JSON.parse(call.args);
			if (typeof args === "object" && args !== null && !Array.isArray(args)) {
				detail = callDetail(call.name, args as Args, cwd) || genericDetail(args as Args, cwd);
			}
		} catch { /* Pi truncates long argument JSON for display. */ }
		if (call.edit) detail = displayPath(call.edit.path, cwd);
		const label = Object.hasOwn(TOOL_LABELS, call.name) ? TOOL_LABELS[call.name]! : call.name;
		const color: ThemeColor = call.status === "error" ? "error" : call.status === "running" ? "warning" : "dim";
		const icon = call.status === "ok" ? icons.done : call.status === "error" ? icons.deleted
			: call.status === "cancelled" ? ascii ? "-" : "⊘" : ascii ? "..." : "…";
		const duration = call.durationMs === undefined ? "" : ` · ${formatElapsed(call.durationMs)}`;
		const header = theme.fg("dim", ascii ? "|-  " : "├  ") + theme.fg(color, `${icon} ${sanitizeStatus(label)}${detail ? `(${sanitizeStatus(detail)})` : ""}${duration}`);
		if (!call.edit) return [call.error ? header + theme.fg("error", ` · ${sanitizeStatus(call.error)}`) : header];
		const edit = call.edit;
		const preview = prepareToolPreview("edit", edit.diff, edit.path, theme);
		return [header + editCounts(theme, edit), ...preview(width, "    "),
			...(edit.truncated ? [theme.fg("dim", "    … diff truncated (storage limit)")] : [])];
	});
	const hidden = calls.length - visible.length;
	if (hidden) rows.unshift(theme.fg("dim", `${ascii ? "|-" : "├"}  … ${plural(hidden, "earlier call")} (ctrl+o to expand)`));
	return rows;
}

/** One-line result summary for a finished, successful call. */
export function summarizeResult(toolName: string, result: ToolResult, args: Args): string {
	const raw = textOutput(result);
	const text = stripNotice(toolName, raw);
	switch (toolName) {
		case "read": {
			if (result.content.some((block) => block?.type === "image")) return "image";
			// An explicit `limit` that stops early adds this notice without setting details.truncation.
			const more = /\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]\s*$/.test(raw) ? " · more" : "";
			return plural(countLines(text), "line") + incomplete(result) + more;
		}
		case "tool_search": {
			const loaded = loadedTools(result);
			return loaded ? loaded.length ? `Loaded ${plural(loaded.length, "tool")}` : "No matching tools" : summarizeGeneric(result);
		}
		case "codemode":
			return summarizeCodemode(result);
		case "bash":
		case "powershell":
			return `Done · ${shellLines(text, result)}`;
		case "edit": {
			const diff = details(result).diff;
			if (typeof diff !== "string") return "Edited";
			const { added, removed } = diffStats(diff);
			return `+${added} −${removed}`;
		}
		case "write":
			return `${plural(writtenLineCount(str(args.content)), "line")} written`;
		case "grep": {
			if (text === "No matches found") return "No matches";
			const files = new Set<string>();
			let matches = 0;
			for (const line of text.split("\n")) {
				const match = /^(.+?):\d+: /.exec(line);
				if (!match) continue;
				matches++;
				files.add(match[1]!);
			}
			return `${plural(matches, "match", "matches")} in ${plural(files.size, "file")}${incomplete(result)}`;
		}
		case "find":
			return text === "No files found matching pattern" ? "No files" : plural(countLines(text), "file") + incomplete(result);
		case "ls":
			return text === "(empty directory)" ? "Empty" : plural(countLines(text), "entry", "entries") + incomplete(result);
		default:
			return "";
	}
}

/**
 * One-line summary for a tool whose output format is unknown, so nothing is parsed out of it.
 * The first line goes last so narrow rows cut it before the counts and duration.
 */
export function summarizeGeneric(result: ToolResult, duration = ""): string {
	const body = textOutput(result).split("\n").filter((line) => line.trim());
	const images = result.content.filter((block) => block?.type === "image").length;
	const head = sanitizeStatus((body[0] ?? "").replace(/^#+\s+/, ""));
	const info = truncation(result);
	const totalLines = info.truncated && typeof info.totalLines === "number"
		&& Number.isSafeInteger(info.totalLines) && info.totalLines >= body.length
		? info.totalLines : body.length;
	const counts = [
		...(totalLines ? [plural(totalLines, "line")] : []),
		...(images ? [plural(images, "image")] : []),
	].join(" · ");
	return (counts || "Done") + (info.truncated ? " · truncated" : "") + duration + (head ? ` · ${head}` : "");
}

/** FFF's grep count belongs to this page; find's count covers all matching files. */
function summarizeFff(kind: "grep" | "find", result: ToolResult, duration = ""): string {
	const info = details(result);
	const matched = info.totalMatched;
	if (typeof matched !== "number" || !Number.isSafeInteger(matched) || matched < 0
		|| result.content.some((block) => block?.type === "image")) return summarizeGeneric(result, duration);
	const output = textOutput(result).trim();
	const footer = /\n\n\[(Invalid regex: [\s\S]+, used literal match(?:\. Continue with cursor="fff_c\d+")?|[^\n]+)\]$/.exec(output);
	const body = footer ? output.slice(0, footer.index) : output;
	// FFF also returns zero counts for its wildcard guard; keep that explanation first.
	if (matched === 0 && body !== (kind === "grep" ? "No matches found" : "No files found matching pattern")) {
		return summarizeGeneric(result, duration);
	}
	const notice = footer?.[1] ?? "";
	const fuzzy = kind === "grep" && output.startsWith("[0 exact matches. Maybe you meant this?]\n");
	const literal = kind === "grep" && /^Invalid regex: [\s\S]+, used literal match(?:\. Continue with cursor="fff_c\d+")?$/.test(notice);
	let more: boolean;
	let weak: RegExpExecArray | null = null;
	if (kind === "find") {
		if (typeof info.hasMore !== "boolean" || typeof info.pageIndex !== "number"
			|| !Number.isSafeInteger(info.pageIndex) || info.pageIndex < 0) return summarizeGeneric(result, duration);
		// Weak fuzzy results can have hasMore=true while FFF intentionally provides no cursor.
		weak = /^Query "[^\n]*" produced only weak scattered fuzzy matches\. Output capped at (\d+)\/(\d+)\.$/.exec(notice);
		if (weak && (Number(weak[2]) !== matched || Number(weak[1]) > matched)) return summarizeGeneric(result, duration);
		more = info.hasMore && /^\d+ more match(?:es)? available\. cursor="\d+" to continue$/.test(notice);
		if (info.hasMore && !more && !weak) return summarizeGeneric(result, duration);
	} else {
		more = /(?:^|\. )(?:Continue with cursor="fff_c\d+"|More available\. cursor="fff_c\d+" to continue)$/.test(notice);
	}
	const matchType = fuzzy ? "fuzzy " : literal ? "literal " : "";
	const count = kind === "find" ? `${plural(matched, "file")} matched`
		: `${plural(matched, `${matchType}match`, `${matchType}matches`)} on this page`;
	const head = sanitizeStatus(output.split("\n")[fuzzy ? 1 : 0] ?? "");
	return count + (more ? " · more available" : "")
		+ (literal ? " · regex fallback" : "")
		+ (weak ? " · weak matches" + (Number(weak[1]) < matched ? " · capped" : "") : "")
		+ (truncation(result).truncated ? " · truncated" : "")
		+ duration + (head ? ` · ${head}` : "");
}

/** Match npm provenance, its installed entry point, or the official git source and entry point. */
export function fffKind(toolName: string, sourceInfo: SourceInfo | undefined): "grep" | "find" | undefined {
	const kind = FFF_TOOLS.get(toolName);
	if (!kind || !sourceInfo) return undefined;
	const source = sourceInfo.source;
	const path = sourceInfo.path.replace(/\\/g, "/");
	const git = /^(?:git:)?(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:|github\.com\/)dmtrkovalenko\/fff(?:\.git)?(?:[@#][^\s]+)?$/i.test(source)
		&& /(?:^|\/)packages\/pi-fff\/src\/index\.ts$/.test(path);
	return source === "npm:@ff-labs/pi-fff" || source.startsWith("npm:@ff-labs/pi-fff@")
		|| /(?:^|\/)node_modules\/@ff-labs\/pi-fff\/src\/index\.ts$/.test(path) || git ? kind : undefined;
}

/**
 * One-line summary for a failed call: the shell's closing status plus its last output line,
 * otherwise the error's first line.
 */
export function summarizeError(toolName: string, result: ToolResult, duration = ""): string {
	if (toolName === "codemode") {
		return codemodeError(result) + summarizeCodemode(result, duration, "");
	}
	const text = textOutput(result).trim();
	// Pi ends failed shell output with "Command exited with code N", "Command aborted", etc.
	const status = toolName === "bash" || toolName === "powershell" ? /(?:^|\n\n)Command ([^\n]+)$/.exec(text) : null;
	if (status) {
		const reason = status[1]!;
		const output = stripNotice(toolName, text.slice(0, status.index));
		// The last output line usually names the failure; it goes last so narrow rows cut it first.
		const last = tailLines(output, 1)[0]?.trim();
		const tail = last && last !== "(no output)" ? ` · ${last}` : "";
		return `${reason[0]!.toUpperCase()}${reason.slice(1)} · ${shellLines(output, result)}${duration}${tail}`;
	}
	return text.split("\n").find((line) => line.trim())?.trim() ?? "Failed";
}

function formatElapsed(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Stable rows reuse their final lines until width, theme, icons, or invalidation changes them. */
function lines(
	build: (width: number, icons: IconGlyphs) => string[],
	theme: Theme,
	glyphs: () => IconGlyphs,
	cacheable = true,
): Component {
	let cache: { width: number; colors: Theme["colors"]; icons: IconGlyphs; lines: string[] } | undefined;
	return {
		render(width) {
			const icons = glyphs();
			const colors = theme.colors;
				if (cacheable && cache && cache.width === width && cache.colors === colors && cache.icons === icons) return cache.lines;
			const rendered = build(width, icons).map((line) => truncateToWidth(line, Math.max(0, width), "…"));
				if (cacheable) cache = { width, colors, icons, lines: rendered };
			return rendered;
		},
		invalidate() { cache = undefined; },
	};
}

function rowState(context: RenderContext): RowState {
	const state = context.state as Partial<RowState>;
	state.nativeState ??= {};
	return state as RowState;
}

function nativeContext(context: RenderContext, row: RowState, lastComponent: Component | undefined): RenderContext {
	return { ...context, state: row.nativeState, lastComponent };
}

function statusBg(theme: Theme, context: RenderContext): (text: string) => string {
	const bg = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
	return (text) => theme.bg(bg, text);
}

function stopPulse(row: RowState): void {
	if (row.pulse) clearInterval(row.pulse);
	row.pulse = undefined;
}

/** Pi's expanded card for a tool without its own call renderer. */
function genericCall(toolName: string, args: unknown, theme: Theme): Component {
	const entries = typeof args === "object" && args !== null ? Object.entries(args) : [];
	const rows = entries.map(([key, value]) => {
		const shown = typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? String(value);
		return `  ${sanitizeStatus(key)}: ${cleanOutput(shown).replace(/\t/g, "   ").split("\n").join("\n    ")}`;
	});
	const title = theme.fg("toolTitle", theme.bold(sanitizeStatus(toolName)));
	return new Text(rows.length ? `${title}\n${theme.fg("muted", rows.join("\n"))}` : title, 0, 0);
}

/** Pi's expanded card for a tool without its own result renderer. Pi still draws images it can show. */
function genericResult(result: ToolResult, theme: Theme, context: RenderContext): Component {
	const inline = getCapabilities().images && context.showImages;
	const missing = inline ? [] : result.content.flatMap((block) => {
		if (block?.type !== "image") return [];
		const rawMimeType = str(block.mimeType);
		const mimeType = sanitizeTerminalText(rawMimeType) || "image/unknown";
		const dimensions = typeof block.data === "string" && rawMimeType
			? getImageDimensions(block.data, rawMimeType) ?? undefined
			: undefined;
		return [imageFallback(mimeType, dimensions)];
	});
	const output = [textOutput(result).replace(/\t/g, "   "), ...missing].filter(Boolean).join("\n");
	return new Text(output ? theme.fg("toolOutput", output) : "", 0, 0);
}

export interface CompactRendererMeta {
	toolName: string;
	generic: boolean;
	fffKind?: "grep" | "find";
	summarize(result: ToolResult, args: Args, durationMs?: number, isError?: boolean): string;
	isCancelled(result: ToolResult): boolean;
	hasNestedFailure(result: ToolResult): boolean;
}

const COMPACT_RENDERERS = new WeakMap<object, CompactRendererMeta>();

export function getCompactRendererMeta(renderers: object | undefined): CompactRendererMeta | undefined {
	return renderers ? COMPACT_RENDERERS.get(renderers) : undefined;
}

export function toolLabel(toolName: string): string {
	return Object.hasOwn(TOOL_LABELS, toolName) ? TOOL_LABELS[toolName]! : sanitizeStatus(toolName);
}

export function extractEditDiffStats(result: ToolResult): { added: number; removed: number } | undefined {
	const diff = details(result).diff;
	return typeof diff === "string" ? diffStats(diff) : undefined;
}

/**
 * `generic` is for tools other than Pi's own built-ins: their output format and renderers are
 * unknown. A known extension can supply its own summary. Native renderers start on expansion;
 * after collapse they still receive completion and error updates, but skip hidden progress.
 */
export function createCompactRenderers(
	toolName: string,
	native: ToolRenderers | undefined,
	glyphs: () => IconGlyphs,
	running?: Map<string, RowState | undefined>,
	generic = false,
	summarizeExtension = summarizeGeneric,
	fff?: "grep" | "find",
	pulseIntervalMs = 1000,
	showEdits = true,
): ToolRenderers {
	const label = toolLabel(toolName);
	const isShell = !generic && (toolName === "bash" || toolName === "powershell");
	const isCodemode = !generic && toolName === "codemode";
	const isToolSearch = !generic && toolName === "tool_search";
	const lazyNative = generic || isCodemode || isToolSearch;
	const timed = isShell || lazyNative;
	const summarize = (result: ToolResult, args: Args, durationMs?: number, isError?: boolean) => {
		const duration = timed && durationMs !== undefined ? ` · ${formatElapsed(durationMs)}` : "";
		if (isError) return summarizeError(generic ? "" : toolName, result, duration);
		return generic ? summarizeExtension(result, duration)
			: isCodemode ? summarizeCodemode(result, duration)
				: summarizeResult(toolName, result, args) + duration;
	};
	const nativeShell = native?.renderShell;
	const renderNativeCall: RenderCall | undefined = native?.renderCall
		?? (lazyNative ? (args, theme) => genericCall(toolName, args, theme) : undefined);
	const renderNativeResult: RenderResult | undefined = native?.renderResult
		?? (lazyNative ? (result, _options, theme, context) => genericResult(result, theme, context) : undefined);
	// Expanded rows hand off to Pi's own card so nothing is hidden.
	const showNative = (context: RenderContext) => context.expanded;
	// A generic row that was expanded skips hidden progress but still sees the call finish, for a renderer's own timers.
	const feedCollapsedNative = (row: RowState, isPartial: boolean, isError: boolean) =>
		row.nativeCall !== undefined && (!isPartial || isError);

	const renderers: ToolRenderers = {
		renderShell: "self",
		renderCall(args, theme, context) {
			const row = rowState(context);
			// Keep native timers/edit state current; write rebuilds its full highlight cache only on expansion.
			if (context.expanded || (lazyNative ? feedCollapsedNative(row, context.isPartial, context.isError) : toolName !== "write")) {
				row.nativeCall = renderNativeCall?.(args, theme, nativeContext(context, row, row.nativeCall));
			}
			if (context.executionStarted) row.startedAt ??= Date.now();
			const live = context.executionStarted && context.isPartial && !context.isError;
			// Actual execution events exclude history rebuilding and HTML export's partial call context.
			if (live && !context.expanded && running?.has(context.toolCallId)) {
				running.set(context.toolCallId, row);
				if (!row.pulse) {
					row.pulseBright = true;
					row.pulse = setInterval(() => {
						row.pulseBright = !row.pulseBright;
						context.invalidate();
					}, pulseIntervalMs);
					row.pulse.unref();
				}
			} else {
				stopPulse(row);
			}
			if (showNative(context) && row.nativeCall) {
				if (nativeShell === "self") return row.nativeCall;
				// Recreate Pi's default card: top padding, call, then result (or bottom padding while pending).
				row.callCard ??= new Box(context.outputPad, 0);
				row.callCardBottom ??= new Spacer(1);
				row.callCard.setBgFn(statusBg(theme, context));
				row.callCard.setPaddingX(context.outputPad);
				row.callCard.clear();
				row.callCard.addChild(new Spacer(1));
				row.callCard.addChild(row.nativeCall);
				row.callCard.addChild(row.callCardBottom);
				return row.callCard;
			}
			const color: ThemeColor = context.isError ? "error" : context.isPartial
				? live && row.pulseBright !== false ? "accent" : "dim"
				: "success";
			const titleColor = context.isPartial || context.isError ? "toolTitle" : "dim";
			const callArgs = (args ?? {}) as Args;
			const detail = sanitizeStatus(generic ? genericDetail(callArgs, context.cwd) : callDetail(toolName, callArgs, context.cwd));
			const pad = " ".repeat(context.outputPad);
			return lines((_width, icons) => {
				const call = pad + theme.fg(color, icons.toolCall) + " " + theme.fg(titleColor, titleColor === "dim" ? label : theme.bold(label))
					+ (detail ? theme.fg(context.isPartial || context.isError ? "muted" : "dim", `(${detail})`) : "");
				// Pi does not call renderResult until the tool provides its first result.
				// Read the shared flag during rendering, after both slots have been prepared.
				if (lazyNative && live && !row.hasResult) {
					const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
					const gutter = `${pad}  ${theme.fg("dim", icons.toolResult)}  `;
					return [call, gutter + theme.fg("warning", `Running…${elapsed}`)];
				}
				return [call];
			}, theme, glyphs, !context.isPartial);
		},

		renderResult(result, options, theme, context) {
			const row = rowState(context);
			row.hasResult = true;
			const partial = options.isPartial && !context.isError;
			if (!options.isPartial || context.isError) {
				stopPulse(row);
				if (row.startedAt !== undefined) row.endedAt ??= Date.now();
			}
			if (!lazyNative || context.expanded || feedCollapsedNative(row, options.isPartial, context.isError)) {
				row.nativeResult = renderNativeResult?.(result, options, theme, nativeContext(context, row, row.nativeResult));
			}
			const calls = isCodemode ? codemodeCalls(result, showEdits && !partial) : [];
			const edits = calls.flatMap(call => call.edit ? [call.edit] : []);
			if (showNative(context) && row.nativeResult) {
				if (nativeShell === "self") return row.nativeResult;
				// The result now closes the card, so the call card drops its pending bottom padding.
				if (row.callCard && row.callCardBottom) row.callCard.removeChild(row.callCardBottom);
				row.resultCard ??= new Box(context.outputPad, 0);
				row.resultCard.setBgFn(statusBg(theme, context));
				row.resultCard.setPaddingX(context.outputPad);
				row.resultCard.clear();
				row.resultCard.addChild(row.nativeResult);
				for (const edit of edits) {
					row.resultCard.addChild(new Spacer(1));
					const title = theme.fg("toolTitle", `Edit(${sanitizeStatus(displayPath(edit.path, context.cwd))})`);
					const body = codeLines(edit.diff).map(line => theme.fg(line.startsWith("+") ? "toolDiffAdded"
						: line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext", line));
					if (edit.truncated) body.push(theme.fg("dim", "… diff truncated (storage limit)"));
					row.resultCard.addChild(new Text([title + editCounts(theme, edit), ...body].join("\n"), 0, 0));
				}
				row.resultCard.addChild(new Spacer(1));
				return row.resultCard;
			}
			const pad = " ".repeat(context.outputPad);
			const args = (context.args ?? {}) as Args;
			if (!generic && !options.isPartial && !context.isError && (toolName === "edit" || toolName === "write")) {
				const source = toolName === "edit" ? str(details(result).diff) : str(args.content);
				const path = str(args.file_path ?? args.path);
				if (!row.preview || row.preview.source !== source || row.preview.path !== path || row.preview.colors !== theme.colors) {
					row.preview = { source, path, colors: theme.colors, render: prepareToolPreview(toolName, source, path, theme) };
				}
			}
			const duration = timed && context.durationMs !== undefined ? ` · ${formatElapsed(context.durationMs)}` : "";
			const summary = partial ? "" : summarize(result, args, context.durationMs, context.isError);
			const tail = partial && isShell ? tailResultLines(result, LIVE_TAIL_LINES) : [];
			const total = edits.reduce((sum, edit) => ({
				added: sum.added + edit.added, removed: sum.removed + edit.removed,
			}), { added: 0, removed: 0 });
			const body = isCodemode && !partial ? context.isError
				? codemodeError(result) : codemodeBody(result)[0] : undefined;
			const loaded = isToolSearch && !partial && !context.isError ? loadedTools(result) : undefined;
			return lines((width, icons) => {
				const { toolResult } = icons;
				const gutter = `${pad}  ${theme.fg("dim", toolResult)}  `;
				const indent = `${pad}  ${" ".repeat(visibleWidth(toolResult))}  `;
				if (isCodemode) {
					const counts = codemodeCounts(calls);
					const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
					const status = partial ? `Running…${elapsed}${counts ? ` · ${counts}` : ""}`
						: context.isError ? summarizeCodemode(result, duration, "Failed") : summary;
					const color = context.isError ? "error" : partial || calls.some((call) => call.status === "error" || call.status === "cancelled") ? "warning" : "dim";
					const label = edits.length && !context.isError && color === "warning"
						? status.split(/(\d+ (?:failed|cancelled))/).map((part, i) => theme.fg(i % 2 ? "warning" : "dim", part)).join("")
						: theme.fg(color, status);
					return [
						...nestedCallRows(calls, theme, context.cwd, icons, width - pad.length - 2).map((line) => `${pad}  ${line}`),
						gutter + label + (edits.length ? editCounts(theme, total) : ""),
						...(body ? [indent + theme.fg(context.isError ? "error" : "toolOutput", sanitizeStatus(body))] : []),
					];
				}
				if (partial) {
					if (!timed) return [gutter + theme.fg("warning", "Running…")];
					const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
					return [...tail.map((line) => theme.fg("toolOutput", line)), theme.fg("warning", `Running…${elapsed}`)]
						.map((line, index) => (index === 0 ? gutter : indent) + line);
				}
				if (context.isError) return [gutter + theme.fg("error", summary)];
				const names = loaded?.slice(0, 3).map(sanitizeStatus).join(" · ");
				const remaining = loaded ? Math.max(0, loaded.length - 3) : 0;
				return [gutter + theme.fg("dim", summary),
					...(names ? [indent + theme.fg("toolOutput", names + (remaining ? ` · +${remaining} more (ctrl+o to expand)` : ""))] : []),
					...(row.preview?.render(width, indent) ?? [])];
			}, theme, glyphs, !partial);
		},
	};
	COMPACT_RENDERERS.set(renderers, {
		toolName,
		generic,
		fffKind: fff,
		summarize,
		isCancelled(result) {
			return isCodemode && codemodeCalls(result).some((call) => call.status === "cancelled");
		},
		hasNestedFailure(result) {
			return isCodemode && codemodeCalls(result).some((call) => call.status === "error");
		},
	});
	return renderers;
}

const OWNED_TOOLS = new Set(Object.keys(TOOL_LABELS));

/**
 * Display-only: tool execution and model-visible content are untouched. The configuration is
 * read when Pi builds a row, so changing it affects new rows only.
 */
export function registerToolView(
	pi: ExtensionAPI,
	getView: () => ToolViewConfig,
	glyphs: () => IconGlyphs,
	pulseIntervalMs = 1000,
): void {
	const running = new Map<string, RowState | undefined>();
	// 子调用不会单独写入会话。按父、子 ID 关联最终结果，不依赖并行调用的完成顺序。
	const pending = new Map<string, { edits: Map<string, NestedEdit>; remaining: number }>();
	const paths = new Map<string, string>();
	pi.on("tool_execution_start", (event) => {
		running.set(event.toolCallId, undefined);
		if (event.toolName === "edit" && event.parentToolCallId && pending.has(event.parentToolCallId)) {
			paths.set(event.toolCallId, str(event.args?.path ?? event.args?.file_path));
		}
		if (event.toolName !== "codemode") return;
		const view = getView();
		if (view.mode !== "compact" || view.exclude.includes("codemode") || view.exclude.includes("edit")) return;
		const tools = pi.getAllTools();
		if (["codemode", "edit"].every(name => tools.some(tool => tool.name === name && tool.sourceInfo?.source === "builtin"))) {
			pending.set(event.toolCallId, { edits: new Map(), remaining: MAX_EDIT_CHARS });
		}
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "codemode") return;
		const batch = pending.get(event.toolCallId);
		if (!batch?.edits.size) return;
		const info = details(event);
		if (!Array.isArray(info.calls)) return;
		const calls = info.calls.map((call: unknown) => {
			if (!call || typeof call !== "object" || !("id" in call) || typeof call.id !== "string"
				|| !("name" in call) || call.name !== "edit" || !("status" in call) || call.status !== "ok") return call;
			const edit = batch.edits.get(call.id);
			return edit ? { ...call, openTuiEdit: edit } : call;
		});
		return { details: { ...info, calls } };
	});
	pi.on("tool_execution_end", (event) => {
		const path = paths.get(event.toolCallId);
		paths.delete(event.toolCallId);
		pending.delete(event.toolCallId);
		const batch = event.parentToolCallId && pending.get(event.parentToolCallId);
		if (batch && path && !event.isError && event.toolName === "edit") {
			const diff = str(event.result?.details?.diff);
			if (diff) {
				const truncated = diff.length > batch.remaining;
				const saved = truncated ? diff.slice(0, Math.max(0, diff.lastIndexOf("\n", batch.remaining))) : diff;
				batch.remaining -= saved.length;
				batch.edits.set(event.toolCallId, { path, ...diffStats(diff), diff: saved, truncated });
			}
		}
		const row = running.get(event.toolCallId);
		if (row) {
			stopPulse(row);
			if (row.startedAt !== undefined) row.endedAt ??= Date.now();
		}
		running.delete(event.toolCallId);
	});
	pi.on("session_shutdown", () => {
		for (const row of running.values()) if (row) stopPulse(row);
		running.clear();
		pending.clear();
		paths.clear();
	});
	pi.registerToolRenderer((toolName, next) => {
		const native = next();
		const view = getView();
		if ((view.mode !== "compact" && view.mode !== "minimal") || view.exclude.includes(toolName)) return native;
		const sourceInfo = OWNED_TOOLS.has(toolName) || view.extensionTools && FFF_TOOLS.has(toolName)
			? pi.getAllTools().find((tool) => tool.name === toolName)?.sourceInfo : undefined;
		const builtin = OWNED_TOOLS.has(toolName) && sourceInfo?.source === "builtin";
		if (builtin) {
			if (!native && toolName !== "tool_search") return native;
			return createCompactRenderers(toolName, native, glyphs, running, false, summarizeGeneric, undefined, pulseIntervalMs,
				view.mode === "compact" && !view.exclude.includes("edit"));
		}
		if (!view.extensionTools) return native;
		const fff = fffKind(toolName, sourceInfo);
		return createCompactRenderers(toolName, native, glyphs, running, true,
			fff ? (result, duration) => summarizeFff(fff, result, duration) : summarizeGeneric, fff, pulseIntervalMs);
	});
}
