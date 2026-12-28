import assert from "node:assert/strict";
import {
	createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, initTheme,
	SessionManager, SettingsManager, type AgentSessionRuntime, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";

export async function createPiHost(directory: string, extensionFactories: ExtensionFactory[], tuiMode: "regular" | "fullscreen" = "regular") {
	const { InteractiveMode } = await import(new URL(
		"./modes/interactive/interactive-mode.js",
		import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const settingsManager = SettingsManager.inMemory({ tuiMode, showHardwareCursor: false, theme: "dark" });
	settingsManager.setShowTerminalProgress(false);
	const runtime: AgentSessionRuntime = await createAgentSessionRuntime(async (options) => {
		const services = await createAgentSessionServices({
			cwd: options.cwd, agentDir: options.agentDir, settingsManager,
			resourceLoaderOptions: {
				noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true,
				extensionFactories,
			},
		});
		assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
		const result = await createAgentSessionFromServices({
			services, sessionManager: options.sessionManager, sessionStartEvent: options.sessionStartEvent,
		});
		return { ...result, services, diagnostics: services.diagnostics };
	}, { cwd: directory, agentDir: directory, sessionManager: SessionManager.inMemory(directory) });
	initTheme("dark");
	const host = new InteractiveMode(runtime, { tuiMode, initialThemeSetting: "dark" });
	return { runtime, host };
}

export async function disposePiHost({ runtime, host }: Awaited<ReturnType<typeof createPiHost>>) {
	try { await runtime.dispose(); } finally {
		try { host.stop(); } finally { host.ui.stop(); }
	}
}
