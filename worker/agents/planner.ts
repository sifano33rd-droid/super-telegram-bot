/** Supervisor planning: split a big request into independent sub-tasks for specialist agents. */
import type { AgentId } from "./registry";

export const PLANNABLE: AgentId[] = ["job", "research", "business", "email", "content"];
export const MAX_SUBTASKS = 4;
const MAX_TASK_CHARS = 1500;

export interface PlannedSubtask {
	agent: AgentId;
	task: string;
}

export interface Plan {
	subtasks: PlannedSubtask[];
	/** true when the model output could not be used and a single-agent plan was built instead. */
	fallback: boolean;
}

export const PLANNER_SYSTEM = `You are the PLANNER (Supervisor) of a personal multi-agent assistant.
Split the user's request into 1 to ${MAX_SUBTASKS} independent sub-tasks that specialist agents will run IN PARALLEL.
Agents:
- job: jobs abroad, work contracts, employer visa sponsorship
- research: research, facts, rules, comparisons
- business: income ideas, clients, small business
- email: write emails or replies (it never sends)
- content: video and marketing content ideas
Rules:
- Use as few sub-tasks as possible. A simple request is 1 sub-task.
- Sub-tasks run at the same time and cannot see each other's results. If one part needs another part's output, merge them into ONE sub-task.
- Each sub-task must be self-contained: include every detail from the request it needs (country, job type, language, limits).
- Write each sub-task in the same language as the user's request.
- Reply with JSON only, no other text, exactly like:
{"subtasks":[{"agent":"job","task":"..."},{"agent":"content","task":"..."}]}`;

function extractJson(text: string): unknown {
	if (!text) return null;
	const cleaned = text.replace(/```(?:json)?/gi, "").trim();
	const start = cleaned.search(/[[{]/);
	if (start < 0) return null;
	for (let end = cleaned.length; end > start; end--) {
		const ch = cleaned[end - 1];
		if (ch !== "}" && ch !== "]") continue;
		try {
			return JSON.parse(cleaned.slice(start, end));
		} catch {
			// try a shorter slice
		}
	}
	return null;
}

const KEYWORDS: Array<[AgentId, RegExp]> = [
	["email", /e-?mail|إيميل|ايميل|رسالة|courriel|lettre/i],
	["job", /job|visa|work|emploi|travail|وظيف|خدمة|عمل|تأشير|فيزا|كونترا|contrat/i],
	["content", /video|vidéo|tiktok|reels|content|محتوى|فيديو|منشور|بوست/i],
	["business", /business|client|income|vente|مشروع|كليان|زبائن|دخل|بيع|تجار/i],
];

export function guessAgent(request: string): AgentId {
	for (const [agent, re] of KEYWORDS) if (re.test(request)) return agent;
	return "research";
}

/** Validate the planner's output. Never throws: falls back to one sub-task with the whole request. */
export function parsePlan(text: string, request: string): Plan {
	const obj = extractJson(text) as { subtasks?: unknown } | unknown[] | null;
	const raw = Array.isArray(obj) ? obj : Array.isArray((obj as { subtasks?: unknown })?.subtasks) ? ((obj as { subtasks: unknown[] }).subtasks) : null;
	const out: PlannedSubtask[] = [];
	const seen = new Set<string>();
	if (raw) {
		for (const item of raw) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const agent = String(rec.agent ?? "").trim().toLowerCase() as AgentId;
			const task = String(rec.task ?? rec.input ?? "").trim();
			if (!PLANNABLE.includes(agent) || task.length < 3) continue;
			const key = `${agent}|${task.toLowerCase()}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ agent, task: task.slice(0, MAX_TASK_CHARS) });
			if (out.length >= MAX_SUBTASKS) break;
		}
	}
	if (out.length) return { subtasks: out, fallback: false };
	return { subtasks: [{ agent: guessAgent(request), task: request.slice(0, MAX_TASK_CHARS) }], fallback: true };
}
