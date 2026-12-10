import { describe, it, expect } from "vitest";
import { routeAgent, canUse, SPECIALISTS } from "../worker/agents/specialists";
import { verifyAnswer, toolSpecs } from "../worker/agents/chat-agent";

describe("agent registry and router", () => {
	it("routes by keywords and falls back to the orchestrator", () => {
		expect(routeAgent("لقالي خدمة reception في مالطا مع فيزا")).toBe("employment");
		expect(routeAgent("شوف الإيميلات الجدد في gmail تاعي")).toBe("automation");
		expect(routeAgent("تفكر بلي نحب إيطاليا")).toBe("memory");
		expect(routeAgent("واش راك")).toBe("orchestrator");
		expect(routeAgent("حالة الأمان والمفاتيح")).toBe("security");
	});
	it("enforces tool permissions", () => {
		expect(canUse("research", "web_search")).toBe(true);
		expect(canUse("research", "prepare_email")).toBe(false);
		expect(canUse("security", "mcp_call")).toBe(false);
		expect(canUse("developer", "mcp_call")).toBe(false);
		expect(canUse("orchestrator", "mcp_call")).toBe(true);
		for (const a of Object.values(SPECIALISTS)) expect(a.tools.length).toBeGreaterThan(0);
		const names = toolSpecs("research", true).map((t) => t.function.name);
		expect(names).not.toContain("mcp_call");
		expect(toolSpecs("orchestrator", false).map((t) => t.function.name)).not.toContain("mcp_call");
	});
	it("QA removes emails and links not seen in sources", () => {
		const r = verifyAnswer("اكتب لـ hr@real.com و fake@invented.com، شوف https://real.com/jobs و https://made.up/x", ["source: hr@real.com https://real.com/jobs"]);
		expect(r.removed).toBe(2);
		expect(r.text).toContain("hr@real.com");
		expect(r.text).toContain("https://real.com/jobs");
		expect(r.text).not.toContain("fake@invented.com");
		expect(r.text).not.toContain("made.up");
	});
});
