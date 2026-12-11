import { describe, it, expect } from "vitest";
import { handleTelegramWebhook } from "../worker/bot/handler";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";
import { runSelfTest, formatSelfTest } from "../worker/bot/selftest";
import * as store from "../worker/db/store";

/** End-to-end Telegram workflows: a real Telegram update JSON goes through the webhook handler,
 * with a fake D1 and fake network. Mirrors the production path except the network. */
const SECRET = "integration-secret-abcdefghijklmnopqrstuvwxyz";
const OWNER = 5550001;

function rig(aiReply = "لاباس الحمد لله، وانت واش راك؟") {
	const db = makeFakeD1();
	const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
	const urls: string[] = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		urls.push(url);
		if (url.startsWith("https://api.telegram.org/")) {
			const method = url.split("/").pop()!;
			sent.push({ method, body: init?.body ? JSON.parse(String(init.body)) : {} });
			if (method === "getWebhookInfo") return new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/telegram/webhook", pending_update_count: 0 } }));
			return new Response(JSON.stringify({ ok: true, result: {} }));
		}
		return new Response(JSON.stringify({ choices: [{ message: { content: aiReply } }] }));
	}) as unknown as typeof fetch;
	const env = {
		DB: db as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "123:TOKEN",
		TELEGRAM_WEBHOOK_SECRET: SECRET,
		ALLOWED_USER_ID: String(OWNER),
		GROQ_API_KEY: "gk",
		RATE_LIMIT_PER_MINUTE: "30",
	} as BotEnv;
	return { db, env, sent, urls, fetchImpl };
}

let nextId = 1000;
function msg(text: string, from = OWNER) {
	const id = nextId++;
	return { update_id: id, message: { message_id: id, date: 0, from: { id: from, is_bot: false, first_name: "S" }, chat: { id: from, type: "private" }, text } };
}

async function post(r: ReturnType<typeof rig>, body: unknown, opts: { secret?: string; method?: string } = {}) {
	const pending: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
	const req = new Request("https://w.example/telegram/webhook", {
		method: opts.method ?? "POST",
		headers: { "X-Telegram-Bot-Api-Secret-Token": opts.secret ?? SECRET, "content-type": "application/json" },
		body: opts.method === "GET" ? undefined : JSON.stringify(body),
	});
	const res = await handleTelegramWebhook(req, r.env, ctx, r.fetchImpl);
	await Promise.all(pending);
	return res;
}
const replies = (r: ReturnType<typeof rig>) => r.sent.filter((s) => s.method === "sendMessage").map((s) => String(s.body.text ?? ""));

describe("integration: Telegram security", () => {
	it("GET on the webhook is refused (405)", async () => {
		const r = rig();
		expect((await post(r, {}, { method: "GET" })).status).toBe(405);
	});
	it("missing or wrong secret header is 401 and nothing is sent", async () => {
		const r = rig();
		expect((await post(r, msg("/start"), { secret: "" })).status).toBe(401);
		expect((await post(r, msg("/start"), { secret: SECRET + "x" })).status).toBe(401);
		expect(r.sent.length).toBe(0);
	});
	it("a stranger's message and button press are ignored silently", async () => {
		const r = rig();
		await post(r, msg("/selftest", 999));
		await post(r, { update_id: nextId++, callback_query: { id: "c1", from: { id: 999 }, data: "approve:1" } });
		expect(r.sent.length).toBe(0);
	});
	it("malformed JSON is 400", async () => {
		const r = rig();
		const req = new Request("https://w.example/telegram/webhook", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET }, body: "{not json" });
		const res = await handleTelegramWebhook(req, r.env, { waitUntil: () => undefined }, r.fetchImpl);
		expect(res.status).toBe(400);
	});
});

describe("integration: conversation", () => {
	for (const g of ["واش راك", "سلام عليكم", "hello", "salut ça va"]) {
		it(`greeting "${g}" gets a short reply with no tool menu even if the model sends one`, async () => {
			const r = rig("Sure! Options:\n1. Zapier Gmail\n2. Google Sheets\n3. Canva");
			await post(r, msg(g));
			const out = replies(r).join("\n");
			expect(out.length).toBeGreaterThan(0);
			expect(out).not.toMatch(/zapier|gmail|sheets|canva/i);
		});
	}
	it("the same update delivered twice is answered once", async () => {
		const r = rig();
		const u = msg("واش راك");
		await post(r, u);
		await post(r, u);
		expect(replies(r).length).toBe(1);
	});
});

describe("integration: memory via Telegram commands (D1)", () => {
	it("/memory add -> /memory -> /memory del -> gone", async () => {
		const r = rig();
		await post(r, msg("/memory add interview Hotels Viva 14:00"));
		const rows = await store.listMemory(r.env.DB, 10);
		expect(rows.some((m) => m.content.includes("Hotels Viva"))).toBe(true);
		await post(r, msg("/memory"));
		expect(replies(r).join("\n")).toContain("Hotels Viva");
		await post(r, msg(`/memory del ${rows[0].id}`));
		expect((await store.listMemory(r.env.DB, 10)).length).toBe(0);
	});
});

describe("integration: /selftest", () => {
	it("runs through the webhook and reports real checks with evidence, leaving no test rows", async () => {
		const r = rig("OK");
		await post(r, msg("/selftest"));
		const out = replies(r).join("\n");
		expect(out).toContain("SELFTEST");
		expect(out).toMatch(/\[PASS\] memory: D1 create\/read\/delete/);
		expect(out).toMatch(/\[PASS\] agents: tool permission isolation/);
		expect(out).toMatch(/\[PASS\] reliability: duplicate Telegram update is ignored/);
		expect(out).toMatch(/\[PASS\] providers: groq/);
		expect(out).toMatch(/\[FAIL\] security: MASTER_KEY secret set/);
		expect(out).not.toContain(SECRET);
		expect(out).not.toContain("123:TOKEN");
		expect((await store.listMemory(r.env.DB, 10)).length).toBe(0);
	});
	it("reports a failing provider as FAIL with its status, never as PASS", async () => {
		const r = rig();
		const failing = (async (url: string) => {
			if (url.startsWith("https://api.telegram.org/")) return new Response(JSON.stringify({ ok: true, result: { url: "https://w.example/telegram/webhook" } }));
			return new Response("rate limited", { status: 429 });
		}) as unknown as typeof fetch;
		const checks = await runSelfTest(r.env, { fetchImpl: failing });
		const groq = checks.find((c) => c.area === "providers" && c.name.startsWith("groq"));
		expect(groq?.verdict).toBe("FAIL");
		expect(groq?.evidence).toContain("429");
		expect(formatSelfTest(checks)).toMatch(/FAIL [1-9]/);
	});
});
