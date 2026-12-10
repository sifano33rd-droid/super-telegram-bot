/**
 * One-click setup: open https://<worker>/setup?key=<TELEGRAM_WEBHOOK_SECRET> in a browser.
 * Creates the database tables, connects the Telegram webhook to this Worker and sets the command menu.
 */
import type { BotEnv } from "./env";
import { timingSafeEqual } from "./util";
import { ensureSchema } from "../db/schema";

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

export async function handleSetup(request: Request, env: BotEnv, f: typeof fetch = fetch): Promise<Response> {
	const missing = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET"].filter((k) => !env[k as keyof BotEnv]);
	if (missing.length) return page("ناقصين أسرار", [`زيد في Cloudflare (Settings > Variables and Secrets) كـ Secret: ${missing.join(" و ")}`], 503);
	const url = new URL(request.url);
	if (!timingSafeEqual(url.searchParams.get("key") ?? "", env.TELEGRAM_WEBHOOK_SECRET!)) {
		return page("ممنوع", ["الرابط لازم يكون: /setup?key= ومن بعد نفس الكلمة اللي حطيتها في TELEGRAM_WEBHOOK_SECRET"], 401);
	}
	const lines: string[] = [];
	try {
		await ensureSchema(env.DB);
		lines.push("قاعدة البيانات: جاهزة.");
	} catch (err) {
		return page("مشكل في قاعدة البيانات", [esc(err instanceof Error ? err.message : "error"), "تأكد بلي الـ D1 مربوط (binding DB)."], 500);
	}
	const api = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
	const call = async (method: string, body: unknown) => {
		const r = await f(`${api}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		return (await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }))) as { ok: boolean; description?: string; result?: { username?: string } };
	};
	const me = await call("getMe", {});
	if (!me.ok) return page("التوكن غالط", ["TELEGRAM_BOT_TOKEN ماهوش صحيح. خوذ التوكن من @BotFather (/mybots > البوت > API Token)."], 400);
	const hook = `${url.origin}/telegram/webhook`;
	const set = await call("setWebhook", {
		url: hook,
		secret_token: env.TELEGRAM_WEBHOOK_SECRET,
		drop_pending_updates: true,
		allowed_updates: ["message", "callback_query"],
	});
	if (!set.ok) return page("ما تربطش", [esc(set.description ?? "setWebhook failed"), "تأكد بلي TELEGRAM_WEBHOOK_SECRET فيه غير حروف وأرقام و _ و -."], 400);
	await call("setMyCommands", { commands: COMMANDS.map(([command, description]) => ({ command, description })) });
	lines.push(`Telegram: البوت @${esc(me.result?.username ?? "")} مربوط بـ ${esc(hook)}`);
	lines.push(
		env.ALLOWED_USER_ID
			? "كلشي واجد. افتح البوت وابعث /status"
			: "باقي خطوة وحدة: ابعث أي رسالة للبوت، يردلك برقمك. حطو في Cloudflare كـ Secret باسم ALLOWED_USER_ID.",
	);
	return page("تم الربط", lines);
}
