/** Telegram webhook entry point: verify, authorise, de-duplicate, rate-limit, then process in the background. */
import type { BotEnv, WaitUntilCtx } from "./env";
import { parseCommand, timingSafeEqual } from "./util";
import { answerCallback, clearButtons, sendText, sendTyping, sendWithButtons, type TgMessage, type TgUpdate } from "./telegram";
import { handleCommand, runTask, type CommandReply } from "./commands";
import * as store from "../db/store";
import { downloadTelegramFile, FileTooLargeError, TELEGRAM_MAX_DOWNLOAD } from "../media/files";
import { describeImage, MediaFailedError, transcribeAudio } from "../media/ai-media";
import { MAX_CV_BYTES, saveCv } from "../db/outbox";
import { handleOutboxButton } from "../email/flow";
import type { SmtpConnect } from "../email/smtp";
import { ensureSchema } from "../db/schema";
import { readConfig, setConfig, USER_SETTABLE, type ConfigKey } from "../db/config";
import { tgCall } from "./telegram";
import { loadMcpServers, allMcpServers, clientFor } from "../tools/mcp";
import { runChatAgent, NoToolModelError, casualPrompt } from "../agents/chat-agent";
import { isSmallTalk, cleanCasualReply, defaultGreeting } from "../agents/smalltalk";
import { chatWithFallback } from "../ai/provider";
import { routeProviders, recordOutcomes } from "../ai/router";
import { getAction, claimAction, finishAction, cancelAction } from "../db/actions";
import { audit } from "../security/audit";

export interface HandlerDeps {
	smtpConnect?: SmtpConnect;
}

export async function handleTelegramWebhook(
	request: Request,
	env: BotEnv,
	ctx: WaitUntilCtx,
	fetchImpl?: typeof fetch,
	deps: HandlerDeps = {},
): Promise<Response> {
	if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
	if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
		console.error("telegram webhook: missing configuration (secrets not set)");
		return new Response("Not configured", { status: 503 });
	}
	const got = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
	if (!timingSafeEqual(got, env.TELEGRAM_WEBHOOK_SECRET)) {
		return new Response("Unauthorized", { status: 401 });
	}
	let update: TgUpdate;
	try {
		update = (await request.json()) as TgUpdate;
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	if (typeof update.update_id !== "number") return new Response("ok");
	if (!env.ALLOWED_USER_ID) {
		// Setup mode: "/claim <code>" from the setup page makes the sender the owner.
		// Anyone else only gets their own numeric ID. Nothing else is processed.
		const m = update.message;
		if (m?.from?.id && m.chat?.id) ctx.waitUntil(handleClaim(env, m, fetchImpl ?? fetch).catch(() => undefined));
		return new Response("ok");
	}
	const allowed = String(env.ALLOWED_USER_ID).trim();
	if (update.callback_query) {
		if (String(update.callback_query.from?.id ?? "") !== allowed) return new Response("ok");
		ctx.waitUntil(processCallback(env, update, fetchImpl, deps));
		return new Response("ok");
	}
	const msg = update.message;
	if (!msg) return new Response("ok");
	if (String(msg.from?.id ?? "") !== allowed) {
		// Ignore strangers silently: no reply, no processing.
		console.warn("telegram webhook: ignored message from unauthorised user");
		return new Response("ok");
	}
	// Answer Telegram fast; do the work in the background.
	ctx.waitUntil(processMessage(env, update, fetchImpl));
	return new Response("ok");
}

async function handleClaim(env: BotEnv, m: TgMessage, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	const text = (m.text ?? "").trim();
	const claim = /^\/claim(?:@\w+)?\s+(\d{6})$/.exec(text);
	if (claim && env.DB) {
		await ensureSchema(env.DB);
		const cfg = await readConfig(env.DB, env.MASTER_KEY);
		if (!cfg.ALLOWED_USER_ID && cfg.CLAIM_CODE && cfg.CLAIM_CODE === claim[1]) {
			await setConfig(env.DB, { ALLOWED_USER_ID: String(m.from!.id), CLAIM_CODE: null }, env.MASTER_KEY);
			await audit(env.DB, { actor: "owner", action: "bot.claim", status: "ok" });
			await sendText(token, m.chat.id, "تم. البوت ولا تاعك انت برك. ابعث /help باش تشوف الأوامر، ولا ابعثلي أي سؤال.", f);
			return;
		}
		await sendText(token, m.chat.id, "الكود غالط ولا تستعمل من قبل.", f);
		return;
	}
	await sendText(
		token,
		m.chat.id,
		`رقمك في Telegram هو: ${m.from!.id}\nإذا انت صاحب البوت: ابعث /claim والكود اللي بان في صفحة التثبيت.`,
		f,
	);
}

const SETKEY_ALIASES: Record<string, ConfigKey> = {
	gemini: "GEMINI_API_KEY",
	groq: "GROQ_API_KEY",
	tavily: "TAVILY_API_KEY",
	brave: "BRAVE_API_KEY",
	gmail: "GMAIL_ADDRESS",
	gmailpass: "GMAIL_APP_PASSWORD",
	gmail_password: "GMAIL_APP_PASSWORD",
};

/** "/setkey gemini AIza..." saves a key in D1 and deletes the message so the key does not stay in the chat. */
async function handleSetKey(env: BotEnv, msg: TgMessage, args: string, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	const [rawName, ...rest] = args.trim().split(/\s+/);
	const value = rest.join(" ").trim();
	const name = (SETKEY_ALIASES[(rawName ?? "").toLowerCase()] ?? (rawName ?? "").toUpperCase()) as ConfigKey;
	try {
		await tgCall(token, "deleteMessage", { chat_id: msg.chat.id, message_id: msg.message_id }, f);
	} catch {
		// best effort
	}
	if (!rawName || !USER_SETTABLE.includes(name)) {
		await sendText(token, msg.chat.id, "استعمل: /setkey gemini المفتاح\nالأسامي: gemini، groq، tavily، brave، gmail، gmailpass", f);
		return;
	}
	if (value === "-" || value.toLowerCase() === "delete") {
		await setConfig(env.DB, { [name]: null }, env.MASTER_KEY);
		await audit(env.DB, { actor: "owner", action: "config.delete", target: name, status: "ok" });
		await sendText(token, msg.chat.id, `تنحى ${name}.`, f);
		return;
	}
	if (!value) {
		await sendText(token, msg.chat.id, `اكتب المفتاح من بعد الاسم: /setkey ${rawName} ...`, f);
		return;
	}
	await setConfig(env.DB, { [name]: value }, env.MASTER_KEY);
	await audit(env.DB, { actor: "owner", action: "config.set", target: name, status: "ok", detail: env.MASTER_KEY ? "encrypted" : "plain (no MASTER_KEY)" });
	await sendText(token, msg.chat.id, `تحفظ ${name} (ومسحت رسالتك باش المفتاح ما يبقاش في الشات). شوف /status`, f);
}

/** "/mcp add <name> <https url> [token]" and "/mcp del <name>": stored in D1; the message is deleted (URLs often hold a key). */
async function handleMcpEdit(env: BotEnv, msg: TgMessage, action: string, rest: string, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	try {
		await tgCall(token, "deleteMessage", { chat_id: msg.chat.id, message_id: msg.message_id }, f);
	} catch {
		// best effort
	}
	const list = loadMcpServers((await readConfig(env.DB, env.MASTER_KEY)).MCP_SERVERS_USER);
	const [rawName, url, bearer] = rest.trim().split(/\s+/);
	const name = (rawName ?? "").toLowerCase();
	if (action === "del") {
		const left = list.filter((s) => s.name !== name);
		await setConfig(env.DB, { MCP_SERVERS_USER: left.length ? JSON.stringify(left) : null }, env.MASTER_KEY);
		await audit(env.DB, { actor: "owner", action: "mcp.remove", target: name, status: "ok" });
		await sendText(token, msg.chat.id, left.length < list.length ? `تنحى ${name}.` : `ما لقيتش ${name}.`, f);
		return;
	}
	const candidate = { name, url: url ?? "", ...(bearer ? { token: bearer } : {}) };
	if (!loadMcpServers(JSON.stringify([candidate])).length) {
		await sendText(token, msg.chat.id, "استعمل: /mcp add zapier https://mcp.zapier.com/...\n(الاسم: حروف إنجليزية وأرقام، والرابط لازم يبدا بـ https)", f);
		return;
	}
	const next = [...list.filter((s) => s.name !== name), candidate];
	await setConfig(env.DB, { MCP_SERVERS_USER: JSON.stringify(next) }, env.MASTER_KEY);
	await audit(env.DB, { actor: "owner", action: "mcp.add", target: name, status: "ok" });
	await sendText(token, msg.chat.id, `تزاد ${name} (ومسحت رسالتك على خاطر الرابط فيه مفتاح). جرب: /mcp tools ${name}`, f);
}

async function sendReply(token: string, chatId: number, reply: CommandReply, f: typeof fetch): Promise<void> {
	if (typeof reply === "string") return sendText(token, chatId, reply, f);
	if (reply.buttons?.length) return sendWithButtons(token, chatId, reply.text, reply.buttons, f);
	return sendText(token, chatId, reply.text, f);
}

const replyText = (r: CommandReply) => (typeof r === "string" ? r : r.text);

/** Text (typed or transcribed) goes through commands or the Supervisor. */
async function respondToText(env: BotEnv, chatId: number, updateId: number, text: string, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	await sendTyping(token, chatId, f);
	const { command, args } = parseCommand(text);
	let reply: CommandReply;
	if (command) {
		reply = await handleCommand(command, args, { env, updateId, chatId, fetchImpl: f });
	} else {
		// Natural chat: the model picks the tools itself (search, pages, memory, email drafts, MCP apps).
		let extra: Array<{ text: string; buttons?: import("./telegram").Button[][] }> = [];
		try {
			const r = await runChatAgent(env, text, { fetchImpl: f, chatId });
			reply = r.text;
			extra = r.extra;
		} catch (err) {
			if (!(err instanceof NoToolModelError)) console.error("chat agent failed:", err instanceof Error ? err.message : "unknown");
			reply = isSmallTalk(text) ? await casualFallback(env, text, f) : await runTask("supervisor", text, { env, updateId, fetchImpl: f });
		}
		await store.addMessage(env.DB, "user", text);
		await store.addMessage(env.DB, "assistant", replyText(reply));
		await sendReply(token, chatId, reply, f);
		for (const x of extra) await sendReply(token, chatId, x, f);
		return;
	}
	await sendReply(token, chatId, reply, f);
}

/** Approve or cancel an MCP action prepared by the chat agent. Runs at most once. */
async function handleActionButton(env: BotEnv, data: string, f: typeof fetch): Promise<string> {
	const m = /^ac:(ok|no):(\d+)$/.exec(data);
	if (!m) return "زر ماهوش معروف.";
	const id = Number(m[2]);
	const row = await getAction(env.DB, id);
	if (!row) return `ما لقيتش الطلب #${id}.`;
	if (m[1] === "no") {
		const ok = await cancelAction(env.DB, id);
		if (ok) await audit(env.DB, { actor: "owner", action: "action.cancel", target: `${row.server}/${row.tool}`, status: "ok", detail: `#${id}` });
		return ok ? `تلغى الطلب #${id}.` : `الطلب #${id} ماهوش يستنى.`;
	}
	if (!(await claimAction(env.DB, id))) return `الطلب #${id} تنفذ ولا تلغى من قبل.`;
	const cfg = allMcpServers(env).find((s) => s.name === row.server);
	if (!cfg) {
		await finishAction(env.DB, id, "failed", "server missing");
		return `الخادم ${row.server} ماهوش مربوط.`;
	}
	try {
		const client = clientFor(env as unknown as Record<string, unknown>, cfg, f);
		await client.initialize();
		const out = await client.callTool(row.tool, JSON.parse(row.args) as Record<string, unknown>);
		await finishAction(env.DB, id, "done", out);
		await audit(env.DB, { actor: "owner", action: "action.approve", target: `${row.server}/${row.tool}`, status: "ok", detail: `#${id}` });
		await store.addMessage(env.DB, "assistant", `(نفذت الطلب #${id}: ${row.server}/${row.tool})`);
		return `تم الطلب #${id}.\n${out.slice(0, 1500)}`;
	} catch (err) {
		const msg = err instanceof Error ? err.message.slice(0, 300) : "خطأ";
		await finishAction(env.DB, id, "failed", msg);
		await audit(env.DB, { actor: "owner", action: "action.approve", target: `${row.server}/${row.tool}`, status: "failed", detail: `#${id} ${msg}` });
		return `ما تنفذش الطلب #${id}: ${msg}`;
	}
}

export async function processMessage(env: BotEnv, update: TgUpdate, fetchImpl?: typeof fetch): Promise<void> {
	const msg = update.message!;
	const token = env.TELEGRAM_BOT_TOKEN!;
	const chatId = msg.chat.id;
	const f = fetchImpl ?? fetch;
	try {
		await ensureSchema(env.DB);
		if (!(await store.markUpdateProcessed(env.DB, update.update_id))) return; // Telegram retry
		const limit = Number(env.RATE_LIMIT_PER_MINUTE || "20");
		if (!(await store.checkRateLimit(env.DB, String(msg.from?.id), limit))) {
			await sendText(token, chatId, "بزاف رسائل في دقيقة وحدة. استنى شوية وعاود.", f);
			return;
		}
		const audio = msg.voice ?? msg.audio ?? msg.video_note ?? (msg.document?.mime_type?.startsWith("audio/") ? msg.document : undefined);
		const image = msg.photo?.length ? pickPhoto(msg.photo) : msg.document?.mime_type?.startsWith("image/") ? msg.document : undefined;
		if (audio) return await handleVoice(env, msg, audio, update.update_id, f);
		if (image) return await handleImage(env, msg, image, f);
		if (msg.document) return await handleDocument(env, msg, f);
		const text = (msg.text ?? msg.caption ?? "").trim();
		if (!text) {
			await sendText(token, chatId, "نفهم النص، الرسائل الصوتية، الصور، وملف PDF تاع الـ CV.", f);
			return;
		}
		const sk = /^\/setkey(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
		if (sk) return await handleSetKey(env, msg, sk[1] ?? "", f);
		const me = /^\/mcp(?:@\w+)?\s+(add|del)\b([\s\S]*)$/i.exec(text);
		if (me) return await handleMcpEdit(env, msg, me[1].toLowerCase(), me[2] ?? "", f);
		await respondToText(env, chatId, update.update_id, text, f);
		if (update.update_id % 50 === 0) await store.pruneOld(env.DB);
	} catch (err) {
		console.error("telegram processing failed:", err instanceof Error ? err.message : "unknown");
		try {
			await sendText(token, chatId, "صرا مشكل داخلي. عاود من بعد شوية.", f);
		} catch {
			// nothing else to do
		}
	}
}

/** Largest photo size that is still small enough for the vision models. */
function pickPhoto(sizes: NonNullable<TgMessage["photo"]>) {
	const sorted = [...sizes].sort((a, b) => (b.file_size ?? b.width ?? 0) - (a.file_size ?? a.width ?? 0));
	return sorted.find((p) => (p.file_size ?? 0) <= 3_500_000) ?? sorted[sorted.length - 1];
}

async function handleVoice(env: BotEnv, msg: TgMessage, file: NonNullable<TgMessage["voice"]>, updateId: number, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	const chatId = msg.chat.id;
	await sendTyping(token, chatId, f);
	let transcript: string;
	try {
		const { bytes, path } = await downloadTelegramFile(token, file.file_id, Math.min(TELEGRAM_MAX_DOWNLOAD, 19 * 1024 * 1024), f);
		const mime = file.mime_type || (path.endsWith(".mp3") ? "audio/mpeg" : path.endsWith(".mp4") ? "video/mp4" : "audio/ogg");
		const filename = path.split("/").pop() || "voice.ogg";
		const res = await transcribeAudio(env, bytes, mime, filename, f);
		await store.logProviderAttempts(env.DB, res.attempts);
		transcript = res.text.trim().slice(0, 4000);
	} catch (err) {
		if (err instanceof MediaFailedError) await store.logProviderAttempts(env.DB, err.attempts);
		const why = err instanceof FileTooLargeError ? "الملف كبير بزاف (أكثر من 20MB)." : err instanceof MediaFailedError ? "مزودي تحويل الصوت ما جاوبوش (تحقق من GROQ_API_KEY ولا GEMINI_API_KEY)." : "ما قدرتش نحمّل الصوت.";
		await sendText(token, chatId, `ما فهمتش الرسالة الصوتية: ${why}`, f);
		return;
	}
	if (!transcript) {
		await sendText(token, chatId, "ما سمعت والو في الرسالة الصوتية. عاود بصوت أوضح.", f);
		return;
	}
	await sendText(token, chatId, `سمعت: "${transcript}"`, f);
	await respondToText(env, chatId, updateId, transcript, f);
}

async function handleImage(env: BotEnv, msg: TgMessage, file: NonNullable<TgMessage["document"]>, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	const chatId = msg.chat.id;
	await sendTyping(token, chatId, f);
	const question = (msg.caption ?? "").trim();
	try {
		const { bytes, path } = await downloadTelegramFile(token, file.file_id, 10 * 1024 * 1024, f);
		const mime = file.mime_type || (path.endsWith(".png") ? "image/png" : path.endsWith(".webp") ? "image/webp" : "image/jpeg");
		const res = await describeImage(env, bytes, mime, question, f);
		await store.logProviderAttempts(env.DB, res.attempts);
		await store.addMessage(env.DB, "user", `[صورة] ${question}`.trim());
		await store.addMessage(env.DB, "assistant", res.text.slice(0, 4000));
		await sendText(token, chatId, res.text, f);
	} catch (err) {
		if (err instanceof MediaFailedError) await store.logProviderAttempts(env.DB, err.attempts);
		const why = err instanceof FileTooLargeError ? "الصورة كبيرة بزاف (أكثر من 10MB)." : err instanceof MediaFailedError ? "مزودي الصور ما جاوبوش (تحقق من GEMINI_API_KEY ولا GROQ_API_KEY)." : "ما قدرتش نحمّل الصورة.";
		await sendText(token, chatId, `ما قدرتش نقرا الصورة: ${why}`, f);
	}
}

/** PDF with caption "/cv en" (or fr, de, it) is saved as the CV for that language. */
async function handleDocument(env: BotEnv, msg: TgMessage, f: typeof fetch): Promise<void> {
	const token = env.TELEGRAM_BOT_TOKEN!;
	const chatId = msg.chat.id;
	const doc = msg.document!;
	if (doc.mime_type !== "application/pdf") {
		await sendText(token, chatId, "نقرا الصور والصوت والنص. الـ CV ابعثو PDF.", f);
		return;
	}
	const lang = cvLang(msg.caption ?? "", doc.file_name ?? "");
	if ((doc.file_size ?? 0) > MAX_CV_BYTES) {
		await sendText(token, chatId, `الـ CV كبير بزاف (الحد ${Math.round(MAX_CV_BYTES / 1024)} KB). صغّرو (Compress PDF) وعاود.`, f);
		return;
	}
	try {
		const { bytes } = await downloadTelegramFile(token, doc.file_id, MAX_CV_BYTES, f);
		const name = (doc.file_name || `CV-${lang}.pdf`).replace(/[^\w.\- ]/g, "_").slice(0, 80);
		await saveCv(env.DB, lang, name, "application/pdf", bytes);
		const other = lang === "fr" ? "بالإنجليزية" : "بالفرنسية";
		await sendText(token, chatId, `تحفظ الـ CV ${lang === "fr" ? "الفرنسي" : lang === "en" ? "الإنجليزي" : `(${lang})`}: ${name}. يتبعث وحدو مع الإيميلات كي تضغط "ابعث مع CV". إذا عندك CV ${other}، ابعثو تاني.`, f);
	} catch (err) {
		const why = err instanceof FileTooLargeError ? "كبير بزاف." : "ما قدرتش نحمّلو.";
		await sendText(token, chatId, `ما تحفظش الـ CV: ${why}`, f);
	}
}

export async function processCallback(env: BotEnv, update: TgUpdate, fetchImpl?: typeof fetch, deps: HandlerDeps = {}): Promise<void> {
	const cq = update.callback_query!;
	const token = env.TELEGRAM_BOT_TOKEN!;
	const f = fetchImpl ?? fetch;
	const chatId = cq.message?.chat.id ?? Number(env.ALLOWED_USER_ID);
	try {
		await ensureSchema(env.DB);
		if (!(await store.markUpdateProcessed(env.DB, update.update_id))) return;
		await answerCallback(token, cq.id, "راني نخدم...", f);
		const data = cq.data ?? "";
		if (data.startsWith("ac:")) {
			const r = await handleActionButton(env, data, f);
			if (cq.message) await clearButtons(token, chatId, cq.message.message_id, f);
			await sendText(token, chatId, r, f);
			return;
		}
		if (!data.startsWith("ob:")) return;
		const result = await handleOutboxButton(env, data, deps.smtpConnect, fetchImpl);
		if (cq.message && !result.includes("تعاود من")) await clearButtons(token, chatId, cq.message.message_id, f);
		await sendText(token, chatId, result, f);
	} catch (err) {
		console.error("callback failed:", err instanceof Error ? err.message : "unknown");
		try {
			await sendText(token, chatId, "صرا مشكل داخلي في الزر. شوف /outbox", f);
		} catch {
			// ignore
		}
	}
}

/** Which CV this PDF is: from the caption or file name (FR/French/francais), English by default. */
export function cvLang(caption: string, fileName: string): string {
	const c = caption.trim().toLowerCase();
	const tag = /\b(en|fr|de|it|es)\b/.exec(c)?.[1];
	if (tag) return tag;
	if (/فرنس|fran[cç]ais|french/.test(c)) return "fr";
	if (/انجليز|إنجليز|english|anglais/.test(c)) return "en";
	const n = fileName.toLowerCase();
	if (/(^|[^a-z])(fr|french|francais|français)([^a-z]|$)/.test(n)) return "fr";
	if (/(^|[^a-z])(de|deutsch|german)([^a-z]|$)/.test(n)) return "de";
	if (/(^|[^a-z])(it|italiano|italian)([^a-z]|$)/.test(n)) return "it";
	return "en";
}

/** Greeting when the tool-capable models failed: any provider (incl. Workers AI), casual prompt, no history, guarded. */
async function casualFallback(env: BotEnv, text: string, f: typeof fetch): Promise<string> {
	try {
		const providers = await routeProviders(env, "light");
		const res = await chatWithFallback(
			providers,
			[
				{ role: "system", content: casualPrompt() },
				{ role: "user", content: text },
			],
			{ fetchImpl: f, ai: env.AI as never, timeoutMs: 12000 } as never,
		);
		await recordOutcomes(env.DB, res.attempts);
		return cleanCasualReply(res.text, text);
	} catch {
		return defaultGreeting(text);
	}
}
