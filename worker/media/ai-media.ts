/**
 * Voice-to-text and image understanding with free providers and automatic fallback.
 * Voice: Groq Whisper -> Gemini -> Workers AI Whisper.  Images: Gemini -> Groq vision.
 */
import type { Attempt } from "../ai/provider";
import { bytesToBase64 } from "./b64";

export interface MediaEnv {
	GROQ_API_KEY?: string;
	GEMINI_API_KEY?: string;
	GEMINI_MODEL?: string;
	GROQ_WHISPER_MODEL?: string;
	GROQ_VISION_MODEL?: string;
	WORKERS_AI_WHISPER_MODEL?: string;
	AI?: unknown;
}

export interface MediaResult {
	text: string;
	provider: string;
	attempts: Attempt[];
}

export class MediaFailedError extends Error {
	attempts: Attempt[];
	constructor(attempts: Attempt[]) {
		super("all media providers failed");
		this.attempts = attempts;
	}
}

async function timed(f: typeof fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
	const c = new AbortController();
	const t = setTimeout(() => c.abort(), ms);
	try {
		return await f(url, { ...init, signal: c.signal });
	} finally {
		clearTimeout(t);
	}
}

type Runner = () => Promise<string>;

async function firstWorking(runners: Array<[string, Runner]>): Promise<MediaResult> {
	const attempts: Attempt[] = [];
	for (const [name, run] of runners) {
		try {
			const text = (await run()).trim();
			if (!text) {
				attempts.push({ provider: name, ok: false, error: "empty" });
				continue;
			}
			attempts.push({ provider: name, ok: true });
			return { text, provider: name, attempts };
		} catch (err) {
			attempts.push({ provider: name, ok: false, error: err instanceof Error ? err.message.slice(0, 120) : "error" });
		}
	}
	throw new MediaFailedError(attempts);
}

async function geminiGenerate(env: MediaEnv, parts: unknown[], f: typeof fetch): Promise<string> {
	const model = env.GEMINI_MODEL || "gemini-2.5-flash";
	const res = await timed(
		f,
		`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
		{
			method: "POST",
			headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY ?? "" },
			body: JSON.stringify({ contents: [{ role: "user", parts }] }),
		},
		25000,
	);
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const data = (await res.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
	return (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
}

const TRANSCRIBE_PROMPT =
	"Transcribe this voice message exactly as spoken, in its original language (Algerian Darija, Arabic, French or English). Return only the transcript.";

export async function transcribeAudio(env: MediaEnv, bytes: Uint8Array, mime: string, filename: string, f: typeof fetch = fetch): Promise<MediaResult> {
	const runners: Array<[string, Runner]> = [];
	if (env.GROQ_API_KEY) {
		runners.push([
			"stt:groq",
			async () => {
				const fd = new FormData();
				fd.append("file", new Blob([bytes], { type: mime }), filename);
				fd.append("model", env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo");
				fd.append("response_format", "json");
				fd.append("temperature", "0");
				const res = await timed(f, "https://api.groq.com/openai/v1/audio/transcriptions", {
					method: "POST",
					headers: { authorization: `Bearer ${env.GROQ_API_KEY}` },
					body: fd,
				}, 30000);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return ((await res.json()) as { text?: string }).text ?? "";
			},
		]);
	}
	if (env.GEMINI_API_KEY) {
		runners.push([
			"stt:gemini",
			() => geminiGenerate(env, [{ text: TRANSCRIBE_PROMPT }, { inline_data: { mime_type: mime, data: bytesToBase64(bytes) } }], f),
		]);
	}
	if (env.AI) {
		runners.push([
			"stt:workers-ai",
			async () => {
				const ai = env.AI as { run(m: string, i: unknown): Promise<unknown> };
				const out = (await ai.run(env.WORKERS_AI_WHISPER_MODEL || "@cf/openai/whisper-large-v3-turbo", { audio: bytesToBase64(bytes) })) as { text?: string };
				return out?.text ?? "";
			},
		]);
	}
	return firstWorking(runners);
}

export const VISION_PROMPT = `You help Seif (Algeria) understand an image he sent.
Answer in the language of his question; if there is no question, answer in Algerian Darija (Arabic script).
- If the image contains text (job ad, document, screenshot, message): first copy the important text accurately, then summarise.
- For a job ad, list: employer, job, country/city, requirements, salary, deadline, how to apply, contact.
- Only write emails, phone numbers, names and numbers that are clearly visible. If unclear, write (غير واضح).
- Be short and organised. No emojis.`;

export async function describeImage(
	env: MediaEnv,
	bytes: Uint8Array,
	mime: string,
	question: string,
	f: typeof fetch = fetch,
): Promise<MediaResult> {
	const q = question.trim() || "واش كاين في هذي الصورة؟";
	const runners: Array<[string, Runner]> = [];
	if (env.GEMINI_API_KEY) {
		runners.push([
			"vision:gemini",
			() => geminiGenerate(env, [{ text: `${VISION_PROMPT}\n\nQuestion: ${q}` }, { inline_data: { mime_type: mime, data: bytesToBase64(bytes) } }], f),
		]);
	}
	if (env.GROQ_API_KEY && bytes.length <= 3_500_000) {
		runners.push([
			"vision:groq",
			async () => {
				const res = await timed(f, "https://api.groq.com/openai/v1/chat/completions", {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${env.GROQ_API_KEY}` },
					body: JSON.stringify({
						model: env.GROQ_VISION_MODEL || "meta-llama/llama-4-scout-17b-16e-instruct",
						temperature: 0.2,
						max_tokens: 1200,
						messages: [
							{ role: "system", content: VISION_PROMPT },
							{
								role: "user",
								content: [
									{ type: "text", text: q },
									{ type: "image_url", image_url: { url: `data:${mime};base64,${bytesToBase64(bytes)}` } },
								],
							},
						],
					}),
				}, 30000);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const d = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
				return d.choices?.[0]?.message?.content ?? "";
			},
		]);
	}
	return firstWorking(runners);
}
