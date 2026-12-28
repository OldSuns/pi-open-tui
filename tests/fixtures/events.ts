import { createEventBus, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import openTui from "../../extensions/open-tui/index.ts";

export function extensionEvents(cwd: string, ui: object, tui?: object) {
	type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	let command: (args: string, ctx: ExtensionContext) => unknown;
	let editor: unknown;
	const ctx = {
		hasUI: true, mode: "tui", isIdle: () => false, isProjectTrusted: () => true, cwd,
		ui: {
			setHeader() {}, setFooter() {}, getEditorComponent: () => editor,
			setEditorComponent(factory: unknown) {
				editor = factory;
				if (tui && typeof factory === "function") factory(tui, { borderColor: (s: string) => s }, { matches: () => false });
			},
			...ui,
		},
	} as unknown as ExtensionContext;
	openTui({
		events: createEventBus(), getThinkingLevel: () => "high",
		on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		registerCommand: (_: string, options: { handler: typeof command }) => { command = options.handler; },
		registerToolRenderer() {}, registerMarkdownTransformer() {},
	} as unknown as ExtensionAPI);
	const emit = async (type: string, event: object = { type }) => {
		for (const handler of handlers.get(type) ?? []) await handler(event, ctx);
	};
	return { emit, settings: () => command("", ctx) };
}
