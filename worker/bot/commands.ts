/** Telegram command handlers. Replies are plain text; Arabic by default with English where useful. */
import { AGENTS, COMMAND_TO_AGENT } from "../agents/registry";
import { providerStates, dailyCap, orderForTier } from "../ai/router";
import { sentToday as outboxSentToday } from "../db/outbox";
import { SPECIALISTS } from "../agents/specialists";
import { configHealth } from "../db/config";
import { recentAudit } from "../security/audit";
import { buildProviders } from "../ai/provider";
import * as store from "../db/store";
import type { BotEnv } from "./env";
import { runAgent } from "./agent-runner";
import { hashText } from "./util";
import * as jobs from "../db/jobs";
import { addContacted, deleteContacted, listContacted } from "../db/contacted";
import { runAgentTooled } from "../agents/tooled";
import { searchProviders } from "../tools/web";
import { composeEmail, outboxCommand, type Reply } from "../email/flow";
import { listCvs } from "../db/outbox";
import { allMcpServers, clientFor, maskUrl } from "../tools/mcp";
import { runSelfTest, formatSelfTest } from "./selftest";

export type CommandReply = string | Reply;

export const HELP_TEXT = [
	"الأوامر / Commands:",
	"/start - بداية",
	"/agents - قائمة الوكلاء وحالتهم",
	"/job <طلبك> - وظائف بالخارج وتأشيرات",
	"/research <سؤال> - بحث وتحقق",
	"/business <طلبك> - فرص دخل وعملاء",
	"/email <طلبك> - كتابة إيميل (ما يتبعثش وحدو)",
	"/content <طلبك> - أفكار فيديو ومحتوى",
	"/run <طلب كبير> - المشرف يقسمو على عدة وكلاء يخدمو في نفس الوقت، والمدقق يراجع",
	"/runs - المهام الكبيرة | /runs <رقم> - تفاصيل ونتيجة",
	"/resume <رقم> - كمّل مهمة حبست (الأجزاء اللي كملت ما تتعاودش)",
	"/cancel <رقم> - وقف مهمة",
	"/contacted - اللي راسلتهم | /contacted add <إيميلات ولا مواقع> | /contacted del <واحد>",
	"/compose <إيميل> <طلبك> - يكتب إيميل ويوريهولك، وما يتبعث حتى تضغط ابعث",
	"/outbox - الإيميلات وحالتها | /outbox <رقم> - افتح وحدة",
	"/cv - الـ CV المحفوظ (ابعث ملف PDF للبوت برك)",
	"/mcp - أدوات خارجية | /mcp add <اسم> <رابط> | /mcp tools <اسم> | /mcp call <اسم> <أداة> {json}",
	"ابعث رسالة صوتية: نسمعها ونجاوب. ابعث صورة (مع سؤال ولا بلا): نقراها.",
	"/setkey <اسم> <مفتاح> - زيد مفتاح (gemini، groq، tavily، gmail، gmailpass). الرسالة تتمسح وحدها",
	"/tasks - آخر المهام",
	"/memory - الذاكرة | /memory add <نص> | /memory del <رقم>",
	"/status - حالة النظام والأمان",
	"/audit - آخر العمليات الخارجية (بلا مفاتيح)",
	"/models - الموديلات المجانية، الترتيب، والحالة",
	"/usage - الاستعمال تاع اليوم",
	"/selftest - فحص حقيقي للنظام (قاعدة البيانات، الموديلات، Zapier، Telegram)",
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
	chatId?: number;
	fetchImpl?: typeof fetch;
}

function fmtTime(ms: number | null): string {
	return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "-";
}

export async function handleCommand(cmd: string, args: string, ctx: CommandContext): Promise<CommandReply> {
	const { env } = ctx;
	switch (cmd) {
		case "start":
			return `مرحبا سيف. أنا نظام الوكلاء تاعك.\n\n${HELP_TEXT}`;
		case "help":
			return HELP_TEXT;
		case "agents": {
			const states = await store.listAgentStates(env.DB);
			const byId = new Map(states.map((s) => [s.agent, s]));
			const specialists = Object.values(SPECIALISTS)
				.map((a) => {
					const s = byId.get(`chat:${a.id}`);
					const state = s ? `${s.status}, runs ${s.runs}, fails ${s.failures}` : "ما خدمش بعد";
					return `${a.nameAr} / ${a.nameEn}\n  ${a.descAr}\n  الأدوات: ${a.tools.join(", ")}\n  الحالة: ${state}`;
				})
				.join("\n\n");
			const legacy = Object.values(AGENTS)
				.map((a) => {
					const s = byId.get(a.id);
					const cmdLabel = a.command ? `/${a.command}` : a.id === "supervisor" ? "(رسالة عادية)" : "(داخلي)";
					const state = s ? `${s.status}, runs ${s.runs}, fails ${s.failures}` : "ما خدمش بعد";
					return `${a.nameAr} / ${a.nameEn} ${cmdLabel}\n  ${a.descriptionAr}\n  الحالة: ${state}`;
				})
				.join("\n\n");
			return `الوكلاء في المحادثة العادية (المنسق يختار واحد حسب طلبك):\n\n${specialists}\n\nوكلاء المهام الكبيرة (/run) والأوامر:\n\n${legacy}`;
		}
		case "selftest":
			return formatSelfTest(await runSelfTest(env, { fetchImpl: ctx.fetchImpl }));
		case "status": {
			const providers = buildProviders(env, Boolean(env.AI)).map((p) => `${p.name} (${p.model})`);
			const usage = await store.providerUsageToday(env.DB);
			const counts = await store.taskCounts(env.DB);
			const jc = await jobs.jobCounts(env.DB);
			const usageLines = usage.length
				? usage.map((u) => `  ${u.provider}: ok ${u.ok}, failed ${u.failed}, last ${u.last_status ?? "-"}`).join("\n")
				: "  ما كاين حتى استعمال اليوم";
			return [
				"حالة النظام:",
				`مزودي AI (بالترتيب): ${providers.length ? providers.join(" > ") : "ما كاين حتى واحد. زيد GEMINI_API_KEY ولا GROQ_API_KEY"}`,
				"استعمال اليوم:",
				usageLines,
				`المهام: done ${counts.done ?? 0}, failed ${counts.failed ?? 0}, running ${counts.running ?? 0}, queued ${counts.queued ?? 0}`,
				`المهام الكبيرة (/run): done ${jc.done ?? 0}, partial ${jc.partial ?? 0}, failed ${jc.failed ?? 0}, running ${(jc.running ?? 0) + (jc.planning ?? 0) + (jc.verifying ?? 0) + (jc.queued ?? 0)}`,
				`Workflows: ${env.AGENT_WORKFLOW ? "مربوط" : "ماهوش مربوط"}`,
				`إرسال الإيميل: ${env.GMAIL_ADDRESS && env.GMAIL_APP_PASSWORD ? "مفعل" : "ماهوش مفعل"} | MCP: ${allMcpServers(env).length} خادم`,
				`البحث في الأنترنت: ${env.WEB_RESEARCH === "off" ? "مطفي" : searchProviders(env).join(" > ") || "ما كاين حتى مزود. زيد TAVILY_API_KEY ولا GEMINI_API_KEY"}`,
				"قاعدة البيانات: تخدم",
				await securityLine(env),
			].join("\n");
		}
		case "models": {
			const states = await providerStates(env.DB);
			const usage = new Map((await store.providerUsageToday(env.DB)).map((u) => [u.provider, u]));
			const all = buildProviders(env, Boolean(env.AI));
			if (!all.length) return "ما كاين حتى موديل. زيد مفتاح Gemini ولا Groq بـ /setkey.";
			const cap = dailyCap(env);
			const lines = all.map((p) => {
				const st = states.get(p.name);
				const u = usage.get(p.name);
				const cooling = st && st.cooldown_until > Date.now() ? `يرتاح ${Math.ceil((st.cooldown_until - Date.now()) / 1000)} ثانية (آخر خطأ ${st.last_error ?? "-"})` : "جاهز";
				const used = (u?.ok ?? 0) + (u?.failed ?? 0);
				return `${p.name}: ${p.model.split(",")[0]}\n  ${cooling} | اليوم ${used}${p.name === "workers-ai" ? "" : `/${cap}`} (نجح ${u?.ok ?? 0})`;
			});
			const order = (t: "light" | "heavy") => orderForTier(all, t, Boolean(env.AI_PROVIDER_ORDER)).map((p) => p.name).join(" > ");
			return [
				"الموديلات (كلهم بمفاتيح مجانية، والحدود تاعهم تتبدل من عند الشركات):",
				...lines,
				"",
				`رسائل قصيرة: ${order("light")}`,
				`طلبات ثقيلة (بحث، خطة، كود): ${order("heavy")}`,
				"كي موديل يعطي خطأ (حد، مفتاح غالط، عطب)، يرتاح شوية والبوت يستعمل اللي من بعدو.",
			].join("\n");
		}
		case "usage": {
			const usage = await store.providerUsageToday(env.DB);
			const counts = await store.taskCounts(env.DB);
			const jc = await jobs.jobCounts(env.DB);
			const sentToday = await outboxSentToday(env.DB);
			const ai = usage.reduce((n, u) => n + u.ok + u.failed, 0);
			return [
				`استعمال اليوم (${new Date().toISOString().slice(0, 10)} UTC):`,
				`طلبات AI: ${ai} (${usage.map((u) => `${u.provider} ${u.ok + u.failed}`).join("، ") || "والو"})`,
				`إيميلات تبعثو: ${sentToday}/${env.EMAIL_DAILY_LIMIT || 20}`,
				`المهام: done ${counts.done ?? 0}, failed ${counts.failed ?? 0} | المهام الكبيرة: ${Object.entries(jc).map(([k, v]) => `${k} ${v}`).join(", ") || "والو"}`,
				"حدود Cloudflare المجانية: 100,000 طلب في النهار، 3,000 خطوة Workflow في النهار، 40 اتصال خارجي في كل رسالة (البوت يوقف قبل الحد).",
				"ما كاين حتى خدمة مدفوعة مفعلة.",
			].join("\n");
		}
		case "audit": {
			const rows = await recentAudit(env.DB, 15);
			if (!rows.length) return "السجل فارغ.";
			return rows.map((r) => `#${r.id} ${fmtTime(r.ts)} ${r.action} ${r.target ?? ""} [${r.status}]${r.detail ? ` ${r.detail}` : ""}`).join("\n");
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
		case "run":
			return runCommand(args, ctx);
		case "contacted":
			return contactedCommand(args, ctx);
		case "compose":
			return composeEmail(env, args, ctx.fetchImpl);
		case "outbox":
			return outboxCommand(env, args);
		case "cv": {
			const cvs = await listCvs(env.DB);
			const list = cvs.length ? cvs.map((c) => `${c.lang}: ${c.filename} (${Math.round(c.size / 1024)} KB)`).join("\n") : "ما كاين حتى CV محفوظ.";
			return `${list}\n\nباش تحفظ ولا تبدل: ابعث ملف PDF للبوت برك. إذا اسم الملف فيه FR يتحفظ كـ CV فرنسي.`;
		}
		case "mcp":
			return mcpCommand(args, ctx);
		case "runs":
			return runsCommand(args, ctx);
		case "resume":
			return resumeCommand(args, ctx);
		case "cancel":
			return cancelCommand(args, ctx);
		default: {
			const agentId = COMMAND_TO_AGENT[cmd];
			if (!agentId) return `ما نعرفش هذا الأمر: /${cmd}\n\n${HELP_TEXT}`;
			if (!args) return USAGE[cmd] ?? HELP_TEXT;
			// Web agents search the internet: run them as a durable one-agent job (can take > 30s).
			if (AGENTS[agentId].web && env.AGENT_WORKFLOW && ctx.chatId != null && env.WEB_RESEARCH !== "off" && searchProviders(env).length) {
				return directWebJob(agentId, args, ctx);
			}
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
		const res =
			agentId === "supervisor"
				? await runAgent(env, agentId, input, { withHistory: true, fetchImpl: ctx.fetchImpl })
				: await runAgentTooled(env, agentId, input, { fetchImpl: ctx.fetchImpl });
		await store.updateTask(env.DB, task.id, { status: "done", result: res.text, provider: res.provider });
		return res.text;
	} catch (err) {
		await store.updateTask(env.DB, task.id, { status: "failed", error: err instanceof Error ? err.message.slice(0, 300) : "error" });
		return "ما قدرتش نكمل: كل مزودي AI ما جاوبوش (ولا ما كاين حتى مفتاح). عاود من بعد شوية، ولا شوف /status.";
	}
}

// ---------------- Phase 2: multi-agent jobs ----------------

const STATUS_AR: Record<string, string> = {
	queued: "في الانتظار",
	planning: "المشرف يخطط",
	running: "الوكلاء يخدمو",
	verifying: "المدقق يراجع",
	done: "كملت",
	partial: "كملت ناقصة",
	failed: "فشلت",
	cancelled: "توقفت",
};
const st = (s: string) => STATUS_AR[s] ?? s;
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "..." : s);

function parseId(args: string): number | null {
	const id = Number(args.trim().replace(/^#/, ""));
	return Number.isInteger(id) && id > 0 ? id : null;
}

/** Start (or restart) the durable Workflow for a job. */
export async function startJobWorkflow(env: BotEnv, jobId: number): Promise<string> {
	if (!env.AGENT_WORKFLOW) return "الـ Workflow ماهوش مربوط (AGENT_WORKFLOW). شوف README.ar.md";
	const runs = await jobs.incrementRuns(env.DB, jobId);
	const instanceId = `job-${jobId}-${runs}-${Date.now().toString(36)}`;
	try {
		const inst = await env.AGENT_WORKFLOW.create({ id: instanceId, params: { jobId } });
		await jobs.updateJob(env.DB, jobId, { workflow_id: inst.id });
	} catch (err) {
		await jobs.updateJob(env.DB, jobId, { status: "failed", error: `workflow start: ${err instanceof Error ? err.message.slice(0, 200) : "error"}` });
		return `ما قدرتش نبدا المهمة #${jobId} (Workflows). عاود بـ /resume ${jobId} من بعد شوية.`;
	}
	return [
		`بديت المهمة #${jobId}.`,
		"المشرف يقسمها على الوكلاء ويخدمو في نفس الوقت، ومن بعد المدقق يراجع ويجمع.",
		"نبعثلك الخطة والنتيجة هنا (ممكن تاخذ دقيقة ولا زوج).",
		`تابع: /runs ${jobId}   وقف: /cancel ${jobId}`,
	].join("\n");
}

async function runCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	if (!args) return "مثال: /run لقالي وظائف reception في كرواتيا، اكتبلي إيميل تقديم بالإنجليزية، وعطيني 3 أفكار فيديو للحانوت";
	if (!env.AGENT_WORKFLOW) return "الـ Workflow ماهوش مربوط (AGENT_WORKFLOW). شوف README.ar.md";
	if (ctx.chatId == null) return "ما لقيتش رقم المحادثة.";
	const { job, existing } = await jobs.createJob(env.DB, ctx.chatId, args.slice(0, 4000));
	if (existing) return `نفس الطلب راهو مسجل (#${job.id}، ${st(job.status)}). شوف /runs ${job.id}`;
	return startJobWorkflow(env, job.id);
}

async function runsCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const id = parseId(args);
	if (args && !id) return "اكتب رقم المهمة: /runs 3";
	if (!id) {
		const list = await jobs.listJobs(env.DB, 8);
		if (!list.length) return "ما كاين حتى مهمة كبيرة بعد. جرب: /run <طلبك>";
		return list.map((j) => `#${j.id} [${st(j.status)}] ${j.done}/${j.total}: ${short(j.request, 60)}`).join("\n");
	}
	const job = await jobs.getJob(env.DB, id);
	if (!job) return `ما لقيتش المهمة #${id}.`;
	const subs = await jobs.listSubtasks(env.DB, id);
	const lines = [`المهمة #${id}: ${st(job.status)}`, `الطلب: ${short(job.request, 300)}`];
	if (subs.length) {
		lines.push("الأجزاء:");
		for (const s of subs) {
			const name = AGENTS[s.agent as keyof typeof AGENTS]?.nameAr ?? s.agent;
			lines.push(`${s.idx + 1}) [${s.status}] ${name}: ${short(s.input, 100)}${s.status === "failed" && s.error ? ` (${short(s.error, 80)})` : ""}`);
		}
	}
	if (job.final) lines.push("", "النتيجة:", job.final);
	else if (job.status === "failed" || job.status === "partial") lines.push("", `كمّلها بـ /resume ${id}`);
	return lines.join("\n");
}

async function isWorkflowAlive(env: BotEnv, workflowId: string | null): Promise<boolean> {
	if (!workflowId || !env.AGENT_WORKFLOW) return false;
	try {
		const s = await (await env.AGENT_WORKFLOW.get(workflowId)).status();
		return ["queued", "running", "waiting", "waitingForPause", "paused"].includes(s.status);
	} catch {
		return false;
	}
}

async function resumeCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const id = parseId(args);
	if (!id) return "اكتب رقم المهمة: /resume 3";
	const job = await jobs.getJob(env.DB, id);
	if (!job) return `ما لقيتش المهمة #${id}.`;
	if (job.status === "done") return `المهمة #${id} كملت. النتيجة: /runs ${id}`;
	if (await isWorkflowAlive(env, job.workflow_id)) return `المهمة #${id} راهي تخدم دروك (${st(job.status)}). استنى شوية.`;
	await jobs.resetForResume(env.DB, id);
	const reply = await startJobWorkflow(env, id);
	return `نكمّل المهمة #${id}. الأجزاء اللي كملت ما تتعاودش.\n${reply}`;
}

async function cancelCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const id = parseId(args);
	if (!id) return "اكتب رقم المهمة: /cancel 3";
	const job = await jobs.getJob(env.DB, id);
	if (!job) return `ما لقيتش المهمة #${id}.`;
	if (jobs.FINISHED.includes(job.status)) return `المهمة #${id} ${st(job.status)} من قبل.`;
	await jobs.updateJob(env.DB, id, { status: "cancelled" });
	if (job.workflow_id && env.AGENT_WORKFLOW) {
		try {
			await (await env.AGENT_WORKFLOW.get(job.workflow_id)).terminate();
		} catch {
			// already finished or not found: the D1 status stops it anyway
		}
	}
	return `توقفت المهمة #${id}. تقدر تكملها من بعد بـ /resume ${id}`;
}

// ---------------- Phase 3: web research ----------------

async function directWebJob(agentId: keyof typeof AGENTS, args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const input = args.slice(0, 4000);
	const { job, existing } = await jobs.createJob(env.DB, ctx.chatId!, input, { mode: "direct", dedupeBasis: `${agentId}:${input}` });
	if (existing) {
		if (job.final) return `(نفس الطلب تدار قبل شوية، هذي النتيجة #${job.id})\n\n${job.final}`;
		return `نفس الطلب راهو يتخدم (#${job.id}). النتيجة تجيك هنا.`;
	}
	await jobs.insertSubtasks(env.DB, job.id, [{ agent: agentId, task: input }]);
	await jobs.updateJob(env.DB, job.id, { status: "running", plan: JSON.stringify({ direct: agentId }) });
	const reply = await startJobWorkflow(env, job.id);
	if (!reply.startsWith("بديت")) return reply;
	return `${AGENTS[agentId].nameAr} راهو يبحث في الأنترنت ويقرا الصفحات (#${job.id}). النتيجة مع المصادر تجيك هنا خلال دقيقة تقريبا.`;
}

async function contactedCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const [sub, ...rest] = args.split(/\s+/);
	const text = rest.join(" ").trim();
	if (sub === "add" || sub === "زيد") {
		const items = text.split(/[\s,;]+/).filter(Boolean);
		if (!items.length) return "مثال: /contacted add jobs@hotel.hr hotel2.com";
		const n = await addContacted(env.DB, items);
		return n ? `تزادو ${n}. الوكلاء ما يقترحوهمش مرة أخرى.` : "ما فهمتش: اكتب إيميلات ولا أسماء مواقع (مثلا hotel.hr).";
	}
	if (sub === "del" || sub === "نحي") {
		if (!text) return "مثال: /contacted del jobs@hotel.hr";
		return (await deleteContacted(env.DB, text)) ? "تنحى." : "ما لقيتوش.";
	}
	const list = await listContacted(env.DB, 100);
	if (!list.length) return "القائمة فارغة. زيد اللي راسلتهم بـ: /contacted add <إيميلات ولا مواقع>";
	return `اللي راسلتهم (${list.length}${list.length === 100 ? "+" : ""}):\n` + list.join("\n");
}

// ---------------- Phase 4: MCP ----------------

async function mcpCommand(args: string, ctx: CommandContext): Promise<string> {
	const { env } = ctx;
	const servers = allMcpServers(env);
	const [sub, name, tool, ...rest] = args.trim().split(/\s+/);
	if (!sub) {
		if (!servers.length) return "ما كاين حتى خادم MCP. زيد واحد: /mcp add zapier الرابط";
		return (
			servers.map((s) => `${s.name}: ${maskUrl(s.url)}${s.allow ? ` (مسموح: ${s.allow.join(", ")})` : ""}`).join("\n") +
			"\n\nالأدوات: /mcp tools اسم | تشغيل: /mcp call اسم أداة {json} | نحي: /mcp del اسم"
		);
	}
	const cfg = servers.find((s) => s.name === (name ?? "").toLowerCase());
	if (!cfg) return `ما لقيتش الخادم "${name ?? ""}". شوف /mcp`;
	const client = clientFor(env as unknown as Record<string, unknown>, cfg, ctx.fetchImpl);
	try {
		await client.initialize();
		if (sub === "tools") {
			const tools = await client.listTools();
			if (!tools.length) return "الخادم ما عندو حتى أداة.";
			return tools
				.slice(0, 40)
				.map((t) => `- ${t.name}${cfg.allow && !cfg.allow.includes(t.name) ? " (ممنوعة)" : ""}: ${(t.description ?? "").slice(0, 90)}`)
				.join("\n");
		}
		if (sub === "call") {
			if (!tool) return "مثال: /mcp call zapier gmail_find_email {\"query\":\"from:troy\"}";
			if (cfg.allow && !cfg.allow.includes(tool)) return `الأداة ${tool} ماهيش في القائمة المسموحة لـ ${cfg.name}.`;
			let toolArgs: Record<string, unknown> = {};
			const raw = rest.join(" ").trim();
			if (raw) {
				try {
					const parsed = JSON.parse(raw) as unknown;
					if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("x");
					toolArgs = parsed as Record<string, unknown>;
				} catch {
					return "الـ arguments لازم يكونو JSON object. مثال: {\"query\":\"jobs\"}";
				}
			}
			const out = await client.callTool(tool, toolArgs);
			return `نتيجة ${cfg.name}/${tool}:\n${out.slice(0, 3500)}`;
		}
		return "استعمل: /mcp ولا /mcp tools <اسم> ولا /mcp call <اسم> <أداة> {json}";
	} catch (err) {
		return `MCP (${cfg.name}) ما خدمش: ${err instanceof Error ? err.message.slice(0, 200) : "خطأ"}`;
	}
}

/** Security status for /status: names only, never values. */
export async function securityLine(env: BotEnv): Promise<string> {
	const h = await configHealth(env.DB, env.MASTER_KEY);
	const lines = [`الأمان: تشفير المفاتيح ${h.masterKey ? "مفعل" : "ماهوش مفعل (زيد MASTER_KEY: افتح /setup?masterkey=1)"}`];
	if (h.masterKey) lines.push(`  مشفرين: ${h.encrypted}${h.plain.length ? ` | يتشفرو في الرسالة الجاية: ${h.plain.join(", ")}` : ""}`);
	else if (h.plain.length) lines.push(`  محفوظين بلا تشفير: ${h.plain.join(", ")}`);
	if (h.unreadable.length) lines.push(`  ما نقدرش نقراهم (MASTER_KEY تبدل؟): ${h.unreadable.join(", ")}`);
	return lines.join("\n");
}
