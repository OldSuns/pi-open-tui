import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { CustomEditor, VERSION, type ExtensionAPI, type ExtensionContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { createPiHost, disposePiHost } from "./fixtures/pi-host.ts";
import { TuiMainScreen, type EditorComponent, type EditorTheme, type Terminal, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { decorateOpenTuiEditor, installEditor, repaintAfterStreamWrites, type InlineFooterRenderer } from "../extensions/open-tui/editor.ts";
import { OpenTuiHeader } from "../extensions/open-tui/header.ts";
import type { EditorCopySupport } from "../extensions/open-tui/copy-buttons.ts";
import { installRealCopyButtons } from "./fixtures/copy-test-helpers.ts";
import { stripAnsi } from "../extensions/open-tui/utils.ts";
import { agentDirectory, cursorTui, mouseEvent, plainTheme, preserveEnvironment } from "./fixtures/test-helpers.ts";

const { tui } = cursorTui();
const keys = { matches: () => false } as unknown as KeybindingsManager;
const identity = (text: string) => text;
const editorTheme: EditorTheme = {
	borderColor: identity,
	selectList: { selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity },
};

function createOpenTuiEditor(options: {
	tui?: TUI;
	theme?: EditorTheme;
	inlineFooter?: InlineFooterRenderer;
	copyButtons?: () => EditorCopySupport | undefined;
} = {}) {
	const hostTui = options.tui ?? tui;
	const currentTheme = options.theme ?? editorTheme;
	return decorateOpenTuiEditor(
		new CustomEditor(hostTui, currentTheme, keys, { paddingX: 0 }), hostTui,
		{ cursorStyle: "block", inlineFooter: options.inlineFooter, copyButtons: options.copyButtons },
	);
}

test("padding and framed mouse coordinates preserve the native text position", () => {
	const editor = createOpenTuiEditor();
	editor.setText("abcdef");
	editor.setPaddingX(2);
	assert.equal(stripAnsi(editor.render(40)[1]).indexOf("a"), 2);
	for (const [x, col] of [[2, 0], [3, 1], [39, 6]]) {
		editor.handleMouse(mouseEvent("click", x, 1, { height: 8 }));
		assert.equal(editor.getCursor().col, col);
	}
});

test("inline footer reuses equal budgets only within one frame", () => {
	const widths: number[] = [];
	const editor = createOpenTuiEditor({ inlineFooter: {
		enabled: () => true,
		render(width) {
			widths.push(width);
			return { top: { left: "cwd", right: "context" }, bottom: { left: "model", right: "stats" } };
		},
	} });
	const lines = editor.render(48).map(stripAnsi);
	assert.match(lines[0], /^╭─ cwd ─+ context ─╮$/);
	assert.match(lines.at(-1)!, /^╰─ model ─+ stats ─╯$/);
	assert.equal(widths.length, 1);
	editor.setWorkingStatusIndicator({ renderInBorder: () => "working", renderSpinnerInBorder: () => "◐" });
	assert.match(stripAnsi(editor.render(48)[0]), /working.*cwd/);
	assert.equal(widths.length, 3);
	assert.ok(widths[1] < widths[2]);
	assert.equal(widths[2], widths[0]);
});

test("keeps a narrow scrolled working border intact", () => {
	const editor = createOpenTuiEditor();
	editor.setText(Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n"));
	editor.setWorkingStatusIndicator({
		renderInBorder: () => "◐ working status that ignores width", renderSpinnerInBorder: () => "◐",
	});
	const top = stripAnsi(editor.render(30)[0]);
	assert.equal(visibleWidth(top), 30);
	assert.match(top, /↑ 3 more.*╮$/);
});

test("draft Copy uses only free border space and intercepts mouse input", (t) => {
	const { tui, copy, enable } = installRealCopyButtons();
	t.after(() => copy.cleanup());
	let inline = false, crowdedBottom = false, crowdedTop = false;
	const editor = createOpenTuiEditor({
		tui, copyButtons: () => copy.editor,
		theme: { ...editorTheme, borderColor: (text) => `\x1b[32m${text}\x1b[0m` },
		inlineFooter: {
			enabled: () => inline,
			render: () => ({
				top: { left: crowdedTop ? "目录 ──────────── [Copy]" : "cwd", right: "context" },
				bottom: { left: crowdedBottom ? "model details" : "model", right: "stats more" },
			}),
		},
	});
	const render = (width = 40) => editor.render(width).map(stripAnsi);
	assert.doesNotMatch(render().join(""), /\[Copy\]/);
	editor.setText(" \n ");
	assert.doesNotMatch(render(11).join(""), /\[Copy\]/);
	assert.equal(render(12).at(-1), "╰─ [Copy] ─╯");
	editor.setText("draft 🙂");
	editor.focused = false;
	let lines = render();
	const row = lines.length - 1;
	const x = visibleWidth(lines[row].split("[Copy]")[0]);
	const cursor = editor.getCursor();
	assert.equal(editor.handleMouse(mouseEvent("press", x, row)), undefined);
	assert.deepEqual(editor.handleMouse(mouseEvent("click", x, row)), { handled: true, render: false });
	assert.deepEqual(editor.getCursor(), cursor);
	assert.equal(editor.focused, false);
	inline = true;
	lines = render();
	assert.match(lines.at(-1)!, /^╰─ model ─+ \[Copy\] ─ stats more ─╯$/);
	assert.ok(!lines[0]!.includes("[Copy]"));
	crowdedBottom = true;
	lines = render();
	assert.match(lines[0]!, /^╭─ cwd ─+ \[Copy\] ─ context ─╮$/);
	assert.ok(!lines.at(-1)!.includes("[Copy]"));
	crowdedTop = true;
	const crowded = editor.render(40);
	enable(false);
	assert.deepEqual(editor.render(40), crowded, "footer dashes and literal labels are never treated as free border space");
	assert.ok(crowded.every((line) => visibleWidth(line) === 40));
	enable(true);
	inline = false;
	Object.defineProperty(editor, "getExpandedText", { value: undefined });
	assert.doesNotMatch(render().join(""), /\[Copy\]/);
});

test("shows a hardware cursor while previewing a non-block style under an overlay", () => {
	const cursorEvents: string[] = [];
	const writes: string[] = [];
	const terminal = {
		columns: 80, rows: 24, kittyProtocolActive: false, start() {}, stop() {},
		write: (data: string) => writes.push(data),
		hideCursor: () => cursorEvents.push("hide"), showCursor: () => cursorEvents.push("show"),
	} as unknown as Terminal;
	const overlayTui = new TuiMainScreen(terminal, false);
	const editor = createOpenTuiEditor({ tui: overlayTui });
	overlayTui.addChild(editor);
	overlayTui.setFocus(editor);
	overlayTui.showOverlay({ render: () => ["settings"], invalidate() {} });
	cursorEvents.length = 0;
	const render = () => (overlayTui as unknown as { doRender(): void }).doRender();
	editor.setCursorStyle("bar");
	render();
	assert.equal(cursorEvents.at(-1), "show");
	overlayTui.hideOverlay();
	render();
	overlayTui.showOverlay({ render: () => ["other overlay"], invalidate() {} });
	cursorEvents.length = 0;
	render();
	assert.equal(cursorEvents.at(-1), "hide");
	overlayTui.hideOverlay();
	overlayTui.setShowHardwareCursor(false);
	writes.length = 0;
	render();
	assert.equal(cursorEvents.at(-1), "show");
	assert.ok(writes.includes("\x1b[6 q"));
	overlayTui.stop();
});

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;
const inline = (enabled = true): InlineFooterRenderer => ({
	enabled: () => enabled,
	render: () => ({ top: { left: "branch", right: "" }, bottom: { left: "model", right: "" } }),
});

test("floating autocomplete in Pi's fullscreen host", () => {
	// Keep ProcessTerminal's real cursor, mouse and alternate-screen escapes out of the test runner.
	const env = { ...process.env };
	delete env.NODE_TEST_CONTEXT;
	const child = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "floating-autocomplete.ts")], {
		env, encoding: "utf8", timeout: 20_000,
	});
	assert.ifError(child.error);
	assert.equal(child.status, 0, stripAnsi(child.stdout) + child.stderr);
});

function createEditorHost(initialFactory?: EditorFactory, hostTui: TUI = tui) {
	let factory: EditorFactory | undefined = initialFactory;
	let editor: EditorComponent | undefined;
	const ctx = {
		ui: {
			getEditorComponent: () => factory,
			setEditorComponent(next: EditorFactory | undefined) {
				factory = next;
				editor = next?.(hostTui, editorTheme, keys) ?? new CustomEditor(hostTui, editorTheme, keys);
				editor?.setPaddingX?.(2);
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, get registeredFactory() { return factory; }, get editor() { assert.ok(editor); return editor; } };
}

const createInnerEditor = () => new CustomEditor(tui, editorTheme, keys);
const methods = (e: CustomEditor) => [e.render, e.handleMouse, e.setPaddingX, e.setWorkingStatusIndicator, e.embedWorkingStatus];

const mouseClick = mouseEvent("click", 5, 1, { height: 8 });

// Editor factory composition, replacement, and cleanup.
test("preserves editor identity, input and cleanup in either registration order", () => {
	for (const openTuiFirst of [false, true]) {
		const inner = createInnerEditor();
		let tabPresses = 0;
		const input = inner.handleInput.bind(inner);
		inner.handleInput = (data) => { if (data === "\t") tabPresses++; input(data); };
		const original = methods(inner);
		const upstream = () => inner;
		const host = createEditorHost(openTuiFirst ? undefined : upstream);
		const ui = host.ctx.ui;
		const get = ui.getEditorComponent;
		const set = ui.setEditorComponent;
		const handle = installEditor({} as ExtensionAPI, host.ctx);
		if (openTuiFirst) ui.setEditorComponent(upstream);
		const mounted = host.registeredFactory!;
		assert.equal(host.editor, inner);
		inner.handleInput("\t");
		assert.equal(tabPresses, 1);
		assert.equal(ui.getEditorComponent(), upstream);
		assert.equal(stripAnsi(inner.render(40).join("\n")).match(/╭/g)?.length, 1);
		assert.equal(inner.getPaddingX(), 0);
		handle.cleanup();
		assert.equal(ui.getEditorComponent, get);
		assert.equal(ui.setEditorComponent, set);
		assert.equal(ui.getEditorComponent(), upstream);
		assert.equal(host.editor, inner);
		assert.deepEqual(methods(inner), original);
		assert.equal(inner.getPaddingX(), 2);
		assert.ok(!Object.hasOwn(inner, "setCursorStyle"));
		assert.doesNotMatch(stripAnsi(mounted(tui, editorTheme, {} as KeybindingsManager).render(40)[0]!), /^╭/);
	}
});

test("frames reused editors from real Pi shortcut contexts and restores status", async (t) => {
	const { agentDir } = agentDirectory(t);
	const extension: { handle?: ReturnType<typeof installEditor>; ui?: ExtensionContext["ui"]; shortcutUi?: ExtensionContext["ui"] } = {};
	let upstream: EditorFactory;
	const { host, runtime } = await createPiHost(agentDir, [(pi) => {
		pi.on("session_start", (_event, ctx) => {
			extension.ui = ctx.ui;
			extension.handle = installEditor(pi, ctx, "bar", inline());
		});
		pi.registerShortcut("ctrl+a", {
			description: "Replace the editor",
			handler(ctx) { extension.shortcutUi = ctx.ui; ctx.ui.setEditorComponent(upstream); },
		});
	}]);
	try {
		host.mountInteractiveTui(host.renderer, [host.editorContainer, host.statusContainer]);
		host.setupKeyHandlers();
		host.setupEditorSubmitHandler();
		const ui = host.createExtensionUIContext();
		ui.setWorkingMessage("working");
		ui.setWorkingIndicator({ frames: ["*"] });
		host.showWorkingStatusIndicator();
		const indicator = host.activeStatusIndicator;
		const inner = new CustomEditor(host.ui, editorTheme, host.keybindings);
		const render = inner.render.bind(inner);
		let calls = 0;
		let resetRender = false;
		upstream = () => {
			calls++;
			if (resetRender) inner.render = (width) => render(width);
			return inner;
		};
		await runtime.session.bindExtensions({ uiContext: ui, mode: "tui" });
		host.setupExtensionShortcuts(runtime.session.extensionRunner);
		assert.ok(extension.handle);
		for (const reset of [false, true]) {
			resetRender = reset;
			const before = calls;
			assert.equal(host.defaultEditor.onExtensionShortcut("\x01"), true);
			assert.notEqual(extension.shortcutUi, extension.ui);
			assert.equal(calls, before + 1, "mounting must not call the factory again");
			assert.equal(host.editor, inner);
			assert.equal(inner.onSubmit, host.defaultEditor.onSubmit);
			assert.equal(extension.handle.isFramed(), true);
			const lines = stripAnsi(inner.render(60).join("\n"));
			assert.equal(lines.match(/╭/g)?.length, 1);
			assert.match(lines, /╭.*working.*branch/);
			assert.match(lines, /model/);
			assert.equal(host.statusContainer.children.length, 0);
		}
		extension.handle.cleanup();
		assert.equal(ui.getEditorComponent(), upstream);
		assert.equal(host.editor, inner);
		assert.equal(host.activeWorkingIndicatorEmbedded, false);
		assert.deepEqual(host.statusContainer.children, [indicator]);
		assert.equal(host.ui.getShowHardwareCursor(), false);
		assert.doesNotMatch(stripAnsi(inner.render(60)[0]!), /^╭/);
	} finally {
		try { extension.handle?.cleanup(); } finally { await disposePiHost({ host, runtime }); }
	}
});

test("tracks runtime replacement, clearing and unframed editors", () => {
	const { tui, visibility, writes } = cursorTui();
	let wheelChanges = 0;
	Object.assign(tui, { mode: "fullscreen", setWheelScrollLines: () => wheelChanges++ });
	const host = createEditorHost(undefined, tui);
	const handle = installEditor({} as ExtensionAPI, host.ctx, "bar");
	for (const style of ["bar", "barBlink", "underline", "underlineBlink"] as const) {
		handle.setCursorStyle(style);
		assert.equal(tui.getShowHardwareCursor(), true);
		assert.ok(host.editor.render(40).every(line => !line.includes("\x1b_pi:fc")));
	}
	const first = host.editor;
	const custom: EditorComponent = { render: () => ["custom"], invalidate() {}, getText: () => "", setText() {}, handleInput() {} };
	host.ctx.ui.setEditorComponent(() => custom);
	assert.equal(handle.isFramed(), false);
	assert.equal(host.editor, custom);
	assert.equal(visibility.at(-1), false);
	assert.deepEqual(writes, ["\x1b[6 q", "\x1b[5 q", "\x1b[4 q", "\x1b[3 q", "\x1b[0 q"]);
	assert.doesNotMatch(stripAnsi(first.render(40)[0]), /^╭/);
	host.ctx.ui.setEditorComponent(undefined);
	assert.equal(host.ctx.ui.getEditorComponent(), undefined);
	assert.equal(handle.isFramed(), true);
	assert.equal(visibility.at(-1), true);
	assert.match(stripAnsi(host.editor.render(40)[0]!), /^╭/);
	handle.cleanup();
	assert.equal(visibility.at(-1), false);
	assert.equal(wheelChanges, 0);
	assert.equal(host.ctx.ui.getEditorComponent(), undefined);
});

test("falls back to the default editor when the previous factory throws", () => {
	const host = createEditorHost(() => { throw new Error("broken editor"); });
	const handle = installEditor({} as ExtensionAPI, host.ctx);
	assert.match(stripAnsi(host.editor.render(40)[0] ?? ""), /^╭/);
	handle.cleanup();
	assert.equal(host.ctx.ui.getEditorComponent(), undefined);
});

test("cleanup preserves later method and factory wrappers as passthroughs", () => {
	const cursorCalls: Array<[string, boolean | undefined]> = [];
	const inner = Object.assign(createInnerEditor(), {
		setCursorStyle(style: string, hardware?: boolean) { cursorCalls.push([style, hardware]); },
	});
	let received: TuiMouseEvent | undefined;
	inner.handleMouse = (event) => { received = event; return undefined; };
	const host = createEditorHost(() => inner);
	const handle = installEditor({} as ExtensionAPI, host.ctx);
	const inherited = host.ctx.ui.getEditorComponent()!;
	const render = CustomEditor.prototype.render.bind(inner);
	let widthSeen = 0;
	const laterFactory: EditorFactory = (...args) => {
		const editor = inherited(...args);
		editor.render = (width) => { widthSeen = width; return [...render(width), "later wrapper"]; };
		return editor;
	};
	host.ctx.ui.setEditorComponent(laterFactory);
	assert.equal(stripAnsi(inner.render(40).join("")).match(/╭/g)?.length, 1);
	assert.equal(widthSeen, 36);
	const { getEditorComponent: get, setEditorComponent: set } = host.ctx.ui;
	const laterGet = () => get();
	const laterSet: typeof set = (next) => set(next);
	Object.assign(host.ctx.ui, { getEditorComponent: laterGet, setEditorComponent: laterSet });
	const mouse = inner.handleMouse.bind(inner);
	const padding = inner.setPaddingX.bind(inner);
	inner.handleMouse = (event) => mouse(event);
	inner.setPaddingX = (value) => padding(value);
	const cursor = inner.setCursorStyle.bind(inner);
	inner.setCursorStyle = (style, hardware) => cursor(style, hardware);
	inner.setCursorStyle("block", true);
	assert.deepEqual(cursorCalls, [], "open-tui owns cursor styling while active");

	handle.cleanup();
	handle.cleanup();
	assert.equal(host.ctx.ui.getEditorComponent(), laterFactory);
	assert.doesNotMatch(stripAnsi(inner.render(40)[0] ?? ""), /^╭/);
	assert.equal(inner.render(40).at(-1), "later wrapper");
	assert.equal(widthSeen, 40);
	inner.handleMouse(mouseClick);
	assert.deepEqual(received, mouseClick);
	inner.setPaddingX(3);
	assert.equal(inner.getPaddingX(), 3);
	inner.setCursorStyle("underline", true);
	assert.deepEqual(cursorCalls, [["underline", true]]);
	assert.equal(host.ctx.ui.getEditorComponent, laterGet);
	assert.equal(host.ctx.ui.setEditorComponent, laterSet);
	laterSet(createInnerEditor);
	assert.equal(laterGet(), createInnerEditor);
	assert.doesNotMatch(stripAnsi(host.editor.render(40)[0]), /^╭/);
});

const nonNativeLayouts = [
	[],
	["only content"],
	["first content", "middle content", "last content"],
	["────────", "middle content", "last content"],
	["first content", "middle content", "────────"],
];

test("leaves unsupported or throwing layouts untouched during installation", () => {
	for (const content of [...nonNativeLayouts, new Error("editor not ready during probe")]) {
		const inner = createInnerEditor();
		inner.setPaddingX(2);
		inner.render = () => {
			if (content instanceof Error) throw content;
			return [...content];
		};
		const original = methods(inner);
		const { tui: hostTui, writes, visibility } = cursorTui();
		const upstream = () => inner;
		const host = createEditorHost(upstream, hostTui);
		const handle = installEditor({} as ExtensionAPI, host.ctx, "bar");
		try {
			assert.equal(host.editor, inner);
			assert.equal(handle.isFramed(), false, "the footer must remain outside this editor");
			if (content instanceof Error) assert.throws(() => inner.render(40), content);
			else assert.deepEqual(inner.render(40), content);
			assert.deepEqual(methods(inner), original);
			assert.equal(inner.getPaddingX(), 2);
			assert.deepEqual(visibility, []);
			assert.deepEqual(writes, []);
		} finally {
			handle.cleanup();
		}
		assert.equal(host.ctx.ui.getEditorComponent(), upstream);
	}
});

test("preserves changing layouts, full width and mouse geometry with either footer mode", () => {
	for (const inlineFooter of [false, true]) {
		const inner = createInnerEditor();
		const nativeRender = inner.render.bind(inner);
		let layout = nativeRender;
		let received: TuiMouseEvent | undefined;
		inner.render = (width) => layout(width);
		inner.handleMouse = (event) => { received = event; return undefined; };
		const host = createEditorHost(() => inner);
		const handle = installEditor({} as ExtensionAPI, host.ctx, "block", inline(inlineFooter));
		const click = { ...mouseClick, width: 80 };
		try {
			for (const content of nonNativeLayouts) {
				layout = () => [...content];
				assert.deepEqual(inner.render(80), content);
				inner.handleMouse(click);
				assert.deepEqual(received, click);
			}
			layout = (width) => width >= 80 ? nativeRender(width) : ["unsupported inner layout"];
			assert.deepEqual(inner.render(80), nativeRender(80));
			layout = (width) => {
				const rows = nativeRender(width);
				rows[0] = `\x1b[36m${rows[0]}\x1b[0m`;
				rows[1] = rows[1].replace(/ {3,}$/, " ghost suggestion");
				return [...rows, "completion candidate"];
			};
			const lines = inner.render(80).map(stripAnsi);
			assert.match(lines[0], /^╭/);
			assert.match(lines[1], /^│ .*ghost suggestion.* │$/);
			assert.match(lines.at(-2)!, /^╰/);
			assert.equal(lines.at(-1), "completion candidate");
			inner.handleMouse(click);
			assert.deepEqual(received, { ...click, x: 3, width: 76 });
			inner.render(3);
			const narrowClick = { ...click, width: 3 };
			inner.handleMouse(narrowClick);
			assert.deepEqual(received, narrowClick);
		} finally {
			handle.cleanup();
		}
		inner.handleMouse(click);
		assert.deepEqual(received, click);
	}
});

test("sanitizes header cwd, model, and command names in raw rendered output", (t) => {
	preserveEnvironment(t, ["HOME", "USERPROFILE"]);
	delete process.env.HOME;
	delete process.env.USERPROFILE;
	const header = new OpenTuiHeader(
		{ getCommands: () => [], getThinkingLevel: () => "high" } as unknown as ExtensionAPI,
		{
			cwd: "/tmp/my  proj/\x1b]52;c;Y2xpcA==\x07\x9b2A",
			model: { provider: "openai\x9b2A", id: "gpt-5\x1bP+q544e\x1b\\" },
			ui: { theme: plainTheme },
		} as unknown as ExtensionContext,
		tui,
	);
	for (let width = 0; width < 24; width++) {
		const lines = header.render(width);
		assert.equal(lines.length, 1);
		assert.ok(lines.every((line) => visibleWidth(line) <= width), `header width ${width}`);
		assert.equal(stripAnsi(lines[0] ?? ""), `Pi v${VERSION}`.slice(0, width));
	}
	header["tipCommands"].splice(1, 3, "/deploy\x1b]0;CMD\x07\x9b2A", "/lint\x1bc\x7f", "/check\x9d0;X\x9c");
	const lines = header.render(90);
	for (const line of lines) assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f\uFFF9-\uFFFB]|CMD/);
	const raw = lines.join("\n");
	for (const command of ["/deploy", "/lint", "/check"]) assert.ok(raw.includes(command), raw);
	assert.ok(raw.includes("openai/gpt-5"), `model missing from header:\n${raw}`);
	assert.ok(raw.includes("/tmp/my  proj/"), `cwd spaces or text missing from header:\n${raw}`);
	assert.ok(!raw.includes("Y2xpcA=="), `OSC payload leaked in header:\n${raw}`);
});

// Stream-write contract and repaint cleanup.
function fakeTtyStream(written: string[], isTTY = true) {
	const write = (chunk: string, ...rest: unknown[]) => {
		written.push(chunk);
		const callback = rest.find((arg): arg is (error?: Error | null) => void => typeof arg === "function");
		setImmediate(() => callback?.(chunk === "fail" ? new Error("closed") : null));
		return false;
	};
	return { stream: { isTTY, write } as unknown as NodeJS.WriteStream, write };
}

const flushImmediates = () => new Promise((resolve) => setImmediate(resolve));

test("repaints after each raw TTY write without changing the write contract", async () => {
	const written: string[] = [];
	const { stream } = fakeTtyStream(written);
	let repaints = 0;
	repaintAfterStreamWrites(() => repaints++, stream);
	const errors: (Error | null | undefined)[] = [];
	assert.equal(stream.write("plain\n"), false, "return value passes through");
	stream.write("encoded\n", "utf8", (error) => errors.push(error));
	stream.write("fail", (error) => errors.push(error));
	assert.equal(repaints, 0, "repaint waits for the write to finish");
	await flushImmediates();
	assert.deepEqual(written, ["plain\n", "encoded\n", "fail"]);
	assert.equal(repaints, 3);
	assert.equal(errors[0], null);
	assert.equal(errors[1]?.message, "closed");

	const throwing = fakeTtyStream([]).stream;
	repaintAfterStreamWrites(() => { throw new Error("render failed"); }, throwing);
	let called = false;
	throwing.write("x", () => { called = true; });
	await flushImmediates();
	assert.equal(called, true, "a failed repaint still runs the caller callback");
});

test("stream restore stops repaints and keeps later wrappers", async () => {
	const written: string[] = [];
	const { stream, write: originalWrite } = fakeTtyStream(written);
	let repaints = 0;

	const restore = repaintAfterStreamWrites(() => repaints++, stream);
	stream.write("pending");
	restore();
	assert.equal(stream.write, originalWrite as unknown, "restores the original write");
	await flushImmediates();
	assert.equal(repaints, 0, "a write pending at cleanup does not repaint");

	const restoreAgain = repaintAfterStreamWrites(() => repaints++, stream);
	const ours = stream.write as unknown as (...args: unknown[]) => boolean;
	const outer = ((...args: unknown[]) => ours(...args)) as typeof stream.write;
	stream.write = outer;
	restoreAgain();
	assert.equal(stream.write, outer, "keeps a later wrapper in place");
	stream.write("through outer");
	await flushImmediates();
	assert.equal(written.at(-1), "through outer");
	assert.equal(repaints, 0, "the disabled wrapper only passes writes through");

	const pipe = fakeTtyStream([], false);
	repaintAfterStreamWrites(() => repaints++, pipe.stream);
	assert.equal(pipe.stream.write, pipe.write as unknown, "non-TTY streams are left alone");
});
