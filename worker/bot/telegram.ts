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

export interface TgUpdate {
	update_id: number;
	message?: TgMessage;
	edited_message?: TgMessage;
}

export interface TgMessage {
	message_id: number;
	from?: { id: number; is_bot?: boolean; first_name?: string };
	chat: { id: number; type: string };
	text?: string;
	caption?: string;
}
