/** Telegram command handlers. Replies are plain text; Arabic by default with English where useful. */
import { AGENTS, COMMAND_TO_AGENT } from "../agents/registry";
import { buildProviders } from "../ai/provider";
import * as store from "../db/store";
import type { BotEnv } from "./env";
import { runAgent } from "./agent-runner";
import { hashText } from "./util";

export const HELP_TEXT = [
	"الأوامر / Commands:",
	"/start - بداية",
	"/agents - قائمة الوكلاء وحالتهم",
	"/job <طلبك> - وظائف بالخارج وتأشيرات",
	"/research <سؤال> - بحث وتحقق",
	"/business <طلبك> - فرص دخل وعملاء",
	"/email <طلبك> - كتابة إيميل (ما يتبعثش وحدو)",
	"/content <طلبك> - أفكار فيديو ومحتوى",
	"/tasks - آخر المهام",
	"/memory - الذاكرة | /memory add <نص> | /memory del <رقم>",
	"/status - حالة النظام",
	"/help - المساعدة",
	"",
	"أي رسالة بلا أمر يجاوب عليها المشرف (Supervisor).",
].join("\n");

const USAGE: Record<string, string> = {
	job: "مثال: /job وظائف reception في كرواتيا مع رعاية التأشيرة",
	research: "مثال: /research شروط فيزا AEWV في نيوزيلندا",
	business: "مثال: /business كيفاش نجيب كليان جداد لحانوت اللباس",
	email: "مثال: /email اكتب رد مؤدب لـ Troy يقول ما يعطيش sponsorship",
	content: "مثال: /content 5 أفكار فيديو لعرض قفطان جديد",
};

export interface CommandContext {
	env: BotEnv;
	updateId: number;
	fetchImpl?: typeof fetch;
}

function fmtTime(ms: number | null): string {
	return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "-";
}

export async function handleCommand(cmd: string, args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	switch (cmd) {
		case "start":
			return `مرحبا سيف. أنا نظام الوكلاء تاعك.\n\n${HELP_TEXT}`;
		case "help":
			return HELP_TEXT;
		case "agents": {
			const states = await store.listAgentStates(env.DB);
			const byId = new Map(states.map((s) => [s.agent, s]));
			return Object.values(AGENTS)
				.map((a) => {
					const s = byId.get(a.id);
					const cmdLabel = a.command ? `/${a.command}` : a.id === "supervisor" ? "(رسالة عادية)" : "(داخلي)";
					const state = s ? `${s.status}, runs ${s.runs}, fails ${s.failures}` : "ما خدمش بعد";
					return `${a.nameAr} / ${a.nameEn} ${cmdLabel}\n  ${a.descriptionAr}\n  الحالة: ${state}`;
				})
				.join("\n\n");
		}
		case "status": {
			const providers = buildProviders(env, Boolean(env.AI)).map((p) => `${p.name} (${p.model})`);
			const usage = await store.providerUsageToday(env.DB);
			const counts = await store.taskCounts(env.DB);
			const usageLines = usage.length
				? usage.map((u) => `  ${u.provider}: ok ${u.ok}, failed ${u.failed}, last ${u.last_status ?? "-"}`).join("\n")
				: "  ما كاين حتى استعمال اليوم";
			return [
				"حالة النظام:",
				`مزودي AI (بالترتيب): ${providers.length ? providers.join(" > ") : "ما كاين حتى واحد. زيد GEMINI_API_KEY ولا GROQ_API_KEY"}`,
				"استعمال اليوم:",
				usageLines,
				`المهام: done ${counts.done ?? 0}, failed ${counts.failed ?? 0}, running ${counts.running ?? 0}, queued ${counts.queued ?? 0}`,
				"قاعدة البيانات: تخدم",
			].join("\n");
		}
		case "tasks": {
			const tasks = await store.listTasks(env.DB, 10);
			if (!tasks.length) return "ما كاين حتى مهمة بعد.";
			return tasks
				.map((t) => `#${t.id} [${t.status}] ${t.agent}: ${t.input.slice(0, 60)}${t.input.length > 60 ? "..." : ""} (${fmtTime(t.updated_at)})`)
				.join("\n");
		}
		case "memory": {
			const [sub, ...rest] = args.split(/\s+/);
			const text = rest.join(" ").trim();
			if (sub === "add" || sub === "زيد") {
				if (!text) return "اكتب النص من بعد: /memory add ...";
				const id = await store.addMemory(env.DB, text.slice(0, 1000));
				return `تحفظت (#${id}).`;
			}
			if (sub === "del" || sub === "نحي") {
				const id = Number(text);
				if (!Number.isInteger(id) || id <= 0) return "اكتب رقم الذكرى: /memory del 3";
				return (await store.deleteMemory(env.DB, id)) ? `تنحات #${id}.` : `ما لقيتش #${id}.`;
			}
			const items = await store.listMemory(env.DB, 30);
			if (!items.length) return "الذاكرة فارغة. زيد بـ: /memory add <نص>";
			return "الذاكرة:\n" + items.map((m) => `#${m.id} ${m.content}`).join("\n");
		}
		default: {
			const agentId = COMMAND_TO_AGENT[cmd];
			if (!agentId) return `ما نعرفش هذا الأمر: /${cmd}\n\n${HELP_TEXT}`;
			if (!args) return USAGE[cmd] ?? HELP_TEXT;
			return runTask(agentId, args, ctx);
		}
	}
}

/** Run an agent as a tracked task with de-duplication of identical requests (10-minute window). */
export async function runTask(agentId: keyof typeof AGENTS, input: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const bucket = Math.floor(Date.now() / (10 * 60 * 1000));
	const key = `${agentId}:${hashText(input.toLowerCase())}:${bucket}`;
	const { task, existing } = await store.createTask(env.DB, agentId, input, key);
	if (existing) {
		if (task.status === "done" && task.result) return `(نفس الطلب تدار قبل شوية، هذي النتيجة #${task.id})\n\n${task.result}`;
		return `نفس الطلب راهو يتخدم (#${task.id}). شوف /tasks من بعد دقيقة.`;
	}
	await store.updateTask(env.DB, task.id, { status: "running" });
	try {
		const res = await runAgent(env, agentId, input, { withHistory: agentId === "supervisor", fetchImpl: ctx.fetchImpl });
		await store.updateTask(env.DB, task.id, { status: "done", result: res.text, provider: res.provider });
		return res.text;
	} catch (err) {
		await store.updateTask(env.DB, task.id, { status: "failed", error: err instanceof Error ? err.message.slice(0, 300) : "error" });
		return "ما قدرتش نكمل: كل مزودي AI ما جاوبوش (ولا ما كاين حتى مفتاح). عاود من بعد شوية، ولا شوف /status.";
	}
}
