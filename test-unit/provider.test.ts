import { describe, it, expect } from "vitest";
import { buildProviders, chatWithFallback, AllProvidersFailedError } from "../worker/ai/provider";

const okBody = (text: string) => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });

describe("AI provider fallback", () => {
	it("skips providers without keys and respects order", () => {
		const p = buildProviders({ GROQ_API_KEY: "g", AI_PROVIDER_ORDER: "gemini,groq,workers-ai" }, true);
		expect(p.map((x) => x.name)).toEqual(["groq", "workers-ai"]);
	});
	it("falls back from a 429 to the next provider", async () => {
		const providers = buildProviders({ GEMINI_API_KEY: "a", GROQ_API_KEY: "b" }, false);
		const calls: string[] = [];
		const fetchImpl = (async (url: string) => {
			calls.push(url);
			return url.includes("googleapis") ? new Response("quota", { status: 429 }) : okBody("hello");
		}) as unknown as typeof fetch;
		const res = await chatWithFallback(providers, [{ role: "user", content: "hi" }], { fetchImpl });
		expect(res.provider).toBe("groq");
		expect(res.text).toBe("hello");
		expect(res.attempts[0]).toMatchObject({ provider: "gemini", ok: false, status: 429 });
		expect(calls.length).toBe(2);
	});
	it("uses Workers AI as last resort", async () => {
		const providers = buildProviders({ GEMINI_API_KEY: "a" }, true);
		const fetchImpl = (async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
		const ai = { run: async () => ({ response: "from workers ai" }) };
		const res = await chatWithFallback(providers, [{ role: "user", content: "hi" }], { fetchImpl, ai });
		expect(res.provider).toBe("workers-ai");
	});
	it("throws with attempts when everything fails, without leaking keys", async () => {
		const providers = buildProviders({ GEMINI_API_KEY: "SUPERSECRETKEY" }, false);
		const fetchImpl = (async () => {
			throw new Error("network error SUPERSECRETKEY");
		}) as unknown as typeof fetch;
		await expect(chatWithFallback(providers, [{ role: "user", content: "hi" }], { fetchImpl })).rejects.toBeInstanceOf(AllProvidersFailedError);
		try {
			await chatWithFallback(providers, [{ role: "user", content: "hi" }], { fetchImpl });
		} catch (e) {
			expect(JSON.stringify((e as AllProvidersFailedError).attempts)).not.toContain("SUPERSECRETKEY");
		}
	});

	it("Workers AI skips a retired model and tries the next one", async () => {
		const { chatWithFallback, workersAiText } = await import("../worker/ai/provider");
		const tried: string[] = [];
		const ai = {
			run: async (model: string) => {
				tried.push(model);
				if (model === "@cf/old") throw new Error("5028: model was deprecated");
				return { choices: [{ message: { content: "<think>x</think>salam" } }] };
			},
		};
		const res = await chatWithFallback([{ name: "workers-ai", kind: "workers-ai", model: "@cf/old, @cf/new" }], [{ role: "user", content: "hi" }], { ai });
		expect(res.text).toBe("salam");
		expect(tried).toEqual(["@cf/old", "@cf/new"]);
		expect(workersAiText({ response: " ok " })).toBe("ok");
	});
});
