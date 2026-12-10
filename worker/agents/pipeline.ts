/**
 * Phase 2 job pipeline: plan -> run sub-tasks in parallel -> verify and combine -> send.
 * It is written against a tiny StepRunner so the same code runs inside a Cloudflare Workflow
 * (durable, retried, resumable) and in unit tests. Every step is idempotent: it checks D1 first,
 * so a replayed or resumed run reuses finished work instead of calling the AI again.
 */
import { AGENTS, type AgentId } from "./registry";
import { parsePlan, PLANNER_SYSTEM, type PlannedSubtask } from "./planner";
import { callModel, runAgent } from "../bot/agent-runner";
import { runAgentTooled } from "./tooled";
import { listContacted } from "../db/contacted";
import { emailsIn, enforceGrounding, formatSources, type SourceRef } from "../tools/research";
import * as jobs from "../db/jobs";
import { sendText } from "../bot/telegram";
import type { BotEnv } from "../bot/env";
import { ensureSchema } from "../db/schema";

export type StepRunner = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

export interface PipelineDeps {
	fetchImpl?: typeof fetch;
}

export interface PipelineResult {
	jobId: number;
	status: string;
}

const MAX_RESULT_CHARS = 3500;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "..." : s);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
const agentName = (id: string) => AGENTS[id as AgentId]?.nameAr ?? id;

async function notify(env: BotEnv, chatId: number, text: string, f?: typeof fetch): Promise<void> {
	if (!env.TELEGRAM_BOT_TOKEN) return;
	try {
		await sendText(env.TELEGRAM_BOT_TOKEN, chatId, text, f);
	} catch {
		console.warn("pipeline: telegram notify failed");
	}
}

interface PlanStepResult {
	state: "ok" | "missing" | "cancelled";
	subtasks: PlannedSubtask[];
	fallback: boolean;
	mode?: string;
}

const SOURCES_HEADER = "\n\nالمصادر:\n";
/** Result text without the appended sources list (the verifier gets the facts, we re-append the list). */
const withoutSources = (s: string) => s.split(SOURCES_HEADER)[0];

export async function runJobPipeline(env: BotEnv, jobId: number, step: StepRunner, deps: PipelineDeps = {}): Promise<PipelineResult> {
	const f = deps.fetchImpl;
	await ensureSchema(env.DB);

	// 1. Plan (Supervisor). Reuses an existing plan on resume.
	let plan: PlanStepResult;
	try {
		plan = await step("plan", async (): Promise<PlanStepResult> => {
			const job = await jobs.getJob(env.DB, jobId);
			if (!job) return { state: "missing", subtasks: [], fallback: false };
			if (job.status === "cancelled") return { state: "cancelled", subtasks: [], fallback: false };
			const existing = await jobs.listSubtasks(env.DB, jobId);
			if (job.plan && existing.length) {
				return { state: "ok", subtasks: existing.map((s) => ({ agent: s.agent as AgentId, task: s.input })), fallback: false, mode: job.mode };
			}
			await jobs.updateJob(env.DB, jobId, { status: "planning" });
			const res = await callModel(env, PLANNER_SYSTEM, job.request, { maxTokens: 800, temperature: 0.2, fetchImpl: f });
			const parsed = parsePlan(res.text, job.request);
			await jobs.insertSubtasks(env.DB, jobId, parsed.subtasks);
			await jobs.updateJob(env.DB, jobId, { status: "running", plan: JSON.stringify(parsed) });
			return { state: "ok", subtasks: parsed.subtasks, fallback: parsed.fallback, mode: job.mode };
		});
	} catch (err) {
		await jobs.updateJob(env.DB, jobId, { status: "failed", error: `plan: ${errMsg(err)}` });
		const job = await jobs.getJob(env.DB, jobId);
		if (job) await notify(env, job.chat_id, `ما قدرتش نخطط للمهمة #${jobId}: مزودي AI ما جاوبوش. عاود بـ /resume ${jobId} من بعد شوية.`, f);
		return { jobId, status: "failed" };
	}
	if (plan.state !== "ok") return { jobId, status: plan.state };
	const total = plan.subtasks.length;
	const direct = plan.mode === "direct";

	// 2. Tell the user the plan (once).
	await step("notify-plan", async () => {
		const job = await jobs.getJob(env.DB, jobId);
		if (!job || job.notified & jobs.NOTIFIED_PLAN) return true;
		if (direct) {
			await jobs.markNotified(env.DB, jobId, jobs.NOTIFIED_PLAN);
			return true;
		}
		const lines = plan.subtasks.map((s, i) => `${i + 1}) ${agentName(s.agent)}: ${clip(s.task, 140)}`).join("\n");
		const head = total > 1 ? `المشرف قسم المهمة #${jobId} لـ ${total} أجزاء، يخدمو في نفس الوقت:` : `المهمة #${jobId} راحت لوكيل واحد:`;
		await notify(env, job.chat_id, `${head}\n${lines}\n\nمن بعد المدقق يراجع ويجمع النتيجة.`, f);
		await jobs.markNotified(env.DB, jobId, jobs.NOTIFIED_PLAN);
		return true;
	});

	// 3. Run all sub-tasks in parallel. Each is its own durable, retried step.
	const outcomes = await Promise.all(
		plan.subtasks.map((_, idx) =>
			step(`subtask-${idx}`, async () => {
				const row = await jobs.getSubtask(env.DB, jobId, idx);
				if (!row) return { idx, ok: false, error: "missing" };
				if (row.status === "done") return { idx, ok: true, error: "" };
				const job = await jobs.getJob(env.DB, jobId);
				if (!job || job.status === "cancelled") return { idx, ok: false, error: "cancelled" };
				await jobs.updateSubtask(env.DB, jobId, idx, { status: "running" });
				try {
					const input = `The user's full request (for context): "${clip(job.request, 1500)}"\n\nYOUR PART (do only this): ${row.input}`;
					const res = await runAgentTooled(env, row.agent as AgentId, direct ? row.input : input, {
						fetchImpl: f,
						task: row.input,
						sourceStart: idx * 10 + 1,
					});
					await jobs.updateSubtask(env.DB, jobId, idx, {
						status: "done",
						result: res.text,
						provider: res.provider,
						sources: JSON.stringify(res.sources),
					});
				} catch (err) {
					await jobs.updateSubtask(env.DB, jobId, idx, { status: "failed", error: errMsg(err) });
					throw err; // let the Workflow retry this step
				}
				const done = (await jobs.listSubtasks(env.DB, jobId)).filter((s) => s.status === "done").length;
				if (total > 1) await notify(env, job.chat_id, `خلص جزء ${agentName(row.agent)} (${done}/${total})`, f);
				return { idx, ok: true, error: "" };
			}).catch((err) => ({ idx, ok: false, error: errMsg(err) })),
		),
	);
	if (outcomes.every((o) => o.error === "cancelled")) return { jobId, status: "cancelled" };

	// 4. Verification agent checks and combines everything into one answer.
	const final = await step("verify-and-combine", async () => {
		const job = await jobs.getJob(env.DB, jobId);
		if (!job) return { status: "missing", text: "" };
		if (job.status === "cancelled") return { status: "cancelled", text: "" };
		if (job.final && (job.status === "done" || job.status === "partial")) return { status: job.status as string, text: job.final };
		const subs = await jobs.listSubtasks(env.DB, jobId);
		const done = subs.filter((s) => s.status === "done" && s.result);
		const notDone = subs.filter((s) => !(s.status === "done" && s.result));
		if (job.mode === "direct") {
			const text = done[0]?.result ?? `ما قدرتش نكمل المهمة #${jobId}: مزودي AI ما جاوبوش ولا كمل الحد المجاني. عاود بـ /resume ${jobId} من بعد شوية.`;
			const status = done.length ? "done" : "failed";
			await jobs.updateJob(env.DB, jobId, { status, final: text, error: done.length ? null : "agent failed" });
			return { status, text };
		}
		if (!done.length) {
			const text = `ما قدرتش نكمل المهمة #${jobId}: حتى جزء ما خدمش (مزودي AI ما جاوبوش ولا كمل الحد المجاني). عاود بـ /resume ${jobId} من بعد شوية.`;
			await jobs.updateJob(env.DB, jobId, { status: "failed", final: text, error: "all sub-tasks failed" });
			return { status: "failed", text };
		}
		await jobs.updateJob(env.DB, jobId, { status: "verifying" });
		const report = done
			.map((s) => `### Part ${s.idx + 1} - ${AGENTS[s.agent as AgentId]?.nameEn ?? s.agent}\nTask: ${s.input}\nResult:\n${clip(withoutSources(s.result ?? ""), MAX_RESULT_CHARS)}`)
			.join("\n\n");
		const missing = notDone.length ? `\n\nParts that did NOT finish (mention them briefly): ${notDone.map((s) => s.input).join(" | ")}` : "";
		let text: string;
		let verified = true;
		try {
			text = (await runAgent(env, "verify", `USER REQUEST:\n${job.request}\n\nAGENT RESULTS:\n${report}${missing}`, { fetchImpl: f })).text;
		} catch {
			verified = false;
			text =
				done.map((s) => `${agentName(s.agent)}:\n${withoutSources(s.result ?? "")}`).join("\n\n") +
				"\n\n(ملاحظة: المدقق ما قدرش يراجع هذي المرة. تحقق بروحك من الأرقام والروابط والإيميلات.)";
		}
		// Deterministic check of the combined answer against everything the agents really found.
		const sources: SourceRef[] = done.flatMap((s) => {
			try {
				return JSON.parse(s.sources ?? "[]") as SourceRef[];
			} catch {
				return [];
			}
		});
		const contacted = await listContacted(env.DB);
		const allowEmails = [...done.flatMap((s) => emailsIn(s.result ?? "")), ...emailsIn(job.request), ...(env.OWNER_EMAIL ? [env.OWNER_EMAIL] : [])];
		text = enforceGrounding(text, sources, { contacted, allowEmails, checkLinks: sources.length > 0 }).text;
		text += formatSources(sources);
		if (notDone.length) text += `\n\nأجزاء ما كملتش: ${notDone.map((s) => agentName(s.agent)).join("، ")}. كملهم بـ /resume ${jobId}`;
		const status = notDone.length ? "partial" : "done";
		await jobs.updateJob(env.DB, jobId, { status, final: text, error: verified ? null : "verifier unavailable" });
		return { status, text };
	});
	if (final.status === "missing" || final.status === "cancelled") return { jobId, status: final.status };

	// 5. Send the final answer (once).
	await step("send-final", async () => {
		const job = await jobs.getJob(env.DB, jobId);
		if (!job || job.notified & jobs.NOTIFIED_FINAL) return true;
		await notify(env, job.chat_id, `النتيجة النهائية - المهمة #${jobId}:\n\n${final.text}`, f);
		await jobs.markNotified(env.DB, jobId, jobs.NOTIFIED_FINAL);
		return true;
	});
	return { jobId, status: final.status };
}
