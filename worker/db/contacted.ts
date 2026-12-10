/** Emails / domains the user already contacted. Agents skip them and the guard flags them. */
export async function addContacted(db: D1Database, values: string[]): Promise<number> {
	const clean = [...new Set(values.map(normalizeContact).filter(Boolean))].slice(0, 200);
	if (!clean.length) return 0;
	const t = Date.now();
	await db.batch(clean.map((v) => db.prepare("INSERT OR IGNORE INTO contacted (value, created_at) VALUES (?, ?)").bind(v, t)));
	return clean.length;
}

export async function deleteContacted(db: D1Database, value: string): Promise<boolean> {
	const r = await db.prepare("DELETE FROM contacted WHERE value = ?").bind(normalizeContact(value)).run();
	return Number(r.meta?.changes ?? 0) > 0;
}

export async function listContacted(db: D1Database, limit = 500): Promise<string[]> {
	try {
		const r = await db.prepare("SELECT value FROM contacted ORDER BY created_at DESC LIMIT ?").bind(limit).all<{ value: string }>();
		return (r.results ?? []).map((x) => x.value);
	} catch {
		return [];
	}
}

/** "Mail@Hotel.HR" -> "mail@hotel.hr"; "https://www.hotel.hr/x" -> "hotel.hr". */
export function normalizeContact(raw: string): string {
	const s = raw.trim().toLowerCase().replace(/^mailto:/, "").replace(/[,;<>"']/g, "");
	if (!s) return "";
	if (s.includes("@")) return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/.test(s) ? s : "";
	const host = s.replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "");
	return /^[a-z0-9.-]+\.[a-z]{2,24}$/.test(host) ? host : "";
}

/** True when an email (or its domain) is in the contacted list. */
export function isContacted(email: string, contacted: Set<string>): boolean {
	const e = email.toLowerCase();
	const domain = e.split("@")[1] ?? "";
	if (contacted.has(e) || contacted.has(domain)) return true;
	// parent domain: careers.hotel.hr counts as hotel.hr
	const parts = domain.split(".");
	for (let i = 1; i < parts.length - 1; i++) if (contacted.has(parts.slice(i).join("."))) return true;
	return false;
}
