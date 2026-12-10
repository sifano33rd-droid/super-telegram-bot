/** Build an RFC 5322 / MIME message (UTF-8 text + optional PDF attachment). */
import { bytesToBase64, utf8ToBase64 } from "../media/b64";

export interface MailInput {
	fromAddr: string;
	fromName: string;
	to: string;
	subject: string;
	text: string;
	attachment?: { filename: string; mime: string; data: Uint8Array };
	date?: Date;
}

export function encodeWord(s: string): string {
	return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${utf8ToBase64(s)}?=`;
}

function wrap76(b64: string): string {
	return (b64.match(/.{1,76}/g) ?? [""]).join("\r\n");
}

function safeHeader(s: string): string {
	return s.replace(/[\r\n]+/g, " ").trim();
}

export function buildMime(m: MailInput): string {
	const boundary = `----=_sab_${crypto.randomUUID().replace(/-/g, "")}`;
	const domain = m.fromAddr.split("@")[1] ?? "localhost";
	const headers = [
		`From: ${encodeWord(safeHeader(m.fromName))} <${m.fromAddr}>`,
		`To: <${m.to}>`,
		`Subject: ${encodeWord(safeHeader(m.subject))}`,
		`Date: ${(m.date ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
		`Message-ID: <${crypto.randomUUID()}@${domain}>`,
		"MIME-Version: 1.0",
	];
	const textPart = [
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: base64",
		"",
		wrap76(utf8ToBase64(m.text.replace(/\r?\n/g, "\r\n"))),
	].join("\r\n");
	if (!m.attachment) return [...headers, textPart].join("\r\n") + "\r\n";
	const fname = safeHeader(m.attachment.filename).replace(/"/g, "");
	return (
		[
			...headers,
			`Content-Type: multipart/mixed; boundary="${boundary}"`,
			"",
			`--${boundary}`,
			textPart,
			`--${boundary}`,
			`Content-Type: ${m.attachment.mime}; name="${fname}"`,
			"Content-Transfer-Encoding: base64",
			`Content-Disposition: attachment; filename="${fname}"`,
			"",
			wrap76(bytesToBase64(m.attachment.data)),
			`--${boundary}--`,
		].join("\r\n") + "\r\n"
	);
}
