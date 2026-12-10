import { describe, it, expect } from "vitest";
import { parsePlan, guessAgent, MAX_SUBTASKS } from "../worker/agents/planner";

describe("planner", () => {
	it("parses a clean JSON plan", () => {
		const p = parsePlan('{"subtasks":[{"agent":"job","task":"find reception jobs in Croatia"},{"agent":"content","task":"3 video ideas"}]}', "x");
		expect(p.fallback).toBe(false);
		expect(p.subtasks.map((s) => s.agent)).toEqual(["job", "content"]);
	});
	it("accepts code fences and extra text", () => {
		const p = parsePlan('Here is the plan:\n```json\n{"subtasks":[{"agent":"email","task":"write an email to a hotel"}]}\n```\nDone.', "x");
		expect(p.subtasks).toEqual([{ agent: "email", task: "write an email to a hotel" }]);
	});
	it("drops unknown agents, duplicates and empty tasks, and caps the count", () => {
		const items = [
			{ agent: "hacker", task: "do bad things" },
			{ agent: "verify", task: "not plannable" },
			{ agent: "job", task: "" },
			{ agent: "job", task: "same task" },
			{ agent: "job", task: "same task" },
			...Array.from({ length: 6 }, (_, i) => ({ agent: "research", task: `topic ${i}` })),
		];
		const p = parsePlan(JSON.stringify({ subtasks: items }), "x");
		expect(p.subtasks.length).toBe(MAX_SUBTASKS);
		expect(p.subtasks.every((s) => ["job", "research"].includes(s.agent))).toBe(true);
	});
	it("falls back to one sub-task when the output is garbage", () => {
		const p = parsePlan("sorry I cannot", "اكتبلي إيميل لفندق");
		expect(p.fallback).toBe(true);
		expect(p.subtasks).toEqual([{ agent: "email", task: "اكتبلي إيميل لفندق" }]);
	});
	it("guesses agents from keywords", () => {
		expect(guessAgent("نحوس على خدمة في ألمانيا")).toBe("job");
		expect(guessAgent("أفكار فيديو تيك توك")).toBe("content");
		expect(guessAgent("كيفاش نجيب كليان")).toBe("business");
		expect(guessAgent("ما هي عاصمة كندا")).toBe("research");
	});
});
