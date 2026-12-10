import { describe, it, expect } from "vitest";
import { extractEmails, htmlToText, isSafeUrl, parseDuckDuckGo, webSearch, fetchPage, searchProviders } from "../worker/tools/web";
import { enforceGrounding, formatSources } from "../worker/tools/research";
import { normalizeContact, isContacted } from "../worker/db/contacted";
import { makeFakeD1 } from "./fake-d1";

const db = () => makeFakeD1() as unknown as D1Database;

describe("web tools", () => {
	it("blocks unsafe URLs", () => {
		expect(isSafeUrl("https://hotel.hr/careers")).toBe(true);
		for (const u of ["http://localhost/x", "http://127.0.0.1/", "http://10.0.0.5/", "http://192.168.1.1", "file:///etc/passwd", "https://user:pw@site.com", "http://intranet"]) {
			expect(isSafeUrl(u)).toBe(false);
		}
	});

	it("turns HTML into text and finds real emails only", () => {
		const html = `<html><head><title>Jobs &amp; Careers</title><style>.a{}</style><script>var x="bad@script.com"</script></head>
		<body><h1>Join us</h1><p>Send CV to <a href="mailto:Jobs@Hotel-A.hr">jobs&#64;hotel-a.hr</a> or hr [at] hotel-a.hr</p>
		<img src="logo@2x.png"><p>noreply@example.com</p></body></html>`;
		const text = htmlToText(html);
		expect(text).toContain("Join us");
		expect(text).not.toContain("var x");
		const emails = extractEmails(html);
		expect(emails).toContain("jobs@hotel-a.hr");
		expect(emails).toContain("hr@hotel-a.hr");
		expect(emails).not.toContain("noreply@example.com");
		expect(emails.some((e) => e.endsWith(".png"))).toBe(false);
	});

	it("parses DuckDuckGo HTML results", () => {
		const html = `<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fhotel.hr%2Fjobs&rut=x">Hotel <b>jobs</b></a>
		<a class="result__snippet" href="#">Reception staff wanted</a>`;
		const r = parseDuckDuckGo(html);
		expect(r[0]).toEqual({ url: "https://hotel.hr/jobs", title: "Hotel jobs", snippet: "Reception staff wanted" });
	});

	it("only lists providers that have keys (duckduckgo only when asked)", () => {
		expect(searchProviders({ DB: db() })).toEqual([]);
		expect(searchProviders({ DB: db(), GEMINI_API_KEY: "g", TAVILY_API_KEY: "t" })).toEqual(["tavily", "gemini"]);
		expect(searchProviders({ DB: db(), SEARCH_PROVIDER_ORDER: "duckduckgo" })).toEqual(["duckduckgo"]);
	});

	it("falls back from a failing provider to the next, and caches results", async () => {
		const calls: string[] = [];
		const f = (async (url: string) => {
			calls.push(new URL(url).hostname);
			if (url.includes("tavily")) return new Response("quota", { status: 429 });
			return new Response(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: "summary" }] }, groundingMetadata: { groundingChunks: [{ web: { uri: "https://hotel.hr/jobs", title: "hotel.hr" } }] } }],
				}),
			);
		}) as unknown as typeof fetch;
		const env = { DB: db(), TAVILY_API_KEY: "t", GEMINI_API_KEY: "g" };
		const r1 = await webSearch(env, "reception jobs croatia", { fetchImpl: f });
		expect(r1.provider).toBe("gemini");
		expect(r1.results[0].url).toBe("https://hotel.hr/jobs");
		expect(r1.attempts.map((a) => a.ok)).toEqual([false, true]);
		const before = calls.length;
		const r2 = await webSearch(env, "reception jobs croatia", { fetchImpl: f });
		expect(r2.cached).toBe(true);
		expect(calls.length).toBe(before);
	});

	it("parses Tavily and Brave", async () => {
		const f = (async (url: string) => {
			if (url.includes("tavily")) return new Response(JSON.stringify({ results: [{ title: "T", url: "https://a.com/", content: "c" }] }));
			return new Response(JSON.stringify({ web: { results: [{ title: "<b>B</b>", url: "https://b.com/", description: "d" }] } }));
		}) as unknown as typeof fetch;
		expect((await webSearch({ DB: db(), TAVILY_API_KEY: "t" }, "q1", { fetchImpl: f })).results[0].url).toBe("https://a.com/");
		const b = await webSearch({ DB: db(), BRAVE_API_KEY: "b" }, "q2", { fetchImpl: f });
		expect(b.results[0]).toEqual({ title: "B", url: "https://b.com/", snippet: "d" });
	});

	it("fetchPage skips unsafe URLs and non-HTML", async () => {
		let n = 0;
		const f = (async () => {
			n++;
			return new Response("%PDF", { headers: { "content-type": "application/pdf" } });
		}) as unknown as typeof fetch;
		expect(await fetchPage({ DB: db() }, "http://127.0.0.1/", { fetchImpl: f })).toBeNull();
		expect(n).toBe(0);
		expect(await fetchPage({ DB: db() }, "https://site.com/a.pdf", { fetchImpl: f })).toBeNull();
	});
});

describe("grounding guard", () => {
	const sources = [{ n: 1, url: "https://hotel-a.hr/careers", title: "Hotel A", emails: ["jobs@hotel-a.hr"] }];

	it("keeps verified emails, removes invented ones and foreign links", () => {
		const text = "Write to jobs@hotel-a.hr [1] or hr@invented-hotel.com. Apply: https://hotel-a.hr/apply and https://fake.com/x.";
		const g = enforceGrounding(text, sources, { checkLinks: true });
		expect(g.text).toContain("jobs@hotel-a.hr");
		expect(g.text).not.toContain("invented-hotel.com");
		expect(g.text).toContain("https://hotel-a.hr/apply");
		expect(g.text).not.toContain("fake.com");
		expect(g.removedEmails).toEqual(["hr@invented-hotel.com"]);
		expect(g.removedLinks).toEqual(["https://fake.com/x"]);
	});

	it("allows the user's own email and flags already-contacted employers", () => {
		const g = enforceGrounding("Contact jobs@hotel-a.hr. Me: sifano33rd@gmail.com", sources, {
			allowEmails: ["sifano33rd@gmail.com"],
			contacted: ["hotel-a.hr"],
		});
		expect(g.text).toContain("sifano33rd@gmail.com");
		expect(g.text).toContain("راسلتو من قبل");
		expect(g.contactedHits).toEqual(["jobs@hotel-a.hr"]);
	});

	it("formats sources and normalises contacted values", () => {
		expect(formatSources(sources)).toContain("[1] Hotel A - https://hotel-a.hr/careers");
		expect(normalizeContact("Mailto:Jobs@Hotel.HR")).toBe("jobs@hotel.hr");
		expect(normalizeContact("https://www.hotel.hr/jobs")).toBe("hotel.hr");
		expect(normalizeContact("not a site")).toBe("");
		expect(isContacted("hr@careers.hotel.hr", new Set(["hotel.hr"]))).toBe(true);
	});
});
