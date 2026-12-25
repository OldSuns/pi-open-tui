import type { AssistantItemSnapshot, ToolItemSnapshot } from "../../extensions/open-tui/tool-group-model.ts";

let nextId = 0;

export function tool(toolName = "read", fields: Partial<ToolItemSnapshot> = {}): ToolItemSnapshot {
	const toolCallId = String(++nextId);
	return {
		kind: "tool", ref: { toolCallId }, toolName, toolCallId, managed: true, generic: false,
		expanded: false, isPartial: false, executionStarted: true, hasResult: true,
		isError: false, isCancelled: false, hasImages: false, detail: "", summary: "", liveTail: [],
		...fields,
	};
}

export function assistant(fields: Partial<AssistantItemSnapshot> = {}): AssistantItemSnapshot {
	return {
		kind: "assistant", ref: { id: ++nextId }, hasVisibleText: false, hasVisibleThinking: false,
		hasToolCalls: false, hasHiddenThinking: false, isStreaming: false, hasErrorStop: false, ...fields,
	};
}
