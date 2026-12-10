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
