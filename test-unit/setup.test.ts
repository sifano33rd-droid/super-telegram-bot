import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, ensureSchema, resetSchemaCache } from "../worker/db/schema";
import { handleSetup } from "../worker/bot/setup";
import { handleTelegramWebhook } from "../worker/bot/handler";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";

/** Empty D1 stand-in (no migrations applied). */
function emptyD1() {
	const db = new DatabaseSync(":memory:");
	const stmt = (sql: string, params: unknown[] = []) => ({
		bind: (...p: unknown[]) => stmt(sql, p),
		run: async () => {
			const r = db.prepare(sql).run(...(params as never[]));
			return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
		},
		first: async () => db.prepare(sql).get(...(params as never[])) ?? null,
		all: async () => ({ results: db.prepare(sql).all(...(params as never[])), success: true }),
	});
	const d1 = {
		prepare: (sql: string) => stmt(sql),
		batch: async (stmts: Array<{ run(): Promise<unknown> }>) => {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		},
	};
	return { raw: db, d1: d1 as unknown as D1Database };
}

describe("automatic schema", () => {
	beforeEach(() => resetSchemaCache());

	it("embedded migrations are identical to migrations/*.sql", () => {
		const dir = new URL("../migrations/", import.meta.url);
		const files = readdirSync(dir).filter((n) => n.endsWith(".sql")).sort();
		expect(MIGRATIONS.map((m) => m.name)).toEqual(files);
		for (const m of MIGRATIONS) expect(m.sql).toBe(readFileSync(new URL(m.name, dir), "utf8"));
	});

	it("creates every table on an empty database, and is safe to run again", async () => {
		const { raw, d1 } = emptyD1();
		await ensureSchema(d1);
		const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name);
		for (const t of ["memory", "tasks", "jobs", "subtasks", "search_cache", "contacted", "outbox", "cvs", "_schema"]) expect(tables).toContain(t);
		const cols = (raw.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((c) => c.name);
		expect(cols).toContain("mode");
		resetSchemaCache();
		await ensureSchema(d1); // second run: no error
		expect((raw.prepare("SELECT COUNT(*) AS n FROM _schema").get() as { n: number }).n).toBe(MIGRATIONS.length);
	});

	it("tolerates tables that were already created by hand (duplicate column)", async () => {
		const fake = makeFakeD1() as unknown as D1Database; // all migrations already applied, no _schema rows
		await expect(ensureSchema(fake)).resolves.toBeUndefined();
	});
});

describe("/setup and first contact", () => {
	beforeEach(() => resetSchemaCache());

	function tgFake() {
		const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
		const f = (async (url: string, init?: RequestInit) => {
			const method = url.split("/").pop()!;
			const body = JSON.parse(String(init?.body ?? "{}"));
			calls.push({ method, body });
			if (method === "getMe") return new Response(JSON.stringify({ ok: true, result: { username: "Sifanoagentbot" } }));
			return new Response(JSON.stringify({ ok: true, result: true }));
		}) as unknown as typeof fetch;
		return { calls, f };
	}

	it("when already configured, a wrong key changes nothing", async () => {
		const { f, calls } = tgFake();
		const env = { DB: emptyD1().d1, TELEGRAM_BOT_TOKEN: "T", TELEGRAM_WEBHOOK_SECRET: "right_secret_123" } as BotEnv;
		const r = await handleSetup(new Request("https://bot.example.workers.dev/setup?key=wrong"), env, f);
		expect(await r.text()).toContain("مثبت");
		expect(calls.length).toBe(0);
	});

	it("creates tables, sets the webhook with the secret and the command menu", async () => {
		const { f, calls } = tgFake();
		const { raw, d1 } = emptyD1();
		const env = { DB: d1, TELEGRAM_BOT_TOKEN: "T", TELEGRAM_WEBHOOK_SECRET: "right_secret_123" } as BotEnv;
		const r = await handleSetup(new Request("https://bot.example.workers.dev/setup?key=right_secret_123"), env, f);
		expect(r.status).toBe(200);
		const hook = calls.find((c) => c.method === "setWebhook")!.body;
		expect(hook.url).toBe("https://bot.example.workers.dev/telegram/webhook");
		expect(hook.secret_token).toBe("right_secret_123");
		expect(hook.allowed_updates).toEqual(["message", "callback_query"]);
		expect(calls.some((c) => c.method === "setMyCommands")).toBe(true);
		expect(await r.text()).toMatch(/\/claim \d{6}/);
		expect(raw.prepare("SELECT name FROM sqlite_master WHERE name='outbox'").get()).toBeTruthy();
	});

	it("without ALLOWED_USER_ID the bot only replies with the sender's numeric ID", async () => {
		const { f, calls } = tgFake();
		const env = { DB: emptyD1().d1, TELEGRAM_BOT_TOKEN: "T", TELEGRAM_WEBHOOK_SECRET: "s" } as BotEnv;
		const waits: Promise<unknown>[] = [];
		const req = new Request("https://x/telegram/webhook", {
			method: "POST",
			headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
			body: JSON.stringify({ update_id: 1, message: { message_id: 1, from: { id: 123456789 }, chat: { id: 123456789, type: "private" }, text: "/job anything" } }),
		});
		const res = await handleTelegramWebhook(req, env, { waitUntil: (p) => void waits.push(p) }, f);
		await Promise.all(waits);
		expect(res.status).toBe(200);
		expect(calls.length).toBe(1);
		expect(String(calls[0].body.text)).toContain("123456789");
		expect(String(calls[0].body.text)).toContain("/claim");
	});

	it("browser install: form, save token only, claim code makes the sender the owner", async () => {
		const { f, calls } = tgFake();
		const { d1 } = emptyD1();
		const base = { DB: d1 } as BotEnv;
		const get = await handleSetup(new Request("https://bot.example.workers.dev/setup"), base, f);
		expect(await get.text()).toContain('name="token"');
		const bad = new FormData();
		bad.set("token", "nope");
		expect((await handleSetup(new Request("https://bot.example.workers.dev/setup", { method: "POST", body: bad }), base, f)).status).toBe(400);
		const fd = new FormData();
		fd.set("token", "123456789:AAAbbbCCCdddEEEfffGGGhhhIII");
		fd.set("gemini", "gem-key");
		const post = await handleSetup(new Request("https://bot.example.workers.dev/setup", { method: "POST", body: fd }), base, f);
		const html = await post.text();
		const code = /\/claim (\d{6})/.exec(html)![1];
		const hook = calls.find((c) => c.method === "setWebhook")!.body;
		expect(hook.url).toBe("https://bot.example.workers.dev/telegram/webhook");
		const { readConfig, withConfig } = await import("../worker/db/config");
		const cfg = await readConfig(d1);
		expect(cfg.TELEGRAM_BOT_TOKEN).toBe("123456789:AAAbbbCCCdddEEEfffGGGhhhIII");
		expect(cfg.GEMINI_API_KEY).toBe("gem-key");
		expect(hook.secret_token).toBe(cfg.TELEGRAM_WEBHOOK_SECRET);
		// the form is locked once installed
		expect(await (await handleSetup(new Request("https://bot.example.workers.dev/setup"), await withConfig(base), f)).text()).not.toContain('name="token"');

		const env = await withConfig(base);
		const send = async (id: number, text: string, from = 555) => {
			const waits: Promise<unknown>[] = [];
			const req = new Request("https://x/telegram/webhook", {
				method: "POST",
				headers: { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET! },
				body: JSON.stringify({ update_id: id, message: { message_id: id, from: { id: from }, chat: { id: from, type: "private" }, text } }),
			});
			await handleTelegramWebhook(req, await withConfig(base), { waitUntil: (p) => void waits.push(p) }, f);
			await Promise.all(waits);
			return String(calls.filter((c) => c.method === "sendMessage").at(-1)?.body.text);
		};
		expect(await send(1, "/claim 000000")).toContain("غالط");
		expect(await send(2, `/claim ${code}`)).toContain("تاعك انت برك");
		expect((await readConfig(d1)).ALLOWED_USER_ID).toBe("555");
		expect((await withConfig(base)).ALLOWED_USER_ID).toBe("555");
		// code cannot be reused by someone else; strangers are ignored now
		const before = calls.length;
		await send(3, `/claim ${code}`, 999);
		expect(calls.length).toBe(before);
		// owner adds a key from Telegram; the message is deleted
		expect(await send(4, "/setkey groq gsk_test123")).toContain("GROQ_API_KEY");
		expect(calls.some((c) => c.method === "deleteMessage")).toBe(true);
		expect((await readConfig(d1)).GROQ_API_KEY).toBe("gsk_test123");
		expect(await send(5, "/setkey hacker x")).toContain("استعمل");
	});

	it("Cloudflare Secrets win over values stored in D1", async () => {
		const { d1 } = emptyD1();
		const { setConfig, withConfig } = await import("../worker/db/config");
		await withConfig({ DB: d1 } as BotEnv);
		await setConfig(d1, { GEMINI_API_KEY: "from-d1", GROQ_API_KEY: "groq-d1" });
		const env = await withConfig({ DB: d1, GEMINI_API_KEY: "from-secret" } as BotEnv);
		expect(env.GEMINI_API_KEY).toBe("from-secret");
		expect(env.GROQ_API_KEY).toBe("groq-d1");
	});
});
