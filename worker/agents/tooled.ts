/**
 * Runs an agent with its tools. Web agents (job, research, business) first gather live evidence,
 * then answer from it; the answer is checked by enforceGrounding() and the sources are appended.
 */
import { AGENTS, type AgentId } from "./registry";
import { runAgent } from "../bot/agent-runner";
import type { BotEnv } from "../bot/env";
import { listContacted } from "../db/contacted";
import { listMemory } from "../db/store";
import { buildEvidenceBlock, emailsIn, enforceGrounding, formatSources, gatherEvidence, toRefs, type SourceRef } from "../tools/research";

export interface TooledResult {
	text: string;
	provider: string;
	sources: SourceRef[];
	web: "used" | "off" | "no-provider" | "no-results";
}

export const NO_WEB_NOTE = "(هذي المرة بلا بحث في الأنترنت: ما كاين حتى مفتاح بحث. زيد TAVILY_API_KEY ولا GEMINI_API_KEY في Cloudflare.)";
export const NO_RESULTS_NOTE = "(البحث في الأنترنت ما جاب حتى نتيجة. الجواب من معرفة النموذج برك، تحقق منو.)";

export async function runAgentTooled(
	env: BotEnv,
	agentId: AgentId,
	input: string,
	opts: { fetchImpl?: typeof fetch; task?: string; sourceStart?: number } = {},
): Promise<TooledResult> {
	const agent = AGENTS[agentId];
	const contacted = await listContacted(env.DB);
	const memoryEmails = (await listMemory(env.DB, 50)).flatMap((m) => emailsIn(m.content));
	const allowEmails = [...emailsIn(input), ...memoryEmails, ...(env.OWNER_EMAIL ? [env.OWNER_EMAIL] : [])];
	const webOn = agent.web && env.WEB_RESEARCH !== "off";

	let web: TooledResult["web"] = "off";
	let sources: SourceRef[] = [];
	let prompt = input;
	if (webOn) {
		const ev = await gatherEvidence(env, opts.task ?? input, { fetchImpl: opts.fetchImpl, start: opts.sourceStart ?? 1 });
		web = ev.status === "ok" ? "used" : ev.status;
		if (ev.status === "ok") {
			sources = toRefs(ev.sources);
			prompt = `${input}\n\n${buildEvidenceBlock(ev, contacted)}`;
		} else {
			prompt = `${input}\n\n(No live web results are available for this answer. Do not give any email addresses or links; tell the user where to check.)`;
		}
	} else if (contacted.length && agentId === "email") {
		prompt = `${input}\n\n(The user already contacted: ${contacted.slice(0, 100).join(", ")})`;
	}

	const res = await runAgent(env, agentId, prompt, { fetchImpl: opts.fetchImpl });
	const g = enforceGrounding(res.text, sources, { contacted, allowEmails, checkLinks: web === "used" });
	let text = g.text;
	if (g.removedEmails.length) text += `\n\n(حذفت ${g.removedEmails.length} إيميل ما لقيتهمش مكتوبين في المصادر.)`;
	if (web === "used") text += formatSources(sources);
	else if (web === "no-provider") text += `\n\n${NO_WEB_NOTE}`;
	else if (web === "no-results") text += `\n\n${NO_RESULTS_NOTE}`;
	return { text, provider: res.provider, sources, web };
}
