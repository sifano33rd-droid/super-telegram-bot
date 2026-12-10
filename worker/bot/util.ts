/** Pure helpers (no Cloudflare APIs) so they can be unit tested in Node. */

/** Constant-time string comparison to avoid timing leaks on the webhook secret. */
export function timingSafeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder();
	const x = enc.encode(a);
	const y = enc.encode(b);
	let diff = x.length ^ y.length;
	const len = Math.max(x.length, y.length);
	for (let i = 0; i < len; i++) {
		diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
	}
	return diff === 0;
}

/** Split long text into Telegram-sized chunks (limit 4096), preferring line breaks. */
export function splitMessage(text: string, max = 4000): string[] {
	const out: string[] = [];
	let rest = text.trim();
	if (!rest) return [""];
	while (rest.length > max) {
		let cut = rest.lastIndexOf("\n", max);
		if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
		if (cut < max * 0.5) cut = max;
		out.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) out.push(rest);
	return out;
}

export interface ParsedCommand {
	command: string | null;
	args: string;
}

/** Parse "/cmd@BotName some args" into { command: "cmd", args: "some args" }. */
export function parseCommand(text: string): ParsedCommand {
	const t = text.trim();
	const m = /^\/([a-zA-Z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(t);
	if (!m) return { command: null, args: t };
	return { command: m[1].toLowerCase(), args: (m[2] ?? "").trim() };
}

export function isArabic(text: string): boolean {
	return /[\u0600-\u06FF]/.test(text);
}

/** Short, stable hash (FNV-1a) used for idempotency keys. Not for security. */
export function hashText(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

/** Remove anything that looks like a secret before logging. */
export function redact(text: string, secrets: Array<string | undefined>): string {
	let out = text;
	for (const s of secrets) {
		if (s && s.length >= 6) out = out.split(s).join("[REDACTED]");
	}
	return out;
}
