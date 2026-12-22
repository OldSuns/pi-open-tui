import { UserMessageComponent, type Theme, type ThemeColor, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	Container,
	MouseRegion,
	truncateToWidth,
	visibleWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { IconGlyphs } from "./icons.ts";
import {
	buildGroupSummary,
	formatElapsedCompact,
	partitionTranscript,
	selectLiveWindow,
	summarizeGroupCounts,
	type GroupSummaryParts,
	type ToolGroupSegment,
	type ToolItemSnapshot,
	type TranscriptItemSnapshot,
} from "./tool-group-model.ts";
import {
	callDetail,
	extractEditDiffStats,
	genericDetail,
	getCompactRendererMeta,
	tailLines,
	textOutput,
	toolLabel,
} from "./tool-view.ts";
import { sanitizeStatus } from "./utils.ts";

const PATCH_KEY = Symbol.for("pi-open-tui.tool-group");
const LIVE_TAIL_LINES = 3;
const PULSE_INTERVAL_MS = 1000;

type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];
type Args = Record<string, unknown>;

interface ChatContainerInternals {
	children: Component[];
	render(width: number): readonly string[];
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	invalidate?(): void;
	[PATCH_KEY]?: boolean;
}

interface StackLike {
	entries?: ReadonlyArray<{ component?: unknown }>;
	children?: unknown[];
	layoutRoot?: unknown;
}

interface ToolComponentInternals extends Component {
	toolName: string;
	toolCallId: string;
	args?: unknown;
	expanded?: unknown;
	isPartial?: unknown;
	executionStarted?: unknown;
	argsPending?: unknown;
	outputPad?: unknown;
	cwd?: unknown;
	toolDefinition?: unknown;
	rendererState?: unknown;
	result?: unknown;
	imageComponents?: unknown;
	setExpanded(expanded: boolean): void;
	updateDisplay(): void;
}

interface AssistantContentPart {
	type?: unknown;
	text?: unknown;
	thinking?: unknown;
}

interface AssistantMessageLike {
	content?: unknown;
	stopReason?: unknown;
}

interface AssistantComponentInternals extends Component {
	lastMessage?: unknown;
	hideThinkingBlock?: unknown;
	isStreaming?: unknown;
	thinkingVisibilityOverrides?: unknown;
	setHideThinkingBlock(hide: boolean): void;
	setHiddenThinkingLabel(label: string): void;
	updateContent(message: unknown, isStreaming?: boolean): void;
}

interface SegmentTiming {
	startedAt: number;
	endedAt?: number;
	lastToolRef: object;
	toolCount: number;
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

function isContainerLike(value: unknown): value is ChatContainerInternals {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return Array.isArray(candidate.children)
		&& typeof candidate.render === "function"
		&& typeof candidate.handleMouse === "function";
}

function isToolExecutionComponent(value: unknown): value is ToolComponentInternals {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.toolName === "string"
		&& typeof candidate.toolCallId === "string"
		&& typeof candidate.setExpanded === "function"
		&& typeof candidate.updateDisplay === "function"
		&& typeof candidate.render === "function";
}

function isAssistantMessageComponent(value: unknown): value is AssistantComponentInternals {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.setHideThinkingBlock === "function"
		&& typeof candidate.setHiddenThinkingLabel === "function"
		&& typeof candidate.updateContent === "function"
		&& typeof candidate.render === "function";
}

function isTranscriptChild(value: unknown): boolean {
	return isToolExecutionComponent(value)
		|| isAssistantMessageComponent(value)
		|| value instanceof UserMessageComponent;
}

function isEditorLike(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Record<string, unknown>;
	return typeof candidate.getText === "function"
		&& typeof candidate.setText === "function"
		&& typeof candidate.handleInput === "function";
}

function containsEditor(root: unknown): boolean {
	const pending: unknown[] = [root];
	const visited = new Set<object>();
	while (pending.length > 0) {
		const value = pending.pop();
		if (!value || typeof value !== "object" || visited.has(value)) continue;
		visited.add(value);
		if (isEditorLike(value)) return true;
		const node = value as StackLike;
		if (node.layoutRoot) pending.push(node.layoutRoot);
		if (Array.isArray(node.children)) pending.push(...node.children);
		if (Array.isArray(node.entries)) {
			for (const entry of node.entries) pending.push(entry?.component);
		}
	}
	return false;
}

function resolveEmptyDocumentChat(root: unknown): ChatContainerInternals | undefined {
	let doc: unknown = root;
	if (root && typeof root === "object") {
		const stack = root as StackLike;
		if (Array.isArray(stack.entries) && stack.entries.length > 0) {
			const viewport = stack.entries[0]?.component;
			if (isContainerLike(viewport) && viewport.children.length === 1) {
				doc = viewport.children[0];
			}
		}
	}
	if (!isContainerLike(doc) || doc.children.length !== 3) return undefined;
	if (!doc.children.every(isContainerLike)) return undefined;
	const candidate = doc.children[2] as unknown as ChatContainerInternals;
	if (containsEditor(candidate)) return undefined;
	return candidate;
}

/**
 * Locate Pi's transcript `chatContainer` from the active TUI tree.
 * Prefers a container already holding transcript components; on empty sessions,
 * verifies Pi's `[headerContainer, loadedResourcesContainer, chatContainer]` document layout.
 */
export function findChatContainer(tui: TUI): ChatContainerInternals | undefined {
	const pending: unknown[] = [tui];
	const visited = new Set<object>();
	while (pending.length > 0) {
		const value = pending.pop();
		if (!value || typeof value !== "object" || visited.has(value)) continue;
		visited.add(value);
		if (isContainerLike(value) && value.children.some(isTranscriptChild)) {
			return value;
		}
		const node = value as StackLike;
		if (node.layoutRoot) pending.push(node.layoutRoot);
		if (Array.isArray(node.children)) {
			for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
		}
		if (Array.isArray(node.entries)) {
			for (let i = node.entries.length - 1; i >= 0; i--) pending.push(node.entries[i]?.component);
		}
	}

	const root = tui as unknown as StackLike;
	return resolveEmptyDocumentChat(root.children?.[0]) ?? resolveEmptyDocumentChat(root.layoutRoot);
}

function isValidToolResult(value: unknown): value is ToolResult & { isError?: unknown; durationMs?: unknown } {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return Array.isArray(record.content);
}

interface CachedToolSnapshot {
	result: unknown;
	args: unknown;
	toolDefinition: unknown;
	cwd: string;
	expanded: boolean;
	executionStarted: boolean;
	inCurrentRun: boolean | undefined;
	imageCount: number;
	startedAt: number | undefined;
	endedAt: number | undefined;
	snapshot: ToolItemSnapshot;
}

const COMPLETED_TOOL_SNAPSHOTS = new WeakMap<ToolComponentInternals, CachedToolSnapshot>();

function snapshotTool(component: ToolComponentInternals, inCurrentRun?: boolean): ToolItemSnapshot {
	// Flush deferred streaming argument updates before reading args so live views never go stale.
	if (component.argsPending === true) {
		try {
			component.updateDisplay();
		} catch {
			// Leave the last committed display intact if an internal update fails.
		}
	}
	const def = component.toolDefinition && typeof component.toolDefinition === "object"
		? component.toolDefinition
		: undefined;
	const cwd = typeof component.cwd === "string" ? component.cwd : "";
	const expanded = component.expanded === true;
	const isPartial = component.isPartial !== false;
	const executionStarted = component.executionStarted === true;
	const result = isValidToolResult(component.result) ? component.result : undefined;
	const imageCount = Array.isArray(component.imageComponents) ? component.imageComponents.length : 0;
	const rendererState = typeof component.rendererState === "object" && component.rendererState !== null
		? (component.rendererState as Record<string, unknown>)
		: undefined;
	const startedAt = typeof rendererState?.startedAt === "number" && Number.isFinite(rendererState.startedAt)
		? rendererState.startedAt
		: undefined;
	const endedAt = typeof rendererState?.endedAt === "number" && Number.isFinite(rendererState.endedAt)
		? rendererState.endedAt
		: undefined;

	if (!isPartial && result !== undefined) {
		const cached = COMPLETED_TOOL_SNAPSHOTS.get(component);
		if (
			cached
			&& cached.result === result
			&& cached.args === component.args
			&& cached.toolDefinition === def
			&& cached.cwd === cwd
			&& cached.expanded === expanded
			&& cached.executionStarted === executionStarted
			&& cached.inCurrentRun === inCurrentRun
			&& cached.imageCount === imageCount
			&& cached.startedAt === startedAt
			&& cached.endedAt === endedAt
		) {
			return cached.snapshot;
		}
	}

	const meta = getCompactRendererMeta(def);
	const generic = meta?.generic ?? false;
	const fffKind = meta?.fffKind;
	const args: Args = typeof component.args === "object" && component.args !== null && !Array.isArray(component.args)
		? (component.args as Args)
		: {};
	const isError = result?.isError === true;
	const isCancelled = result ? (meta?.isCancelled(result) ?? false) : false;
	const hasNestedFailure = result ? (meta?.hasNestedFailure(result) ?? false) : false;
	const hasImages = Boolean(
		imageCount > 0
		|| result?.content.some((block) => typeof block === "object" && block !== null && block.type === "image"),
	);
	const durationMs = !isPartial && typeof result?.durationMs === "number"
		&& Number.isFinite(result.durationMs) && result.durationMs >= 0
		? result.durationMs
		: undefined;
	const detail = sanitizeStatus(generic ? genericDetail(args, cwd) : callDetail(component.toolName, args, cwd));
	const summary = !isPartial && result && meta
		? sanitizeStatus(meta.summarize(result, args, durationMs, isError))
		: "";
	const isShell = !generic && (component.toolName === "bash" || component.toolName === "powershell");
	const liveTail = isPartial && result && isShell
		? tailLines(textOutput(result), LIVE_TAIL_LINES).map(sanitizeStatus).filter(Boolean)
		: [];
	const diff = !generic && component.toolName === "edit" && !isPartial && !isError && result
		? extractEditDiffStats(result)
		: undefined;

	const snapshot: ToolItemSnapshot = {
		kind: "tool",
		ref: component,
		toolName: component.toolName,
		toolCallId: component.toolCallId,
		managed: meta !== undefined,
		generic,
		fffKind,
		expanded,
		isPartial,
		executionStarted,
		inCurrentRun,
		hasResult: result !== undefined,
		isError,
		isCancelled,
		hasNestedFailure,
		hasImages,
		detail,
		summary,
		liveTail,
		durationMs,
		startedAt,
		endedAt,
		diffAdded: diff?.added,
		diffRemoved: diff?.removed,
	};
	if (!isPartial && result !== undefined) {
		COMPLETED_TOOL_SNAPSHOTS.set(component, {
			result,
			args: component.args,
			toolDefinition: def,
			cwd,
			expanded,
			executionStarted,
			inCurrentRun,
			imageCount,
			startedAt,
			endedAt,
			snapshot,
		});
	}
	return snapshot;
}

function snapshotAssistant(component: AssistantComponentInternals): TranscriptItemSnapshot {
	const raw = component.lastMessage;
	if (!raw || typeof raw !== "object") {
		return { kind: "other", ref: component };
	}
	const message = raw as AssistantMessageLike;
	if (!Array.isArray(message.content)) {
		return { kind: "other", ref: component };
	}
	const content = message.content as AssistantContentPart[];
	const hasVisibleText = content.some(
		(part) => part?.type === "text" && typeof part.text === "string" && part.text.trim().length > 0,
	);
	const hasToolCalls = content.some((part) => part?.type === "toolCall");
	const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
	const hasErrorStop = stopReason === "length"
		|| (!hasToolCalls && (stopReason === "aborted" || stopReason === "error"));

	const hideDefault = component.hideThinkingBlock === true;
	const overrides = component.thinkingVisibilityOverrides instanceof Map
		? (component.thinkingVisibilityOverrides as Map<number, boolean>)
		: undefined;
	let hasVisibleThinking = false;
	let hasHiddenThinking = false;
	let runIndex = 0;
	for (let i = 0; i < content.length; i++) {
		if (content[i]?.type !== "thinking") continue;
		let nonEmpty = false;
		for (; i < content.length && content[i]?.type === "thinking"; i++) {
			const thinking = content[i]?.thinking;
			if (typeof thinking === "string" && thinking.trim().length > 0) nonEmpty = true;
		}
		i--;
		if (!nonEmpty) continue;
		const hidden = overrides?.get(runIndex) ?? hideDefault;
		runIndex++;
		if (hidden) hasHiddenThinking = true;
		else hasVisibleThinking = true;
	}

	return {
		kind: "assistant",
		ref: component,
		hasVisibleText,
		hasVisibleThinking,
		hasGlobalVisibleThinking: !hideDefault && hasVisibleThinking,
		hasHiddenThinking,
		isStreaming: component.isStreaming === true,
		hasErrorStop,
	};
}

function snapshotChild(child: Component, currentRunToolIds?: ReadonlySet<string>): TranscriptItemSnapshot {
	if (isToolExecutionComponent(child)) {
		return snapshotTool(child, currentRunToolIds ? currentRunToolIds.has(child.toolCallId) : undefined);
	}
	if (isAssistantMessageComponent(child)) return snapshotAssistant(child);
	return { kind: "other", ref: child };
}

function outputPadOf(component: object): number {
	const pad = (component as { outputPad?: unknown }).outputPad;
	return typeof pad === "number" && Number.isFinite(pad) ? Math.max(0, Math.floor(pad)) : 1;
}

function formatDiffBadge(summary: GroupSummaryParts, theme: Theme): string {
	if (!summary.hasDiff) return "";
	return ` (${theme.fg("success", `+${summary.diffAdded}`)} ${theme.fg("error", `−${summary.diffRemoved}`)})`;
}

/**
 * Format a single-line folded or expanded group header, degrading cleanly on narrow widths
 * while keeping total call count and file edit/write summaries visible as long as possible.
 */
export function formatGroupHeaderLine(
	summary: GroupSummaryParts,
	theme: Theme,
	icons: IconGlyphs,
	expanded: boolean,
	width: number,
	padWidth: number,
	elapsed?: string,
): string {
	const ascii = icons.toolResult === "`-";
	const chevron = expanded ? (ascii ? "v" : "▾") : (ascii ? ">" : "▸");
	const baseColor: ThemeColor = expanded ? "muted" : "dim";
	const pad = " ".repeat(padWidth);
	const diff = formatDiffBadge(summary, theme);
	const duration = elapsed ? ` · ${elapsed}` : "";
	const budget = Math.max(0, width);
	const sep = theme.fg(baseColor, " · ");
	const statusParts: string[] = [];
	const compactStatusParts: string[] = [];
	if (summary.failedCount > 0) {
		statusParts.push(theme.fg("error", `${summary.failedCount} failed`));
		compactStatusParts.push(theme.fg("error", `${ascii ? "x" : "✗"}${summary.failedCount}`));
	}
	if (summary.warningCount > 0) {
		statusParts.push(theme.fg("warning", plural(summary.warningCount, "warning")));
		compactStatusParts.push(theme.fg("warning", `!${summary.warningCount}`));
	}
	const hasStatus = statusParts.length > 0;
	const statusSuffix = hasStatus ? sep + statusParts.join(sep) : "";
	const compactStatusSuffix = hasStatus ? sep + compactStatusParts.join(" ") : "";
	const build = (body: string, includeDiff: boolean, includeDuration: boolean): string =>
		pad + theme.fg(baseColor, `${chevron} ${body}`)
		+ (includeDiff ? diff : "")
		+ statusSuffix
		+ (includeDuration && duration ? theme.fg(baseColor, duration) : "");

	// Insert the diff right next to the edit detail when mixed, or right after the headline when pure edit.
	const buildFull = (includeDuration: boolean): string => {
		if (summary.details.length === 0) {
			return build(summary.headline, summary.hasDiff, includeDuration);
		}
		const renderedDetails = summary.details.map((item) => {
			if (summary.hasDiff && summary.editCount > 0 && /^\d+ edits?$/.test(item)) {
				return theme.fg(baseColor, item) + diff;
			}
			return theme.fg(baseColor, item);
		});
		return pad + theme.fg(baseColor, `${chevron} ${summary.headline}`)
			+ sep + renderedDetails.join(sep)
			+ statusSuffix
			+ (includeDuration && duration ? theme.fg(baseColor, duration) : "");
	};

	const editWriteSummary: string[] = [];
	if (summary.editCount > 0) editWriteSummary.push(plural(summary.editCount, "edit"));
	if (summary.writeCount > 0) editWriteSummary.push(plural(summary.writeCount, "write"));
	const compactTail = editWriteSummary.length > 0 ? ` · ${editWriteSummary.join(" · ")}` : "";

	const buildCompact = (includeTail: boolean, includeDiff: boolean, includeDuration: boolean): string => {
		if (includeTail && summary.editCount > 0 && summary.writeCount > 0 && includeDiff) {
			return pad + theme.fg(baseColor, `${chevron} ${summary.compactHeadline}`)
				+ sep + theme.fg(baseColor, plural(summary.editCount, "edit")) + diff
				+ sep + theme.fg(baseColor, plural(summary.writeCount, "write"))
				+ statusSuffix
				+ (includeDuration && duration ? theme.fg(baseColor, duration) : "");
		}
		return build(summary.compactHeadline + (includeTail ? compactTail : ""), includeDiff, includeDuration);
	};

	const candidates = [
		buildFull(true),
		buildFull(false),
		...(compactTail ? [buildCompact(true, summary.hasDiff, true), buildCompact(true, summary.hasDiff, false)] : []),
		...(summary.hasDiff ? [buildCompact(false, true, false)] : []),
		buildCompact(false, false, false),
		...(hasStatus ? [
			pad + theme.fg(baseColor, `${chevron} ${summary.compactHeadline}`) + compactStatusSuffix,
			pad + theme.fg(baseColor, `${chevron} `) + compactStatusParts.join(" "),
		] : []),
	];
	for (const candidate of candidates) {
		if (visibleWidth(candidate) <= budget) return candidate;
	}
	return truncateToWidth(candidates[candidates.length - 1]!, budget, "…");
}

function formatWorkingHeader(
	segment: ToolGroupSegment,
	theme: Theme,
	icons: IconGlyphs,
	width: number,
	padWidth: number,
	pulseBright: boolean,
	elapsed?: string,
): string {
	const ascii = icons.toolResult === "`-";
	const pad = " ".repeat(padWidth);
	const budget = Math.max(0, width);
	const marker = segment.state === "expanded"
		? theme.fg("muted", ascii ? "v" : "▾")
		: theme.fg(pulseBright ? "accent" : "dim", icons.toolCall);
	const counts = summarizeGroupCounts(segment.tools);
	const headerStatus: string[] = [];
	const compactHeaderStatus: string[] = [];
	if (counts.failed > 0) {
		headerStatus.push(theme.fg("error", `${counts.failed} failed`));
		compactHeaderStatus.push(theme.fg("error", `${ascii ? "x" : "✗"}${counts.failed}`));
	}
	if (counts.warnings > 0) {
		headerStatus.push(theme.fg("warning", plural(counts.warnings, "warning")));
		compactHeaderStatus.push(theme.fg("warning", `!${counts.warnings}`));
	}
	const headerSep = theme.fg("dim", " · ");
	const headerPrefix = pad + marker + " " + theme.fg("toolTitle", theme.bold("Working"));
	const callCount = theme.fg("dim", ` · ${plural(segment.tools.length, "call")}`);
	const fullStatus = headerStatus.length > 0 ? headerSep + headerStatus.join(headerSep) : "";
	const shortStatus = compactHeaderStatus.length > 0 ? headerSep + compactHeaderStatus.join(" ") : "";
	const headerCandidates = [
		headerPrefix + callCount + fullStatus + (elapsed ? theme.fg("dim", ` · ${elapsed}`) : ""),
		headerPrefix + callCount + fullStatus,
		...(shortStatus ? [
			headerPrefix + callCount + shortStatus,
			headerPrefix + shortStatus,
			pad + marker + " " + compactHeaderStatus.join(" "),
		] : []),
	];
	return headerCandidates.find((candidate) => visibleWidth(candidate) <= budget)
		?? truncateToWidth(headerCandidates[headerCandidates.length - 1]!, budget, "…");
}

/** Prioritize running calls and fill the remaining window with recent completions. */
export function renderLiveGroupLines(
	segment: ToolGroupSegment,
	theme: Theme,
	icons: IconGlyphs,
	width: number,
	padWidth: number,
	pulseBright: boolean,
	elapsed?: string,
	now = Date.now(),
): string[] {
	const ascii = icons.toolResult === "`-";
	const pad = " ".repeat(padWidth);
	const budget = Math.max(0, width);
	const header = formatWorkingHeader(segment, theme, icons, width, padWidth, pulseBright, elapsed);
	const selection = selectLiveWindow(segment.tools);
	const rows: string[] = ["", header];
	const midBranch = ascii ? "|-  " : "├  ";
	const endBranch = ascii ? "`-  " : "└  ";
	const contRail = ascii ? "|   " : "│  ";
	const blankRail = " ".repeat(visibleWidth(endBranch));

	if (selection.hiddenEarlier > 0 || selection.hiddenRunning > 0) {
		const parts: string[] = [];
		if (selection.hiddenEarlier > 0) parts.push(`${plural(selection.hiddenEarlier, "earlier call")}`);
		if (selection.hiddenRunning > 0) parts.push(`${selection.hiddenRunning} more running`);
		const hint = `${pad}  ${theme.fg("dim", `${midBranch}${ascii ? "..." : "…"} ${parts.join(" · ")}`)}`;
		rows.push(truncateToWidth(hint, budget, "…"));
	}

	// Allocate at most LIVE_TAIL_LINES across visible running shells so concurrent shells stay bounded.
	const tailAllocations = new Array<number>(selection.visible.length).fill(0);
	let remainingTail = LIVE_TAIL_LINES;
	while (remainingTail > 0) {
		let progressed = false;
		for (let i = selection.visible.length - 1; i >= 0 && remainingTail > 0; i--) {
			const tool = selection.visible[i]!;
			const running = tool.isPartial || !tool.hasResult;
			if (!running || tailAllocations[i]! >= tool.liveTail.length) continue;
			tailAllocations[i]!++;
			remainingTail--;
			progressed = true;
		}
		if (!progressed) break;
	}

	for (let i = 0; i < selection.visible.length; i++) {
		const tool = selection.visible[i]!;
		const isLast = i === selection.visible.length - 1;
		const branch = isLast ? endBranch : midBranch;
		const rail = isLast ? blankRail : contRail;
		const running = tool.isPartial || !tool.hasResult;
		const label = toolLabel(tool.toolName);
		const detail = tool.detail ? `(${tool.detail})` : "";

		if (running) {
			const runIcon = ascii ? "..." : "…";
			const toolElapsed = tool.startedAt !== undefined && now >= tool.startedAt
				? ` · ${formatElapsedCompact(now - tool.startedAt)}`
				: "";
			const line = `${pad}  ${theme.fg("dim", branch)}`
				+ theme.fg("warning", `${runIcon} `)
				+ theme.fg("toolTitle", label)
				+ (detail ? theme.fg("muted", detail) : "")
				+ (toolElapsed ? theme.fg("dim", toolElapsed) : "");
			rows.push(truncateToWidth(line, budget, "…"));
			const allocated = tailAllocations[i]!;
			if (allocated > 0) {
				for (const tail of tool.liveTail.slice(-allocated)) {
					const tailLine = `${pad}  ${theme.fg("dim", rail)}  ${theme.fg("toolOutput", tail)}`;
					rows.push(truncateToWidth(tailLine, budget, "…"));
				}
			}
		} else if (tool.isError || tool.isCancelled || tool.hasNestedFailure) {
			const tone: ThemeColor = tool.isError ? "error" : "warning";
			const statusIcon = tool.isError ? (ascii ? "x " : "✗ ") : "! ";
			const prefix = `${pad}  ${theme.fg("dim", branch)}${theme.fg(tone, statusIcon)}`;
			const labelPart = theme.fg(tool.isError ? "toolTitle" : "dim", label);
			const summaryPart = tool.summary ? theme.fg(tone, ` · ${tool.summary}`) : "";
			const fullLine = prefix + labelPart + (detail ? theme.fg("muted", detail) : "") + summaryPart;
			if (visibleWidth(fullLine) <= budget || !tool.detail || !summaryPart) {
				rows.push(truncateToWidth(fullLine, budget, "…"));
			} else {
				// Trim long arguments first so the full error/warning summary stays intact whenever it fits,
				// and split remaining width when the summary itself exceeds the available row budget.
				const remaining = Math.max(0, budget - visibleWidth(prefix + labelPart));
				const summaryWidth = visibleWidth(summaryPart);
				const summaryReserve = summaryWidth <= remaining
					? summaryWidth
					: Math.min(summaryWidth, Math.max(24, Math.floor(remaining * 0.6)));
				const detailBudget = Math.max(0, remaining - summaryReserve);
				const fittedDetail = detailBudget >= 6
					? theme.fg("muted", `(${truncateToWidth(tool.detail, detailBudget - 2, "…")})`)
					: "";
				rows.push(truncateToWidth(prefix + labelPart + fittedDetail + summaryPart, budget, "…"));
			}
		} else {
			const summaryText = tool.summary ? ` · ${tool.summary}` : "";
			const line = `${pad}  ${theme.fg("dim", branch)}`
				+ theme.fg("success", `${icons.done} `)
				+ theme.fg("dim", `${label}${detail}${summaryText}`);
			rows.push(truncateToWidth(line, budget, "…"));
		}
	}
	return rows;
}

class GroupCardComponent implements Component {
	private segment!: ToolGroupSegment;
	private elapsed: string | undefined;
	private padWidth = 1;
	private pulseBright = true;
	private readonly getTheme: () => Theme;
	private readonly getGlyphs: () => IconGlyphs;
	private cache: {
		width: number;
		colors: Theme["colors"];
		toolCall: string;
		toolResult: string;
		signature: string;
		lines: string[];
	} | undefined;

	constructor(getTheme: () => Theme, getGlyphs: () => IconGlyphs) {
		this.getTheme = getTheme;
		this.getGlyphs = getGlyphs;
	}

	update(segment: ToolGroupSegment, padWidth: number, pulseBright: boolean, elapsed?: string): void {
		this.segment = segment;
		this.padWidth = padWidth;
		this.pulseBright = pulseBright;
		this.elapsed = elapsed;
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): string[] {
		const theme = this.getTheme();
		const icons = this.getGlyphs();
		if (this.segment.state === "live") {
			return renderLiveGroupLines(this.segment, theme, icons, width, this.padWidth, this.pulseBright, this.elapsed);
		}
		if (!this.segment.settled) {
			return ["", formatWorkingHeader(this.segment, theme, icons, width, this.padWidth, this.pulseBright, this.elapsed)];
		}
		const summary = buildGroupSummary(this.segment.tools);
		const expanded = this.segment.state === "expanded";
		const signature = `${expanded ? 1 : 0}\0${this.padWidth}\0${this.elapsed ?? ""}\0${summary.headline}\0${summary.compactHeadline}\0${summary.details.join("|")}\0${summary.hasDiff ? 1 : 0}\0${summary.diffAdded}\0${summary.diffRemoved}\0${summary.editCount}\0${summary.writeCount}\0${summary.failedCount}\0${summary.warningCount}`;
		if (
			this.cache
			&& this.cache.width === width
			&& this.cache.colors === theme.colors
			&& this.cache.toolCall === icons.toolCall
			&& this.cache.toolResult === icons.toolResult
			&& this.cache.signature === signature
		) {
			return this.cache.lines;
		}
		const header = formatGroupHeaderLine(summary, theme, icons, expanded, width, this.padWidth, this.elapsed);
		const rendered = ["", header];
		this.cache = {
			width,
			colors: theme.colors,
			toolCall: icons.toolCall,
			toolResult: icons.toolResult,
			signature,
			lines: rendered,
		};
		return rendered;
	}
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

export interface ToolGroupingHandle {
	ensureAttached(): boolean;
	refresh(): void;
	beginRun(): void;
	noteRunToolCall(toolCallId: string): void;
	resetSession(): void;
	cleanup(): void;
}

export function installToolGrouping(options: {
	getTui: () => TUI | undefined;
	getTheme: () => Theme;
	getGlyphs: () => IconGlyphs;
	isEnabled: () => boolean;
	isAgentWorking: () => boolean;
	getToolsExpanded: () => boolean;
}): ToolGroupingHandle {
	let installed = true;
	let attachedContainer: ChatContainerInternals | undefined;
	let restoreContainer: (() => void) | undefined;
	let shadowContainer = new Container();
	let expandedGroups = new WeakSet<object>();
	let expandedMembers = new WeakSet<object>();
	let segmentTimings = new WeakMap<object, SegmentTiming>();
	let widgets = new WeakMap<object, { card: GroupCardComponent; region: MouseRegion; latestTools: ToolItemSnapshot[]; latestMembers: object[] }>();
	let currentRunToolIds: Set<string> | undefined;
	let pulseTimer: ReturnType<typeof setInterval> | undefined;
	let pulseBright = true;

	const resetShadow = (): void => {
		// Replacing the Container drops cached childLines references from previous sessions or modes.
		shadowContainer = new Container();
	};

	const stopPulse = (): void => {
		if (pulseTimer) {
			clearInterval(pulseTimer);
			pulseTimer = undefined;
		}
	};

	const syncPulse = (hasLive: boolean): void => {
		if (!hasLive || !installed || !options.isEnabled()) {
			stopPulse();
			return;
		}
		if (!pulseTimer) {
			pulseBright = true;
			pulseTimer = setInterval(() => {
				pulseBright = !pulseBright;
				options.getTui()?.requestRender();
			}, PULSE_INTERVAL_MS);
			pulseTimer.unref?.();
		}
	};

	const getWidget = (key: object): { card: GroupCardComponent; region: MouseRegion; latestTools: ToolItemSnapshot[]; latestMembers: object[] } => {
		let entry = widgets.get(key);
		if (!entry) {
			const card = new GroupCardComponent(options.getTheme, options.getGlyphs);
			const holder: { card: GroupCardComponent; region: MouseRegion; latestTools: ToolItemSnapshot[]; latestMembers: object[] } = {
				card,
				region: undefined as unknown as MouseRegion,
				latestTools: [],
				latestMembers: [],
			};
			holder.region = new MouseRegion(card, (event) => {
				if (!installed || !options.isEnabled()) return undefined;
				if (event.type !== "click" || event.button !== "left" || event.shift || event.alt || event.ctrl) {
					return undefined;
				}
				// Row 0 is the blank spacing line above the group header.
				if (event.y <= 0) return undefined;
				const anyExpanded = expandedGroups.has(key) || holder.latestTools.some((tool) => expandedGroups.has(tool.ref));
				if (anyExpanded) {
					expandedGroups.delete(key);
					for (const tool of holder.latestTools) expandedGroups.delete(tool.ref);
					for (const member of holder.latestMembers) expandedMembers.delete(member);
				} else {
					expandedGroups.add(key);
					for (const member of holder.latestMembers) expandedMembers.add(member);
				}
				card.invalidate();
				options.getTui()?.requestRender();
				return { handled: true, render: true };
			});
			entry = holder;
			widgets.set(key, entry);
		}
		return entry;
	};

	const resolveElapsed = (segment: ToolGroupSegment): string | undefined => {
		const now = Date.now();
		const lastToolRef = segment.tools[segment.tools.length - 1]!.ref;
		const toolCount = segment.tools.length;
		const hasUntimedMember = segment.tools.some((tool) => tool.startedAt === undefined);
		const allMembersTimed = !hasUntimedMember && segment.tools.every((tool) =>
			tool.endedAt !== undefined || tool.durationMs !== undefined,
		);
		const earliestToolStart = segment.tools.reduce<number | undefined>((min, tool) => {
			if (tool.startedAt === undefined) return min;
			return min === undefined ? tool.startedAt : Math.min(min, tool.startedAt);
		}, undefined);
		const latestToolEnd = segment.tools.reduce<number | undefined>((max, tool) => {
			const candidate = tool.endedAt
				?? (tool.startedAt !== undefined && tool.durationMs !== undefined ? tool.startedAt + tool.durationMs : undefined);
			if (candidate === undefined) return max;
			return max === undefined ? candidate : Math.max(max, candidate);
		}, undefined);

		// A settled group mixing untimed historical tools with live tools has no truthful whole-group span.
		if (segment.settled && hasUntimedMember) return undefined;

		// When all timing evidence exists on the current settled members, recompute directly so
		// splitting or merging via Ctrl+T always reflects the current group's real span.
		if (segment.settled && allMembersTimed && earliestToolStart !== undefined && latestToolEnd !== undefined && latestToolEnd >= earliestToolStart) {
			segmentTimings.set(segment.key, { startedAt: earliestToolStart, endedAt: latestToolEnd, lastToolRef, toolCount });
			return formatElapsedCompact(latestToolEnd - earliestToolStart);
		}

		let timing = segmentTimings.get(segment.key);
		if (!timing) {
			if (!segment.settled) {
				timing = { startedAt: earliestToolStart ?? now, lastToolRef, toolCount };
				segmentTimings.set(segment.key, timing);
			} else {
				return undefined;
			}
		} else {
			if (earliestToolStart !== undefined && earliestToolStart < timing.startedAt) {
				timing.startedAt = earliestToolStart;
			}
		}

		if (segment.settled) {
			// Reuse a previously observed fallback end time only for the exact same member span.
			if (timing.lastToolRef !== lastToolRef || timing.toolCount !== toolCount) {
				if (timing.endedAt !== undefined) return undefined;
				timing.lastToolRef = lastToolRef;
				timing.toolCount = toolCount;
			}
			timing.endedAt ??= latestToolEnd !== undefined && latestToolEnd >= timing.startedAt ? latestToolEnd : now;
			return formatElapsedCompact(Math.max(0, timing.endedAt - timing.startedAt));
		}
		timing.endedAt = undefined;
		timing.lastToolRef = lastToolRef;
		timing.toolCount = toolCount;
		return formatElapsedCompact(Math.max(0, now - timing.startedAt));
	};

	const rebuildShadow = (container: ChatContainerInternals): boolean => {
		const toolsExpanded = options.getToolsExpanded();
		const snapshots = container.children.map((child) => snapshotChild(child, currentRunToolIds));
		const segments = partitionTranscript(snapshots, {
			isAgentWorking: options.isAgentWorking(),
			toolsExpanded,
			expandedGroups,
			expandedMembers,
		});
		const nextChildren: Component[] = [];
		const nextExpandedMembers = toolsExpanded ? undefined : new WeakSet<object>();
		let hasLive = false;
		for (const segment of segments) {
			if (segment.kind === "passthrough") {
				nextChildren.push(segment.ref as Component);
				continue;
			}
			if (!segment.settled) hasLive = true;
			const widget = getWidget(segment.key);
			widget.latestTools = segment.tools;
			widget.latestMembers = segment.members;
			const padWidth = outputPadOf(segment.key);
			const elapsed = resolveElapsed(segment);
			widget.card.update(segment, padWidth, pulseBright, elapsed);
			nextChildren.push(widget.region);
			if (segment.state === "expanded") {
				for (const member of segment.members) {
					nextExpandedMembers?.add(member);
					nextChildren.push(member as Component);
				}
			}
		}
		if (nextExpandedMembers) expandedMembers = nextExpandedMembers;
		shadowContainer.children = nextChildren;
		return hasLive;
	};

	const detach = (): void => {
		stopPulse();
		restoreContainer?.();
		restoreContainer = undefined;
		if (attachedContainer) {
			delete attachedContainer[PATCH_KEY];
			attachedContainer = undefined;
		}
		resetShadow();
	};

	const attachTo = (container: ChatContainerInternals): boolean => {
		if (container === attachedContainer) return true;
		if (container[PATCH_KEY]) return false;
		detach();

		const originalRender = container.render;
		const originalHandleMouse = container.handleMouse;
		const originalInvalidate = container.invalidate;
		let active = true;

		const restores = [
			patchMethod(container, "render", function (this: ChatContainerInternals, width: number) {
				if (!active || !installed || !options.isEnabled()) {
					stopPulse();
					if (shadowContainer.children.length > 0) resetShadow();
					return originalRender.call(this, width);
				}
				const hasLive = rebuildShadow(this);
				syncPulse(hasLive);
				return shadowContainer.render(width);
			}),
			patchMethod(container, "handleMouse", function (this: ChatContainerInternals, event: TuiMouseEvent) {
				if (!active || !installed || !options.isEnabled()) {
					return originalHandleMouse?.call(this, event);
				}
				// Dispatch against the layout already rendered on screen; build cleanly if never rendered yet.
				if (shadowContainer.children.length === 0 && this.children.length > 0) {
					resetShadow();
					rebuildShadow(this);
				}
				return shadowContainer.handleMouse(event);
			}),
			...(typeof originalInvalidate === "function" ? [
				patchMethod(container, "invalidate", function (this: ChatContainerInternals) {
					originalInvalidate.call(this);
					if (active && installed && options.isEnabled()) shadowContainer.invalidate();
				}),
			] : []),
		];

		container[PATCH_KEY] = true;
		attachedContainer = container;
		restoreContainer = () => {
			active = false;
			for (const undo of restores) undo();
		};
		return true;
	};

	const ensureAttached = (): boolean => {
		if (!installed || !options.isEnabled()) return false;
		const tui = options.getTui();
		if (!tui) return false;
		const container = findChatContainer(tui);
		if (!container) return false;
		return attachTo(container);
	};

	const refresh = (): void => {
		if (!installed) return;
		if (options.isEnabled()) {
			ensureAttached();
			shadowContainer.invalidate();
		} else {
			stopPulse();
			resetShadow();
		}
		options.getTui()?.requestRender();
	};

	const beginRun = (): void => {
		currentRunToolIds = new Set();
	};

	const noteRunToolCall = (toolCallId: string): void => {
		currentRunToolIds ??= new Set();
		currentRunToolIds.add(toolCallId);
	};

	const resetSession = (): void => {
		stopPulse();
		expandedGroups = new WeakSet();
		expandedMembers = new WeakSet();
		segmentTimings = new WeakMap();
		widgets = new WeakMap();
		currentRunToolIds = undefined;
		resetShadow();
	};

	if (options.isEnabled()) ensureAttached();

	return {
		ensureAttached,
		refresh,
		beginRun,
		noteRunToolCall,
		resetSession,
		cleanup(): void {
			if (!installed) return;
			installed = false;
			detach();
			resetSession();
			try {
				options.getTui()?.invalidate();
				options.getTui()?.requestRender();
			} catch {
				// The TUI may already be tearing down during shutdown.
			}
		},
	};
}
