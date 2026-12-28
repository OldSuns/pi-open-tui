import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { initTheme, UserMessageComponent, type MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, TuiAltScreen, visibleWidth, type Component, type MarkdownTheme, type Terminal, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { mouseEvent, plainTheme as theme } from "./fixtures/test-helpers.ts";
import { handleCopyMouse, installCopyButtons, markCopyScope, restoreTabs, type CopyRegion } from "../extensions/open-tui/copy-buttons.ts";
import { installRealCopyButtons } from "./fixtures/copy-test-helpers.ts";

const identity = (text: string) => text;
function colors(highlight?: MarkdownTheme["highlightCode"], fallback = identity) {
	return new Proxy({}, {
		get: (_, key) => key === "highlightCode" ? highlight : key === "codeBlock" ? fallback : key === "codeBlockIndent" ? undefined : identity,
	}) as MarkdownTheme;
}

function setup(mode: "fullscreen" | "regular" = "fullscreen", enabled = true) {
	const tui = { mode, invalidate() {}, requestRender() {} } as unknown as TUI;
	return installCopyButtons({ getTui: () => tui, getTheme: () => theme, isEnabled: () => enabled });
}

function markdown(text: string, context: Partial<MarkdownTransformContext> = {}, markdownTheme = colors()): Markdown {
	const ctx: MarkdownTransformContext = { messageType: "assistant", isStreaming: false, availableWidth: 0, ...context };
	return new Markdown(text, 0, 0, markdownTheme, undefined, { transform: (md) => markCopyScope(md, ctx) });
}

function mouse(type: TuiMouseEvent["type"], x: number, y: number, button: TuiMouseEvent["button"] = "left"): TuiMouseEvent {
	return mouseEvent(type, x, y, { button });
}

const md = "Intro\n\n```ts\nconst a = 1;\n```\n";

function install(t: TestContext) {
	const original = Markdown.prototype.render;
	const copy = setup();
	t.after(() => {
		copy.cleanup();
		assert.equal(Markdown.prototype.render, original);
		assert.equal(Object.hasOwn(Markdown.prototype, "handleMouse"), false);
	});
}

test("Copy frames replace fences without changing height or overflowing", (t) => {
	install(t);
	const lines = markdown(md).render(30);
	const top = lines.findIndex((line) => line.startsWith("╭─ ts "));
	assert.ok(top >= 0);
	assert.match(lines[top]!, /^╭─ ts ─+ \[Copy\] ╮/);
	assert.match(lines[top + 1]!, /^│ const a = 1;\s*│/);
	assert.match(lines[top + 2]!, /^╰─+╯/);
	assert.ok(lines.every((line) => visibleWidth(line) === 30 && !/```|\x1b_open-tui/.test(line)));
	const wide = markdown(`\`\`\`\n${"x".repeat(40)}\n\`\`\``).render(30);
	assert.ok(wide.every((line) => visibleWidth(line) === 30));
	assert.match(wide[0]!, /\[Copy\] ╮$/);
	assert.equal(wide.filter((line) => line.startsWith("│ x")).length, 2);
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

test("highlighting caches distinguish languages, survive resize and reset on invalidation", (t) => {
	install(t);
	const highlighted: (string | undefined)[] = [];
	const source = ["ts", "js", "", "ts"].map((lang) => `> \`\`\`${lang}\n> value\n> \`\`\``).join("\n>\n");
	const component = markdown(source, {}, colors((code, lang) => {
		highlighted.push(lang);
		return [`${lang || "plain"}: ${code}`];
	}));
	for (const width of [30, 40, 30]) {
		const lines = component.render(width);
		for (const lang of ["ts", "js", "plain"]) assert.equal(lines.filter((line) => line.includes(lang + ": value")).length, lang === "ts" ? 2 : 1);
	}
	assert.deepEqual(highlighted, ["ts", "js", ""]);
	component.invalidate();
	component.render(30);
	assert.equal(highlighted.length, 6);
});

test("fallback colors stay independent of the native highlight cache", (t) => {
	install(t);
	let color = 31, highlighted = 0;
	const palette = colors(undefined, (line) => `\x1b[${color}m${line}\x1b[0m`);
	let highlightCode: MarkdownTheme["highlightCode"];
	const component = markdown(md, {}, new Proxy(palette, {
		get: (target, key) => key === "highlightCode" ? highlightCode : Reflect.get(target, key),
	}));
	assert.ok(component.render(30).some((line) => line.includes("\x1b[31mconst a = 1;\x1b[0m")));
	color = 34;
	assert.ok(component.render(40).some((line) => line.includes("\x1b[34mconst a = 1;\x1b[0m")));
	highlightCode = (code) => { highlighted++; return [`\x1b[32m${code}\x1b[0m`]; };
	assert.ok(component.render(7).some((line) => line.includes("\x1b[32m")));
	assert.equal(highlighted, 1, "fallback rendering must leave the native highlight cache empty");
	highlightCode = undefined;
	assert.ok(component.render(30).some((line) => line.includes("\x1b[34mconst a = 1;\x1b[0m")),
		"fallback rendering must ignore previously cached syntax colors");
});

test("invalid highlight caches are ignored and remain untouched", (t) => {
	install(t);
	const cacheKey = "ts\0const a = 1;";
	const invalidValues = ["cached text", { lines: ["cached text"] }, ["cached text", 42], null, false, 0];
	const caches = [undefined, {}, ...invalidValues.map((value) => new Map([[cacheKey, value]]))];
	for (const cache of caches) {
		const cached = cache instanceof Map ? cache.get(cacheKey) : undefined;
		let highlighted = 0;
		const component = markdown(md, {}, colors((code) => { highlighted++; return code.split("\n"); }));
		Object.defineProperty(component, "blockHighlightedCode", { get: () => cache, set: () => {}, configurable: true });
		for (const width of [30, 40, 30]) {
			assert.ok(component.render(width).some((line) => line.includes("│ const a = 1;")));
			if (cache instanceof Map) assert.strictEqual(cache.get(cacheKey), cached, "external cache entries must stay intact");
		}
		assert.equal(highlighted, 3, "uncached rendering must still highlight on every width change");
	}
});

test("user-message caches track resize, settings and themes without changing Pi's shared arrays", (t) => {
	const nativeUserRender = UserMessageComponent.prototype.render;
	const nativeMarkdownRender = Markdown.prototype.render;
	const { tui, copy, enable } = installRealCopyButtons();
	t.after(() => { copy.cleanup(); initTheme("dark", false); });
	const plain = new UserMessageComponent("plain user text", undefined, 1, [markCopyScope]);
	const nativeLines = nativeUserRender.call(plain, 40);
	const original = [...nativeLines];
	const decorated = plain.render(40);
	assert.match(decorated.at(-1)!, /\[Copy\]/);
	assert.deepEqual(nativeLines, original, "the native plain cache must stay undecorated");
	assert.strictEqual(plain.render(40), decorated, "unchanged decorated frames should be shared");
	const code = markdown(md);
	const framed = code.render(40);
	const nativeCode = nativeMarkdownRender.call(code, 40);
	assert.notStrictEqual(framed, nativeCode, "stripping Copy markers must not mutate Pi's cached Markdown array");
	assert.strictEqual(code.render(40), framed);
	const message = new UserMessageComponent("hello\n\n```js\nx()\n```", undefined, 1, [markCopyScope]);
	tui.addChild(message);
	const render = (width: number) => {
		const lines = message.render(width);
		assert.ok(lines.every((line) => visibleWidth(line) <= width));
		assert.equal(lines.filter((line) => line.includes("[Copy]")).length, 2);
		assert.match(lines.at(-1)!, /\[Copy\]/);
		return lines;
	};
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
	copy.cleanup();
	assert.ok(message.render(40).every((line) => !line.includes("[Copy]")));
});

test("copies on a left press and a release within tolerance only", () => {
	const owner = {};
	const regions: CopyRegion[] = [{ row: 2, col: 10, width: 4, text: "code" }];
	const copied: string[] = [];
	const onCopy = (text: string) => copied.push(text);

	const send = (event: TuiMouseEvent) => handleCopyMouse(owner, regions, event, onCopy);
	for (const event of [mouse("press", 11, 2, "right"), mouse("wheel", 11, 2, "none"), mouse("press", 9, 2)]) {
		assert.equal(send(event), undefined);
	}
	for (const release of [mouse("release", 11, 3), ...["shift", "alt", "ctrl"].map((key) => ({ ...mouse("release", 11, 2), [key]: true }))]) {
		send(mouse("press", 11, 2));
		assert.equal(send(release), undefined);
	}
	for (const x of [35, 13]) {
		assert.equal(send(mouse("press", 11, 2)), undefined);
		assert.equal(send(mouse("drag", x, 2)), undefined);
		send(mouse("release", 11, 2));
		assert.equal(send(mouse("click", 11, 2)), undefined);
		assert.equal(copied.length, x === 35 ? 0 : 1);
	}

	handleCopyMouse(owner, regions, mouse("press", 11, 2), onCopy);
	handleCopyMouse({}, [], mouse("press", 11, 2), onCopy);
	handleCopyMouse(owner, regions, mouse("release", 11, 2, "none"), onCopy);
	assert.deepEqual(copied, ["code", "code"], "child dispatch must not discard a parent's label press");
});

test("restores tabs from the source code block when shapes match", () => {
	const source = "a\n\n```make\nall:\n\techo hi\n```\n\n```sh\nls\n```";
	assert.equal(restoreTabs(source, 0, "all:\n   echo hi"), "all:\n\techo hi");
	assert.equal(restoreTabs(source, 1, "ls"), "ls");
	assert.equal(restoreTabs(source, 0, "something else"), "something else");
	assert.equal(restoreTabs("no tabs", 0, "x"), "x");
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

test("component Copy releases follow the current parent layout and clear an unmounted target", (t) => {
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
	t.after(() => { copy.cleanup(); tui.resetTextSelection(); });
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
});
