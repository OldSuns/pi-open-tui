import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type OpenTuiConfig, DEFAULT_CONFIG, loadConfig, trySaveConfig } from "./config.ts";
import { installCopyButtons, markCopyScope } from "./copy-buttons.ts";
import { installEditor } from "./editor.ts";
import { installFooter } from "./footer.ts";
import { createFooterSegments } from "./footer-segments.ts";
import { installHeader } from "./header.ts";
import { emptyGitStatus } from "./git.ts";
import { GitStatusRefresher } from "./git-refresh.ts";
import { QuotaRefresher, resolveQuotaCredential, resolveQuotaProvider, type QuotaProviderId } from "./quota.ts";
import { readRuntimeInfo } from "./runtime.ts";
import { SessionLifecycle } from "./session-lifecycle.ts";
import { registerSettingsCommand } from "./settings-command.ts";
import { formatTurnTelemetry, TurnTelemetryTracker } from "./telemetry.ts";
import { installToolGrouping, type ToolGroupingHandle } from "./tool-group.ts";
import { registerToolView } from "./tool-view.ts";
import {
	createInitialState,
	getModelMeta,
	invalidateUsageCache,
	type FooterState,
} from "./state.ts";
import { resolveGlyphs } from "./icons.ts";
import {
	buildPeekLabel,
	collectPeekParts,
	createPeekState,
	reducePeek,
	type PeekState,
} from "./peek.ts";

type PendingUiChange = "install" | "uninstall";

export function getPendingUiChange(enabled: boolean, active: boolean): PendingUiChange | undefined {
	if (enabled === active) return undefined;
	return enabled ? "install" : "uninstall";
}

function isTuiContext(ctx: ExtensionContext): boolean {
	return ctx.hasUI && ctx.mode === "tui";
}

export default function (pi: ExtensionAPI) {
	const sessionLifecycle = new SessionLifecycle();
	const state: FooterState = createInitialState();
	const turnTelemetry = new TurnTelemetryTracker();

	let config: OpenTuiConfig = structuredClone(DEFAULT_CONFIG);
	let configLoaded = false;
	let active = false;
	let lastCtx: ExtensionContext | undefined;
	let requestFooterRender: (() => void) | undefined;
	let workingTimer: ReturnType<typeof setInterval> | undefined;
	let cleanupHeader: (() => void) | undefined;
	let cleanupFooter: (() => void) | undefined;
	let editor: ReturnType<typeof installEditor> | undefined;
	let copyButtons: ReturnType<typeof installCopyButtons> | undefined;
	let toolGrouping: ToolGroupingHandle | undefined;
	let pendingUiChange: PendingUiChange | undefined;
	let runtimeRequest = 0;
	let lastQuotaProvider: QuotaProviderId | undefined;
	let quotaSyncQueued = false;
	const footerSegments = createFooterSegments(pi.events, () => requestFooterRender?.());
	const gitRefresher = new GitStatusRefresher((git) => {
		if (!sessionLifecycle.isCurrent() || !active || !config.enabled) return;
		state.git = git;
		requestFooterRender?.();
	});
	const quotaRefresher = new QuotaRefresher(
		(quota) => {
			if (!sessionLifecycle.isCurrent() || !active || !config.enabled || !config.footerSegments.quota) return;
			state.quota = quota;
			requestFooterRender?.();
		},
		{
			resolveCredential: (provider) => resolveQuotaCredential(provider, {
				getModelRegistryToken: (id) => lastCtx?.modelRegistry?.getApiKeyForProvider(id) ?? Promise.resolve(undefined),
			}),
		},
	);

	// thinking-peek state (rendered by Pi inside its hidden-thinking block)
	const peek: PeekState = createPeekState();
	let peekFrame = 0;
	let peekSettleTimer: ReturnType<typeof setTimeout> | undefined;
	let peekTaskEpoch = 0; // bumped at every agent task boundary
	let peekLabelActive = false;

	const getThinkingLevel = () => (sessionLifecycle.isCurrent() ? pi.getThinkingLevel() : "off");

	/** Pi decides whether this label is visible; our toggle only controls updates. */
	const isPeekEnabled = () => sessionLifecycle.isCurrent() && config.enabled && config.thinkingPeek.lines > 0 && active;

	const setPeekLabel = (ctx?: ExtensionContext): void => {
		if (!isPeekEnabled() || peek.phase === "idle") return;
		const target = ctx ?? lastCtx;
		if (!target || !isTuiContext(target)) return;
		if (!editor) throw new Error("Open TUI editor is not installed");
		const snapshot = { ...peek };
		const frame = peekFrame;
		const glyphs = resolveGlyphs(config.icons.mode, config.icons.style);
		const lines = config.thinkingPeek.lines;
		if (editor.setLatestHiddenThinkingLabel((width) => buildPeekLabel(snapshot, frame, glyphs, width, lines, target.ui.theme))) {
			peekLabelActive = true;
		}
	};

	const clearPeekLabel = (ctx?: ExtensionContext): void => {
		if (!peekLabelActive) return;
		const target = ctx ?? lastCtx;
		if (!target || !isTuiContext(target)) return;
		// The global reset is safe here: every completed message returns to Pi's native label.
		target.ui.setHiddenThinkingLabel();
		peekLabelActive = false;
	};

	/** Reset peek state to idle and cancel any scheduled cleanup. */
	const resetPeek = () => {
		peek.phase = "idle";
		peek.tail = "";
		editor?.resetHiddenThinkingLabelTarget();
		if (peekSettleTimer) {
			clearTimeout(peekSettleTimer);
			peekSettleTimer = undefined;
		}
	};
	const applyUi = (ctx: ExtensionContext) => {
		if (!isTuiContext(ctx)) return;
		if (!config.enabled) {
			uninstallUi(ctx);
			return;
		}
		if (!active) {
			// Leave the header slot alone when disabled so another extension's header survives.
			if (config.header) cleanupHeader = installHeader(pi, ctx);
			const footer = installFooter(
				ctx,
				() => state,
				() => config,
				() => getModelMeta(ctx, getThinkingLevel, config.footerSegments.capitalizeProviderName),
				{
					setRequestRender: (fn) => {
						requestFooterRender = fn ?? undefined;
						if (!fn) footerSegments.deactivate();
						else if (active && sessionLifecycle.isCurrent()) footerSegments.activate();
					},
					scheduleGitRefresh: () => {
						scheduleGitRefresh(ctx, true);
					},
					getLiveTps: () => turnTelemetry.getLiveTps(),
					getExtensionSegments: footerSegments.getSegments,
					canEmbedInEditor: () => editor?.isFramed() ?? false,
					syncQuota: () => {
						if (quotaSyncQueued || !sessionLifecycle.isCurrent() || !active || !config.enabled || !config.footerSegments.quota) return;
						const nextProvider = resolveActiveQuotaProvider(ctx);
						if (nextProvider === lastQuotaProvider) return;
						quotaSyncQueued = true;
						queueMicrotask(() => {
							quotaSyncQueued = false;
							scheduleQuotaRefresh(ctx);
						});
					},
				},
			);
			cleanupFooter = footer.cleanup;
			editor = installEditor(
				pi,
				ctx,
				config.cursorStyle,
				{
					enabled: () => config.inlineFooter,
					render: footer.renderInline,
				},
				() => copyButtons?.editor,
				config.floatingAutocomplete,
			);
			copyButtons = installCopyButtons({
				getTui: editor.getTui,
				getTheme: () => ctx.ui.theme,
				isEnabled: () => config.copyButtons,
				hasBlockingOverlay: editor.hasBlockingOverlay,
			});
			toolGrouping = installToolGrouping({
				getTui: editor.getTui,
				getTheme: () => ctx.ui.theme,
				getGlyphs: () => resolveGlyphs(config.icons.mode, config.icons.style),
				isEnabled: () => config.enabled && config.toolView.mode === "minimal",
				isAgentWorking: () => state.workingSince !== undefined,
				getToolsExpanded: () => lastCtx?.ui.getToolsExpanded() ?? false,
				getThinkingPeekLines: () => config.thinkingPeek.lines,
			});
			active = true;
			if (requestFooterRender) footerSegments.activate();
		}
	};

	const uninstallUi = (ctx: ExtensionContext) => {
		if (!isTuiContext(ctx)) return;
		gitRefresher.reset();
		lastQuotaProvider = undefined;
		quotaRefresher.reset();
		state.quota = null;
		if (active) {
			cleanupHeader?.();
			cleanupFooter?.();
			toolGrouping?.cleanup();
			copyButtons?.cleanup();
			editor?.cleanup();
			cleanupHeader = undefined;
			cleanupFooter = undefined;
			toolGrouping = undefined;
			copyButtons = undefined;
			editor = undefined;
			requestFooterRender = undefined;
			resetPeek();
			clearPeekLabel(ctx);
			active = false;
		}
	};

	const scheduleGitRefresh = (ctx: ExtensionContext, immediate = false) => {
		if (!sessionLifecycle.isCurrent() || !isTuiContext(ctx) || !active || !config.enabled) return;
		const segs = config.footerSegments;
		// gitCommit only appends a tag to the gitBranch segment, so it never needs git on its own.
		if (!segs.gitBranch && !segs.gitStatus) {
			gitRefresher.reset();
			state.git = emptyGitStatus();
			requestFooterRender?.();
			return;
		}
		gitRefresher.request(ctx.cwd, {
			readCommit: segs.gitBranch,
			readTag: segs.gitBranch && segs.gitCommit,
			readCounts: segs.gitStatus,
		}, immediate);
	};

	const refreshRuntime = async (ctx: ExtensionContext) => {
		if (!sessionLifecycle.isCurrent() || !active || !config.enabled || !config.footerSegments.runtime) return;
		const generation = sessionLifecycle.currentGeneration();
		const request = ++runtimeRequest;
		const runtime = await readRuntimeInfo(ctx.cwd, ctx.isProjectTrusted());
		if (!sessionLifecycle.isCurrent(generation) || request !== runtimeRequest) return;
		state.runtime = runtime;
		requestFooterRender?.();
	};

	const resolveActiveQuotaProvider = (ctx: ExtensionContext): QuotaProviderId | undefined => {
		let usingOAuth = false;
		if (ctx.model) {
			try {
				usingOAuth = ctx.modelRegistry?.isUsingOAuth(ctx.model) === true;
			} catch {
				usingOAuth = false;
			}
		}
		return resolveQuotaProvider(ctx.model, usingOAuth);
	};

	const scheduleQuotaRefresh = (ctx: ExtensionContext, force = false) => {
		if (!sessionLifecycle.isCurrent() || !isTuiContext(ctx) || !active || !config.enabled || !config.footerSegments.quota) {
			lastQuotaProvider = undefined;
			quotaRefresher.reset();
			if (state.quota !== null) {
				state.quota = null;
				requestFooterRender?.();
			}
			return;
		}
		const provider = resolveActiveQuotaProvider(ctx);
		lastQuotaProvider = provider;
		quotaRefresher.request(provider, { force });
	};

	const refreshInteractiveState = (ctx: ExtensionContext, project = false) => {
		if (!sessionLifecycle.isCurrent() || !ctx.hasUI) return;
		if (project) {
			scheduleGitRefresh(ctx, true);
			void refreshRuntime(ctx);
			scheduleQuotaRefresh(ctx);
		}
		requestFooterRender?.();
	};

	const startWorkingTimer = () => {
		stopWorkingTimer();
		const tick = () => {
			if (!sessionLifecycle.isCurrent() || !active) return;
			requestFooterRender?.();
		};
		tick();
		workingTimer = setInterval(tick, 250);
		workingTimer.unref?.();
	};

	const stopWorkingTimer = () => {
		if (workingTimer) {
			clearInterval(workingTimer);
			workingTimer = undefined;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		sessionLifecycle.start();
		gitRefresher.reset();
		lastQuotaProvider = undefined;
		quotaRefresher.reset();
		lastCtx = ctx;
		state.runtime = null;
		state.quota = null;
		state.workingSince = undefined;
		state.lastDoneIn = undefined;
		invalidateUsageCache();

		config = loadConfig((msg, level) => ctx.ui.notify(msg, level));
		configLoaded = true;
		clearPeekLabel(ctx);

		applyUi(ctx);
		toolGrouping?.resetSession();
		toolGrouping?.refresh();

		refreshInteractiveState(ctx, true);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		sessionLifecycle.shutdown();
		gitRefresher.reset();
		lastQuotaProvider = undefined;
		quotaRefresher.reset();
		state.quota = null;
		stopWorkingTimer();
		footerSegments.deactivate();
		invalidateUsageCache();
		if (active) {
			uninstallUi(ctx);
		}
		lastCtx = undefined;
	});

	pi.on("agent_start", (event, _ctx) => {
		turnTelemetry.handle(event);
		if (!sessionLifecycle.isCurrent()) return;
		// agent_start also covers custom-message and continuation-triggered tasks
		// that do not emit a user message_start event.
		peekTaskEpoch++;
		state.workingSince = Date.now();
		state.lastDoneIn = undefined;
		toolGrouping?.beginRun();
		toolGrouping?.ensureAttached();
		startWorkingTimer();
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!sessionLifecycle.isCurrent()) return;
		stopWorkingTimer();
		gitRefresher.flush();
		scheduleQuotaRefresh(ctx);
		if (state.workingSince !== undefined) {
			state.lastDoneIn = Date.now() - state.workingSince;
			state.workingSince = undefined;
		}
		toolGrouping?.endRun();
		toolGrouping?.refresh();
		requestFooterRender?.();
	});

	pi.on("turn_start", (event) => {
		turnTelemetry.handle(event);
	});

	pi.on("message_start", (event, ctx) => {
		turnTelemetry.handle(event);
		if (!sessionLifecycle.isCurrent() || ctx.isIdle()) return;
		const role = event.message?.role;
		if (role === "user") {
			// Restore Pi's native label until real thinking arrives. The task epoch is
			// advanced by agent_start so custom/no-user tasks are covered too.
			resetPeek();
			clearPeekLabel(ctx);
		} else if (role === "assistant") {
			resetPeek();
			clearPeekLabel(ctx);
		}
	});

	const noteRunToolCalls = (content: unknown): void => {
		if (!toolGrouping || !Array.isArray(content)) return;
		for (const part of content) {
			if (part?.type === "toolCall" && typeof part.id === "string") {
				toolGrouping.noteRunToolCall(part.id);
			}
		}
	};

	pi.on("message_update", (event, ctx) => {
		turnTelemetry.handle(event);
		if (!sessionLifecycle.isCurrent() || ctx.isIdle()) return;
		const message = event.message;
		if (!message || message.role !== "assistant") return;
		noteRunToolCalls(message.content);
		if (!isPeekEnabled()) return;
		if (peek.phase === "done") return;
		const parts = collectPeekParts(message.content);
		const next = reducePeek(peek, parts);
		const changed = next.phase !== peek.phase || next.tail !== peek.tail;
		peek.phase = next.phase;
		peek.tail = next.tail;
		if (!changed) return;
		if (peek.phase === "thinking") {
			peekFrame++;
			setPeekLabel(ctx);
		} else if (peek.phase === "done") {
			setPeekLabel(ctx);
		}
	});

	pi.on("tool_execution_start", (event) => {
		turnTelemetry.handle(event);
		toolGrouping?.noteRunToolCall(event.toolCallId);
	});

	pi.on("turn_end", (event) => {
		turnTelemetry.handle(event);
	});

	pi.on("agent_settled", (event, ctx) => {
		const telemetry = turnTelemetry.handle(event);
		if (telemetry && config.enabled && config.telemetry.enabled && isTuiContext(ctx)) {
			const message = formatTurnTelemetry(telemetry, ctx.ui.theme, config.telemetry, config.icons.mode, config.icons.style);
			if (message) ctx.ui.notify(message, "info");
		}
		toolGrouping?.refresh();
		// Only clear the peek label when this task is still the current one.
		const settleEpoch = peekTaskEpoch;
		if (peekSettleTimer) clearTimeout(peekSettleTimer);
		peekSettleTimer = setTimeout(() => {
			peekSettleTimer = undefined;
			if (!sessionLifecycle.isCurrent() || peekTaskEpoch !== settleEpoch) return;
			resetPeek();
			clearPeekLabel(ctx);
		}, 300);
	});

	pi.on("model_select", (_event, ctx) => {
		scheduleQuotaRefresh(ctx, state.quota === null);
		refreshInteractiveState(ctx);
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		refreshInteractiveState(ctx);
	});

	pi.on("message_end", (event, ctx) => {
		turnTelemetry.handle(event);
		if (!sessionLifecycle.isCurrent()) return;
		if (event.message?.role === "assistant") {
			if (!ctx.isIdle()) noteRunToolCalls(event.message.content);
			if (peek.phase === "thinking") {
				// Sub-message finished (answer text or a tool call): freeze the peek line.
				peek.phase = "done";
				setPeekLabel(ctx);
			}
		}
		invalidateUsageCache();
		refreshInteractiveState(ctx);
	});

	pi.on("tool_execution_end", (_event, ctx) => {
		scheduleGitRefresh(ctx);
		refreshInteractiveState(ctx);
	});

	pi.on("session_compact", (_event, ctx) => {
		if (!sessionLifecycle.isCurrent()) return;
		invalidateUsageCache();
		toolGrouping?.resetSession();
		toolGrouping?.refresh();
		refreshInteractiveState(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!sessionLifecycle.isCurrent()) return;
		invalidateUsageCache();
		toolGrouping?.resetSession();
		toolGrouping?.refresh();
		refreshInteractiveState(ctx);
	});

	registerToolView(
		pi,
		() => {
			// Resumed sessions rebuild their rows before session_start fires, so read the file once here.
			if (!configLoaded) {
				config = loadConfig();
				configLoaded = true;
			}
			return config.enabled ? config.toolView : { ...config.toolView, mode: "native" };
		},
		() => resolveGlyphs(config.icons.mode, config.icons.style),
	);

	pi.registerMarkdownTransformer(markCopyScope);

	registerSettingsCommand(pi, {
		getConfig: () => config,
		onConfigChanged: (newConfig) => {
			const wasRuntimeEnabled = config.enabled && config.footerSegments.runtime;
			const runtimeEnabled = newConfig.enabled && newConfig.footerSegments.runtime;
			const wasQuotaEnabled = config.enabled && config.footerSegments.quota;
			const quotaEnabled = newConfig.enabled && newConfig.footerSegments.quota;
			const cursorStyleChanged = config.cursorStyle !== newConfig.cursorStyle;
			const headerChanged = config.header !== newConfig.header;
			const copyButtonsChanged = config.copyButtons !== newConfig.copyButtons;
			const floatingChanged = config.floatingAutocomplete !== newConfig.floatingAutocomplete;
			const thinkingPeekLinesChanged = config.thinkingPeek.lines !== newConfig.thinkingPeek.lines;
			const iconsChanged = config.icons.mode !== newConfig.icons.mode || config.icons.style !== newConfig.icons.style;
			const toolGroupingChanged = config.enabled !== newConfig.enabled
				|| config.toolView.mode !== newConfig.toolView.mode
				|| iconsChanged
				|| thinkingPeekLinesChanged;
			const result = trySaveConfig(newConfig);
			if (result !== "saved") {
				const zh = newConfig.settingsLanguage === "zh";
				const reason = result === "unreadable"
					? zh
						? "open-tui.json 无法读取或解析，已保持原样。请修复该文件后执行 /reload。"
						: "open-tui.json could not be read or parsed, so it was left unchanged. Fix the file, then run /reload."
					: zh
						? "请检查配置目录权限和可用空间。"
						: "Check configuration directory permissions and free space.";
				lastCtx?.ui.notify(zh
					? `open-tui 设置本次生效，但未保存到磁盘。${reason}`
					: `open-tui settings apply for this session but could not be saved. ${reason}`, "warning");
			}
			config = newConfig;
			if (newConfig.thinkingPeek.lines === 0 || !newConfig.enabled) {
				resetPeek();
				clearPeekLabel(lastCtx);
			} else if ((thinkingPeekLinesChanged || iconsChanged) && peekLabelActive) {
				setPeekLabel(lastCtx);
			}
			if (cursorStyleChanged && active && editor) {
				editor.setCursorStyle(newConfig.cursorStyle);
			}
			if (headerChanged && active && lastCtx) {
				cleanupHeader?.();
				cleanupHeader = newConfig.header ? installHeader(pi, lastCtx) : undefined;
			}
			if (copyButtonsChanged) copyButtons?.refresh();
			if (floatingChanged) editor?.setFloatingAutocomplete(newConfig.floatingAutocomplete);
			if (toolGroupingChanged) toolGrouping?.refresh();
			if (lastCtx) {
				pendingUiChange = getPendingUiChange(newConfig.enabled, active);
			}
			const gitNeeded = newConfig.footerSegments.gitBranch || newConfig.footerSegments.gitStatus;
			gitRefresher.reset();
			if (lastCtx && newConfig.enabled && gitNeeded) {
				scheduleGitRefresh(lastCtx, true);
			} else {
				state.git = emptyGitStatus();
			}
			if (runtimeEnabled !== wasRuntimeEnabled) {
				if (!runtimeEnabled) {
					runtimeRequest++;
					state.runtime = null;
				} else if (lastCtx && active) {
					void refreshRuntime(lastCtx);
				}
			}
			if (quotaEnabled !== wasQuotaEnabled) {
				if (!quotaEnabled) {
					quotaRefresher.reset();
					state.quota = null;
				} else if (lastCtx && active) {
					scheduleQuotaRefresh(lastCtx, true);
				}
			}
			requestFooterRender?.();
		},
		onOverlayClosed: () => {
			if (!lastCtx || pendingUiChange === undefined) return;
			const change = pendingUiChange;
			pendingUiChange = undefined;
			if (!config.enabled || change === "uninstall") {
				uninstallUi(lastCtx);
			} else {
				applyUi(lastCtx);
				scheduleGitRefresh(lastCtx, true);
				void refreshRuntime(lastCtx);
				scheduleQuotaRefresh(lastCtx);
			}
		},
	});
}
