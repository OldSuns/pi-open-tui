import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	extractCodexAccountIdFromJwt,
	fetchQuotaSnapshot,
	formatQuotaReset,
	parseAnthropicUsage,
	parseCodexUsage,
	QuotaRefresher,
	renderQuotaTier,
	resolveQuotaCredential,
	resolveQuotaProvider,
	type QuotaSnapshot,
} from "../extensions/open-tui/quota.ts";
import { temporaryDirectory } from "./fixtures/test-helpers.ts";

function fakeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

test("OAuth provider gating and credential fallback read Pi auth and CLI files without touching real home", async (t) => {
	assert.equal(resolveQuotaProvider({ provider: "anthropic" } as ExtensionContext["model"], true), "anthropic");
	assert.equal(resolveQuotaProvider({ provider: "openai-codex" } as ExtensionContext["model"], true), "openai-codex");
	assert.equal(resolveQuotaProvider({ provider: "anthropic" } as ExtensionContext["model"], false), undefined);
	assert.equal(resolveQuotaProvider({ provider: "openai" } as ExtensionContext["model"], true), undefined);
	assert.equal(resolveQuotaProvider(undefined, true), undefined);

	const dir = temporaryDirectory(t, "quota-creds-");
	const piAuthPath = join(dir, "pi-auth.json");
	const claudePath = join(dir, ".claude", ".credentials.json");
	const codexPath = join(dir, ".codex", "auth.json");
	mkdirSync(join(dir, ".claude"), { recursive: true });
	mkdirSync(join(dir, ".codex"), { recursive: true });

	// 1. ModelRegistry token takes precedence, extracts accountId from JWT, and never cross-pairs another file's accountId.
	const jwt = fakeJwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_jwt" } });
	assert.equal(extractCodexAccountIdFromJwt(jwt), "acct_jwt");
	writeFileSync(codexPath, JSON.stringify({ tokens: { access_token: "other-token", account_id: "acct_other" } }));
	const fromRegistry = await resolveQuotaCredential("openai-codex", {
		getModelRegistryToken: async () => jwt,
		paths: { piAuthPath, claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
	});
	assert.deepEqual(fromRegistry, { accessToken: jwt, accountId: "acct_jwt" });
	const opaqueRegistry = await resolveQuotaCredential("openai-codex", {
		getModelRegistryToken: async () => "opaque-registry-token",
		paths: { piAuthPath, claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
	});
	assert.deepEqual(opaqueRegistry, { accessToken: "opaque-registry-token", accountId: undefined });

	// 2. Falls back to Pi auth.json only for type === "oauth" entries.
	writeFileSync(piAuthPath, JSON.stringify({
		anthropic: { type: "api_key", key: "sk-ant-key" },
		"openai-codex": { type: "oauth", access: "pi-codex-token", accountId: "acct_pi" },
	}));
	assert.deepEqual(
		await resolveQuotaCredential("openai-codex", {
			paths: { piAuthPath, claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
		}),
		{ accessToken: "pi-codex-token", accountId: "acct_pi" },
	);
	assert.equal(
		await resolveQuotaCredential("anthropic", {
			paths: { piAuthPath, claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
		}),
		undefined,
	);

	// 3. Falls back to ~/.claude/.credentials.json and ~/.codex/auth.json when Pi auth.json lacks OAuth.
	writeFileSync(claudePath, JSON.stringify({ claudeAiOauth: { accessToken: "claude-cli-token" } }));
	writeFileSync(codexPath, JSON.stringify({ tokens: { access_token: "codex-cli-token", account_id: "acct_cli" } }));
	assert.deepEqual(
		await resolveQuotaCredential("anthropic", {
			paths: { piAuthPath, claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
		}),
		{ accessToken: "claude-cli-token" },
	);
	assert.deepEqual(
		await resolveQuotaCredential("openai-codex", {
			paths: { piAuthPath: join(dir, "missing.json"), claudeCredentialsPath: claudePath, codexAuthPath: codexPath },
		}),
		{ accessToken: "codex-cli-token", accountId: "acct_cli" },
	);
});

test("Anthropic and Codex usage parsers and fetch classify windows, headers, and errors", async () => {
	const now = 1_700_000_000_000;
	const anthropic = parseAnthropicUsage({
		five_hour: { utilization: 48.2, resets_at: new Date(now + 134 * 60_000).toISOString() },
		seven_day: { utilization: 105, resets_at: new Date(now + 76 * 3_600_000).toISOString() },
	}, now);
	assert.equal(anthropic?.label, "Claude");
	assert.equal(anthropic?.fiveHour?.usedPercent, 48.2);
	assert.equal(anthropic?.sevenDay?.usedPercent, 100);
	assert.equal(parseAnthropicUsage({ five_hour: { utilization: "bad" } }, now), null);

	// Codex maps primary/secondary by limit_window_seconds (including 7d-only plans).
	const codexDual = parseCodexUsage({
		rate_limit: {
			primary_window: { used_percent: 21, limit_window_seconds: 18_000, reset_after_seconds: 3_600 },
			secondary_window: { used_percent: 78, limit_window_seconds: 604_800, reset_at: Math.floor(now / 1000) + 86_400 },
		},
	}, now);
	assert.equal(codexDual?.fiveHour?.usedPercent, 21);
	assert.equal(codexDual?.fiveHour?.resetsAt, now + 3_600_000);
	assert.equal(codexDual?.sevenDay?.usedPercent, 78);
	assert.equal(codexDual?.sevenDay?.resetsAt, now + 86_400_000);

	const codexWeeklyOnly = parseCodexUsage({
		rate_limit: {
			primary_window: { used_percent: 9, limit_window_seconds: 604_800, reset_after_seconds: 10_000 },
			secondary_window: null,
		},
	}, now);
	assert.equal(codexWeeklyOnly?.fiveHour, undefined);
	assert.equal(codexWeeklyOnly?.sevenDay?.usedPercent, 9);

	// Verify headers and error classification via injected fetch.
	let seenUrl = "";
	let seenHeaders: Record<string, string> = {};
	const okOutcome = await fetchQuotaSnapshot(
		"openai-codex",
		{ accessToken: "tok", accountId: "acct_1" },
		{
			now: () => now,
			fetchImpl: async (input, init) => {
				seenUrl = String(input);
				seenHeaders = init?.headers as Record<string, string>;
				return new Response(JSON.stringify({
					rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 18_000 } },
				}), { status: 200 });
			},
		},
	);
	assert.equal(seenUrl, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(seenHeaders["ChatGPT-Account-Id"], "acct_1");
	assert.equal(okOutcome.kind, "ok");

	const authErr = await fetchQuotaSnapshot("anthropic", { accessToken: "bad" }, {
		fetchImpl: async () => new Response("", { status: 401 }),
	});
	assert.equal(authErr.kind, "auth-error");

	const rateErr = await fetchQuotaSnapshot("anthropic", { accessToken: "tok" }, {
		now: () => now,
		fetchImpl: async () => new Response("", { status: 429, headers: { "Retry-After": "120" } }),
	});
	assert.deepEqual(rateErr, { kind: "rate-limited", retryAfterMs: 120_000 });
});

test("QuotaRefresher caches per provider, preserves cache on transient failure, clears on auth error, and aborts on reset", async () => {
	let clock = 10_000;
	const updates: Array<QuotaSnapshot | null> = [];
	let mode: "ok" | "error" | "auth-error" | "hang" = "ok";
	let calls = 0;
	let aborted = false;

	const refresher = new QuotaRefresher((snapshot) => updates.push(snapshot), {
		now: () => clock,
		minIntervalMs: 60_000,
		backgroundIntervalMs: 0,
		resolveCredential: async () => ({ accessToken: "tok" }),
		fetchQuota: async (provider, _cred, signal) => {
			calls++;
			if (mode === "hang") {
				return await new Promise((resolve) => {
					signal.addEventListener("abort", () => {
						aborted = true;
						resolve({ kind: "error" });
					}, { once: true });
				});
			}
			if (mode === "error") return { kind: "error" };
			if (mode === "auth-error") return { kind: "auth-error", status: 401 };
			return {
				kind: "ok",
				snapshot: {
					provider,
					label: provider === "anthropic" ? "Claude" : "Codex",
					fiveHour: { usedPercent: provider === "anthropic" ? 48 : 21 },
					fetchedAt: clock,
				},
			};
		},
	});

	refresher.request("anthropic");
	await new Promise((r) => setImmediate(r));
	assert.equal(calls, 1);
	assert.equal(updates.at(-1)?.fiveHour?.usedPercent, 48);

	// Cooldown prevents duplicate fetch within 60s.
	refresher.request("anthropic");
	await new Promise((r) => setImmediate(r));
	assert.equal(calls, 1);

	// Transient failure after cooldown keeps the previous valid snapshot.
	clock += 70_000;
	mode = "error";
	refresher.request("anthropic");
	await new Promise((r) => setImmediate(r));
	assert.equal(calls, 2);
	assert.equal(updates.at(-1)?.fiveHour?.usedPercent, 48);

	// Auth failure clears the cached snapshot.
	clock += 130_000;
	mode = "auth-error";
	refresher.request("anthropic");
	await new Promise((r) => setImmediate(r));
	assert.equal(updates.at(-1), null);

	// Reset aborts in-flight fetch cleanly, and an immediate request after reset runs without stalling.
	clock += 310_000;
	mode = "hang";
	refresher.request("openai-codex");
	await new Promise((r) => setImmediate(r));
	refresher.reset();
	mode = "ok";
	refresher.request("openai-codex");
	await new Promise((r) => setImmediate(r));
	assert.equal(aborted, true);
	assert.equal(updates.at(-1)?.fiveHour?.usedPercent, 21);
});

test("renderQuotaTier applies per-window colors, tiers, ASCII fallback, and reset formatting", () => {
	const now = 1_700_000_000_000;
	const colorTheme = { fg: (color: string, text: string) => `<${color}>${text}` } as Theme;
	const snapshot: QuotaSnapshot = {
		provider: "anthropic",
		label: "Claude",
		fiveHour: { usedPercent: 78, resetsAt: now + 47 * 60_000 },
		sevenDay: { usedPercent: 91, resetsAt: now + (24 + 8) * 3_600_000 },
		fetchedAt: now,
	};

	assert.equal(formatQuotaReset(now - 1_000, now), "");
	assert.equal(formatQuotaReset(now + 47 * 60_000, now), "47m");
	assert.equal(formatQuotaReset(now + 134 * 60_000, now), "2h14m");
	assert.equal(formatQuotaReset(now + (72 + 4) * 3_600_000, now), "3d4h");

	const full = renderQuotaTier(colorTheme, snapshot, "full6", false, now);
	assert.ok(full.includes("<accent>Claude"), full);
	assert.ok(full.includes("<warning>━━━━━"), full);
	assert.ok(full.includes("<warning>78%"), full);
	assert.ok(full.includes("<dim>47m"), full);
	assert.ok(full.includes("<error>━━━━━"), full);
	assert.ok(full.includes("<error>91%"), full);
	assert.ok(full.includes("<dim>1d8h"), full);

	const noLabelAscii = renderQuotaTier(colorTheme, snapshot, "noLabel4", true, now);
	assert.ok(!noLabelAscii.includes("Claude"), noLabelAscii);
	assert.ok(noLabelAscii.includes("==="), noLabelAscii);
	assert.ok(noLabelAscii.includes("47m"), noLabelAscii);

	const pctOnly = renderQuotaTier(colorTheme, snapshot, "pctOnly", false, now);
	assert.ok(!pctOnly.includes("━") && !pctOnly.includes("47m") && pctOnly.includes("78%") && pctOnly.includes("91%"), pctOnly);
});
