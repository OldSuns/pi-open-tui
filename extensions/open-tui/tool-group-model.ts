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
	/** The message continues into tool work, so its text is intermediate narration. */
	hasToolCalls: boolean;
	/** True when thinking is visible globally (Ctrl+T / default show-thinking), not only via local click. */
	hasGlobalVisibleThinking?: boolean;
	hasHiddenThinking: boolean;
	isStreaming: boolean;
	hasErrorStop: boolean;
}

export type TranscriptItemSnapshot = ToolItemSnapshot | AssistantItemSnapshot | { kind: "other"; ref: object };

export interface ToolGroupSegment {
	kind: "group";
	key: object;
	state: "live" | "folded" | "expanded";
	tools: ToolItemSnapshot[];
	members: object[];
	hiddenThinkingCount: number;
	settled: boolean;
}

export type TranscriptSegment = ToolGroupSegment | { kind: "passthrough"; ref: object };

export interface PartitionOptions {
	isAgentWorking: boolean;
	toolsExpanded: boolean;
	expandedGroups: Pick<WeakSet<object>, "has">;
	expandedMembers?: Pick<WeakSet<object>, "has">;
}

export function isRunning(tool: ToolItemSnapshot): boolean {
	return tool.isPartial || !tool.hasResult;
}

function globalThinking(item: AssistantItemSnapshot): boolean {
	return item.hasGlobalVisibleThinking ?? item.hasVisibleThinking;
}

export function partitionTranscript(items: readonly TranscriptItemSnapshot[], options: PartitionOptions): TranscriptSegment[] {
	const { toolsExpanded, isAgentWorking, expandedGroups, expandedMembers } = options;
	const passthrough = ({ ref }: TranscriptItemSnapshot) => ({ kind: "passthrough" as const, ref });
	if (toolsExpanded) return items.map(passthrough);

	const bridges = (item: TranscriptItemSnapshot) => item.kind === "assistant" && !item.hasVisibleText
		&& !item.hasErrorStop && (!globalThinking(item) || expandedMembers?.has(item.ref));
	let tail = items.length;
	while (tail && bridges(items[tail - 1])) tail--;
	// An unstarted call can only belong to this turn after the last visible message.
	let active = tail;
	while (active && (items[active - 1].kind === "tool" || bridges(items[active - 1]))) active--;

	const segments: TranscriptSegment[] = [];
	let index = 0;
	while (index < items.length) {
		// Scan each candidate span once. An expanded anchor anywhere in it keeps native details in place.
		let end = index;
		let expanded = false;
		while (end < items.length) {
			const item = items[end];
			if (item.kind === "tool") {
				if (!item.managed || item.hasImages) break;
				if (isRunning(item) && !item.executionStarted && !(item.inCurrentRun ?? (isAgentWorking && end >= active))) break;
				expanded ||= expandedGroups.has(item.ref);
			} else if (!bridges(item)) break;
			end++;
		}
		while (index < end) {
			const start = index;
			let last = start;
			const tools: ToolItemSnapshot[] = [];
			while (index < end) {
				const item = items[index];
				if (item.kind === "tool") {
					if (!expanded && item.expanded) break;
					tools.push(item);
					last = index + 1;
				} else if (!expanded && item.kind === "assistant" && globalThinking(item)) break;
				index++;
			}
			if (tools.length) {
				const settled = !(isAgentWorking && last === tail) && !tools.some(isRunning);
				const members: object[] = [];
				let hiddenThinkingCount = 0;
				for (let i = start; i < last; i++) {
					const item = items[i];
					members.push(item.ref);
					if (item.kind === "assistant" && item.hasHiddenThinking) hiddenThinkingCount++;
				}
				segments.push({
					kind: "group", key: tools[0].ref, tools, members, hiddenThinkingCount, settled,
					state: expanded ? "expanded" : settled ? "folded" : "live",
				});
			}
			// Trailing assistants belong to the next tool, never to the preceding one.
			while (last < index) segments.push(passthrough(items[last++]));
			if (index < end) segments.push(passthrough(items[index++]));
		}
		if (index < items.length) segments.push(passthrough(items[index++]));
	}
	return segments;
}

export function selectLiveWindow(
	tools: readonly ToolItemSnapshot[],
	defaultLimit = DEFAULT_LIVE_WINDOW,
	maxConcurrent = MAX_CONCURRENT_LIVE_WINDOW,
) {
	let running = 0, queued = 0;
	for (const tool of tools) {
		if (!isRunning(tool)) continue;
		if (tool.executionStarted) running++;
		else queued++;
	}
	const hiddenRunning = Math.max(0, running - maxConcurrent);
	const remaining = Math.max(0, defaultLimit - Math.min(running, maxConcurrent));
	const hiddenQueued = Math.max(0, queued - remaining);
	const completedSlots = Math.max(0, remaining - queued);
	const hiddenEarlier = Math.max(0, tools.length - running - queued - completedSlots);
	// Keep the next queued calls and newest runners/completions in transcript order.
	let skipRunning = hiddenRunning;
	let takeQueued = queued - hiddenQueued;
	let skipCompleted = hiddenEarlier;
	const visible = tools.filter((tool) => {
		if (!isRunning(tool)) return skipCompleted-- <= 0;
		return tool.executionStarted ? skipRunning-- <= 0 : takeQueued-- > 0;
	});
	return { visible, hiddenEarlier, hiddenRunning, hiddenQueued };
}

export function classifyToolKind(name: string, generic: boolean, fffKind?: "grep" | "find"): ToolKind {
	if (generic) return fffKind ? "search" : "other";
	if (name === "bash" || name === "powershell") return "shell";
	if (name === "grep" || name === "find" || name === "ls") return "search";
	if (name === "read" || name === "edit" || name === "write" || name === "codemode" || name === "tool_search") return name;
	return "other";
}

const COUNT_FIELDS = {
	read: "reads", search: "searches", shell: "shells", edit: "edits",
	write: "writes", codemode: "codemodes", tool_search: "toolSearches", other: "others",
} as const;

function isLineCount(value: number | undefined): value is number {
	return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function summarizeGroupCounts(tools: readonly ToolItemSnapshot[]) {
	const counts = {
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

export type GroupSummaryParts = ReturnType<typeof buildGroupSummary>;

export function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

export function buildGroupSummary(tools: readonly ToolItemSnapshot[]) {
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
