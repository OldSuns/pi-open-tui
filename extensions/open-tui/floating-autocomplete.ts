import {
	Container, TuiAltScreen, compositeTuiLine, truncateToWidth, visibleWidth,
	type Component, type EditorComponent, type OverlayHandle, type OverlayOptions,
	type TUI, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { cancelCoveredCopy } from "./copy-buttons.ts";
import { padRight, patchMethod } from "./utils.ts";

// Frame, SelectList prefix and safety padding, then at least four text cells.
const MIN_FLOATING_WIDTH = 12;

// Pi's fullscreen layout is still local to doRender when the indicator is drawn.
// currentLayout describes the previous frame until after overlays are composited.
interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface Box {
	component: Component;
	children: Box[];
	rect: Rect;
	clip: Rect;
	lineOffset?: number;
	lines?: readonly string[];
}

interface Renderer {
	children: Component[];
	compositeScrollToEndIndicator(screen: string[], layout: { root: Box }, width: number): string[];
}

interface CompletionEditor extends EditorComponent {
	focused: boolean;
	borderColor(text: string): string;
	isShowingAutocomplete?(): boolean;
	getAutocompleteMaxVisible?(): number;
	getCursor?(): { line: number; col: number };
	cancelAutocomplete?(): void;
	autocompletePrefix?: string;
	autocompleteDebounceTimer?: unknown;
	autocompleteAbort?: unknown;
	// Check the native list and its actual rendered extent before taking any tail
	// rows. Third-party editors can append unrelated hints after the bottom border.
	autocompleteList?: { getSelectedItem(): unknown };
	renderedAutocompleteHeight?: number;
	renderedVisibleLineCount?: number;
}

interface CompletionInput {
	text: string;
	line: number;
	col: number;
	prefix: string;
}

function matchesInput(editor: CompletionEditor, input: CompletionInput): boolean {
	const cursor = editor.getCursor?.();
	return !editor.autocompleteDebounceTimer && !editor.autocompleteAbort
		&& cursor?.line === input.line && cursor.col === input.col
		&& editor.autocompletePrefix === input.prefix && editor.getText() === input.text;
}

interface Snapshot {
	width: number;
	bottomIdx: number;
	maxVisible: number;
	lines: readonly string[];
	list: NonNullable<CompletionEditor["autocompleteList"]>;
	input?: CompletionInput;
}

function findEditorBox(root: Box, editor: Component): Box | undefined {
	const pending = [root];
	let found: Box | undefined;
	while (pending.length) {
		const box = pending.pop()!;
		if (!Array.isArray(box?.children)) return undefined;
		const component = box.component;
		if (component === editor || (component instanceof Container
			&& component.children.length === 1 && component.children[0] === editor && !box.children.length)) {
			if (found) return undefined;
			found = box;
		}
		pending.push(...box.children);
	}
	return found;
}

function fits(box: Box, snapshot: Snapshot, columns: number, screen: string[]): boolean {
	const { rect, clip } = box;
	if (!rect || !clip || box.lineOffset !== 0 || !Number.isInteger(rect.x) || !Number.isInteger(rect.y)
		|| rect.width !== snapshot.width || rect.height < snapshot.bottomIdx + 1
		|| box.lines?.length !== snapshot.bottomIdx + 1
		|| rect.x < 0 || rect.x + rect.width > columns || rect.y + rect.height > screen.length
		|| rect.x !== clip.x || rect.y !== clip.y || clip.width !== rect.width || clip.height < rect.height) return false;
	// Pi skips compositing on image lines. Its overlay pass strips images anchored
	// inside the popup, but a sidebar image can survive, and we join corners earlier.
	for (let row = rect.y - snapshot.lines.length - 1; row <= rect.y; row++) {
		const line = screen[row];
		if (line === undefined) return false;
		const image = line.search(/\x1b(?:_G|\]1337;File=)/);
		if (image < 0) continue;
		const col = visibleWidth(line.slice(0, image).replace(/\x1b\[\d+A$/, ""));
		if (row === rect.y || col < rect.x || col >= rect.x + rect.width) return false;
	}
	return true;
}

const consumed: TuiMouseEventResult = { handled: true, render: false };

export function installFloatingAutocomplete(
	tui: TUI,
	editor: CompletionEditor,
	baseHandleMouse: NonNullable<Component["handleMouse"]>,
) {
	const proto = TuiAltScreen.prototype as unknown as Renderer;
	const original = proto.compositeScrollToEndIndicator;
	if (typeof original !== "function" || typeof editor.isShowingAutocomplete !== "function"
		|| typeof tui.showOverlay !== "function") return undefined;

	let installed = true;
	let fallbackMinRows: number | undefined;
	let probing = false;
	let handle: OverlayHandle | undefined;
	let handleRendered = false;
	let docked: Snapshot | undefined;
	let pressed: { item: unknown; input: CompletionInput } | undefined;
	const inputs = new WeakMap<Snapshot["list"], CompletionInput>();
	// HStack can measure at several widths. Keep only the chosen width after layout,
	// including for viewport-only frames where Pi reuses component output.
	const snapshots = new Map<number, Snapshot>();
	const options: OverlayOptions = { nonCapturing: true, visible: () => !probing };
	const hide = () => {
		pressed = undefined;
		handle?.hide();
		handle = undefined;
		handleRendered = false;
	};
	const reset = () => {
		hide();
		docked = undefined;
		snapshots.clear();
		fallbackMinRows = undefined;
	};
	// Enter can dispatch a command synchronously, before the next frame. Even
	// an invisible overlay entry would prevent that command switching TUI modes.
	const cancel = editor.cancelAutocomplete;
	const restoreCancel = typeof cancel === "function" ? patchMethod(editor, "cancelAutocomplete", function (this: CompletionEditor) {
		cancel.call(this);
		if (installed) reset();
	}) : undefined;
	const overlay: Component = {
		invalidate() {},
		render(width) {
			if (!docked || width !== docked.width) return [];
			handleRendered = true;
			const rail = editor.borderColor("│");
			return [
				editor.borderColor(`╭${"─".repeat(width - 2)}╮`),
				...docked.lines.map(line => truncateToWidth(`${rail} ${padRight(line, width - 4)}\x1b[0m ${rail}`, width, "")),
			];
		},
		handleMouse(event) {
			const snapshot = docked;
			if (event.type === "press" || event.type === "drag" || event.type === "wheel") pressed = undefined;
			// Pi tracks popup presses itself and must finish selections started outside.
			if (event.type === "drag" || event.type === "release") return undefined;
			if (event.type !== "press" && event.type !== "click" && event.type !== "wheel") return consumed;
			if (!handle?.getBounds() || !snapshot || !editor.focused || editor.autocompleteList !== snapshot.list
				|| !editor.isShowingAutocomplete?.() || event.width !== snapshot.width
				|| event.screenX - event.x !== options.col || event.screenY - event.y !== options.row
				|| event.x < 2 || event.x >= snapshot.width - 2 || event.y < 1
				|| event.y > Math.min(snapshot.maxVisible, snapshot.lines.length)
				|| !snapshot.input || !matchesInput(editor, snapshot.input)) return consumed;
			if (event.type === "click") {
				const start = pressed;
				pressed = undefined;
				if (!start || start.input !== snapshot.input || start.item !== snapshot.list.getSelectedItem()) return consumed;
			}
			const result = baseHandleMouse({
				...event, x: event.x - 2, y: snapshot.bottomIdx + event.y, width: snapshot.width - 4,
			});
			if (!result?.handled) return consumed;
			if (event.type === "press") {
				pressed = { item: snapshot.list.getSelectedItem(), input: snapshot.input };
			}
			// Pi retains the handled press target for click synthesis. Forwarding
			// focus would also transfer keyboard input from the editor to the popup.
			return { handled: true, render: result.render };
		},
	};

	const restore = patchMethod(proto, "compositeScrollToEndIndicator", function (this: Renderer, screen, layout, width) {
		const result = original.call(this, screen, layout, width);
		if (!installed || this.children !== tui.children) return result;
		if (editor.isShowingAutocomplete?.() !== true || tui.mode !== "fullscreen") {
			reset();
			return result;
		}
		if (!snapshots.size) {
			docked = undefined;
			hide();
			return result;
		}
		// Dialogs may temporarily replace the editor in its container. Their
		// layout says nothing about where the list will fit after refocus.
		if (!editor.focused) {
			hide();
			snapshots.clear();
			if (docked) snapshots.set(docked.width, docked);
			return result;
		}
		const box = findEditorBox(layout.root, editor);
		const snapshot = box && snapshots.get(box.rect?.width);
		snapshots.clear();
		// A snapshot from another width or list must not lock this layout inline.
		if (box && (!snapshot || snapshot.list !== editor.autocompleteList)) {
			docked = undefined;
			hide();
			return result;
		}
		// Keep the list inline through incremental resizes until the entire height
		// deficit (including Pi's count row and our top border) has been recovered.
		const missingRows = box && snapshot ? Math.max(snapshot.maxVisible + 2, snapshot.lines.length + 1) - box.rect.y : 0;
		if (!box || !snapshot || missingRows > 0 || !fits(box, snapshot, width, result)) {
			docked = undefined;
			fallbackMinRows = missingRows > 0 ? tui.terminal.rows + missingRows : Infinity;
			hide();
			tui.requestRender();
			return result;
		}
		snapshots.set(snapshot.width, snapshot);
		const { x, y } = box.rect;
		const height = snapshot.lines.length + 1;
		const row = y - height;
		if (!snapshot.input || docked?.list !== snapshot.list || docked.width !== snapshot.width || docked.bottomIdx !== snapshot.bottomIdx
			|| options.row !== row || options.col !== x) pressed = undefined;
		docked = snapshot;
		// Pi retains the options object by reference across frames.
		options.row = row;
		options.col = x;
		options.width = snapshot.width;
		// Another extension can pop the top entry via tui.hideOverlay().
		if (handle && handleRendered && !handle.getBounds()) hide();
		handle ??= tui.showOverlay(overlay, options);
		cancelCoveredCopy(row, x, snapshot.width, height);
		const joined = [...result];
		const top = compositeTuiLine(result[y]!, editor.borderColor("├"), x, 1, width);
		joined[y] = compositeTuiLine(top, editor.borderColor("┤"), x + snapshot.width - 1, 1, width);
		return joined;
	});

	return {
		beginRender(width: number) {
			snapshots.delete(width);
			if (fallbackMinRows !== undefined && (tui.terminal.rows >= fallbackMinRows
				|| tui.mode !== "fullscreen" || !editor.isShowingAutocomplete?.())) fallbackMinRows = undefined;
		},
		capture(width: number, bottomIdx: number, baseLines: readonly string[]): boolean {
			const count = baseLines.length - bottomIdx - 1;
			if (width < MIN_FLOATING_WIDTH || tui.mode !== "fullscreen" || !(tui instanceof TuiAltScreen) || fallbackMinRows !== undefined
				|| (!editor.focused && !docked) || editor.isShowingAutocomplete?.() !== true
				|| count <= 0 || count !== editor.renderedAutocompleteHeight
				|| editor.renderedVisibleLineCount !== bottomIdx - 1
				|| typeof editor.autocompleteList?.getSelectedItem !== "function") return false;
			const maxVisible = editor.getAutocompleteMaxVisible?.() ?? 5;
			const cursor = editor.getCursor?.();
			if (!Number.isSafeInteger(maxVisible) || maxVisible < 1 || !cursor || typeof editor.autocompletePrefix !== "string") return false;
			const list = editor.autocompleteList;
			let input = inputs.get(list);
			if (!input) {
				input = { text: editor.getText(), line: cursor.line, col: cursor.col, prefix: editor.autocompletePrefix };
				inputs.set(list, input);
			}
			// Keep stale rows out of the inline editor while a replacement list is
			// pending. They can still be displayed, but cannot accept a mouse action.
			snapshots.set(width, {
				width, bottomIdx, maxVisible, lines: baseLines.slice(bottomIdx + 1), list,
				input: matchesInput(editor, input) ? input : undefined,
			});
			return true;
		},
		hasBlockingOverlay() {
			probing = true;
			try { return tui.hasOverlay(); }
			finally { probing = false; }
		},
		cleanup() {
			installed = false;
			restore();
			restoreCancel?.();
			reset();
		},
	};
}
