import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

export const plainTheme = {
	colors: {}, fg: (_: string, text: string) => text, bg: (_: string, text: string) => text,
	bold: (text: string) => text, italic: (text: string) => text,
} as unknown as Theme;

export function mouseEvent(type: TuiMouseEvent["type"], x: number, y: number, overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
	return { type, button: "left", x, y, screenX: x, screenY: y, width: 40, height: 10, shift: false, alt: false, ctrl: false, ...overrides };
}

export function temporaryDirectory(t: TestContext, prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	// Async retries let exiting Git/runtime child processes release directory handles on Windows.
	t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
	return directory;
}

export function preserveEnvironment(t: TestContext, keys: readonly string[]): void {
	const previous = keys.map((key) => [key, process.env[key]] as const);
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

export function agentDirectory(t: TestContext, agentDir = temporaryDirectory(t, "open-tui-agent-")) {
	preserveEnvironment(t, ["PI_CODING_AGENT_DIR"]);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { agentDir, path: join(agentDir, "open-tui.json") };
}

export function cursorTui() {
	const writes: string[] = [], visibility: boolean[] = [];
	const tui = {
		terminal: { columns: 80, rows: 24, write: (data: string) => writes.push(data) },
		requestRender() {},
		getShowHardwareCursor: () => visibility.at(-1) ?? false,
		setShowHardwareCursor: (value: boolean) => { visibility.push(value); },
	} as unknown as TUI;
	return { tui, visibility, writes };
}
