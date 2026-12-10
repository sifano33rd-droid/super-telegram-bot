import { describe, it, expect } from "vitest";
import { handleTelegramWebhook } from "../worker/bot/handler";
import { handleFileLink } from "../worker/bot/file-link";
import { makeFakeD1 } from "./fake-d1";
import type { BotEnv } from "../worker/bot/env";
import { isReadOnlyTool } from "../worker/tools/mcp";
import { saveCv } from "../worker/db/outbox";

const SECRET = "s3cret";
const USER = 42;

type Step = { content?: string; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> };

function setup(script: Step[]) {
	const db = makeFakeD1();
	const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
	const mcp: Array<{ method: string; params?: Record<string, unknown> }> = [];
	const modelBodies: Array<Record<string, unknown>> = [];
	let i = 0;
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (url.startsWith("https://api.telegram.org/")) {
			sent.push({ method: url.split("/").pop()!, body: JSON.parse(String(init?.body)) });
			return new Response(JSON.stringify({ ok: true }));
		}
		if (url.startsWith("https://mcp.zapier.com/")) {
			const body = JSON.parse(String(init?.body));
			mcp.push({ method: body.method, params: body.params });
			if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
			if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
			if (body.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: '{"results":[{"id":"m1"}]}' }] } });
			return new Response("?", { status: 400 });
		}
		if (url.includes("/chat/completions")) {
			modelBodies.push(JSON.parse(String(init?.body)));
			const step = script[Math.min(i++, script.length - 1)];
			return Response.json({ choices: [{ message: { content: step.content ?? null, tool_calls: step.tool_calls } }] });
		}
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;
	const env = {
		DB: db as unknown as D1Database,
		TELEGRAM_BOT_TOKEN: "T",
		TELEGRAM_WEBHOOK_SECRET: SECRET,
		ALLOWED_USER_ID: String(USER),
		GEMINI_API_KEY: "g",
		RATE_LIMIT_PER_MINUTE: "50",
		PUBLIC_ORIGIN: "https://bot.example.workers.dev",
		MCP_SERVERS_USER: JSON.stringify([{ name: "zapier", url: "https://mcp.zapier.com/api/mcp/s/KEYKEYKEYKEYKEYKEYKEY/mcp" }]),
	} as BotEnv;
	let uid = 1;
	async function post(body: unknown) {
		const pending: Promise<unknown>[] = [];
		const req = new Request("https://x/telegram/webhook", {
			method: "POST",
			headers: { "X-Telegram-Bot-Api-Secret-Token": SECRET, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		await handleTelegramWebhook(req, env, { waitUntil: (p) => void pending.push(p) }, fetchImpl);
		await Promise.all(pending);
	}
	const say = (text: string) => post({ update_id: uid++, message: { message_id: uid, from: { id: USER }, chat: { id: USER, type: "private" }, text } });
	const press = (data: string) => post({ update_id: uid++, callback_query: { id: "cb" + uid, from: { id: USER }, data, message: { message_id: 9, chat: { id: USER } } } });
	const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => String(s.body.text ?? ""));
	const withButtons = () => sent.filter((s) => s.method === "sendMessage" && s.body.reply_markup);
	return { env, db, sent, mcp, modelBodies, say, press, texts, withButtons, fetchImpl };
}

const call = (name: string, args: unknown, id = "c1") => ({ tool_calls: [{ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }] });

describe("natural chat agent", () => {
	it("answers plain text without commands and sends tools to the model", async () => {
		const t = setup([{ content: "مرحبا سيف" }]);
		await t.say("عندي سؤال على app تاعي");
		expect(t.texts().at(-1)).toBe("مرحبا سيف");
		const names = (t.modelBodies[0].tools as Array<{ function: { name: string } }>).map((x) => x.function.name);
		expect(names).toEqual(expect.arrayContaining(["web_search", "read_page", "remember", "prepare_email", "mcp_call"]));
	});

	it("runs a tool (remember) then replies", async () => {
		const t = setup([call("remember", { fact: "Seif prefers Italy" }), { content: "حفظتها" }]);
		await t.say("تفكر بلي نحب إيطاليا");
		expect(t.texts().at(-1)).toBe("حفظتها");
		const r = await (t.db as unknown as D1Database).prepare("SELECT content FROM memory").all<{ content: string }>();
		expect(r.results.map((x) => x.content)).toContain("Seif prefers Italy");
		const msgs = t.modelBodies[1].messages as Array<{ role: string }>;
		expect(msgs.some((m) => m.role === "tool")).toBe(true);
	});

	it("reading MCP tools run directly; writing tools wait for the button and run once", async () => {
		const t = setup([
			call("mcp_call", { server: "zapier", tool: "inspect_zapier_actions", arguments: {} }, "a"),
			call("mcp_call", { server: "zapier", tool: "execute_zapier_write_action", arguments: { selected_api: "GoogleSheetsV2CLIAPI", action: "add_row", params: { a: 1 } } }, "b"),
			{ content: "اضغط على وافق" },
		]);
		await t.say("زيد سطر في الشيت");
		expect(t.mcp.filter((m) => m.method === "tools/call").map((m) => m.params?.name)).toEqual(["inspect_zapier_actions"]);
		const b = t.withButtons().at(-1)!;
		expect(String(b.body.text)).toContain("طلب موافقة #1");
		await t.press("ac:ok:1");
		expect(t.mcp.filter((m) => m.method === "tools/call").map((m) => m.params?.name)).toEqual(["inspect_zapier_actions", "execute_zapier_write_action"]);
		expect(t.texts().at(-1)).toContain("تم الطلب #1");
		await t.press("ac:ok:1");
		expect(t.texts().at(-1)).toContain("من قبل");
		expect(t.mcp.filter((m) => m.method === "tools/call").length).toBe(2);
	});

	it("prepare_email makes a draft; the button sends it through Zapier with a CV link that works", async () => {
		const t = setup([call("prepare_email", { to: "hr@hotel.example.com", subject: "Receptionist", body: "Hello \u2014 I apply.", lang: "en" }), { content: "شوف المسودة" }]);
		await saveCv(t.env.DB, "en", "SeifoCV.pdf", "application/pdf", new Uint8Array([37, 80, 68, 70]));
		await t.say("ابعث طلب عمل لـ hr@hotel.example.com");
		const draft = t.withButtons().at(-1)!;
		expect(String(draft.body.text)).toContain("hr@hotel.example.com");
		expect(String(draft.body.text)).not.toContain("\u2014");
		await t.press("ob:cv:1");
		const send = t.mcp.find((m) => m.method === "tools/call" && m.params?.name === "execute_zapier_write_action")!;
		const args = send.params!.arguments as { params: { to: string[]; file: string[] } };
		expect(args.params.to).toEqual(["hr@hotel.example.com"]);
		const link = args.params.file[0];
		expect(link.startsWith("https://bot.example.workers.dev/f/")).toBe(true);
		expect(t.texts().at(-1)).toContain("عن طريق Zapier");
		const res = await handleFileLink(new Request(link), t.env);
		expect(res.status).toBe(200);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([37, 80, 68, 70]));
		expect((await handleFileLink(new Request("https://x/f/" + "0".repeat(48) + "/a.pdf"), t.env)).status).toBe(404);
	});

	it("refuses to send email through mcp_call", async () => {
		const t = setup([call("mcp_call", { server: "zapier", tool: "execute_zapier_write_action", arguments: { tool_name: "gmail_send_email" } }), { content: "ok" }]);
		await t.say("ابعث إيميل");
		const toolMsg = (t.modelBodies[1].messages as Array<{ role: string; content: string }>).find((m) => m.role === "tool")!;
		expect(toolMsg.content).toContain("prepare_email");
		expect(t.withButtons().length).toBe(0);
	});

	it("classifies tools", () => {
		expect(isReadOnlyTool("inspect_zapier_actions")).toBe(true);
		expect(isReadOnlyTool("execute_zapier_read_action")).toBe(true);
		expect(isReadOnlyTool("list_workflows")).toBe(true);
		expect(isReadOnlyTool("execute_zapier_write_action")).toBe(false);
		expect(isReadOnlyTool("delete_workflow")).toBe(false);
		expect(isReadOnlyTool("whatever")).toBe(false);
		expect(isReadOnlyTool("whatever", { readOnlyHint: true })).toBe(true);
	});
});

describe("CV upload without commands", () => {
	it("guesses the CV language", async () => {
		const { cvLang } = await import("../worker/bot/handler");
		expect(cvLang("", "SeifoCV.pdf")).toBe("en");
		expect(cvLang("", "SeifoCV-FR.pdf")).toBe("fr");
		expect(cvLang("هذا الفرنسي", "cv.pdf")).toBe("fr");
		expect(cvLang("/cv de", "cv.pdf")).toBe("de");
	});
});

describe("orchestrator permissions in chat", () => {
	it("a research request cannot call prepare_email (denied and logged)", async () => {
		const t = setup([call("prepare_email", { to: "a@b.com", subject: "x", body: "y" }), { content: "ما نقدرش" }]);
		await t.say("ابحث وقارن أسعار الفيزا");
		const toolMsg = (t.modelBodies[1].messages as Array<{ role: string; content: string }>).find((m) => m.role === "tool")!;
		expect(toolMsg.content).toContain("permission denied");
		const log = await (t.db as unknown as D1Database).prepare("SELECT action, status FROM audit_log").all<{ action: string; status: string }>();
		expect(log.results).toContainEqual({ action: "tool.denied", status: "denied" });
		expect(t.withButtons().length).toBe(0);
	});
});


describe("greetings and casual chat (regression)", () => {
	const sysOf = (b: Record<string, unknown>) => (b.messages as Array<{ role: string; content: string }>)[0].content;
	for (const g of ["واش راك", "واش راك خويا؟", "السلام عليكم", "كيف حالك", "Hello!", "hi, how are you?", "salut ça va"]) {
		it(`"${g}" goes to the orchestrator in chat mode: no tools, no app talk`, async () => {
			const t = setup([{ content: "لاباس الحمد لله، وانت؟" }]);
			await t.say(g);
			expect(t.texts().at(-1)).toBe("لاباس الحمد لله، وانت؟");
			const body = t.modelBodies[0];
			expect(body.tools).toBeUndefined();
			const sys = sysOf(body);
			expect(sys).toContain("greeting or casual chat");
			expect(sys).toContain("Algerian Darija");
			expect(sys.toLowerCase()).not.toContain("inspect_zapier_actions");
			expect(sys).toContain("Do not mention or suggest tools");
			expect(t.mcp.length).toBe(0);
			expect(t.withButtons().length).toBe(0);
		});
	}

	it("a greeting followed by a real request is not small talk", async () => {
		const t = setup([{ content: "ok" }]);
		await t.say("السلام عليكم، شوف الإيميلات الجدد في gmail تاعي");
		const names = (t.modelBodies[0].tools as Array<{ function: { name: string } }>).map((x) => x.function.name);
		expect(names).toContain("mcp_call");
		expect(sysOf(t.modelBodies[0])).toContain("inspect_zapier_actions");
	});

	it("a research request gets web tools but no Zapier guide", async () => {
		const t = setup([{ content: "ok" }]);
		await t.say("ابحث وقارن أسعار الفيزا");
		const names = (t.modelBodies[0].tools as Array<{ function: { name: string } }>).map((x) => x.function.name);
		expect(names).toContain("web_search");
		expect(names).not.toContain("mcp_call");
		const sys = sysOf(t.modelBodies[0]);
		expect(sys).not.toContain("inspect_zapier_actions");
		expect(sys).toContain("Do not suggest tools, apps or integrations");
	});
});


describe("greetings ignore old history and survive model failure", () => {
	it("does not send earlier messages (e.g. a past Zapier menu) with a greeting", async () => {
		const t = setup([{ content: "لاباس الحمد لله، وانت؟" }]);
		await (t.db as unknown as D1Database).prepare("INSERT INTO messages (role, content, created_at) VALUES ('assistant', '1. Zapier 2. Gmail 3. Sheets', 1)").run();
		await t.say("واش راك");
		const msgs = t.modelBodies[0].messages as Array<{ role: string; content: string }>;
		expect(msgs.map((m) => m.role)).toEqual(["system", "user"]);
		expect(JSON.stringify(msgs)).not.toContain("1. Zapier 2. Gmail");
	});
	it("strips a Zapier menu the model still produces", async () => {
		const t = setup([{ content: "لاباس\n1. نشوف Gmail عن طريق Zapier\n2. نزيد سطر في Sheets" }]);
		await t.say("واش راك");
		expect(t.texts().at(-1)).toBe("لاباس");
	});
});
