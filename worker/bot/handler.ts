/** Telegram webhook entry point: verify, authorise, de-duplicate, rate-limit, then process in the background. */
import type { BotEnv, WaitUntilCtx } from "./env";
import { parseCommand, timingSafeEqual } from "./util";
import { sendText, sendTyping, type TgUpdate } from "./telegram";
import { handleCommand, runTask } from "./commands";
import * as store from "../db/store";

export async function handleTelegramWebhook(
	request: Request,
	env: BotEnv,
	ctx: WaitUntilCtx,
	fetchImpl?: typeof fetch,
): Promise<Response> {
	if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
	if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.ALLOWED_USER_ID) {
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
	const msg = update.message;
	if (!msg || typeof update.update_id !== "number") return new Response("ok");
	const fromId = String(msg.from?.id ?? "");
	if (!fromId || fromId !== String(env.ALLOWED_USER_ID).trim()) {
		// Ignore strangers silently: no reply, no processing.
		console.warn("telegram webhook: ignored message from unauthorised user");
		return new Response("ok");
	}
	// Answer Telegram fast; do the work in the background.
	ctx.waitUntil(processMessage(env, update, fetchImpl));
	return new Response("ok");
}

export async function processMessage(env: BotEnv, update: TgUpdate, fetchImpl?: typeof fetch): Promise<void> {
	const msg = update.message!;
	const token = env.TELEGRAM_BOT_TOKEN!;
	const chatId = msg.chat.id;
	const f = fetchImpl ?? fetch;
	try {
		if (!(await store.markUpdateProcessed(env.DB, update.update_id))) return; // Telegram retry
		const limit = Number(env.RATE_LIMIT_PER_MINUTE || "20");
		if (!(await store.checkRateLimit(env.DB, String(msg.from?.id), limit))) {
			await sendText(token, chatId, "بزاف رسائل في دقيقة وحدة. استنى شوية وعاود.", f);
			return;
		}
		const text = (msg.text ?? msg.caption ?? "").trim();
		if (!text) {
			await sendText(token, chatId, "دروك نفهم غير النص. الصور والصوت يجيو في مرحلة جاية.", f);
			return;
		}
		await sendTyping(token, chatId, f);
		const { command, args } = parseCommand(text);
		let reply: string;
		if (command) {
			reply = await handleCommand(command, args, { env, updateId: update.update_id, chatId, fetchImpl: f });
		} else {
			await store.addMessage(env.DB, "user", text);
			reply = await runTask("supervisor", text, { env, updateId: update.update_id, fetchImpl: f });
			await store.addMessage(env.DB, "assistant", reply);
		}
		await sendText(token, chatId, reply, f);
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
