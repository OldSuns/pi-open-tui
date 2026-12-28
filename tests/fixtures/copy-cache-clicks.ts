import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { CustomEditor, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, ProcessTerminal, Spacer, TuiAltScreen, TuiMainScreen, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { getEditorTheme, theme } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { KeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { createInteractiveTuiReference } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import { decorateOpenTuiEditor } from "../../extensions/open-tui/editor.ts";
import { installCopyButtons, markCopyScope } from "../../extensions/open-tui/copy-buttons.ts";
import { stripAnsi } from "../../extensions/open-tui/utils.ts";
import { assertMarkdownCopy, copyMarkdown, blockA, blockB, textA, textB, nestedCode, nestedText, readMarkdownCopyState } from "./copy-test-helpers.ts";
import { mouseEvent } from "./test-helpers.ts";

process.env.PI_CODING_AGENT_DIR = join(tmpdir(), `open-tui-copy-${randomUUID()}`);
initTheme("dark", false);
const terminal = new ProcessTerminal();
const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
let renderer: TUI = tui;
const tuiReference = createInteractiveTuiReference(() => renderer);
assert.notEqual(tuiReference, tui);
assert.equal(tuiReference.children, tui.children);
let enabled = true;
const install = () => installCopyButtons({ getTui: () => tuiReference, getTheme: () => theme, isEnabled: () => enabled });
let copy = install();
const expectedCopies: string[] = [];
const column = (lines: readonly string[], row = lines.length - 1) => {
	const bottom = stripAnsi(lines[row]!);
	const index = bottom.indexOf("[Copy]");
	assert.ok(index >= 0);
	return visibleWidth(bottom.slice(0, index));
};
const native = tui as unknown as {
	handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
};

try {
	const code = "const x = 1;";
	const text = "长消息 🙂\n\n```ts\n" + code + "\n```";
	const message = new UserMessageComponent(text, undefined, 1, [markCopyScope]);
	tui.addChild(message);
	const lines = message.render(40);
	const last = lines.length - 1;
	const first = lines.findIndex((line) => line.includes("[Copy]"));
	assert.ok(first >= 0 && first < last);
	for (const [row, expected] of [[last, text], [first, code]] as const) {
		const event = mouseEvent("press", column(lines, row), row, { width: 40, height: lines.length });
		assert.equal(message.handleMouse(event), undefined);
		assert.deepEqual(message.render(40), lines);
		assert.equal(message.handleMouse({ ...event, type: "release" })?.handled, true);
		expectedCopies.push(expected);
	}
	// The original bottom row is no longer a target after resize, padding change, or disabling the feature.
	const x = column(lines);
	message.handleMouse(mouseEvent("press", x, last, { width: 40, height: lines.length }));
	message.render(80);
	native.handleMouseEvent({ button: 0, x, y: last, release: true });
	message.render(40);
	message.handleMouse(mouseEvent("press", x, last, { width: 40, height: lines.length }));
	message.setOutputPad(3);
	message.render(40);
	native.handleMouseEvent({ button: 0, x, y: last, release: true });
	message.setOutputPad(1);
	message.render(40);
	message.handleMouse(mouseEvent("press", x, last, { width: 40, height: lines.length }));
	enabled = false;
	copy.refresh();
	assert.ok(message.render(40).every((line) => !line.includes("[Copy]")));
	native.handleMouseEvent({ button: 0, x, y: last, release: true });
	enabled = true;
	copy.refresh();

	const { component: cachedMarkdown } = copyMarkdown(nestedCode);
	tui.addChild(cachedMarkdown);
	const { lines: rows, state: { regions } } = assertMarkdownCopy(cachedMarkdown, nestedText);
	for (const [index, region] of regions.entries()) {
		const event = mouseEvent("press", region.col, region.row, { width: 60, height: rows.length });
		const target: Component = cachedMarkdown;
		assert.equal(target.handleMouse?.(event), undefined);
		assert.equal(target.handleMouse?.({ ...event, type: "release" })?.handled, true);
		expectedCopies.push(nestedText[index]);
	}
	// Start the actual terminal renderer in this captured child process; no fake terminal or render callback.
	cachedMarkdown.setText(blockA);
	tui.setLayoutRoot(cachedMarkdown);
	tui.start();
	tui.renderNow();
	const nativeButton = readMarkdownCopyState(cachedMarkdown).regions[0]!;
	assert.ok(nativeButton);
	const send = (button: number, x: number, y: number, release = false) => native.handleMouseEvent({ button, x, y, release });
	// A stationary click through the real Proxy must copy exactly once and show the native flash.
	send(0, nativeButton.col, nativeButton.row);
	send(0, nativeButton.col, nativeButton.row, true);
	expectedCopies.push(textA);
	await nextTurn();
	tui.renderNow();
	assert.ok(tui.getScreenLines().some((line) => stripAnsi(line).includes("Copied!")));
	send(0, nativeButton.col, nativeButton.row);
	send(32, nativeButton.col + 1, nativeButton.row);
	send(0, nativeButton.col + 1, nativeButton.row, true);
	expectedCopies.push(textA);
	assert.equal(tui.hasActiveSelection(), false, "a Copy release clears the temporary selection");
	send(0, nativeButton.col, nativeButton.row);
	send(32, 0, nativeButton.row + 1);
	assert.equal(tui.hasActiveSelection(), true, "a long drag remains native selection");
	send(0, 0, nativeButton.row + 1, true);
	send(0, nativeButton.col, nativeButton.row);
	cachedMarkdown.setText(blockB);
	tui.renderNow();
	send(0, nativeButton.col, nativeButton.row, true);
	// Another renderer can share the terminal. Its release must not complete this renderer's press.
	const otherRenderer = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	assert.equal(otherRenderer.terminal, tui.terminal);
	assert.notEqual(otherRenderer.children, tui.children);
	send(0, nativeButton.col, nativeButton.row);
	(otherRenderer as unknown as typeof native).handleMouseEvent({
		button: 0, x: nativeButton.col, y: nativeButton.row, release: true,
	});
	send(0, nativeButton.col, nativeButton.row, true);
	// The actual editor and shared fullscreen hook must copy expanded drafts, not paste markers.
	const draftEditor = decorateOpenTuiEditor(
		new CustomEditor(tuiReference, getEditorTheme(), new KeybindingsManager({})),
		tuiReference,
		{ copyButtons: () => copy.editor },
	);
	const draftLayout = new Container();
	let layoutSpacer = 0;
	const setDraftOffset = (height: number) => {
		layoutSpacer = height;
		draftLayout.clear();
		if (height > 0) draftLayout.addChild(new Spacer(height));
		draftLayout.addChild(draftEditor);
	};
	setDraftOffset(0);
	tui.setLayoutRoot(draftLayout);
	tui.setFocus(draftEditor);
	const pasted = Array.from({ length: 14 }, (_, index) => `  pasted 中文 ${index}  `).join("\n");
	const fullDraft = `  before  \n${pasted}\n after  `;
	draftEditor.setText("  before  \n");
	draftEditor.handleInput(`\x1b[200~${pasted}\x1b[201~`);
	draftEditor.insertTextAtCursor("\n after  ");
	assert.match(draftEditor.getText(), /\[paste #/);
	assert.equal(draftEditor.getExpandedText(), fullDraft);
	const draftButton = () => {
		tui.renderNow();
		// Transient copy flashes can cover the editor's right border in the composited screen.
		const editorLines = draftEditor.render(terminal.columns);
		const editorRow = editorLines.findIndex((line) => stripAnsi(line).includes("[Copy]"));
		assert.ok(editorRow >= 0);
		return { x: column(editorLines, editorRow), y: layoutSpacer + editorRow };
	};
	// Moving the parent layout invalidates the old screen position even though the local region is unchanged.
	const pressDraft = () => {
		const point = draftButton();
		send(0, point.x, point.y);
		return point;
	};
	const layoutCursor = draftEditor.getCursor();
	let point = pressDraft();
	setDraftOffset(2);
	assert.equal(draftButton().y, point.y + 2);
	send(0, point.x, point.y, true);
	assert.deepEqual(draftEditor.getCursor(), layoutCursor);
	assert.equal(tui.hasActiveSelection(), false);
	for (const jitter of [0, 2]) {
		const cursor = draftEditor.getCursor();
		const point = pressDraft();
		if (jitter) send(32, point.x + jitter, point.y);
		send(0, point.x + jitter, point.y, true);
		expectedCopies.push(fullDraft);
		assert.deepEqual(draftEditor.getCursor(), cursor);
		assert.equal(draftEditor.focused, true);
		assert.equal(tui.hasActiveSelection(), false);
	}
	// Leaving the hit region must still cancel a press even when the pointer comes back.
	point = pressDraft();
	send(32, point.x - 3, point.y);
	send(0, point.x, point.y, true);
	point = pressDraft();
	draftEditor.insertTextAtCursor("changed before redraw");
	const changedCursor = draftEditor.getCursor();
	send(0, point.x, point.y, true);
	assert.deepEqual(draftEditor.getCursor(), changedCursor);
	assert.equal(tui.hasActiveSelection(), false);
	// Settings changes and theme-only redraws use the same pending-press rules as other targets.
	point = pressDraft();
	enabled = false;
	copy.refresh();
	enabled = true;
	copy.refresh();
	send(0, point.x, point.y, true);
	point = pressDraft();
	initTheme("light", false);
	tui.renderNow();
	send(0, point.x, point.y, true);
	expectedCopies.push(draftEditor.getExpandedText());
	// No captured component gesture or selection may survive a completed Copy click.
	send(35, point.x - 5, point.y);
	assert.equal(tui.hasActiveSelection(), false);
	draftEditor.setText("abcdef");
	tui.renderNow();
	send(0, 3, layoutSpacer + 1);
	send(0, 3, layoutSpacer + 1, true);
	assert.equal(draftEditor.getCursor().col, 1);
	draftEditor.setText("");
	tui.renderNow();
	assert.ok(tui.getScreenLines().every((line) => !line.includes("[Copy]")));
	draftEditor.setText("cleanup target");
	point = pressDraft();
	copy.cleanup();
	send(0, point.x, point.y, true);
	copy = install();
	point = pressDraft();
	send(0, point.x, point.y, true);
	expectedCopies.push("cleanup target");
	await nextTurn();
	tui.stop();
	// Match Pi's fullscreen -> regular -> fullscreen replacement behind the same Proxy.
	tui.setLayoutRoot(undefined);
	tui.clear();
	renderer = new TuiMainScreen(terminal, false);
	assert.ok(cachedMarkdown.render(60).every((line) => !line.includes("[Copy]")));
	assert.ok(draftEditor.render(60).every((line) => !line.includes("[Copy]")));
	renderer = otherRenderer;
	otherRenderer.setLayoutRoot(cachedMarkdown);
	otherRenderer.start();
	otherRenderer.renderNow();
	const replacementButton = readMarkdownCopyState(cachedMarkdown).regions[0]!;
	assert.ok(replacementButton);
	const replacementNative = otherRenderer as unknown as typeof native;
	const replacementClick = () => {
		for (const release of [false, true]) {
			replacementNative.handleMouseEvent({ button: 0, x: replacementButton.col, y: replacementButton.row, release });
		}
		expectedCopies.push(textB);
	};
	replacementClick();
	// Clearing a renderer replaces its own child array; ownership must be read live, not cached.
	otherRenderer.clear();
	otherRenderer.renderNow();
	replacementClick();
	await nextTurn();
	otherRenderer.stop();
	renderer = tui;
	await nextTurn();
	console.log("expected-copies:" + JSON.stringify(expectedCopies));
} finally {
	copy.cleanup();
	renderer.stop();
}
