/**
 * Provider-agnostic chat completion with automatic fallback.
 * Any OpenAI-compatible API works (Gemini, Groq, OpenRouter, ...), plus Cloudflare Workers AI.
 * Free tiers have quotas: on 429 / 5xx / timeout we move on to the next provider.
 */
import { redact } from "../bot/util";

export interface ChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface ProviderConfig {
	name: string;
	kind: "openai" | "workers-ai";
	baseUrl?: string;
	apiKey?: string;
	model: string;
}

export interface ProviderEnv {
	AI_PROVIDER_ORDER?: string;
	GEMINI_API_KEY?: string;
	GEMINI_MODEL?: string;
	GROQ_API_KEY?: string;
	GROQ_MODEL?: string;
	OPENAI_COMPAT_BASE_URL?: string;
	OPENAI_COMPAT_API_KEY?: string;
	OPENAI_COMPAT_MODEL?: string;
	WORKERS_AI_MODEL?: string;
}

export interface Attempt {
	provider: string;
	ok: boolean;
	status?: number;
	error?: string;
}

export interface ChatResult {
	text: string;
	provider: string;
	attempts: Attempt[];
}

export class AllProvidersFailedError extends Error {
	attempts: Attempt[];
	constructor(attempts: Attempt[]) {
		super("All AI providers failed");
		this.attempts = attempts;
	}
}

interface WorkersAiLike {
	run(model: string, input: unknown): Promise<unknown>;
}

export interface ChatOptions {
	fetchImpl?: typeof fetch;
	ai?: WorkersAiLike;
	timeoutMs?: number;
	maxTokens?: number;
	temperature?: number;
	/** Overall time budget across all providers. */
	budgetMs?: number;
}

const DEFAULT_ORDER = "gemini,groq,custom,workers-ai";

/** Build the ordered provider list from env. Providers without a key are skipped. */
export function buildProviders(env: ProviderEnv, hasWorkersAi: boolean): ProviderConfig[] {
	const order = (env.AI_PROVIDER_ORDER || DEFAULT_ORDER)
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	const list: ProviderConfig[] = [];
	for (const name of order) {
		if (name === "gemini" && env.GEMINI_API_KEY) {
			list.push({
				name: "gemini",
				kind: "openai",
				baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
				apiKey: env.GEMINI_API_KEY,
				model: env.GEMINI_MODEL || "gemini-2.5-flash",
			});
		} else if (name === "groq" && env.GROQ_API_KEY) {
			list.push({
				name: "groq",
				kind: "openai",
				baseUrl: "https://api.groq.com/openai/v1",
				apiKey: env.GROQ_API_KEY,
				model: env.GROQ_MODEL || "llama-3.3-70b-versatile",
			});
		} else if (name === "custom" && env.OPENAI_COMPAT_BASE_URL && env.OPENAI_COMPAT_API_KEY && env.OPENAI_COMPAT_MODEL) {
			list.push({
				name: "custom",
				kind: "openai",
				baseUrl: env.OPENAI_COMPAT_BASE_URL.replace(/\/+$/, ""),
				apiKey: env.OPENAI_COMPAT_API_KEY,
				model: env.OPENAI_COMPAT_MODEL,
			});
		} else if (name === "workers-ai" && hasWorkersAi) {
			list.push({
				name: "workers-ai",
				kind: "workers-ai",
				model: env.WORKERS_AI_MODEL || "@cf/meta/llama-3.1-8b-instruct",
			});
		}
	}
	return list;
}

/** Errors worth trying the next provider for (quota, overload, timeouts, auth/config). */
function shouldFallBack(status: number): boolean {
	return status === 429 || status >= 500 || status === 401 || status === 403 || status === 404 || status === 400;
}

async function callOpenAiCompatible(
	p: ProviderConfig,
	messages: ChatMessage[],
	opts: ChatOptions,
	timeoutMs: number,
): Promise<{ text: string; status: number }> {
	const f = opts.fetchImpl ?? fetch;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await f(`${p.baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${p.apiKey}`,
			},
			body: JSON.stringify({
				model: p.model,
				messages,
				max_tokens: opts.maxTokens ?? 1500,
				temperature: opts.temperature ?? 0.5,
			}),
			signal: controller.signal,
		});
		if (!res.ok) return { text: "", status: res.status };
		const data = (await res.json()) as {
			choices?: Array<{ message?: { content?: string } }>;
		};
		const text = data.choices?.[0]?.message?.content?.trim() ?? "";
		return { text, status: text ? 200 : 502 };
	} finally {
		clearTimeout(timer);
	}
}

async function callWorkersAi(p: ProviderConfig, messages: ChatMessage[], opts: ChatOptions): Promise<string> {
	if (!opts.ai) throw new Error("Workers AI binding missing");
	const out = (await opts.ai.run(p.model, { messages, max_tokens: opts.maxTokens ?? 1500 })) as {
		response?: string;
	};
	return (out?.response ?? "").trim();
}

export async function chatWithFallback(
	providers: ProviderConfig[],
	messages: ChatMessage[],
	opts: ChatOptions = {},
): Promise<ChatResult> {
	const attempts: Attempt[] = [];
	const started = Date.now();
	const budget = opts.budgetMs ?? 26000;
	const secrets = providers.map((p) => p.apiKey);
	for (const p of providers) {
		const remaining = budget - (Date.now() - started);
		if (remaining < 1500) {
			attempts.push({ provider: p.name, ok: false, error: "skipped: time budget exhausted" });
			continue;
		}
		const timeoutMs = Math.min(opts.timeoutMs ?? 20000, remaining);
		try {
			if (p.kind === "workers-ai") {
				const text = await callWorkersAi(p, messages, opts);
				if (text) {
					attempts.push({ provider: p.name, ok: true, status: 200 });
					return { text, provider: p.name, attempts };
				}
				attempts.push({ provider: p.name, ok: false, error: "empty response" });
				continue;
			}
			const { text, status } = await callOpenAiCompatible(p, messages, opts, timeoutMs);
			if (status === 200 && text) {
				attempts.push({ provider: p.name, ok: true, status });
				return { text, provider: p.name, attempts };
			}
			attempts.push({ provider: p.name, ok: false, status });
			if (!shouldFallBack(status)) break;
		} catch (err) {
			const msg = err instanceof Error ? (err.name === "AbortError" ? "timeout" : err.message) : String(err);
			attempts.push({ provider: p.name, ok: false, error: redact(msg, secrets).slice(0, 200) });
		}
	}
	throw new AllProvidersFailedError(attempts);
}
