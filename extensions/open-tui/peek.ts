import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	Markdown,
	type MarkdownTheme,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { IconGlyphs } from "./icons.ts";
import { sanitizeStatus, stripAnsi, stripNonSgrControls } from "./utils.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_PEEK_LINES = 2;
const MAX_MARKDOWN_LINE_LENGTH = 2000;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export type PeekPhase = "idle" | "thinking" | "done";

export interface PeekState {
	phase: PeekPhase;
	tail: string;
}

export interface PeekMessageParts {
	thinking: string;
	text: string;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

const normalizePeekLineCount = (lineCount: number): number => Math.max(1, Math.min(MAX_PEEK_LINES, Math.floor(lineCount)));

/**
 * Pure phase machine for one assistant-message update.
 *
 * Thinking text is cumulative: once the answer starts, later updates still
 * carry the full thinking block alongside new text. To keep the spinner honest:
 * - idle + thinking        -> thinking (spinner starts)
 * - idle + thinking + text -> done    (already answered, never spin)
 * - thinking + text        -> done    (answer started: stop spinner)
 * - done + thinking        -> done    (never restart the spinner)
 * - any + text only        -> idle stays idle (plain answer, nothing to peek)
 */
export function reducePeek(prev: PeekState, parts: PeekMessageParts): PeekState {
	const tail = parts.thinking ? peekTail(parts.thinking, MAX_PEEK_LINES) : prev.tail;
	let phase = prev.phase;
	if (parts.thinking && phase === "idle") phase = "thinking";
	if (parts.text && phase === "thinking") phase = "done";
	return { phase, tail };
}

/** Fresh peek state (no task running yet). */
export function createPeekState(): PeekState {
	return { phase: "idle", tail: "" };
}

/**
 * Collect the running thinking text and answer text from an assistant
 * message's content parts. Thinking arrives token-by-token, so re-calling
 * this on every `message_update` yields the cumulative text.
 */
export function collectPeekParts(content: unknown): PeekMessageParts {
	const thinkingBlocks: string[] = [];
	let text = "";
	if (!Array.isArray(content)) return { thinking: "", text };
	for (const rawPart of content) {
		if (!rawPart || typeof rawPart !== "object") continue;
		const part = rawPart as { type?: unknown; thinking?: unknown; text?: unknown };
		if (part.type === "thinking") {
			const block = (stringValue(part.thinking) ?? stringValue(part.text))?.trim();
			if (block) thinkingBlocks.push(block);
		} else if (part.type === "text") {
			text += stringValue(part.text) ?? "";
		}
	}
	return { thinking: thinkingBlocks.join("\n\n"), text };
}

/** Match closing fences before the tail window discards their opening lines. */
function removeClosingFences(text: string): string {
	if (!text.includes("```") && !text.includes("~~~")) return text;
	let open = "";
	return text.replace(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm, (line, marker: string, info: string) => {
		if (!open) {
			if (marker[0] === "~" || !info.includes("`")) open = marker;
		} else if (marker.startsWith(open) && !info.trim()) {
			open = "";
			return "";
		}
		return line;
	});
}

/**
 * Extract the last non-empty logical lines of the thinking text, whitespace-
 * normalized. NOT width-bounded: clipping to the terminal happens at render
 * time in buildPeekLabel/clipTail, so wide terminals get to see more of it.
 */
export function peekTail(fullThinking: string, lineCount = 1): string {
	if (!fullThinking) return "";
	// An OSC or DCS payload can span several lines, including the entire visible tail.
	const clean = removeClosingFences(stripAnsi(fullThinking));
	const count = normalizePeekLineCount(lineCount);
	const lines: string[] = [];
	let separated = false;
	let end = clean.length;
	while (end > 0 && lines.length < count) {
		const start = clean.lastIndexOf("\n", end - 1) + 1;
		const line = sanitizeStatus(clean.slice(start, end));
		if (line) lines.push(line);
		else if (lines.length) separated = true;
		end = start - 1;
	}
	// Retain a paragraph boundary so a fence cannot consume an independent block.
	return lines.reverse().join(separated ? "\n\n" : "\n");
}

/** Pi measures styled spans separately when wrapping and truncating a row. */
function stripStylesSplittingGraphemes(text: string): string {
	if (!text.includes("\x1b") || !/[^\x00-\x7f]/.test(text)) return text;
	const plain = stripAnsi(text);
	const segments = graphemes.segment(plain);
	let removed = 0;
	for (const match of text.matchAll(/\x1b\[[0-9;:]*m/g)) {
		const offset = match.index - removed;
		if (offset > 0 && offset < plain.length && segments.containing(offset)?.index !== offset) return plain;
		removed += match[0].length;
	}
	return text;
}

/** Keep the newest visible columns, including their active styles and trailing resets. */
export function clipTail(text: string, budget: number): string {
	if (!text || budget <= 0) return "";
	text = stripStylesSplittingGraphemes(text);
	const width = visibleWidth(text);
	if (width <= budget) return text;
	const keep = budget - visibleWidth("…");
	if (keep <= 0) return "…";
	// sliceByColumn uses an exclusive end. Include zero-width SGR at the very end.
	const clipped = "…" + sliceByColumn(text, width - keep, keep + 1, true);
	const plain = stripAnsi(text);
	const fits = visibleWidth(clipped) <= budget;
	if (fits && plain === text) return clipped;

	// A style change inside one grapheme can make pi-tui count its pieces separately.
	const segments = graphemes.segment(plain);
	let start = plain.length;
	let remaining = keep;
	while (start > 0) {
		const part = segments.containing(start - 1)!;
		remaining -= visibleWidth(part.segment);
		if (remaining < 0) break;
		start = part.index;
	}
	const expected = "…" + plain.slice(start);
	return fits && stripAnsi(clipped) === expected ? clipped : expected;
}

function peekMarkdownTheme(theme: Theme, contentWidth: number): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: () => "",
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: () => "",
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", truncateToWidth(text, contentWidth, "")),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		strikethrough: (text) => theme.strikethrough(text),
		underline: (text) => theme.underline(text),
	};
}

function renderPeekLines(tail: string, count: number, width: number, theme?: Theme): string[] {
	const sourceTail = peekTail(tail, MAX_PEEK_LINES);
	const lines = sourceTail.split("\n").filter(Boolean);
	if (!theme || !lines.length) return lines.slice(-count);
	const render = (source: string): string[] => {
		// Deeply nested quotes and lists amplify prefixes and styling at every level.
		const containerPrefix = source.match(/^(?:(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))[ \t]*)*/)?.[0] ?? "";
		const containerTokens = containerPrefix.match(/>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])/g) ?? [];
		if (containerTokens.length > 8) return [source];
		const quoteDepth = (containerPrefix.match(/>/g) ?? []).length;
		const listPrefixWidth = containerPrefix.replace(/>[ \t]*/g, "").length;
		const hrWidth = Math.max(1, width - quoteDepth * 2 - listPrefixWidth);
		try {
			const markdown = new Markdown(source, 0, 0, peekMarkdownTheme(theme, hrWidth), {
				color: (text) => theme.fg("thinkingText", text),
				italic: true,
			});
			// Allow for wide glyphs and expanded prefixes before the peek handles wrapping.
			return markdown.render(Math.max(width, source.length * 2 + 32))
				.map((row) => stripStylesSplittingGraphemes(stripNonSgrControls(row).trimEnd()))
				.filter((row) => stripAnsi(row).trim().length > 0);
		} catch {
			// Even short model output can exhaust the parser stack through deep nesting.
			return source.split("\n");
		}
	};
	// A bare fence at the start of a detached tail may be a closing fence.
	// Only an explicit info string gives enough context to join it with the next line.
	const fenced = lines.length === 2 && !sourceTail.includes("\n\n")
		&& /^(?:`{3,}[^`]+|~{3,}[^~].*)$/.test(lines[0])
		&& lines.every((line) => line.length <= MAX_MARKDOWN_LINE_LENGTH);
	const rows = fenced
		? render(sourceTail)
		: lines.flatMap((line) => line.length > MAX_MARKDOWN_LINE_LENGTH ? [line] : render(line));
	return rows.slice(-count);
}

/**
 * Build the label Pi renders in its hidden-thinking block. `width` is a
 * conservative budget that keeps each native Text row within the terminal.
 * In two-line mode, an overflowing latest logical line uses both rows for
 * its continuation instead of retaining the previous logical line.
 */
export function buildPeekLabel(
	state: PeekState,
	frame: number,
	glyphs: IconGlyphs,
	width: number,
	lineCount = 1,
	theme?: Theme,
): string {
	const w = Math.max(1, Math.floor(width));
	const prefix = glyphs.thinking ? `${glyphs.thinking} think` : "think";
	const count = normalizePeekLineCount(lineCount);
	const fit = (line: string): string => truncateToWidth(line, w, "…");
	switch (state.phase) {
		case "thinking": {
			const spin = SPINNER_FRAMES[frame % SPINNER_FRAMES.length] ?? "";
			const marker = `${prefix} ${spin}`;
			const markerWidth = visibleWidth(`${marker} `);
			const contentWidth = Math.max(0, w - markerWidth);
			const thoughtIndent = " ".repeat(markerWidth);
			if (!contentWidth) return fit(marker);
			const lines = renderPeekLines(state.tail, count, contentWidth, theme);
			const latest = lines.at(-1) ?? "";
			const lineWithMarker = (tail: string): string => fit(tail ? `${marker} ${tail}` : marker);
			const twoRows = (first: string, second: string): string => {
				const row = fit(thoughtIndent + second);
				// Native Text carries active styles across newlines, including clipped emphasis.
				return theme
					? `${lineWithMarker(first)}\x1b[0m\n${theme.italic(theme.fg("thinkingText", row))}`
					: `${lineWithMarker(first)}\n${row}`;
			};
			if (count >= 2) {
				const window = clipTail(latest, contentWidth * count);
				const latestWrapped = wrapTextWithAnsi(window, contentWidth);
				if (latestWrapped.length > 1) {
					// Word wrapping may add short rows; always retain the newest content.
					const first = latestWrapped.at(-2) ?? "";
					const second = latestWrapped.at(-1) ?? "";
					return twoRows(first, second);
				}
			}
			const tail = clipTail(latest, contentWidth);
			if (lines.length < 2) return lineWithMarker(tail);
			return twoRows(clipTail(lines[0], contentWidth), tail);
		}
		case "done":
			return fit(`${prefix} ${glyphs.done}`);
		default:
			return fit(`${prefix} ·`);
	}
}
