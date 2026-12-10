/** GET /f/<token>/<name>: serves the saved CV for 15 minutes so Zapier can attach it. */
import type { BotEnv } from "./env";
import { resolveFileLink } from "../db/actions";
import { getCvFor } from "../db/outbox";
import { ensureSchema } from "../db/schema";

export async function handleFileLink(request: Request, env: BotEnv): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method Not Allowed", { status: 405 });
	const token = new URL(request.url).pathname.split("/")[2] ?? "";
	await ensureSchema(env.DB);
	const lang = await resolveFileLink(env.DB, token);
	if (!lang) return new Response("Not found", { status: 404 });
	const cv = await getCvFor(env.DB, lang);
	if (!cv) return new Response("Not found", { status: 404 });
	return new Response(request.method === "HEAD" ? null : cv.data, {
		headers: {
			"content-type": cv.mime || "application/pdf",
			"content-disposition": `attachment; filename="${cv.filename.replace(/[^\w.\- ]/g, "_")}"`,
			"cache-control": "no-store",
		},
	});
}
