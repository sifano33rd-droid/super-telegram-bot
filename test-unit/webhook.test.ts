import { describe, it, expect, beforeEach } from "vitest";
import { handleTelegramWebhook } from "../worker/bot/handler";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";

const SECRET = "webhook-secret-123";
const USER = 111222333;

function setup() {
	const db = makeFakeD1();
	const sent: Array<{ method: string; body: { text?: string } }> = [];
	let aiCalls = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (url.startsWith("https://api.telegram.org/")) {
			sent.push({ method: url.split("/").pop()!, body: JSON.parse(String(init?.body)) });
			return new Response(JSON.stringify({ ok: true }));
		}
		aiCalls++;
		return new Response(JSON.stringify({ choices: [{ message: { content: "رد تجريبي" } }] }));
	}) as unknown as typeof fetch;
	const env = {
		DB: db as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "TOKEN",
		TELEGRAM_WEBHOOK_SECRET: SECRET,
		ALLOWED_USER_ID: String(USER),
		GROQ_API_KEY: "k",
		RATE_LIMIT_PER_MINUTE: "20",
	} as BotEnv;
	return { db, env, sent, fetchImpl, aiCount: () => aiCalls };
}

function update(id: number, text: string, from = USER) {
	return { update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, text } };
}

async function post(t: ReturnType<typeof setup>, body: unknown, secret = SECRET) {
	const pending: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
	const req = new Request("https://x/telegram/webhook", {
		method: "POST",
		headers: { "X-Telegram-Bot-Api-Secret-Token": secret, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const res = await handleTelegramWebhook(req, t.env, ctx, t.fetchImpl);
	await Promise.all(pending);
	return res;
}

const texts = (t: ReturnType<typeof setup>) => t.sent.filter((s) => s.method === "sendMessage").map((s) => s.body.text ?? "");

describe("telegram webhook", () => {
	let t: ReturnType<typeof setup>;
	beforeEach(() => {
		t = setup();
	});

	it("rejects a wrong secret", async () => {
		const res = await post(t, update(1, "/start"), "wrong");
		expect(res.status).toBe(401);
		expect(t.sent.length).toBe(0);
	});

	it("ignores strangers silently", async () => {
		const res = await post(t, update(2, "/start", 999));
		expect(res.status).toBe(200);
		expect(t.sent.length).toBe(0);
	});

	it("answers /start for the owner", async () => {
		await post(t, update(3, "/start"));
		expect(texts(t)[0]).toContain("/job");
	});

	it("processes a retried update only once", async () => {
		await post(t, update(4, "/help"));
		await post(t, update(4, "/help"));
		expect(texts(t).length).toBe(1);
	});

	it("saves, lists and deletes memory", async () => {
		await post(t, update(5, "/memory add أنا من قسنطينة"));
		await post(t, update(6, "/memory"));
		expect(texts(t)[1]).toContain("قسنطينة");
		await post(t, update(7, "/memory del 1"));
		expect(texts(t)[2]).toContain("#1");
	});

	it("runs an agent task, records it, and de-duplicates identical requests", async () => {
		await post(t, update(8, "/job reception Croatia"));
		await post(t, update(9, "/job reception Croatia"));
		expect(t.aiCount()).toBe(1);
		expect(texts(t)[1]).toContain("نفس الطلب");
		await post(t, update(10, "/tasks"));
		expect(texts(t)[2]).toContain("[done] job");
		await post(t, update(11, "/agents"));
		expect(texts(t)[3]).toContain("Job Hunter");
		await post(t, update(12, "/status"));
		expect(texts(t)[4]).toContain("groq");
	});

	it("free text goes to the supervisor with history", async () => {
		await post(t, update(13, "سلام، واش راك؟"));
		expect(texts(t)[0]).toBe("رد تجريبي");
		const rows = (t.db.raw.prepare("SELECT role FROM messages").all() as Array<{ role: string }>).map((r) => r.role);
		expect(rows).toEqual(["user", "assistant"]);
	});

	it("rate limits floods", async () => {
		t.env.RATE_LIMIT_PER_MINUTE = "2";
		for (let i = 20; i < 24; i++) await post(t, update(i, "/help"));
		expect(texts(t).filter((x) => x.includes("بزاف رسائل")).length).toBe(2);
	});

	it("explains clearly when no AI provider is configured", async () => {
		delete t.env.GROQ_API_KEY;
		await post(t, update(30, "/research test"));
		expect(texts(t)[0]).toContain("ما قدرتش نكمل");
		await post(t, update(31, "/tasks"));
		expect(texts(t)[1]).toContain("[failed]");
	});
});
