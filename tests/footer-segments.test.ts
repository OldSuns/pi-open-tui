import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { hostname } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { agentDirectory } from "./fixtures/test-helpers.ts";
import { refreshRepository } from "./fixtures/git.ts";
import { type AgentSession, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createPiHost, disposePiHost } from "./fixtures/pi-host.ts";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import openTui from "../extensions/open-tui/index.ts";
import { DEFAULT_CONFIG, type OpenTuiConfig } from "../extensions/open-tui/config.ts";
import type { FooterBuiltinSegment, FooterPosition, FooterSegment, FooterStateMessage } from "../extensions/open-tui/footer-segments.ts";
import { clearRuntimeCache } from "../extensions/open-tui/runtime.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";

interface Contributor {
	pi: ExtensionAPI;
	ctx?: ExtensionContext;
	state: FooterStateMessage;
	announcements: FooterStateMessage[];
	starts: string[];
	shutdowns: string[];
}

async function withHost(
	t: TestContext,
	contributorFirst: boolean,
	run: (fixture: Awaited<ReturnType<typeof createHost>>) => Promise<void>,
	options: { extension?: ExtensionFactory; mode?: "regular" | "fullscreen"; branch?: string; nodeProject?: boolean } = {},
) {
	const { branch, extension, mode = "regular" } = options;
	const { agentDir: directory } = agentDirectory(t, branch ? refreshRepository(t, branch).cwd : undefined);
	if (options.nodeProject) await writeFile(join(directory, "package.json"), "{}");
	const fixture = await createHost(directory, contributorFirst, extension ? [extension] : [], mode);
	try {
		await run(fixture);
		assert.deepEqual(fixture.errors, []);
	} finally {
		await disposePiHost(fixture);
	}
}

async function createHost(directory: string, contributorFirst: boolean, additionalExtensions: ExtensionFactory[], tuiMode: "regular" | "fullscreen") {
	const config = structuredClone(DEFAULT_CONFIG);
	Object.assign(config, { header: false, copyButtons: false, icons: { mode: "ascii" }, thinkingPeek: { lines: 0 } });
	Object.assign(config.footerSegments, { gitBranch: false, gitStatus: false, runtime: false });
	await writeFile(join(directory, "open-tui.json"), JSON.stringify(config), "utf8");
	const contributors: Contributor[] = [];
	const errors: string[] = [];
	const contributorFactory = (pi: ExtensionAPI) => {
		const contributor: Contributor = { pi, state: { available: false }, announcements: [], starts: [], shutdowns: [] };
		contributors.push(contributor);
		pi.events.on("open-tui:footer:state", (data) => {
			assert.ok(typeof data === "object" && data !== null && "available" in data);
			const state = data as FooterStateMessage;
			if (state.available) assert.equal(typeof state.lifecycle, "string");
			contributor.state = state;
			contributor.announcements.push(state);
		});
		pi.on("session_start", (event, ctx) => {
			contributor.ctx = ctx;
			contributor.starts.push(event.reason);
			pi.events.emit("open-tui:footer:query", undefined);
		});
		pi.on("session_shutdown", (event) => {
			contributor.shutdowns.push(event.reason);
			contributor.ctx = undefined;
		});
	};
	const { runtime, host } = await createPiHost(directory, contributorFirst
		? [contributorFactory, ...additionalExtensions, openTui]
		: [openTui, contributorFactory, ...additionalExtensions], tuiMode);
	if (tuiMode === "fullscreen") {
		const { createChatViewport } = await import(new URL(
			"./modes/interactive/chat-viewport.js",
			import.meta.resolve("@earendil-works/pi-coding-agent"),
		).href);
		const viewport = createChatViewport({
			document: host.documentContainer, pendingMessages: host.pendingMessagesContainer, status: host.statusContainer,
			widgetsAbove: host.widgetContainerAbove, editor: host.editorContainer, widgetsBelow: host.widgetContainerBelow, footer: host.footerContainer,
		});
		host.transcriptScrollView = viewport.transcript;
		host.fullscreenLayoutRoot = viewport.root;
	}
	host.mountInteractiveTui(host.renderer, [
		host.documentContainer, host.pendingMessagesContainer, host.statusContainer,
		host.widgetContainerAbove, host.editorContainer, host.widgetContainerBelow, host.footerContainer,
	]);
	host.setupKeyHandlers();
	host.setupEditorSubmitHandler();
	const bind = (session: AgentSession) => session.bindExtensions({
		uiContext: host.createExtensionUIContext(), mode: "tui", onError: (error) => errors.push(`${error.event}: ${error.error}`),
	});
	runtime.setBeforeSessionInvalidate(() => host.resetExtensionUI());
	runtime.setRebindSession(bind);
	await bind(runtime.session);
	const current = () => contributors.at(-1)!;
	const lifecycle = () => {
		const state = current().state;
		assert.ok(state.available, "Footer protocol is unavailable");
		return state.lifecycle;
	};
	const publish = (segment: FooterSegment, token = lifecycle()) => {
		current().pi.events.emit("open-tui:footer:set", { lifecycle: token, ...segment });
	};
	const remove = (key: string, token = lifecycle()) => {
		current().pi.events.emit("open-tui:footer:remove", { lifecycle: token, key });
	};
	const footer = (width = 240): string[] => host.footerContainer.render(width);
	const frame = (width = 240): string[] => host.editor.render(width);
	const readConfig = async (): Promise<OpenTuiConfig> => JSON.parse(await readFile(join(directory, "open-tui.json"), "utf8"));
	const toggle = async (tab: "General" | "Footer", label: string) => {
		const command = runtime.session.extensionRunner.getCommand("open-tui");
		assert.ok(command);
		const pending = command.handler("", runtime.session.extensionRunner.createCommandContext());
		await nextTurn();
		assert.equal(host.ui.hasOverlay(), true);
		const overlay = host.ui.getFocusedComponent();
		assert.ok(overlay?.handleInput);
		if (tab === "Footer") for (let i = 0; i < 2; i++) overlay.handleInput("\t");
		const selected = () => (overlay.render(120) as string[]).map(stripAnsi).find((line) => line.includes("→ "));
		for (let step = 0; step < 24 && !selected()?.includes(label); step++) overlay.handleInput("\x1b[B");
		assert.ok(selected()?.includes(label), label);
		overlay.handleInput(" ");
		overlay.handleInput("\x1b");
		await pending;
		assert.equal(host.ui.hasOverlay(), false);
	};
	return { runtime, host, directory, errors, contributors, current, lifecycle, publish, remove, footer, frame, toggle, readConfig };
}

function assertOrder(text: string, labels: readonly string[]): void {
	let previous = -1;
	for (const label of labels) {
		const index = text.indexOf(label);
		assert.ok(index > previous, `${label} must appear after the preceding item in ${text}`);
		previous = index;
	}
}

const anchors: readonly FooterBuiltinSegment[] = [
	"cwd", "hostname", "sessionName", "git", "runtime", "timer", "context", "model", "tokens", "cost",
];

test("real Pi fits setStatus entries and trims the tail first", async (t) => {
	await withHost(t, true, async ({ current, footer, frame, publish, toggle }) => {
		await toggle("Footer", "Show beside model");
		const builtins = stripAnsi(footer()[1]!).trim().replace(/ {2,}/, " ");
		const baseWidth = visibleWidth(builtins);
		publish({ key: "plugin", position: { after: "model" }, text: "PLUGIN" });
		const ui = current().ctx!.ui;
		ui.setStatus("z", "TRAILING");
		ui.setStatus("a", "FIRST");

		const modelRow = (suffix: string) => {
			const width = baseWidth + visibleWidth(suffix);
			const rows = footer(width).map(stripAnsi);
			assert.equal(rows.length, 2);
			assert.ok(visibleWidth(rows[1]!) <= width);
			return rows[1]!;
		};
		assert.match(modelRow(" · PLUGIN · FIRST · TRAILING"), /unknown · PLUGIN · FIRST · TRAILING /);
		assert.match(modelRow(" · PLUGIN · FIRST · TR..."), / · PLUGIN · FIRST · TR\.\.\. /);
		assert.match(modelRow(" · PLUGIN · FIRST"), / · PLUGIN · FIRST ↑/);
		assert.match(modelRow(" · PLUGIN"), / · PLUGIN ↑/);
		assert.equal(modelRow(""), builtins);

		await toggle("Footer", "Extension custom items");
		assert.match(modelRow(" · FIRST · TRAILING"), /unknown · FIRST · TRAILING /);
		await toggle("General", "Embed footer in border");
		assert.deepEqual(footer(), []);
		const bottom = frame().map(stripAnsi).find((line) => line.startsWith("╰"));
		assert.match(bottom!, /unknown · FIRST · TRAILING /);
	});
});

test("real Pi fits contributions beside adaptive Git identity and status", async (t) => {
	const branch = `feature/${"x".repeat(50)}`;
	await withHost(t, true, async ({ footer, frame, toggle, publish }) => {
		for (const label of ["Working directory", "Git branch", "Git status"]) await toggle("Footer", label);
		const deadline = performance.now() + 10_000;
		while (!/\[\?\d+\]/.test(stripAnsi(footer(240)[0]!))) {
			assert.ok(performance.now() < deadline, "Git status did not refresh");
			await delay(10);
		}
		const status = stripAnsi(footer(240)[0]!).match(/\[\?\d+\]/)![0];
		publish({ key: "review:cpu", position: { row: 1, side: "right" }, text: "CPU 10%", priority: 5 });
		for (const inline of [false, true]) {
			if (inline) await toggle("General", "Embed footer in border");
			const row = (budget: number) => stripAnsi(inline ? frame(budget + 9)[0]! : footer(budget)[0]!);
			assert.ok(row(120).includes(branch), row(120));
			assert.ok(!row(40).includes(branch), row(40));
			for (const width of [40, 18]) {
				assert.ok(row(width).includes(status), row(width));
				assert.ok(row(width).includes("CPU 10%"), row(width));
			}
			// Pi's editor keeps a cursor cell at width zero; footer-only zero is covered separately.
			for (let width = inline ? 1 : 0; width <= 120; width++) {
				const lines = inline ? frame(width) : footer(width);
				for (const line of lines) assert.ok(visibleWidth(line) <= width, `${inline ? "inline" : "plain"} ${width}: ${stripAnsi(line)}`);
			}
		}
	}, { branch });
});

test("real Pi skips hidden runtime probes and refreshes when the footer is enabled again", async (t) => {
	const children = new Map<ChildProcess, Promise<void>>();
	const probes = () => [...children.keys()].filter(child => child.spawnfile === "node" && child.spawnargs?.[1] === "--version");
	const processes = channel("child_process");
	const onSpawn = (message: unknown) => {
		const { process: child } = message as { process: ChildProcess };
		children.set(child, new Promise(resolve => child.once("close", () => resolve())));
	};
	processes.subscribe(onSpawn);
	t.after(() => {
		processes.unsubscribe(onSpawn);
		clearRuntimeCache();
	});
	await withHost(t, true, async ({ runtime, host, footer, toggle }) => {
		const verify = async (count: number) => {
			await Promise.all(probes().map(child => children.get(child)));
			await nextTurn();
			assert.equal(probes().length, count);
			assert.match(stripAnsi(footer().join("")), /node \d+\.\d+\.\d+/);
		};
		assert.equal(probes().length, 0);
		await toggle("Footer", "Project runtime");
		await verify(1);
		await toggle("General", "Enable Open TUI");
		clearRuntimeCache();
		await runtime.session.reload({ beforeSessionStart: async () => host.resetExtensionUI() });
		assert.equal(probes().length, 1);
		await toggle("General", "Enable Open TUI");
		await verify(2);
	}, { nodeProject: true });
});

for (const contributorFirst of [false, true]) {
	test(`real Pi footer updates with contributor ${contributorFirst ? "first" : "last"}`, async (t) => {
		await withHost(t, contributorFirst, async ({ current, lifecycle, publish, remove, footer, frame, toggle }) => {
			assert.deepEqual(current().starts, ["startup"]);
			const token = lifecycle();
			const baseline = footer(600);
			if (contributorFirst) {
				current().pi.events.emit("open-tui:footer:query", undefined);
				assert.equal(lifecycle(), token);
				for (const text of ["first", "updated"]) {
					publish({ key: "probe", position: { after: "model" }, text });
					assert.ok(stripAnsi(footer()[1]).includes(text));
				}
				remove("probe");
				assert.deepEqual(footer(600), baseline);
				return;
			}
			const keys: string[] = [];
			const contribute = (key: string, position: FooterPosition, text = `[${key}] pid=${process.pid}`) => {
				keys.push(key);
				publish({ key, position, text });
			};
			for (const row of [1, 2] as const) for (const side of ["left", "right"] as const) {
				for (const edge of ["start", "end"] as const) contribute(`${row}${side[0]}${edge[0]}`, { row, side, edge });
			}
			for (const anchor of anchors) {
				contribute(`b:${anchor}`, { before: anchor });
				contribute(`a:${anchor}`, { after: anchor });
			}
			const pair = (anchor: FooterBuiltinSegment) => [`[b:${anchor}]`, `[a:${anchor}]`];
			const plain = footer(1200).map(stripAnsi);
			assert.equal(plain.length, 2, "contributions must not create another status row");
			assertOrder(plain[0]!, [
				"[1ls]", ...pair("cwd"), ...pair("hostname"), ...pair("sessionName"), ...pair("git"),
				...pair("runtime"), ...pair("timer"), "[1le]", "[1rs]", ...pair("context"), "[1re]",
			]);
			const ordered = ["[2ls]", ...pair("model"), "[2le]", "[2rs]", ...pair("tokens"), ...pair("cost"), "[2re]"];
			assertOrder(plain[1], ordered);
			await toggle("General", "Embed footer in border");
			assert.equal(lifecycle(), token, "changing presentation must not replace the lifecycle");
			const embedded = frame(1200).map(stripAnsi);
			assertOrder(embedded[0]!, [
				"[1ls]", ...pair("sessionName"), ...pair("git"), "[1le]", "[1rs]", ...pair("cwd"),
				...pair("hostname"), ...pair("runtime"), ...pair("timer"), ...pair("context"), "[1re]",
			]);
			assertOrder(embedded.find(line => line.startsWith("╰"))!, ordered);
			assert.deepEqual(footer(1200), []);
			for (const key of keys) remove(key);
			await toggle("General", "Embed footer in border");
			assert.deepEqual(footer(600), baseline, "removing all contributions restores the exact existing rows");
			for (const key of ["z", "a", "A"]) publish({ key, position: { after: "cost" }, text: "[" + key + "]" });
			assertOrder(stripAnsi(footer()[1]), ["[A]", "[a]", "[z]"]);
			publish({ key: "z", position: { after: "cost" }, text: "[z]", order: -1 });
			assertOrder(stripAnsi(footer()[1]), ["[z]", "[A]", "[a]"]);
			for (const key of ["z", "a", "A"]) remove(key);
			publish({
				key: "process:styled", position: { after: "cost" },
				text: `\x1b[31m进程=${process.pid}\x1b[0m\n${hostname()}\x1b[2J\x1b]0;title\x07`,
				compactText: `进程=${process.pid}`, priority: 100,
			});
			assert.ok(footer()[1].includes("\x1b[31m"));
			for (const width of [1, 2, 8, 20, 40, 80, 120, 240]) {
				for (const line of footer(width)) {
					assert.ok(visibleWidth(line) <= width);
					assert.doesNotMatch(line, /\n|\x1b\[2J|\x1b\]/);
				}
			}
			remove("process:styled");
			const usedWidth = visibleWidth(stripAnsi(baseline[1]).trim().replace(/ {2,}/, " "));
			publish({
				key: "process:compact", position: { after: "cost" },
				text: `process=${process.pid} host=${hostname()} ${process.execPath}`, compactText: "PID", priority: -1,
			});
			assert.match(stripAnsi(footer(usedWidth + 6)[1]), /unknown.*\$0\.000.*PID$/);
			assert.doesNotMatch(stripAnsi(footer(usedWidth)[1]), /PID/);
			publish({ key: "process:compact", position: { after: "cost" }, text: "PID", priority: 100 });
			assert.ok(stripAnsi(footer(6)[1]!).includes("PID"), "explicit high priority survives built-in content");
			remove("process:compact");
			for (const row of [1, 2] as const) {
				const exactText = `pid=${process.pid}`;
				publish({ key: "process:exact", position: { row, side: "left", edge: "start" }, text: exactText, priority: 100 });
				assert.equal(stripAnsi(footer(visibleWidth(exactText))[row - 1]!), exactText,
					"a left-only contribution uses the whole row without reserving an empty right-side gap");
				remove("process:exact");
			}
		});
	});
}

for (const tuiMode of ["regular", "fullscreen"] as const) {
	test(`real Pi ${tuiMode} contributions survive reactivation, reload and new sessions`, async (t) => {
		const documentation = await readFile(new URL("../docs/footer-segments.md", import.meta.url), "utf8");
		const example = documentation.split("## System memory example")[1]?.match(/```typescript\r?\n([\s\S]*?)```/)?.[1];
		assert.ok(example, "the documentation must contain its complete executable example");
		const source = stripTypeScriptTypes(example);
		const { default: memoryExtension } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
		await withHost(t, tuiMode === "fullscreen", async ({ runtime, host, current, lifecycle, footer, frame, toggle, publish, remove, readConfig }) => {
			const key = "process:directory";
			let text = "DIRECTORY1";
			const refresh = () => publish({ key, position: { after: "cost" }, text });
			const rendered = () => stripAnsi(footer(320).join("\n"));
			const assertContributions = () => {
				const rows = footer(320).map(stripAnsi);
				assert.equal(rows.length, 2, "two contributing extensions do not add status rows");
				assertOrder(rows[1]!, [text, "RAM "]);
				assert.match(rows[1]!, /RAM \d+\.\d\/\d+\.\d GiB/);
			};
			refresh();
			assert.equal(host.renderer.mode, tuiMode);
			assertContributions();
			const queryUpdates: unknown[] = [];
			current().pi.events.on("open-tui:footer:set", (data) => queryUpdates.push(data));
			for (let index = 0; index < 3; index++) current().pi.events.emit("open-tui:footer:query", undefined);
			assert.deepEqual(queryUpdates, [], "the example extension deduplicates state announcements");
			const originalLifecycle = lifecycle();
			await toggle("Footer", "Extension custom items");
			assert.equal((await readConfig()).footerSegments.extensionSegments, false);
			assert.equal(lifecycle(), originalLifecycle);
			text = "DIRECTORY2";
			refresh();
			assert.equal(footer(320).length, 2);
			assert.doesNotMatch(rendered(), /DIRECTORY|RAM \d/);
			await toggle("Footer", "Extension custom items");
			assert.equal(lifecycle(), originalLifecycle);
			assertContributions();

			await toggle("General", "Embed footer in border");
			assert.equal(lifecycle(), originalLifecycle);
			assert.equal(footer(320).length, 0);
			current().ctx!.ui.setEditorText(await readFile(new URL("../README.md", import.meta.url), "utf8"));
			current().ctx!.ui.setWorkingMessage("Reading directory");
			host.showWorkingStatusIndicator();
			assert.equal(host.activeStatusIndicator.kind, "working");
			assert.equal(host.activeWorkingIndicatorEmbedded, true);
			const top = stripAnsi(frame(240)[0]!);
			assert.match(top, /Reading directory/);
			assert.match(top, /↑ \d+ more/, "Pi's real editor contributes its scroll-overflow label");
			assertOrder(frame(320).map(stripAnsi).find(line => line.startsWith("╰"))!, [text, "RAM "]);
			for (const width of [8, 20, 40, 80, 120, 240]) {
				for (const line of frame(width)) assert.ok(visibleWidth(line) <= width);
				if (tuiMode === "fullscreen") {
					const { renderLayoutFrame } = await import(new URL(
						"./layout.js", import.meta.resolve("@earendil-works/pi-tui"),
					).href);
					const rendered = renderLayoutFrame(host.fullscreenLayoutRoot, width, 40, () => host.ui.requestRender());
					assert.equal(rendered.lines.length, 40);
					for (const line of rendered.lines) assert.ok(visibleWidth(line) <= width, `fullscreen layout width ${width}`);
				}
			}
			host.clearStatusIndicator();
			current().ctx!.ui.setEditorText("");
			await toggle("General", "Embed footer in border");
			assertContributions();
			await toggle("General", "Enable Open TUI");
			assert.equal(current().state.available, false);
			assert.match(rendered(), /RAM /);
			await toggle("General", "Enable Open TUI");
			assert.notEqual(lifecycle(), originalLifecycle);
			publish({ key, position: { after: "cost" }, text }, originalLifecycle);
			assert.doesNotMatch(rendered(), /DIRECTORY/);
			refresh();
			remove(key, originalLifecycle);
			assertContributions();

			for (const reason of ["reload", "new"] as const) {
				const previous = current();
				const token = lifecycle();
				if (reason === "reload") await runtime.session.reload({ beforeSessionStart: async () => host.resetExtensionUI() });
				else assert.equal((await runtime.newSession()).cancelled, false);
				assert.deepEqual(previous.shutdowns, [reason]);
				assert.deepEqual(current().starts, [reason]);
				assert.notEqual(lifecycle(), token);
				assert.doesNotMatch(rendered(), /DIRECTORY/);
				assert.throws(() => previous.pi.events.emit("open-tui:footer:query", undefined), /stale/i);
				const announcements = previous.announcements.length;
				current().pi.events.emit("open-tui:footer:query", undefined);
				assert.equal(previous.announcements.length, announcements, "Pi releases the previous listener");
				refresh();
				assertContributions();
			}
			const replacementText = `replacement pid=${process.pid}`;
			current().ctx!.ui.setFooter(() => new Text(replacementText, 0, 0));
			assert.equal(current().state.available, false);
			const statuses = [...host.footerDataProvider.getExtensionStatuses().values()].join("\n");
			assert.match(statuses, /RAM /, "the example extension restores fallback when another extension takes the footer");
			await toggle("General", "Enable Open TUI");
			assert.ok(stripAnsi(footer().join("\n")).includes(replacementText), "cleanup preserves the new footer owner");
		}, { extension: memoryExtension, mode: tuiMode });
	});
}
