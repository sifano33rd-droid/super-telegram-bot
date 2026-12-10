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
	/** Phase 3: web research. Keys are Secrets; the rest are vars. */
	TAVILY_API_KEY?: string;
	BRAVE_API_KEY?: string;
	SEARCH_PROVIDER_ORDER?: string;
	WEB_RESEARCH?: string;
	JINA_READER?: string;
	OWNER_EMAIL?: string;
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
