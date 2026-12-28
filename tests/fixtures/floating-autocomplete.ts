import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CombinedAutocompleteProvider, encodeKitty, HStack, Spacer, Text, TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { handleCopyMouse, installCopyButtons } from "../../extensions/open-tui/copy-buttons.ts";
import { installEditor } from "../../extensions/open-tui/editor.ts";
import { stripAnsi } from "../../extensions/open-tui/utils.ts";
import { createPiHost, disposePiHost } from "./pi-host.ts";
import { agentDirectory, mouseEvent, temporaryDirectory } from "./test-helpers.ts";

async function completionHost(t: TestContext, sidebar = false) {
	const { agentDir } = agentDirectory(t);
	let controller: ReturnType<typeof installEditor> | undefined;
	let copy: ReturnType<typeof installCopyButtons> | undefined;
	const { host, runtime } = await createPiHost(agentDir, [(pi) => {
		pi.on("session_start", (_event, ctx) => {
			controller = installEditor(pi, ctx, "block", {
				enabled: () => sidebar,
				render: () => ({ top: { left: "branch", right: "" }, bottom: { left: "model", right: "" } }),
			}, () => copy?.editor, true);
			copy = installCopyButtons({
				getTui: controller.getTui, hasBlockingOverlay: controller.hasBlockingOverlay,
				getTheme: () => ctx.ui.theme, isEnabled: () => true,
			});
		});
	}], "fullscreen");
	t.after(async () => {
		copy?.cleanup();
		controller?.cleanup();
		await disposePiHost({ host, runtime });
	});
	const { createChatViewport } = await import(new URL(
		"./modes/interactive/chat-viewport.js", import.meta.resolve("@earendil-works/pi-coding-agent"),
	).href);
	const { root } = createChatViewport({
		document: host.documentContainer, pendingMessages: host.pendingMessagesContainer, status: host.statusContainer,
		widgetsAbove: host.widgetContainerAbove, editor: host.editorContainer, widgetsBelow: host.widgetContainerBelow,
		footer: host.footerContainer,
	});
	host.footerContainer.clear();
	host.footerContainer.addChild(new Text("footer", 0, 0));
	host.widgetContainerBelow.addChild(new Spacer(1));
	const side = new Text("side\n".repeat(16), 0, 0);
	host.fullscreenLayoutRoot = sidebar ? new HStack([{ component: side, basis: 6 }, { component: root, basis: 0, grow: 1 }]) : root;
	host.mountInteractiveTui(host.renderer, [host.editorContainer, host.widgetContainerBelow, host.footerContainer]);
	host.setupKeyHandlers();
	host.setupEditorSubmitHandler();
	await runtime.session.bindExtensions({ uiContext: host.createExtensionUIContext(), mode: "tui" });
	assert.ok(controller && copy);
	const editor = host.editor;
	const commands = ["alpha", "beta", "delta", "zulu", "echo", "foxtrot"].map(name => ({ name }));
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, agentDir));
	editor.setAutocompleteMaxVisible(3);
	const type = async (key: string) => {
		editor.handleInput(key);
		await editor.autocompleteRequestTask;
	};
	const render = (rows = 16, columns = 52) => {
		process.env.LINES = String(rows);
		process.env.COLUMNS = String(columns);
		Object.assign(host.renderer, { stopped: false, altScreenActive: true });
		host.renderer.renderNow();
		return (host.renderer as TuiAltScreen).getScreenLines().map(stripAnsi);
	};
	const mouse = (x: number, y: number, button = 0, release = false) =>
		host.renderer.handleViewportInput(`\x1b[<${button};${x + 1};${y + 1}${release ? "m" : "M"}`);
	return { host, editor, controller, type, render, mouse, side };
}

test("sidebar and inline footer stay aligned through popup replacement, blur and image fallback", async (t) => {
	const { host, editor, type, render, side, mouse } = await completionHost(t, true);
	const before = render();
	await type("/");
	const many = render();
	assert.match(many[6]!, /^side  ╭─+╮$/);
	assert.match(many[10]!, /^side  │ .*1\/6.* │$/);
	assert.match(many[11]!, /^side  ├.*branch.*┤$/);
	assert.match(many[13]!, /╰.*model.*\[Copy\].*╯/);
	assert.deepEqual(many.slice(14), before.slice(14));
	assert.ok(many.every(line => visibleWidth(line) <= 52));
	host.ui.hideOverlay();
	assert.deepEqual(render(), many);
	await type("z");
	editor.handleInput("\x1b[D");
	assert.match(render()[10]!, /zulu/);
	mouse(10, 10);
	mouse(10, 10, 0, true);
	assert.equal(editor.getText(), "/z");
	editor.handleInput("\x1b[C");
	for (const search of [true, false]) {
		if (search) host.renderer.toggleSearch();
		else host.ui.showOverlay(new Text("Settings"), { row: 0, width: 12 });
		assert.equal(render()[11], before[11]);
		if (search) host.renderer.handleViewportInput("\x1b");
		else host.ui.hideOverlay();
		assert.equal(render()[11], many[11]);
	}
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
	const image = encodeKitty(png, { columns: 4, rows: 1 });
	side.setText("side\n".repeat(9) + image + "side");
	const blocked = render().join("\n");
	assert.doesNotMatch(blocked, /├/);
	assert.match(blocked, /╰.*╯\n.*zulu/);
	assert.ok(host.renderer.getScreenLines()[9].includes("\x1b_G"));
	assert.equal(host.ui.hasOverlay(), false);
	// The transcript image hides the right sidebar image only in the inline layout.
	host.fullscreenLayoutRoot.removeChild(side);
	host.fullscreenLayoutRoot.addChild(side, { basis: 6 });
	host.documentContainer.addChild(new Text("text\n".repeat(12) + image, 0, 0));
	render();
	assert.match(render()[13]!, /zulu/);
	assert.equal(host.renderer.renderRequested, false);
	host.documentContainer.clear();
	side.setText("side\n".repeat(16));
	assert.match(render()[11]!, /^├.*branch.*┤side/);
});

test("narrow, short and ambiguous layouts keep the list inline until it fits", async (t) => {
	const { refreshSearch } = TuiAltScreen.prototype as unknown as { refreshSearch: () => boolean };
	const { host, editor, type, render } = await completionHost(t);
	await type("/");
	assert.match(render()[11]!, /^├─+┤$/);
	assert.match(render(16, 11).join("\n"), /╰.*╯\n.*alp/);
	assert.match(render()[11]!, /^├─+┤$/);
	editor.setAutocompleteMaxVisible(10);
	await type("z");
	for (let rows = 10; rows < 17; rows++) assert.match(render(rows).join("\n"), /╰.*╯\n.*zulu/);
	assert.match(render(17)[12]!, /^├─+┤$/);
	const spacer = new Spacer(1);
	host.editorContainer.addChild(spacer);
	assert.match(render(17).join("\n"), /zulu/);
	host.editorContainer.removeChild(spacer);
	host.renderer.refreshSearch = refreshSearch.bind(host.renderer);
	render(17);
	assert.match(render(17)[12]!, /^├─+┤$/);
	delete host.renderer.refreshSearch;
	const below = new Spacer(14);
	host.widgetContainerBelow.addChild(below);
	assert.doesNotMatch(render(17).join("\n"), /├/);
	host.widgetContainerBelow.removeChild(below);
	assert.match(render(17)[12]!, /^├─+┤$/);
});

test("native @ completion rejects cursor drift and pending edits, then accepts Tab", {
	skip: spawnSync("fd", ["--version"]).status !== 0,
}, async (t) => {
	const { editor, controller, render, mouse, type } = await completionHost(t);
	const directory = temporaryDirectory(t, "open-tui-files-");
	for (const name of ["git.ts", "gist.ts"]) writeFileSync(join(directory, name), "", "utf8");
	editor.setAutocompleteProvider(new CombinedAutocompleteProvider([], directory, "fd"));
	editor.setText("@g");
	const refresh = async () => {
		editor.requestAutocomplete({ force: false, explicitTab: true });
		await editor.autocompleteRequestTask;
	};
	const click = (move = false) => {
		render();
		mouse(4, 9);
		if (move) editor.handleInput("\x1b[D");
		mouse(4, 9, 0, true);
		return editor.getText().trim();
	};
	await refresh();
	editor.handleInput("i");
	assert.ok(editor.autocompleteDebounceTimer);
	controller.setFloatingAutocomplete(false);
	controller.setFloatingAutocomplete(true);
	assert.match(render()[9]!, /git\.ts/);
	// The old list was first rendered during debounce. Returning to the same text cannot validate it.
	editor.handleInput("s");
	editor.handleInput("\x7f");
	editor.cancelAutocompleteRequest();
	assert.equal(click(), "@gi");
	await refresh();
	assert.equal(click(true), "@gi");
	editor.handleInput("\x1b[C");
	await refresh();
	assert.match(click(), /^@?git\.ts$/);
	editor.setText("@g");
	await refresh();
	await type("\t");
	assert.match(editor.getText().trim(), /^@?git\.ts$/);
});

test("popup handles wheel and clicks without stealing focus or trapping transcript selection", async (t) => {
	const { host, editor, type, render, mouse } = await completionHost(t);
	host.renderer.setCopyOnSelect(false);
	host.documentContainer.addChild(new Text("selectable text\n".repeat(12), 0, 0));
	await type("/");
	assert.match(render()[7]!, /alpha/);
	mouse(4, 7);
	host.renderer.handleViewportInput("\x1b[O");
	mouse(3, 4);
	assert.equal(host.renderer.selectionPressActive, true);
	mouse(5, 7, 32);
	mouse(5, 7, 0, true);
	assert.equal(host.renderer.selectionPressActive, false);
	for (const [x, row] of [[3, 6], [0, 7], [51, 8], [4, 10]]) {
		mouse(x, row, 65);
		mouse(x, row);
		mouse(x, row, 0, true);
	}
	assert.match(render()[10]!, /1\/6/);
	mouse(4, 7, 65);
	assert.match(render()[10]!, /2\/6/);
	mouse(4, 7);
	render();
	mouse(4, 7, 0, true);
	assert.equal(editor.getText().trim(), "/alpha");
	assert.equal(host.renderer.getFocusedComponent(), editor);
});

test("Copy skips only the completion overlay and synchronous mode switches release it", async (t) => {
	const proto = TuiAltScreen.prototype as unknown as { compositeScrollToEndIndicator: unknown; refreshSearch: unknown };
	const { compositeScrollToEndIndicator, refreshSearch } = proto;
	const { host, editor, controller, render, type, mouse } = await completionHost(t);
	const copied: string[] = [];
	const copy = (text: string) => copied.push(text);
	const region = { row: 0, col: 0, width: 6, text: "message" };
	const press = mouseEvent("press", 0, 0, { screenX: 4, screenY: 8 });
	handleCopyMouse(region, [region], press, copy);
	await type("/");
	const x = render()[13]!.indexOf("[Copy]");
	handleCopyMouse(region, [], { ...press, type: "release" }, copy);
	const release = () => {
		handleCopyMouse(editor, [{ row: 2, col: x, width: 6, text: "/" }], mouseEvent("press", x, 2, { screenY: 13 }), copy, true);
		mouse(x, 13, 0, true);
	};
	release();
	const other = host.ui.showOverlay(new Text("other"), { nonCapturing: true });
	release();
	assert.deepEqual(copied, ["/"]);
	other.hide();
	controller.setFloatingAutocomplete(false);
	assert.equal(proto.compositeScrollToEndIndicator, compositeScrollToEndIndicator);
	assert.equal(host.renderer.hasOverlayEntries, false);
	controller.setFloatingAutocomplete(true);
	const switchMode = () => host.switchTuiMode("regular", false, false);
	editor.onSubmit = switchMode;
	for (const key of ["", "\x1b", "\r"]) {
		editor.setText("");
		await type("/");
		assert.match(render()[11]!, /^├─+┤$/);
		if (key) editor.handleInput(key);
		else editor.cancelAutocomplete();
		if (key !== "\r") switchMode();
		assert.equal(host.ui.mode, "regular");
		assert.equal(host.switchTuiMode("fullscreen", false, false), true);
	}
	await type("/");
	render();
	controller.cleanup();
	assert.equal(host.renderer.hasOverlayEntries, false);
	assert.equal(Object.hasOwn(editor, "cancelAutocomplete"), false);
	assert.equal(Object.hasOwn(editor, "applyAutocompleteSuggestions"), false);
	assert.equal(proto.compositeScrollToEndIndicator, compositeScrollToEndIndicator);
	assert.equal(proto.refreshSearch, refreshSearch);
});
