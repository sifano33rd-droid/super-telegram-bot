/**
 * Cloudflare Workflow that runs one multi-agent job durably.
 * Each step is persisted: if the Worker restarts or a provider fails, the Workflow retries the
 * failed step and never repeats finished ones. /resume starts a new instance that reuses D1 results.
 */
import { WorkflowEntrypoint, WorkflowStep } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStepConfig } from "cloudflare:workers";
import { runJobPipeline, type StepRunner } from "./agents/pipeline";
import type { BotEnv } from "./bot/env";
import { withConfig } from "./db/config";

export interface AgentJobParams {
	jobId: number;
}

const STEP_CONFIG = {
	retries: { limit: 2, delay: "20 seconds", backoff: "exponential" },
	timeout: "4 minutes",
} satisfies WorkflowStepConfig;

export class AgentWorkflow extends WorkflowEntrypoint<Env, AgentJobParams> {
	async run(event: WorkflowEvent<AgentJobParams>, step: WorkflowStep) {
		const env = await withConfig(this.env as unknown as BotEnv);
		const runner: StepRunner = (name, fn) => step.do(name, STEP_CONFIG, fn as never) as never;
		return runJobPipeline(env, Number(event.payload.jobId), runner);
	}
}
