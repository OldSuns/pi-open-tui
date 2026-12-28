export type IconMode = "auto" | "nerd" | "unicode" | "ascii";

export interface IconGlyphs {
	cwd: string;
	host: string;
	session: string;
	git: string;
	working: string;
	done: string;
	context: string;
	model: string;
	thinking: string;
	input: string;
	output: string;
	cacheHit: string;
	cost: string;
	speed: string;
	latency: string;
	stall: string;
	extensions: string;
	ahead: string;
	behind: string;
	diverged: string;
	conflicted: string;
	stashed: string;
	modified: string;
	staged: string;
	untracked: string;
	renamed: string;
	deleted: string;
	/** Compact tool view: call marker and result gutter. */
	toolCall: string;
	toolResult: string;
}

// [nerd, unicode, ascii] per semantic slot.
// ASCII fallback avoids collisions with git-status {= S ! A ? r x ^ v}.
// Unicode uses portable glyphs/RGI emoji without private-use codepoints.
const GLYPH_TABLE: Record<keyof IconGlyphs, readonly [string, string, string]> = {
	cwd: ["", "📁", "@"],
	host: ["", "⌂", "h"],
	session: ["", "🔖", "s"],
	git: ["", "🌿", "*"],
	working: ["", "◷", "o"],
	done: ["", "✓", "+"],
	context: ["", "≡", "#"],
	model: ["", "💻", "M"],
	thinking: ["", "💡", "~"],
	// client network view: input = upload to API, output = download from API
	input: ["", "↑", "↑"],
	output: ["", "↓", "↓"],
	cacheHit: ["", "💾", "c"],
	cost: ["", "$", "$"],
	speed: ["󰓅", "⚡", ">"],
	latency: ["", "⌛", "~"],
	stall: ["", "⚠", "!"],
	extensions: ["", "🔌", "&"],
	ahead: ["↑", "↑", "^"],
	behind: ["↓", "↓", "v"],
	diverged: ["⇕", "↕", "^v"],
	conflicted: ["=", "=", "="],
	stashed: ["$", "$", "S"],
	modified: ["!", "!", "!"],
	staged: ["+", "+", "A"],
	untracked: ["?", "?", "?"],
	renamed: ["»", "→", "r"],
	deleted: ["✘", "✗", "x"],
	toolCall: ["●", "●", "*"],
	toolResult: ["└", "└", "`-"],
};

const pickGlyphs = (column: 0 | 1 | 2): IconGlyphs =>
	Object.fromEntries(Object.entries(GLYPH_TABLE).map(([k, v]) => [k, v[column]])) as unknown as IconGlyphs;

const GLYPHS_BY_MODE: Record<"nerd" | "unicode" | "ascii", IconGlyphs> = {
	nerd: pickGlyphs(0),
	unicode: pickGlyphs(1),
	ascii: pickGlyphs(2),
};

export function detectNerdFont(): boolean {
	// TTY and locale checks are the only reliable signals available here. The
	// terminal emulator owns font selection, so auto mode is optimistic once
	// output is an interactive UTF-8 TTY.
	if (process.env.TERM === "dumb" || process.stdout.isTTY !== true) return false;
	const locale = [process.env.LC_ALL, process.env.LC_CTYPE, process.env.LANG].find(Boolean);
	return locale === undefined || /utf-?8/i.test(locale);
}

export function resolveIconMode(mode: IconMode): "nerd" | "unicode" | "ascii" {
	if (mode !== "auto") return mode;
	if (!detectNerdFont()) return "ascii";
	// Local terminals usually ship a Nerd Font; SSH clients usually do not (#38).
	return process.env.SSH_TTY || process.env.SSH_CONNECTION ? "unicode" : "nerd";
}

export function resolveGlyphs(mode: IconMode): IconGlyphs {
	return GLYPHS_BY_MODE[resolveIconMode(mode)];
}

// [nerd, ascii] per runtime key.
const RUNTIME_TABLE: Record<string, readonly [string, string]> = {
	nodejs: ["\uE718", "node"],
	rust: ["\uE7A8", "rs"],
	go: ["\uE626", "go"],
	python: ["\uE73C", "py"],
	ruby: ["\uE739", "rb"],
	java: ["\uE256", "java"],
	cpp: ["\uE61D", "c++"],
	c: ["\uE61E", "c"],
	swift: ["\uE755", "swift"],
	kotlin: ["\uE634", "kt"],
	deno: ["\uE7FB", "deno"],
	bun: ["\uE76F", "bun"],
	php: ["\uE73D", "php"],
	haskell: ["\uE777", "hs"],
	julia: ["\uE624", "jl"],
	lua: ["\uE620", "lua"],
	elixir: ["\uE62B", "ex"],
	erlang: ["\uE7B1", "erl"],
	gleam: ["\uE6B4", "gleam"],
	crystal: ["\uE62F", "cr"],
	dart: ["\uE7C0", "dart"],
	nim: ["\uE677", "nim"],
	zig: ["\uE6A9", "zig"],
	ocaml: ["\uE67A", "ml"],
	clojure: ["\uE76A", "clj"],
	scala: ["\uE747", "scala"],
	perl: ["\uE769", "pl"],
	r: ["\uE68A", "R"],
	elm: ["\uE62C", "elm"],
	haxe: ["\uE7B7", "hx"],
	vagrant: ["\uE21A", "vag"],
	terraform: ["\uE1A5", "tf"],
};

export function runtimeSymbol(name: string, mode: IconMode): string {
	const entry = RUNTIME_TABLE[name];
	if (resolveIconMode(mode) !== "nerd") return entry?.[1] ?? name;
	return entry?.[0] ?? "";
}
