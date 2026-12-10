/** Email outbox: every email waits here until the user presses the send button. */
import { base64ToBytes, bytesToBase64 } from "../media/b64";

export type OutboxStatus = "pending" | "sending" | "sent" | "failed" | "cancelled";

export interface OutboxRow {
	id: number;
	to_addr: string;
	subject: string;
	body: string;
	lang: string;
	status: OutboxStatus;
	with_cv: number;
	request: string | null;
	error: string | null;
	created_at: number;
	updated_at: number;
	sent_at: number | null;
}

const now = () => Date.now();

export async function createOutbox(db: D1Database, o: { to: string; subject: string; body: string; lang: string; request: string }): Promise<OutboxRow> {
	const t = now();
	const r = await db
		.prepare("INSERT INTO outbox (to_addr, subject, body, lang, status, request, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)")
		.bind(o.to, o.subject, o.body, o.lang, o.request, t, t)
		.run();
	return (await getOutbox(db, Number(r.meta?.last_row_id ?? 0)))!;
}

export async function getOutbox(db: D1Database, id: number): Promise<OutboxRow | null> {
	return db.prepare("SELECT * FROM outbox WHERE id = ?").bind(id).first<OutboxRow>();
}

/** Atomically move pending/failed -> sending. Returns false if another click already took it. */
export async function claimForSending(db: D1Database, id: number, withCv: boolean): Promise<boolean> {
	const r = await db
		.prepare("UPDATE outbox SET status = 'sending', with_cv = ?, error = NULL, updated_at = ? WHERE id = ? AND status IN ('pending','failed')")
		.bind(withCv ? 1 : 0, now(), id)
		.run();
	return Number(r.meta?.changes ?? 0) === 1;
}

export async function markSent(db: D1Database, id: number): Promise<void> {
	const t = now();
	await db.prepare("UPDATE outbox SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?").bind(t, t, id).run();
}

export async function markFailed(db: D1Database, id: number, error: string): Promise<void> {
	await db.prepare("UPDATE outbox SET status = 'failed', error = ?, updated_at = ? WHERE id = ?").bind(error.slice(0, 300), now(), id).run();
}

export async function cancelOutbox(db: D1Database, id: number): Promise<boolean> {
	const r = await db.prepare("UPDATE outbox SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('pending','failed')").bind(now(), id).run();
	return Number(r.meta?.changes ?? 0) === 1;
}

export async function listOutbox(db: D1Database, limit = 10): Promise<OutboxRow[]> {
	const r = await db.prepare("SELECT * FROM outbox ORDER BY id DESC LIMIT ?").bind(limit).all<OutboxRow>();
	return r.results ?? [];
}

export async function sentToday(db: D1Database): Promise<number> {
	const d = new Date();
	const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
	const r = await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'sent' AND sent_at >= ?").bind(start).first<{ n: number }>();
	return r?.n ?? 0;
}

export async function lastSentTo(db: D1Database, to: string): Promise<OutboxRow | null> {
	return db.prepare("SELECT * FROM outbox WHERE to_addr = ? AND status = 'sent' ORDER BY sent_at DESC LIMIT 1").bind(to.toLowerCase()).first<OutboxRow>();
}

// ---------------- CVs ----------------

/** D1 rows are limited to ~2 MB; base64 adds 33%. */
export const MAX_CV_BYTES = 1_400_000;

export async function saveCv(db: D1Database, lang: string, filename: string, mime: string, bytes: Uint8Array): Promise<void> {
	await db
		.prepare(
			"INSERT INTO cvs (lang, filename, mime, size, data, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
				"ON CONFLICT(lang) DO UPDATE SET filename = excluded.filename, mime = excluded.mime, size = excluded.size, data = excluded.data, updated_at = excluded.updated_at",
		)
		.bind(lang, filename, mime, bytes.length, bytesToBase64(bytes), now())
		.run();
}

export async function listCvs(db: D1Database): Promise<Array<{ lang: string; filename: string; size: number; updated_at: number }>> {
	try {
		const r = await db.prepare("SELECT lang, filename, size, updated_at FROM cvs ORDER BY lang").all<{ lang: string; filename: string; size: number; updated_at: number }>();
		return r.results ?? [];
	} catch {
		return [];
	}
}

/** CV for this language, else English, else any. */
export async function getCvFor(db: D1Database, lang: string): Promise<{ lang: string; filename: string; mime: string; data: Uint8Array } | null> {
	const rows = (await db.prepare("SELECT lang, filename, mime, data FROM cvs").all<{ lang: string; filename: string; mime: string; data: string }>()).results ?? [];
	const pick = rows.find((r) => r.lang === lang) ?? rows.find((r) => r.lang === "en") ?? rows[0];
	return pick ? { lang: pick.lang, filename: pick.filename, mime: pick.mime, data: base64ToBytes(pick.data) } : null;
}
