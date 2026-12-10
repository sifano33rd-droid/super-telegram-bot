/** Runs one agent: builds the prompt (instructions + memory + history), calls the AI with fallback, records state. */
import { AGENTS, type AgentId } from "../agents/registry";
import { routeProviders, recordOutcomes } from "../ai/router";
import { buildProviders, chatWithFallback, AllProvidersFailedError, type ChatMessage } from "../ai/provider";
import type { BotEnv } from "./env";
import * as store from "../db/store";

export interface AgentRunResult {
	text: string;
	provider: string;
}

export async function runAgent(
	env: BotEnv,
	agentId: AgentId,
	userText: string,
	opts: { withHistory?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<AgentRunResult> {
	const agent = AGENTS[agentId];
	const memories = await store.listMemory(env.DB, 30);
	const memoryBlock = memories.length
		? "Saved facts about the user (from /memory):\n" + memories.map((m) => `- ${m.content}`).join("\n")
		: "No saved facts yet.";
	const messages: ChatMessage[] = [
		{
			role: "system",
			content: `${agent.instructions}\n\nToday is ${new Date().toISOString().slice(0, 10)}.\n\n${memoryBlock}`,
		},
	];
	if (opts.withHistory) {
		const history = await store.recentMessages(env.DB, 10);
		for (const h of history) messages.push({ role: h.role, content: h.content });
	}
	messages.push({ role: "user", content: userText });

	const providers = buildProviders(env, Boolean(env.AI));
	if (!providers.length) {
		throw new AllProvidersFailedError([{ provider: "none", ok: false, error: "no AI provider configured" }]);
	}
	await store.setAgentState(env.DB, agentId, "running");
	try {
		const res = await chatWithFallback(providers, messages, {
			fetchImpl: opts.fetchImpl,
			ai: env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> } | undefined,
			maxTokens: agent.maxTokens,
		});
		await store.logProviderAttempts(env.DB, res.attempts);
		await store.setAgentState(env.DB, agentId, "idle");
		return { text: res.text, provider: res.provider };
	} catch (err) {
		if (err instanceof AllProvidersFailedError) await store.logProviderAttempts(env.DB, err.attempts);
		await store.setAgentState(env.DB, agentId, "error", err instanceof Error ? err.message.slice(0, 200) : "error");
		throw err;
	}
}

/** One direct model call with a custom system prompt (used by the Supervisor planner). */
export async function callModel(
	env: BotEnv,
	system: string,
	user: string,
	opts: { maxTokens?: number; temperature?: number; fetchImpl?: typeof fetch } = {},
): Promise<AgentRunResult> {
	const providers = await routeProviders(env, "heavy");
	if (!providers.length) {
		throw new AllProvidersFailedError([{ provider: "none", ok: false, error: "no AI provider configured" }]);
	}
	try {
		const res = await chatWithFallback(
			providers,
			[
				{ role: "system", content: system },
				{ role: "user", content: user },
			],
			{
				fetchImpl: opts.fetchImpl,
				ai: env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> } | undefined,
				maxTokens: opts.maxTokens,
				temperature: opts.temperature,
			},
		);
		await store.logProviderAttempts(env.DB, res.attempts);
		await recordOutcomes(env.DB, res.attempts);
		return { text: res.text, provider: res.provider };
	} catch (err) {
		if (err instanceof AllProvidersFailedError) await store.logProviderAttempts(env.DB, err.attempts);
		throw err;
	}
}
