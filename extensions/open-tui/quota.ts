import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir, type ExtensionContext, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { providerColor, sanitizeTerminalText } from "./utils.ts";

export type QuotaProviderId = "anthropic" | "openai-codex";

export interface QuotaWindow {
	/** Percentage used, clamped to [0, 100]. */
	usedPercent: number;
	/** Reset time in epoch milliseconds, when reported by the provider. */
	resetsAt?: number;
}

export interface QuotaSnapshot {
	provider: QuotaProviderId;
	label: string;
	fiveHour?: QuotaWindow;
	sevenDay?: QuotaWindow;
	fetchedAt: number;
}

export type QuotaTier = "full6" | "bar4" | "noLabel4" | "noReset4" | "pctOnly";

export const QUOTA_TIERS: readonly QuotaTier[] = ["full6", "bar4", "noLabel4", "noReset4", "pctOnly"];

export interface ResolvedQuotaCredential {
	accessToken: string;
	accountId?: string;
}

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_JWT_CLAIM_PATH = "https://api.openai.com/auth";
const REQUEST_TIMEOUT_MS = 8_000;
const MIN_REFRESH_INTERVAL_MS = 60_000;
const BACKGROUND_REFRESH_INTERVAL_MS = 180_000;
const TRANSIENT_BACKOFF_MS = 120_000;
const AUTH_BACKOFF_MS = 300_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const STALE_CACHE_MAX_AGE_MS = 30 * 60_000;

const PROVIDER_LABELS: Record<QuotaProviderId, string> = {
	anthropic: "Claude",
	"openai-codex": "Codex",
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeHeaderValue(value: string): boolean {
	return value.length > 0 && !/[\r\n\x00-\x1f\x7f]/.test(value);
}

function clampPercent(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.max(0, Math.min(100, value));
}

function parseTimestampMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value > 1e12 ? value : value * 1000;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return undefined;
}

/** Return the supported quota provider only when the active model uses OAuth. */
export function resolveQuotaProvider(
	model: ExtensionContext["model"] | undefined,
	isUsingOAuth: boolean,
): QuotaProviderId | undefined {
	if (!model || !isUsingOAuth) return undefined;
	const id = model.provider?.trim().toLowerCase();
	if (id === "anthropic" || id === "openai-codex") return id;
	return undefined;
}

export function extractCodexAccountIdFromJwt(token: string): string | undefined {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || !parts[1]) return undefined;
		const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (!isRecord(payload)) return undefined;
		const auth = payload[CODEX_JWT_CLAIM_PATH];
		if (!isRecord(auth)) return undefined;
		const accountId = auth.chatgpt_account_id;
		return typeof accountId === "string" && isSafeHeaderValue(accountId.trim()) ? accountId.trim() : undefined;
	} catch {
		return undefined;
	}
}

async function readJsonRecord(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const raw = (await readFile(path, "utf8")).replace(/^\uFEFF/, "");
		if (!raw.trim()) return undefined;
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function readStringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const trimmed = value.trim();
			if (isSafeHeaderValue(trimmed)) return trimmed;
		}
	}
	return undefined;
}

export interface QuotaCredentialPaths {
	piAuthPath?: string;
	claudeCredentialsPath?: string;
	codexAuthPath?: string;
}

/**
 * Resolve an OAuth access token for a supported provider:
 * 1. Pi's active ModelRegistry token (already refreshed by Pi when needed),
 * 2. Pi's auth.json OAuth entry,
 * 3. Provider CLI credential file (~/.claude/.credentials.json or ~/.codex/auth.json).
 */
export async function resolveQuotaCredential(
	provider: QuotaProviderId,
	options: {
		getModelRegistryToken?: (provider: QuotaProviderId) => Promise<string | undefined>;
		paths?: QuotaCredentialPaths;
	} = {},
): Promise<ResolvedQuotaCredential | undefined> {
	const piAuthPath = options.paths?.piAuthPath ?? join(getAgentDir(), "auth.json");
	const claudeCredentialsPath = options.paths?.claudeCredentialsPath ?? join(homedir(), ".claude", ".credentials.json");
	const codexAuthPath = options.paths?.codexAuthPath ?? join(homedir(), ".codex", "auth.json");

	const readPiEntry = async () => {
		const piAuth = await readJsonRecord(piAuthPath);
		const entry = piAuth?.[provider];
		return isRecord(entry) && entry.type === "oauth" ? entry : undefined;
	};
	const readCodexEntry = async () => {
		const codex = await readJsonRecord(codexAuthPath);
		return codex && isRecord(codex.tokens) ? codex.tokens : codex;
	};

	if (options.getModelRegistryToken) {
		try {
			const token = await options.getModelRegistryToken(provider);
			if (typeof token === "string") {
				const accessToken = token.trim();
				if (isSafeHeaderValue(accessToken)) {
					if (provider !== "openai-codex") return { accessToken };
					let accountId = extractCodexAccountIdFromJwt(accessToken);
					if (!accountId) {
						const piEntry = await readPiEntry();
						if (piEntry && readStringField(piEntry, "access", "accessToken", "access_token") === accessToken) {
							accountId = readStringField(piEntry, "accountId", "account_id", "chatgptAccountId");
						}
					}
					if (!accountId) {
						const codexEntry = await readCodexEntry();
						if (codexEntry && readStringField(codexEntry, "access_token", "accessToken", "access") === accessToken) {
							accountId = readStringField(codexEntry, "account_id", "accountId");
						}
					}
					return { accessToken, accountId };
				}
			}
		} catch {
			// Fall back to stored credential files below.
		}
	}

	const piEntry = await readPiEntry();
	if (piEntry) {
		const accessToken = readStringField(piEntry, "access", "accessToken", "access_token");
		if (accessToken) {
			const accountId = provider === "openai-codex"
				? extractCodexAccountIdFromJwt(accessToken) ?? readStringField(piEntry, "accountId", "account_id", "chatgptAccountId")
				: undefined;
			return { accessToken, accountId };
		}
	}

	if (provider === "anthropic") {
		const claude = await readJsonRecord(claudeCredentialsPath);
		const oauth = claude && (isRecord(claude.claudeAiOauth) ? claude.claudeAiOauth : isRecord(claude.oauth) ? claude.oauth : claude);
		const accessToken = oauth ? readStringField(oauth, "accessToken", "access_token", "access") : undefined;
		return accessToken ? { accessToken } : undefined;
	}

	const codexEntry = await readCodexEntry();
	const accessToken = codexEntry ? readStringField(codexEntry, "access_token", "accessToken", "access") : undefined;
	if (!accessToken) return undefined;
	const accountId = extractCodexAccountIdFromJwt(accessToken) ?? (codexEntry ? readStringField(codexEntry, "account_id", "accountId") : undefined);
	return { accessToken, accountId };
}

export function parseAnthropicUsage(data: unknown, now = Date.now()): QuotaSnapshot | null {
	if (!isRecord(data)) return null;
	const parseWindow = (raw: unknown): QuotaWindow | undefined => {
		if (!isRecord(raw)) return undefined;
		const usedPercent = clampPercent(raw.utilization);
		if (usedPercent === undefined) return undefined;
		const resetsAt = parseTimestampMs(raw.resets_at ?? raw.resetsAt);
		return resetsAt !== undefined ? { usedPercent, resetsAt } : { usedPercent };
	};
	const fiveHour = parseWindow(data.five_hour ?? data.fiveHour);
	const sevenDay = parseWindow(data.seven_day ?? data.sevenDay);
	if (!fiveHour && !sevenDay) return null;
	return {
		provider: "anthropic",
		label: PROVIDER_LABELS.anthropic,
		fiveHour,
		sevenDay,
		fetchedAt: now,
	};
}

export function parseCodexUsage(data: unknown, now = Date.now()): QuotaSnapshot | null {
	if (!isRecord(data)) return null;
	const rateLimit = isRecord(data.rate_limit) ? data.rate_limit : data;
	const parseWindow = (raw: unknown): { window: QuotaWindow; durationSec?: number } | undefined => {
		if (!isRecord(raw)) return undefined;
		const usedPercent = clampPercent(raw.used_percent ?? raw.usedPercent);
		if (usedPercent === undefined) return undefined;
		let resetsAt = parseTimestampMs(raw.reset_at ?? raw.resetAt);
		if (resetsAt === undefined) {
			const resetAfter = raw.reset_after_seconds ?? raw.resetAfterSeconds;
			if (typeof resetAfter === "number" && Number.isFinite(resetAfter) && resetAfter > 0) {
				resetsAt = now + resetAfter * 1000;
			}
		}
		const durationSec = typeof raw.limit_window_seconds === "number" && Number.isFinite(raw.limit_window_seconds)
			? raw.limit_window_seconds
			: undefined;
		return { window: resetsAt !== undefined ? { usedPercent, resetsAt } : { usedPercent }, durationSec };
	};

	const primary = parseWindow(rateLimit.primary_window ?? rateLimit.primaryWindow);
	const secondary = parseWindow(rateLimit.secondary_window ?? rateLimit.secondaryWindow);
	let fiveHour: QuotaWindow | undefined;
	let sevenDay: QuotaWindow | undefined;

	for (const [slot, entry] of [["primary", primary], ["secondary", secondary]] as const) {
		if (!entry) continue;
		if (entry.durationSec !== undefined) {
			if (entry.durationSec <= 86_400) fiveHour ??= entry.window;
			else sevenDay ??= entry.window;
		} else if (slot === "primary") {
			fiveHour ??= entry.window;
		} else {
			sevenDay ??= entry.window;
		}
	}

	if (!fiveHour && !sevenDay) return null;
	return {
		provider: "openai-codex",
		label: PROVIDER_LABELS["openai-codex"],
		fiveHour,
		sevenDay,
		fetchedAt: now,
	};
}

export type QuotaFetchOutcome =
	| { kind: "ok"; snapshot: QuotaSnapshot }
	| { kind: "empty" }
	| { kind: "auth-error"; status: number }
	| { kind: "rate-limited"; retryAfterMs: number }
	| { kind: "error" };

function parseRetryAfterMs(header: string | null, now: number): number {
	if (!header) return TRANSIENT_BACKOFF_MS;
	const seconds = Number(header.trim());
	if (Number.isFinite(seconds) && seconds > 0) {
		return Math.max(MIN_REFRESH_INTERVAL_MS, Math.min(MAX_RETRY_AFTER_MS, seconds * 1000));
	}
	const dateMs = Date.parse(header);
	if (Number.isFinite(dateMs) && dateMs > now) {
		return Math.max(MIN_REFRESH_INTERVAL_MS, Math.min(MAX_RETRY_AFTER_MS, dateMs - now));
	}
	return TRANSIENT_BACKOFF_MS;
}

export async function fetchQuotaSnapshot(
	provider: QuotaProviderId,
	credential: ResolvedQuotaCredential,
	options: {
		fetchImpl?: typeof fetch;
		signal?: AbortSignal;
		now?: () => number;
		timeoutMs?: number;
	} = {},
): Promise<QuotaFetchOutcome> {
	const fetchImpl = options.fetchImpl ?? globalThis.fetch;
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
	const url = provider === "anthropic" ? ANTHROPIC_USAGE_URL : CODEX_USAGE_URL;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${credential.accessToken}`,
		Accept: "application/json",
	};
	if (provider === "anthropic") {
		headers["anthropic-beta"] = "oauth-2025-04-20";
		headers["User-Agent"] = "claude-code/2.0.0";
	} else {
		headers.originator = "codex_cli_rs";
		if (credential.accountId && isSafeHeaderValue(credential.accountId)) {
			headers["ChatGPT-Account-Id"] = credential.accountId;
		}
	}

	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

	try {
		const response = await fetchImpl(url, { method: "GET", headers, signal });
		if (response.status === 401 || response.status === 403) {
			return { kind: "auth-error", status: response.status };
		}
		if (response.status === 429) {
			return { kind: "rate-limited", retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after"), now()) };
		}
		if (!response.ok) return { kind: "error" };
		const body: unknown = await response.json();
		const ts = now();
		const snapshot = provider === "anthropic" ? parseAnthropicUsage(body, ts) : parseCodexUsage(body, ts);
		return snapshot ? { kind: "ok", snapshot } : { kind: "empty" };
	} catch {
		return { kind: "error" };
	}
}

export function formatQuotaReset(resetsAt: number | undefined, now = Date.now()): string {
	if (resetsAt === undefined || !Number.isFinite(resetsAt)) return "";
	const diffMs = resetsAt - now;
	if (diffMs <= 0) return "";
	const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
	if (totalMinutes < 60) return `${totalMinutes}m`;
	if (totalMinutes < 24 * 60) {
		const hours = Math.floor(totalMinutes / 60);
		const minutes = totalMinutes % 60;
		return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
	}
	const days = Math.floor(totalMinutes / (24 * 60));
	const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
	return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function quotaBarColor(usedPercent: number): ThemeColor {
	if (usedPercent >= 90) return "error";
	if (usedPercent >= 70) return "warning";
	return "success";
}

function quotaPercentColor(usedPercent: number): ThemeColor {
	if (usedPercent >= 90) return "error";
	if (usedPercent >= 70) return "warning";
	return "text";
}

function renderQuotaMicroBar(theme: Theme, usedPercent: number, cells: number, ascii: boolean): string {
	const filled = Math.max(0, Math.min(cells, Math.round((usedPercent / 100) * cells)));
	const empty = cells - filled;
	const filledChar = ascii ? "=" : "━";
	const emptyChar = ascii ? "-" : "─";
	return (
		(filled > 0 ? theme.fg(quotaBarColor(usedPercent), filledChar.repeat(filled)) : "") +
		(empty > 0 ? theme.fg("dim", emptyChar.repeat(empty)) : "")
	);
}

/** Render one tier of the dual-window quota indicator (5h and/or 7d). */
export function renderQuotaTier(
	theme: Theme,
	snapshot: QuotaSnapshot,
	tier: QuotaTier,
	ascii: boolean,
	now = Date.now(),
): string {
	const windows: Array<{ tag: "5h" | "7d"; window: QuotaWindow }> = [];
	if (snapshot.fiveHour) windows.push({ tag: "5h", window: snapshot.fiveHour });
	if (snapshot.sevenDay) windows.push({ tag: "7d", window: snapshot.sevenDay });
	if (windows.length === 0) return "";

	const showLabel = tier === "full6" || tier === "bar4";
	const showReset = tier === "full6" || tier === "bar4" || tier === "noLabel4";
	const barCells = tier === "full6" ? 6 : tier === "pctOnly" ? 0 : 4;
	const windowSep = showReset ? "  " : " ";

	const parts = windows.map(({ tag, window }) => {
		const pieces: string[] = [theme.fg("dim", tag)];
		if (barCells > 0) pieces.push(renderQuotaMicroBar(theme, window.usedPercent, barCells, ascii));
		pieces.push(theme.fg(quotaPercentColor(window.usedPercent), `${Math.round(window.usedPercent)}%`));
		if (showReset) {
			const reset = formatQuotaReset(window.resetsAt, now);
			if (reset) pieces.push(theme.fg("dim", reset));
		}
		return pieces.join(" ");
	});

	const body = parts.join(windowSep);
	if (!showLabel) return body;
	const safeLabel = sanitizeTerminalText(snapshot.label);
	if (!safeLabel) return body;
	return `${theme.fg(providerColor(snapshot.provider), safeLabel)} ${body}`;
}

export interface QuotaRefresherDeps {
	resolveCredential?: (provider: QuotaProviderId) => Promise<ResolvedQuotaCredential | undefined>;
	fetchQuota?: (
		provider: QuotaProviderId,
		credential: ResolvedQuotaCredential,
		signal: AbortSignal,
	) => Promise<QuotaFetchOutcome>;
	now?: () => number;
	minIntervalMs?: number;
	backgroundIntervalMs?: number;
}

interface ProviderCacheEntry {
	credentialKey: string;
	snapshot: QuotaSnapshot | null;
	lastAttemptAt: number;
	/** Normal freshness cooldown; `force: true` may bypass this for the same account. */
	nextRefreshAt: number;
	/** Error/rate-limit backoff deadline; `force: true` still respects this for the same account. */
	backoffUntil: number;
}

function credentialFingerprint(credential: ResolvedQuotaCredential): string {
	const material = credential.accountId ? `acct:${credential.accountId}` : `tok:${credential.accessToken}`;
	return createHash("sha256").update(material).digest("hex");
}

/**
 * Serial, cooldown-guarded quota fetcher for the active OAuth provider.
 * Preserves the last valid snapshot across transient failures and aborts in-flight work on reset.
 */
export class QuotaRefresher {
	private readonly onUpdate: (snapshot: QuotaSnapshot | null) => void;
	private readonly resolveCredentialFn: (provider: QuotaProviderId) => Promise<ResolvedQuotaCredential | undefined>;
	private readonly fetchQuotaFn: (
		provider: QuotaProviderId,
		credential: ResolvedQuotaCredential,
		signal: AbortSignal,
	) => Promise<QuotaFetchOutcome>;
	private readonly now: () => number;
	private readonly minIntervalMs: number;
	private readonly backgroundIntervalMs: number;

	private readonly cache = new Map<QuotaProviderId, ProviderCacheEntry>();
	private activeProvider: QuotaProviderId | undefined;
	private activeFetch: { provider: QuotaProviderId; controller: AbortController } | undefined;
	private pendingProvider: QuotaProviderId | undefined;
	private pendingForce = false;
	private pollTimer: ReturnType<typeof setInterval> | undefined;
	private generation = 0;

	constructor(onUpdate: (snapshot: QuotaSnapshot | null) => void, deps: QuotaRefresherDeps = {}) {
		this.onUpdate = onUpdate;
		this.resolveCredentialFn = deps.resolveCredential ?? ((provider) => resolveQuotaCredential(provider));
		this.fetchQuotaFn = deps.fetchQuota ?? ((provider, credential, signal) =>
			fetchQuotaSnapshot(provider, credential, { signal, now: this.now }));
		this.now = deps.now ?? Date.now;
		this.minIntervalMs = deps.minIntervalMs ?? MIN_REFRESH_INTERVAL_MS;
		this.backgroundIntervalMs = deps.backgroundIntervalMs ?? BACKGROUND_REFRESH_INTERVAL_MS;
	}

	/** Switch active provider (or undefined to hide) and refresh if stale or uncached. */
	request(provider: QuotaProviderId | undefined, options: { force?: boolean } = {}): void {
		const providerChanged = provider !== this.activeProvider;
		this.activeProvider = provider;

		if (!provider) {
			this.stopPollTimer();
			this.abortInFlight();
			this.pendingProvider = undefined;
			this.pendingForce = false;
			if (providerChanged) this.onUpdate(null);
			return;
		}

		this.ensurePollTimer();

		if (this.activeFetch) {
			if (this.activeFetch.provider === provider) {
				this.pendingProvider = provider;
				this.pendingForce = this.pendingForce || options.force === true;
				return;
			}
			this.abortInFlight();
		}

		void this.runFetch(provider, options.force === true, providerChanged);
	}

	/** Abort in-flight work, clear timers/cache, and invalidate stale callbacks. */
	reset(): void {
		this.generation++;
		this.activeProvider = undefined;
		this.pendingProvider = undefined;
		this.pendingForce = false;
		this.cache.clear();
		this.stopPollTimer();
		this.abortInFlight();
	}

	private validCachedSnapshot(entry: ProviderCacheEntry | undefined): QuotaSnapshot | null {
		if (!entry?.snapshot) return null;
		if (this.now() - entry.snapshot.fetchedAt > STALE_CACHE_MAX_AGE_MS) return null;
		return entry.snapshot;
	}

	private ensurePollTimer(): void {
		if (this.pollTimer !== undefined || this.backgroundIntervalMs <= 0) return;
		this.pollTimer = setInterval(() => {
			if (this.activeProvider) this.request(this.activeProvider);
		}, this.backgroundIntervalMs);
		this.pollTimer.unref?.();
	}

	private stopPollTimer(): void {
		if (this.pollTimer !== undefined) {
			clearInterval(this.pollTimer);
			this.pollTimer = undefined;
		}
	}

	private abortInFlight(): void {
		if (this.activeFetch) {
			this.activeFetch.controller.abort();
			this.activeFetch = undefined;
		}
	}

	private async runFetch(provider: QuotaProviderId, force: boolean, providerChanged = false): Promise<void> {
		const generation = this.generation;
		const fetchState = { provider, controller: new AbortController() };
		this.activeFetch = fetchState;

		try {
			const credential = await this.resolveCredentialFn(provider);
			if (generation !== this.generation || fetchState.controller.signal.aborted) return;
			const existing = this.cache.get(provider);
			if (!credential) {
				const ts = this.now();
				const previous = providerChanged ? null : this.validCachedSnapshot(existing);
				if (existing && previous) {
					this.cache.set(provider, {
						credentialKey: existing.credentialKey,
						snapshot: previous,
						lastAttemptAt: ts,
						nextRefreshAt: ts + this.minIntervalMs,
						backoffUntil: existing.backoffUntil,
					});
				} else {
					this.cache.delete(provider);
				}
				if (this.activeProvider === provider && !previous) this.onUpdate(null);
				return;
			}

			const credentialKey = credentialFingerprint(credential);
			const sameAccount = existing !== undefined && existing.credentialKey === credentialKey;
			if (!sameAccount && existing !== undefined) {
				this.cache.delete(provider);
				if (this.activeProvider === provider) this.onUpdate(null);
			}

			const now = this.now();
			if (sameAccount) {
				const cached = this.validCachedSnapshot(existing);
				if (providerChanged && this.activeProvider === provider) {
					this.onUpdate(cached);
				}
				if (now < existing.backoffUntil) return;
				if (!force && now < existing.nextRefreshAt) return;
			} else if (providerChanged && this.activeProvider === provider) {
				this.onUpdate(null);
			}

			const outcome = await this.fetchQuotaFn(provider, credential, fetchState.controller.signal);
			if (generation !== this.generation || fetchState.controller.signal.aborted) return;

			const ts = this.now();
			const previous = sameAccount ? this.validCachedSnapshot(existing) : null;
			if (outcome.kind === "ok") {
				this.cache.set(provider, {
					credentialKey,
					snapshot: outcome.snapshot,
					lastAttemptAt: ts,
					nextRefreshAt: ts + this.minIntervalMs,
					backoffUntil: 0,
				});
				if (this.activeProvider === provider) this.onUpdate(outcome.snapshot);
			} else if (outcome.kind === "auth-error") {
				this.cache.set(provider, {
					credentialKey,
					snapshot: null,
					lastAttemptAt: ts,
					nextRefreshAt: ts + AUTH_BACKOFF_MS,
					backoffUntil: ts + AUTH_BACKOFF_MS,
				});
				if (this.activeProvider === provider) this.onUpdate(null);
			} else if (outcome.kind === "rate-limited") {
				this.cache.set(provider, {
					credentialKey,
					snapshot: previous,
					lastAttemptAt: ts,
					nextRefreshAt: ts + outcome.retryAfterMs,
					backoffUntil: ts + outcome.retryAfterMs,
				});
				if (this.activeProvider === provider && !previous) this.onUpdate(null);
			} else {
				this.cache.set(provider, {
					credentialKey,
					snapshot: previous,
					lastAttemptAt: ts,
					nextRefreshAt: ts + TRANSIENT_BACKOFF_MS,
					backoffUntil: ts + TRANSIENT_BACKOFF_MS,
				});
				if (this.activeProvider === provider && !previous) this.onUpdate(null);
			}
		} finally {
			if (this.activeFetch === fetchState) {
				this.activeFetch = undefined;
				const nextProvider = this.pendingProvider;
				const nextForce = this.pendingForce;
				this.pendingProvider = undefined;
				this.pendingForce = false;
				if (generation === this.generation && nextProvider && nextProvider === this.activeProvider) {
					void this.runFetch(nextProvider, nextForce);
				}
			}
		}
	}
}
