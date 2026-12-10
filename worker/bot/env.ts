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
	/** Max calls per provider per day before the router skips it (default 400). Workers AI is never capped here. */
	AI_DAILY_CAP?: string;
	GEMINI_MODEL?: string;
	GROQ_MODEL?: string;
	WORKERS_AI_MODEL?: string;
	RATE_LIMIT_PER_MINUTE?: string;
	/** Phase 3: web research. Keys are Secrets; the rest are vars. */
	TAVILY_API_KEY?: string;
	BRAVE_API_KEY?: string;
	SEARCH_PROVIDER_ORDER?: string;
	WEB_RESEARCH?: string;
	JINA_READER?: string;
	OWNER_EMAIL?: string;
	/** Phase 4: email sending (Secrets: GMAIL_ADDRESS, GMAIL_APP_PASSWORD), media models, MCP servers. */
	GMAIL_ADDRESS?: string;
	GMAIL_APP_PASSWORD?: string;
	EMAIL_FROM_NAME?: string;
	EMAIL_DAILY_LIMIT?: string;
	SMTP_HOST?: string;
	SMTP_PORT?: string;
	GROQ_WHISPER_MODEL?: string;
	GROQ_VISION_MODEL?: string;
	WORKERS_AI_WHISPER_MODEL?: string;
	MCP_SERVERS?: string;
	/** MCP servers added from Telegram with /mcp add (JSON, stored in D1). */
	MCP_SERVERS_USER?: string;
	/** Public origin of this Worker (set per request), used for short-lived CV links. */
	PUBLIC_ORIGIN?: string;
	/** Cloudflare Secret (32+ chars) used to encrypt keys stored in D1. */
	MASTER_KEY?: string;
	/** Phase 2: Cloudflare Workflow that runs multi-agent jobs (binding from wrangler.jsonc). */
	AGENT_WORKFLOW?: AgentWorkflowBinding;
}

/** The subset of the Workflow binding we use (lets tests pass a fake). */
export interface AgentWorkflowBinding {
	create(opts: { id?: string; params: { jobId: number } }): Promise<{ id: string }>;
	get(id: string): Promise<{ terminate(): Promise<void>; status(): Promise<{ status: string }> }>;
}

export interface WaitUntilCtx {
	waitUntil(promise: Promise<unknown>): void;
}
