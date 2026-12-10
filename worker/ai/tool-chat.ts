/**
 * Chat completion with function calling (OpenAI-compatible: Gemini, Groq, custom).
 * Falls back to the next provider on quota / server errors. Workers AI is not used here.
 */
import { redact } from "../bot/util";
import { AllProvidersFailedError, type Attempt, type ProviderConfig } from "./provider";

export interface ToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
	[k: string]: unknown;
}

export type ToolMessage =
	| { role: "system" | "user"; content: string }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };

export interface ToolSpec {
	type: "function";
	function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ToolChatResult {
	content: string;
	toolCalls: ToolCall[];
	provider: string;
	attempts: Attempt[];
}

export function toolCapable(providers: ProviderConfig[]): ProviderConfig[] {
	return providers.filter((p) => p.kind === "openai");
}

export async function chatWithTools(
	providers: ProviderConfig[],
	messages: ToolMessage[],
	tools: ToolSpec[],
	opts: { fetchImpl?: typeof fetch; timeoutMs: number; maxTokens?: number; retryWithinMs?: number },
): Promise<ToolChatResult> {
	const f = opts.fetchImpl ?? fetch;
	const attempts: Attempt[] = [];
	const secrets = providers.map((p) => p.apiKey);
	const deadline = Date.now() + (opts.retryWithinMs ?? 0);
	const queue = toolCapable(providers).map((p) => ({ p, tries: 0 }));
	while (queue.length) {
		const item = queue.shift()!;
		const p = item.p;
		item.tries++;
		const c = new AbortController();
		const timer = setTimeout(() => c.abort(), opts.timeoutMs);
		try {
			const res = await f(`${p.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${p.apiKey}` },
				body: JSON.stringify({
					model: p.model,
					messages,
					...(tools.length ? { tools, tool_choice: "auto" } : {}),
					max_tokens: opts.maxTokens ?? 1500,
					temperature: 0.4,
				}),
				signal: c.signal,
			});
			if (!res.ok) {
				attempts.push({ provider: p.name, ok: false, status: res.status });
				// Exponential backoff, at most one retry per provider, only if there is time left.
				if ((res.status === 429 || res.status === 503) && item.tries < 2) {
					const wait = Math.min(1000 * 2 ** (item.tries - 1), 3000);
					if (Date.now() + wait + opts.timeoutMs < deadline) {
						await new Promise((r) => setTimeout(r, wait));
						queue.unshift(item);
					}
				}
				continue;
			}
			const data = (await res.json()) as { choices?: Array<{ message?: { content?: string | null; tool_calls?: ToolCall[] } }> };
			const m = data.choices?.[0]?.message;
			const toolCalls = (m?.tool_calls ?? []).map((tc, i) => ({ ...tc, id: tc.id || `call_${Date.now()}_${i}`, type: "function" as const }));
			const content = (m?.content ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
			if (!toolCalls.length && !content) {
				attempts.push({ provider: p.name, ok: false, status: 502, error: "empty" });
				continue;
			}
			attempts.push({ provider: p.name, ok: true, status: 200 });
			return { content, toolCalls, provider: p.name, attempts };
		} catch (err) {
			const msg = err instanceof Error ? (err.name === "AbortError" ? "timeout" : err.message) : String(err);
			attempts.push({ provider: p.name, ok: false, error: redact(msg, secrets).slice(0, 200) });
		} finally {
			clearTimeout(timer);
		}
	}
	throw new AllProvidersFailedError(attempts);
}
