/**
 * Model router: orders the free providers by task weight, skips providers that are cooling down
 * after errors or that reached the daily cap, and records outcomes. Never leaves the bot with no provider:
 * if every provider is filtered out, the full list is used.
 */
import type { Attempt, ProviderConfig, ProviderEnv } from "./provider";
import { buildProviders } from "./provider";

export type Tier = "light" | "heavy";

const HEAVY_WORDS = ["خطة", "قارن", "مقارنة", "ابحث", "حوس", "تحليل", "دراسة", "كود", "برمج", "plan", "compare", "research", "analy", "code", "strategy", "report", "تقرير", "recherche"];

/** Short chat = light (fast model first); long or analytical requests = heavy (strongest free model first). */
export function classifyTier(text: string): Tier {
	const t = text.toLowerCase();
	if (t.length > 400) return "heavy";
	return HEAVY_WORDS.some((w) => t.includes(w)) ? "heavy" : "light";
}

const PREF: Record<Tier, string[]> = {
	light: ["groq", "gemini", "custom", "workers-ai"],
	heavy: ["gemini", "groq", "custom", "workers-ai"],
};

export function orderForTier(list: ProviderConfig[], tier: Tier, explicitOrder: boolean): ProviderConfig[] {
	if (explicitOrder) return list; // the owner set AI_PROVIDER_ORDER: respect it
	const rank = (p: ProviderConfig) => {
		const i = PREF[tier].indexOf(p.name);
		return i < 0 ? 99 : i;
	};
	return [...list].sort((a, b) => rank(a) - rank(b));
}

export interface ProviderStateRow {
	provider: string;
	cooldown_until: number;
	strikes: number;
	last_error: string | null;
	updated_at: number;
}

export async function providerStates(db: D1Database): Promise<Map<string, ProviderStateRow>> {
	try {
		const r = await db.prepare("SELECT * FROM provider_state").all<ProviderStateRow>();
		return new Map((r.results ?? []).map((x) => [x.provider, x]));
	} catch {
		return new Map();
	}
}

async function usedToday(db: D1Database): Promise<Map<string, number>> {
	try {
		const d = new Date().toISOString().slice(0, 10);
		const r = await db.prepare("SELECT provider, ok + failed AS n FROM provider_usage WHERE day = ?").bind(d).all<{ provider: string; n: number }>();
		return new Map((r.results ?? []).map((x) => [x.provider, Number(x.n)]));
	} catch {
		return new Map();
	}
}

export function dailyCap(env: { AI_DAILY_CAP?: string }): number {
	const n = Number(env.AI_DAILY_CAP);
	return Number.isFinite(n) && n > 0 ? n : 400;
}

export async function routeProviders(
	env: ProviderEnv & { DB: D1Database; AI?: unknown; AI_DAILY_CAP?: string },
	tier: Tier,
	opts: { toolsOnly?: boolean; now?: number } = {},
): Promise<ProviderConfig[]> {
	let list = buildProviders(env, Boolean(env.AI));
	if (opts.toolsOnly) list = list.filter((p) => p.kind === "openai");
	list = orderForTier(list, tier, Boolean(env.AI_PROVIDER_ORDER));
	const now = opts.now ?? Date.now();
	const [states, used] = await Promise.all([providerStates(env.DB), usedToday(env.DB)]);
	const cap = dailyCap(env);
	const ok = list.filter((p) => (states.get(p.name)?.cooldown_until ?? 0) <= now && (p.name === "workers-ai" || (used.get(p.name) ?? 0) < cap));
	return ok.length ? ok : list;
}

/** Cool-down rules: 429 doubles from 60 s up to 15 min; 401/403 30 min (bad key); 5xx / timeout 30 s; success resets. */
export function cooldownFor(a: Attempt, strikes: number): number {
	if (a.ok) return 0;
	const s = a.status ?? 0;
	if (s === 429) return Math.min(60_000 * 2 ** Math.max(0, strikes - 1), 15 * 60_000);
	if (s === 401 || s === 403) return 30 * 60_000;
	if (s >= 500 || s === 0) return 30_000;
	return 0;
}

export async function recordOutcomes(db: D1Database, attempts: Attempt[], now = Date.now()): Promise<void> {
	if (!attempts.length) return;
	try {
		const states = await providerStates(db);
		const latest = new Map<string, Attempt>();
		for (const a of attempts) latest.set(a.provider, a);
		const stmts = [...latest.values()].map((a) => {
			const strikes = a.ok ? 0 : (states.get(a.provider)?.strikes ?? 0) + 1;
			const until = a.ok ? 0 : now + cooldownFor(a, strikes);
			const err = a.ok ? null : String(a.status ?? a.error ?? "error").slice(0, 120);
			return db
				.prepare(
					"INSERT INTO provider_state (provider, cooldown_until, strikes, last_error, updated_at) VALUES (?, ?, ?, ?, ?) " +
						"ON CONFLICT(provider) DO UPDATE SET cooldown_until = excluded.cooldown_until, strikes = excluded.strikes, last_error = COALESCE(excluded.last_error, provider_state.last_error), updated_at = excluded.updated_at",
				)
				.bind(a.provider, until, strikes, err, now);
		});
		await db.batch(stmts);
	} catch {
		/* the router must never break a reply */
	}
}
