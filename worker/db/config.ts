/**
 * Settings stored in D1 (from the /setup page or /setkey). Cloudflare Secrets always win:
 * a value here is only used when the Secret with the same name is not set.
 */
import type { BotEnv } from "../bot/env";
import { ensureSchema } from "./schema";

/** Names that may be stored here. Anything else is refused. */
export const CONFIG_KEYS = [
	"TELEGRAM_BOT_TOKEN",
	"TELEGRAM_WEBHOOK_SECRET",
	"ALLOWED_USER_ID",
	"CLAIM_CODE",
	"GEMINI_API_KEY",
	"GROQ_API_KEY",
	"TAVILY_API_KEY",
	"BRAVE_API_KEY",
	"GMAIL_ADDRESS",
	"GMAIL_APP_PASSWORD",
	"OPENAI_COMPAT_BASE_URL",
	"OPENAI_COMPAT_API_KEY",
	"OPENAI_COMPAT_MODEL",
	"MCP_SERVERS_USER",
] as const;
export type ConfigKey = (typeof CONFIG_KEYS)[number];

/** Keys the owner may set from Telegram with /setkey. */
export const USER_SETTABLE: ConfigKey[] = [
	"GEMINI_API_KEY",
	"GROQ_API_KEY",
	"TAVILY_API_KEY",
	"BRAVE_API_KEY",
	"GMAIL_ADDRESS",
	"GMAIL_APP_PASSWORD",
	"OPENAI_COMPAT_BASE_URL",
	"OPENAI_COMPAT_API_KEY",
	"OPENAI_COMPAT_MODEL",
];

export async function readConfig(db: D1Database): Promise<Partial<Record<ConfigKey, string>>> {
	try {
		const r = await db.prepare("SELECT key, value FROM config").all<{ key: string; value: string }>();
		const out: Partial<Record<ConfigKey, string>> = {};
		for (const row of r.results ?? []) if ((CONFIG_KEYS as readonly string[]).includes(row.key)) out[row.key as ConfigKey] = row.value;
		return out;
	} catch {
		return {};
	}
}

export async function setConfig(db: D1Database, values: Partial<Record<ConfigKey, string | null>>): Promise<void> {
	const t = Date.now();
	const stmts = Object.entries(values)
		.filter(([k]) => (CONFIG_KEYS as readonly string[]).includes(k))
		.map(([k, v]) =>
			v == null || v === ""
				? db.prepare("DELETE FROM config WHERE key = ?").bind(k)
				: db
						.prepare("INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
						.bind(k, v, t),
		);
	if (stmts.length) await db.batch(stmts);
}

/** Env with D1 settings filled in where no Secret/var is set. */
export async function withConfig<E extends BotEnv>(env: E): Promise<E> {
	if (!env.DB) return env;
	await ensureSchema(env.DB);
	const cfg = await readConfig(env.DB);
	const merged = { ...env } as Record<string, unknown>;
	for (const [k, v] of Object.entries(cfg)) {
		if (k === "CLAIM_CODE") continue;
		if (merged[k] === undefined || merged[k] === null || merged[k] === "") merged[k] = v;
	}
	return merged as E;
}

export function randomSecret(len = 40): string {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
	const bytes = new Uint8Array(len);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

export function randomCode(): string {
	const b = new Uint32Array(1);
	crypto.getRandomValues(b);
	return String(100000 + (b[0] % 900000));
}
