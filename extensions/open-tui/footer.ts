import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { hostname as osHostname } from "node:os";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { OpenTuiConfig } from "./config.ts";
import type { FooterBuiltinSegment, FooterPosition, RegisteredFooterSegment } from "./footer-segments.ts";
import type { IconGlyphs } from "./icons.ts";
import { branchLabel, iconPrefix, resolveGlyphs, resolveIconMode, runtimeSymbol } from "./icons.ts";
import type { GitStatus } from "./git.ts";
import { QUOTA_TIERS, renderQuotaTier, type QuotaSnapshot, type QuotaTier } from "./quota.ts";
import type { RuntimeInfo } from "./runtime.ts";
import type { LiveTps } from "./telemetry.ts";
import {
	alignRight,
	basenamePath,
	cacheHitColor,
	effortColor,
	fitSegmentsByPriority,
	fmtTokens,
	formatCwd,
	formatDuration,
	formatInputBreakdown,
	hasAnsiStyles,
	providerColor,
	sanitizeStatusPreservingStyles,
	sanitizeTerminalText,
	stressColor,
	truncateBranch,
	truncatePath,
	type PrioritizedSegment,
} from "./utils.ts";
import type { FooterState, ModelMeta, UsageTotals } from "./state.ts";
import { getContextUsageCached, getUsageTotals, type ContextUsage } from "./state.ts";

export function shortHostname(hostname: string): string {
	return hostname.split(".")[0] ?? "";
}

// Kitty can use the blank cell after a wide Nerd icon to render the glyph.
// With footerSegments.nerdIconSpacing, reserve an extra cell before fitting
// footer segments. Keep Unicode/ASCII and Git flags compact.
function spaceFooterIcon(glyph: string): string {
	return /[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u.test(glyph)
		? `${glyph} `
		: glyph;
}

const SPACED_GLYPHS = new WeakMap<IconGlyphs, IconGlyphs>();

export function resolveFooterGlyphs(icons: OpenTuiConfig["icons"], nerdSpacing: boolean): IconGlyphs {
	const base = resolveGlyphs(icons.mode, icons.style);
	if (!nerdSpacing) return base;
	let spaced = SPACED_GLYPHS.get(base);
	if (!spaced) {
		spaced = Object.fromEntries(
			Object.entries(base).map(([key, glyph]) => [key, spaceFooterIcon(glyph)]),
		) as unknown as IconGlyphs;
		SPACED_GLYPHS.set(base, spaced);
	}
	return spaced;
}

function renderBar(theme: Theme, pct: number, barWidth: number, ascii: boolean): string {
	const filled = Math.max(0, Math.min(barWidth, Math.round((pct / 100) * barWidth)));
	const empty = barWidth - filled;
	const color = stressColor(pct);
	const filledCell = ascii ? "#" : "█";
	const emptyCell = ascii ? "-" : "░";
	return (
		theme.fg("dim", "[") +
		theme.fg(color, filledCell.repeat(filled)) +
		theme.fg("dim", emptyCell.repeat(empty)) +
		theme.fg("dim", "]")
	);
}

/** Compact context form: percentage only, no bar, token counts, or icon when the bar is off. */
function renderContextCompact(theme: Theme, ctx: ExtensionContext, contextUsage: ContextUsage, glyphs: IconGlyphs, showBar: boolean): string {
	const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	if (contextWindow <= 0) return "";
	const contextPct = contextUsage?.percent ?? 0;
	const pctText = theme.fg(stressColor(contextPct), `${contextPct.toFixed(1)}%`);
	return showBar && glyphs.context ? `${theme.fg(stressColor(contextPct), glyphs.context)} ${pctText}` : pctText;
}

function renderGitSegment(
	theme: Theme,
	git: GitStatus,
	glyphs: IconGlyphs,
	segments: OpenTuiConfig["footerSegments"],
): PrioritizedSegment | undefined {
	let identity = "";
	let compactIdentity = "";
	const branch = segments.gitBranch && git.branch ? sanitizeTerminalText(git.branch) : undefined;
	const label = (name: string) => theme.fg("mdLink", branchLabel(glyphs, name));
	const head = () => theme.fg("warning", branchLabel(glyphs, "HEAD"));
	if (segments.gitBranch) {
		if (branch) {
			identity = label(branch);
			compactIdentity = label(truncateBranch(branch, 20));
		} else if (git.commit?.detached) {
			identity = head();
			const oid = git.commit.oid ? sanitizeTerminalText(git.commit.oid) : "";
			if (oid) {
				identity += ` ${theme.fg("dim", oid.slice(0, 7))}`;
			}
			compactIdentity = identity;
			const tag = git.commit.tag ? sanitizeTerminalText(git.commit.tag) : "";
			if (oid && tag) identity += ` ${theme.fg("dim", tag)}`;
		}
	}

	let statusContent = "";
	if (segments.gitStatus) {
		const statusIcons: string[] = [];
		// ponytail: always show count — `!1` not `!`, so 1 vs 100 is distinguishable.
		const addStatus = (count: number, glyph: string, color: ThemeColor) => {
			if (count > 0) statusIcons.push(theme.fg(color, `${glyph}${count}`));
		};
		addStatus(git.conflicted, glyphs.conflicted, "error");
		addStatus(git.deleted, glyphs.deleted, "error");
		addStatus(git.modified, glyphs.modified, "warning");
		addStatus(git.renamed, glyphs.renamed, "warning");
		addStatus(git.staged, glyphs.staged, "success");
		addStatus(git.untracked, glyphs.untracked, "muted");
		addStatus(git.stashed, glyphs.stashed, "muted");

		if (git.ahead > 0 && git.behind > 0) {
			statusIcons.push(theme.fg("warning", `${glyphs.diverged}${git.ahead}/${git.behind}`));
		} else if (git.ahead > 0) {
			statusIcons.push(theme.fg("success", `${glyphs.ahead}${git.ahead}`));
		} else if (git.behind > 0) {
			statusIcons.push(theme.fg("warning", `${glyphs.behind}${git.behind}`));
		}

		statusContent = statusIcons.join(" ");
	}

	const bracket = (content: string) => `${theme.fg("dim", "[")}${content}${theme.fg("dim", "]")}`;
	const status = statusContent ? bracket(statusContent) : "";
	const combine = (label: string) => [label, status].filter(Boolean).join(" ");
	const text = combine(identity);
	if (!text) return undefined;
	return {
		text,
		compactText: combine(compactIdentity),
		priority: 1,
		truncate: (current, maxWidth, ellipsis) => {
			const budget = Math.min(maxWidth, visibleWidth(current));
			if (budget <= visibleWidth(ellipsis)) return "";
			if (visibleWidth(status) > budget) {
				return bracket(truncateToWidth(statusContent, budget - 2, ellipsis));
			}
			const identityBudget = budget - visibleWidth(status) - (status ? 1 : 0);
			if (visibleWidth(compactIdentity) <= identityBudget) return combine(compactIdentity);
			if (branch) {
				const branchBudget = identityBudget - visibleWidth(branchLabel(glyphs, ""));
				if (branchBudget > visibleWidth(ellipsis)) {
					return combine(label(truncateBranch(branch, branchBudget)));
				}
			}
			// Detached HEAD and its hash stay together when status needs the space.
			if (status) return status;
			if (glyphs.git === "()") return !branch && visibleWidth(head()) <= budget ? head() : "";
			return truncateToWidth(branch ? compactIdentity : head(), budget, ellipsis);
		},
	};
}

function renderRuntimeSegment(
	theme: Theme,
	runtime: RuntimeInfo | null,
	iconMode: OpenTuiConfig["icons"]["mode"],
	spaceIcon: boolean,
): string {
	if (!runtime) return "";
	const glyph = runtimeSymbol(runtime.name, iconMode);
	const symbol = theme.fg("success", spaceIcon ? spaceFooterIcon(glyph) : glyph);
	const rawVersion = runtime.version ? sanitizeTerminalText(runtime.version) : "";
	const version = rawVersion ? theme.fg("muted", rawVersion) : "";
	const label = [symbol, version].filter(Boolean).join(" ");
	return label;
}

function renderTimerSegment(theme: Theme, state: FooterState, glyphs: IconGlyphs, minimal: boolean): string {
	if (state.workingSince !== undefined) {
		return `${theme.fg("accent", glyphs.working)} ${minimal ? "" : theme.fg("dim", "working ")}${theme.fg("accent", formatDuration(Date.now() - state.workingSince))}`;
	}
	if (state.lastDoneIn !== undefined) {
		return `${theme.fg("success", glyphs.done)} ${minimal ? "" : theme.fg("success", "done ")}${theme.fg("text", formatDuration(state.lastDoneIn))}`;
	}
	return "";
}

function renderContextBar(
	theme: Theme,
	ctx: ExtensionContext,
	contextUsage: ContextUsage,
	width: number,
	glyphs: IconGlyphs,
	iconMode: OpenTuiConfig["icons"]["mode"],
	showBar: boolean,
): string {
	const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
	const contextTokens = contextUsage?.tokens ?? 0;
	const contextPct = contextUsage?.percent ?? 0;

	// ponytail: render 0% bar once we know the window — keeps the right side
	// populated instead of collapsing everything left in an empty session.
	if (contextWindow <= 0) return "";

	const pctText = theme.fg(stressColor(contextPct), `${contextPct.toFixed(1)}%`);
	const ctxText = `${theme.fg("text", fmtTokens(contextTokens))}${theme.fg("dim", "/")}${theme.fg("text", fmtTokens(contextWindow))}`;
	if (!showBar) return `${pctText} ${theme.fg("dim", "·")} ${ctxText}`;
	const contextIcon = glyphs.context ? theme.fg(stressColor(contextPct), iconPrefix(glyphs.context)) : "";
	// Cap the bar at `width - reserved` (with a floor of 4) so the full form
	// never forces the left segments out before compact/drop logic kicks in.
	const reserved = visibleWidth(contextIcon) + visibleWidth(pctText) + visibleWidth(ctxText) + 4 + 2;
	const barWidth = Math.max(4, Math.min(12, width - reserved));
	return `${contextIcon}${renderBar(theme, contextPct, barWidth, resolveIconMode(iconMode) === "ascii")} ${pctText} ${theme.fg("dim", "·")} ${ctxText}`;
}

const ROW2_ANCHORS = new Set<FooterBuiltinSegment>(["model", "quota", "tokens", "cost"]);

function isRow2Position(position: FooterPosition): boolean {
	if ("row" in position) return position.row === 2;
	if ("before" in position) return ROW2_ANCHORS.has(position.before);
	return ROW2_ANCHORS.has(position.after);
}

function fitQuotaTierForBudget(
	theme: Theme,
	quota: QuotaSnapshot,
	budget: number,
	ascii: boolean,
): string | undefined {
	if (budget <= 0) return undefined;
	const now = Date.now();
	for (const tier of QUOTA_TIERS) {
		const rendered = renderQuotaTier(theme, quota, tier, ascii, now);
		if (rendered && visibleWidth(rendered) <= budget) return rendered;
	}
	return undefined;
}

function fitQuotaForBottom(
	theme: Theme,
	quota: QuotaSnapshot,
	modelBlock: string,
	fullStats: ReturnType<typeof renderStatsSegments>,
	compactStats: ReturnType<typeof renderStatsSegments> | undefined,
	width: number,
	iconMode: OpenTuiConfig["icons"]["mode"],
): InlineFooterLine | undefined {
	const sep = ` ${theme.fg("dim", "|")} `;
	const joinStats = (stats: ReturnType<typeof renderStatsSegments>) =>
		[stats.tokens, stats.cost].filter(Boolean).join(sep);
	const modelW = visibleWidth(modelBlock);
	const minGap = modelW === 0 ? 0 : width >= 88 ? 2 : 1;
	const ascii = resolveIconMode(iconMode) === "ascii";
	const now = Date.now();

	const tryFit = (tier: QuotaTier, statsBlock: string): InlineFooterLine | undefined => {
		const quotaText = renderQuotaTier(theme, quota, tier, ascii, now);
		if (!quotaText) return undefined;
		const right = statsBlock ? `${quotaText}${sep}${statsBlock}` : quotaText;
		if (modelW + minGap + visibleWidth(right) <= width) {
			return { left: modelBlock, right };
		}
		return undefined;
	};

	const fullBlock = joinStats(fullStats);
	const widest = tryFit("full6", fullBlock);
	if (widest) return widest;

	// Collapse the (U + R) input breakdown before degrading quota tiers.
	const statsBlock = compactStats ? joinStats(compactStats) : fullBlock;
	for (const tier of QUOTA_TIERS) {
		const fitted = tryFit(tier, statsBlock);
		if (fitted) return fitted;
	}
	return undefined;
}

function formatSessionCost(cost: number): string {
	const amount = cost.toFixed(4);
	return cost > 0 && amount === "0.0000" ? "<$0.0001" : `$${amount}`;
}

function renderStatsSegments(
	theme: Theme,
	totals: UsageTotals,
	glyphs: IconGlyphs,
	segments: OpenTuiConfig["footerSegments"],
	compact = false,
): { tokens: string; cost: string } {
	const stats: string[] = [];
	if (segments.tokens) {
		const input = compact ? fmtTokens(totals.input + totals.cacheRead) : formatInputBreakdown(totals.input, totals.cacheRead);
		stats.push(theme.fg("accent", `${glyphs.input} ${input}`));
		stats.push(theme.fg("success", `${glyphs.output} ${fmtTokens(totals.output)}`));
		// ponytail: hide cache-hit rate when the provider never reported cache
		// tokens — avoids a misleading "0%" on providers without prompt caching.
		const hasCacheTokens = totals.cacheRead > 0 || totals.cacheWrite > 0;
		if (hasCacheTokens && totals.latestCacheHitRate !== undefined) {
			stats.push(theme.fg(cacheHitColor(totals.latestCacheHitRate), `${glyphs.cacheHit} ${totals.latestCacheHitRate.toFixed(1)}%`));
		}
	}
	return {
		tokens: stats.join(` ${theme.fg("dim", "|")} `),
		cost: segments.cost ? theme.fg("warning", formatSessionCost(totals.cost)) : "",
	};
}

const ANSI_RESET = "\x1b[0m";

/**
 * Keep the colours an extension applied to its own status text. Plain text stays
 * muted so unstyled statuses keep the quiet footer look. The trailing reset
 * stops an unclosed style from tinting the separator and the next status.
 */
function renderStatusText(theme: Theme, status: string): string {
	if (!hasAnsiStyles(status)) return theme.fg("muted", status);
	return `${status}${ANSI_RESET}`;
}

function collectExtensionStatuses(footerData: FooterDataLike) {
	return Array.from(footerData.getExtensionStatuses())
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, text]) => ({ key, text: sanitizeStatusPreservingStyles(text) }))
		.filter(({ text }) => visibleWidth(text) > 0);
}

function renderExtensionStatusLines(
	theme: Theme,
	statuses: readonly { text: string }[],
	glyphs: IconGlyphs,
	width: number,
): string[] {
	if (statuses.length === 0) return [];

	const separator = ` ${theme.fg("dim", "|")} `;
	const statusText = statuses.map(({ text }) => renderStatusText(theme, text)).join(separator);
	const line = `${theme.fg("mdLink", glyphs.extensions)} ${statusText}`;
	return wrapTextWithAnsi(line, width);
}

export interface FooterHooks {
	setRequestRender: (fn: (() => void) | undefined) => void;
	scheduleGitRefresh: () => void;
	getLiveTps?: () => LiveTps | null;
	getExtensionSegments?: () => readonly RegisteredFooterSegment[];
	canEmbedInEditor?: () => boolean;
	syncQuota?: () => void;
}

interface FooterDataLike {
	getExtensionStatuses(): ReadonlyMap<string, string>;
}

export interface InlineFooterLine {
	left: string;
	right: string;
}

export interface InlineFooterLines {
	top: InlineFooterLine;
	bottom: InlineFooterLine;
}

/**
 * Split the bottom border content the way `alignRight` splits the plain row:
 * the right block (statistics) survives, the left one (model) shrinks to an
 * ellipsis and only then disappears. Keeps the assembled border inside its
 * budget so editor-side truncation never eats the right corner.
 */
function fitInlineLine(
	left: string,
	stats: ReturnType<typeof renderStatsSegments>,
	width: number,
	theme: Theme,
): InlineFooterLine {
	// Reserve the whole amount before shortening tokens. Never show a partial price.
	const separator = ` ${theme.fg("dim", "|")} `;
	const costWidth = visibleWidth(stats.cost);
	const cost = costWidth <= width ? stats.cost : "";
	const tokenWidth = cost ? width - costWidth - visibleWidth(separator) : width;
	const ellipsis = theme.fg("dim", "...");
	const tokens = tokenWidth > 0 ? truncateToWidth(stats.tokens, tokenWidth, ellipsis) : "";
	const right = [tokens, cost].filter(Boolean).join(separator);
	const availableForLeft = width - visibleWidth(right) - 1;
	if (availableForLeft <= 0) return { left: "", right };
	return { left: truncateToWidth(left, availableForLeft, ellipsis), right };
}

export interface FooterHandle {
	renderInline(width: number): InlineFooterLines | undefined;
	cleanup(): void;
}

function fitRowSides(
	left: readonly PrioritizedSegment[],
	right: readonly PrioritizedSegment[],
	width: number,
	theme: Theme,
	leftSeparator: string,
	rightSeparator: string,
	compactOrder: "input" | "priority",
): InlineFooterLine {
	const fitted = fitSegmentsByPriority([...left, ...right], width, theme.fg("dim", "..."), {
		compactOrder,
		gapWidth: (previous, next) => {
			if (previous < left.length && next >= left.length) return 1;
			return visibleWidth(next < left.length ? leftSeparator : rightSeparator);
		},
	});
	// Truncation can remove a trailing reset; keep styles inside their own segment.
	const join = (parts: string[], separator: string) => parts.filter(Boolean)
		.map((part) => hasAnsiStyles(part) ? `${part}${ANSI_RESET}` : part).join(separator);
	return {
		left: join(fitted.slice(0, left.length), leftSeparator),
		right: join(fitted.slice(left.length), rightSeparator),
	};
}

type FooterSide = "left" | "right";
type FooterLayoutMode = "plain" | "inline";

// Empty built-ins retain their slots so before/after contributions remain visible.
const FOOTER_ANCHORS: Record<FooterLayoutMode, Record<1 | 2, Record<FooterSide, readonly FooterBuiltinSegment[]>>> = {
	plain: {
		1: { left: ["cwd", "hostname", "sessionName", "git", "runtime", "timer"], right: ["context"] },
		2: { left: ["model"], right: ["quota", "tokens", "cost"] },
	},
	inline: {
		1: { left: ["sessionName", "git"], right: ["cwd", "hostname", "runtime", "timer", "context"] },
		2: { left: ["model"], right: ["quota", "tokens", "cost"] },
	},
};

function fitContributedRow(
	row: 1 | 2,
	mode: FooterLayoutMode,
	builtins: Partial<Record<FooterBuiltinSegment, PrioritizedSegment>>,
	contributions: readonly RegisteredFooterSegment[],
	width: number,
	theme: Theme,
): InlineFooterLine | undefined {
	if (contributions.length === 0) return undefined;
	let contributed = false;
	const collect = (side: FooterSide): PrioritizedSegment[] => {
		const parts: PrioritizedSegment[] = [];
		const append = (matches: (position: FooterPosition) => boolean) => {
			for (const segment of contributions) {
				if (!matches(segment.position)) continue;
				contributed = true;
				parts.push({
					text: renderStatusText(theme, segment.text),
					compactText: segment.compactText && visibleWidth(segment.compactText) > 0
						? renderStatusText(theme, segment.compactText)
						: undefined,
					priority: segment.priority,
				});
			}
		};
		const atEdge = (edge: "start" | "end") => append((position) => "row" in position
			&& position.row === row && position.side === side && (position.edge ?? "end") === edge);
		atEdge("start");
		for (const anchor of FOOTER_ANCHORS[mode][row][side]) {
			append((position) => "before" in position && position.before === anchor);
			const builtin = builtins[anchor];
			if (builtin?.text) parts.push(builtin);
			append((position) => "after" in position && position.after === anchor);
		}
		atEdge("end");
		return parts;
	};
	const left = collect("left");
	const right = collect("right");
	if (!contributed) return undefined;

	const leftSeparator = row === 1 && mode === "plain" ? " " : theme.fg("dim", " · ");
	const rightSeparator = row === 1 ? leftSeparator : theme.fg("dim", " | ");
	return fitRowSides(left, right, width, theme, leftSeparator, rightSeparator, "priority");
}

function alignContributedRow(line: InlineFooterLine, width: number, theme: Theme): string {
	if (!line.right) return truncateToWidth(line.left, width, theme.fg("dim", "..."));
	return alignRight(line.left, line.right, width, theme);
}

function pickAnchorParts(
	anchors: readonly FooterBuiltinSegment[],
	builtins: Partial<Record<FooterBuiltinSegment, PrioritizedSegment>>,
): PrioritizedSegment[] {
	const parts: PrioritizedSegment[] = [];
	for (const anchor of anchors) {
		const seg = builtins[anchor];
		if (seg) parts.push(seg);
	}
	return parts;
}

function buildFooterParts(
	ctx: ExtensionContext,
	state: FooterState,
	config: OpenTuiConfig,
	meta: ModelMeta,
	theme: Theme,
	footerData: FooterDataLike,
	width: number,
	getLiveTps: () => LiveTps | null,
	getExtensionSegments: () => readonly RegisteredFooterSegment[],
	glyphs: IconGlyphs,
) {
	const segments = config.footerSegments;
	const totals = getUsageTotals(ctx);
	const builtins: Partial<Record<FooterBuiltinSegment, PrioritizedSegment>> = {};
	const contributions = segments.extensionSegments
		? getExtensionSegments().filter((segment) => visibleWidth(segment.text) > 0)
		: [];

	if (segments.cwd) {
		const maxCwd = Math.min(30, Math.max(10, Math.floor(width * 0.4)));
		const cwd = ctx.sessionManager.getCwd();
		const autoPath = formatCwd(cwd);
		const safeCwd = sanitizeTerminalText(cwd);
		const safeAutoPath = sanitizeTerminalText(autoPath);
		const safeBasename = basenamePath(config.footerCwdFormat === "auto" ? safeAutoPath : safeCwd);
		const full = config.footerCwdFormat === "full";
		const displayPath = full ? safeCwd : config.footerCwdFormat === "auto" ? safeAutoPath : safeBasename;
		const compactPath = full ? truncatePath(safeCwd, maxCwd) : truncateToWidth(safeBasename, maxCwd, "...");
		const cwdPrefix = glyphs.cwd ? theme.fg("mdLink", iconPrefix(glyphs.cwd)) : "";
		const accent = (text: string) => theme.fg("accent", text);
		builtins.cwd = {
			text: `${cwdPrefix}${accent(displayPath)}`,
			compactText: `${cwdPrefix}${accent(compactPath)}`,
			priority: 4,
			truncate: (current, maxWidth, ellipsis) => {
				const budget = Math.min(maxWidth, visibleWidth(current));
				const pathWidth = budget - visibleWidth(cwdPrefix);
				if (pathWidth <= visibleWidth(ellipsis)) {
					return truncateToWidth(`${cwdPrefix}${accent(full ? safeCwd : safeBasename)}`, budget, ellipsis);
				}
				return `${cwdPrefix}${accent(full ? truncatePath(safeCwd, pathWidth) : truncateToWidth(safeBasename, pathWidth, "..."))}`;
			},
		};
	}
	if (segments.hostname) {
		const shortHost = sanitizeTerminalText(shortHostname(osHostname()));
		if (shortHost) {
			builtins.hostname = { text: `${theme.fg("dim", glyphs.host)} ${theme.fg("accent", shortHost)}`, priority: 3 };
		}
	}
	if (segments.sessionName) {
		const rawSessionName = ctx.sessionManager.getSessionName();
		const sessionName = rawSessionName ? sanitizeTerminalText(rawSessionName) : "";
		if (sessionName) {
			builtins.sessionName = {
				text: `${theme.fg("dim", glyphs.session)} ${theme.fg("text", truncateToWidth(sessionName, 24, theme.fg("dim", "...")))}`,
				priority: 2,
			};
		}
	}
	const gitSeg = renderGitSegment(theme, state.git, glyphs, segments);
	if (gitSeg) builtins.git = gitSeg;
	if (segments.runtime) {
		const runtimeSeg = renderRuntimeSegment(theme, state.runtime, config.icons.mode, segments.nerdIconSpacing);
		if (runtimeSeg) builtins.runtime = { text: runtimeSeg, priority: 0 };
	}
	const timerSeg = renderTimerSegment(theme, state, glyphs, config.icons.style === "minimal");
	if (timerSeg) {
		const liveTps = state.workingSince !== undefined && segments.liveTps ? getLiveTps() : null;
		const text = liveTps === null
			? timerSeg
			: `${timerSeg} ${theme.fg("dim", "·")} ${theme.fg(liveTps.stale ? "dim" : "accent", `${iconPrefix(glyphs.speed)}~${Math.round(liveTps.tps)} tok/s`)}`;
		// Narrow widths shed the live TPS before the timer itself.
		builtins.timer = { text, compactText: liveTps === null ? undefined : timerSeg, priority: 3 };
	}

	// The context bar competes with the left segments for the same row:
	// full bar first, then the compact icon+pct form, then dropped.
	if (segments.context) {
		const contextUsage = getContextUsageCached(ctx);
		const contextText = renderContextBar(theme, ctx, contextUsage, width, glyphs, config.icons.mode, segments.contextBar);
		if (contextText) {
			const compact = renderContextCompact(theme, ctx, contextUsage, glyphs, segments.contextBar);
			builtins.context = {
				text: contextText,
				compactText: compact && visibleWidth(compact) < visibleWidth(contextText) ? compact : undefined,
				priority: 0,
			};
		}
	}

	const activeProvider = ctx.model?.provider?.trim().toLowerCase();
	const activeQuota = segments.quota && state.quota && activeProvider === state.quota.provider
		? state.quota
		: undefined;
	if (activeQuota) {
		const ascii = resolveIconMode(config.icons.mode) === "ascii";
		const fullQuota = renderQuotaTier(theme, activeQuota, "full6", ascii);
		if (fullQuota) {
			const compactQuota = renderQuotaTier(theme, activeQuota, "pctOnly", ascii);
			builtins.quota = {
				text: fullQuota,
				compactText: compactQuota && visibleWidth(compactQuota) < visibleWidth(fullQuota) ? compactQuota : undefined,
				priority: -0.5,
				truncate: () => "",
			};
		}
	}

	const modelParts: string[] = [];
	const provider = meta.provider ? sanitizeTerminalText(meta.provider) : "";
	if (provider && provider !== "Unknown") {
		modelParts.push(theme.fg(providerColor(sanitizeTerminalText(ctx.model?.provider ?? "none")), provider));
	}
	modelParts.push(theme.fg("text", sanitizeTerminalText(meta.model)));
	const effort = meta.effort ? sanitizeTerminalText(meta.effort) : "";
	if (effort && effort !== "off") {
		modelParts.push(theme.fg(effortColor(effort), iconPrefix(glyphs.thinking) + effort));
	}
	const modelPrefix = glyphs.model ? theme.fg("mdLink", iconPrefix(glyphs.model)) : "";
	const modelBlock = modelPrefix + modelParts.join(theme.fg("dim", " · "));
	const fullStats = renderStatsSegments(theme, totals, glyphs, segments);
	const compactStats = segments.tokens && totals.cacheRead > 0
		? renderStatsSegments(theme, totals, glyphs, segments, true)
		: undefined;
	const statuses = segments.extensionStatuses ? collectExtensionStatuses(footerData) : [];
	if (segments.extensionStatusesInMainRow) {
		for (const [index, status] of statuses.entries()) {
			contributions.push({
				...status,
				position: { after: "model" },
				order: index,
				// Shed the tail first, strictly inside (-3, -2) so explicit segments down to -2 survive first.
				priority: -2 - (index + 1) / (statuses.length + 1),
			});
		}
	}
	const row2Sep = ` ${theme.fg("dim", "|")} `;
	let row2ContribWidth = 0;
	let row2QuotaContribWidth = 0;
	for (const segment of contributions) {
		if (!isRow2Position(segment.position)) continue;
		const textW = visibleWidth(renderStatusText(theme, segment.text));
		const compactW = segment.priority < -0.5 && segment.compactText
			? Math.min(textW, visibleWidth(renderStatusText(theme, segment.compactText)))
			: textW;
		row2ContribWidth += textW + 3;
		row2QuotaContribWidth += compactW + 3;
	}
	const fullRightBlock = [builtins.quota?.text ?? "", fullStats.tokens, fullStats.cost].filter(Boolean).join(row2Sep);
	// Keep the model, quota, contributions, and hit rate visible before spending columns on the (U + R) input breakdown.
	const stats = compactStats && visibleWidth(modelBlock) + row2ContribWidth + visibleWidth(fullRightBlock) + 1 > width
		? compactStats
		: fullStats;
	if (activeQuota && row2ContribWidth > 0 && builtins.quota) {
		const statsBlock = [stats.tokens, stats.cost].filter(Boolean).join(row2Sep);
		const statsReserved = statsBlock ? visibleWidth(statsBlock) + visibleWidth(row2Sep) : 0;
		const minGap = visibleWidth(modelBlock) === 0 ? 0 : width >= 88 ? 2 : 1;
		const quotaBudget = width - visibleWidth(modelBlock) - row2QuotaContribWidth - statsReserved - minGap;
		const ascii = resolveIconMode(config.icons.mode) === "ascii";
		const fittedTier = fitQuotaTierForBudget(theme, activeQuota, quotaBudget, ascii);
		const compactQuota = renderQuotaTier(theme, activeQuota, "pctOnly", ascii);
		const chosen = fittedTier ?? compactQuota;
		if (chosen) {
			builtins.quota = {
				text: chosen,
				compactText: compactQuota && visibleWidth(compactQuota) < visibleWidth(chosen) ? compactQuota : undefined,
				priority: -0.5,
				truncate: () => "",
			};
		}
	}
	builtins.model = { text: modelBlock, priority: 0 };
	builtins.tokens = { text: stats.tokens, priority: 2 };
	builtins.cost = { text: stats.cost, priority: 1, truncate: () => "" };
	const contributedBottom = fitContributedRow(2, "plain", builtins, contributions, width, theme);
	const bottom = contributedBottom
		?? (activeQuota ? fitQuotaForBottom(theme, activeQuota, modelBlock, fullStats, compactStats, width, config.icons.mode) : undefined)
		?? fitInlineLine(modelBlock, stats, width, theme);
	return { builtins, contributions, statuses, contributedBottom, bottom };
}

export function installFooter(
	ctx: ExtensionContext,
	getState: () => FooterState,
	getConfig: () => OpenTuiConfig,
	getModelMeta: () => ModelMeta,
	hooks: FooterHooks,
): FooterHandle {
	let renderInline: (width: number) => InlineFooterLines | undefined = () => undefined;
	let mounted = false;

	ctx.ui.setFooter((tui, theme, footerData) => {
		mounted = true;
		let disposed = false;
		hooks.setRequestRender(() => tui.requestRender());
		const unsubBranch = footerData.onBranchChange(() => {
			hooks.scheduleGitRefresh();
			tui.requestRender();
		});
		const liveTps = hooks.getLiveTps ?? (() => null);
		const extSegments = hooks.getExtensionSegments ?? (() => []);

		renderInline = (width) => {
			if (width <= 0) return { top: { left: "", right: "" }, bottom: { left: "", right: "" } };
			hooks.syncQuota?.();
			const config = getConfig();
			const glyphs = resolveFooterGlyphs(config.icons, config.footerSegments.nerdIconSpacing);
			const { builtins, contributions, bottom } = buildFooterParts(
				ctx, getState(), config, getModelMeta(), theme, footerData, width, liveTps, extSegments, glyphs,
			);
			const sep = theme.fg("dim", " · ");
			const top = fitContributedRow(1, "inline", builtins, contributions, width, theme) ?? fitRowSides(
				pickAnchorParts(FOOTER_ANCHORS.inline[1].left, builtins),
				pickAnchorParts(FOOTER_ANCHORS.inline[1].right, builtins),
				width, theme, sep, sep, "input",
			);
			return { top, bottom };
		};

		return {
			dispose() {
				if (disposed) return;
				disposed = true;
				mounted = false;
				unsubBranch();
				hooks.setRequestRender(undefined);
				renderInline = () => undefined;
			},
			invalidate() {},
			render(width: number): string[] {
				if (width <= 0) return [""];
				const config = getConfig();
				const segments = config.footerSegments;
				const inline = config.inlineFooter && (hooks.canEmbedInEditor?.() ?? true);
				if (inline) {
					if (!segments.extensionStatuses || segments.extensionStatusesInMainRow) return [];
					const statuses = collectExtensionStatuses(footerData);
					if (statuses.length === 0) return [];
					return renderExtensionStatusLines(
						theme, statuses, resolveFooterGlyphs(config.icons, segments.nerdIconSpacing), width,
					);
				}
				hooks.syncQuota?.();
				const glyphs = resolveFooterGlyphs(config.icons, segments.nerdIconSpacing);
				const { builtins, contributions, statuses, contributedBottom, bottom } = buildFooterParts(
					ctx, getState(), config, getModelMeta(), theme, footerData, width, liveTps, extSegments, glyphs,
				);
				const ellipsis = theme.fg("dim", "...");
				const contributedTop = fitContributedRow(1, "plain", builtins, contributions, width, theme);
				let line1: string;
				if (contributedTop) {
					line1 = alignContributedRow(contributedTop, width, theme);
				} else {
					const allParts = pickAnchorParts(FOOTER_ANCHORS.plain[1].left, builtins);
					if (builtins.context) allParts.push(builtins.context);
					const fitted = fitSegmentsByPriority(allParts, width, ellipsis);
					const fittedContext = builtins.context ? fitted.pop() ?? "" : "";
					const plainLeft = fitted.filter(Boolean).join(" ");
					// With no right block, an exactly fitted status must not lose its closing bracket.
					line1 = fittedContext ? alignRight(plainLeft, fittedContext, width, theme)
						: plainLeft + " ".repeat(Math.max(0, width - visibleWidth(plainLeft)));
				}
				const line2 = contributedBottom
					? alignContributedRow(contributedBottom, width, theme)
					: alignRight(bottom.left, bottom.right, width, theme);
				const extensionLines = segments.extensionStatusesInMainRow
					? []
					: renderExtensionStatusLines(theme, statuses, glyphs, width);
				return [
					truncateToWidth(line1, width, ellipsis),
					truncateToWidth(line2, width, ellipsis),
					...extensionLines,
				];
			},
		};
	});

	return {
		renderInline: (width) => renderInline(width),
		cleanup() {
			if (mounted) ctx.ui.setFooter(undefined);
		},
	};
}
