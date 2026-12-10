/**
 * One-click setup: open https://<worker>/setup?key=<TELEGRAM_WEBHOOK_SECRET> in a browser.
 * Creates the database tables, connects the Telegram webhook to this Worker and sets the command menu.
 */
import type { BotEnv } from "./env";
import { timingSafeEqual } from "./util";
import { ensureSchema } from "../db/schema";
import { randomCode, randomSecret, readConfig, setConfig } from "../db/config";

const COMMANDS = [
	["start", "بداية"],
	["help", "المساعدة"],
	["job", "وظائف بالخارج (بحث في الأنترنت)"],
	["research", "بحث وتحقق"],
	["business", "فرص دخل وعملاء"],
	["email", "كتابة إيميل"],
	["compose", "إيميل يتبعث بعد موافقتك"],
	["outbox", "الإيميلات وحالتها"],
	["content", "أفكار محتوى"],
	["run", "مهمة كبيرة بعدة وكلاء"],
	["runs", "المهام الكبيرة"],
	["contacted", "اللي راسلتهم"],
	["cv", "الـ CV المحفوظ"],
	["memory", "الذاكرة"],
	["tasks", "آخر المهام"],
	["agents", "الوكلاء"],
	["status", "حالة النظام"],
	["mcp", "أدوات خارجية"],
];

function page(title: string, lines: string[], status = 200): Response {
	const body = `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><body style="font-family:sans-serif;max-width:640px;margin:24px auto;padding:0 16px;line-height:1.7">
<h2>${title}</h2>${lines.map((l) => `<p>${l}</p>`).join("")}</body></html>`;
	return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

const esc = (s: string) => s.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);

async function connectTelegram(
	origin: string,
	token: string,
	secret: string,
	f: typeof fetch,
): Promise<{ ok: true; username: string; hook: string } | { ok: false; error: string }> {
	const api = `https://api.telegram.org/bot${token}`;
	const call = async (method: string, body: unknown) => {
		const r = await f(`${api}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		return (await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }))) as { ok: boolean; description?: string; result?: { username?: string } };
	};
	const me = await call("getMe", {});
	if (!me.ok) return { ok: false, error: "التوكن غالط. خوذو من @BotFather: /mybots > البوت > API Token" };
	const hook = `${origin}/telegram/webhook`;
	const set = await call("setWebhook", { url: hook, secret_token: secret, drop_pending_updates: true, allowed_updates: ["message", "callback_query"] });
	if (!set.ok) return { ok: false, error: set.description ?? "setWebhook failed" };
	await call("setMyCommands", { commands: COMMANDS.map(([command, description]) => ({ command, description })) });
	return { ok: true, username: me.result?.username ?? "", hook };
}

const FORM = (msg = "") => `${msg ? `<p style="color:#b00">${msg}</p>` : ""}
<form method="post" action="/setup">
<p><b>توكن البوت</b> (من @BotFather: /mybots > البوت > API Token)</p>
<input name="token" required autocomplete="off" style="width:100%;padding:10px;font-size:16px" placeholder="123456789:AA...">
<p><b>مفتاح Gemini</b> (اختياري، من aistudio.google.com)</p>
<input name="gemini" autocomplete="off" style="width:100%;padding:10px;font-size:16px">
<p><b>مفتاح Groq</b> (اختياري، من console.groq.com)</p>
<input name="groq" autocomplete="off" style="width:100%;padding:10px;font-size:16px">
<p><button type="submit" style="padding:12px 24px;font-size:18px">احفظ واربط</button></p>
</form><p>بلا مفاتيح Gemini ولا Groq البوت يخدم بالذكاء المجاني تاع Cloudflare (أضعف شوية). تقدر تزيدهم من بعد في Telegram بـ /setkey.</p>`;

function formPage(msg = "", status = 200): Response {
	return new Response(
		`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تثبيت البوت</title>
<body style="font-family:sans-serif;max-width:640px;margin:24px auto;padding:0 16px;line-height:1.7"><h2>تثبيت البوت</h2>${FORM(msg)}</body></html>`,
		{ status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
	);
}

export async function handleSetup(request: Request, env: BotEnv, f: typeof fetch = fetch): Promise<Response> {
	const url = new URL(request.url);
	try {
		await ensureSchema(env.DB);
	} catch (err) {
		return page("مشكل في قاعدة البيانات", [esc(err instanceof Error ? err.message : "error"), "تأكد بلي الـ D1 مربوط (binding DB)."], 500);
	}
	if (url.searchParams.has("masterkey")) return masterKeyPage(Boolean(env.MASTER_KEY && env.MASTER_KEY.length >= 32));
	const stored = await readConfig(env.DB, env.MASTER_KEY);
	const configured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET);

	// Mode A: first install from the browser, nothing configured yet -> form (bot token only).
	if (!configured) {
		if (request.method === "GET") return formPage();
		if (request.method !== "POST") return formPage("", 405);
		const form = await request.formData().catch(() => null);
		const token = String(form?.get("token") ?? "").trim();
		if (!/^\d{5,}:[\w-]{20,}$/.test(token)) return formPage("التوكن ماهوش صحيح. لازم يكون كيما 123456789:AA...", 400);
		const secret = stored.TELEGRAM_WEBHOOK_SECRET || randomSecret();
		const res = await connectTelegram(url.origin, token, secret, f);
		if (!res.ok) return formPage(esc(res.error), 400);
		const code = randomCode();
		await setConfig(env.DB, {
			TELEGRAM_BOT_TOKEN: token,
			TELEGRAM_WEBHOOK_SECRET: secret,
			CLAIM_CODE: env.ALLOWED_USER_ID || stored.ALLOWED_USER_ID ? null : code,
			GEMINI_API_KEY: String(form?.get("gemini") ?? "").trim() || undefined,
			GROQ_API_KEY: String(form?.get("groq") ?? "").trim() || undefined,
		} as Record<string, string | null>, env.MASTER_KEY);
		const owned = Boolean(env.ALLOWED_USER_ID || stored.ALLOWED_USER_ID);
		return page("تم الربط", [
			`البوت @${esc(res.username)} مربوط.`,
			owned ? "افتح البوت وابعث /status" : `آخر خطوة: افتح البوت @${esc(res.username)} في Telegram وابعثلو هذا بالضبط:`,
			owned ? "" : `<b style="font-size:28px">/claim ${code}</b>`,
			owned ? "" : "من بعد البوت يخدم معاك انت برك.",
		]);
	}

	// Mode B: Secrets already set in Cloudflare -> needs ?key=<TELEGRAM_WEBHOOK_SECRET>.
	if (!timingSafeEqual(url.searchParams.get("key") ?? "", env.TELEGRAM_WEBHOOK_SECRET!)) {
		return page("البوت مثبت", ["البوت مثبت من قبل. باش تبدل المفاتيح استعمل /setkey في Telegram."], 200);
	}
	const res = await connectTelegram(url.origin, env.TELEGRAM_BOT_TOKEN!, env.TELEGRAM_WEBHOOK_SECRET!, f);
	if (!res.ok) return page("ما تربطش", [esc(res.error)], 400);
	const owned = Boolean(env.ALLOWED_USER_ID);
	if (!owned && !stored.CLAIM_CODE) await setConfig(env.DB, { CLAIM_CODE: randomCode() }, env.MASTER_KEY);
	const code = (await readConfig(env.DB, env.MASTER_KEY)).CLAIM_CODE;
	return page("تم الربط", [
		`البوت @${esc(res.username)} مربوط بـ ${esc(res.hook)}`,
		owned ? "كلشي واجد. افتح البوت وابعث /status" : `آخر خطوة: ابعث للبوت <b>/claim ${esc(code ?? "")}</b>`,
	]);
}

/** Shows a fresh random MASTER_KEY to copy into Cloudflare Secrets. It is generated for this page only and never stored. */
function masterKeyPage(alreadySet: boolean): Response {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const key = btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => (c === "+" ? "-" : c === "/" ? "_" : ""));
	return page("مفتاح التشفير MASTER_KEY", [
		alreadySet ? "<b>MASTER_KEY راهو مركب. ما تبدلوش، وإلا المفاتيح المشفرة ما يتقراوش.</b>" : "",
		"انسخ هذا المفتاح (اضغط عليه مطولا ثم نسخ):",
		`<input readonly value="${key}" style="width:100%;padding:10px;font-size:15px" onclick="this.select()">`,
		"1. افتح dash.cloudflare.com > Workers &amp; Pages > super-telegram-bot > Settings.",
		"2. Variables and Secrets > Add.",
		"3. Type: Secret. Variable name: MASTER_KEY. Value: الصق المفتاح. ثم Deploy.",
		"من بعد ابعث للبوت /status وشوف سطر الأمان.",
		"المفتاح هذا ما يتحفظ في حتى بلاصة. إذا عاودت فتحت الصفحة يطلع مفتاح جديد.",
	]);
}
