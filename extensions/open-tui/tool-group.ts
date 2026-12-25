import { UserMessageComponent, type Theme, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { createAssistantFrame, createMessageGroupFrame, type AssistantFrame, type MessageFrameKind, type MessageGroupFrame } from "./assistant-frame.ts";
import type { IconGlyphs } from "./icons.ts";
import type { MessageFrameMode } from "./config.ts";
import {
	buildGroupSummary, formatElapsedCompact, isRunning, partitionTranscript, plural, selectLiveWindow, summarizeGroupCounts,
	type AssistantItemSnapshot, type GroupSummaryParts, type ToolGroupSegment, type ToolItemSnapshot, type TranscriptItemSnapshot,
} from "./tool-group-model.ts";
import {
	callDetail, extractEditDiffStats, genericDetail, getCompactRendererMeta, LIVE_TAIL_LINES, tailResultLines, toolLabel,
} from "./tool-view.ts";
import { sanitizeStatus } from "./utils.ts";

const PATCH_KEY = Symbol.for("pi-open-tui.tool-group");
const IMAGE_BLOCK = Symbol("image");
type Fields = Record<string, unknown>;
type Chat = Pick<Container, "children" | "render" | "handleMouse" | "invalidate"> & { [PATCH_KEY]?: boolean };
type Tool = Fields & { toolName: string; toolCallId: string; updateDisplay(): void };
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0] & { isError?: unknown; durationMs?: unknown };

function fields(value: unknown): Fields | undefined {
	return value && typeof value === "object" ? value as Fields : undefined;
}

function isTool(node: Fields): node is Tool {
	return typeof node.toolName === "string" && typeof node.toolCallId === "string"
		&& typeof node.setExpanded === "function" && typeof node.updateDisplay === "function";
}

function isAssistant(node: Fields): boolean {
	return typeof node.setHideThinkingBlock === "function" && typeof node.setHiddenThinkingLabel === "function"
		&& typeof node.updateContent === "function";
}

function isContainer(value: unknown): value is Chat {
	const node = fields(value);
	return Array.isArray(node?.children) && typeof node.render === "function" && typeof node.handleMouse === "function";
}

function* walk(root: unknown): Generator<Fields> {
	const pending = [root];
	const visited = new Set<object>();
	while (pending.length) {
		const node = fields(pending.pop());
		if (!node || visited.has(node)) continue;
		visited.add(node);
		yield node;
		if (node.layoutRoot) pending.push(node.layoutRoot);
		if (Array.isArray(node.children)) {
			for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
		}
		if (Array.isArray(node.entries)) {
			for (let i = node.entries.length - 1; i >= 0; i--) pending.push(node.entries[i]?.component);
		}
	}
}

export function findChatContainer(tui: TUI): Chat | undefined {
	for (const node of walk(tui)) {
		if (isContainer(node) && node.children.some((child) => {
			const item = fields(child);
			return item && typeof item.render === "function" && (isTool(item) || isAssistant(item) || child instanceof UserMessageComponent);
		})) return node;
	}
	// Empty inline and fullscreen sessions share Pi's [header, loaded resources, chat] document.
	for (const root of [tui.children?.[0], fields(tui)?.layoutRoot]) {
		const entries = fields(root)?.entries;
		const viewport = Array.isArray(entries) && entries[0]?.component;
		const doc = isContainer(viewport) && viewport.children.length === 1 ? viewport.children[0] : root;
		if (!isContainer(doc) || doc.children.length !== 3 || !doc.children.every(isContainer)) continue;
		const chat = doc.children[2];
		let editor = false;
		for (const node of walk(chat)) {
			if (typeof node.getText === "function" && typeof node.setText === "function" && typeof node.handleInput === "function") {
				editor = true;
				break;
			}
		}
		if (!editor) return chat;
	}
}

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toolReader(node: Tool) {
	let cached: ReturnType<typeof captureTool> | undefined;
	return (ids?: Set<string>, priorComponents?: WeakSet<object>) => {
		const pending = node.argsPending === true;
		if (pending) {
			try { node.updateDisplay(); } catch { /* Keep the last committed display. */ }
		}
		const inCurrentRun = node.executionStarted === true || (node.isPartial === false && node.result)
			? undefined : ids && ids.has(node.toolCallId) && !priorComponents?.has(node);
		if (!pending && cached?.current(inCurrentRun)) return cached.item;
		cached = captureTool(node, inCurrentRun, cached?.item);
		return cached.item;
	};
}

function blockKey(block: ToolResult["content"][number]) {
	if (block?.type === "image") return IMAGE_BLOCK;
	if (block?.type === "text") return block.text;
}

function captureTool(node: Tool, inCurrentRun?: boolean, old?: ToolItemSnapshot) {
	const { toolName, toolCallId, toolDefinition, args, argsComplete } = node;
	const result = Array.isArray(fields(node.result)?.content) ? node.result as ToolResult : undefined;
	const state = fields(node.rendererState);
	const startedAt = finite(state?.startedAt), endedAt = finite(state?.endedAt);
	const isPartial = node.isPartial !== false, expanded = node.expanded === true, executionStarted = node.executionStarted === true;
	const cwd = typeof node.cwd === "string" ? node.cwd : "";
	const images = Array.isArray(node.imageComponents) && node.imageComponents.length > 0;
	const isError = result?.isError === true, duration = finite(result?.durationMs);
	const durationMs = !isPartial && duration !== undefined && duration >= 0 ? duration : undefined;
	const details = result?.details, diff = fields(details)?.diff;
	const calls = toolName === "codemode" ? fields(details)?.calls : undefined;
	const statuses = Array.isArray(calls) ? calls.map((call) => call?.status) : undefined;
	const meta = getCompactRendererMeta(fields(toolDefinition));
	const generic = meta?.generic ?? false;
	const params = Array.isArray(args) ? {} : fields(args) ?? {};
	const stats = !generic && toolName === "edit" && !isPartial && !isError && result ? extractEditDiffStats(result) : undefined;
	const shell = !generic && (toolName === "bash" || toolName === "powershell");
	const item: ToolItemSnapshot = {
		kind: "tool", ref: node, toolName, toolCallId, managed: !!meta, generic, fffKind: meta?.fffKind,
		expanded, isPartial, executionStarted, inCurrentRun, hasResult: !!result, isError, startedAt, endedAt, durationMs,
		isCancelled: !!(result && meta?.isCancelled(result)),
		hasNestedFailure: !!(result && meta?.hasNestedFailure(result)),
		hasImages: images || !!result?.content.some((block) => block?.type === "image"),
		detail: sanitizeStatus(generic ? genericDetail(params, cwd) : callDetail(toolName, params, cwd)),
		summary: !isPartial && result && meta ? sanitizeStatus(meta.summarize(result, params, durationMs, isError)) : "",
		liveTail: isPartial && result && shell ? tailResultLines(result, LIVE_TAIL_LINES).map((line) => line.replace(/\t/g, "   ")) : [],
		diffAdded: stats?.added, diffRemoved: stats?.removed,
	};
	// Live cards read their tools on every pulse. A new chunk alone cannot change the partition.
	const reuse = old?.isPartial && isPartial && old.expanded === expanded && old.managed === item.managed
		&& old.executionStarted === executionStarted && old.inCurrentRun === inCurrentRun && old.hasImages === item.hasImages;
	const blocks = result?.content.map(blockKey) ?? [];
	// Pi may reuse a result, its content array, or individual text blocks across updates.
	function current(run?: boolean) {
		if (result !== node.result || args !== node.args || argsComplete !== node.argsComplete || toolDefinition !== node.toolDefinition
			|| toolName !== node.toolName || toolCallId !== node.toolCallId || cwd !== (node.cwd ?? "") || run !== inCurrentRun
			|| expanded !== (node.expanded === true) || isPartial !== (node.isPartial !== false)
			|| executionStarted !== (node.executionStarted === true)
			|| images !== (Array.isArray(node.imageComponents) && node.imageComponents.length > 0)) return false;
		const timing = fields(node.rendererState);
		if (startedAt !== timing?.startedAt || endedAt !== timing?.endedAt) return false;
		if (!result) return true;
		if (isError !== (result.isError === true) || duration !== result.durationMs || details !== result.details
			|| diff !== fields(details)?.diff || blocks.length !== result.content?.length) return false;
		if (toolName === "codemode" && calls !== fields(details)?.calls) return false;
		if (Array.isArray(calls) && (statuses?.length !== calls.length || statuses.some((status, i) => status !== calls[i]?.status))) return false;
		for (let i = 0; i < blocks.length; i++) {
			if (blockKey(result.content[i]) !== blocks[i]) return false;
		}
		return true;
	}
	return { item: reuse ? Object.assign(old, item) : item, current };
}

function assistantFrameKind(item: AssistantItemSnapshot, working: boolean): MessageFrameKind {
	// A message that continues into tools, or ends on an error/truncation/abort, is not the turn's verdict.
	return item.hasToolCalls || item.hasErrorStop || (item.isStreaming && working) ? "intermediate" : "final";
}

function assistantReader(node: Fields) {
	const other = { kind: "other" as const, ref: node };
	let cached: {
		raw: unknown; content: unknown[]; length: number; slots: unknown; stop: unknown; hide: boolean;
		overridden: boolean; item: AssistantItemSnapshot;
	} | undefined;
	return (): TranscriptItemSnapshot => {
		const raw = fields(node.lastMessage);
		const content = raw?.content;
		if (!Array.isArray(content)) return other;
		const hide = node.hideThinkingBlock === true, isStreaming = node.isStreaming === true;
		const stop = raw?.stopReason;
		const overrides = node.thinkingVisibilityOverrides instanceof Map ? node.thinkingVisibilityOverrides : undefined;
		const overridden = !!overrides?.size;
		// Pi refreshes markdownSlots on updateContent, even when it reuses a settled message.
		// Streaming blocks and local visibility maps can change in place.
		if (cached && !isStreaming && !cached.item.isStreaming && !overridden && !cached.overridden
			&& cached.raw === raw && cached.content === content && cached.slots === node.markdownSlots
			&& cached.length === content.length && cached.hide === hide && cached.stop === stop) return cached.item;

		let hasVisibleText = false, hasVisibleThinking = false, hasHiddenThinking = false, hasCalls = false;
		let run = 0, nonEmpty = false;
		for (let i = 0; i < content.length; i++) {
			const part = content[i];
			if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) hasVisibleText = true;
			if (part?.type === "toolCall") hasCalls = true;
			if (part?.type !== "thinking") continue;
			nonEmpty ||= typeof part.thinking === "string" && !!part.thinking.trim();
			if (!nonEmpty || content[i + 1]?.type === "thinking") continue;
			if (overrides?.get(run) ?? hide) hasHiddenThinking = true;
			else hasVisibleThinking = true;
			run++;
			nonEmpty = false;
		}
		const hasErrorStop = stop === "length" || (!hasCalls && (stop === "aborted" || stop === "error"));
		const old = cached?.item;
		const item: AssistantItemSnapshot = old && cached?.hide === hide && old.hasErrorStop === hasErrorStop
			&& old.hasVisibleText === hasVisibleText && old.hasVisibleThinking === hasVisibleThinking
			&& old.hasHiddenThinking === hasHiddenThinking && old.isStreaming === isStreaming && old.hasToolCalls === hasCalls ? old : {
				kind: "assistant", ref: node, hasVisibleText, hasVisibleThinking, hasHiddenThinking, isStreaming, hasErrorStop,
				hasToolCalls: hasCalls, hasGlobalVisibleThinking: !hide && hasVisibleThinking,
			};
		cached = { raw, content, length: content.length, slots: node.markdownSlots, stop, hide, overridden, item };
		return item;
	};
}

export function formatGroupHeaderLine(
	source: GroupSummaryParts | ToolGroupSegment, theme: Theme, icons: IconGlyphs, expanded: boolean,
	width: number, padWidth: number, elapsed?: string, bright = true,
): string {
	const budget = Math.max(0, width);
	const ascii = icons.toolResult === "`-";
	const pad = " ".repeat(padWidth);
	const working = "tools" in source;
	const color = expanded && !working ? "muted" : "dim";
	const arrow = expanded ? (ascii ? "v" : "▾") : (ascii ? ">" : "▸");
	const sep = theme.fg(color, " · ");
	const duration = elapsed ? theme.fg(color, ` · ${elapsed}`) : "";
	const { failed, warnings } = working ? summarizeGroupCounts(source.tools)
		: { failed: source.failedCount, warnings: source.warningCount };
	const failure = failed ? theme.fg("error", `${failed} failed`) : "";
	const warning = warnings ? theme.fg("warning", plural(warnings, "warning")) : "";
	const status = (failure && sep + failure) + (warning && sep + warning);
	const fits = (line: string) => visibleWidth(line) <= budget;
	const timed = (line: string) => duration && fits(line + duration) ? line + duration : fits(line) ? line : "";
	const title = (body: string) => pad + theme.fg(color, `${arrow} ${body}`);
	let prefix: string, compact: string;
	if (working) {
		const marker = expanded ? theme.fg("muted", arrow) : theme.fg(bright ? "accent" : "dim", icons.toolCall);
		prefix = pad + marker + " ";
		compact = prefix + theme.fg("toolTitle", theme.bold("Working")) + theme.fg("dim", ` · ${plural(source.tools.length, "call")}`);
		const full = timed(compact + status);
		if (full) return full;
	} else {
		const { details, editCount, writeCount, hasDiff, diffAdded, diffRemoved } = source;
		const diff = hasDiff ? ` (${theme.fg("success", `+${diffAdded}`)} ${theme.fg("error", `−${diffRemoved}`)})` : "";
		const edit = editCount ? plural(editCount, "edit") : "";
		let body = title(source.headline);
		if (!details.length) body += diff;
		for (const part of details) body += sep + theme.fg(color, part) + (part === edit ? diff : "");
		const full = timed(body + status);
		if (full) return full;
		compact = title(source.compactHeadline);
		if (edit || writeCount) {
			const write = writeCount ? plural(writeCount, "write") : "";
			const tail = edit && write && hasDiff
				? compact + sep + theme.fg(color, edit) + diff + sep + theme.fg(color, write)
				: title([source.compactHeadline, edit, write].filter(Boolean).join(" · ")) + diff;
			const shorter = timed(tail + status);
			if (shorter) return shorter;
		}
		if (diff && fits(compact + diff + status)) return compact + diff + status;
		if (fits(compact + status)) return compact + status;
		prefix = title("");
	}
	if (!status) return truncateToWidth(compact, budget, "…");
	const badges = [
		failed && theme.fg("error", `${ascii ? "x" : "✗"}${failed}`),
		warnings && theme.fg("warning", `!${warnings}`),
	].filter(Boolean).join(" ");
	if (fits(compact + sep + badges)) return compact + sep + badges;
	if (working) {
		const short = prefix + theme.fg("toolTitle", theme.bold("Working")) + sep + badges;
		if (fits(short)) return short;
	}
	return truncateToWidth(prefix + badges, budget, "…");
}

export function renderLiveGroupLines(
	segment: ToolGroupSegment, theme: Theme, icons: IconGlyphs, width: number, padWidth: number,
	pulseBright: boolean, elapsed?: string, now = Date.now(),
): string[] {
	const ascii = icons.toolResult === "`-";
	const pad = " ".repeat(padWidth + 2);
	const budget = Math.max(0, width);
	const rows = ["", formatGroupHeaderLine(segment, theme, icons, segment.state === "expanded", width, padWidth, elapsed, pulseBright)];
	const { visible, hiddenEarlier, hiddenRunning, hiddenQueued } = selectLiveWindow(segment.tools);
	const branch = ascii ? "|-  " : "├  ";
	const last = ascii ? "`-  " : "└  ";
	const append = (line: string) => rows.push(truncateToWidth(line, budget, "…"));
	if (hiddenEarlier || hiddenRunning || hiddenQueued) {
		const parts = [
			hiddenEarlier && plural(hiddenEarlier, "earlier call"),
			hiddenRunning && `${hiddenRunning} more running`,
			hiddenQueued && `${hiddenQueued} more queued`,
		];
		append(pad + theme.fg("dim", branch + (ascii ? "... " : "… ") + parts.filter(Boolean).join(" · ")));
	}

	// Distribute three lines round-robin, newest shell first.
	const slots = visible.map(() => 0);
	let left = LIVE_TAIL_LINES;
	for (let round = 0; round < LIVE_TAIL_LINES && left; round++) {
		for (let i = visible.length - 1; i >= 0 && left; i--) {
			if (visible[i].executionStarted && isRunning(visible[i]) && visible[i].liveTail.length > round) {
				slots[i]++;
				left--;
			}
		}
	}
	for (const [i, tool] of visible.entries()) {
		const end = i === visible.length - 1;
		const prefix = pad + theme.fg("dim", end ? last : branch);
		const label = toolLabel(tool.toolName);
		const detail = tool.detail ? `(${tool.detail})` : "";
		const summary = tool.summary ? ` · ${tool.summary}` : "";
		if (isRunning(tool)) {
			const elapsed = tool.startedAt !== undefined && now >= tool.startedAt ? formatElapsedCompact(now - tool.startedAt) : "";
			append(prefix + theme.fg("warning", ascii ? "... " : "… ") + theme.fg("toolTitle", label)
				+ (detail && theme.fg("muted", detail)) + (elapsed && theme.fg("dim", " · " + elapsed)));
			const rail = end ? " ".repeat(visibleWidth(last)) : ascii ? "|   " : "│  ";
			for (let j = tool.liveTail.length - slots[i]; j < tool.liveTail.length; j++) {
				append(pad + theme.fg("dim", rail) + "  " + theme.fg("toolOutput", tool.liveTail[j]));
			}
		} else if (tool.isError || tool.isCancelled || tool.hasNestedFailure) {
			const tone = tool.isError ? "error" : "warning";
			const icon = tool.isError ? (ascii ? "x " : "✗ ") : "! ";
			const head = prefix + theme.fg(tone, icon) + theme.fg(tool.isError ? "toolTitle" : "dim", label);
			const suffix = summary && theme.fg(tone, summary);
			let args = detail && theme.fg("muted", detail);
			if (args && suffix && visibleWidth(head + args + suffix) > budget) {
				// Trim arguments before sacrificing the error reason.
				const room = budget - visibleWidth(head);
				const size = visibleWidth(suffix);
				const available = room - (size <= room ? size : Math.max(24, Math.floor(room * 0.6)));
				args = available >= 6 ? theme.fg("muted", `(${truncateToWidth(tool.detail, available - 2, "…")})`) : "";
			}
			append(head + args + suffix);
		} else {
			append(prefix + theme.fg("success", icons.done + " ") + theme.fg("dim", label + detail + summary));
		}
	}
	return rows;
}

interface GroupingOptions {
	getTui(): TUI | undefined;
	getTheme(): Theme;
	getGlyphs(): IconGlyphs;
	isEnabled(): boolean;
	isAgentWorking(): boolean;
	getToolsExpanded(): boolean;
	isMessageFrameEnabled?(): boolean;
	getMessageFrameMode?(): MessageFrameMode;
}

// Timing belongs to the first tool. A split or merge must use the span of the current tools.
function groupClock() {
	let start: number | undefined, end: number | undefined;
	let last: object | undefined, count = 0;
	return ({ tools, settled }: ToolGroupSegment, now: number): string | undefined => {
		let earliest = Infinity, lastStart = -Infinity, latest = -Infinity, complete = true;
		for (const tool of tools) {
			if (tool.startedAt === undefined) {
				if (settled) return undefined; // Untimed history mixed with live tools.
				continue;
			}
			earliest = Math.min(earliest, tool.startedAt);
			lastStart = Math.max(lastStart, tool.startedAt);
			const finish = tool.endedAt ?? (tool.durationMs === undefined ? undefined : tool.startedAt + tool.durationMs);
			if (finish === undefined || finish < tool.startedAt) complete = false;
			else latest = Math.max(latest, finish);
		}
		const ref = tools[tools.length - 1].ref;
		if (settled && complete && latest >= earliest) {
			start = earliest;
			end = latest;
		} else {
			if (settled && (start === undefined || (end !== undefined && (last !== ref || count !== tools.length)))) return;
			start = Math.min(start ?? (earliest === Infinity ? now : earliest), earliest);
			if (!settled) end = undefined;
			else end ??= latest >= lastStart ? latest : now;
		}
		last = ref;
		count = tools.length;
		return formatElapsedCompact(Math.max(0, (end ?? now) - start));
	};
}

function patchMethod<T extends object, K extends keyof T>(target: T, key: K, value: T[K]): () => void {
	const had = Object.prototype.hasOwnProperty.call(target, key);
	const original = target[key];
	target[key] = value;
	return () => {
		if (target[key] !== value) return;
		if (had) target[key] = original;
		else Reflect.deleteProperty(target, key);
	};
}

export type ToolGroupingHandle = ReturnType<typeof installToolGrouping>;

export function installToolGrouping(options: GroupingOptions) {
	let installed = true, epoch = 0, appearance = 0;
	let attached: Chat | undefined, restore: (() => void) | undefined;
	let expandedGroups = new WeakSet<object>(), expandedMembers = new WeakSet<object>();
	let cards = new WeakMap<object, ReturnType<typeof createCard>>();
	let frames = new WeakMap<object, AssistantFrame>();
	let groups = new WeakMap<object, MessageGroupFrame>();
	let currentRun: Set<string> | undefined;
	let priorComponents: WeakSet<object> | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let bright = true;
	let shadow = new Container();
	let items: TranscriptItemSnapshot[] = [];
	type Reader = (ids?: Set<string>, priorComponents?: WeakSet<object>) => TranscriptItemSnapshot;
	let readers = new WeakMap<object, Reader>();
	const slots: Reader[] = [];
	let frame: { epoch: number; working: boolean; expanded: boolean; live: boolean } | undefined;
	let theme: Theme, icons: IconGlyphs;

	function resetShadow() {
		epoch++;
		frame = undefined;
		shadow = new Container();
		items = [];
		slots.length = 0;
		clearInterval(timer);
		timer = undefined;
	}

	function createCard(segment: ToolGroupSegment) {
		const elapsed = groupClock();
		let cache: { width: number; pad: number; colors: Theme["colors"]; icon: string; appearance: number; lines: string[] } | undefined;
		const card: Component & { update(next: ToolGroupSegment): void } = {
			invalidate() { cache = undefined; },
			update(next) {
				if (cache && (!next.settled || segment.state !== next.state || next.tools.length !== segment.tools.length
					|| next.tools.some((tool, i) => tool !== segment.tools[i]))) cache = undefined;
				segment = next;
			},
			handleMouse(event) {
				if (!installed || !options.isEnabled() || event.y <= 0 || event.type !== "click"
					|| event.button !== "left" || event.shift || event.alt || event.ctrl) return;
				if (segment.state === "expanded") {
					for (const tool of segment.tools) expandedGroups.delete(tool.ref);
					for (const member of segment.members) expandedMembers.delete(member);
				} else {
					expandedGroups.add(segment.key);
					for (const member of segment.members) expandedMembers.add(member);
				}
				epoch++;
				options.getTui()?.requestRender();
				return { handled: true, render: true };
			},
			render(width) {
				const pad = Math.max(0, Math.floor(finite(fields(segment.key)?.outputPad) ?? 1));
				if (cache && cache.width === width && cache.pad === pad && cache.colors === theme.colors
					&& cache.icon === icons.toolResult && cache.appearance === appearance) return cache.lines;
				const now = Date.now();
				const duration = elapsed(segment, now);
				if (segment.state === "live") return renderLiveGroupLines(segment, theme, icons, width, pad, bright, duration, now);
				const summary = segment.settled ? buildGroupSummary(segment.tools) : segment;
				const lines = ["", formatGroupHeaderLine(summary, theme, icons, segment.state === "expanded", width, pad, duration)];
				if (segment.settled) cache = { width, pad, colors: theme.colors, icon: icons.toolResult, appearance, lines };
				return lines;
			},
		};
		return card;
	}

	function readerFor(child: Component): Reader {
		let reader = readers.get(child);
		if (!reader) {
			const node = child as Component & Fields;
			const other = { kind: "other" as const, ref: child };
			reader = isTool(node) ? toolReader(node) : isAssistant(node) ? assistantReader(node) : () => other;
			readers.set(child, reader);
		}
		return reader;
	}

	function layout(children: Component[]): boolean {
		theme = options.getTheme();
		icons = options.getGlyphs();
		const working = options.isAgentWorking(), expanded = options.getToolsExpanded();
		let dirty = frame?.epoch !== epoch || frame.working !== working || frame.expanded !== expanded || items.length !== children.length;
		for (let i = 0; i < children.length; i++) {
			if (items[i]?.ref !== children[i]) slots[i] = readerFor(children[i]);
			const item = slots[i](currentRun, priorComponents);
			if (item !== items[i]) {
				items[i] = item;
				dirty = true;
			}
		}
		if (!dirty && frame) return frame.live;
		slots.length = items.length = children.length;
		const segments = partitionTranscript(items, {
			isAgentWorking: working, toolsExpanded: expanded, expandedGroups, expandedMembers,
		});
		if (!expanded) expandedMembers = new WeakSet();
		const next: Component[] = [];
		let live = false;
		const framing = options.isMessageFrameEnabled?.() === true;
		const frameMode = framing ? options.getMessageFrameMode?.() ?? "each" : undefined;
		const byRef = new Map<object, TranscriptItemSnapshot>();
		if (framing) for (const item of items) byRef.set(item.ref, item);
		let groupKey: object | undefined;
		let groupChildren: Component[] = [];
		const flushGroup = () => {
			if (!groupKey) return;
			let group = groups.get(groupKey);
			if (!group) {
				group = createMessageGroupFrame(() => theme);
				groups.set(groupKey, group);
			}
			group.update(groupChildren);
			next.push(group);
			groupKey = undefined;
			groupChildren = [];
		};
		for (const segment of segments) {
			if (segment.kind === "passthrough") {
				const ref = segment.ref as Component;
				const item = framing ? byRef.get(segment.ref) : undefined;
				if (item?.kind === "assistant") {
					const kind = assistantFrameKind(item, working);
					if (frameMode === "group") {
						if (kind === "intermediate") {
							if (!groupKey) groupKey = segment.ref;
							groupChildren.push(ref);
							continue;
						}
						flushGroup();
						if (kind === "final") {
							let frame = frames.get(segment.ref);
							if (!frame) {
								frame = createAssistantFrame(ref, () => theme);
								frames.set(segment.ref, frame);
							}
							frame.update("final");
							next.push(frame);
							continue;
						}
						next.push(ref);
						continue;
					}
					if (frameMode === "final-only") {
						if (kind === "final") {
							let frame = frames.get(segment.ref);
							if (!frame) {
								frame = createAssistantFrame(ref, () => theme);
								frames.set(segment.ref, frame);
							}
							frame.update("final");
							next.push(frame);
							continue;
						}
						next.push(ref);
						continue;
					}
					let frame = frames.get(segment.ref);
					if (!frame) {
						frame = createAssistantFrame(ref, () => theme);
						frames.set(segment.ref, frame);
					}
					frame.update(kind);
					next.push(frame);
					continue;
				}
				if (frameMode === "group" && groupKey && item?.kind === "tool" && !item.hasImages) {
					groupChildren.push(ref);
					continue;
				}
				flushGroup();
				next.push(ref);
				continue;
			}
			live ||= !segment.settled;
			let card = cards.get(segment.key);
			if (card) card.update(segment);
			else {
				card = createCard(segment);
				cards.set(segment.key, card);
			}
			const segmentComponents: Component[] = [card];
			if (segment.state === "expanded") for (const member of segment.members) {
				expandedMembers.add(member);
				segmentComponents.push(member as Component);
			}
			if (frameMode === "group") {
				if (!groupKey) groupKey = segment.key;
				groupChildren.push(...segmentComponents);
			} else {
				next.push(...segmentComponents);
			}
		}
		flushGroup();
		shadow.children = next;
		frame = { epoch, working, expanded, live };
		return live;
	}

	function detach() {
		restore?.();
		if (attached) delete attached[PATCH_KEY];
		restore = attached = undefined;
		resetShadow();
	}

	function findChat() {
		const tui = options.getTui();
		return tui && findChatContainer(tui);
	}

	function ensureAttached(): boolean {
		if (!installed || !options.isEnabled()) return false;
		const chat = findChat();
		if (!chat) return false;
		if (chat === attached) return true;
		if (chat[PATCH_KEY]) return false;
		detach();
		const { render, handleMouse, invalidate } = chat;
		let active = true;
		const enabled = () => active && installed && options.isEnabled();
		const undoRender = patchMethod(chat, "render", function (this: Chat, width) {
			if (!enabled()) {
				if (active && frame) resetShadow();
				return render.call(this, width);
			}
			const live = layout(this.children);
			if (live && !timer) {
				bright = true;
				timer = setInterval(() => {
					bright = !bright;
					options.getTui()?.requestRender();
				}, 1000);
				timer.unref?.();
			} else if (!live && timer) {
				clearInterval(timer);
				timer = undefined;
			}
			return shadow.render(width);
		});
		const undoMouse = patchMethod(chat, "handleMouse", function (this: Chat, event) {
			if (!enabled()) return handleMouse.call(this, event);
			if (!frame) layout(this.children);
			return shadow.handleMouse(event);
		});
		const undoInvalidate = invalidate && patchMethod(chat, "invalidate", function (this: Chat) {
			invalidate.call(this);
			if (enabled()) appearance++;
		});
		chat[PATCH_KEY] = true;
		attached = chat;
		restore = () => {
			active = false;
			undoRender();
			undoMouse();
			undoInvalidate?.();
		};
		return true;
	}

	function resetSession() {
		resetShadow();
		expandedGroups = new WeakSet();
		expandedMembers = new WeakSet();
		cards = new WeakMap();
		frames = new WeakMap();
		groups = new Map();
		readers = new WeakMap();
		currentRun = undefined;
		priorComponents = undefined;
	}

	ensureAttached();
	return {
		ensureAttached,
		resetSession,
		refresh() {
			if (!installed) return;
			epoch++;
			if (!options.isEnabled()) resetShadow();
			else if (ensureAttached()) shadow.invalidate();
			options.getTui()?.requestRender();
		},
		beginRun() {
			currentRun = new Set();
			// IDs can repeat across runs, even if grouping is enabled only after the new run starts.
			priorComponents = new WeakSet((attached ?? findChat())?.children);
			epoch++;
		},
		endRun() {
			priorComponents = undefined;
			if (!currentRun?.size) return;
			currentRun.clear();
			epoch++;
		},
		noteRunToolCall(id: string) {
			currentRun ??= new Set();
			if (currentRun.has(id)) return;
			currentRun.add(id);
			epoch++;
		},
		cleanup() {
			if (!installed) return;
			installed = false;
			detach();
			resetSession();
			try {
				options.getTui()?.invalidate();
				options.getTui()?.requestRender();
			} catch { /* The TUI may already be tearing down. */ }
		},
	};
}
