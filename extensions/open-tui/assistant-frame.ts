import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { padRight } from "./utils.ts";

export type MessageFrameKind = "intermediate" | "final";

// Intermediate narration must read as provisional; the message that ends the turn carries the verdict.
const FRAME_COLORS: Record<MessageFrameKind, ThemeColor> = {
	intermediate: "borderMuted",
	final: "success",
};

// Pi's fullscreen jump recognizes zone starts only at the beginning of a rendered line.
const OSC133_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const IMAGE_SEQUENCE = /\x1b_G|\x1b\]1337;/;

export interface AssistantFrame extends Component {
	update(kind: MessageFrameKind): void;
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	render(width: number): readonly string[];
}

export function createAssistantFrame(child: Component, getTheme: () => Theme): AssistantFrame {
	let kind: MessageFrameKind = "intermediate";
	// Metrics of the last render. An unframed fallback forwards events untouched.
	let framed = false, innerWidth = 0, bodyHeight = 0;
	let cache: { width: number; kind: MessageFrameKind; colors: Theme["colors"]; source: readonly string[]; lines: string[] } | undefined;

	function passthrough(width: number) {
		framed = false;
		bodyHeight = 0;
		cache = undefined;
		return child.render(width);
	}

	return {
		invalidate() {
			cache = undefined;
			child.invalidate?.();
		},
		update(next) {
			kind = next;
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (!framed) return child.handleMouse?.(event);
			if (event.y < 1 || event.y > bodyHeight || event.x < 2 || event.x >= 2 + innerWidth) return undefined;
			return child.handleMouse?.({ ...event, x: event.x - 2, y: event.y - 1, width: innerWidth, height: bodyHeight });
		},
		render(width) {
			const inner = width - 4;
			if (inner < 4) return passthrough(width);
			const source = child.render(inner);
			if (source.length === 0) return passthrough(width);
			// Graphics placement cannot carry a frame, and border cells would corrupt the cursor moves.
			if (source.some((line) => IMAGE_SEQUENCE.test(line))) return passthrough(width);
			// Pi's assistant message starts with a Spacer; trimming it keeps the border tight while its zone marker moves down.
			let start = 0, carried = "";
			while (start < source.length) {
				const marker = OSC133_PREFIX.exec(source[start])?.[0] ?? "";
				if (source[start].slice(marker.length).trim() !== "") break;
				carried += marker;
				start++;
			}
			if (start === source.length) return passthrough(width);
			const lines = start === 0 ? source : [carried + source[start], ...source.slice(start + 1)];
			framed = true;
			bodyHeight = lines.length;
			innerWidth = inner;
			const theme = getTheme();
			if (cache && cache.width === width && cache.kind === kind && cache.colors === theme.colors
				&& cache.source === source) return cache.lines;
			const paint = (text: string) => theme.fg(FRAME_COLORS[kind], text);
			const side = paint("│");
			const rendered = [
				paint(`╭${"─".repeat(width - 2)}╮`),
				...lines.map((line) => {
					const prefix = OSC133_PREFIX.exec(line)?.[0] ?? "";
					return `${prefix}${side} ${padRight(line.slice(prefix.length), inner)} ${side}`;
				}),
				paint(`╰${"─".repeat(width - 2)}╯`),
			];
			cache = { width, kind, colors: theme.colors, source, lines: rendered };
			return rendered;
		},
	};
}

export interface MessageGroupFrame extends Component {
	update(children: Component[]): void;
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	render(width: number): readonly string[];
}

interface LineOwner {
	child: Component;
	y: number;
	height: number;
}

// One box around a turn's intermediate work; children keep their own clicks through forwarded offsets.
export function createMessageGroupFrame(getTheme: () => Theme): MessageGroupFrame {
	let children: Component[] = [];
	let framed = false, innerWidth = 0;
	let owners: LineOwner[] = [];
	let cache: {
		width: number; colors: Theme["colors"]; sources: readonly (readonly string[])[]; lines: string[];
	} | undefined;

	function renderChildren(width: number) {
		const sources = children.map((child) => child.render(width));
		const lines: string[] = [];
		const map: LineOwner[] = [];
		for (let i = 0; i < children.length; i++) {
			const source = sources[i];
			for (let y = 0; y < source.length; y++) {
				lines.push(source[y]);
				map.push({ child: children[i], y, height: source.length });
			}
		}
		return { sources, lines, map };
	}

	function unframed(width: number) {
		const rendered = children.length === 0 ? { sources: [], lines: [], map: [] } : renderChildren(width);
		framed = false;
		cache = undefined;
		owners = rendered.map;
		return rendered.lines;
	}

	return {
		invalidate() {
			cache = undefined;
			for (const child of children) child.invalidate?.();
		},
		update(next) {
			children = next;
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			const row = framed ? event.y - 1 : event.y;
			if (row < 0 || row >= owners.length) return undefined;
			if (framed && (event.x < 2 || event.x >= 2 + innerWidth)) return undefined;
			const owner = owners[row];
			return owner.child.handleMouse?.({
				...event,
				x: framed ? event.x - 2 : event.x,
				y: owner.y,
				width: framed ? innerWidth : event.width,
				height: owner.height,
			});
		},
		render(width) {
			if (children.length === 0) {
				framed = false;
				owners = [];
				cache = undefined;
				return [];
			}
			const inner = width - 4;
			if (inner < 4) return unframed(width);
			const rendered = renderChildren(inner);
			if (rendered.lines.some((line) => IMAGE_SEQUENCE.test(line))) return unframed(width);
			let start = 0, carried = "";
			while (start < rendered.lines.length) {
				const marker = OSC133_PREFIX.exec(rendered.lines[start])?.[0] ?? "";
				if (rendered.lines[start].slice(marker.length).trim() !== "") break;
				carried += marker;
				start++;
			}
			if (start === rendered.lines.length) return unframed(width);
			const lines = start === 0 ? rendered.lines : [carried + rendered.lines[start], ...rendered.lines.slice(start + 1)];
			framed = true;
			innerWidth = inner;
			owners = rendered.map.slice(start);
			const theme = getTheme();
			if (cache && cache.width === width && cache.colors === theme.colors
				&& cache.sources.length === rendered.sources.length
				&& cache.sources.every((source, i) => source === rendered.sources[i])) return cache.lines;
			const paint = (text: string) => theme.fg(FRAME_COLORS.intermediate, text);
			const side = paint("│");
			const output = [
				paint(`╭${"─".repeat(width - 2)}╮`),
				...lines.map((line) => {
					const prefix = OSC133_PREFIX.exec(line)?.[0] ?? "";
					return `${prefix}${side} ${padRight(line.slice(prefix.length), inner)} ${side}`;
				}),
				paint(`╰${"─".repeat(width - 2)}╯`),
			];
			cache = { width, colors: theme.colors, sources: rendered.sources, lines: output };
			return output;
		},
	};
}
