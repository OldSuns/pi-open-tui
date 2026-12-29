import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { agentDirectory, plainTheme as theme } from "./fixtures/test-helpers.ts";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, initTheme, type MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import { extensionEvents } from "./fixtures/events.ts";
import { ScrollView } from "@earendil-works/pi-tui";
import { theme as piTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { DEFAULT_CONFIG } from "../extensions/open-tui/config.ts";
import { estimateDeltaTokens, formatTurnTelemetry, TurnTelemetryTracker } from "../extensions/open-tui/telemetry.ts";

function makeMessage(output = 20, input = 50, cacheWrite = 0, cacheRead = 0): AssistantMessage {
	const totalTokens = input + output + cacheWrite + cacheRead;
	return {
		role: "assistant", content: [{ type: "text", text: "response" }], api: "openai-completions", provider: "openai", model: "gpt-4",
		usage: { input, output, cacheRead, cacheWrite, totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: totalTokens * 0.000004 } },
		stopReason: "stop", timestamp: Date.now(),
	};
}

function update(
	message: AssistantMessage,
	assistantMessageEvent: MessageUpdateEvent["assistantMessageEvent"] = { type: "text_delta", contentIndex: 0, delta: "x", partial: message },
): MessageUpdateEvent {
	return { type: "message_update", message, assistantMessageEvent };
}

function startTurn(tracker: TurnTelemetryTracker, message: AssistantMessage, turnIndex = 0): void {
	tracker.handle({ type: "turn_start", turnIndex, timestamp: Date.now() });
	tracker.handle({ type: "message_start", message });
}

function endTurn(tracker: TurnTelemetryTracker, message: AssistantMessage, turnIndex = 0) {
	tracker.handle({ type: "message_end", message });
	return tracker.handle(turnEnd(message, turnIndex));
}

function turnEnd(message: AssistantMessage, turnIndex = 0) {
	return {
		type: "turn_end" as const, turnIndex, message, toolResults: [], messageEntryId: "", toolResultEntryIds: [], entries: [], continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
		outcome: "completed" as const,
	};
}

function measure(updates: readonly number[], endMs = 800, output = 20) {
	let now = 0;
	const tracker = new TurnTelemetryTracker(() => now);
	const message = makeMessage(output);
	tracker.handle({ type: "turn_start", turnIndex: 0, timestamp: Date.now() });
	if (!updates.length) now = endMs;
	tracker.handle({ type: "message_start", message });
	for (now of updates) tracker.handle(update(message));
	now = endMs;
	return endTurn(tracker, message)!;
}

test("computes full generation rate, TTFT and cost", () => {
	const telemetry = measure([4000, 4100], 5000);
	assert.deepEqual(telemetry, {
		tps: 4, ttftMs: 4000, totalMs: 5000, inputTokens: 50, outputTokens: 20, cacheReadTokens: 0, stallMs: 0, stallCount: 0,
		rateUsdPerMTokens: 4, generationMs: 5000, totalTokens: 70, costUsd: 0.00028, measurementMs: 5000,
	});
	assert.equal(
		formatTurnTelemetry(telemetry!, theme, DEFAULT_CONFIG.telemetry, "ascii"),
		"> TPS 4.0 tok/s | ~ TTFT 4.0s | + 5.0s | ↑ 50 | ↓ 20 | $4.00/M",
	);
	assert.equal(
		formatTurnTelemetry(telemetry, theme, DEFAULT_CONFIG.telemetry, "unicode", "minimal"),
		"TPS 4.0 tok/s | TTFT 4.0s | ✓ 5.0s | ↑ 50 | ↓ 20 | $4.00/M",
	);
});

test("invalid token counts and costs are normalized", () => {
	const tracker = new TurnTelemetryTracker();
	const message = makeMessage();
	Object.assign(message.usage, { input: Infinity, totalTokens: null, cost: { total: NaN } });
	startTurn(tracker, message);
	tracker.handle({ type: "message_end", message });
	const next = makeMessage();
	Object.assign(next.usage, { output: undefined, cost: undefined });
	tracker.handle({ type: "message_start", message: next });
	const stats = endTurn(tracker, next)!;
	assert.deepEqual([stats.inputTokens, stats.outputTokens, stats.totalTokens, stats.costUsd, stats.rateUsdPerMTokens], [50, 20, 70, 0, null]);
});

test("TPS reflects stream duration, non-streamed turns and stalls", () => {
	const { tps, ttftMs, generationMs, measurementMs } = measure([], 5000);
	assert.deepEqual([tps, ttftMs, generationMs, measurementMs], [4, 5000, 5000, 5000]);
	assert.equal(measure([0], 0).tps, null);
	assert.equal(measure([100], 800, 0).tps, null);
	assert.equal(measure([100, 200], 300, 3000).tps, 10_000);
	assert.equal(measure([100, 700]).tps, measure([100, 200, 300, 400, 500, 700]).tps);
	const hidden = { ...DEFAULT_CONFIG.telemetry, tps: false, ttft: false, duration: false, tokens: false, stalls: false, cost: false };
	assert.equal(formatTurnTelemetry(measure([100]), theme, hidden, "ascii"), "");
	const stalled = measure([100, 1200, 2300, 2400, 3500], 3600);
	assert.deepEqual([stalled.tps, stalled.stallMs, stalled.stallCount], [5.6, 3300, 2]);
	assert.match(formatTurnTelemetry(stalled, theme, DEFAULT_CONFIG.telemetry, "ascii"), /! stall 2x \/ 3\.3s/);
});

test("only meaningful stream deltas define TTFT and stalls", () => {
	let now = 0;
	const tracker = new TurnTelemetryTracker(() => now);
	const message = makeMessage();
	startTurn(tracker, message);
	now = 100;
	tracker.handle(update(message, { type: "start", partial: message }));
	now = 200;
	tracker.handle(update(message, { type: "text_start", contentIndex: 0, partial: message }));
	for (now of [700, 800, 900]) tracker.handle(update(message));
	now = 10_000;
	tracker.handle(update(message, { type: "done", reason: "stop", message }));
	now = 10_100;
	const telemetry = endTurn(tracker, message)!;
	assert.deepEqual([telemetry.ttftMs, telemetry.stallMs, telemetry.stallCount], [700, 0, 0]);
});

test("multi-turn aggregation excludes tool gaps and counts cache writes as input", () => {
	for (const gap of [0, 10_000]) {
		let now = 0;
		const tracker = new TurnTelemetryTracker(() => now);
		tracker.handle({ type: "agent_start" });
		const turns = [[makeMessage(5, 20), 150], [makeMessage(20, 50), 600], [makeMessage(30, 90, 27009, 5000), 700]] as const;
		for (const [index, [message, duration]] of turns.entries()) {
			startTurn(tracker, message, index);
			now += 100;
			tracker.handle(update(message));
			now += duration - 100;
			endTurn(tracker, message, index);
			now += gap;
		}
		const stats = tracker.handle({ type: "agent_settled", aborted: false })!;
		assert.deepEqual([stats.tps, stats.measurementMs, stats.inputTokens, stats.outputTokens, stats.cacheReadTokens, stats.totalTokens],
			[37.9, 1450, 27169, 55, 5000, 32224]);
		assert.match(formatTurnTelemetry(stats, theme, DEFAULT_CONFIG.telemetry, "ascii"), /↑ 32k \(U 27k \+ R 5\.0k\) \| ↓ 55/);
	}
});

test("open-tui notifies once on settlement and scopes peek to the active assistant", async (t) => {
	const terminalWidth = 120;
	// pi-sidebar renders the transcript next to a 36-column sidebar without changing terminal.columns.
	const transcriptWidth = terminalWidth - 36;
	const notifications: string[] = [];
	const globalLabelUpdates: Array<string | undefined> = [];
	const thought = `**${"x".repeat(200)}**`;
	const assistant = { role: "assistant", content: [{ type: "thinking", thinking: thought }] };
	const thinkingComponents = Array.from({ length: 2 }, () => new AssistantMessageComponent(undefined, true));
	const getThinkingLabel = (component: AssistantMessageComponent) =>
		(component as unknown as { hiddenThinkingLabel: string }).hiddenThinkingLabel;
	const tui = {
		mode: "fullscreen",
		terminal: { columns: terminalWidth, rows: 24, write() {} },
		children: [{ children: thinkingComponents }],
		getShowHardwareCursor: () => false,
		setShowHardwareCursor() {},
		invalidate() {},
		requestRender() {},
	};
	const ui = {
		notify: (message: string) => notifications.push(message),
		setHiddenThinkingLabel(label?: string) {
			globalLabelUpdates.push(label);
			for (const component of thinkingComponents) component.setHiddenThinkingLabel(label ?? "Thinking...");
		},
	};
	const previousColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
	const { agentDir, path } = agentDirectory(t);
	await writeFile(path, JSON.stringify({ ...DEFAULT_CONFIG, thinkingPeek: { lines: 2 } }), "utf8");
	initTheme();
	for (const component of thinkingComponents) component.updateContent(assistant as unknown as AssistantMessage);
	// Rows of the hidden-thinking block, without the leading Spacer.
	const renderPeekRows = (width: number) =>
		new ScrollView(thinkingComponents[1]!, { scrollbar: "always" }).render(width).length - 1;

	// Git/runtime probes spawn in cwd; keeping them out of agentDir lets Windows delete it cleanly.
	const { emit } = extensionEvents(tmpdir(), { ...ui, theme: piTheme }, tui);
	const delta = (delta: string) => emit("message_update", {
		type: "message_update", message: assistant, assistantMessageEvent: { type: "thinking_delta", delta },
	});
	try {
		Object.defineProperty(process.stdout, "columns", { configurable: true, value: terminalWidth });
		await emit("session_start");
		const message = makeMessage();
		await emit("agent_start");
		await emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
		await emit("message_start", { type: "message_start", message });
		await emit("message_update", update(message));
		await emit("message_end", { type: "message_end", message });
		await emit("turn_end", turnEnd(message));
		assert.equal(notifications.length, 0);
		await emit("agent_settled", { type: "agent_settled", aborted: false });
		assert.equal(notifications.length, 1);
		assert.match(notifications[0], /TPS .*TTFT/);
		await emit("agent_start");
		await emit("turn_start");
		await emit("message_start", { type: "message_start", message: assistant });
		await delta(thought);
		assert.equal(renderPeekRows(transcriptWidth), 2, "the peek rows must fit the sidebar-narrowed transcript");
		const currentLabel = getThinkingLabel(thinkingComponents[1]!);
		assert.match(currentLabel, /think/);
		assert.ok(!currentLabel.includes("**"));
		assert.equal(getThinkingLabel(thinkingComponents[0]!), "Thinking...");
		assert.equal(renderPeekRows(terminalWidth), 2, "the peek must rebuild when the transcript width changes");
		assert.notEqual(getThinkingLabel(thinkingComponents[1]!), currentLabel);
		assert.equal(renderPeekRows(transcriptWidth), 2);
		assistant.content[0]!.thinking += "y";
		await delta("y");
		renderPeekRows(transcriptWidth);
		const streamedLabel = getThinkingLabel(thinkingComponents[1]!);
		assert.notEqual(streamedLabel, currentLabel, "each thinking delta must update the label immediately");

		await emit("agent_settled");
		await emit("agent_start");
		const updatesAfterNewTaskStart = globalLabelUpdates.length;
		await new Promise((resolve) => setTimeout(resolve, 350));

		assert.ok(globalLabelUpdates.slice(updatesAfterNewTaskStart).every(label => label !== undefined));
		assert.equal(getThinkingLabel(thinkingComponents[1]!), streamedLabel, "the label must not animate without a delta");
	} finally {
		if (previousColumns) Object.defineProperty(process.stdout, "columns", previousColumns);
		else Reflect.deleteProperty(process.stdout, "columns");
		await emit("session_shutdown");
	}
});

test("estimates CJK and mixed script token counts", () => {
	assert.deepEqual(["abcdefgh", "你好世界", "こんにちは안녕", "ab你好"].map(estimateDeltaTokens), [2, 4, 7, 2.5]);
});

test("live TPS tracks the trailing window of the streaming message", () => {
	let now = 0;
	const tracker = new TurnTelemetryTracker(() => now);
	const message = makeMessage();
	const live = () => tracker.getLiveTps()?.tps;
	assert.equal(tracker.getLiveTps(), null);
	startTurn(tracker, message);
	assert.equal(tracker.getLiveTps(), null);

	// First chunk after TTFT is only the baseline, so its burst is not counted.
	now = 1000;
	tracker.handle(update(message, { type: "text_delta", contentIndex: 0, delta: "x".repeat(400), partial: message }));
	assert.equal(tracker.getLiveTps(), null);

	const types = ["text_delta", "thinking_delta", "toolcall_delta"] as const;
	for (const [chunks, chars, tps] of [[30, 40, 100], [25, 4, 10]]) {
		for (let i = 0; i < chunks; i++) {
			now += 100;
			tracker.handle(update(message, { type: types[i % 3], contentIndex: 0, delta: "x".repeat(chars), partial: message }));
		}
		assert.deepEqual(tracker.getLiveTps(), { tps, stale: false });
	}

	// Stall: no deltas, the rate decays, and reads zero once the window holds no output.
	const beforeStall = live()!;
	now += 1000;
	const decayed = live()!;
	assert.ok(decayed > 0 && decayed < beforeStall);
	now += 1000;
	assert.equal(live(), 0);
	now -= 1000;

	// Between messages (tool execution, next TTFT) the last rate stays as stale.
	tracker.handle({ type: "message_end", message });
	assert.deepEqual(tracker.getLiveTps(), { tps: decayed, stale: true });
	endTurn(tracker, message);
	startTurn(tracker, message, 1);
	now += 100;
	tracker.handle(update(message));
	assert.deepEqual(tracker.getLiveTps(), { tps: decayed, stale: true });
	now += 100;
	tracker.handle(update(message, { type: "text_delta", contentIndex: 0, delta: "x".repeat(20), partial: message }));
	assert.deepEqual(tracker.getLiveTps(), { tps: 50, stale: false });

	// The run is over: nothing carries into the next one.
	endTurn(tracker, message, 1);
	tracker.handle({ type: "agent_settled", aborted: false });
	assert.equal(tracker.getLiveTps(), null);
});
