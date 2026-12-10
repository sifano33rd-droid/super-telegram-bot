/** Minimal Telegram Bot API client. Plain text only (no parse_mode) to avoid formatting errors. */
import { splitMessage } from "./util";

const API = "https://api.telegram.org";

export async function tgCall(token: string, method: string, body: unknown, fetchImpl: typeof fetch = fetch): Promise<boolean> {
	const res = await fetchImpl(`${API}/bot${token}/${method}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	// Never log the URL: it contains the bot token.
	return res.ok;
}

export async function sendText(token: string, chatId: number, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
	for (const chunk of splitMessage(text)) {
		await tgCall(token, "sendMessage", { chat_id: chatId, text: chunk, disable_web_page_preview: true }, fetchImpl);
	}
}

export async function sendTyping(token: string, chatId: number, fetchImpl: typeof fetch = fetch): Promise<void> {
	try {
		await tgCall(token, "sendChatAction", { chat_id: chatId, action: "typing" }, fetchImpl);
	} catch {
		// typing indicator is cosmetic
	}
}

export interface Button {
	text: string;
	callback_data: string;
}

/** Send text; the last chunk carries the inline buttons. */
export async function sendWithButtons(token: string, chatId: number, text: string, buttons: Button[][], fetchImpl: typeof fetch = fetch): Promise<void> {
	const chunks = splitMessage(text);
	for (let i = 0; i < chunks.length; i++) {
		const body: Record<string, unknown> = { chat_id: chatId, text: chunks[i], disable_web_page_preview: true };
		if (i === chunks.length - 1 && buttons.length) body.reply_markup = { inline_keyboard: buttons };
		await tgCall(token, "sendMessage", body, fetchImpl);
	}
}

export async function answerCallback(token: string, callbackId: string, text: string, fetchImpl: typeof fetch = fetch): Promise<void> {
	try {
		await tgCall(token, "answerCallbackQuery", { callback_query_id: callbackId, text: text.slice(0, 190) }, fetchImpl);
	} catch {
		// cosmetic
	}
}

export async function clearButtons(token: string, chatId: number, messageId: number, fetchImpl: typeof fetch = fetch): Promise<void> {
	try {
		await tgCall(token, "editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }, fetchImpl);
	} catch {
		// cosmetic
	}
}

export interface TgFileRef {
	file_id: string;
	file_size?: number;
	mime_type?: string;
	file_name?: string;
	duration?: number;
	width?: number;
	height?: number;
}

export interface TgCallbackQuery {
	id: string;
	from: { id: number };
	message?: { message_id: number; chat: { id: number } };
	data?: string;
}

export interface TgUpdate {
	update_id: number;
	message?: TgMessage;
	edited_message?: TgMessage;
	callback_query?: TgCallbackQuery;
}

export interface TgMessage {
	message_id: number;
	from?: { id: number; is_bot?: boolean; first_name?: string };
	chat: { id: number; type: string };
	text?: string;
	caption?: string;
	voice?: TgFileRef;
	audio?: TgFileRef;
	video_note?: TgFileRef;
	photo?: TgFileRef[];
	document?: TgFileRef;
}
