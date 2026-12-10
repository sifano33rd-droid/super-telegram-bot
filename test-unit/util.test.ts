import { describe, it, expect } from "vitest";
import { parseCommand, splitMessage, timingSafeEqual, hashText, redact, isArabic } from "../worker/bot/util";

describe("util", () => {
	it("parses commands with bot suffix and args", () => {
		expect(parseCommand("/job@Sifanoagentbot hotels in Croatia")).toEqual({ command: "job", args: "hotels in Croatia" });
		expect(parseCommand("/START")).toEqual({ command: "start", args: "" });
		expect(parseCommand("سلام")).toEqual({ command: null, args: "سلام" });
	});
	it("splits long text under the Telegram limit", () => {
		const parts = splitMessage(("سطر طويل ".repeat(50) + "\n").repeat(40), 4000);
		expect(parts.length).toBeGreaterThan(1);
		for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
	});
	it("compares secrets safely", () => {
		expect(timingSafeEqual("abc123", "abc123")).toBe(true);
		expect(timingSafeEqual("abc123", "abc124")).toBe(false);
		expect(timingSafeEqual("", "x")).toBe(false);
	});
	it("hashes and redacts", () => {
		expect(hashText("a")).toBe(hashText("a"));
		expect(hashText("a")).not.toBe(hashText("b"));
		expect(redact("key=SECRET123 ok", ["SECRET123"])).toBe("key=[REDACTED] ok");
		expect(isArabic("مرحبا")).toBe(true);
	});
});
