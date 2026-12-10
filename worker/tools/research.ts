/**
 * Live research for agents: make search queries, search, read the best pages, and build an
 * EVIDENCE block. After the model answers, enforceGrounding() removes any email or link that
 * is not on the fetched pages, so the bot cannot hand the user an invented email.
 */
import { callModel } from "../bot/agent-runner";
import type { BotEnv } from "../bot/env";
import * as store from "../db/store";
import { isContacted } from "../db/contacted";
import { fetchPage, hostOf, normalizeUrl, searchProviders, webSearch, type SearchResult } from "./web";

export interface Source {
	n: number;
	url: string;
	title: string;
	snippet: string;
	text: string;
	emails: string[];
	fetched: boolean;
}

/** What is stored per sub-task and used to check the final answer. */
export interface SourceRef {
	n: number;
	url: string;
	title: string;
	emails: string[];
}

export interface Evidence {
	status: "ok" | "no-provider" | "no-results";
	queries: string[];
	provider: string | null;
	sources: Source[];
}

export interface ResearchOptions {
	fetchImpl?: typeof fetch;
	/** First citation number (pipeline gives each sub-task its own range: 1, 11, 21, 31). */
	start?: number;
	maxResults?: number;
	maxPages?: number;
}

export const QUERY_SYSTEM = `You write web search queries for a research assistant.
Given a task, reply with JSON only: {"queries":["...","..."]} with 1 to 3 short queries.
- Write queries in English, plus one in the local language of the country when useful (e.g. Croatian, Italian, German, French).
- Be concrete: country, city, job title, and words like careers, jobs, "visa sponsorship", "work permit", contact, email, official.
- Prefer official sources (government sites, employer career pages, official job boards).
- No search operators, no explanations.`;

const PAGE_CHARS = 1800;

function parseQueries(text: string, fallback: string): string[] {
	try {
		const m = /\{[\s\S]*\}/.exec(text.replace(/```(?:json)?/gi, ""));
		const obj = m ? (JSON.parse(m[0]) as { queries?: unknown }) : null;
		const qs = Array.isArray(obj?.queries) ? obj!.queries.map((q) => String(q).trim()).filter((q) => q.length > 2) : [];
		if (qs.length) return [...new Set(qs)].slice(0, 3).map((q) => q.slice(0, 200));
	} catch {
		// fall through
	}
	return [fallback.replace(/\s+/g, " ").slice(0, 200)];
}

/** Round-robin merge so each query contributes, without duplicate URLs. */
function mergeResults(lists: SearchResult[][], max: number): SearchResult[] {
	const seen = new Set<string>();
	const out: SearchResult[] = [];
	for (let i = 0; out.length < max; i++) {
		let any = false;
		for (const list of lists) {
			const r = list[i];
			if (!r) continue;
			any = true;
			const key = normalizeUrl(r.url);
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(r);
			if (out.length >= max) break;
		}
		if (!any) break;
	}
	return out;
}

export async function gatherEvidence(env: BotEnv, task: string, opts: ResearchOptions = {}): Promise<Evidence> {
	const start = opts.start ?? 1;
	if (!searchProviders(env).length) return { status: "no-provider", queries: [], provider: null, sources: [] };
	let queries: string[];
	try {
		const q = await callModel(env, QUERY_SYSTEM, task.slice(0, 1500), { maxTokens: 200, temperature: 0.2, fetchImpl: opts.fetchImpl });
		queries = parseQueries(q.text, task);
	} catch {
		queries = parseQueries("", task);
	}
	const outcomes = await Promise.all(queries.map((q) => webSearch(env, q, { fetchImpl: opts.fetchImpl })));
	const attempts = outcomes.flatMap((o) => o.attempts);
	if (attempts.length) await store.logProviderAttempts(env.DB, attempts);
	const merged = mergeResults(outcomes.map((o) => o.results), opts.maxResults ?? 6);
	if (!merged.length) return { status: "no-results", queries, provider: null, sources: [] };
	const maxPages = opts.maxPages ?? 4;
	const pages = await Promise.all(merged.map((r, i) => (i < maxPages ? fetchPage(env, r.url, { fetchImpl: opts.fetchImpl }) : Promise.resolve(null))));
	const sources: Source[] = merged.map((r, i) => {
		const p = pages[i];
		return {
			n: start + i,
			url: p?.url ?? r.url,
			title: (p?.title || r.title || hostOf(r.url)).slice(0, 160),
			snippet: r.snippet.slice(0, 500),
			text: (p?.text ?? "").slice(0, PAGE_CHARS),
			emails: p?.emails ?? [],
			fetched: Boolean(p),
		};
	});
	return { status: "ok", queries, provider: outcomes.find((o) => o.provider)?.provider ?? null, sources };
}

export function buildEvidenceBlock(ev: Evidence, contacted: string[]): string {
	const lines = [
		`EVIDENCE - live web results fetched today (${new Date().toISOString().slice(0, 10)}). Use ONLY this for facts, employers, emails and numbers.`,
	];
	for (const s of ev.sources) {
		lines.push(`\n[${s.n}] ${s.title} (${hostOf(s.url)})`);
		if (s.snippet) lines.push(`Snippet: ${s.snippet}`);
		if (s.text) lines.push(`Page text: ${s.text}`);
		lines.push(`Emails written on this page: ${s.emails.length ? s.emails.join(", ") : "none"}`);
	}
	if (contacted.length) lines.push(`\nALREADY CONTACTED by the user - skip these employers: ${contacted.slice(0, 150).join(", ")}`);
	lines.push(
		"\nRULES FOR USING THE EVIDENCE:",
		"- Put the source number after each fact, like [3].",
		"- Only give an email if it is listed under 'Emails written on this page'. Never guess an email from a domain.",
		"- Do not write any links. The list of sources with links is added automatically.",
		"- If the evidence is weak or old, say so clearly and say what to search next.",
	);
	return lines.join("\n");
}

const EMAIL_IN_TEXT = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}/gi;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>()\[\]"'`]+/gi;

export interface GroundingResult {
	text: string;
	removedEmails: string[];
	removedLinks: string[];
	contactedHits: string[];
}

/**
 * Deterministic safety net (no AI):
 * - emails not found on a fetched page (and not given by the user) are removed;
 * - emails/domains the user already contacted are flagged;
 * - links whose site is not one of the sources are removed (only when checkLinks is on).
 */
export function enforceGrounding(
	text: string,
	sources: SourceRef[],
	opts: { contacted?: string[]; allowEmails?: string[]; checkLinks?: boolean } = {},
): GroundingResult {
	const allowed = new Set<string>([...sources.flatMap((s) => s.emails), ...(opts.allowEmails ?? [])].map((e) => e.toLowerCase()));
	const contacted = new Set((opts.contacted ?? []).map((c) => c.toLowerCase()));
	const hosts = new Set(sources.map((s) => hostOf(s.url)).filter(Boolean));
	const removedEmails: string[] = [];
	const removedLinks: string[] = [];
	const contactedHits: string[] = [];
	let out = text;
	if (opts.checkLinks) {
		out = out.replace(URL_IN_TEXT, (raw) => {
			const url = raw.replace(/[.,;:!?]+$/, "");
			const tail = raw.slice(url.length);
			const h = hostOf(url);
			const ok = [...hosts].some((s) => h === s || h.endsWith("." + s) || s.endsWith("." + h));
			if (ok) return raw;
			removedLinks.push(url);
			return "[رابط محذوف: ماهوش من المصادر]" + tail;
		});
	}
	out = out.replace(EMAIL_IN_TEXT, (raw) => {
		const e = raw.toLowerCase();
		if (contacted.size && isContacted(e, contacted)) {
			contactedHits.push(e);
			return `${raw} [راسلتو من قبل - تجاهل]`;
		}
		if (allowed.has(e)) return raw;
		removedEmails.push(e);
		return "[إيميل محذوف: ما لقيتوش في المصادر]";
	});
	return { text: out, removedEmails, removedLinks, contactedHits };
}

export function toRefs(sources: Source[]): SourceRef[] {
	return sources.map((s) => ({ n: s.n, url: s.url, title: s.title, emails: s.emails }));
}

export function formatSources(sources: SourceRef[]): string {
	if (!sources.length) return "";
	return "\n\nالمصادر:\n" + sources.map((s) => `[${s.n}] ${s.title ? s.title + " - " : ""}${s.url}`).join("\n");
}

export function emailsIn(text: string): string[] {
	return (text.match(EMAIL_IN_TEXT) ?? []).map((e) => e.toLowerCase());
}
