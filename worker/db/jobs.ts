/** D1 access for Phase 2 multi-agent jobs and their sub-tasks. */
import { hashText } from "../bot/util";

export type JobStatus = "queued" | "planning" | "running" | "verifying" | "done" | "partial" | "failed" | "cancelled";
export type SubtaskStatus = "queued" | "running" | "done" | "failed";

export interface JobRow {
	id: number;
	chat_id: number;
	request: string;
	status: JobStatus;
	plan: string | null;
	final: string | null;
	error: string | null;
	workflow_id: string | null;
	runs: number;
	notified: number;
	dedupe_key: string | null;
	/** 'run' = Supervisor plan + verifier; 'direct' = one agent command (/job, /research, /business). */
	mode: string;
	created_at: number;
	updated_at: number;
}

export interface JobListRow extends JobRow {
	total: number;
	done: number;
}

export interface SubtaskRow {
	id: number;
	job_id: number;
	idx: number;
	agent: string;
	input: string;
	status: SubtaskStatus;
	result: string | null;
	error: string | null;
	provider: string | null;
	attempts: number;
	/** JSON SourceRef[] from web research. */
	sources: string | null;
	created_at: number;
	updated_at: number;
}

/** Bits in jobs.notified so Telegram messages are sent once even if a step is replayed. */
export const NOTIFIED_PLAN = 1;
export const NOTIFIED_FINAL = 2;
export const FINISHED: JobStatus[] = ["done", "partial", "failed", "cancelled"];

const now = () => Date.now();

export async function getJob(db: D1Database, id: number): Promise<JobRow | null> {
	return db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<JobRow>();
}

/** Create a job unless the same request was submitted in the last 10 minutes and is not failed/cancelled. */
export async function createJob(
	db: D1Database,
	chatId: number,
	request: string,
	opts: { mode?: "run" | "direct"; dedupeBasis?: string } = {},
): Promise<{ job: JobRow; existing: boolean }> {
	const bucket = Math.floor(now() / (10 * 60 * 1000));
	const mode = opts.mode ?? "run";
	const key = `${mode}:${hashText((opts.dedupeBasis ?? request).trim().toLowerCase())}:${bucket}`;
	const ex = await db.prepare("SELECT * FROM jobs WHERE dedupe_key = ?").bind(key).first<JobRow>();
	if (ex && ex.status !== "failed" && ex.status !== "cancelled") return { job: ex, existing: true };
	if (ex) await db.prepare("UPDATE jobs SET dedupe_key = NULL WHERE id = ?").bind(ex.id).run();
	const t = now();
	const r = await db
		.prepare("INSERT INTO jobs (chat_id, request, status, dedupe_key, mode, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?, ?)")
		.bind(chatId, request, key, mode, t, t)
		.run();
	const job = await getJob(db, Number(r.meta?.last_row_id ?? 0));
	return { job: job as JobRow, existing: false };
}

const JOB_FIELDS = ["status", "plan", "final", "error", "workflow_id"] as const;
type JobField = (typeof JOB_FIELDS)[number];

/** Update the given fields (null clears a field). */
export async function updateJob(db: D1Database, id: number, fields: Partial<Record<JobField, string | null>>): Promise<void> {
	const keys = JOB_FIELDS.filter((k) => k in fields);
	if (!keys.length) return;
	const sets = keys.map((k) => `${k} = ?`).join(", ");
	await db
		.prepare(`UPDATE jobs SET ${sets}, updated_at = ? WHERE id = ?`)
		.bind(...keys.map((k) => fields[k] ?? null), now(), id)
		.run();
}

export async function incrementRuns(db: D1Database, id: number): Promise<number> {
	await db.prepare("UPDATE jobs SET runs = runs + 1, updated_at = ? WHERE id = ?").bind(now(), id).run();
	const r = await db.prepare("SELECT runs FROM jobs WHERE id = ?").bind(id).first<{ runs: number }>();
	return r?.runs ?? 1;
}

export async function markNotified(db: D1Database, id: number, bit: number): Promise<void> {
	await db.prepare("UPDATE jobs SET notified = (notified | ?) WHERE id = ?").bind(bit, id).run();
}

/** Prepare a stopped job to run again: failed/stuck parts go back to the queue, finished parts are kept. */
export async function resetForResume(db: D1Database, id: number): Promise<void> {
	const t = now();
	await db.batch([
		db.prepare("UPDATE subtasks SET status = 'queued', error = NULL, updated_at = ? WHERE job_id = ? AND status IN ('failed','running')").bind(t, id),
		db
			.prepare(
				"UPDATE jobs SET status = CASE WHEN plan IS NULL THEN 'queued' ELSE 'running' END, final = NULL, error = NULL, " +
					"notified = (notified & ~?), updated_at = ? WHERE id = ?",
			)
			.bind(NOTIFIED_FINAL, t, id),
	]);
}

export async function insertSubtasks(db: D1Database, jobId: number, items: Array<{ agent: string; task: string }>): Promise<void> {
	if (!items.length) return;
	const t = now();
	await db.batch(
		items.map((s, idx) =>
			db
				.prepare(
					"INSERT OR IGNORE INTO subtasks (job_id, idx, agent, input, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)",
				)
				.bind(jobId, idx, s.agent, s.task, t, t),
		),
	);
}

export async function listSubtasks(db: D1Database, jobId: number): Promise<SubtaskRow[]> {
	const r = await db.prepare("SELECT * FROM subtasks WHERE job_id = ? ORDER BY idx").bind(jobId).all<SubtaskRow>();
	return r.results ?? [];
}

export async function getSubtask(db: D1Database, jobId: number, idx: number): Promise<SubtaskRow | null> {
	return db.prepare("SELECT * FROM subtasks WHERE job_id = ? AND idx = ?").bind(jobId, idx).first<SubtaskRow>();
}

export async function updateSubtask(
	db: D1Database,
	jobId: number,
	idx: number,
	fields: { status: SubtaskStatus; result?: string | null; error?: string | null; provider?: string | null; sources?: string | null },
): Promise<void> {
	await db
		.prepare(
			"UPDATE subtasks SET status = ?, result = COALESCE(?, result), error = ?, provider = COALESCE(?, provider), sources = COALESCE(?, sources), " +
				"attempts = attempts + CASE WHEN ? = 'running' THEN 1 ELSE 0 END, updated_at = ? WHERE job_id = ? AND idx = ?",
		)
		.bind(fields.status, fields.result ?? null, fields.error ?? null, fields.provider ?? null, fields.sources ?? null, fields.status, now(), jobId, idx)
		.run();
}

export async function listJobs(db: D1Database, limit = 8): Promise<JobListRow[]> {
	const r = await db
		.prepare(
			"SELECT j.*, (SELECT COUNT(*) FROM subtasks s WHERE s.job_id = j.id) AS total, " +
				"(SELECT COUNT(*) FROM subtasks s WHERE s.job_id = j.id AND s.status = 'done') AS done " +
				"FROM jobs j ORDER BY j.id DESC LIMIT ?",
		)
		.bind(limit)
		.all<JobListRow>();
	return r.results ?? [];
}

export async function jobCounts(db: D1Database): Promise<Record<string, number>> {
	const r = await db.prepare("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all<{ status: string; n: number }>();
	const out: Record<string, number> = {};
	for (const x of r.results ?? []) out[x.status] = x.n;
	return out;
}
