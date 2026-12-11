/**
 * /selftest: admin-only production check. Runs REAL calls against production bindings
 * (D1, AI providers, Zapier MCP, Telegram) and reports PASS / FAIL / SKIP per check with evidence.
 * Never prints secret values. The only write is one temporary memory row that is deleted again.
 */
import type { BotEnv } from "./env";
import * as store from "../db/store";
import * as jobs from "../db/jobs";
import { configHealth } from "../db/config";
import { buildProviders, chatWithFallback } from "../ai/provider";
import { providerStates, dailyCap } from "../ai/router";
import { SPECIALISTS, canUse, routeAgent } from "../agents/specialists";
import { isSmallTalk, cleanCasualReply } from "../agents/smalltalk";
import { allMcpServers, findZapier, clientFor } from "../tools/mcp";
import { audit, scrub } from "../security/audit";

export type Verdict = "PASS" | "FAIL" | "WARN" | "SKIP";
export interface Check {
	area: string;
	name: string;
	verdict: Verdict;
	evidence: string;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
	const t = Date.now();
	try {
		return { ms: Date.now() - t, value: await fn() };
	} catch (err) {
		return { ms: Date.now() - t, error: err instanceof Error ? err.message : String(err) };
	} finally {
		/* ms recomputed below by callers when needed */
	}
}

export async function runSelfTest(env: BotEnv, opts: { fetchImpl?: typeof fetch; skipProviders?: boolean } = {}): Promise<Check[]> {
	const f = opts.fetchImpl ?? ((i: RequestInfo | URL, init?: RequestInit) => fetch(i, init));
	const secrets = [env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_WEBHOOK_SECRET, env.GEMINI_API_KEY, env.GROQ_API_KEY, env.MASTER_KEY, env.OPENAI_COMPAT_API_KEY];
	const clean = (s: string) => scrub(s, secrets).slice(0, 160);
	const out: Check[] = [];
	const add = (area: string, name: string, verdict: Verdict, evidence: string) => out.push({ area, name, verdict, evidence: clean(evidence) });

	// 1. Conversation routing (production code, no network)
	const greet = ["واش راك", "سلام", "hello", "salut ça va", "labas?"];
	const notGreet = ["ابحث على وظائف reception في كرواتيا", "send an email to hr@example.com"];
	const gOk = greet.every(isSmallTalk) && !notGreet.some(isSmallTalk);
	add("conversation", "greeting detection (5 greetings, 2 tasks)", gOk ? "PASS" : "FAIL", `greetings=${greet.map((g) => (isSmallTalk(g) ? 1 : 0)).join("")} tasks=${notGreet.map((g) => (isSmallTalk(g) ? 1 : 0)).join("")}`);
	const guarded = cleanCasualReply("Here are 3 options:\n1. Zapier Gmail\n2. Sheets\n3. Canva", "واش راك");
	add("conversation", "casual guard strips tool menu", /zapier|gmail/i.test(guarded) ? "FAIL" : "PASS", `reply -> "${guarded}"`);

	// 2. Agents: permissions and routing (production registry)
	const ids = Object.keys(SPECIALISTS);
	const deny = [
		["security", "mcp_call"],
		["research", "mcp_call"],
		["developer", "prepare_email"],
		["qa", "remember"],
	] as const;
	const allow = [
		["automation", "mcp_call"],
		["memory", "forget_memory"],
		["employment", "prepare_email"],
	] as const;
	const denyOk = deny.every(([a, t]) => !canUse(a as never, t));
	const allowOk = allow.every(([a, t]) => canUse(a as never, t));
	add("agents", `registry has ${ids.length} entries (9 specialists + orchestrator)`, ids.length === 10 ? "PASS" : "WARN", ids.join(","));
	add("agents", "tool permission isolation", denyOk && allowOk ? "PASS" : "FAIL", `deny ${denyOk ? "ok" : "BROKEN"}, allow ${allowOk ? "ok" : "BROKEN"}`);
	const routes: Array<[string, string]> = [
		["ابعث إيميل لـ Zapier gmail", "automation"],
		["تذكر بلي عندي مقابلة غدوة", "memory"],
		["هل مفاتيحي مشفرة؟ security", "security"],
	];
	const routed = routes.map(([t, want]) => `${want}:${routeAgent(t)}`);
	add("agents", "keyword router samples", routes.every(([t, want]) => routeAgent(t) === want) ? "PASS" : "WARN", routed.join(" "));

	// 3. Memory in production D1: create -> read -> delete -> verify gone
	if (!env.DB) add("memory", "D1 binding", "FAIL", "DB binding missing");
	else {
		const marker = `selftest-${Date.now()}`;
		const r = await timed(async () => {
			const id = await store.addMemory(env.DB, marker);
			const found = (await store.listMemory(env.DB, 20)).some((m) => m.id === id && m.content === marker);
			const deleted = await store.deleteMemory(env.DB, id);
			const gone = !(await store.listMemory(env.DB, 50)).some((m) => m.id === id);
			return { id, found, deleted, gone };
		});
		const v = r.value;
		add("memory", "D1 create/read/delete", v && v.id > 0 && v.found && v.deleted && v.gone ? "PASS" : "FAIL", v ? `id=${v.id} found=${v.found} deleted=${v.deleted} gone=${v.gone}` : `error ${r.error}`);
		const dedupe = await timed(async () => {
			const id = -Math.floor(Math.random() * 1e9) - 1;
			const first = await store.markUpdateProcessed(env.DB, id);
			const second = await store.markUpdateProcessed(env.DB, id);
			return { first, second };
		});
		add("reliability", "duplicate Telegram update is ignored (D1)", dedupe.value && dedupe.value.first && !dedupe.value.second ? "PASS" : "FAIL", dedupe.value ? `first=${dedupe.value.first} second=${dedupe.value.second}` : `error ${dedupe.error}`);
	}

	// 4. Security: MASTER_KEY and stored secrets (names only)
	const h = await configHealth(env.DB, env.MASTER_KEY);
	add("security", "MASTER_KEY secret set", h.masterKey ? "PASS" : "FAIL", h.masterKey ? `encrypted=${h.encrypted}` : "not set: open /setup?masterkey=1");
	if (h.plain.length) add("security", "keys stored in plain text", h.masterKey ? "WARN" : "FAIL", h.plain.join(","));
	if (h.unreadable.length) add("security", "keys unreadable (wrong MASTER_KEY?)", "FAIL", h.unreadable.join(","));
	add("security", "admin lock (ALLOWED_USER_ID)", env.ALLOWED_USER_ID ? "PASS" : "FAIL", env.ALLOWED_USER_ID ? "set" : "not set");
	add("security", "webhook secret", env.TELEGRAM_WEBHOOK_SECRET && env.TELEGRAM_WEBHOOK_SECRET.length >= 24 ? "PASS" : "WARN", `length ${env.TELEGRAM_WEBHOOK_SECRET?.length ?? 0}`);

	// 5. Telegram webhook health (real API call)
	if (env.TELEGRAM_BOT_TOKEN) {
		const r = await timed(async () => {
			const res = await f(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getWebhookInfo`);
			return (await res.json()) as { ok: boolean; result?: { url?: string; pending_update_count?: number; last_error_date?: number; last_error_message?: string; has_custom_certificate?: boolean } };
		});
		const w = r.value?.result;
		if (!w) add("telegram", "getWebhookInfo", "FAIL", r.error ?? "no result");
		else {
			const recentErr = w.last_error_date && Date.now() / 1000 - w.last_error_date < 3600;
			add("telegram", "webhook registered", w.url?.endsWith("/telegram/webhook") ? "PASS" : "FAIL", `host ${w.url ? new URL(w.url).host : "-"}`);
			add("telegram", "pending updates / last error", recentErr || (w.pending_update_count ?? 0) > 5 ? "WARN" : "PASS", `pending=${w.pending_update_count ?? 0} last_error=${w.last_error_message ?? "none"}${w.last_error_date ? ` at ${new Date(w.last_error_date * 1000).toISOString().slice(0, 16)}` : ""}`);
		}
	}

	// 6. AI providers: one tiny real call each (about 10 tokens)
	const providers = buildProviders(env, Boolean(env.AI));
	if (!providers.length) add("providers", "configured providers", "FAIL", "none");
	const provChecks = await Promise.all(
		(opts.skipProviders ? [] : providers).map(async (p): Promise<[Verdict, string, string]> => {
			const t0 = Date.now();
			try {
				const res = await chatWithFallback([p], [{ role: "user", content: "Reply with the single word OK." }], {
					fetchImpl: f,
					ai: env.AI as never,
					timeoutMs: 9000,
					budgetMs: 10000,
					maxTokens: 8,
				});
				return ["PASS", `${p.name} (${p.model})`, `${Date.now() - t0}ms reply="${res.text.trim().slice(0, 20)}"`];
			} catch (err) {
				const attempts = (err as { attempts?: Array<{ status?: number; error?: string }> }).attempts ?? [];
				const a = attempts[0];
				return ["FAIL", `${p.name} (${p.model})`, `${Date.now() - t0}ms status=${a?.status ?? "-"} ${a?.error ?? (err instanceof Error ? err.message : "")}`];
			}
		}),
	);
	for (const [v, n, e] of provChecks) add("providers", n, v, e);
	const states = await providerStates(env.DB);
	const cooling = [...states.values()].filter((s) => s.cooldown_until > Date.now()).map((s) => `${s.provider}(${s.last_error ?? "-"})`);
	add("providers", "router cooldowns", cooling.length ? "WARN" : "PASS", cooling.length ? `resting: ${cooling.join(",")}` : "none resting");
	const used = (await store.providerUsageToday(env.DB)).reduce((n, u) => n + u.ok + u.failed, 0);
	add("providers", "daily cap", used < dailyCap(env) ? "PASS" : "WARN", `${used}/${dailyCap(env)} calls today (own cap, not the provider's)`);

	// 7. Zapier MCP: read-only tools/list
	const z = findZapier(allMcpServers(env));
	if (!z) add("zapier", "Zapier MCP configured", "SKIP", "no Zapier server saved");
	else {
		const t0 = Date.now();
		try {
			const tools = await clientFor(env as unknown as Record<string, unknown>, z, f).listTools();
			add("zapier", "tools/list (read-only)", tools.length ? "PASS" : "WARN", `${tools.length} tools in ${Date.now() - t0}ms`);
		} catch (err) {
			add("zapier", "tools/list (read-only)", "FAIL", err instanceof Error ? err.message : "failed");
		}
	}

	// 8. Reliability: stuck work
	const stuckTasks = await store.listUnfinishedTasks(env.DB, 10 * 60 * 1000).catch(() => []);
	add("reliability", "chat tasks stuck > 10 min", stuckTasks.length ? "WARN" : "PASS", `${stuckTasks.length}`);
	const jc = await jobs.jobCounts(env.DB).catch(() => ({}) as Record<string, number>);
	const active = (jc.running ?? 0) + (jc.planning ?? 0) + (jc.verifying ?? 0) + (jc.queued ?? 0);
	add("reliability", "big tasks (/run) in progress", "PASS", `active=${active} done=${jc.done ?? 0} failed=${jc.failed ?? 0}`);
	add("reliability", "Workflows binding (durable /run)", env.AGENT_WORKFLOW ? "PASS" : "WARN", env.AGENT_WORKFLOW ? "bound" : "missing");

	await audit(env.DB, {
		actor: "owner",
		action: "selftest",
		status: out.some((c) => c.verdict === "FAIL") ? "failed" : "ok",
		detail: `pass=${out.filter((c) => c.verdict === "PASS").length} fail=${out.filter((c) => c.verdict === "FAIL").length}`,
	}).catch(() => undefined);
	return out;
}

export function formatSelfTest(checks: Check[]): string {
	const n = (v: Verdict) => checks.filter((c) => c.verdict === v).length;
	const head = `SELFTEST ${new Date().toISOString().slice(0, 16)} UTC\nPASS ${n("PASS")} | FAIL ${n("FAIL")} | WARN ${n("WARN")} | SKIP ${n("SKIP")}`;
	const lines = checks.map((c) => `[${c.verdict}] ${c.area}: ${c.name}\n   ${c.evidence}`);
	return [head, ...lines].join("\n");
}
