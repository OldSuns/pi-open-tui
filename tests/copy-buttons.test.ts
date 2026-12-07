import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { initTheme, UserMessageComponent, type MarkdownTransformContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, TuiAltScreen, visibleWidth, type Component, type MarkdownTheme, type Terminal, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { createInteractiveTuiReference } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import {
	handleCopyMouse,
	installCopyButtons,
	markCopyScope,
	restoreTabs,
	type CopyRegion,
} from "../extensions/open-tui/copy-buttons.ts";
import { installRealCopyButtons } from "./fixtures/copy-test-helpers.ts";
import { mouseEvent } from "./fixtures/test-helpers.ts";

const identity = (text: string) => text;
const markdownTheme = new Proxy({}, {
	get: (_target, key) => (key === "highlightCode" || key === "codeBlockIndent" ? undefined : identity),
}) as MarkdownTheme;
const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;

function setup(mode: "fullscreen" | "regular" = "fullscreen", enabled = true) {
	const tui = { mode, invalidate() {}, requestRender() {} } as unknown as TUI;
	return installCopyButtons({ getTui: () => tui, getTheme: () => theme, isEnabled: () => enabled });
}

function markdown(text: string, context: Partial<MarkdownTransformContext> = {}): Markdown {
	const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0, ...context };
	return new Markdown(text, 0, 0, markdownTheme, undefined, { transform: (md) => markCopyScope(md, ctx) });
}

function mouse(type: TuiMouseEvent["type"], x: number, y: number, button: TuiMouseEvent["button"] = "left"): TuiMouseEvent {
	return mouseEvent(type, x, y, { button });
}

const md = "Intro\n\n```ts\nconst a = 1;\n```\n";

// Frames, label eligibility, and user-message caches.
test("frames code blocks with [Copy] embedded in the top border", () => {
	const copy = setup();
	try {
		const lines = markdown(md).render(30);
		const top = lines.findIndex((line) => line.startsWith("╭─ ts "));
		assert.ok(top >= 0);
		assert.match(lines[top]!, /^╭─ ts ─+ \[Copy\] ╮/);
		assert.match(lines[top + 1]!, /^│ const a = 1;\s*│/);
		assert.match(lines[top + 2]!, /^╰─+╯/);
		// The frame replaces the fences, so the block keeps its height and width.
		assert.ok(lines.every((line) => !line.includes("```") && visibleWidth(line) === 30));
		assert.ok(lines.every((line) => !line.includes("\x1b_open-tui")), "marker must be stripped");
		// Long code wraps inside the frame instead of pushing the border out.
		const wide = markdown(`\`\`\`\n${"x".repeat(40)}\n\`\`\``).render(30);
		assert.ok(wide.every((line) => visibleWidth(line) === 30));
		assert.match(wide[0]!, /\[Copy\] ╮$/);
		assert.equal(wide.filter((line) => line.startsWith("│ x")).length, 2);
	} finally {
		copy.cleanup();
	}
});

test("keeps Pi's fences or drops the label where a copy would be wrong", () => {
	for (const [mode, enabled, context, width, framed] of [
		["fullscreen", true, { isStreaming: true }, 30, true],
		["fullscreen", true, {}, 12, true],
		["fullscreen", true, { messageType: "assistant-thinking" }, 30, false],
		["regular", true, {}, 30, false],
		["fullscreen", false, {}, 30, false],
		["fullscreen", true, {}, 7, false],
	] as const) {
		const copy = setup(mode, enabled);
		try {
			const lines = markdown(md, context).render(width);
			const label = `${mode} ${enabled} ${JSON.stringify(context)} ${width}`;
			assert.ok(lines.every((line) => !line.includes("Copy")), label);
			assert.equal(lines.some((line) => line.startsWith("╭─")), framed, label);
		} finally {
			copy.cleanup();
		}
	}
});

test("keeps regions across cached renders and restores prototypes on cleanup", () => {
	const originalRender = Markdown.prototype.render;
	const copy = setup();
	try {
		const component = markdown(md);
		const mouseTarget = component as unknown as Required<Pick<Component, "handleMouse">>;
		const first = component.render(30);
		assert.equal(component.render(30), first);
		const row = first.findIndex((line) => line.includes("Copy"));
		const col = first[row]!.indexOf("[Copy]");
		// Press stays available to Pi's selection, even over a cached label.
		assert.equal(mouseTarget.handleMouse(mouse("press", col, row)), undefined);
		assert.equal(mouseTarget.handleMouse(mouse("press", 0, row)), undefined);
	} finally {
		copy.cleanup();
	}
	assert.equal(Markdown.prototype.render, originalRender);
	assert.equal(Object.prototype.hasOwnProperty.call(Markdown.prototype, "handleMouse"), false);
});

test("reuses code highlighting across width changes and refreshes it after invalidation", () => {
	const highlighted: string[] = [];
	const countingTheme = new Proxy({}, {
		get: (_target, key) => (key === "highlightCode"
			? (code: string) => { highlighted.push(code); return code.split("\n").map(identity); }
			: key === "codeBlockIndent" ? undefined : identity),
	}) as MarkdownTheme;
	const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0 };
	const copy = setup();
	try {
		const component = new Markdown(md, 0, 0, countingTheme, undefined, { transform: (text) => markCopyScope(text, ctx) });
		component.render(30);
		// A resize re-renders the block; pi-tui's per-block cache must keep the highlighter out of it.
		component.render(40);
		component.render(30);
		assert.equal(highlighted.length, 1, "a width change must not re-highlight a finished block");
		component.invalidate();
		component.render(30);
		assert.equal(highlighted.length, 2, "invalidation must re-highlight the block");
		component.setText(`${md}\n\`\`\`ts\nconst b = 2;\n\`\`\`\n`);
		component.render(30);
		assert.ok(highlighted.includes("const b = 2;"), "new code is still highlighted");
	} finally {
		copy.cleanup();
	}
});

test("keeps different and empty code languages separate within a shared block cache", () => {
	const highlighted: (string | undefined)[] = [];
	const languageTheme = new Proxy({}, {
		get: (_target, key) => (key === "highlightCode"
			? (code: string, lang?: string) => { highlighted.push(lang); return [`${lang || "plain"}: ${code}`]; }
			: key === "codeBlockIndent" ? undefined : identity),
	}) as MarkdownTheme;
	// All fences belong to one blockquote and therefore share Pi's highlight cache.
	const source = ["ts", "js", "", "ts"].map((lang) => `> \`\`\`${lang}\n> value\n> \`\`\``).join("\n>\n");
	const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0 };
	const copy = setup();
	try {
		const component = new Markdown(source, 0, 0, languageTheme, undefined, { transform: (text) => markCopyScope(text, ctx) });
		for (const width of [30, 40, 30]) {
			const lines = component.render(width);
			for (const lang of ["ts", "js", "plain"]) {
				assert.equal(lines.filter((line) => line.includes(`${lang}: value`)).length, lang === "ts" ? 2 : 1);
			}
		}
		assert.deepEqual(highlighted, ["ts", "js", ""]);
	} finally {
		copy.cleanup();
	}
});

test("fallback code colors stay current without reading or polluting the native highlight cache", () => {
	let color = 31;
	let highlightCode: MarkdownTheme["highlightCode"];
	let highlighted = 0;
	const changingTheme = new Proxy({}, {
		get: (_target, key) => (key === "highlightCode" ? highlightCode
			: key === "codeBlock" ? (line: string) => `\x1b[${color}m${line}\x1b[0m`
				: key === "codeBlockIndent" ? undefined : identity),
	}) as MarkdownTheme;
	const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0 };
	const copy = setup();
	try {
		const component = new Markdown(md, 0, 0, changingTheme, undefined, { transform: (text) => markCopyScope(text, ctx) });
		assert.ok(component.render(30).some((line) => line.includes("\x1b[31mconst a = 1;\x1b[0m")));
		color = 34;
		assert.ok(component.render(40).some((line) => line.includes("\x1b[34mconst a = 1;\x1b[0m")));
		highlightCode = (code) => { highlighted++; return [`\x1b[32m${code}\x1b[0m`]; };
		// Narrow rendering uses Pi's native fences and must not reuse the fallback colors.
		assert.ok(component.render(7).some((line) => line.includes("\x1b[32m")));
		assert.equal(highlighted, 1, "fallback rendering must leave the native highlight cache empty");
		highlightCode = undefined;
		assert.ok(component.render(30).some((line) => line.includes("\x1b[34mconst a = 1;\x1b[0m")),
			"fallback rendering must ignore previously cached syntax colors");
	} finally {
		copy.cleanup();
	}
});

test("renders safely without reusing invalid highlight caches or overwriting their entries", () => {
	const cacheKey = "ts\0const a = 1;";
	const invalidValues = ["cached text", { lines: ["cached text"] }, ["cached text", 42], null, false, 0];
	const caches = [undefined, {}, ...invalidValues.map((value) => new Map([[cacheKey, value]]))];
	const copy = setup();
	try {
		for (const cache of caches) {
			const cached = cache instanceof Map ? cache.get(cacheKey) : undefined;
			let highlighted = 0;
			const countingTheme = new Proxy({}, {
				get: (_target, key) => (key === "highlightCode"
					? (code: string) => { highlighted++; return code.split("\n"); }
					: key === "codeBlockIndent" ? undefined : identity),
			}) as MarkdownTheme;
			const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0 };
			const component = new Markdown(md, 0, 0, countingTheme, undefined, { transform: (text) => markCopyScope(text, ctx) });
			// Keep the simulated field value even when Pi assigns its current block's Map.
			Object.defineProperty(component, "blockHighlightedCode", { get: () => cache, set: () => {}, configurable: true });
			for (const width of [30, 40, 30]) {
				assert.ok(component.render(width).some((line) => line.includes("│ const a = 1;")));
				if (cache instanceof Map) assert.strictEqual(cache.get(cacheKey), cached, "external cache entries must stay intact");
			}
			assert.equal(highlighted, 3, "uncached rendering must still highlight on every width change");
		}
	} finally {
		copy.cleanup();
	}
});

test("labels the last row of a user message inside the bubble", () => {
	initTheme();
	const copy = setup();
	try {
		const lines = new UserMessageComponent("hello\n\n```js\nx()\n```", undefined, 1, [markCopyScope]).render(40);
		const last = lines[lines.length - 1]!;
		assert.match(last, /Copy/);
		assert.equal(visibleWidth(last), 40);
		// One label on the fence row, one on the bubble's last row.
		assert.equal(lines.filter((line) => line.includes("Copy")).length, 2);
	} finally {
		copy.cleanup();
	}
});

test("scroll cache keeps real user-message buttons current across resize, settings, and themes", () => {
	const { tui, copy, enable } = installRealCopyButtons();
	const message = new UserMessageComponent("hello\n\n```js\nx()\n```", undefined, 1, [markCopyScope]);
	tui.addChild(message);
	const render = (width: number) => {
		const lines = message.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.equal(lines.filter((line) => line.includes("[Copy]")).length, 2);
		assert.match(lines.at(-1)!, /\[Copy\]/);
		return lines;
	};
	try {
		const dark = render(40);
		assert.deepEqual(render(40), dark);
		render(80);
		assert.deepEqual(render(40), dark);
		message.setOutputPad(3);
		assert.notDeepEqual(render(40), dark);
		message.setOutputPad(1);
		assert.deepEqual(render(40), dark);
		initTheme("light", false);
		tui.invalidate();
		assert.notDeepEqual(render(40), dark);
		enable(false);
		assert.ok(message.render(40).every((line) => !line.includes("[Copy]")));
		enable(true);
		render(40);
		assert.ok(message.render(6).every((line) => !line.includes("[Copy]")));
		render(40);
	} finally {
		copy.cleanup();
		assert.ok(message.render(40).every((line) => !line.includes("[Copy]")));
		initTheme("dark", false);
	}
});

test("Copy decoration preserves Pi's shared render arrays", () => {
	const nativeUserRender = UserMessageComponent.prototype.render;
	const nativeMarkdownRender = Markdown.prototype.render;
	const { copy, enable } = installRealCopyButtons();
	try {
		const message = new UserMessageComponent("plain user text", undefined, 1, [markCopyScope]);
		const nativeLines = nativeUserRender.call(message, 40);
		const original = [...nativeLines];
		const decorated = message.render(40);
		assert.match(decorated.at(-1)!, /\[Copy\]/);
		assert.deepEqual(nativeLines, original, "the native message cache must stay undecorated");
		assert.strictEqual(message.render(40), decorated, "unchanged decorated frames should be shared");
		enable(false);
		assert.deepEqual(message.render(40), new UserMessageComponent("plain user text").render(40));
		enable(true);
		const code = markdown(md);
		const framed = code.render(40);
		const nativeCode = nativeMarkdownRender.call(code, 40);
		assert.notStrictEqual(framed, nativeCode, "stripping Copy markers must not mutate Pi's cached Markdown array");
		assert.strictEqual(code.render(40), framed);
	} finally {
		copy.cleanup();
	}
});

// Actual clipboard transport and mouse release rules.
test("scroll cache copies current user messages through real mouse handlers and OSC 52", {
	skip: process.platform !== "linux" ? "Real clipboard clicks run in headless Linux to preserve the desktop clipboard" : false,
}, () => {
	// No display or external clipboard helpers, including WSL's Windows interop: use Pi's real OSC 52 route.
	const env: NodeJS.ProcessEnv = { ...process.env, PATH: dirname(process.execPath), PI_CLIPBOARD_OSC52: "1" };
	delete env.DISPLAY;
	delete env.WAYLAND_DISPLAY;
	delete env.TERMUX_VERSION;
	const child = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "copy-cache-clicks.ts")], {
		env, encoding: "utf8", timeout: 15_000,
	});
	assert.ifError(child.error);
	assert.equal(child.status, 0, child.stderr);
	const expected = /expected-copies:([^\n]+)/.exec(child.stdout);
	assert.ok(expected, "the real mouse checks must finish");
	const copied = [...child.stdout.matchAll(/\x1b\]52;c;([^\x07]*)\x07/g)]
		.map((match) => Buffer.from(match[1]!, "base64").toString("utf8"));
	assert.deepEqual(copied, JSON.parse(expected[1]!), "only current labels may copy, with the current message text");
});

test("copies on a left press and a release within tolerance only", () => {
	const owner = {};
	const regions: CopyRegion[] = [{ row: 2, col: 10, width: 4, text: "code" }];
	const copied: string[] = [];
	const onCopy = (text: string) => copied.push(text);

	assert.equal(handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy), undefined);
	assert.equal(handleCopyMouse(owner, regions, mouse("drag", 13, 2), onCopy), undefined);
	assert.ok(handleCopyMouse(owner, regions, mouse("release", 13, 2), onCopy));
	assert.deepEqual(copied, ["code"]);
	// The synthesized click after release must not copy twice.
	assert.equal(handleCopyMouse(owner, regions, mouse("click", 13, 2), onCopy), undefined);

	handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy);
	handleCopyMouse(owner, regions, mouse("release", 11, 3), onCopy);
	assert.deepEqual(copied, ["code"], "release on another row cancels");

	assert.equal(handleCopyMouse(owner, regions, mouse("press", 11, 2, "right"), onCopy), undefined);
	assert.equal(handleCopyMouse(owner, regions, mouse("wheel", 11, 2, "none"), onCopy), undefined);
	assert.equal(handleCopyMouse(owner, regions, mouse("press", 9, 2), onCopy), undefined);

	handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy);
	assert.equal(handleCopyMouse(owner, regions, mouse("drag", 35, 2), onCopy), undefined);
	assert.equal(handleCopyMouse(owner, regions, mouse("release", 11, 2), onCopy), undefined);
	assert.deepEqual(copied, ["code"], "returning after a long drag must not copy");

	for (const modifier of ["shift", "alt", "ctrl"] as const) {
		handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy);
		assert.equal(handleCopyMouse(owner, regions, { ...mouse("release", 11, 2), [modifier]: true }, onCopy), undefined);
	}
	assert.deepEqual(copied, ["code"]);

	handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy);
	handleCopyMouse({}, [], mouse("press", 11, 2), onCopy);
	handleCopyMouse(owner, regions, mouse("release", 11, 2, "none"), onCopy);
	assert.deepEqual(copied, ["code", "code"], "child dispatch must not discard a parent's label press");
});

// Source tabs, cleanup, and fullscreen selection.
test("restores tabs from the source code block when shapes match", () => {
	const source = "a\n\n```make\nall:\n\techo hi\n```\n\n```sh\nls\n```";
	assert.equal(restoreTabs(source, 0, "all:\n   echo hi"), "all:\n\techo hi");
	assert.equal(restoreTabs(source, 1, "ls"), "ls");
	assert.equal(restoreTabs(source, 0, "something else"), "something else");
	assert.equal(restoreTabs("no tabs", 0, "x"), "x");
});

test("restores code tabs without copying list and quote indentation", () => {
	for (const source of [
		"- build\n\n  ```make\n  all:\n  \techo hi\n  ```",
		"- ```make\n  all:\n  \techo hi\n  ```",
		"> - build\n>\n>   ~~~make\n>   all:\n>   \techo hi\n>   ~~~",
		"- outer\n  - inner\n\n    ```make\n    all:\n    \techo hi\n    ```",
		"  ```make\n  all:\n  \techo hi\n  ```",
		"- build\n\n\t```make\n\tall:\n\t\techo hi\n\t```",
	]) {
		assert.equal(restoreTabs(source, 0, "all:\n   echo hi"), "all:\n\techo hi", source);
	}
	const repeated = "```make\nall:\n   echo hi\n```\n\n- build\n\n  ```make\n  all:\n  \techo hi\n  ```";
	assert.equal(restoreTabs(repeated, 0, "all:\n   echo hi"), "all:\n   echo hi");
	assert.equal(restoreTabs(repeated, 1, "all:\n   echo hi"), "all:\n\techo hi");
	assert.equal(restoreTabs("    indented\n\n" + repeated, 2, "all:\n   echo hi"), "all:\n\techo hi");
	assert.equal(restoreTabs("- build\n\n  ```\n  \t\n  x\ty\n  ```", 0, "   \nx   y"), "\t\nx\ty");
	const html = "<pre>\n```make\nall:\n   echo hi\n```\n</pre>\n\n";
	assert.equal(restoreTabs(html + repeated, 1, "all:\n   echo hi"), "all:\n\techo hi");
	assert.equal(restoreTabs("> ```\n> \n> \tx\n> ```", 0, "\n   x"), "\n\tx");
	assert.equal(restoreTabs("```\n\ue000\tx\n```", 0, "\ue000   x"), "\ue000\tx");
});

test("cleanup disables render wrappers retained by other extensions", () => {
	initTheme();
	const originalMarkdownRender = Markdown.prototype.render;
	const originalUserRender = UserMessageComponent.prototype.render;
	const copy = setup();
	const patchedMarkdownRender = Markdown.prototype.render;
	const patchedUserRender = UserMessageComponent.prototype.render;
	const markdownWrapper = function (this: Markdown, width: number) { return patchedMarkdownRender.call(this, width); };
	const userWrapper = function (this: UserMessageComponent, width: number) { return patchedUserRender.call(this, width); };
	Markdown.prototype.render = markdownWrapper;
	UserMessageComponent.prototype.render = userWrapper;
	try {
		copy.cleanup();
		assert.equal(Markdown.prototype.render, markdownWrapper, "keep the later extension's wrapper");
		assert.equal(UserMessageComponent.prototype.render, userWrapper);
		assert.ok(markdown(md).render(40).every((line) => !line.includes("[Copy]")));
		assert.ok(new UserMessageComponent("hello").render(40).every((line) => !line.includes("[Copy]")));
		const next = setup();
		try {
			copy.cleanup();
			assert.equal(new UserMessageComponent("hello").render(40).filter((line) => line.includes("[Copy]")).length, 1);
		} finally {
			next.cleanup();
		}
	} finally {
		copy.cleanup();
		Markdown.prototype.render = originalMarkdownRender;
		UserMessageComponent.prototype.render = originalUserRender;
	}
});

test("component Copy releases follow the current parent layout and clear an unmounted target", () => {
	const terminal = { columns: 40, rows: 10, write() {} } as unknown as Terminal;
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	tui.requestRender = () => {};
	const native = tui as unknown as {
		stopped: boolean;
		altScreenActive: boolean;
		handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
	};
	native.stopped = false;
	native.altScreenActive = true;
	const copied: { text: string; y: number; screenY: number }[] = [];
	const regions: CopyRegion[] = [{ row: 0, col: 10, width: 6, text: "draft" }];
	const component: Component = {
		render: () => ["          [Copy]", "draft body", "tail"],
		invalidate() {},
		handleMouse: (event) => handleCopyMouse(component, regions, event, (text, release) => {
			copied.push({ text, y: release.y, screenY: release.screenY });
		}, true),
	};
	const root = new Container();
	const setOffset = (height: number) => {
		root.clear();
		root.addChild(new Spacer(height));
		root.addChild(component);
	};
	const copy = installCopyButtons({ getTui: () => tui, getTheme: () => theme, isEnabled: () => true });
	const send = (y: number, release = false, x = 10) => native.handleMouseEvent({ button: 0, x, y, release });
	try {
		setOffset(1);
		tui.setLayoutRoot(root);
		tui.renderNow();
		send(1);
		setOffset(3);
		tui.renderNow();
		send(1, true);
		assert.deepEqual(copied, [], "releasing at the old screen position must not copy an unhit component");
		assert.equal(tui.hasActiveSelection(), false);
		send(3);
		send(3, true, 12);
		assert.deepEqual(copied, [{ text: "draft", y: 0, screenY: 3 }], "release coordinates must be local to the current component");
		assert.equal(tui.hasActiveSelection(), false);
		send(3);
		root.removeChild(component);
		tui.renderNow();
		send(3, true);
		assert.equal(copied.length, 1, "unmounted targets cannot complete a held press");
		root.addChild(component);
		tui.renderNow();
		send(3);
		send(3, true);
		assert.equal(copied.length, 2, "an invalidated gesture must not break the next normal Copy click");
	} finally {
		copy.cleanup();
		tui.resetTextSelection();
	}
});

test("fullscreen mouse routing preserves selection and copies only clicks", () => {
	const terminal = { columns: 40, rows: 10, write() {} } as unknown as Terminal;
	const tui = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: false });
	// Pi 1.5.0 gives extensions a stable Proxy whose methods are bound to the
	// current renderer, so the patched prototype method still receives `tui` as
	// `this` while getTui() returns a different object.
	const tuiReference = createInteractiveTuiReference(() => tui);
	tui.requestRender = () => {};
	const internals = tui as unknown as {
		stopped: boolean;
		altScreenActive: boolean;
		handleMouseEvent(event: { button: number; x: number; y: number; release: boolean }): void;
	};
	internals.stopped = false;
	internals.altScreenActive = true;
	const copied: string[] = [];
	const regions: CopyRegion[] = [{ row: 0, col: 10, width: 6, text: "code" }];
	const component: Component = {
		render: () => ["          [Copy]", "code body"],
		invalidate() {},
		handleMouse: (event) => handleCopyMouse(component, regions, event, (text) => copied.push(text)),
	};
	const copy = installCopyButtons({ getTui: () => tuiReference, getTheme: () => theme, isEnabled: () => true });
	const send = (button: number, x: number, y: number, release = false) => internals.handleMouseEvent({ button, x, y, release });
	try {
		tui.setLayoutRoot(component);
		tui.renderNow();
		send(0, 11, 0);
		send(32, 2, 1);
		assert.equal(tui.hasActiveSelection(), true, "Pi must receive the drag");
		send(0, 2, 1, true);
		assert.deepEqual(copied, []);

		send(0, 11, 0);
		send(32, 35, 0);
		send(0, 11, 0, true);
		assert.deepEqual(copied, [], "a long drag returning to the label is not a click");

		send(0, 11, 0);
		send(32, 12, 0);
		send(0, 12, 0, true);
		assert.deepEqual(copied, ["code"]);
		assert.equal(tui.hasActiveSelection(), false, "a valid copy click clears its temporary selection");

		send(0, 11, 0);
		send(0, 0, 1);
		send(0, 11, 0, true);
		assert.deepEqual(copied, ["code"], "a new press outside the label cancels a pending copy");
	} finally {
		copy.cleanup();
		tui.resetTextSelection();
	}
});
