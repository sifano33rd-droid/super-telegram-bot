/**
 * Email flow: /compose writes a draft into the outbox and shows buttons.
 * Nothing is sent until the user presses "ابعث". The SMTP send runs once (atomic claim).
 */
import type { BotEnv } from "../bot/env";
import { runAgentTooled } from "../agents/tooled";
import * as outbox from "../db/outbox";
import { addContacted, listContacted, isContacted } from "../db/contacted";
import { buildMime } from "./mime";
import { sendSmtp, SmtpError, type SmtpConnect } from "./smtp";
import type { Button } from "../bot/telegram";
import { allMcpServers, clientFor, findZapier } from "../tools/mcp";
import { createFileLink } from "../db/actions";
import { audit } from "../security/audit";

export interface Reply {
	text: string;
	buttons?: Button[][];
}

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}$/i;

export function parseDraft(text: string): { subject: string; lang: string; body: string } {
	const subject = /^\s*SUBJECT\s*:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
	const lang = (/^\s*LANG\s*:\s*([a-z]{2})/im.exec(text)?.[1] ?? "").toLowerCase();
	const sep = text.search(/^\s*-{3,}\s*$/m);
	let body = sep >= 0 ? text.slice(sep).replace(/^\s*-{3,}\s*\n?/, "") : text.replace(/^\s*(SUBJECT|LANG)\s*:.*$/gim, "");
	// remove any trailing explanation the model may add after a second separator
	const sep2 = body.search(/^\s*-{3,}\s*$/m);
	if (sep2 >= 0) body = body.slice(0, sep2);
	body = body.trim();
	const guessFr = /\b(je|vous|madame|monsieur|bonjour|candidature)\b/i.test(body);
	return { subject: subject.slice(0, 200) || (guessFr ? "Candidature" : "Job application"), lang: lang || (guessFr ? "fr" : "en"), body };
}

const COMPOSE_FORMAT = `OUTPUT FORMAT (strict, nothing before or after):
SUBJECT: <subject line>
LANG: <2-letter language code of the email>
---
<email body only, ready to send, no sign-off name>`;

export async function composeEmail(env: BotEnv, args: string, f?: typeof fetch): Promise<Reply> {
	const [first, ...rest] = args.trim().split(/\s+/);
	const to = (first ?? "").replace(/^mailto:/i, "").toLowerCase();
	const instructions = rest.join(" ").trim();
	if (!EMAIL_RE.test(to) || !instructions) {
		return { text: "مثال: /compose jobs@hotel.hr طلب عمل reception لموسم 2027، بالإنجليزية، مع ذكر Opera PMS" };
	}
	const input = `Write an email to ${to}.\nUser request: ${instructions}\n\n${COMPOSE_FORMAT}`;
	const res = await runAgentTooled(env, "email", input, { fetchImpl: f });
	const draft = parseDraft(res.text);
	if (!draft.body) return { text: "ما قدرتش نكتب الإيميل. عاود بطلب أوضح." };
	const row = await outbox.createOutbox(env.DB, { to, subject: draft.subject, body: draft.body, lang: draft.lang, request: instructions.slice(0, 1000) });
	return preview(env, row);
}

export async function preview(env: BotEnv, row: outbox.OutboxRow): Promise<Reply> {
	const cv = await outbox.getCvFor(env.DB, row.lang).catch(() => null);
	const warnings: string[] = [];
	const before = await outbox.lastSentTo(env.DB, row.to_addr);
	if (before && before.id !== row.id) warnings.push(`تنبيه: بعثت لهذا العنوان قبل (#${before.id}).`);
	else if (isContacted(row.to_addr, new Set(await listContacted(env.DB)))) warnings.push("تنبيه: هذا العنوان ولا الموقع في قائمة اللي راسلتهم.");
	if ((!env.GMAIL_ADDRESS || !env.GMAIL_APP_PASSWORD) && !findZapier(allMcpServers(env))) warnings.push("الإرسال ماهوش مفعل: اربط Zapier (/mcp add zapier الرابط) ولا زيد GMAIL_APP_PASSWORD.");
	const text = [
		`مسودة #${row.id} (${statusAr(row.status)})`,
		`إلى: ${row.to_addr}`,
		`الموضوع: ${row.subject}`,
		"--------",
		row.body,
		"--------",
		cv ? `CV: ${cv.filename} (${cv.lang})` : "CV: ما كاينش CV محفوظ. ابعث ملف PDF تاع الـ CV للبوت برك.",
		...warnings,
		"",
		"ما يتبعث والو حتى تضغط على الزر. باش تبدل: ابعث /compose من جديد.",
	].join("\n");
	if (row.status !== "pending" && row.status !== "failed") return { text };
	const first: Button[] = [];
	if (cv) first.push({ text: "ابعث مع CV", callback_data: `ob:cv:${row.id}` });
	first.push({ text: "ابعث بلا CV", callback_data: `ob:send:${row.id}` });
	return { text, buttons: [first, [{ text: "ألغِ", callback_data: `ob:cancel:${row.id}` }]] };
}

function statusAr(s: string): string {
	return ({ pending: "تستنى موافقتك", sending: "راهي تتبعث", sent: "تبعثت", failed: "ما تبعثتش", cancelled: "ملغية" } as Record<string, string>)[s] ?? s;
}

export async function outboxCommand(env: BotEnv, args: string): Promise<Reply> {
	const id = Number(args.trim().replace(/^#/, ""));
	if (args.trim() && Number.isInteger(id) && id > 0) {
		const row = await outbox.getOutbox(env.DB, id);
		return row ? preview(env, row) : { text: `ما لقيتش المسودة #${id}.` };
	}
	const rows = await outbox.listOutbox(env.DB, 10);
	if (!rows.length) return { text: "ما كاين حتى إيميل. اكتب واحد بـ /compose <إيميل> <طلبك>" };
	const today = await outbox.sentToday(env.DB);
	return {
		text:
			rows.map((r) => `#${r.id} [${statusAr(r.status)}] ${r.to_addr}: ${r.subject.slice(0, 50)}`).join("\n") +
			`\n\nتبعثو اليوم: ${today}/${dailyLimit(env)}. افتح وحدة بـ /outbox <رقم>`,
	};
}

const dailyLimit = (env: BotEnv) => Math.max(1, Number(env.EMAIL_DAILY_LIMIT || "20"));

/** Handle a button press. Returns the message to send back. */
export async function handleOutboxButton(env: BotEnv, data: string, connect: SmtpConnect | undefined, fetchImpl?: typeof fetch): Promise<string> {
	const m = /^ob:(send|cv|cancel):(\d+)$/.exec(data);
	if (!m) return "زر ماهوش معروف.";
	const [, action, idStr] = m;
	const id = Number(idStr);
	const row = await outbox.getOutbox(env.DB, id);
	if (!row) return `ما لقيتش المسودة #${id}.`;
	if (action === "cancel") return (await outbox.cancelOutbox(env.DB, id)) ? `تلغات المسودة #${id}.` : `المسودة #${id} ${statusAr(row.status)}، ما تتلغاش.`;
	if (row.status === "sent") return `المسودة #${id} تبعثت من قبل. ما نعاودش نبعثها.`;
	if (row.status === "sending") return `المسودة #${id} راهي تتبعث.`;
	if (row.status === "cancelled") return `المسودة #${id} ملغية.`;
	const smtpReady = Boolean(env.GMAIL_ADDRESS && env.GMAIL_APP_PASSWORD && connect);
	const zapier = smtpReady ? undefined : findZapier(allMcpServers(env));
	if (!smtpReady && !zapier) return "الإرسال ماهوش مفعل: اربط Zapier (/mcp add zapier الرابط) ولا زيد GMAIL_APP_PASSWORD.";
	if ((await outbox.sentToday(env.DB)) >= dailyLimit(env)) return `وصلت الحد اليومي (${dailyLimit(env)} إيميل). هذا باش ما يتبلوكاش حساب Gmail. عاود غدوة.`;
	const withCv = action === "cv";
	const cv = withCv ? await outbox.getCvFor(env.DB, row.lang) : null;
	if (withCv && !cv) return "ما كاينش CV محفوظ. ابعث ملف PDF تاع الـ CV للبوت برك.";
	if (!(await outbox.claimForSending(env.DB, id, withCv))) return `المسودة #${id} راهي تتبعث ولا تبعثت.`;
	if (zapier) {
		try {
			let fileUrl: string | undefined;
			if (cv) {
				if (!env.PUBLIC_ORIGIN) throw new Error("ما نقدرش نصنع رابط للـ CV");
				const token = await createFileLink(env.DB, cv.lang);
				fileUrl = `${env.PUBLIC_ORIGIN}/f/${token}/${encodeURIComponent(cv.filename)}`;
			}
			await sendViaZapier(env, zapier, { to: row.to_addr, subject: row.subject, body: row.body, fileUrl }, fetchImpl);
			await outbox.markSent(env.DB, id);
			await addContacted(env.DB, [row.to_addr]);
			await audit(env.DB, { actor: "owner", action: "email.send", target: row.to_addr, status: "ok", detail: `#${id} zapier${cv ? " +cv" : ""}` });
			return `تبعث الإيميل #${id} إلى ${row.to_addr} عن طريق Zapier${cv ? ` مع ${cv.filename}` : " بلا CV"}. تلقاه في Sent تاع Gmail.`;
		} catch (err) {
			const msg = err instanceof Error ? err.message.slice(0, 200) : "خطأ";
			await outbox.markFailed(env.DB, id, msg);
			await audit(env.DB, { actor: "owner", action: "email.send", target: row.to_addr, status: "failed", detail: `#${id} ${msg}` });
			return `ما تبعثش الإيميل #${id}: ${msg}\nتقدر تعاود من /outbox ${id}`;
		}
	}
	try {
		const mime = buildMime({
			fromAddr: env.GMAIL_ADDRESS!,
			fromName: env.EMAIL_FROM_NAME || "Seif Eddine Merabet",
			to: row.to_addr,
			subject: row.subject,
			text: row.body,
			attachment: cv ? { filename: cv.filename, mime: cv.mime, data: cv.data } : undefined,
		});
		await sendSmtp(
			connect!,
			{ host: env.SMTP_HOST || "smtp.gmail.com", port: Number(env.SMTP_PORT || "465"), user: env.GMAIL_ADDRESS!, pass: env.GMAIL_APP_PASSWORD! },
			{ from: env.GMAIL_ADDRESS!, to: row.to_addr },
			mime,
		);
		await outbox.markSent(env.DB, id);
		await addContacted(env.DB, [row.to_addr]);
		return `تبعث الإيميل #${id} إلى ${row.to_addr}${cv ? ` مع ${cv.filename}` : " بلا CV"}. تلقاه في Sent تاع Gmail.`;
	} catch (err) {
		const msg = err instanceof SmtpError ? err.message : "خطأ في الاتصال";
		await outbox.markFailed(env.DB, id, msg);
		return `ما تبعثش الإيميل #${id}: ${msg}\nتقدر تعاود من /outbox ${id}`;
	}
}

/** Send through the user's Zapier MCP server (Gmail "Send Email"). The CV is attached from a short-lived link. */
export async function sendViaZapier(
	env: BotEnv,
	cfg: import("../tools/mcp").McpServerConfig,
	mail: { to: string; subject: string; body: string; fileUrl?: string },
	f?: typeof fetch,
): Promise<string> {
	const client = clientFor(env as unknown as Record<string, unknown>, cfg, f);
	await client.initialize();
	const params: Record<string, unknown> = {
		to: [mail.to],
		subject: mail.subject,
		body: mail.body,
		body_type: "plain",
		from_name: env.EMAIL_FROM_NAME || "Seif Eddine Merabet",
	};
	if (mail.fileUrl) params.file = [mail.fileUrl];
	const out = await client.callTool("execute_zapier_write_action", { selected_api: "GoogleMailV2CLIAPI", action: "message", tool_name: "gmail_send_email", params });
	if (/"error"\s*:/.test(out) && !/"results"\s*:/.test(out)) throw new Error(`Zapier: ${out.slice(0, 180)}`);
	return out;
}
