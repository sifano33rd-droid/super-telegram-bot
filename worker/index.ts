// Export the Workflow and Durable Object classes
export { MyWorkflow } from "./workflow";
export { WorkflowStatusDO } from "./durable-object";
export { AgentWorkflow } from "./agent-workflow";
import { handleTelegramWebhook } from "./bot/handler";
import { cfSmtpConnect } from "./email/cf-socket";
import { handleSetup } from "./bot/setup";
import { handleFileLink } from "./bot/file-link";
import { withConfig } from "./db/config";
import type { BotEnv } from "./bot/env";
import { timingSafeEqual } from "./bot/util";

/**
 * Main Worker fetch handler
 *
 * Handles API routes and WebSocket upgrade requests for workflow management:
 * - POST /api/workflow/start - Create new workflow instance
 * - GET /api/workflow/status/:id - Get workflow status
 * - POST /api/workflow/event/:id - Send events to workflow
 * - GET /ws - WebSocket connection for real-time updates
 */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// Telegram multi-agent bot (added). Existing demo routes below are unchanged.
		if (url.pathname === "/telegram/webhook") {
			const botEnv = { ...(await withConfig(env as unknown as BotEnv)), PUBLIC_ORIGIN: url.origin };
			return handleTelegramWebhook(request, botEnv, ctx, undefined, { smtpConnect: cfSmtpConnect });
		}
		if (url.pathname.startsWith("/f/")) {
			return handleFileLink(request, await withConfig(env as unknown as BotEnv));
		}
		if (url.pathname === "/setup") {
			return handleSetup(request, await withConfig(env as unknown as BotEnv));
		}
		if (url.pathname === "/health") {
			return Response.json({ ok: true, service: "super-telegram-bot" });
		}

		// Demo workflow routes (template leftovers, not used by the bot): locked so strangers
		// cannot start Workflow runs on this account. Admin header = TELEGRAM_WEBHOOK_SECRET.
		if (url.pathname.startsWith("/api/") || url.pathname === "/ws") {
			const cfg = await withConfig(env as unknown as BotEnv);
			const key = request.headers.get("X-Admin-Key") ?? "";
			if (!cfg.TELEGRAM_WEBHOOK_SECRET || !timingSafeEqual(key, cfg.TELEGRAM_WEBHOOK_SECRET)) {
				return Response.json({ error: "Not Found" }, { status: 404 });
			}
		}

		// API: Start a new workflow instance
		if (url.pathname === "/api/workflow/start" && request.method === "POST") {
			try {
				const instance = await env.MY_WORKFLOW.create({
					params: {
						timestamp: Date.now(),
					},
				});

				return Response.json({
					instanceId: instance.id,
					message: "Workflow started successfully",
				});
			} catch {
				return Response.json(
					{ error: "Failed to start workflow" },
					{ status: 500 },
				);
			}
		}

		// API: Get workflow status
		if (url.pathname.startsWith("/api/workflow/status/")) {
			const instanceId = url.pathname.split("/").pop();
			if (!instanceId) {
				return Response.json(
					{ error: "Instance ID required" },
					{ status: 400 },
				);
			}

			try {
				const instance = await env.MY_WORKFLOW.get(instanceId);
				const status = await instance.status();
				return Response.json(status);
			} catch {
				return Response.json(
					{ error: "Failed to get workflow status" },
					{ status: 500 },
				);
			}
		}

		// API: Send event to workflow instance
		if (
			url.pathname.startsWith("/api/workflow/event/") &&
			request.method === "POST"
		) {
			const instanceId = url.pathname.split("/").pop();
			if (!instanceId) {
				return Response.json(
					{ error: "Instance ID required" },
					{ status: 400 },
				);
			}

			try {
				const body = (await request.json()) as {
					approved: boolean;
					comment?: string;
				};
				const instance = await env.MY_WORKFLOW.get(instanceId);

				await instance.sendEvent({
					type: "user-approval",
					payload: body,
				});

				return Response.json({
					success: true,
					message: "Event sent successfully",
				});
			} catch {
				return Response.json(
					{ error: "Failed to send event" },
					{ status: 500 },
				);
			}
		}

		// WebSocket: Connect to workflow status updates
		if (url.pathname === "/ws") {
			const instanceId = url.searchParams.get("instanceId");
			if (!instanceId) {
				return new Response("instanceId query parameter required", {
					status: 400,
				});
			}

			const upgradeHeader = request.headers.get("Upgrade");
			if (upgradeHeader !== "websocket") {
				return new Response("Expected Upgrade: websocket", { status: 426 });
			}

			try {
				const doId = env.WORKFLOW_STATUS.idFromName(instanceId);
				const stub = env.WORKFLOW_STATUS.get(doId);
				return stub.fetch(request);
			} catch {
				return new Response("Failed to establish WebSocket connection", {
					status: 500,
				});
			}
		}

		return Response.json({ error: "Not Found" }, { status: 404 });
	},
} satisfies ExportedHandler<Env>;
