import { describe, it, expect } from "vitest";
import { makeFakeD1 } from "./fake-d1";
import { ensureSchema } from "../worker/db/schema";
import { classifyTier, routeProviders, recordOutcomes, cooldownFor, providerStates } from "../worker/ai/router";
import { chatWithTools } from "../worker/ai/tool-chat";
import * as store from "../worker/db/store";

async function db() {
	const d = makeFakeD1() as unknown as D1Database;
	await ensureSchema(d);
	return d;
}
const baseEnv = (DB: D1Database, extra: Record<string, string> = {}) => ({ DB, GEMINI_API_KEY: "g", GROQ_API_KEY: "q", AI: {}, ...extra });

describe("model router", () => {
	it("classifies tiers", () => {
		expect(classifyTier("واش راك")).toBe("light");
		expect(classifyTier("قارن بين فيزا مالطا وقبرص")).toBe("heavy");
		expect(classifyTier("x".repeat(500))).toBe("heavy");
	});
	it("orders by tier unless AI_PROVIDER_ORDER is set", async () => {
		const d = await db();
		expect((await routeProviders(baseEnv(d), "light")).map((p) => p.name)).toEqual(["groq", "gemini", "workers-ai"]);
		expect((await routeProviders(baseEnv(d), "heavy")).map((p) => p.name)).toEqual(["gemini", "groq", "workers-ai"]);
		expect((await routeProviders(baseEnv(d), "heavy", { toolsOnly: true })).map((p) => p.name)).toEqual(["gemini", "groq"]);
		expect((await routeProviders(baseEnv(d, { AI_PROVIDER_ORDER: "groq,gemini" }), "heavy")).map((p) => p.name)).toEqual(["groq", "gemini"]);
	});
	it("cools down after 429 (doubling), skips cooling providers, never returns empty", async () => {
		const d = await db();
		const t0 = 1_000_000;
		await recordOutcomes(d, [{ provider: "gemini", ok: false, status: 429 }], t0);
		expect((await providerStates(d)).get("gemini")!.cooldown_until).toBe(t0 + 60_000);
		await recordOutcomes(d, [{ provider: "gemini", ok: false, status: 429 }], t0);
		expect((await providerStates(d)).get("gemini")!.cooldown_until).toBe(t0 + 120_000);
		expect((await routeProviders(baseEnv(d), "heavy", { now: t0 + 1000 })).map((p) => p.name)).toEqual(["groq", "workers-ai"]);
		await recordOutcomes(d, [{ provider: "groq", ok: false, status: 401 }], t0);
		expect((await routeProviders(baseEnv(d), "heavy", { toolsOnly: true, now: t0 + 1000 })).map((p) => p.name)).toEqual(["gemini", "groq"]);
		await recordOutcomes(d, [{ provider: "gemini", ok: true, status: 200 }], t0);
		expect((await providerStates(d)).get("gemini")!.strikes).toBe(0);
		expect(cooldownFor({ provider: "x", ok: false, status: 500 }, 1)).toBe(30_000);
		expect(cooldownFor({ provider: "x", ok: false, status: 429 }, 20)).toBe(15 * 60_000);
	});
	it("skips a provider over the daily cap", async () => {
		const d = await db();
		await store.logProviderAttempts(d, [
			{ provider: "gemini", ok: true, status: 200 },
			{ provider: "gemini", ok: true, status: 200 },
		]);
		expect((await routeProviders(baseEnv(d, { AI_DAILY_CAP: "2" }), "heavy")).map((p) => p.name)).toEqual(["groq", "workers-ai"]);
	});
	it("retries once with backoff on 429, then falls back", async () => {
		let calls = 0;
		const f = (async (url: string) => {
			calls++;
			if (url.includes("googleapis") && calls === 1) return new Response("{}", { status: 429 });
			return Response.json({ choices: [{ message: { content: "ok" } }] });
		}) as unknown as typeof fetch;
		const providers = [{ name: "gemini", kind: "openai" as const, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "k", model: "m" }];
		const r = await chatWithTools(providers, [{ role: "user", content: "hi" }], [], { fetchImpl: f, timeoutMs: 1000, retryWithinMs: 10_000 });
		expect(r.content).toBe("ok");
		expect(calls).toBe(2);
		expect(r.attempts.map((a) => a.status)).toEqual([429, 200]);
	});
});
