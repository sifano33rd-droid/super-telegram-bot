/**
 * Specialist agents used by the orchestrator (natural chat).
 * Each agent has a fixed list of tools it may use. The orchestrator routes each message to one agent;
 * a tool outside the agent's list is refused and logged.
 */
export type ToolName =
	| "web_search"
	| "read_page"
	| "remember"
	| "recall_memory"
	| "forget_memory"
	| "prepare_email"
	| "mcp_call"
	| "list_contacted"
	| "cv_info"
	| "security_status"
	| "start_big_task";

export type SpecialistId =
	| "orchestrator"
	| "research"
	| "employment"
	| "business"
	| "developer"
	| "automation"
	| "documents"
	| "memory"
	| "security"
	| "qa";

export interface Specialist {
	id: SpecialistId;
	nameAr: string;
	nameEn: string;
	descAr: string;
	tools: ToolName[];
	focus: string;
	/** Lower-case keywords (Arabic, Darija, English, French) that route a message here. */
	keywords: string[];
}

const ALL_TOOLS: ToolName[] = [
	"web_search",
	"read_page",
	"remember",
	"recall_memory",
	"forget_memory",
	"prepare_email",
	"mcp_call",
	"list_contacted",
	"cv_info",
	"security_status",
	"start_big_task",
];

export const SPECIALISTS: Record<SpecialistId, Specialist> = {
	orchestrator: {
		id: "orchestrator",
		nameAr: "المنسق",
		nameEn: "Orchestrator",
		descAr: "يفهم الطلب، يختار الأدوات ولا يبعث المهام الكبيرة لعدة وكلاء في نفس الوقت",
		tools: ALL_TOOLS,
		focus: "General assistant. For a big goal with several independent parts (for example: find jobs AND write emails AND make a plan), call start_big_task so several agents work in parallel and a verifier checks the result.",
		keywords: [],
	},
	research: {
		id: "research",
		nameAr: "الباحث",
		nameEn: "Research",
		descAr: "بحث في الأنترنت، تحقق من المصادر، مقارنات وملخصات",
		tools: ["web_search", "read_page", "recall_memory", "remember"],
		focus: "Research agent. Search, read the best sources, compare, and answer with the source links you actually read. Say clearly what is uncertain.",
		keywords: ["ابحث", "حوس", "حوسلي", "قارن", "مقارنة", "معلومات", "research", "compare", "source", "recherche", "news", "أخبار", "واش هي", "شنو هو", "what is"],
	},
	employment: {
		id: "employment",
		nameAr: "وكيل التوظيف",
		nameEn: "Employment",
		descAr: "وظائف بالخارج، أصحاب العمل، الكفالة والتأشيرات، وكالات التوظيف، متابعة الطلبات",
		tools: ["web_search", "read_page", "list_contacted", "cv_info", "prepare_email", "recall_memory", "remember", "start_big_task"],
		focus:
			"Employment agent for working abroad. Find real employers and official agencies that hire non-EU workers, with the email from the official site or a real job post, and the source link. Skip employers already contacted (list_contacted), agencies that charge the worker, and employers whose main work is pork or alcohol. Explain the visa route honestly. Emails only through prepare_email.",
		keywords: ["خدمة", "وظيف", "وظائف", "عمل", "شغل", "فيزا", "تأشير", "كفالة", "سبونسر", "تقديم", "طلب عمل", "job", "jobs", "work permit", "visa", "sponsor", "hiring", "recruit", "employer", "emploi", "travail", "cv ", "hotel", "فندق", "reception", "رسبسيون"],
	},
	business: {
		id: "business",
		nameAr: "وكيل الأعمال",
		nameEn: "Business",
		descAr: "أفكار مشاريع، دراسة السوق، زبائن، فرص دخل",
		tools: ["web_search", "read_page", "recall_memory", "remember"],
		focus: "Business agent. Practical, low-cost ideas for an online clothing seller in Algeria and content creator: market research, customers, pricing, channels, revenue. Use real data from sources and give numbers only when a source shows them.",
		keywords: ["بزنس", "مشروع", "تجارة", "بيع", "زبائن", "سوق", "ربح", "دخل", "حانوت", "ملابس", "business", "market", "customers", "sales", "revenue", "leads", "commerce", "vente", "marketing", "ماركتينغ"],
	},
	developer: {
		id: "developer",
		nameAr: "المبرمج",
		nameEn: "Developer",
		descAr: "كتابة كود، تصحيح أخطاء، شرح، توثيق (ما يشغلش الكود)",
		tools: ["web_search", "read_page"],
		focus: "Developer agent. Write and explain code, debug errors, suggest tests and docs. You cannot run code or change the repository: give the code and exact steps. Mention that changes to this bot are deployed by pushing to GitHub main.",
		keywords: ["كود", "برمج", "برنامج", "خطأ في", "error", "bug", "code", "coding", "javascript", "typescript", "python", "api", "github", "cloudflare", "worker", "deploy", "html", "css", "sql"],
	},
	automation: {
		id: "automation",
		nameAr: "وكيل الأتمتة",
		nameEn: "Automation",
		descAr: "Zapier والتطبيقات المربوطة (Gmail، Sheets، Canva...)، webhooks",
		tools: ["mcp_call", "recall_memory", "remember"],
		focus: "Automation agent. Use the user's connected apps through mcp_call (Zapier: inspect_zapier_actions first, then read or write actions). Reading runs directly; changes wait for the approval button. Never send emails through mcp_call.",
		keywords: ["zapier", "زابير", "gmail", "جيميل", "sheet", "شيت", "شيتس", "canva", "كانفا", "inbox", "الإيميلات", "ايميلاتي", "إيميلاتي", "اوتوماتيك", "أتمتة", "automation", "webhook", "trello", "notion", "calendar", "تقويم", "pinterest", "buffer"],
	},
	documents: {
		id: "documents",
		nameAr: "وكيل الوثائق",
		nameEn: "Documents",
		descAr: "تحليل الـ CV، رسائل التحفيز، كتابة وتصحيح الوثائق",
		tools: ["cv_info", "recall_memory", "remember", "prepare_email"],
		focus: "Documents agent. Review and improve CVs, cover letters and documents. Be concrete: what to change and the improved text. You can see which CV files are saved (cv_info) but not their content unless the user pastes it or sends it as an image.",
		keywords: ["سيفي", "السيفي", "cv", "resume", "lettre", "cover letter", "رسالة تحفيز", "motivation", "وثيقة", "وثائق", "document", "pdf", "lebenslauf", "europass", "ترجم", "translate", "traduire"],
	},
	memory: {
		id: "memory",
		nameAr: "وكيل الذاكرة",
		nameEn: "Memory",
		descAr: "يحفظ ويلقى وينسى المعلومات والتفضيلات",
		tools: ["remember", "recall_memory", "forget_memory"],
		focus: "Memory agent. Save lasting facts the user asks you to remember, find saved facts, and delete them when he asks. Confirm exactly what was saved or deleted, with its number.",
		keywords: ["تفكر", "فكرني", "احفظ", "سجل", "انسى", "امسح من الذاكرة", "واش تعرف علي", "remember", "forget", "memory", "ذاكرة", "souviens"],
	},
	security: {
		id: "security",
		nameAr: "وكيل الأمان",
		nameEn: "Security",
		descAr: "حالة التشفير والمفاتيح (أسامي برك)، سجل العمليات، نصائح أمان",
		tools: ["security_status"],
		focus: "Security agent. Report key encryption status and recent external actions from security_status. Never reveal or ask for secret values in chat; keys are added with /setkey or as Cloudflare Secrets.",
		keywords: ["أمان", "امان", "سيكيريتي", "security", "مفتاح", "مفاتيح", "token", "توكن", "password", "باسورد", "تشفير", "encrypt", "hack", "هكر", "audit", "سجل العمليات"],
	},
	qa: {
		id: "qa",
		nameAr: "المدقق",
		nameEn: "Quality Assurance",
		descAr: "يراجع الأجوبة: يحذف الإيميلات والروابط اللي ما تحققوش، ويراجع المهام الكبيرة",
		tools: ["web_search", "read_page"],
		focus: "Quality agent. Check claims against sources and point out what is missing or unverified.",
		keywords: ["تحقق", "راجع", "صحيح ولا", "verify", "check if", "fact check", "vérifier"],
	},
};

export const ROUTABLE: SpecialistId[] = ["employment", "automation", "documents", "memory", "security", "developer", "business", "research", "qa"];

/** Pick the agent for a message by keywords. Ties and no match go to the orchestrator (all tools). */
export function routeAgent(text: string): SpecialistId {
	const t = ` ${text.toLowerCase()} `;
	let best: SpecialistId = "orchestrator";
	let bestScore = 0;
	let tie = false;
	for (const id of ROUTABLE) {
		const score = SPECIALISTS[id].keywords.reduce((n, k) => n + (t.includes(k) ? 1 : 0), 0);
		if (score > bestScore) {
			best = id;
			bestScore = score;
			tie = false;
		} else if (score > 0 && score === bestScore) tie = true;
	}
	if (tie || bestScore === 0) return "orchestrator";
	return best;
}

export function canUse(agent: SpecialistId, tool: string): boolean {
	return (SPECIALISTS[agent]?.tools as string[] | undefined)?.includes(tool) ?? false;
}
