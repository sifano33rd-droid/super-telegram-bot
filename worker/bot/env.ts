/** Environment bindings and secrets used by the Telegram agent system. */
export interface BotEnv {
	DB: D1Database;
	AI?: Ai;
	TELEGRAM_BOT_TOKEN?: string;
	TELEGRAM_WEBHOOK_SECRET?: string;
	ALLOWED_USER_ID?: string;
	GEMINI_API_KEY?: string;
	GROQ_API_KEY?: string;
	OPENAI_COMPAT_BASE_URL?: string;
	OPENAI_COMPAT_API_KEY?: string;
	OPENAI_COMPAT_MODEL?: string;
	AI_PROVIDER_ORDER?: string;
	GEMINI_MODEL?: string;
	GROQ_MODEL?: string;
	WORKERS_AI_MODEL?: string;
	RATE_LIMIT_PER_MINUTE?: string;
}

export interface WaitUntilCtx {
	waitUntil(promise: Promise<unknown>): void;
}
