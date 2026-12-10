/**
 * Minimal SMTP client (implicit TLS, AUTH PLAIN) over any byte stream socket.
 * In production the socket comes from cloudflare:sockets (see cf-socket.ts); tests pass a fake.
 * The password is never logged or returned in errors.
 */
export interface SmtpSocket {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	close(): Promise<void>;
}

export type SmtpConnect = (host: string, port: number) => SmtpSocket;

export interface SmtpConfig {
	host: string;
	port: number;
	user: string;
	pass: string;
}

export class SmtpError extends Error {
	code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

export function dotStuff(data: string): string {
	const d = data.replace(/\r?\n/g, "\r\n");
	return (d.startsWith(".") ? "." : "") + d.replace(/\r\n\./g, "\r\n..");
}

export async function sendSmtp(
	connect: SmtpConnect,
	cfg: SmtpConfig,
	envelope: { from: string; to: string },
	data: string,
	timeoutMs = 25000,
): Promise<string> {
	const socket = connect(cfg.host, cfg.port);
	const reader = socket.readable.getReader();
	const writer = socket.writable.getWriter();
	const enc = new TextEncoder();
	const dec = new TextDecoder();
	let buf = "";

	async function readLine(): Promise<string> {
		for (;;) {
			const i = buf.indexOf("\r\n");
			if (i >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 2);
				return line;
			}
			const { value, done } = await reader.read();
			if (done) throw new SmtpError(0, "connection closed by server");
			buf += dec.decode(value, { stream: true });
		}
	}
	async function reply(): Promise<{ code: number; text: string }> {
		const lines: string[] = [];
		for (;;) {
			const l = await readLine();
			lines.push(l);
			if (/^\d{3} /.test(l) || /^\d{3}$/.test(l)) break;
		}
		return { code: Number(lines.at(-1)!.slice(0, 3)), text: lines.join(" | ").slice(0, 300) };
	}
	async function expect(codes: number[], what: string): Promise<string> {
		const r = await reply();
		if (!codes.includes(r.code)) {
			if (what === "AUTH") throw new SmtpError(r.code, "Gmail رفض الدخول: تأكد من GMAIL_ADDRESS و App Password (ماشي كلمة السر العادية).");
			throw new SmtpError(r.code, `${what} failed: ${r.text}`);
		}
		return r.text;
	}
	const write = (s: string) => writer.write(enc.encode(s));

	const run = async () => {
		await expect([220], "greeting");
		await write("EHLO sifano-agent-bot\r\n");
		await expect([250], "EHLO");
		const auth = btoa(unescape(encodeURIComponent(`\u0000${cfg.user}\u0000${cfg.pass}`)));
		await write(`AUTH PLAIN ${auth}\r\n`);
		await expect([235], "AUTH");
		await write(`MAIL FROM:<${envelope.from}>\r\n`);
		await expect([250], "MAIL FROM");
		await write(`RCPT TO:<${envelope.to}>\r\n`);
		await expect([250, 251], "RCPT TO");
		await write("DATA\r\n");
		await expect([354], "DATA");
		const body = dotStuff(data);
		await write(body.endsWith("\r\n") ? `${body}.\r\n` : `${body}\r\n.\r\n`);
		const accepted = await expect([250], "message");
		try {
			await write("QUIT\r\n");
			await reply();
		} catch {
			// server may close right away
		}
		return accepted;
	};

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			run(),
			new Promise<never>((_, rej) => {
				timer = setTimeout(() => rej(new SmtpError(0, "SMTP timeout")), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		try {
			reader.releaseLock();
			writer.releaseLock();
			await socket.close();
		} catch {
			// ignore
		}
	}
}
