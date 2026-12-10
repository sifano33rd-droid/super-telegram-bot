import { describe, it, expect } from "vitest";
import { runJobPipeline, type StepRunner } from "../worker/agents/pipeline";
import { handleTelegramWebhook } from "../worker/bot/handler";
import * as jobs from "../worker/db/jobs";
import { addContacted } from "../worker/db/contacted";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";

const PAGE = `<html><head><title>Hotel A careers</title></head><body><p>We hire seasonal reception staff from abroad and help with the work permit.
Send your CV to jobs@hotel-a.hr</p></body></html>`;

function setup() {
	const db = makeFakeD1();
	const sent: string[] = [];
	const roles: string[] = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (url.startsWith("https://api.telegram.org/")) {
			const b = JSON.parse(String(init?.body));
			if (b.text) sent.push(b.text);
			return new Response(JSON.stringify({ ok: true }));
		}
		if (url.startsWith("https://api.tavily.com/")) {
			return new Response(JSON.stringify({ results: [{ title: "Hotel A careers", url: "https://hotel-a.hr/careers", content: "Seasonal reception jobs" }] }));
		}
		if (url.startsWith("https://hotel-a.hr/")) return new Response(PAGE, { headers: { "content-type": "text/html" } });
		const body = JSON.parse(String(init?.body ?? "{}"));
		const system: string = body.messages?.[0]?.content ?? "";
		if (system.includes("You write web search queries")) {
			roles.push("queries");
			return new Response(JSON.stringify({ choices: [{ message: { content: '{"queries":["hotel reception jobs Croatia foreign workers"]}' } }] }));
		}
		roles.push("agent");
		const user: string = body.messages?.at(-1)?.content ?? "";
		const sawEvidence = user.includes("EVIDENCE") && user.includes("jobs@hotel-a.hr");
		const content = sawEvidence
			? "1) Hotel A hires reception staff from abroad [1]. Email: jobs@hotel-a.hr [1]. 2) Hotel B: hr@hotel-b-invented.com, see https://hotel-b-invented.com/jobs"
			: "no evidence";
		return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
	}) as unknown as typeof fetch;
	const env = {
		DB: db as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "T",
		TELEGRAM_WEBHOOK_SECRET: "s",
		ALLOWED_USER_ID: "7",
		GROQ_API_KEY: "k",
		TAVILY_API_KEY: "tv",
		OWNER_EMAIL: "sifano33rd@gmail.com",
	} as BotEnv;
	return { db, env, sent, roles, fetchImpl };
}

const step: StepRunner = async (_n, fn) => fn();

describe("phase 3 live research", () => {
	it("a direct /job search reads real pages, keeps verified emails, removes invented ones and lists sources", async () => {
		const t = setup();
		const pending: Promise<unknown>[] = [];
		t.env.AGENT_WORKFLOW = {
			create: async ({ id, params }) => {
				pending.push(runJobPipeline(t.env, params.jobId, step, { fetchImpl: t.fetchImpl }));
				return { id: id ?? "x" };
			},
			get: async () => ({ terminate: async () => {}, status: async () => ({ status: "complete" }) }),
		};
		const waits: Promise<unknown>[] = [];
		const req = new Request("https://x/telegram/webhook", {
			method: "POST",
			headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
			body: JSON.stringify({ update_id: 1, message: { message_id: 1, from: { id: 7 }, chat: { id: 7, type: "private" }, text: "/job reception Croatia" } }),
		});
		await handleTelegramWebhook(req, t.env, { waitUntil: (p) => void waits.push(p) }, t.fetchImpl);
		await Promise.all(waits);
		await Promise.all(pending);
		expect(t.sent[0]).toContain("يبحث في الأنترنت");
		const final = t.sent.at(-1)!;
		expect(final).toContain("jobs@hotel-a.hr");
		expect(final).not.toContain("hr@hotel-b-invented.com");
		expect(final).not.toContain("https://hotel-b-invented.com");
		expect(final).toContain("المصادر:");
		expect(final).toContain("[1] Hotel A careers - https://hotel-a.hr/careers");
		expect(t.roles).toEqual(["queries", "agent"]);
		const job = await jobs.getJob(t.env.DB, 1);
		expect(job?.mode).toBe("direct");
		expect(job?.status).toBe("done");
	});

	it("flags employers the user already contacted", async () => {
		const t = setup();
		await addContacted(t.env.DB, ["hotel-a.hr"]);
		const { job } = await jobs.createJob(t.env.DB, 7, "reception Croatia", { mode: "direct" });
		await jobs.insertSubtasks(t.env.DB, job.id, [{ agent: "job", task: "reception Croatia" }]);
		await jobs.updateJob(t.env.DB, job.id, { status: "running", plan: "{}" });
		await runJobPipeline(t.env, job.id, step, { fetchImpl: t.fetchImpl });
		expect(t.sent.at(-1)).toContain("راسلتو من قبل");
	});

	it("/run sub-tasks get separate source numbers and the verifier output is checked again", async () => {
		const t = setup();
		const { job } = await jobs.createJob(t.env.DB, 7, "two parts");
		await jobs.insertSubtasks(t.env.DB, job.id, [
			{ agent: "job", task: "reception Croatia" },
			{ agent: "research", task: "Croatia work permit rules" },
		]);
		await jobs.updateJob(t.env.DB, job.id, { status: "running", plan: "{}" });
		const r = await runJobPipeline(t.env, job.id, step, { fetchImpl: t.fetchImpl });
		expect(r.status).toBe("done");
		const subs = await jobs.listSubtasks(t.env.DB, job.id);
		expect(JSON.parse(subs[0].sources!)[0].n).toBe(1);
		expect(JSON.parse(subs[1].sources!)[0].n).toBe(11);
		const final = t.sent.at(-1)!;
		expect(final).toContain("[11]");
		expect(final).not.toContain("hr@hotel-b-invented.com");
	});

	it("/contacted add, list, del", async () => {
		const t = setup();
		const send = async (id: number, text: string) => {
			const waits: Promise<unknown>[] = [];
			const req = new Request("https://x/telegram/webhook", {
				method: "POST",
				headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
				body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: 7 }, chat: { id: 7, type: "private" }, text } }),
			});
			await handleTelegramWebhook(req, t.env, { waitUntil: (p) => void waits.push(p) }, t.fetchImpl);
			await Promise.all(waits);
			return t.sent.at(-1)!;
		};
		expect(await send(1, "/contacted add jobs@a.hr, https://www.b.it/x")).toContain("تزادو 2");
		expect(await send(2, "/contacted")).toContain("b.it");
		expect(await send(3, "/contacted del b.it")).toContain("تنحى");
		expect(await send(4, "/status")).toContain("البحث في الأنترنت: tavily");
	});
});
