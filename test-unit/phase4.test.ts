import { describe, it, expect } from "vitest";
import { handleTelegramWebhook } from "../worker/bot/handler";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";
import { buildMime, encodeWord } from "../worker/email/mime";
import { dotStuff, sendSmtp, SmtpError, type SmtpSocket } from "../worker/email/smtp";
import { parseDraft } from "../worker/email/flow";
import * as outbox from "../worker/db/outbox";
import { listContacted } from "../worker/db/contacted";
import { loadMcpServers, parseRpcResponse } from "../worker/tools/mcp";

// ---------- fake SMTP server ----------
function fakeSmtp(opts: { authOk?: boolean } = {}) {
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	const log: string[] = [];
	let data = "";
	let inData = false;
	let ctrl!: ReadableStreamDefaultController<Uint8Array>;
	let pending = "";
	const say = (s: string) => ctrl.enqueue(enc.encode(s));
	const readable = new ReadableStream<Uint8Array>({
		start(c) {
			ctrl = c;
			c.enqueue(enc.encode("220 smtp.gmail.com ESMTP ready\r\n"));
		},
	});
	const writable = new WritableStream<Uint8Array>({
		write(chunk) {
			pending += dec.decode(chunk);
			let i: number;
			while ((i = pending.indexOf("\r\n")) >= 0) {
				const line = pending.slice(0, i);
				pending = pending.slice(i + 2);
				if (inData) {
					if (line === ".") {
						inData = false;
						say("250 2.0.0 OK queued\r\n");
					} else data += line + "\r\n";
					continue;
				}
				log.push(line.startsWith("AUTH") ? "AUTH ***" : line);
				if (line.startsWith("EHLO")) say("250-smtp.gmail.com\r\n250-AUTH LOGIN PLAIN\r\n250 SMTPUTF8\r\n");
				else if (line.startsWith("AUTH")) say(opts.authOk === false ? "535 5.7.8 Username and Password not accepted\r\n" : "235 2.7.0 Accepted\r\n");
				else if (line.startsWith("MAIL") || line.startsWith("RCPT")) say("250 OK\r\n");
				else if (line === "DATA") {
					inData = true;
					say("354 Go ahead\r\n");
				} else if (line === "QUIT") say("221 bye\r\n");
			}
		},
	});
	const socket: SmtpSocket = { readable, writable, close: async () => {} };
	let connects = 0;
	return {
		connect: () => {
			connects++;
			return socket;
		},
		log,
		data: () => data,
		connects: () => connects,
	};
}

describe("email building and SMTP", () => {
	it("builds MIME with UTF-8 subject, text and PDF attachment", () => {
		const mime = buildMime({
			fromAddr: "me@gmail.com",
			fromName: "Seif Eddine Merabet",
			to: "jobs@hotel.hr",
			subject: "Candidature réception",
			text: "Hello\nLine 2",
			attachment: { filename: "SeifoCV.pdf", mime: "application/pdf", data: new Uint8Array([37, 80, 68, 70]) },
		});
		expect(mime).toContain("From: Seif Eddine Merabet <me@gmail.com>");
		expect(mime).toContain(`Subject: ${encodeWord("Candidature réception")}`);
		expect(mime).toContain("=?UTF-8?B?");
		expect(mime).toContain('filename="SeifoCV.pdf"');
		expect(mime).toContain("JVBERg=="); // %PDF in base64
		expect(mime).toContain("multipart/mixed");
		expect(mime.includes("\n") && !/[^\r]\n/.test(mime)).toBe(true); // CRLF only
	});

	it("dot-stuffs lines starting with a dot", () => {
		expect(dotStuff(".a\r\nb\r\n.c")).toBe("..a\r\nb\r\n..c");
	});

	it("sends through SMTP in the right order", async () => {
		const s = fakeSmtp();
		await sendSmtp(s.connect, { host: "smtp.gmail.com", port: 465, user: "me@gmail.com", pass: "app pass" }, { from: "me@gmail.com", to: "x@y.com" }, "Subject: t\r\n\r\nhi\r\n");
		expect(s.log).toEqual(["EHLO sifano-agent-bot", "AUTH ***", "MAIL FROM:<me@gmail.com>", "RCPT TO:<x@y.com>", "DATA", "QUIT"]);
		expect(s.data()).toContain("hi");
	});

	it("gives a clear error when Gmail refuses the login", async () => {
		const s = fakeSmtp({ authOk: false });
		await expect(sendSmtp(s.connect, { host: "h", port: 465, user: "u", pass: "p" }, { from: "u@x.com", to: "a@b.com" }, "x")).rejects.toThrow(/App Password/);
	});

	it("parses the email agent draft format", () => {
		const d = parseDraft("SUBJECT: Application - Receptionist\nLANG: en\n---\nDear team,\nI am applying.\n---\nNote: this email says...");
		expect(d).toEqual({ subject: "Application - Receptionist", lang: "en", body: "Dear team,\nI am applying." });
		expect(parseDraft("Bonjour madame, je vous écris").lang).toBe("fr");
	});
});

// ---------- webhook harness ----------
function setup(extra: Partial<BotEnv> = {}) {
	const db = makeFakeD1();
	const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
	const ai: string[] = [];
	const files: Record<string, { path: string; bytes: Uint8Array }> = {};
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (url.startsWith("https://api.telegram.org/file/")) {
			const f = Object.values(files).find((x) => url.endsWith(x.path));
			return f ? new Response(f.bytes) : new Response("nf", { status: 404 });
		}
		if (url.startsWith("https://api.telegram.org/")) {
			const method = url.split("/").pop()!;
			const body = JSON.parse(String(init?.body ?? "{}"));
			if (method === "getFile") {
				const f = files[body.file_id];
				return new Response(JSON.stringify(f ? { ok: true, result: { file_path: f.path, file_size: f.bytes.length } } : { ok: false }));
			}
			sent.push({ method, body });
			return new Response(JSON.stringify({ ok: true }));
		}
		if (url.includes("/audio/transcriptions")) {
			ai.push("stt");
			expect(init?.body).toBeInstanceOf(FormData);
			return new Response(JSON.stringify({ text: "نحوس على خدمة في كرواتيا" }));
		}
		if (url.includes("generativelanguage.googleapis.com")) {
			ai.push("vision");
			return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "إعلان عمل: فندق A يحوس على موظف استقبال." }] } }] }));
		}
		const body = JSON.parse(String(init?.body ?? "{}"));
		const sys: string = body.messages?.[0]?.content ?? "";
		ai.push(sys.includes("You are the Email agent") ? "email" : "chat");
		const content = sys.includes("You are the Email agent")
			? "SUBJECT: Application - Front Desk 2027\nLANG: en\n---\nDear Hotel A team,\nI would like to apply. Contact: sifano33rd@gmail.com or fake@made-up.com\nI am available for a video interview at any time. Thank you."
			: "جواب المشرف";
		return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
	}) as unknown as typeof fetch;
	const env = {
		DB: db as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "T",
		TELEGRAM_WEBHOOK_SECRET: "s",
		ALLOWED_USER_ID: "7",
		GROQ_API_KEY: "g",
		OWNER_EMAIL: "sifano33rd@gmail.com",
		...extra,
	} as BotEnv;
	const smtp = fakeSmtp();
	let n = 0;
	const post = async (payload: Record<string, unknown>) => {
		const waits: Promise<unknown>[] = [];
		const req = new Request("https://x/telegram/webhook", {
			method: "POST",
			headers: { "X-Telegram-Bot-Api-Secret-Token": "s" },
			body: JSON.stringify({ update_id: ++n, ...payload }),
		});
		await handleTelegramWebhook(req, env, { waitUntil: (p) => void waits.push(p) }, fetchImpl, { smtpConnect: smtp.connect });
		await Promise.all(waits);
	};
	const msg = (m: Record<string, unknown>) => post({ message: { message_id: n + 1, from: { id: 7 }, chat: { id: 7, type: "private" }, ...m } });
	const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => String(s.body.text));
	return { env, sent, ai, files, smtp, post, msg, texts };
}

describe("voice, images and CV", () => {
	it("transcribes a voice message and answers it", async () => {
		const t = setup();
		t.files["v1"] = { path: "voice/file_1.oga", bytes: new Uint8Array([1, 2, 3]) };
		await t.msg({ voice: { file_id: "v1", file_size: 3, duration: 2, mime_type: "audio/ogg" } });
		expect(t.texts()[0]).toContain("سمعت");
		expect(t.texts()[0]).toContain("كرواتيا");
		expect(t.texts().at(-1)).toBe("جواب المشرف");
		expect(t.ai).toEqual(["stt", "chat"]);
	});

	it("explains clearly when no speech provider is configured", async () => {
		const t = setup({ GROQ_API_KEY: undefined });
		t.files["v1"] = { path: "voice/a.oga", bytes: new Uint8Array([1]) };
		await t.msg({ voice: { file_id: "v1", file_size: 1 } });
		expect(t.texts().at(-1)).toContain("GROQ_API_KEY");
	});

	it("reads a photo with Gemini", async () => {
		const t = setup({ GEMINI_API_KEY: "k" });
		t.files["p_big"] = { path: "photos/big.jpg", bytes: new Uint8Array([9, 9]) };
		await t.msg({ photo: [{ file_id: "p_small", file_size: 1, width: 90, height: 90 }, { file_id: "p_big", file_size: 2, width: 1280, height: 960 }], caption: "شنو هذا؟" });
		expect(t.texts().at(-1)).toContain("فندق A");
		expect(t.ai).toEqual(["vision"]);
	});

	it("saves a PDF CV with /cv en and refuses other documents", async () => {
		const t = setup();
		t.files["d1"] = { path: "documents/cv.pdf", bytes: new Uint8Array([37, 80, 68, 70]) };
		await t.msg({ document: { file_id: "d1", file_name: "SeifoCV.pdf", mime_type: "application/pdf", file_size: 4 }, caption: "/cv en" });
		expect(t.texts().at(-1)).toContain("تحفظ الـ CV الإنجليزي");
		expect((await outbox.getCvFor(t.env.DB, "en"))?.filename).toBe("SeifoCV.pdf");
		await t.msg({ document: { file_id: "d1", file_name: "SeifoCV-FR.pdf", mime_type: "application/pdf", file_size: 4 } });
		expect(t.texts().at(-1)).toContain("تحفظ الـ CV الفرنسي");
		expect((await outbox.getCvFor(t.env.DB, "fr"))?.filename).toBe("SeifoCV-FR.pdf");
		await t.msg({ document: { file_id: "d1", file_name: "x.docx", mime_type: "application/msword", file_size: 4 } });
		expect(t.texts().at(-1)).toContain("PDF");
	});
});

describe("email outbox with approval buttons", () => {
	it("drafts, waits for the button, sends once with the CV, and never twice", async () => {
		const t = setup({ GMAIL_ADDRESS: "sifano33rd@gmail.com", GMAIL_APP_PASSWORD: "abcd efgh ijkl mnop" });
		await outbox.saveCv(t.env.DB, "en", "SeifoCV.pdf", "application/pdf", new Uint8Array([37, 80, 68, 70]));
		await t.msg({ text: "/compose jobs@hotel-a.hr apply for front desk 2027" });
		const previewCall = t.sent.filter((s) => s.method === "sendMessage").at(-1)!;
		const preview = String(previewCall.body.text);
		expect(preview).toContain("مسودة #1");
		expect(preview).toContain("إلى: jobs@hotel-a.hr");
		expect(preview).toContain("sifano33rd@gmail.com");
		expect(preview).not.toContain("fake@made-up.com"); // invented email removed
		const kb = (previewCall.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
		expect(kb.flat().map((b) => b.callback_data)).toEqual(["ob:cv:1", "ob:send:1", "ob:cancel:1"]);
		expect(t.smtp.connects()).toBe(0); // nothing sent yet

		const press = (data: string, from = 7) =>
			t.post({ callback_query: { id: "cb", from: { id: from }, message: { message_id: 50, chat: { id: 7 } }, data } });
		await press("ob:cv:1", 999); // stranger: ignored
		expect(t.smtp.connects()).toBe(0);
		await press("ob:cv:1");
		expect(t.smtp.connects()).toBe(1);
		expect(t.texts().at(-1)).toContain("تبعث الإيميل #1");
		expect(t.smtp.data()).toContain('filename="SeifoCV.pdf"');
		expect((await outbox.getOutbox(t.env.DB, 1))?.status).toBe("sent");
		expect(await listContacted(t.env.DB)).toContain("jobs@hotel-a.hr");
		expect(t.sent.some((s) => s.method === "editMessageReplyMarkup")).toBe(true);

		await press("ob:send:1");
		expect(t.smtp.connects()).toBe(1);
		expect(t.texts().at(-1)).toContain("تبعثت من قبل");

		await t.msg({ text: "/outbox" });
		expect(t.texts().at(-1)).toContain("#1 [تبعثت]");
	});

	it("does not send without Gmail settings, and cancel works", async () => {
		const t = setup();
		await t.msg({ text: "/compose hr@hotel.it candidatura reception" });
		expect(t.texts().at(-1)).toContain("الإرسال ماهوش مفعل");
		await t.post({ callback_query: { id: "c", from: { id: 7 }, message: { message_id: 3, chat: { id: 7 } }, data: "ob:send:1" } });
		expect(t.texts().at(-1)).toContain("GMAIL_APP_PASSWORD");
		expect(t.smtp.connects()).toBe(0);
		await t.post({ callback_query: { id: "c", from: { id: 7 }, message: { message_id: 3, chat: { id: 7 } }, data: "ob:cancel:1" } });
		expect(t.texts().at(-1)).toContain("تلغات");
	});

	it("respects the daily limit", async () => {
		const t = setup({ GMAIL_ADDRESS: "a@gmail.com", GMAIL_APP_PASSWORD: "p", EMAIL_DAILY_LIMIT: "1" });
		await t.msg({ text: "/compose a@one.com apply" });
		await t.msg({ text: "/compose b@two.com apply" });
		const press = (d: string) => t.post({ callback_query: { id: "c", from: { id: 7 }, data: d } });
		await press("ob:send:1");
		await press("ob:send:2");
		expect(t.smtp.connects()).toBe(1);
		expect(t.texts().at(-1)).toContain("الحد اليومي");
	});
});

describe("MCP client", () => {
	it("loads only valid https servers", () => {
		const s = loadMcpServers(JSON.stringify([{ name: "zap", url: "https://mcp.example.org/mcp", token_secret: "MCP_T" }, { name: "bad", url: "http://localhost/x" }, { name: "x y", url: "https://a.com" }]));
		expect(s.map((x) => x.name)).toEqual(["zap"]);
		expect(loadMcpServers("not json")).toEqual([]);
	});

	it("parses SSE and JSON responses", () => {
		expect(parseRpcResponse('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":1}}\n\n', "text/event-stream", 2)).toEqual({ jsonrpc: "2.0", id: 2, result: { ok: 1 } });
		expect(parseRpcResponse('{"jsonrpc":"2.0","id":3,"error":{"message":"nope"}}', "application/json", 3)?.error?.message).toBe("nope");
	});

	it("/mcp tools and /mcp call over Streamable HTTP with session id and token", async () => {
		const t = setup({ MCP_SERVERS: JSON.stringify([{ name: "demo", url: "https://mcp.demo.org/mcp", token_secret: "MCP_TOKEN_DEMO", allow: ["search"] }]) } as Partial<BotEnv>);
		(t.env as unknown as Record<string, string>).MCP_TOKEN_DEMO = "secret-token";
		const seen: Array<{ method: string; session: string | null; auth: string | null }> = [];
		const base = (t as unknown as { env: BotEnv }).env;
		const realFetch = globalThis.fetch;
		void realFetch;
		const mcpFetch = (async (url: string, init?: RequestInit) => {
			if (!url.startsWith("https://mcp.demo.org/")) return new Response("x", { status: 404 });
			const h = new Headers(init?.headers);
			const body = JSON.parse(String(init?.body));
			seen.push({ method: body.method, session: h.get("mcp-session-id"), auth: h.get("authorization") });
			if (body.method === "initialize") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18" } }), { headers: { "content-type": "application/json", "mcp-session-id": "S1" } });
			if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
			if (body.method === "tools/list")
				return new Response(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "search", description: "Search" }, { name: "delete_all", description: "Danger" }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
			if (body.method === "tools/call") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `found ${body.params.arguments.q}` }] } }), { headers: { "content-type": "application/json" } });
			return new Response("?", { status: 400 });
		}) as unknown as typeof fetch;
		const { handleCommand } = await import("../worker/bot/commands");
		const ctx = { env: base, updateId: 1, chatId: 7, fetchImpl: mcpFetch };
		const tools = String(await handleCommand("mcp", "tools demo", ctx));
		expect(tools).toContain("search");
		expect(tools).toContain("delete_all (ممنوعة)");
		expect(seen.find((s) => s.method === "tools/list")?.session).toBe("S1");
		expect(seen[0].auth).toBe("Bearer secret-token");
		expect(String(await handleCommand("mcp", 'call demo search {"q":"hotels"}', ctx))).toContain("found hotels");
		expect(String(await handleCommand("mcp", "call demo delete_all {}", ctx))).toContain("ماهيش في القائمة المسموحة");
		expect(String(await handleCommand("mcp", "call demo search [1]", ctx))).toContain("JSON object");
	});

describe("adding MCP servers from Telegram", () => {
	it("/mcp add stores the server, deletes the message, and /mcp lists it with the key hidden", async () => {
		const t = setup();
		const { withConfig } = await import("../worker/db/config");
		await withConfig(t.env); // schema
		const url = "https://mcp.zapier.com/api/mcp/s/ABCDEFGHIJKLMNOPQRSTUVWX12345/mcp";
		await t.msg({ text: `/mcp add Zapier ${url}` });
		expect(t.sent.some((s) => s.method === "deleteMessage")).toBe(true);
		expect(t.texts().at(-1)).toContain("تزاد zapier");
		const env2 = await withConfig({ ...t.env, MCP_SERVERS_USER: undefined });
		expect(env2.MCP_SERVERS_USER).toContain("mcp.zapier.com");
		const { handleCommand } = await import("../worker/bot/commands");
		const list = String(await handleCommand("mcp", "", { env: env2, updateId: 1, chatId: 7 }));
		expect(list).toContain("zapier: mcp.zapier.com");
		expect(list).not.toContain("ABCDEFGHIJKLMNOPQRSTUVWX12345");
		await t.msg({ text: "/mcp add bad http://localhost/x" });
		expect(t.texts().at(-1)).toContain("استعمل");
		await t.msg({ text: "/mcp del zapier" });
		expect(t.texts().at(-1)).toContain("تنحى zapier");
	});
});
});
