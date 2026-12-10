/**
 * Minimal MCP client (Streamable HTTP transport, JSON-RPC 2.0).
 * Servers are configured in the MCP_SERVERS var (JSON), tokens live in Secrets.
 * Tools are only called when the user sends /mcp call (explicit approval). Optional allow-list per server.
 */
import { isSafeUrl } from "./web";

export interface McpServerConfig {
	name: string;
	url: string;
	/** Name of the Secret holding the bearer token, e.g. "MCP_TOKEN_ZAPIER". */
	token_secret?: string;
	/** If set, only these tools can be called. */
	allow?: string[];
	/** Bearer token stored with the server (servers added from Telegram). */
	token?: string;
}

export interface McpTool {
	name: string;
	description?: string;
	inputSchema?: unknown;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export class McpError extends Error {}

const PROTOCOL_VERSION = "2025-06-18";

export function loadMcpServers(raw: string | undefined): McpServerConfig[] {
	if (!raw) return [];
	try {
		const arr = JSON.parse(raw) as unknown;
		if (!Array.isArray(arr)) return [];
		return arr
			.filter((s): s is McpServerConfig => !!s && typeof s === "object" && typeof (s as McpServerConfig).name === "string" && typeof (s as McpServerConfig).url === "string")
			.filter((s) => /^[a-z0-9_-]{1,30}$/i.test(s.name) && s.url.startsWith("https://") && isSafeUrl(s.url))
			.map((s) => ({
				name: s.name.toLowerCase(),
				url: s.url,
				token_secret: s.token_secret,
				token: typeof s.token === "string" && s.token ? s.token : undefined,
				allow: Array.isArray(s.allow) ? s.allow.map(String) : undefined,
			}));
	} catch {
		return [];
	}
}

/** Parse a JSON or text/event-stream response and return the JSON-RPC message with this id. */
export function parseRpcResponse(body: string, contentType: string, id: number): { result?: unknown; error?: { message?: string } } | null {
	const candidates: unknown[] = [];
	if (contentType.includes("text/event-stream")) {
		for (const event of body.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((l) => l.startsWith("data:"))
				.map((l) => l.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			try {
				candidates.push(JSON.parse(data));
			} catch {
				// ignore non-JSON events
			}
		}
	} else if (body.trim()) {
		try {
			candidates.push(JSON.parse(body));
		} catch {
			return null;
		}
	}
	for (const c of candidates.flat()) {
		const m = c as { id?: unknown; result?: unknown; error?: { message?: string } };
		if (m && m.id === id) return m;
	}
	return null;
}

export class McpClient {
	private sessionId: string | null = null;
	private nextId = 1;
	private cfg: McpServerConfig;
	private token: string | undefined;
	private f: typeof fetch;

	constructor(cfg: McpServerConfig, token: string | undefined, f: typeof fetch = fetch) {
		this.cfg = cfg;
		this.token = token;
		// Workers throws "Illegal invocation" if the global fetch is called as a method of another object,
		// so always call it through a plain wrapper.
		this.f = (input, init) => f(input, init);
	}

	private headers(): Record<string, string> {
		const h: Record<string, string> = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": PROTOCOL_VERSION,
		};
		if (this.token) h.authorization = `Bearer ${this.token}`;
		if (this.sessionId) h["mcp-session-id"] = this.sessionId;
		return h;
	}

	private async post(payload: unknown, timeoutMs = 25000): Promise<Response> {
		const c = new AbortController();
		const t = setTimeout(() => c.abort(), timeoutMs);
		try {
			return await this.f(this.cfg.url, { method: "POST", headers: this.headers(), body: JSON.stringify(payload), signal: c.signal });
		} catch (e) {
			if (e instanceof Error && e.name === "AbortError") throw new McpError("timeout");
			const detail = e instanceof Error ? e.message : String(e);
			throw new McpError(`network error: ${detail.slice(0, 150)}`);
		} finally {
			clearTimeout(t);
		}
	}

	async request(method: string, params?: unknown): Promise<unknown> {
		const id = this.nextId++;
		const res = await this.post({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
		if (res.status === 401 || res.status === 403) throw new McpError("الخادم رفض الدخول: التوكن غالط ولا ناقص");
		if (!res.ok) throw new McpError(`HTTP ${res.status}`);
		const sid = res.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;
		const msg = parseRpcResponse(await res.text(), res.headers.get("content-type") ?? "", id);
		if (!msg) throw new McpError("جواب ماهوش مفهوم من الخادم");
		if (msg.error) throw new McpError(String(msg.error.message ?? "error").slice(0, 200));
		return msg.result;
	}

	async initialize(): Promise<void> {
		await this.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "sifano-agent-bot", version: "1.0.0" },
		});
		const res = await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
		if (!res.ok && res.status !== 202) throw new McpError(`initialized HTTP ${res.status}`);
	}

	async listTools(): Promise<McpTool[]> {
		const out: McpTool[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 5; page++) {
			const r = (await this.request("tools/list", cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
			out.push(...(r?.tools ?? []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })));
			if (!r?.nextCursor) break;
			cursor = r.nextCursor;
		}
		return out;
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<string> {
		const r = (await this.request("tools/call", { name, arguments: args })) as {
			content?: Array<{ type: string; text?: string }>;
			structuredContent?: unknown;
			isError?: boolean;
		};
		const parts = (r?.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`));
		let text = parts.join("\n").trim();
		if (!text && r?.structuredContent) text = JSON.stringify(r.structuredContent, null, 1);
		if (r?.isError) throw new McpError(`الأداة رجعت خطأ: ${text.slice(0, 300)}`);
		return text || "(الأداة ما رجعت حتى نص)";
	}
}

/** Servers from wrangler.jsonc (MCP_SERVERS) plus the ones added from Telegram (MCP_SERVERS_USER). */
export function allMcpServers(env: { MCP_SERVERS?: string; MCP_SERVERS_USER?: string }): McpServerConfig[] {
	const byName = new Map<string, McpServerConfig>();
	for (const s of [...loadMcpServers(env.MCP_SERVERS), ...loadMcpServers(env.MCP_SERVERS_USER)]) byName.set(s.name, s);
	return [...byName.values()];
}

/** Hide secrets inside an MCP URL (e.g. Zapier puts the key in the path). */
export function maskUrl(url: string): string {
	try {
		const u = new URL(url);
		return `${u.hostname}${u.pathname.replace(/[A-Za-z0-9_-]{16,}/g, (s) => s.slice(0, 4) + "...")}`;
	} catch {
		return "?";
	}
}

export function clientFor(env: Record<string, unknown>, cfg: McpServerConfig, f?: typeof fetch): McpClient {
	const token = cfg.token ?? (cfg.token_secret ? (env[cfg.token_secret] as string | undefined) : undefined);
	return new McpClient(cfg, token, f);
}

/** True when a tool only reads data, so the chat agent may run it without asking. */
export function isReadOnlyTool(name: string, annotations?: { readOnlyHint?: boolean }): boolean {
	if (annotations?.readOnlyHint === true) return true;
	const n = name.toLowerCase();
	if (/(send|create|delete|remove|update|write|enable|disable|publish|run_|manage|add_|set_|upload|post|cancel|import|discard|provision|feedback)/.test(n)) return false;
	return /^(inspect|list|get|search|find|read|discover|fetch|query|check|lookup|execute_zapier_read)/.test(n);
}

/** The Zapier server (by name or URL), if one is configured. */
export function findZapier(servers: McpServerConfig[]): McpServerConfig | undefined {
	return servers.find((s) => s.name === "zapier") ?? servers.find((s) => /(^|\.)zapier\.com$/i.test(safeHost(s.url)));
}

function safeHost(u: string): string {
	try {
		return new URL(u).hostname;
	} catch {
		return "";
	}
}
