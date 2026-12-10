/** Download files that the user sends to the bot (voice, photos, PDFs). */
const API = "https://api.telegram.org";
/** Telegram Bot API cannot download files larger than 20 MB. */
export const TELEGRAM_MAX_DOWNLOAD = 20 * 1024 * 1024;

export class FileTooLargeError extends Error {
	size: number;
	constructor(size: number) {
		super(`file too large: ${size}`);
		this.size = size;
	}
}

export async function downloadTelegramFile(
	token: string,
	fileId: string,
	maxBytes: number,
	f: typeof fetch = fetch,
): Promise<{ bytes: Uint8Array; path: string }> {
	const r = await f(`${API}/bot${token}/getFile`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ file_id: fileId }),
	});
	const j = (await r.json()) as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
	if (!j.ok || !j.result?.file_path) throw new Error("getFile failed");
	if ((j.result.file_size ?? 0) > maxBytes) throw new FileTooLargeError(j.result.file_size ?? 0);
	const d = await f(`${API}/file/bot${token}/${j.result.file_path}`);
	if (!d.ok) throw new Error(`download failed ${d.status}`);
	const bytes = new Uint8Array(await d.arrayBuffer());
	if (bytes.length > maxBytes) throw new FileTooLargeError(bytes.length);
	return { bytes, path: j.result.file_path };
}
