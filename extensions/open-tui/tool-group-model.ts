export const DEFAULT_LIVE_WINDOW = 3;
export const MAX_CONCURRENT_LIVE_WINDOW = 5;

export type ToolKind = "read" | "search" | "shell" | "edit" | "write" | "codemode" | "tool_search" | "other";

export interface ToolItemSnapshot {
	kind: "tool";
	ref: object;
	toolName: string;
	toolCallId: string;
	managed: boolean;
	generic: boolean;
	fffKind?: "grep" | "find";
	expanded: boolean;
	isPartial: boolean;
	executionStarted: boolean;
	hasResult: boolean;
	isError: boolean;
	isCancelled: boolean;
	hasNestedFailure?: boolean;
	inCurrentRun?: boolean;
	hasImages: boolean;
	detail: string;
	summary: string;
	liveTail: string[];
	durationMs?: number;
	startedAt?: number;
	endedAt?: number;
	diffAdded?: number;
	diffRemoved?: number;
}

export interface AssistantItemSnapshot {
	kind: "assistant";
	ref: object;
	hasVisibleText: boolean;
	hasVisibleThinking: boolean;
	/** True when thinking is visible globally (Ctrl+T / default show-thinking), not only via local click. */
	hasGlobalVisibleThinking?: boolean;
	hasHiddenThinking: boolean;
	isStreaming: boolean;
	hasErrorStop: boolean;
}

export interface OtherItemSnapshot {
	kind: "other";
	ref: object;
}

export type TranscriptItemSnapshot = ToolItemSnapshot | AssistantItemSnapshot | OtherItemSnapshot;
export type GroupState = "live" | "folded" | "expanded";

export interface ToolGroupSegment {
	kind: "group";
	/** Stable identity of the first tool, even when a preceding assistant is absorbed. */
	key: object;
	state: GroupState;
	tools: ToolItemSnapshot[];
	/** Original child refs in display order, including absorbed assistants. */
	members: object[];
	hiddenThinkingCount: number;
	/** Independent of whether the user expanded this group. */
	settled: boolean;
}

export interface PassthroughSegment {
	kind: "passthrough";
	ref: object;
}

export type TranscriptSegment = ToolGroupSegment | PassthroughSegment;

export interface PartitionOptions {
	isAgentWorking: boolean;
	toolsExpanded: boolean;
	expandedGroups: { has(key: object): boolean };
	/** Member refs belonging to currently expanded groups; keeps globally visible thinking in place. */
	expandedMembers?: { has(ref: object): boolean };
}

function isUnfinished(tool: ToolItemSnapshot): boolean {
	return tool.isPartial || !tool.hasResult;
}

function isRunning(tool: ToolItemSnapshot): boolean {
	return isUnfinished(tool);
}

function isToolOnlyAssistant(item: TranscriptItemSnapshot): item is AssistantItemSnapshot {
	return item.kind === "assistant" && !item.hasVisibleText && !item.hasErrorStop;
}

function hasGlobalVisibleThinking(item: AssistantItemSnapshot): boolean {
	return item.hasGlobalVisibleThinking ?? item.hasVisibleThinking;
}

function isAbsorbableAssistant(
	item: TranscriptItemSnapshot,
	expandedMembers?: { has(ref: object): boolean },
): item is AssistantItemSnapshot {
	if (!isToolOnlyAssistant(item)) return false;
	if (!hasGlobalVisibleThinking(item)) return true;
	return expandedMembers?.has(item.ref) === true;
}

function isHardBoundary(
	item: TranscriptItemSnapshot,
	expandedMembers?: { has(ref: object): boolean },
): boolean {
	return item.kind === "other" || (item.kind === "assistant" && !isAbsorbableAssistant(item, expandedMembers));
}

function isOrphanedPending(tool: ToolItemSnapshot, index: number, activeTailStart: number, isAgentWorking: boolean): boolean {
	if (!isUnfinished(tool) || tool.executionStarted) return false;
	if (tool.inCurrentRun === true) return false;
	if (tool.inCurrentRun === false) return true;
	return !(isAgentWorking && index >= activeTailStart);
}

function isEligibleTool(
	item: TranscriptItemSnapshot,
	index: number,
	activeTailStart: number,
	isAgentWorking: boolean,
): item is ToolItemSnapshot {
	return item.kind === "tool"
		&& item.managed
		&& !item.hasImages
		&& !isOrphanedPending(item, index, activeTailStart, isAgentWorking);
}

export function partitionTranscript(
	items: readonly TranscriptItemSnapshot[],
	options: PartitionOptions,
): TranscriptSegment[] {
	if (options.toolsExpanded) return items.map(({ ref }) => ({ kind: "passthrough", ref }));

	// Keep the last group live between requests, even while Pi renders a separate thinking peek.
	let tail = items.length;
	while (tail > 0 && isAbsorbableAssistant(items[tail - 1], options.expandedMembers)) tail--;

	// Any unfinished, unstarted tool before the latest non-absorbable boundary belongs to an earlier turn.
	let activeTailStart = 0;
	for (let i = items.length - 1; i >= 0; i--) {
		if (isHardBoundary(items[i], options.expandedMembers)) {
			activeTailStart = i + 1;
			break;
		}
	}

	const segments: TranscriptSegment[] = [];
	let index = 0;
	while (index < items.length) {
		const current = items[index];
		const startsWithAssistant = isAbsorbableAssistant(current, options.expandedMembers);
		const startsWithTool = isEligibleTool(current, index, activeTailStart, options.isAgentWorking)
			&& (!current.expanded || options.expandedGroups.has(current.ref));
		if (!startsWithAssistant && !startsWithTool) {
			segments.push({ kind: "passthrough", ref: items[index++].ref });
			continue;
		}

		// Look ahead across the maximal contiguous candidate span to see if any member tool anchors
		// an expanded group. This keeps an earlier individually-expanded tool from splitting an
		// expanded run and ensures globally visible thinking is never absorbed into a folded/live run.
		let runExpanded = false;
		for (let probe = index; probe < items.length; probe++) {
			const item = items[probe];
			if (isAbsorbableAssistant(item, options.expandedMembers)) continue;
			if (!isEligibleTool(item, probe, activeTailStart, options.isAgentWorking)) break;
			if (options.expandedGroups.has(item.ref)) {
				runExpanded = true;
				break;
			}
		}

		if (!runExpanded && isToolOnlyAssistant(current) && hasGlobalVisibleThinking(current)) {
			segments.push({ kind: "passthrough", ref: items[index++].ref });
			continue;
		}

		const start = index;
		let end = start;
		let key: object | undefined;
		const tools: ToolItemSnapshot[] = [];
		while (index < items.length) {
			const item = items[index];
			if (isAbsorbableAssistant(item, options.expandedMembers)) {
				if (!runExpanded && hasGlobalVisibleThinking(item)) break;
				index++;
				continue;
			}
			if (!isEligibleTool(item, index, activeTailStart, options.isAgentWorking)) break;
			if (!runExpanded && item.expanded) break;
			key ??= item.ref;
			tools.push(item);
			index++;
			end = index;
		}

		if (tools.length > 0 && key) {
			const settled = !tools.some(isRunning) && !(options.isAgentWorking && end === tail);
			const members: object[] = [];
			let hiddenThinkingCount = 0;
			for (let i = start; i < end; i++) {
				const item = items[i];
				members.push(item.ref);
				if (item.kind === "assistant" && item.hasHiddenThinking) hiddenThinkingCount++;
			}
			segments.push({
				kind: "group", key, tools, members, hiddenThinkingCount, settled,
				state: runExpanded ? "expanded" : settled ? "folded" : "live",
			});
		}
		// An assistant belongs to the following tool. Leave trailing or isolated assistants intact.
		for (let i = end; i < index; i++) segments.push({ kind: "passthrough", ref: items[i].ref });
		// Ensure progress if we stopped immediately on an individually expanded non-anchor tool.
		if (index === start) {
			segments.push({ kind: "passthrough", ref: items[index++].ref });
		}
	}
	return segments;
}

export interface LiveWindowSelection {
	visible: ToolItemSnapshot[];
	hiddenEarlier: number;
	hiddenRunning: number;
}

export function selectLiveWindow(
	tools: readonly ToolItemSnapshot[],
	defaultLimit = DEFAULT_LIVE_WINDOW,
	maxConcurrent = MAX_CONCURRENT_LIVE_WINDOW,
): LiveWindowSelection {
	const running = tools.reduce((count, tool) => count + Number(isRunning(tool)), 0);
	const hiddenRunning = Math.max(0, running - maxConcurrent);
	const completedSlots = Math.max(0, defaultLimit - (running - hiddenRunning));
	const hiddenEarlier = Math.max(0, tools.length - running - completedSlots);
	// Skip the oldest calls of each kind without reordering interleaved completions.
	let skipRunning = hiddenRunning;
	let skipCompleted = hiddenEarlier;
	const visible = tools.filter((tool) => isRunning(tool) ? skipRunning-- <= 0 : skipCompleted-- <= 0);
	return { visible, hiddenEarlier, hiddenRunning };
}

export function classifyToolKind(toolName: string, generic: boolean, fffKind?: "grep" | "find"): ToolKind {
	if (generic) return fffKind === "grep" || fffKind === "find" ? "search" : "other";
	switch (toolName) {
		case "read":
		case "edit":
		case "write":
		case "codemode":
		case "tool_search":
			return toolName;
		case "grep":
		case "find":
		case "ls":
			return "search";
		case "bash":
		case "powershell":
			return "shell";
		default:
			return "other";
	}
}

export interface GroupSummaryCounts {
	total: number;
	reads: number;
	searches: number;
	shells: number;
	edits: number;
	writes: number;
	codemodes: number;
	toolSearches: number;
	others: number;
	failed: number;
	warnings: number;
	diffAdded: number;
	diffRemoved: number;
	hasDiff: boolean;
}

const COUNT_FIELDS = {
	read: "reads",
	search: "searches",
	shell: "shells",
	edit: "edits",
	write: "writes",
	codemode: "codemodes",
	tool_search: "toolSearches",
	other: "others",
} as const;

function isLineCount(value: number | undefined): value is number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function summarizeGroupCounts(tools: readonly ToolItemSnapshot[]): GroupSummaryCounts {
	const counts: GroupSummaryCounts = {
		total: tools.length, reads: 0, searches: 0, shells: 0, edits: 0, writes: 0,
		codemodes: 0, toolSearches: 0, others: 0, failed: 0, warnings: 0,
		diffAdded: 0, diffRemoved: 0, hasDiff: false,
	};
	for (const tool of tools) {
		const kind = classifyToolKind(tool.toolName, tool.generic, tool.fffKind);
		counts[COUNT_FIELDS[kind]]++;
		if (!isRunning(tool)) {
			if (tool.isError) counts.failed++;
			else if (tool.isCancelled || tool.hasNestedFailure) counts.warnings++;
		}
		if (kind === "edit" && !tool.isError && isLineCount(tool.diffAdded) && isLineCount(tool.diffRemoved)) {
			counts.diffAdded += tool.diffAdded;
			counts.diffRemoved += tool.diffRemoved;
			counts.hasDiff = true;
		}
	}
	return counts;
}

export interface GroupSummaryParts {
	headline: string;
	details: string[];
	compactHeadline: string;
	diffAdded: number;
	diffRemoved: number;
	hasDiff: boolean;
	editCount: number;
	writeCount: number;
	failedCount: number;
	warningCount: number;
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

export function buildGroupSummary(tools: readonly ToolItemSnapshot[]): GroupSummaryParts {
	const counts = summarizeGroupCounts(tools);
	const { total, reads, searches, shells, edits, writes, codemodes, toolSearches, others, failed, warnings } = counts;
	const hasIssues = failed > 0 || warnings > 0;
	let headline = "Worked";
	const details: string[] = [];
	if (total && reads === total) headline = hasIssues ? plural(reads, "read") : `Read ${plural(reads, "file")}`;
	else if (total && shells === total) headline = `Ran ${plural(shells, "command")}`;
	else if (total && edits === total) headline = hasIssues ? plural(edits, "edit") : `Edited ${plural(edits, "file")}`;
	else if (total && writes === total) headline = hasIssues ? plural(writes, "write") : `Wrote ${plural(writes, "file")}`;
	else if (total && codemodes === total) headline = `Ran ${plural(codemodes, "script")}`;
	else {
		if (searches && reads + searches === total && !hasIssues) headline = "Explored";
		if (reads) details.push(plural(reads, "read"));
		if (searches) details.push(plural(searches, "search", "searches"));
		if (shells) details.push(plural(shells, "shell"));
		if (edits) details.push(plural(edits, "edit"));
		if (writes) details.push(plural(writes, "write"));
		if (codemodes) details.push(plural(codemodes, "script"));
		if (toolSearches) details.push(plural(toolSearches, "tool search", "tool searches"));
		if (others) details.push(plural(others, "tool"));
	}
	return {
		headline, details, compactHeadline: plural(total, "call"),
		diffAdded: counts.diffAdded, diffRemoved: counts.diffRemoved, hasDiff: counts.hasDiff,
		editCount: edits, writeCount: writes,
		failedCount: failed, warningCount: warnings,
	};
}

export function formatElapsedCompact(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	return `${Math.floor(ms / 60_000)}m ${Math.floor(ms / 1000) % 60}s`;
}
