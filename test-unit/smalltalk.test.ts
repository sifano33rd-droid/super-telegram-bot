import { describe, it, expect } from "vitest";
import { isSmallTalk } from "../worker/agents/smalltalk";
import { routeAgent } from "../worker/agents/specialists";

describe("isSmallTalk", () => {
	const yes = [
		// Algerian Darija
		"واش راك", "واش راك خويا؟", "واش راكي", "كيراك", "كي راك لاباس", "لاباس الحمد لله", "واش الأحوال", "واش الجديد", "صحيت", "يعطيك الصحة", "salam wach rak", "labas hamdoulah",
		// Arabic
		"السلام عليكم", "السلام عليكم ورحمة الله وبركاته", "صباح الخير", "مساء الخير", "مرحبا", "أهلا وسهلا", "كيف حالك", "شكرا",
		// English
		"hi", "Hello!", "hey there", "good morning", "how are you?", "hi, how are you?", "what's up", "thanks", "thank you bro",
		// French
		"salut", "bonjour", "salut ça va", "merci",
	];
	const no = [
		"حوسلي على فنادق في مالطا يوظفو الجزائريين",
		"شوف الإيميلات الجدد في gmail تاعي",
		"السلام عليكم، ابعث طلب عمل لـ hr@hotel.com",
		"hi, find me hotel jobs in Malta",
		"تفكر بلي نحب إيطاليا",
		"واش راك، عاوني نكتب رسالة",
		"hello can you check my zapier",
		"ابحث وقارن أسعار الفيزا",
		"",
	];
	for (const t of yes) it(`small talk: ${t}`, () => expect(isSmallTalk(t)).toBe(true));
	for (const t of no) it(`not small talk: ${t || "(empty)"}`, () => expect(isSmallTalk(t)).toBe(false));

	it("existing routing for tasks is unchanged", () => {
		expect(routeAgent("لقالي خدمة reception في مالطا مع فيزا")).toBe("employment");
		expect(routeAgent("شوف الإيميلات الجدد في gmail تاعي")).toBe("automation");
		expect(routeAgent("ابحث وقارن أسعار الفيزا")).not.toBe("automation");
		expect(routeAgent("واش راك")).toBe("orchestrator");
		expect(routeAgent("hello")).toBe("orchestrator");
	});
});

import { cleanCasualReply, defaultGreeting } from "../worker/agents/smalltalk";

describe("casual reply guard", () => {
	it("drops Zapier/tool lines and option menus", () => {
		const bad = "لاباس الحمد لله\nتحب نعاونك في:\n1. نشوف Gmail عن طريق Zapier\n2. نبعث إيميل\n3. نزيد سطر في Sheets";
		expect(cleanCasualReply(bad, "واش راك")).toBe("لاباس الحمد لله\nتحب نعاونك في:".replace("\nتحب نعاونك في:", "\nتحب نعاونك في:"));
	});
	it("falls back to a fixed Darija greeting when only tool talk remains", () => {
		expect(cleanCasualReply("Zapier راهو مربوط. تحب نستعمل Gmail؟", "واش راك")).toBe("لاباس الحمد لله، وانت واش راك؟");
		expect(cleanCasualReply("1. Zapier\n2. Gmail", "hello")).toBe("I'm good, thanks. How are you?");
		expect(defaultGreeting("salut ça va")).toBe("Ça va bien, merci. Et toi ?");
	});
	it("keeps a natural reply unchanged", () => {
		expect(cleanCasualReply("لاباس الحمد لله، وانت واش راك؟", "واش راك")).toBe("لاباس الحمد لله، وانت واش راك؟");
	});
	it("normalizes Persian letters and zero-width marks", async () => {
		const { isSmallTalk } = await import("../worker/agents/smalltalk");
		expect(isSmallTalk("\u200fواش راک")).toBe(true);
	});
});
