/**
 * Database schema applied automatically on first use, so no manual D1 console step is needed.
 * GENERATED from migrations/*.sql (a unit test checks they stay identical).
 */
export const MIGRATIONS: Array<{ name: string; sql: string }> = [
	{
		"name": "0001_init.sql",
		"sql": "-- Phase 1 schema for the Telegram multi-agent system (Cloudflare D1 / SQLite)\nCREATE TABLE IF NOT EXISTS processed_updates (\n  update_id INTEGER PRIMARY KEY,\n  created_at INTEGER NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS rate_limits (\n  user_id TEXT NOT NULL,\n  window_start INTEGER NOT NULL,\n  count INTEGER NOT NULL DEFAULT 0,\n  PRIMARY KEY (user_id, window_start)\n);\n\nCREATE TABLE IF NOT EXISTS memory (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  content TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS messages (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  role TEXT NOT NULL CHECK (role IN ('user','assistant')),\n  content TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS tasks (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  agent TEXT NOT NULL,\n  input TEXT NOT NULL,\n  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),\n  result TEXT,\n  error TEXT,\n  provider TEXT,\n  idempotency_key TEXT UNIQUE,\n  parent_id INTEGER,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);\nCREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);\nCREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at);\n\nCREATE TABLE IF NOT EXISTS agent_state (\n  agent TEXT PRIMARY KEY,\n  status TEXT NOT NULL,\n  last_run INTEGER,\n  last_error TEXT,\n  runs INTEGER NOT NULL DEFAULT 0,\n  failures INTEGER NOT NULL DEFAULT 0\n);\n\nCREATE TABLE IF NOT EXISTS provider_usage (\n  day TEXT NOT NULL,\n  provider TEXT NOT NULL,\n  ok INTEGER NOT NULL DEFAULT 0,\n  failed INTEGER NOT NULL DEFAULT 0,\n  last_status TEXT,\n  PRIMARY KEY (day, provider)\n);\n"
	},
	{
		"name": "0002_jobs.sql",
		"sql": "-- Phase 2: multi-agent jobs run by the Supervisor through Cloudflare Workflows\nCREATE TABLE IF NOT EXISTS jobs (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  chat_id INTEGER NOT NULL,\n  request TEXT NOT NULL,\n  status TEXT NOT NULL CHECK (status IN ('queued','planning','running','verifying','done','partial','failed','cancelled')),\n  plan TEXT,\n  final TEXT,\n  error TEXT,\n  workflow_id TEXT,\n  runs INTEGER NOT NULL DEFAULT 0,\n  notified INTEGER NOT NULL DEFAULT 0,\n  dedupe_key TEXT UNIQUE,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);\nCREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);\n\nCREATE TABLE IF NOT EXISTS subtasks (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  job_id INTEGER NOT NULL,\n  idx INTEGER NOT NULL,\n  agent TEXT NOT NULL,\n  input TEXT NOT NULL,\n  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),\n  result TEXT,\n  error TEXT,\n  provider TEXT,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  UNIQUE (job_id, idx)\n);\nCREATE INDEX IF NOT EXISTS idx_subtasks_job ON subtasks(job_id);\n"
	},
	{
		"name": "0003_web.sql",
		"sql": "-- Phase 3: live web research (run this file ONCE; ALTER TABLE fails if repeated)\nALTER TABLE jobs ADD COLUMN mode TEXT NOT NULL DEFAULT 'run';\nALTER TABLE subtasks ADD COLUMN sources TEXT;\n\nCREATE TABLE IF NOT EXISTS search_cache (\n  key TEXT PRIMARY KEY,\n  value TEXT NOT NULL,\n  created_at INTEGER NOT NULL\n);\n\n-- Emails or domains the user already contacted: agents must skip them.\nCREATE TABLE IF NOT EXISTS contacted (\n  value TEXT PRIMARY KEY,\n  created_at INTEGER NOT NULL\n);\n"
	},
	{
		"name": "0004_phase4.sql",
		"sql": "-- Phase 4: email outbox (send only after approval) and saved CVs\nCREATE TABLE IF NOT EXISTS outbox (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  to_addr TEXT NOT NULL,\n  subject TEXT NOT NULL,\n  body TEXT NOT NULL,\n  lang TEXT NOT NULL DEFAULT 'en',\n  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','cancelled')),\n  with_cv INTEGER NOT NULL DEFAULT 0,\n  request TEXT,\n  error TEXT,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL,\n  sent_at INTEGER\n);\nCREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);\nCREATE INDEX IF NOT EXISTS idx_outbox_to ON outbox(to_addr);\n\n-- CV files sent to the bot as PDF with the caption /cv en (or fr, de, it). Stored as base64 (max ~1.4 MB file).\nCREATE TABLE IF NOT EXISTS cvs (\n  lang TEXT PRIMARY KEY,\n  filename TEXT NOT NULL,\n  mime TEXT NOT NULL,\n  size INTEGER NOT NULL,\n  data TEXT NOT NULL,\n  updated_at INTEGER NOT NULL\n);\n"
	},
	{
		"name": "0005_config.sql",
		"sql": "-- Settings saved from the /setup page or /setkey (used when the same name is not set as a Cloudflare Secret)\nCREATE TABLE IF NOT EXISTS config (\n  key TEXT PRIMARY KEY,\n  value TEXT NOT NULL,\n  updated_at INTEGER NOT NULL\n);\n"
	},
	{
		"name": "0006_actions.sql",
		"sql": "-- Natural chat agent: actions that change something wait for a button press, and short-lived CV links for Zapier\nCREATE TABLE IF NOT EXISTS pending_actions (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  server TEXT NOT NULL,\n  tool TEXT NOT NULL,\n  args TEXT NOT NULL,\n  summary TEXT NOT NULL,\n  status TEXT NOT NULL CHECK (status IN ('pending','running','done','failed','cancelled')),\n  result TEXT,\n  created_at INTEGER NOT NULL,\n  updated_at INTEGER NOT NULL\n);\n\nCREATE TABLE IF NOT EXISTS file_links (\n  token TEXT PRIMARY KEY,\n  lang TEXT NOT NULL,\n  expires_at INTEGER NOT NULL\n);\n"
	},
	{
		"name": "0007_audit.sql",
		"sql": "-- Phase 9: audit log of external actions and security events (values redacted, never secrets)\nCREATE TABLE IF NOT EXISTS audit_log (\n  id INTEGER PRIMARY KEY AUTOINCREMENT,\n  ts INTEGER NOT NULL,\n  actor TEXT NOT NULL,\n  action TEXT NOT NULL,\n  target TEXT,\n  status TEXT NOT NULL,\n  detail TEXT\n);\nCREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (ts);\n"
	},
	{
		"name": "0008_provider_state.sql",
		"sql": "-- Model router: per-provider cool-down after quota / auth / server errors\nCREATE TABLE IF NOT EXISTS provider_state (\n  provider TEXT PRIMARY KEY,\n  cooldown_until INTEGER NOT NULL DEFAULT 0,\n  strikes INTEGER NOT NULL DEFAULT 0,\n  last_error TEXT,\n  updated_at INTEGER NOT NULL\n);\n"
	}
];

/** Split a migration into statements (comments removed). */
export function splitStatements(sql: string): string[] {
	return sql
		.split("\n")
		.filter((l) => !l.trim().startsWith("--"))
		.join("\n")
		.split(";")
		.map((s) => s.trim())
		.filter(Boolean);
}

let ready: Promise<void> | null = null;

/** Apply missing migrations once per Worker instance. Safe to run in parallel and repeatedly. */
export function ensureSchema(db: D1Database): Promise<void> {
	if (!ready) {
		ready = applyAll(db).catch((err) => {
			ready = null;
			throw err;
		});
	}
	return ready;
}

/** For tests: forget that the schema was applied. */
export function resetSchemaCache(): void {
	ready = null;
}

async function applyAll(db: D1Database): Promise<void> {
	await db.prepare("CREATE TABLE IF NOT EXISTS _schema (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)").run();
	const done = new Set(((await db.prepare("SELECT name FROM _schema").all<{ name: string }>()).results ?? []).map((r) => r.name));
	for (const m of MIGRATIONS) {
		if (done.has(m.name)) continue;
		for (const stmt of splitStatements(m.sql)) {
			try {
				await db.prepare(stmt).run();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				// ALTER TABLE ADD COLUMN that already ran (e.g. applied by hand): fine.
				if (!/duplicate column/i.test(msg)) throw err;
			}
		}
		await db.prepare("INSERT OR IGNORE INTO _schema (name, applied_at) VALUES (?, ?)").bind(m.name, Date.now()).run();
	}
}
