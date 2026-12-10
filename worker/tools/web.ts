/**
 * Live web tools: search (several free providers with automatic fallback) and safe page fetching.
 * Results are cached in D1 for 24h to save the free quotas.
 */
import type { Attempt } from "../ai/provider";
import { hashText } from "../bot/util";

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export interface WebEnv {
	DB: D1Database;
	TAVILY_API_KEY?: string;
	BRAVE_API_KEY?: string;
	GEMINI_API_KEY?: string;
	GEMINI_MODEL?: string;
	SEARCH_PROVIDER_ORDER?: string;
	JINA_READER?: string;
}

export interface WebDeps {
	fetchImpl?: typeof fetch;
}

const DEFAULT_SEARCH_ORDER = "tavily,gemini,brave";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const UA = "Mozilla/5.0 (compatible; SifanoAgentBot/1.0; +https://t.me/Sifanoagentbot)";

/** Providers usable with the configured keys, in order. duckduckgo (no key, best effort) only if listed. */
export function searchProviders(env: WebEnv): string[] {
	const order = (env.SEARCH_PROVIDER_ORDER || DEFAULT_SEARCH_ORDER)
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	return order.filter(
		(p) =>
			(p === "tavily" && env.TAVILY_API_KEY) ||
			(p === "brave" && env.BRAVE_API_KEY) ||
			(p === "gemini" && env.GEMINI_API_KEY) ||
			p === "duckduckgo",
	);
}

// ---------------- cache ----------------

export async function cacheGet<T>(db: D1Database, key: string): Promise<T | null> {
	try {
		const row = await db.prepare("SELECT value, created_at FROM search_cache WHERE key = ?").bind(key).first<{ value: string; created_at: number }>();
		if (!row || Date.now() - row.created_at > CACHE_TTL_MS) return null;
		return JSON.parse(row.value) as T;
	} catch {
		return null;
	}
}

export async function cachePut(db: D1Database, key: string, value: unknown): Promise<void> {
	try {
		const t = Date.now();
		await db
			.prepare("INSERT INTO search_cache (key, value, created_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at")
			.bind(key, JSON.stringify(value), t)
			.run();
		if (Math.random() < 0.05) await db.prepare("DELETE FROM search_cache WHERE created_at < ?").bind(t - 2 * CACHE_TTL_MS).run();
	} catch {
		// cache is optional
	}
}

// ---------------- search providers ----------------

async function timed(f: typeof fetch, url: string, init: RequestInit, ms = 12000): Promise<Response> {
	const c = new AbortController();
	const t = setTimeout(() => c.abort(), ms);
	try {
		return await f(url, { ...init, signal: c.signal });
	} finally {
		clearTimeout(t);
	}
}

class HttpError extends Error {
	status: number;
	constructor(status: number) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

async function searchTavily(env: WebEnv, q: string, f: typeof fetch): Promise<SearchResult[]> {
	const res = await timed(f, "https://api.tavily.com/search", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${env.TAVILY_API_KEY}` },
		body: JSON.stringify({ query: q, max_results: 6, search_depth: "basic" }),
	});
	if (!res.ok) throw new HttpError(res.status);
	const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
	return (data.results ?? []).map((r) => ({ title: r.title ?? "", url: r.url ?? "", snippet: r.content ?? "" }));
}

async function searchBrave(env: WebEnv, q: string, f: typeof fetch): Promise<SearchResult[]> {
	const res = await timed(f, `https://api.search.brave.com/res/v1/web/search?count=6&q=${encodeURIComponent(q)}`, {
		headers: { accept: "application/json", "x-subscription-token": env.BRAVE_API_KEY ?? "" },
	});
	if (!res.ok) throw new HttpError(res.status);
	const data = (await res.json()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
	return (data.web?.results ?? []).map((r) => ({ title: stripTags(r.title ?? ""), url: r.url ?? "", snippet: stripTags(r.description ?? "") }));
}

/** Gemini "Grounding with Google Search" (free daily allowance on Flash models). */
async function searchGemini(env: WebEnv, q: string, f: typeof fetch): Promise<SearchResult[]> {
	const model = env.GEMINI_MODEL || "gemini-2.5-flash";
	const res = await timed(
		f,
		`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
		{
			method: "POST",
			headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY ?? "" },
			body: JSON.stringify({
				contents: [{ role: "user", parts: [{ text: `Search the web and list the most relevant, official pages for: ${q}` }] }],
				tools: [{ google_search: {} }],
			}),
		},
		25000,
	);
	if (!res.ok) throw new HttpError(res.status);
	const data = (await res.json()) as {
		candidates?: Array<{
			content?: { parts?: Array<{ text?: string }> };
			groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> };
		}>;
	};
	const cand = data.candidates?.[0];
	const summary = (cand?.content?.parts ?? []).map((p) => p.text ?? "").join(" ").slice(0, 600);
	return (cand?.groundingMetadata?.groundingChunks ?? [])
		.filter((c) => c.web?.uri)
		.map((c, i) => ({ title: c.web?.title ?? "", url: c.web?.uri ?? "", snippet: i === 0 ? summary : "" }));
}

/** Keyless, best effort (may be blocked). Only used when listed in SEARCH_PROVIDER_ORDER. */
async function searchDuckDuckGo(_env: WebEnv, q: string, f: typeof fetch): Promise<SearchResult[]> {
	const res = await timed(f, `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers: { "user-agent": UA } });
	if (!res.ok) throw new HttpError(res.status);
	return parseDuckDuckGo(await res.text());
}

export function parseDuckDuckGo(html: string): SearchResult[] {
	const out: SearchResult[] = [];
	const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) && out.length < 8) {
		let url = decodeEntities(m[1]);
		const u = /[?&]uddg=([^&]+)/.exec(url);
		if (u) url = decodeURIComponent(u[1]);
		if (url.startsWith("//")) url = "https:" + url;
		if (!/^https?:\/\//.test(url)) continue;
		// the snippet follows the title link, before the next result
		const rest = html.slice(re.lastIndex, re.lastIndex + 2000).split(/class="result__a"/)[0];
		const sn = /class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/.exec(rest);
		out.push({ url, title: stripTags(m[2]), snippet: stripTags(sn?.[1] ?? "") });
	}
	return out;
}

const PROVIDERS: Record<string, (env: WebEnv, q: string, f: typeof fetch) => Promise<SearchResult[]>> = {
	tavily: searchTavily,
	brave: searchBrave,
	gemini: searchGemini,
	duckduckgo: searchDuckDuckGo,
};

export interface SearchOutcome {
	results: SearchResult[];
	provider: string | null;
	attempts: Attempt[];
	cached: boolean;
}

/** Search with provider fallback (quota/429/5xx/empty -> next provider). */
export async function webSearch(env: WebEnv, query: string, deps: WebDeps = {}): Promise<SearchOutcome> {
	const f = deps.fetchImpl ?? fetch;
	const q = query.trim().slice(0, 300);
	const key = `s:${hashText(q.toLowerCase())}:${q.length}`;
	const cached = await cacheGet<{ results: SearchResult[]; provider: string }>(env.DB, key);
	if (cached) return { results: cached.results, provider: cached.provider, attempts: [], cached: true };
	const attempts: Attempt[] = [];
	for (const name of searchProviders(env)) {
		try {
			const results = (await PROVIDERS[name](env, q, f)).filter((r) => isSafeUrl(r.url));
			if (!results.length) {
				attempts.push({ provider: `search:${name}`, ok: false, error: "empty" });
				continue;
			}
			attempts.push({ provider: `search:${name}`, ok: true });
			await cachePut(env.DB, key, { results, provider: name });
			return { results, provider: name, attempts, cached: false };
		} catch (err) {
			attempts.push({
				provider: `search:${name}`,
				ok: false,
				status: err instanceof HttpError ? err.status : undefined,
				error: err instanceof Error ? err.message.slice(0, 120) : "error",
			});
		}
	}
	return { results: [], provider: null, attempts, cached: false };
}

// ---------------- page fetching ----------------

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal|.*\.localhost|0\.0\.0\.0|\[?::1\]?|metadata\.google\.internal)$/i;

/** Only public http(s) URLs: no localhost, private IP ranges or credentials in the URL. */
export function isSafeUrl(raw: string): boolean {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return false;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return false;
	if (u.username || u.password) return false;
	const h = u.hostname.toLowerCase();
	if (!h.includes(".") || PRIVATE_HOST.test(h)) return false;
	const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
	if (ip) {
		const [a, b] = [Number(ip[1]), Number(ip[2])];
		if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
	}
	if (h.startsWith("[")) return false; // IPv6 literals: not needed for job sites
	return true;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

export function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
		const k = e.toLowerCase();
		if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
		if (k.startsWith("#")) return String.fromCodePoint(parseInt(k.slice(1), 10) || 32);
		return ENTITIES[k] ?? m;
	});
}

function stripTags(s: string): string {
	return decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

export function htmlToText(html: string): string {
	const s = html
		.replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer)>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	return decodeEntities(s)
		.replace(/[ \t\f\r]+/g, " ")
		.replace(/\n\s*\n+/g, "\n")
		.trim();
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}/gi;
const NOISE_DOMAINS = /(^|\.)(example\.(com|org|net)|sentry\.io|sentry-next\.wixpress\.com|wixpress\.com|domain\.com|email\.com|yourdomain\.com|test\.com)$/i;

/** Emails written on the page (text, mailto links, &#64; entities). Image names and placeholders are dropped. */
export function extractEmails(html: string): string[] {
	const decoded = decodeEntities(html).replace(/\s*\[\s*at\s*\]\s*/gi, "@").replace(/\s*\(\s*at\s*\)\s*/gi, "@");
	const out = new Set<string>();
	for (const m of decoded.match(EMAIL_RE) ?? []) {
		const e = m.toLowerCase().replace(/^mailto:/, "").replace(/\.+$/, "");
		const domain = e.split("@")[1] ?? "";
		if (/\.(png|jpe?g|gif|webp|svg|css|js)$/.test(e)) continue;
		if (NOISE_DOMAINS.test(domain)) continue;
		out.add(e);
		if (out.size >= 15) break;
	}
	return [...out];
}

export interface FetchedPage {
	url: string;
	title: string;
	text: string;
	emails: string[];
}

/** Fetch a public page and return its readable text and emails. Returns null on any failure. */
export async function fetchPage(env: WebEnv, url: string, deps: WebDeps = {}): Promise<FetchedPage | null> {
	if (!isSafeUrl(url)) return null;
	const f = deps.fetchImpl ?? fetch;
	const key = `p:${hashText(url)}:${url.length}`;
	const cached = await cacheGet<FetchedPage>(env.DB, key);
	if (cached) return cached;
	let page: FetchedPage | null = null;
	try {
		const res = await timed(f, url, { headers: { "user-agent": UA, accept: "text/html,text/plain;q=0.9" }, redirect: "follow" }, 10000);
		const finalUrl = res.url && isSafeUrl(res.url) ? res.url : url;
		const type = res.headers.get("content-type") ?? "";
		if (res.ok && (type.includes("html") || type.includes("text") || !type)) {
			const raw = (await res.text()).slice(0, 400_000);
			const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw)?.[1] ?? "").slice(0, 200);
			page = { url: finalUrl, title, text: htmlToText(raw).slice(0, 20_000), emails: extractEmails(raw) };
		}
	} catch {
		page = null;
	}
	// Optional reader for JavaScript-heavy pages (free, rate limited). Enable with JINA_READER=on.
	if ((!page || page.text.length < 200) && env.JINA_READER === "on") {
		try {
			const res = await timed(f, `https://r.jina.ai/${url}`, { headers: { accept: "text/plain" } }, 15000);
			if (res.ok) {
				const txt = (await res.text()).slice(0, 20_000);
				page = { url: page?.url ?? url, title: page?.title ?? "", text: txt, emails: [...new Set([...(page?.emails ?? []), ...extractEmails(txt)])] };
			}
		} catch {
			// keep what we have
		}
	}
	if (page) await cachePut(env.DB, key, page);
	return page;
}

export function hostOf(url: string): string {
	try {
		return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
	} catch {
		return "";
	}
}

export function normalizeUrl(url: string): string {
	try {
		const u = new URL(url);
		u.hash = "";
		for (const p of [...u.searchParams.keys()]) if (/^utm_|^fbclid$|^gclid$/i.test(p)) u.searchParams.delete(p);
		return `${u.hostname.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
	} catch {
		return url;
	}
}
