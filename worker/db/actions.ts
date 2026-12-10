/** Actions that change something in a connected app. They run only after the owner presses the button. */
export interface ActionRow {
	id: number;
	server: string;
	tool: string;
	args: string;
	summary: string;
	status: "pending" | "running" | "done" | "failed" | "cancelled";
	result: string | null;
	created_at: number;
	updated_at: number;
}

export async function createAction(db: D1Database, a: { server: string; tool: string; args: unknown; summary: string }): Promise<number> {
	const t = Date.now();
	const r = await db
		.prepare("INSERT INTO pending_actions (server, tool, args, summary, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
		.bind(a.server, a.tool, JSON.stringify(a.args ?? {}), a.summary.slice(0, 1500), t, t)
		.run();
	return Number(r.meta?.last_row_id ?? 0);
}

export async function getAction(db: D1Database, id: number): Promise<ActionRow | null> {
	return db.prepare("SELECT * FROM pending_actions WHERE id = ?").bind(id).first<ActionRow>();
}

/** Atomically move pending -> running so a double press never runs the action twice. */
export async function claimAction(db: D1Database, id: number): Promise<boolean> {
	const r = await db.prepare("UPDATE pending_actions SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'").bind(Date.now(), id).run();
	return Number(r.meta?.changes ?? 0) === 1;
}

export async function finishAction(db: D1Database, id: number, status: "done" | "failed" | "cancelled", result: string): Promise<void> {
	await db.prepare("UPDATE pending_actions SET status = ?, result = ?, updated_at = ? WHERE id = ?").bind(status, result.slice(0, 4000), Date.now(), id).run();
}

export async function cancelAction(db: D1Database, id: number): Promise<boolean> {
	const r = await db.prepare("UPDATE pending_actions SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'").bind(Date.now(), id).run();
	return Number(r.meta?.changes ?? 0) === 1;
}

// ---------------- short-lived CV links (so Zapier can attach the CV) ----------------

export async function createFileLink(db: D1Database, lang: string, ttlMs = 15 * 60 * 1000): Promise<string> {
	const bytes = new Uint8Array(24);
	crypto.getRandomValues(bytes);
	const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	await db.prepare("DELETE FROM file_links WHERE expires_at < ?").bind(Date.now()).run();
	await db.prepare("INSERT INTO file_links (token, lang, expires_at) VALUES (?, ?, ?)").bind(token, lang, Date.now() + ttlMs).run();
	return token;
}

export async function resolveFileLink(db: D1Database, token: string): Promise<string | null> {
	if (!/^[a-f0-9]{48}$/.test(token)) return null;
	const r = await db.prepare("SELECT lang FROM file_links WHERE token = ? AND expires_at >= ?").bind(token, Date.now()).first<{ lang: string }>();
	return r?.lang ?? null;
}
