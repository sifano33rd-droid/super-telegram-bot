# بوت الوكلاء الذكي (Sifano Agent Bot) - المرحلة 1 و 2

نظام وكلاء ذكاء اصطناعي يخدم عبر Telegram (البوت: @Sifanoagentbot)، مستضاف على Cloudflare Workers، والذاكرة في Cloudflare D1.

> الواجهة التجريبية القديمة (صفحة Workflows) باقية كما هي ولم تُحذف.

## واش كاين في المرحلة 1
- استقبال رسائل Telegram عبر webhook محمي بـ secret token.
- البوت يقبل غير الـ Telegram User ID تاعك، والباقي يتجاهلهم بصمت.
- منع تكرار نفس الرسالة (Telegram ساعات يعاود يبعث) ومنع تكرار نفس الطلب خلال 10 دقايق.
- حد للرسائل: 20 رسالة في الدقيقة (تقدر تبدلو).
- ذاكرة دائمة في D1: `/memory`.
- سجل المهام ونتائجها وحالة كل وكيل: `/tasks` و `/agents` و `/status`.
- 7 وكلاء بتعليمات وحدود منفصلة: المشرف، صياد الوظائف، الباحث، الأعمال، الإيميل (ما يبعثش وحدو)، المحتوى، المدقق.
- مزودي AI بالترتيب مع تبديل تلقائي كي يكمل الحد المجاني: Gemini ثم Groq ثم مزود مخصص ثم Workers AI.

## واش زاد في المرحلة 2
- الأمر `/run <طلب كبير>`: المشرف يقسم الطلب لـ 1 حتى 4 أجزاء ويعطي كل جزء للوكيل المناسب.
- الوكلاء يخدمو في نفس الوقت (بالتوازي) داخل Cloudflare Workflows.
- كل جزء خطوة محفوظة: إذا طاح مزود AI ولا السيرفر، الخطوة تتعاود وحدها (حتى زوج مرات، بين المحاولة والأخرى 20 ثانية وتزيد)، والأجزاء اللي كملت ما تتعاودش.
- المدقق يقرا كل النتائج، يحذف أو يعلّم أي إيميل، رابط، رقم ولا شركة تبان مخترعة، يحذف أي حاجة ضد شروطك (خنزير، خمر، وكالات تخلّص العامل)، ويجمع جواب واحد مع قائمة "للتحقق".
- يبعثلك في Telegram: الخطة، كل جزء كي يكمل (1/3، 2/3...)، ومن بعد النتيجة النهائية.
- إذا جزء فشل: المهمة تولي "كملت ناقصة" وتقدر تكملها بـ `/resume رقم`. يعاود غير الأجزاء الناقصة.
- `/cancel رقم` يوقف المهمة، و`/runs` يوريك كل المهام الكبيرة وحالتها.
- نفس الطلب في أقل من 10 دقايق ما يتعاودش.

## واش مازال (المراحل الجاية)
- المرحلة 3: بحث حقيقي في الأنترنت للوظائف والبحث (مفتاح بحث مجاني)، وMCP للأدوات الخارجية.
- المرحلة 4: الصور والرسائل الصوتية.

> ملاحظة صريحة: في المرحلة 1 الوكلاء ما عندهمش أنترنت. ما يخترعوش إيميلات ولا روابط، ويقولولك وين تتحقق.

## الأوامر
| الأمر | واش يدير |
|---|---|
| /start | بداية وقائمة الأوامر |
| /help | المساعدة |
| /agents | الوكلاء وحالتهم |
| /job طلبك | وظائف بالخارج وتأشيرات |
| /research سؤالك | بحث وتحقق |
| /business طلبك | فرص دخل وعملاء |
| /email طلبك | كتابة إيميل جاهز للنسخ |
| /content طلبك | أفكار فيديو ومحتوى |
| /run طلب كبير | المشرف يقسمو على عدة وكلاء + المدقق يراجع |
| /runs | المهام الكبيرة وحالتها |
| /runs رقم | تفاصيل مهمة والنتيجة تاعها |
| /resume رقم | كمّل مهمة حبست ولا ناقصة |
| /cancel رقم | وقف مهمة |
| /tasks | آخر 10 مهام |
| /memory | عرض الذاكرة |
| /memory add نص | زيد معلومة للذاكرة |
| /memory del رقم | نحي معلومة |
| /status | حالة النظام والمزودين |

أي رسالة بلا أمر يجاوب عليها المشرف ويتفكر آخر 10 رسائل.

## التثبيت من التيليفون (Android) خطوة بخطوة

### 1. ردّ المستودع خاص (Private)
GitHub > المستودع > Settings > Danger Zone > Change visibility > Private.

### 2. اصنع قاعدة البيانات D1
1. افتح dash.cloudflare.com من المتصفح.
2. Storage & Databases > D1 > Create database.
3. الاسم: `sifano-agent-db` > Create.
4. انسخ **Database ID**.
5. في GitHub افتح ملف `wrangler.jsonc` (في الفرع الجديد)، وبدل `REPLACE_WITH_YOUR_D1_DATABASE_ID` بالـ ID.

### 3. صنع الجداول
1. في D1 افتح القاعدة `sifano-agent-db` > Console.
2. انسخ كامل محتوى الملف `migrations/0001_init.sql` والصقو في الـ Console > Execute.
3. من بعد دير نفس الحاجة بالملف `migrations/0002_jobs.sql` (جداول المرحلة 2).

### 4. المفاتيح المجانية (ما تبعثهم لحتى واحد)
- Gemini: aistudio.google.com > Get API key.
- Groq: console.groq.com > API Keys > Create.
- واحد منهم يكفي، الزوج خير (إذا كمل واحد يخدم الثاني).

### 5. الأسرار (Secrets) في Cloudflare
Workers & Pages > `super-telegram-bot` > Settings > Variables and Secrets > Add > النوع **Secret**:

| الاسم | القيمة |
|---|---|
| TELEGRAM_BOT_TOKEN | توكن البوت من @BotFather |
| TELEGRAM_WEBHOOK_SECRET | كلمة سر طويلة تخترعها انت (حروف وأرقام فقط، 20 حرف أو أكثر) |
| ALLOWED_USER_ID | الرقم تاعك من @userinfobot |
| GEMINI_API_KEY | مفتاح Gemini |
| GROQ_API_KEY | مفتاح Groq |

اختياري (مزود آخر متوافق مع OpenAI، مثلا OpenRouter): `OPENAI_COMPAT_BASE_URL` و `OPENAI_COMPAT_API_KEY` و `OPENAI_COMPAT_MODEL`.

> الأسرار ما تتكتبش أبدا في الكود ولا في GitHub.

### 6. النشر (بعد الموافقة فقط)
- الطريقة الساهلة: Workers & Pages > `super-telegram-bot` > Settings > Builds > Connect GitHub، واختار المستودع والفرع `main`.
- كي توافق على المرحلة، ادمج الفرع `agents-phase-1` في `main` من GitHub (Pull request > Merge)، وCloudflare ينشر وحدو.

### 7. ربط Telegram بالـ Worker
> قبل هذا: تأكد بلي البوت ماهوش مربوط بخدمة أخرى تحتاجها. افتح:
> `https://api.telegram.org/botTOKEN/getWebhookInfo`
> إذا `url` فارغ، ما كاين حتى مشكل. إذا فيه رابط آخر، الربط الجديد يعوضو.

افتح هذا الرابط في المتصفح (بدل TOKEN و SECRET و اسم الـ worker تاعك):
```
https://api.telegram.org/botTOKEN/setWebhook?url=https://super-telegram-bot.YOURNAME.workers.dev/telegram/webhook&secret_token=SECRET&drop_pending_updates=true
```
لازم يجاوب `"ok":true`.

### 8. التجربة
1. افتح `https://super-telegram-bot.YOURNAME.workers.dev/health` لازم يبان `{"ok":true}`.
2. في Telegram ابعث `/start` للبوت.
3. ابعث `/status` وشوف المزودين.
4. ابعث `/memory add أنا من قسنطينة` ومن بعد `/memory`.
5. ابعث `/job reception في كرواتيا`.
6. ابعث `/run لقالي وظائف reception في كرواتيا، اكتبلي إيميل تقديم بالإنجليزية، وعطيني 3 أفكار فيديو للحانوت`
   لازم توصلك الخطة، ومن بعد رسائل التقدم، ومن بعد النتيجة النهائية.

## إذا ما خدمش
| المشكل | الحل |
|---|---|
| البوت ما يجاوبش تماما | شوف getWebhookInfo: `last_error_message`. تأكد من الرابط و`/telegram/webhook` |
| 401 في getWebhookInfo | الـ secret_token في الرابط ماهوش نفسو TELEGRAM_WEBHOOK_SECRET |
| 503 | واحد من الأسرار ناقص (TOKEN أو SECRET أو ALLOWED_USER_ID) |
| يجاوب "ما قدرتش نكمل" | المفاتيح غالطين أو الحد المجاني كمل. شوف `/status` |
| ما يجاوبك حتى بكلمة وانت مصرح | ALLOWED_USER_ID غالط |
| خطأ D1 | ما صنعتش الجداول (الخطوة 3) أو الـ Database ID غالط |
| `/run` يقول "بديت" وما يجي والو | شوف Workers & Pages > Workflows > agent-workflow وشوف الخطوة اللي فشلت. من بعد `/resume رقم` |
| المهمة "كملت ناقصة" | مزود AI كمل الحد المجاني. استنى شوية وابعث `/resume رقم` |

السجلات: Workers & Pages > super-telegram-bot > Logs (ما فيهاش أسرار).

## الحدود المجانية (تتبدل، تحقق في المواقع الرسمية)
- Cloudflare Workers المجاني: حد يومي للطلبات ووقت معالجة قصير لكل طلب. انتظار رد الـ AI ما يتحسبش وقت معالجة.
- D1 المجاني: مساحة وعدد قراءات/كتابات يومي محدود، يكفي بزاف لمستخدم واحد.
- Gemini وGroq المجانيين: حد في الدقيقة واليوم. كي يكمل، النظام يبدل وحدو للمزود الجاي.
- Workers AI: حصة يومية مجانية صغيرة، يستعمل كآخر حل.
- Workflows: موجود في الخطة المجانية تاع Workers بحدود (عدد الخطوات والتشغيلات). تحقق من الحدود الحالية في developers.cloudflare.com/workflows.
- كل `/run` ياكل بين 3 و 6 طلبات AI (خطة + جزء لكل وكيل + مدقق). استعملو للطلبات الكبيرة، والطلبات الصغيرة ابعثها بالأوامر العادية.

## للمطور
```
npm install
npm run test:unit     # اختبارات سريعة (Node)
npx tsc -p tsconfig.worker.json --noEmit
npm run build && npx wrangler deploy --dry-run
```
الملفات الجديدة:
- `worker/bot/` : webhook، الأوامر، Telegram، الأدوات المساعدة
- `worker/ai/provider.ts` : مزودي AI والتبديل التلقائي
- `worker/agents/registry.ts` : تعريف الوكلاء وحدودهم
- `worker/agents/planner.ts` : المشرف يقسم الطلب (JSON) مع تحقق صارم
- `worker/agents/pipeline.ts` : خطة > وكلاء بالتوازي > مدقق > إرسال (كل خطوة تتعاود بلا تكرار)
- `worker/agent-workflow.ts` : الـ Cloudflare Workflow اللي يشغّل كل مهمة
- `worker/db/jobs.ts` : جداول المهام الكبيرة والأجزاء
- `worker/db/store.ts` : الوصول لـ D1
- `migrations/0001_init.sql` و `0002_jobs.sql` : الجداول
- `test-unit/` : الاختبارات
