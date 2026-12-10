import { describe, it, expect, beforeEach } from "vitest";
import { runJobPipeline, type StepRunner } from "../worker/agents/pipeline";
import * as jobs from "../worker/db/jobs";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";

const PLAN = JSON.stringify({
	subtasks: [
		{ agent: "job", task: "reception jobs in Croatia" },
		{ agent: "email", task: "application email in English" },
		{ agent: "content", task: "3 video ideas for the shop" },
	],
});

/** Fake AI: answers by role. failing(agentMarker) makes that agent's calls return HTTP 500. */
function setup() {
	const db = makeFakeD1();
	const sent: string[] = [];
	const calls: string[] = [];
	const failing = new Set<string>();
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body ?? "{}"));
		if (url.startsWith("https://api.telegram.org/")) {
			if (body.text) sent.push(body.text);
			return new Response(JSON.stringify({ ok: true }));
		}
		const system: string = body.messages?.[0]?.content ?? "";
		const role = system.includes("You are the PLANNER")
			? "planner"
			: system.includes("You are the Verification agent")
				? "verify"
				: system.includes("You are the Job Hunter")
					? "job"
					: system.includes("You are the Email agent")
						? "email"
						: system.includes("You are the Content agent")
							? "content"
							: "other";
		calls.push(role);
		if (failing.has(role)) return new Response("down", { status: 500 });
		const content = role === "planner" ? PLAN : role === "verify" ? "FINAL COMBINED ANSWER" : `result from ${role}`;
		return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
	}) as unknown as typeof fetch;
	const env = { DB: db as unknown as D1Database, TELEGRAM_BOT_TOKEN: "T", GROQ_API_KEY: "k" } as BotEnv;
	return { db, env, sent, calls, failing, fetchImpl };
}

/** Like a Workflow: each named step retries, and completed steps are cached per run. */
function makeStep(): { step: StepRunner; names: string[] } {
	const names: string[] = [];
	const step: StepRunner = async (name, fn) => {
		names.push(name);
		let last: unknown;
		for (let i = 0; i < 3; i++) {
			try {
				return await fn();
			} catch (e) {
				last = e;
			}
		}
		throw last;
	};
	return { step, names };
}

describe("job pipeline (Supervisor + parallel agents + verifier)", () => {
	let t: ReturnType<typeof setup>;
	beforeEach(() => {
		t = setup();
	});

	it("plans, runs agents in parallel, verifies and sends one final answer", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "find jobs, write an email and give video ideas");
		const { step, names } = makeStep();
		const res = await runJobPipeline(t.env, job.id, step, { fetchImpl: t.fetchImpl });
		expect(res.status).toBe("done");
		expect(names).toEqual(["plan", "notify-plan", "subtask-0", "subtask-1", "subtask-2", "verify-and-combine", "send-final"]);
		expect(t.calls.sort()).toEqual(["content", "email", "job", "planner", "verify"]);
		const subs = await jobs.listSubtasks(t.env.DB, job.id);
		expect(subs.map((s) => s.status)).toEqual(["done", "done", "done"]);
		expect(t.sent[0]).toContain("3 أجزاء");
		expect(t.sent.at(-1)).toContain("FINAL COMBINED ANSWER");
		expect((await jobs.getJob(t.env.DB, job.id))?.status).toBe("done");
	});

	it("marks a job partial when one agent keeps failing, and /resume redoes only that part", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "big request");
		t.failing.add("email");
		const r1 = await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(r1.status).toBe("partial");
		expect(t.sent.at(-1)).toContain("/resume");
		const subs1 = await jobs.listSubtasks(t.env.DB, job.id);
		expect(subs1.find((s) => s.agent === "email")?.status).toBe("failed");

		// provider recovers; user sends /resume
		t.failing.clear();
		t.calls.length = 0;
		await jobs.resetForResume(t.env.DB, job.id);
		const r2 = await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(r2.status).toBe("done");
		// no new plan, finished parts not repeated: only email + verifier ran
		expect(t.calls.sort()).toEqual(["email", "verify"]);
		expect(t.sent.at(-1)).toContain("FINAL COMBINED ANSWER");
	});

	it("does not resend messages or call the AI again when a run is replayed", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "replay test");
		await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		const callsBefore = t.calls.length;
		const sentBefore = t.sent.length;
		await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(t.calls.length).toBe(callsBefore);
		expect(t.sent.length).toBe(sentBefore);
	});

	it("fails cleanly with a clear message when no AI answers at all", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "nothing works");
		for (const r of ["planner", "job", "email", "content", "verify", "other"]) t.failing.add(r);
		const res = await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(res.status).toBe("failed");
		expect(t.sent.at(-1)).toContain("/resume");
	});

	it("stops when the job was cancelled", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "cancel me");
		await jobs.updateJob(t.env.DB, job.id, { status: "cancelled" });
		const res = await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(res.status).toBe("cancelled");
		expect(t.calls.length).toBe(0);
	});

	it("falls back to the raw results when the verifier is down", async () => {
		const { job } = await jobs.createJob(t.env.DB, 42, "verifier down");
		t.failing.add("verify");
		const res = await runJobPipeline(t.env, job.id, makeStep().step, { fetchImpl: t.fetchImpl });
		expect(res.status).toBe("done");
		expect(t.sent.at(-1)).toContain("result from job");
		expect(t.sent.at(-1)).toContain("المدقق ما قدرش");
	});
});
