# التثبيت والتشغيل

## 0) تشغيل سريع على جهازك بـ Docker (للتجربة والتطوير)
المطلوب Docker فقط (Docker Desktop على ويندوز/ماك).
- ويندوز (PowerShell): `cd deploy` ثم `.\run-local.ps1`
- لينكس/ماك/WSL: `cd deploy && ./run-local.sh`

يبني الصورة ويشغّل PostgreSQL وRedis والتطبيق على `http://localhost:3000` (متاح لجهازك فقط)، ويولّد الأسرار في `deploy/.env.local`، وينشئ مشرف المنصة `admin@localhost.test` بكلمة مرور تُطبع مرة واحدة مع رابط TOTP. استخدم Chrome/Edge/Firefox (سفاري يرفض الكوكيز الآمنة على http). مشرف المنصة يدخل من `http://localhost:3000/platform` (البريد + كلمة المرور + رمز المصادقة) لإنشاء الخطط وتفعيل اشتراكات الشركات. عند الانتقال لنسخة أحدث انسخ `deploy/.env.local` القديم إلى المجلد الجديد وإلا لن تطابق كلمات السر قاعدة البيانات المحفوظة (أو شغّل `down -v` لمسحها). البريد معطّل بدون SMTP، فالتحقق من الإيميل يحتاج `SMTP_URL` في `.env.local` ثم `docker compose -f docker-compose.local.yml --env-file .env.local up -d`. الإيقاف: `docker compose -f docker-compose.local.yml --env-file .env.local down` (أضف `-v` لمسح البيانات).
لم أستطع تشغيل Docker داخل بيئتي، فالبناء لم يُجرَّب هنا؛ إن ظهر خطأ أرسله لي.

## 1) الخادم السحابي (أنت تشغّله مرة واحدة لكل العملاء)
المتطلبات: خادم Linux عليه Docker مع compose، واسم نطاق يشير إليه (سجل A)، والمنفذان 80 و443 مفتوحان.

```bash
cd deploy
./install.sh folio.example.com admin@example.com 'smtp://user:pass@smtp.host:587'
```
- السكربت يولّد كل الأسرار (كلمات مرور قاعدة البيانات الثلاثة، Redis، مفاتيح JWT/CSRF/التشفير، مفتاح توقيع تصاريح الشبكة المحلية) ويكتبها في `deploy/.env` بصلاحية 600.
- يشغّل: PostgreSQL 16 + Redis + التطبيق + Caddy (شهادة HTTPS تلقائية).
- يطبّق الهجرات ثم ينشئ مشرف المنصة ويطبع رابط TOTP **مرة واحدة**: امسحه في تطبيق المصادقة فوراً.
- **احتفظ بنسخة من `deploy/.env`**: فقدان `KEK_BASE64` يجعل البيانات المشفّرة غير قابلة للقراءة.
- نسخ احتياطي: `deploy/backup.sh` (شغّله يومياً وانقل الناتج خارج الخادم).
- البريد: بدون `SMTP_URL` لا يُرسل أي بريد (التحقق من الإيميل ونسيان كلمة المرور يحتاجانه). استخدم مزوّد SMTP حقيقياً.
- لم أستطع تشغيل Docker داخل بيئتي، فالصور لم تُبنَ هنا. جرّب التثبيت على خادم تجريبي أولاً. مسار التشغيل نفسه (هجرات ثم خادم في وضع الإنتاج مع الواجهة وTRUST_PROXY) اختُبر مباشرة.

## 2) مثبّت الكمبيوتر الرئيسي في مكتب العميل (Windows 10 / Server 2016 فأحدث، 64-bit)
الملف: `installer/FolioNode-Setup-0.1.0.exe` (يحوي Node وقاعدة SQLCipher، لا يحتاج العميل لتثبيت شيء).
1. المالك: الإعدادات ← الكمبيوتر الرئيسي ← "كود تسجيل" (صالح ساعة ولمرة واحدة، ويتطلب خطة فيها الميزة).
2. على جهاز المكتب: شغّل المثبّت (كمسؤول)، أدخل عنوان الخادم والكود واسم الجهاز.
3. المالك يوافق على الجهاز من القائمة بعد مطابقة البصمة.
4. يعمل كمهمة بدء تشغيل بصلاحية SYSTEM ويعيد تشغيل نفسه، ويفتح المنفذ 8443 لشبكة النطاق/الخاصة فقط.
5. إلغاء الجهاز من السحابة يمسح النسخة المحلية فور اتصاله التالي.

### التوقيع
المثبّت **غير موقّع**. التوقيع الموثوق يتطلب شهادة Code Signing تشتريها باسم شركتك:
`PFX_PASSWORD=... installer/sign.sh /path/cert.pfx` (أو signtool على Windows مع شهادة EV). بدون توقيع سيعرض Windows تحذير SmartScreen.

### حدود معروفة
- Windows 8/8.1 غير مدعوم: Node 22 يتطلب Windows 10+، والإصدارات الأقدم منتهية الدعم أمنياً.
- لم يُجرَّب المثبّت على Windows فعلياً (لا يوجد جهاز Windows هنا): جرّبه على جهاز نظيف قبل التسليم.
- مفتاح تشفير النسخة المحلية محفوظ في ملف مقيَّد الصلاحيات، وليس مختوماً بـ TPM/DPAPI بعد.
- واجهة المتصفح لا تتصل بخادم الشبكة المحلية بعد (وضع LAN في الويب لم يُبنَ)؛ الوكيل وواجهته البرمجية جاهزان ومختبران.

## استكشاف الأخطاء (Docker المحلي)
- `password authentication failed for user "folio_owner"`: مخزن قاعدة البيانات قديم من تشغيل سابق بكلمات سر مختلفة. إمّا انسخ `.env.local` القديم، أو امسح المخازن: `docker compose -f docker-compose.local.yml --env-file .env.local down -v`.
- `ERR_EMPTY_RESPONSE`: التطبيق ما زال يشغّل الهجرات. راقب `... logs -f app` حتى ترى `Server listening`.
- التسجيل: حدّ 5 تسجيلات شركات في الساعة لكل عنوان IP (حماية من الإساءة).
- لا يصل بريد: ضع `SMTP_URL` أو اقرأ الرابط من الجدول: `... exec -T db psql -U postgres -d folio -c "select to_email, body from email_outbox order by id desc limit 3"`.
- بعد إعادة بناء الواجهة يجب إعادة تشغيل الخادم (يسجّل ملفات الواجهة عند بدئه). `up -d --build` يفعل ذلك تلقائياً.

## إصدار الرخص وشراء الاشتراك
**من جهة العميل (مالك الشركة):** الاشتراك ← "اشترك أو جدّد": يختار الباقة والمدة (3 أو 6 أو 12 أو 24 أو 36 شهراً حسب ما تعرضه الباقة)، ويرى المبلغ وتعليمات الدفع التي كتبتها أنت، ثم يرسل الطلب مع رقم عملية التحويل. هذه الشاشة تعمل حتى لو كان النظام مقفلاً. لا تمر أي أموال عبر النظام.

**من جهتك (مشرف المنصة):**
1. شاشة `/platform`: تبويب **Settings** ← اكتب "Payment instructions" (حساب بنكي، InstaPay، محفظة...).
2. تبويب **Requests**: ترى الطلبات المعلّقة مع المبلغ ورقم التحويل. بعد تأكدك من وصول المبلغ اضغط **Approve** فيُفعَّل الاشتراك بالسعر الذي رآه العميل وقت الطلب ويصله إشعار وبريد. أو **Reject** مع سبب.
3. تفعيل مباشر بدون طلب: تبويب **Tenants** ← Activate / renew.
4. **ملف إنشاء الرخصة (سطر أوامر):** `server/scripts/issue-license.ts`
```
docker compose -f docker-compose.local.yml --env-file .env.local exec -T app node --import tsx scripts/issue-license.ts --plans
docker compose -f docker-compose.local.yml --env-file .env.local exec -T app node --import tsx scripts/issue-license.ts --tenants
docker compose -f docker-compose.local.yml --env-file .env.local exec -T app node --import tsx scripts/issue-license.ts رمز-الشركة رمز-الباقة 12 "InstaPay 12345"
```
التجديد يبدأ من تاريخ انتهاء الرخصة السابقة، فلا يحصل العميل على أيام مجانية إن تأخر في الدفع.

## البريد في النسخة المحلية
`docker-compose.local.yml` يشغّل صندوق بريد تجريبياً (Mailpit): كل رسالة يرسلها النظام (تأكيد البريد، نسيان كلمة المرور، موافقات الاشتراك) تظهر في **http://localhost:8025** ولا تخرج من جهازك. للإرسال الحقيقي ضع في `deploy/.env.local` سطر `SMTP_URL=smtp://مستخدم:كلمة-مرور@خادم:587` ثم أعد التشغيل. وإن لم يكن البريد مُعدّاً يعرض `/platform` تنبيهاً بذلك.

## المالية والرواتب والأدوار (v17)
- **المالية** (`/finance`): إيرادات الفواتير (بدون ضريبة) والمحصّل، إيرادات أخرى، مصروفات المشاريع المعتمدة، مصروفات عامة، الرواتب، وصافي الربح شهرياً مع رسم بياني وربحية المشاريع. العملات لا تُجمع معاً. **الاشتراكات المتكررة** (برامج، إيجار، عقود) تُسجَّل تلقائياً في تاريخ استحقاقها عند فتح الصفحة.
- **الرواتب** (`/payroll`): راتب شهري أو بالساعة (من سجلات الوقت المعتمدة)، بدلات، استقطاعات بنسب تحددها شركتك، مكافآت وخصومات للشهر، ثم اعتماد (من شخص غير من أنشأ المسيّر، إلا المالك) ثم تأكيد الصرف. بعد الاعتماد لا يمكن تعديل المسيّر. الأرقام الفردية مشفّرة وكل اطلاع عليها يُسجَّل، والموظف يرى قسيمته فقط (`/payslips`). **النظام لا يطبّق قوانين التأمينات والضرائب المصرية تلقائياً**: ضع النسب في إعدادات الرواتب وراجع محاسبك.
- **من يراها:** المالك ودور Admin فقط افتراضياً (للشركات الجديدة؛ الشركات القديمة يضيف مالكها الصلاحية من الفريق ← الأدوار). أي دور يُمنح المالية أو الرواتب يتطلب مصادقة ثنائية تلقائياً.
- **الأدوار والصلاحيات:** الفريق ← الأدوار والصلاحيات: مصفوفة (شاشة × إجراء) لكل دور، إنشاء وتعديل وحذف الأدوار المخصصة، ولا يمكن منح ما لا تملكه. تغيير دور عضو من تبويب الأعضاء.
- **زر "+ جديد"** في أعلى القائمة الجانبية: عميل أو مشروع في نافذة سريعة. **الخطوط:** الإعدادات ← المظهر (5 خطوط وحجم الخط، وافتراضي للشركة).

## v18 upgrade notes
- Run `deploy\upgrade.ps1` (Windows) or `deploy/upgrade.sh`; copy your existing `.env.local` into the new folder first so passwords match the existing database volume.
- Migration 016 runs automatically (project fields, payment schedule, editable lists, licence-centre grants).
- Confirm the build stamp at the bottom of the sidebar shows `v18`.
- Backup: Settings > Data > "Download backup" (owner only). Restoring skips records whose ids already exist; ids are global, so a backup cannot be restored into a different company on the same server.

## Windows versions
- Server in Docker: Windows 10/11 (64-bit) only; Docker Desktop does not run on Windows 8/8.1.
- Using Muhandes Manager from a browser: works on Windows 8.1 with Chrome 109 or Firefox ESR 115 (the last versions for Windows 8.x); the web build targets them.
- Hosting the server natively on Windows 8 is not supported: Node 22, PostgreSQL 16 and Redis need Windows 10+/Linux. Host it on a Windows 10/11 PC, a Linux server or the cloud bundle and open it from the Windows 8 PCs.

## Licence Studio (operator console)
- Runs on its own port (STUDIO_PORT, 3443) and is invisible (404) on the customer address. Local Docker: http://localhost:3443 (run `deploy\open-studio.ps1 -Shortcut` for a desktop icon).
- Cloud server: the port is bound to the server's loopback only. Open it with `ssh -L 3443:localhost:3443 you@server`, then http://localhost:3443.
- Optional: STUDIO_ALLOWED_IPS=1.2.3.4,5.6.7.8 hides it from every other address.
- Protection: password + mandatory TOTP, lockout after repeated failures, 15-minute session, automatic sign-out after 10 idle minutes, a written reason for every change, tamper-evident audit log.

## Developer account and system-wide controls
- A developer account is an extra Licence Studio login (password + TOTP): `PLATFORM_ADMIN_EMAIL=dev@example.com PLATFORM_ADMIN_PASSWORD='...' npx tsx scripts/seed-platform-admin.ts` (prints the TOTP secret once).
- Studio > Developer: announcement banner, maintenance mode (reads work, changes answer 503) and per-module switches. Every open company app picks these up within about 30 seconds. The module switches hide menu entries; they are not an access control.
- Support access: the company owner grants a window (1/4/24/72 h, read-only or read+edit) in Settings > Security. Only then can the developer press "Open company as support" in the Developer Studio. The link works once for 60 s and opens a 15-minute session as the owner's identity, marked as support. The owner is notified; every change is written to the company's tamper-evident audit log under the developer; the owner can cancel at any moment (checked on every request). A support session cannot touch sign-in, 2FA or the grant itself.
- Not included: pushing program updates automatically. Update a server with `upgrade` and keep the previous folder to roll back.

## Undo
- The top bar has an Undo button (Ctrl+Z): the last 20 creates, edits and deletes of clients, projects, time entries and expenses in this tab. The server checks versions, so undo is refused if somebody changed the record afterwards. Not undoable: approvals/transitions, payments (use their own Undo), anything done offline, and clearing a field that had a value.

## Licence integrity (what is and is not protected)
- Every request is checked server-side against the subscription in the database (state, seats, plan features); the screen only mirrors it. Companies cannot write subscriptions (the app role has SELECT only); only the Developer Studio can, and each change needs a reason and is audited.
- Seats are enforced under a database lock, Master Node enrolment is one machine = one company, node grants are signed and expire after 8 hours, and a free trial is given once per person (normalised e-mail) and at most twice per address per 30 days.
- A server you host yourself cannot be protected from whoever administers that machine; the guarantees above hold for the cloud service and for customers' companies on it.

## Android app (v30+)
- Server side: Bearer tokens for the app (`/auth/login` with `client: "mobile"`, `/auth/refresh` with the refresh token in the body, rotation + reuse detection), in-app account deletion (`POST /me/delete-account`, web page `/delete-account`), version gate (`MOBILE_MIN_VERSION`, `/public/app-config`).
- The project is in `android/` (see `android/README.md` and `android/PLAY-CHECKLIST.md`).

## v31: finance reports, client statement, sample data, remember this device
- Finance > Overview: any period vs the previous one, receivables ageing, 13-week cash-movement forecast; entries search + CSV export; client statement at `/statement/:clientId` (print / save PDF).
- Settings > Data (owner): load / remove sample data. Only on an empty company.
- Login: "Remember this device" = 30-day session and a trusted-browser token that skips only the 6-digit code; a password or 2FA reset, or "Forget all trusted devices" in Settings > Security, invalidates it. Migration 019.

## v33: quotes, Master Node clock guard
- Quotes (Money > Quotes, needs the billing permission): line items, server-computed totals, numbering Q-YYYY-NNNN, send / accepted / declined, a sent quote is locked, an accepted quote becomes a started project whose contract value is the quote subtotal, print / save PDF. Migration 020.
- Master Node agent refuses LAN work if the PC clock was wound back more than 5 minutes behind the latest time it has seen (its own and the cloud's), so changing the date cannot extend a grant.

## v35: contract template, push notifications
- Contract: Settings > Company > "Contract template" (placeholders `{{company}} {{client}} {{quote}} {{subtotal}} {{total}} {{date}} {{validUntil}}`); on an accepted quote the "Contract" button prints it with signature lines. The built-in default is a draft that needs legal review.
- Android push: migration 021, `POST/DELETE /api/me/push-token`, FCM delivery of every in-app notification when `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` are set (off otherwise). Steps for the app side: `android/push/README.md`.


## Capacity (measured, not guaranteed)

`server/scripts/loadtest.ts` signs 100 staff of one company in at once and then makes every one of them load pages and save time entries at the same moment, against a real HTTP server with PostgreSQL and Redis.
On a 4-core / 16 GB test machine, with the load generator running on the same machine (so a real server does better): 100 simultaneous sign-ins all succeeded in about 0.9 s; a page load (4 calls) took about 0.5 s at the 50th percentile and 0.7 s at the 95th when all 100 loaded at once; saving 100 time entries at once took under 0.35 s at the 95th percentile; nothing failed.
Not measured: sustained load for hours, several companies at once, large data volumes (years of records), file uploads, PDF generation, or the Master Node. For a production server with 100+ users, give it at least 2 cores and 4 GB, keep PostgreSQL on SSD, and re-run the load test on the real machine with your data.
If many people share one public address, the per-IP limits matter: `LOGIN_RATE_MAX` (sign-ins and refreshes) and `RATE_MAX` (all other requests) are per minute per IP and can be raised in the environment file.

### Many companies at once (measured on the same 4-core test machine, load generator included)

1000 staff of 20 different companies, every one of them acting at the same instant, 4 server processes: 1000 simultaneous sign-ins all succeeded in about 9 s (password hashing is deliberately CPU-heavy); 1000 page loads (4 calls each) at once finished in under 5 s with the 95th percentile at 4.3 s; 1000 time entries saved at once, 95th percentile 1.4 s; no request failed.
With 500 staff of 10 companies a single process was as fast as four on that machine, because the CPU was already shared with PostgreSQL and the load generator: extra processes only help when there are spare cores, which this test could not show. On a server with 4+ dedicated cores, `WORKERS=0` is the setting to use; measure it there.
People are never all active at the same second, so these are worst-case bursts, not daily load. If the numbers on your server are not enough, the next steps are a bigger machine (more cores), PostgreSQL tuning, and a second app server behind the proxy (the app keeps no state in a process).

### Tuning knobs (environment file)

| Setting | Default | What it does |
|---|---|---|
| `WORKERS` | 0 cloud / 1 local | server processes (0 = one per core, max 8) |
| `DB_POOL_MAX` | 20 | database connections per process (PostgreSQL allows 400 in the bundled compose files) |
| `GUARD_CACHE_MS` | 3000 | how long a user's role/status/licence is reused between requests (0 = always read) |
| `MAX_INFLIGHT` | 800 | requests worked on at once per process before answering 503 |
| `TENANT_MAX_INFLIGHT` | 300 | the same limit for one company, so one cannot starve the others |
| `LOGIN_RATE_MAX` / `RATE_MAX` | 240 / 6000 | per-IP sign-ins and other requests per minute |

Measured on the 4-core test machine (500 staff in 10 companies acting at the same instant, one process): with the cache a task list took 160 ms at the median instead of 420 ms, and saving a time entry 330 ms instead of 770 ms. The 4-call page load was about the same (the CPU is the limit in that test), so the gain shows most on lists and saves.
