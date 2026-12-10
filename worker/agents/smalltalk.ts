/**
 * Detects greetings and casual chat (Arabic, Algerian Darija, English, French).
 * Such messages are answered by the general orchestrator in "chat" mode: no tools, no app suggestions.
 * A message that also contains a request (anything left after removing greeting words) is NOT small talk.
 */
import { routeAgent } from "./specialists";

const PHRASES = [
	// Algerian Darija / Arabic (Arabic script)
	"السلام عليكم ورحمة الله وبركاته", "السلام عليكم ورحمة الله", "السلام عليكم", "سلام عليكم", "وعليكم السلام", "سلام",
	"صباح الخير", "صباح النور", "مساء الخير", "مساء النور", "تصبح على خير", "ليلة سعيدة", "نهارك مبروك", "نهارك سعيد",
	"واش راك", "واش راكي", "واش راكم", "واشراك", "واش راك داير", "واش راك دايرة", "كيراك", "كي راك", "كيراكي", "كيفاش راك",
	"راك مليح", "راك لاباس", "لاباس عليك", "لاباس", "بخير", "الحمد لله", "الحمدلله", "مليح", "ربي يحفظك", "يعيشك",
	"واش الأحوال", "واش الاحوال", "واش الأخبار", "واش الاخبار", "واش الجديد", "واش كاين", "واش تدير", "واش راك تدير",
	"شخبارك", "شنو أخبارك", "كيف حالك", "كيف الحال", "كيفك", "اهلا وسهلا", "أهلا وسهلا", "اهلا", "أهلا", "اهلين", "مرحبا", "مرحبا بيك",
	"شكرا جزيلا", "شكرا", "يعطيك الصحة", "يعطيك الصحه", "صحيت", "صحا", "بارك الله فيك", "الله يبارك", "تمام", "باهي", "ok",
	// Darija in Latin letters
	"salam alikoum", "salam alaykoum", "salam", "slm", "wach rak", "wech rak", "wach raki", "kirak", "labas", "la bas", "hamdoulah", "hamdullah", "sahit", "saha", "bslama", "beslama",
	// English
	"good morning", "good afternoon", "good evening", "good night", "how are you doing", "how are you", "how r u", "how's it going", "hows it going", "what's up", "whats up", "wassup",
	"hello there", "hello", "hey there", "hey", "hi there", "hi", "thanks a lot", "thank you", "thanks", "nice to meet you", "i'm fine", "im fine", "i am fine", "fine",
	// French
	"bonjour", "bonsoir", "bonne nuit", "salut", "ça va", "ca va", "comment ça va", "comment ca va", "merci beaucoup", "merci", "coucou",
];

/** Words that may accompany a greeting without making it a request. */
const FILLERS = ["كي", "يا", "خويا", "خو", "صاحبي", "حبيبي", "عمي", "اليوم", "و", "انت", "أنت", "نتا", "نتايا", "وانت", "وأنت", "you", "and", "my", "friend", "bro", "brother", "today", "et", "toi", "mon", "ami", "frère", "frere", "sifo", "bot", "seif"];


function normalize(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\u200b-\u200f\u061c\u2066-\u2069\ufeff]/g, "") // zero-width and direction marks
		.replace(/\u06cc/g, "ي")
		.replace(/\u06a9/g, "ك")
		.replace(/[\u0623\u0625\u0622]/g, (c) => c) // keep hamza forms (phrases list has both)
		.replace(/[\u064B-\u0652\u0640]/g, "") // Arabic diacritics and tatweel
		.replace(/[!?.,،؟؛:;"'()\-_*~…]+/g, " ")
		.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

// Phrases go through the same normalization as messages (so "what's up" matches "what s up").
const sorted = [...new Set(PHRASES.map(normalize))].filter(Boolean).sort((a, b) => b.length - a.length);

export function isSmallTalk(text: string): boolean {
	const n = normalize(text);
	if (!n || n.length > 80) return false;
	if (routeAgent(text) !== "orchestrator") return false; // it names a task (jobs, gmail, memory...)
	let rest = ` ${n} `;
	let matched = false;
	for (const p of sorted) {
		const re = new RegExp(`(^|\\s)${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`, "g");
		if (re.test(rest)) {
			matched = true;
			rest = rest.replace(re, " ");
		}
	}
	if (!matched) return false;
	const left = rest.split(" ").filter((w) => w && !FILLERS.includes(w));
	return left.length === 0;
}

const TOOL_WORDS = /zapier|زابير|gmail|جيميل|mcp|sheets?|شيت|canva|كانفا|webhook|أداة|اداة|أدوات|ادوات|تطبيق|تطبيقات|integration|tool|\/[a-z]+|خيارات|options/i;

/** Language of a short message, for the fixed fallback greeting. */
export function greetingLang(text: string): "ar" | "en" | "fr" {
	if (/[\u0600-\u06ff]/.test(text)) return "ar";
	if (/\b(salut|bonjour|bonsoir|ça va|ca va|merci|coucou)\b/i.test(text)) return "fr";
	if (/\b(salam|wach|wech|kirak|labas|sahit|saha)\b/i.test(text)) return "ar";
	return "en";
}

export function defaultGreeting(text: string): string {
	const l = greetingLang(text);
	if (l === "fr") return "Ça va bien, merci. Et toi ?";
	if (l === "en") return "I'm good, thanks. How are you?";
	if (/شكرا|يعطيك|صحيت|بارك|merci|thanks|sahit|saha/i.test(text)) return "بلا مزية خويا، ربي يحفظك.";
	return "لاباس الحمد لله، وانت واش راك؟";
}

/**
 * Last guard for greetings: drop lines that mention tools/apps/commands and any list of options.
 * If nothing natural is left, use a fixed short greeting in the user's language.
 */
export function cleanCasualReply(reply: string, userText: string): string {
	const lines = reply
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const listLines = lines.filter((l) => /^(\d+[.)\-]|[-*•])\s*/.test(l));
	const kept = lines.filter((l) => !TOOL_WORDS.test(l) && !(listLines.length >= 2 && listLines.includes(l)));
	const out = kept.join("\n").trim();
	if (!out || out.length > 300) return defaultGreeting(userText);
	return out;
}
