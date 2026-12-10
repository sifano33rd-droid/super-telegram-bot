/** Thin data-access layer over Cloudflare D1. */
import type { Attempt } from "../ai/provider";

export interface TaskRow {
	id: number;
	agent: string;
	input: string;
	status: "queued" | "running" | "done" | "failed";
	result: string | null;
	error: string | null;
	provider: string | null;
	idempotency_key: string | null;
	attempts: number;
	created_at: number;
	updated_at: number;
}

export interface MemoryRow {
	id: number;
	content: string;
	created_at: number;
}

export interface AgentStateRow {
	agent: string;
	status: string;
	last_run: number | null;
	last_error: string | null;
	runs: number;
	failures: number;
}

const now = () => Date.now();
const today = () => new Date().toISOString().slice(0, 10);

/** Returns true the first time an update_id is seen (Telegram may retry deliveries). */
export async function markUpdateProcessed(db: D1Database, updateId: number): Promise<boolean> {
	const res = await db
		.prepare("INSERT OR IGNORE INTO processed_updates (update_id, created_at) VALUES (?, ?)")
		.bind(updateId, now())
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

/** Fixed one-minute window rate limit. Returns true if allowed. */
export async function checkRateLimit(db: D1Database, userId: string, limit: number): Promise<boolean> {
	const windowStart = Math.floor(now() / 60000);
	await db
		.prepare(
			"INSERT INTO rate_limits (user_id, window_start, count) VALUES (?, ?, 1) " +
				"ON CONFLICT(user_id, window_start) DO UPDATE SET count = count + 1",
		)
		.bind(userId, windowStart)
		.run();
	const row = await db
		.prepare("SELECT count FROM rate_limits WHERE user_id = ? AND window_start = ?")
		.bind(userId, windowStart)
		.first<{ count: number }>();
	return (row?.count ?? 0) <= limit;
}

/** Housekeeping: drop old dedupe and rate-limit rows. */
export async function pruneOld(db: D1Database): Promise<void> {
	const weekAgo = now() - 7 * 24 * 3600 * 1000;
	await db.batch([
		db.prepare("DELETE FROM processed_updates WHERE created_at < ?").bind(weekAgo),
		db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(Math.floor(weekAgo / 60000)),
	]);
}

export async function addMemory(db: D1Database, content: string): Promise<number> {
	const res = await db
		.prepare("INSERT INTO memory (content, created_at) VALUES (?, ?)")
		.bind(content, now())
		.run();
	return Number(res.meta?.last_row_id ?? 0);
}

export async function listMemory(db: D1Database, limit = 50): Promise<MemoryRow[]> {
	const res = await db
		.prepare("SELECT id, content, created_at FROM memory ORDER BY id DESC LIMIT ?")
		.bind(limit)
		.all<MemoryRow>();
	return res.results ?? [];
}

export async function deleteMemory(db: D1Database, id: number): Promise<boolean> {
	const res = await db.prepare("DELETE FROM memory WHERE id = ?").bind(id).run();
	return (res.meta?.changes ?? 0) > 0;
}

export async function addMessage(db: D1Database, role: "user" | "assistant", content: string): Promise<void> {
	await db
		.prepare("INSERT INTO messages (role, content, created_at) VALUES (?, ?, ?)")
		.bind(role, content.slice(0, 8000), now())
		.run();
}

export async function recentMessages(db: D1Database, limit = 10): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
	const res = await db
		.prepare("SELECT role, content FROM messages ORDER BY id DESC LIMIT ?")
		.bind(limit)
		.all<{ role: "user" | "assistant"; content: string }>();
	return (res.results ?? []).reverse();
}

/**
 * Create a task unless an identical one (same idempotency key) already exists.
 * Returns the existing task in that case so the caller can reuse its result.
 */
export async function createTask(
	db: D1Database,
	agent: string,
	input: string,
	idempotencyKey: string,
): Promise<{ task: TaskRow; existing: boolean }> {
	const existing = await db
		.prepare("SELECT * FROM tasks WHERE idempotency_key = ?")
		.bind(idempotencyKey)
		.first<TaskRow>();
	if (existing && existing.status !== "failed") return { task: existing, existing: true };
	if (existing) {
		await db
			.prepare("UPDATE tasks SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?")
			.bind(now(), existing.id)
			.run();
		return { task: { ...existing, status: "queued", error: null }, existing: false };
	}
	const t = now();
	const res = await db
		.prepare(
			"INSERT INTO tasks (agent, input, status, idempotency_key, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?)",
		)
		.bind(agent, input, idempotencyKey, t, t)
		.run();
	const id = Number(res.meta?.last_row_id ?? 0);
	const task = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first<TaskRow>();
	return { task: task as TaskRow, existing: false };
}

export async function updateTask(
	db: D1Database,
	id: number,
	fields: { status: TaskRow["status"]; result?: string | null; error?: string | null; provider?: string | null },
): Promise<void> {
	await db
		.prepare(
			"UPDATE tasks SET status = ?, result = COALESCE(?, result), error = ?, provider = COALESCE(?, provider), " +
				"attempts = attempts + CASE WHEN ? = 'running' THEN 1 ELSE 0 END, updated_at = ? WHERE id = ?",
		)
		.bind(fields.status, fields.result ?? null, fields.error ?? null, fields.provider ?? null, fields.status, now(), id)
		.run();
}

export async function listTasks(db: D1Database, limit = 10): Promise<TaskRow[]> {
	const res = await db.prepare("SELECT * FROM tasks ORDER BY id DESC LIMIT ?").bind(limit).all<TaskRow>();
	return res.results ?? [];
}

/** Tasks left 'running' or 'queued' (e.g. after an outage) so they can be resumed. */
export async function listUnfinishedTasks(db: D1Database, olderThanMs = 120000): Promise<TaskRow[]> {
	const res = await db
		.prepare("SELECT * FROM tasks WHERE status IN ('queued','running') AND updated_at < ? ORDER BY id LIMIT 20")
		.bind(now() - olderThanMs)
		.all<TaskRow>();
	return res.results ?? [];
}

export async function taskCounts(db: D1Database): Promise<Record<string, number>> {
	const res = await db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").all<{ status: string; n: number }>();
	const out: Record<string, number> = {};
	for (const r of res.results ?? []) out[r.status] = r.n;
	return out;
}

export async function setAgentState(db: D1Database, agent: string, status: string, error?: string): Promise<void> {
	const failed = status === "error" ? 1 : 0;
	await db
		.prepare(
			"INSERT INTO agent_state (agent, status, last_run, last_error, runs, failures) VALUES (?, ?, ?, ?, 1, ?) " +
				"ON CONFLICT(agent) DO UPDATE SET status = excluded.status, last_run = excluded.last_run, " +
				"last_error = excluded.last_error, runs = runs + 1, failures = failures + excluded.failures",
		)
		.bind(agent, status, now(), error ?? null, failed)
		.run();
}

export async function listAgentStates(db: D1Database): Promise<AgentStateRow[]> {
	const res = await db.prepare("SELECT * FROM agent_state").all<AgentStateRow>();
	return res.results ?? [];
}

export async function logProviderAttempts(db: D1Database, attempts: Attempt[]): Promise<void> {
	if (!attempts.length) return;
	const d = today();
	await db.batch(
		attempts.map((a) =>
			db
				.prepare(
					"INSERT INTO provider_usage (day, provider, ok, failed, last_status) VALUES (?, ?, ?, ?, ?) " +
						"ON CONFLICT(day, provider) DO UPDATE SET ok = ok + excluded.ok, failed = failed + excluded.failed, last_status = excluded.last_status",
				)
				.bind(d, a.provider, a.ok ? 1 : 0, a.ok ? 0 : 1, a.ok ? "ok" : String(a.status ?? a.error ?? "error")),
		),
	);
}

export async function providerUsageToday(
	db: D1Database,
): Promise<Array<{ provider: string; ok: number; failed: number; last_status: string | null }>> {
	const res = await db
		.prepare("SELECT provider, ok, failed, last_status FROM provider_usage WHERE day = ?")
		.bind(today())
		.all<{ provider: string; ok: number; failed: number; last_status: string | null }>();
	return res.results ?? [];
}
