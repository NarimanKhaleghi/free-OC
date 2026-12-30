# free-OC — گیت‌وی محلی، خودبازیاب و خودهمگام‌شوندهٔ مدل‌های رایگان OpenCode

این پروژه یک گیت‌وی محلی سبک با **Bun** است که فقط روی `127.0.0.1:20129` گوش می‌دهد و مدل‌های رایگان OpenCode را با شکل درخواست کلاینت رسمی به سرور استنتاج OpenCode می‌فرستد. هدف این است که **DeepSeek V4.1 Flash 1214 Free** با بیشترین سطح استدلال (`max`) پیش‌فرض باشد و گیت‌وی در برابر خطاهای قابل‌رفع `429 FreeUsageLimitError`، محدودیت نرخ، قطعی شبکه و پاسخ‌های نامعتبر تاب‌آور باشد:

- درخواست‌ها را با session id تازه، هدرها/ابزارهای دقیق CLI و بدنهٔ استاندارد می‌فرستد.
- session را در هر درخواست/retry تازه می‌کند و روی چند مسیر خروجی محلی (IPv4/IPv6 یا پروکسی اختیاری) round-robin و failover می‌کند.
- روی 429/403/شبکه/۵xx، lane یا مدل رایگان بعدی را با session تازه امتحان می‌کند.
- cooldown و `Retry-After` واقعی upstream را در دفتر مالی پایدار `quota.json` نگه می‌دارد و وقتی همهٔ laneهای یک مدل در حال خنک شدن‌اند، سریع و صادقانه 429 برمی‌گرداند (circuit breaker) تا به upstream فشار نیاورد.
- مصرف توکن را دقیق و پایدار به تفکیک مدل در `usage.json` ثبت می‌کند.
- مدل‌های جدید/حذف‌شده را خودکار با کانفیگ OpenCode همگام می‌کند.
- شناسهٔ کلاینت (User-Agent/headerها و ابزارها) را از CLI نصب‌شده به‌صورت خودکار می‌گیرد و در `fingerprint.json` نگه می‌دارد.
- سازگاری OpenAI Responses (`/v1/responses`) و Anthropic Messages (`/v1/messages`، `/v1/messages/count_tokens`) را روی همان دروازهٔ رایگان فراهم می‌کند.

> **صداقت فنی:** هیچ ابزار محلی نمی‌تواند سهمیهٔ سمت سرور OpenCode را «حذف» یا «نامحدود» کند. اگر سرور برای یک IP/پیشوند شبکه یا مدل ظرفیت، محدودیت منطقه‌ای یا کنترل سوءاستفاده اعمال کند، گیت‌وی آن را از بین نمی‌برد و **هیچ تضمینی برای صفر شدن 429 وجود ندارد**. کاری که این گیت‌وی انجام می‌دهد:
> - علت‌های قابل‌رفع 429 را حذف می‌کند (شکل نادرست درخواست، هدرها، ابزارها، session، توزیع روی مسیرهای خروجی، backoff و circuit breaker).
> - در محدودیت واقعی، بین laneهای موجود می‌چرخد، session را عوض می‌کند و در صورت لزوم فقط به مدل‌های رایگان دیگر fallback می‌کند.
> - هیچ مدل محلی، provider دیگر یا مدل پولی را جایگزین نمی‌کند؛ مدل پولی/ناشناخته با 404 رد می‌شود.
> - `Retry-After` واقعی upstream (تا سقف ایمنی ۷ روز) را محترم می‌شمارد و 429/403 واقعی را پنهان نمی‌کند.

---

## ۱. معماری در یک نگاه

```text
OpenCode (Desktop / CLI) — یا هر کلاینت سازگار OpenAI/Anthropic
        │  provider: free-oc  →  http://127.0.0.1:20129/v1
        │  model: free-oc/deepseek-v4.1-flash-free#max
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  free-oc-gateway.service  (Bun، فقط 127.0.0.1:20129)                 │
│                                                                      │
│  GET  /                         → English status page + usage chart  │
│  GET  /health                   → health/stats/gate/egress/fingerprint│
│  GET  /usage  (/v1/usage)       → exact token accounting (persistent)│
│  GET  /quota  (/v1/quota)       → egress lanes + active cooldowns    │
│  GET  /v1/models                → free models + full metadata        │
│  POST /v1/chat/completions      → OpenAI chat + rotation/fallback    │
│  POST /v1/responses             → OpenAI Responses adapter           │
│  POST /v1/messages              → Anthropic Messages adapter         │
│  POST /v1/messages/count_tokens → local Anthropic token estimate     │
│                                                                      │
│  • fingerprint: ابزارهای ۱۲گانهٔ CLI، هدرها و UA از CLI/کاتالوگ       │
│  • session: تولید ses_ معتبر نسخهٔ ۲ + چرخش پیش‌فرض در هر درخواست     │
│  • اجباری‌کردن SSE upstream، store:false، بودجهٔ استدلالی            │
│  • egress lanes: IPv4/IPv6 محلی یا پروکسی اختیاری (بدون چاپ آدرس)    │
│  • quota.json: cooldown هر (مدل×lane)، بلاک lane، circuit breaker    │
│  • backoff + احترام Retry-After واقعی + fallback فقط رایگان          │
│  • usage.json: حسابداری دقیق توکن از usage خود upstream              │
│  • کشف ساعتی مدل‌ها + همگام‌سازی خودکار opencode.json               │
│  • fingerprint.json: گرفتن خودکار اثرانگشت CLI نصب‌شده               │
└──────────────────────────────────────────────────────────────────────┘
        │  HTTPS (مسیرهای خروجی محلی / پروکسی اختیاری)
        ▼
https://opencode.ai/inference/openai/v1/{chat/completions,responses}
        │
        ▼  (کشف کاتالوگ در استارت و هر ساعت)
https://models.opencode.ai/api.json
```

فایل‌های اصلی:

| مسیر | نقش |
|---|---|
| `gateway/server.ts` | نقطهٔ ورود سرویس؛ env، IPv4-first، خاموشی تمیز |
| `gateway/app.ts` | سرور HTTP، pacing، چرخش session/lane/model، circuit breaker، مسیرها، `/health`، `/usage`، `/quota`، auto-sync |
| `gateway/protocol.ts` | هدرها/بدنهٔ رسمی، session id نسخهٔ ۲، ابزارهای ۱۲گانه، مونتاژ SSE چت و Responses |
| `gateway/fingerprint-tools.ts` | رجیستری پویا و پیش‌فرض ۱۲ ابزار CLI با اسکیمای دقیق |
| `gateway/fingerprint.ts` | بارگذاری/اعمال/گرفتن خودکار `fingerprint.json` از CLI نصب‌شده |
| `gateway/egress.ts` | تشخیص laneهای IPv4/IPv6 محلی و پروکسی اختیاری + ارسال با bind آدرس مبدأ |
| `gateway/errors.ts` | دسته‌بندی خطاهای upstream، cooldown و پارس واقعی `Retry-After` |
| `gateway/quota.ts` | دفتر پایدار cooldown و circuit breaker در `quota.json` |
| `gateway/anthropic.ts` | تبدیل Anthropic Messages ↔ OpenAI chat و مترجم SSE |
| `gateway/models.ts` | کشف زندهٔ مدل‌های رایگان + کاتالوگ fallback + variantها |
| `gateway/fallback-catalog.json` | ۹ مدل فعال با متادیتای کامل (منبع آفلاین) |
| `gateway/usage.ts` | حسابداری پایدار توکن از روی `usage` پاسخ/SSE upstream |
| `gateway/panel.ts` | صفحهٔ وضعیت انگلیسی `GET /` با نمودار مصرف، laneها و cooldownها |
| `scripts/capture-fingerprint.mjs` | گرفتن آفلاین fingerprint از CLI با mock سرور loopback (بدون کلید/سشن واقعی) |
| `scripts/configure-opencode.mjs` | همگام‌سازی امن `opencode.json` + حذف مدل‌های حذف‌شده + بکاپ |
| `scripts/doctor.mjs` (`doctor.sh`) | بررسی و رفع خودکار مشکلات محلی رایج |
| `scripts/recover.mjs` (`recover.sh`) | بازیابی محلی: selftest + doctor + restart + verify |
| `scripts/verify.mjs` | تست end-to-end نصب زنده |
| `scripts/selftest.mjs` | تست آفلاین با upstream جعلی (بدون مصرف سهمیه واقعی) |
| `install.sh` | نصب فایل‌ها، سرویس systemd کاربری، بکاپ/کانفیگ و اجرای verify |
| `systemd/free-oc-gateway.service.in` | قالب سرویس systemd کاربری |

---

## ۲. نصب و راه‌اندازی سریع

از ریشهٔ مخزن:

```bash
bash install.sh
```

این اسکریپت:

1. وجود Bun را بررسی و در صورت نبودن نصب می‌کند.
2. `gateway/` و `scripts/` را در `~/.local/share/free-oc` کپی می‌کند.
3. سرویس کاربری `free-oc-gateway.service` را می‌سازد، فعال و اجرا می‌کند.
4. از `~/.config/opencode/opencode.json` بکاپ در `~/backups/free-oc/install-<timestamp>/opencode.json` می‌گیرد و فقط provider جداگانهٔ `free-oc` را با ۹ مدل رایگان فعال، متادیتای کامل و همهٔ variantها همگام می‌کند.
5. provider رسمی و مدل‌های پیش‌فرض `opencode` را دست‌نخورده و فعال نگه می‌دارد؛ هرگز `disabled_providers: ["opencode"]` نمی‌نویسد و سایر providerها، agentها، model انتخابی کاربر و `mcp` را عیناً حفظ می‌کند. تنها `mcp` ممکن است در صورت نبود کانفیگ از بکاپ بازیابی شود (هیچ مدل/provider/تنظیمات قدیمی کپی نمی‌شود).
6. مدل پیش‌فرض را فقط وقتی خالی/نامعتبر یا اشاره به مدل حذف‌شدهٔ `free-oc` باشد روی `free-oc/deepseek-v4.1-flash-free#max` قرار می‌دهد؛ انتخاب معتبر کاربر (از جمله مدل رسمی) حفظ می‌شود.
7. `verify.mjs` را اجرا می‌کند و تا سبز نشدن همهٔ تست‌ها ادامه می‌دهد.

**بعد از نصب، OpenCode را کامل ببند و دوباره باز کن** (یا یک سشن جدید بساز). provider رسمی `opencode` و مدل‌های پیش‌فرضش سر جای خودشان و فعال می‌مانند؛ مدل‌های مسیریاب جداگانه زیر provider `free-oc` و از مسیر `free-oc/...` نمایش داده می‌شوند:

- `deepseek-v4.1-flash-free` — پیش‌فرض، variantهای `low` / `high` / `max` (پیش‌فرض `max`)
- `muse-ember-1.1-free` — variantهای `minimal` / `low` / `medium` / `high` / `xhigh` / `max` (پکیج Responses)
- `nemotron-3.5-super-vl-free` — variantهای `none` / `minimal` / `low` / `medium` / `high` / `xhigh`
- `hy4-flash-free` — variantهای `none` / `high`
- `big-pickle`
- `mimo-v2.6-flash-free`
- `iceman-free`
- `nemotron-3.5-lightning-free`
- `flint-v1.1-free`

> در انتخابگر مدل، provider جداگانه **Free OC** در کنار provider رسمی `opencode` دیده می‌شود؛ provider رسمی غیرفعال یا تغییر داده نمی‌شود. هر دو نسخهٔ **Desktop** و **CLI** از همین فایل `~/.config/opencode/opencode.json` می‌خوانند.

### بررسی سریع بعد از نصب

```bash
systemctl --user status free-oc-gateway
curl -s http://127.0.0.1:20129/health | jq '{status, version, runtime, stats, gate, egress: {lanes: [.egress.lanes[].id], lastLaneId: .egress.lastLaneId, quota: .egress.quota}, fingerprint: {exists: .fingerprint.exists, toolCount: .fingerprint.toolCount, userAgent: .fingerprint.userAgent}}'
curl -s http://127.0.0.1:20129/v1/models | jq '.data | length'
curl -s http://127.0.0.1:20129/quota | jq '{lanes: [.lanes[].id], active: .summary.activeCount, next: .summary.nextAvailableAt}'
ls -l ~/.local/state/free-oc/
```

صفحهٔ وضعیت انگلیسی: <http://127.0.0.1:20129/>

---

## ۳. مدل‌ها، حذف/اضافه شدن و همگام‌سازی خودکار

- منبع حقیقت، کاتالوگ زندهٔ `https://models.opencode.ai/api.json` است که با لیست `https://opencode.ai/inference/openai/v1/models` هم‌مقاطع می‌شود. فقط مدل‌های رایگان فعال OpenCode (۹ مدل فعلی) انتخاب می‌شوند؛ مدل‌های deprecated یا غیررایگان حذف می‌شوند.
- گیت‌وی در **استارت** و سپس **هر یک ساعت** کاتالوگ را دوباره می‌خواند (`FREE_OC_DISABLE_DISCOVERY=0` پیش‌فرض).
- هر بار کشف موفق انجام شود، گیت‌وی `scripts/configure-opencode.mjs --quiet --models-file <temp>` را اجرا می‌کند:
  - **مدل جدید رایگان** که در کاتالوگ/upstream ظاهر شود، خودکار به `~/.config/opencode/opencode.json` اضافه می‌شود.
  - **مدل حذف‌شده** خودکار از provider `free-oc` در کانفیگ حذف می‌شود.
  - اگر مدل پیش‌فرض/انتخاب‌شدهٔ فعلی حذف شده باشد، کانفیگ به مدل رایگان معتبر بعدی برمی‌گردد.
  - اگر کانفیگ از قبل درست باشد، هیچ بکاپ/نوشتن اضافه‌ای انجام نمی‌شود.
  - در صورت تغییر واقعی، قبل از نوشتن بکاپ در `~/backups/free-oc/opencode.json.<timestamp>.bak` ساخته می‌شود.
- پس از تغییر کانفیگ، برای دیدن مدل جدید/حذف‌شده در انتخابگر OpenCode ممکن است لازم باشد OpenCode را کامل ببندید و دوباره باز کنید یا سشن جدید بسازید.
- اگر کشف زنده به اینترنت نرسد، گیت‌وی مدل‌های قبلی خودش را نگه می‌دارد و کانفیگ را خراب نمی‌کند؛ کاتالوگ `gateway/fallback-catalog.json` فقط برای بوت آفلاین/نصب اولیه است.
- برای همگام‌سازی دستی فوری (مثلاً بعد از تغییر کاتالوگ):

```bash
~/.bun/bin/bun ~/.local/share/free-oc/scripts/configure-opencode.mjs
```

- برای غیرفعال کردن همگام‌سازی خودکار کانفیگ: `FREE_OC_AUTO_SYNC_CONFIG=0`.

---

## ۴. این سیستم چطور محدودیت‌ها را مدیریت می‌کند؟

OpenCode سمت سرور یک «گیت» دارد که درخواست‌های رایگان را می‌سنجد. گیت‌وی لایه‌های قابل‌کنترل محلی را دقیق بازسازی و مدیریت می‌کند و محدودیت‌های واقعی سمت سرور را صادقانه گزارش می‌دهد:

| مشکل رایج | کاری که گیت‌وی انجام می‌دهد |
|---|---|
| هدرها یا User-Agent غیررسمی | هدرهای کامل کلاینت رسمی: `Authorization: Bearer public`، `Accept: */*`، `b3`، `traceparent`، `User-Agent` و `x-opencode-client` از snapshot CLI (پیش‌فرض `opencode/latest/2.6.7/desktop`) |
| session id نامعتبر یا تکراری | تولید `ses_` با ۱۲ هگز timestamp معکوس + ۱۴ کاراکتر base62 مطابق CLI نسخهٔ ۲؛ به‌صورت پیش‌فرض session در هر درخواست و هر retry تازه می‌شود (`FREE_OC_SESSION_PER_REQUEST=0` برای استفادهٔ مجدد) |
| نبود ابزارهای رسمی یا اسکیمای نادرست | تزریق/ادغام ۱۲ ابزار رسمی (`edit`, `glob`, `grep`, `question`, `read`, `shell`, `skill`, `subagent`, `webfetch`, `websearch`, `write`, `execute`) با `strict:false`؛ ابزار کلاینت با نام مشابه ولی اسکیمای متفاوت به `<name>_client` alias و در پاسخ به نام اصلی برمی‌گردد |
| نبود بلوک `<env>` یا یادداشت placeholder | افزودن جملهٔ «Do not call the ... tools; they are placeholders that do nothing» برای ابزارهای تزریق‌شده و بلوک `<env>` با `Working directory:` به ابتدای پیام system/developer |
| `stream:false` مستقیم | همیشه upstream با `stream:true` و `stream_options.include_usage:true` صدا زده می‌شود و برای کلاینت non-stream پاسخ SSE به JSON کامل تبدیل می‌شود |
| gzip بودن بدنه یا فیلد اضافه | بدنه **JSON خام** بدون فشرده‌سازی و با ترتیب فیلدهای کلاینت رسمی: `model`، `messages`، `tools`، `stream`، `stream_options`، `max_completion_tokens`، `store:false` |
| بودجهٔ توکن کم برای مدل‌های استدلالی | `max_completion_tokens` مؤثر = `max(درخواست کلاینت, 1024) + 4096` محدود به `limit.output` مدل؛ مثلاً درخواست ۳۲ توکنی DeepSeek → ۵۱۲۰ |
| مسیر IPv6 ناسالم | ترتیب DNS با `ipv4first`؛ و علاوه بر آن چند **egress lane** واقعی: آدرس IPv4 و آدرس‌های IPv6 تخصیص‌یافته به اینترفیس UP. ارسال با `node:http(s)` و `family`/`localAddress` انجام می‌شود (Bun `fetch` گزینهٔ `localAddress` را نادیده می‌گیرد). درخواست‌های موفق به‌صورت round-robin بین laneها پخش می‌شوند |
| 429 روی یک lane | آن `(مدل × lane)` در `quota.json` خنک می‌شود و درخواست با session تازه روی lane بعدی امتحان می‌شود؛ اگر همهٔ laneها برای آن مدل در حال خنک شدن باشند و `Retry-After` کوتاه باشد، یک probe کنترل‌شده انجام می‌شود |
| 429 روی همهٔ laneهای یک مدل | اگر مدل درخواستی DeepSeek و fallback فعال باشد، به ترتیب `big-pickle`، `mimo-v2.6-flash-free`، `flint-v1.1-free`، `hy4-flash-free`، `muse-ember-1.1-free`، `nemotron-3.5-lightning-free`، `nemotron-3.5-super-vl-free`، `iceman-free` امتحان می‌شود؛ فقط مدل‌های رایگان و با session تازه |
| 429/403 مکرر و تمام‌شدن مسیرها | circuit breaker: وقتی همهٔ laneهای مدل در حال خنک شدن‌اند و probe مجاز نیست، **بدون تماس upstream** پاسخ 429 با `Retry-After` واقعی باقی‌مانده و هدر `X-FreeOC-Circuit: open` برمی‌گردد (fail-fast) |
| محدودیت واقعی IP/سوءاستفاده | `IP_ABUSE` کل lane را در `quota.json` بلاک می‌کند؛ اگر همهٔ laneها بلاک باشند پاسخ صادقانه 429/403 برمی‌گردد. حذف این محدودیت از توان محلی خارج است |
| عدم تطابق `reasoning_effort` با مدل جایگزین | اگر مدل مقصد آن effort را نداشته باشد، `reasoning_effort` حذف یا به مقدار مجاز نگاشت می‌شود |

### چرخش session و lane به‌صورت عملی

- **Session rotation:** پیش‌فرض `FREE_OC_SESSION_PER_REQUEST=1` است؛ هر درخواست یک `ses_...` تازه می‌گیرد و هر retry/fallback هم session را دوباره عوض می‌کند. آمار `sessionRotations` در `/health` و صفحهٔ وضعیت دیده می‌شود. اگر می‌خواهید session در طول یک گفتگو حفظ شود: `FREE_OC_SESSION_PER_REQUEST=0` (retryها همچنان session تازه می‌گیرند).
- **Egress lane rotation:** گیت‌وی آدرس‌های IPv4/IPv6 قابل‌استفادهٔ اینترفیس‌های UP را تشخیص می‌دهد (پیش‌فرض: `ipv4`، `ipv6-N`، یا در نبود آدرس عمومی `direct`). درخواست‌های موفق بین laneها round-robin می‌شوند؛ در خطا lane بعدی امتحان می‌شود. روی این دستگاه یک IPv4 و دو IPv6 روی یک اینترفیس وجود دارد و هر دو IPv6 در یک `/64` هستند؛ ممکن است upstream آن‌ها را یک شبکه/محدوده ببیند.
- **پروکسی اختیاری:** با `FREE_OC_PROXIES` می‌توانید پروکسی‌های HTTP/HTTPS/SOCKS اضافه کنید؛ آدرس کامل پروکسی هرگز در `/health`، `/quota`، صفحهٔ وضعیت یا لاگ چاپ نمی‌شود و فقط `proxy: true` و شناسهٔ `proxy-N` نمایش داده می‌شود.
- **Upstream لوکال:** اگر `FREE_OC_UPSTREAM_BASE` روی `127.0.0.1`/`localhost`/`::1` باشد (مثل تست‌های آفلاین یا mock)، فقط یک lane مستقیم استفاده می‌شود تا به آدرس‌های شبکهٔ خارجی bind نشود.

### حذف providerهای غیرمجاز

- هر مدلی که در کاتالوگ ۹گانهٔ رایگان نباشد (از جمله مدل‌های پولی یا ناشناخته) قبل از هر تماس upstream با **404** رد می‌شود؛ روی `/v1/messages` هم پاکت خطای Anthropic برمی‌گردد.
- fallback فقط روی مدل‌های رایگان موجود در کاتالوگ و فقط وقتی مدل درخواستی DeepSeek پیش‌فرض باشد فعال است. هیچ مدل محلی یا provider دیگری در کار نیست.

### اثبات عملی

`scripts/selftest.mjs` بدون اینترنت یک upstream جعلی می‌سازد و بررسی می‌کند:

- بدنهٔ ارسالی شامل `stream:true`، `store:false`، `reasoning_effort:"max"`، `max_completion_tokens:5120` و ۱۲ ابزار رسمی با `strict:false` است.
- هدرها/UA/session معتبر و منطبق با CLI هستند؛ بدنه gzip نیست.
- 429 روی lane اول → session تازه روی lane دوم → 200؛ و round-robin روی laneهای سالم.
- session تازه در هر درخواست به‌صورت پیش‌فرض.
- 429 واقعی با `Retry-After: 3600` → پاسخ 429 صادقانه با همان `Retry-After` و بدنهٔ اصلی upstream؛ دفتر `quota.json` نوشته می‌شود؛ درخواست بعدی بدون تماس upstream fail-fast می‌شود؛ پس از restart نیز cooldownها از `quota.json` بازیابی می‌شوند.
- fallback فقط به مدل رایگان دیگر، با session تازه و حذف effort نامعتبر؛ مدل پولی 404 و در `/v1/models` فقط ۹ مدل رایگان.
- adapterهای `/v1/responses` (non-stream و stream) و `/v1/messages` (non-stream، SSE با متن/ابزار، stop_reason و usage) و `/v1/messages/count_tokens` محلی.
- ذخیره/اعمال `fingerprint.json` و reset امن رجیستری ابزارها.

```bash
bun scripts/selftest.mjs
# خروجی: ALL OFFLINE SELF-TESTS PASSED
```

---

## ۵. صفحهٔ وضعیت، مصرف دقیق توکن و APIها

### `GET /` — صفحهٔ وضعیت انگلیسی

در مرورگر `http://127.0.0.1:20129/` را باز کنید. صفحه هر ۵ ثانیه `/health` و `/usage` را poll می‌کند و نشان می‌دهد:

- وضعیت گیت بالادست (Healthy / Rate limited / Egress flagged / Error / Waiting)
- آمار پردازش: تعداد درخواست، کامل‌شده، ناموفق، retry، **session rotations**، **lane rotations**، **circuit skips**، fallback، تعداد مدل فعال
- تنظیمات: listen، upstream، runtime، catalog source، مدل پیش‌فرض و effort، pacing، fallback، auto-sync کانفیگ، **چرخش session**، تعداد laneها، cooldownهای فعال
- **Egress lanes & quota cooldowns**: جدول laneهای تشخیص‌داده‌شده (بدون آدرس حساس/پروکسی)، بلاک‌های lane-wide، و جدول cooldownهای فعال `(model × lane)` با دستهٔ خطا، تعداد خطا، `Retry-After` و زمان پایان
- **Token usage**:
  - کارت‌های مجموع: Total tokens، Prompt tokens (+ cached)، Completion tokens (+ reasoning)، Tracked responses (+ missing usage)
  - **نمودار میله‌ای مصرف هر مدل**: طول میلهٔ هر مدل نسبت به بیشترین مصرف‌کننده مقیاس می‌شود و داخل آن با تقسیم دقیق غیرهم‌پوشان به Input (non-cached)، Cached input، Output (non-reasoning) و Reasoning تقسیم می‌شود
  - جدول کامل تفکیک هر مدل: Responses، Prompt، Cached، Completion، Reasoning، Total، Share %، Missing usage، Last used
  - تاریخچهٔ مدل‌های حذف‌شده با برچسب `historical` حفظ و نمایش داده می‌شود
  - توضیح: cached زیرمجموعهٔ prompt است، reasoning زیرمجموعهٔ completion است و total = prompt + completion؛ پس جمع سگمنت‌های نمودار دقیقاً total است.
- جدول کامل مدل‌های فعال با variantها، limit، modality، package و تاریخ انتشار
- آخرین خطای upstream (status، type، message، log id)

### ذخیره‌سازی state

همه در `~/.local/state/free-oc/` (یا `$XDG_STATE_HOME/free-oc/`):

| فایل | محتوا | رفتار با restart |
|---|---|---|
| `usage.json` | حسابداری دقیق توکن از فیلد `usage` خود upstream | حفظ می‌شود |
| `quota.json` | cooldownهای فعال `(model × lane)` و بلاک‌های lane-wide | حفظ می‌شود؛ circuit breaker بعد از restart هم سریع رد می‌کند |
| `fingerprint.json` | snapshot پاک‌سازی‌شده از UA/هدرها/۱۲ ابزار CLI نصب‌شده | حفظ می‌شود؛ در استارت بارگذاری و اعمال می‌شود |

- نوشتن هر سه فایل اتمیک (tmp + rename) با مجوز محدود است.
- اگر پاسخ upstream فاقد `usage` باشد، درخواست در `missingUsage` شمرده می‌شود و عدد توکن از خود ساخته نمی‌شود.
- آمار in-memory (`stats`: requests/completed/failed/retries/fallbacks/rotations/circuitSkips) با restart صفر می‌شود، اما usage/quota/fingerprint پایدار می‌مانند.
- برای آرشیو و صفر کردن usage (سرویس ابتدا متوقف می‌شود تا آمار in-memory قدیمی دوباره `usage.json` را بازنویسی نکند، سپس فایل در همان پوشه با نام زمان‌دار آرشیو و سرویس دوباره راه‌اندازی می‌شود):

```bash
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage
# اختیاری: پاک کردن حافظهٔ محلی cooldownها (سهمیهٔ سرور را ریست نمی‌کند)
bash ~/.local/share/free-oc/scripts/recover.sh --reset-quota
```

### `GET /health`

```json
{
  "status": "ok",
  "provider": "free-oc-gateway",
  "version": "1.1.0",
  "runtime": "bun/1.5.0",
  "upstream": "https://opencode.ai/inference/openai/v1",
  "models": ["deepseek-v4.1-flash-free", "big-pickle", "..."],
  "modelsSource": "catalog",
  "stats": {
    "requests": 0,
    "completed": 0,
    "failed": 0,
    "retries": 0,
    "fallbacks": 0,
    "sessionRotations": 0,
    "laneRotations": 0,
    "circuitSkips": 0
  },
  "gate": { "status": "open", "lastSuccessAt": "...", "lastError": null },
  "egress": {
    "lanes": [
      { "id": "ipv4", "kind": "direct-v4", "label": "ipv4 (source IPv4)", "family": 4, "boundLocalAddress": true, "proxy": false }
    ],
    "lastLaneId": "ipv4",
    "quota": { "activeCount": 0, "laneBlockCount": 0, "nextAvailableAt": null, "cooldowns": [], "laneBlocks": [] }
  },
  "fingerprint": {
    "enabled": true,
    "snapshotPath": "~/.local/state/free-oc/fingerprint.json",
    "exists": true,
    "source": "cli-capture",
    "capturedAt": "...",
    "cliVersion": "2.6.7",
    "userAgent": "opencode/latest/2.6.7/desktop",
    "client": "desktop",
    "toolCount": 12,
    "toolNames": ["edit", "glob", "..."],
    "responsesToolCount": 12
  },
  "usage": { "since": "...", "updatedAt": "...", "totals": { "requests": 0, "totalTokens": 0 } },
  "config": {
    "maxConcurrency": 2,
    "minIntervalMs": 200,
    "maxAttempts": 3,
    "fallbackEnabled": true,
    "fallbackModels": ["big-pickle", "..."],
    "autoSyncConfig": true,
    "inlineRetryMs": 8000,
    "rotateSessionPerRequest": true
  }
}
```

معنی `gate.status`:

| مقدار | معنی | کار درست |
|---|---|---|
| `unknown` | هنوز درخواستی به upstream نرفته | یک پیام تستی بفرستید یا `verify.mjs` را اجرا کنید |
| `open` | آخرین درخواست موفق بوده | عادی |
| `throttled` | آخرین خطا 429/403/426 بوده؛ در حال چرخش/fallback/cooldown | `/quota` و `Retry-After` را ببینید؛ صبر کنید یا lane/پروکسی اضافه کنید |
| `blocked` | پیام upstream شامل abuse/ip-throttle بوده (سطح IP) | چند دقیقه تا ساعت صبر کنید؛ تغییر session/مدل معمولاً حلش نمی‌کند |
| `error` | خطای شبکه/5xx/سایر | `lastError` و لاگ سرویس را ببینید |

### `GET /quota` (و `/v1/quota`)

خلاصهٔ دفتر cooldown: laneها (بدون آدرس محلی/پروکسی)، cooldownهای فعال هر `(model, lane)` با دسته/status/type/زمان پایان/ثانیهٔ باقی‌مانده، و بلاک‌های lane-wide. مثال:

```bash
curl -s http://127.0.0.1:20129/quota | jq .
```

### `POST /v1/chat/completions`

- سازگار با OpenAI Chat Completions؛ `stream:true/false`، `tools`، `tool_choice`، `reasoning_effort`، `temperature`، `top_p`، `stop`، `response_format` و `stream_options.include_usage`.
- upstream همیشه SSE است؛ برای کلاینت non-stream پاسخ کامل JSON مونتاژ می‌شود.
- در صورت fallback، هدر `X-FreeOC-Model` مدل واقعی پاسخ‌دهنده و هدر `X-FreeOC-Lane` lane استفاده‌شده را نشان می‌دهد.
- در خطا: بدنهٔ اصلی upstream (در صورت وجود) با هدرهای `X-FreeOC-Category`، `X-FreeOC-Gate`، `Retry-After` واقعی و در حالت fail-fast `X-FreeOC-Circuit: open` برمی‌گردد.

### `POST /v1/responses`

- adapter سازگار OpenAI Responses: ورودی رشته‌ای یا آرایه‌ای `input`، `instructions`، `tools` (شکل flat Responses)، `reasoning`، `max_output_tokens`، `stream`.
- به endpoint upstream `/responses` با `stream:true`، `store:false`، `prompt_cache_key` هم‌ارز session id، ابزارهای flat رسمی و بلوک developer `<env>` فرستاده می‌شود؛ non-stream با `ResponsesAggregator` از رویدادهای SSE مونتاژ می‌شود.
- `stream:true` رویدادهای Responses (مثل `response.created`, `response.output_text.delta`, `response.completed`) را عبور می‌دهد و نام ابزارهای alias‌شده را برمی‌گرداند.

### `POST /v1/messages` و `POST /v1/messages/count_tokens`

- سازگاری Anthropic Messages روی همان مدل‌های رایگان: `system`، `messages`، `tools`، `tool_choice`، `max_tokens`، `temperature`، `stream`.
- `stream:false` پاسخ کامل Anthropic (`message` با `content`، `stop_reason`، `usage`) می‌دهد؛ `stream:true` مترجم SSE با رویدادهای `message_start`، `content_block_start/delta/stop`، `message_delta`، `message_stop` و پشتیبانی از `tool_use`.
- `count_tokens` کاملاً محلی و تقریبی (`chars/4`) با هدر `X-FreeOC-Token-Estimate: chars/4` است و هیچ درخواستی به upstream نمی‌فرستد.
- این مسیرها adapter محلی روی `/chat/completions` upstream هستند، نه endpoint بومی Anthropic در سرور OpenCode.

### سایر endpointها

- `GET /usage` و `GET /v1/usage`: اسنپ‌شات کامل usage (totals، models، filePath، activeModels).
- `GET /v1/models`: ۹ مدل فعال با متادیتای کامل + `package` + `variants`.
- `OPTIONS *`: پاسخ 204 برای preflight محلی.

---

## ۶. دفترچهٔ عملیاتی روزمره

### بررسی سلامت

```bash
systemctl --user status free-oc-gateway --no-pager
curl -s http://127.0.0.1:20129/health | jq '{status, version, runtime, modelsSource, stats, gate, egress, fingerprint, config}'
curl -s http://127.0.0.1:20129/quota | jq .
curl -s http://127.0.0.1:20129/usage | jq '{totals, models}'
curl -s http://127.0.0.1:20129/v1/models | jq '.data[] | {id, name, package, variants: [.variants[].id]}'
ss -ltnp | grep 20129   # باید فقط 127.0.0.1 باشد
```

### تست دستی سریع DeepSeek با `max`

```bash
curl -s -m 60 http://127.0.0.1:20129/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash-free",
    "messages": [{"role": "user", "content": "Reply with exactly: OK"}],
    "stream": false,
    "max_tokens": 64,
    "reasoning_effort": "max"
  }' | jq '.choices[0].message.content'
```

### تست stream

```bash
curl -N -s -m 60 http://127.0.0.1:20129/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash-free",
    "messages": [{"role": "user", "content": "Reply with exactly: STREAM_OK"}],
    "stream": true,
    "max_tokens": 64,
    "reasoning_effort": "max"
  }'
```

### تست Responses و Anthropic

```bash
curl -s -m 60 http://127.0.0.1:20129/v1/responses \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-v4.1-flash-free","input":"Reply with exactly: RESP_OK","stream":false,"max_output_tokens":64,"reasoning":{"effort":"max"}}' \
  | jq '{object, status, text: [.output[].content[]?.text] | join("")}'

curl -s -m 60 http://127.0.0.1:20129/v1/messages \
  -H 'Content-Type: application/json' -H 'x-api-key: public' -H 'anthropic-version: 2023-06-01' \
  -d '{"model":"deepseek-v4.1-flash-free","max_tokens":64,"system":"Be terse.","messages":[{"role":"user","content":"Reply with exactly: ANTHROPIC_OK"}]}' \
  | jq '{type, role, text: [.content[] | select(.type=="text") | .text] | join(""), stop_reason, usage}'

curl -s http://127.0.0.1:20129/v1/messages/count_tokens \
  -H 'Content-Type: application/json' -H 'x-api-key: public' \
  -d '{"model":"deepseek-v4.1-flash-free","messages":[{"role":"user","content":"Count tokens locally."}]}'
```

### گرفتن دستی fingerprint از CLI

```bash
~/.bun/bin/bun ~/.local/share/free-oc/scripts/capture-fingerprint.mjs --json | jq '{ok, cliVersion, userAgent, client, tools}'
```

گیت‌وی این کار را خودکار ۱.۵ ثانیه بعد از استارت و سپس هر ۶ ساعت انجام می‌دهد (`FREE_OC_CAPTURE_FINGERPRINT=0` برای غیرفعال‌کردن). اگر CLI پیدا نشود، snapshot قبلی یا رجیستری پیش‌فرض ۲.۶.۷ استفاده می‌شود و خطای مخربی رخ نمی‌دهد.

### تست‌های کامل

```bash
# تست آفلاین (بدون اینترنت، بدون مصرف سهمیه)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ کامل نصب (شامل chat stream/non-stream، Responses، Anthropic، quota، usage، کانفیگ)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs
```

### دکتر و بازیابی خودکار

```bash
# فقط تشخیص و بررسی (هیچ‌چیز را تغییر نمی‌دهد)
bash ~/.local/share/free-oc/scripts/doctor.sh

# تشخیص + رفع خودکار مشکلات محلی رایج (سرویس خواب/خراب، کانفیگ قدیمی/ناقص، فایل‌های state خراب)
bash ~/.local/share/free-oc/scripts/doctor.sh --fix

# اجبار به restart سرویس همراه با رفع مشکلات
bash ~/.local/share/free-oc/scripts/doctor.sh --restart

# خروجی JSON برای اسکریپت‌ها/مانیتورینگ
bash ~/.local/share/free-oc/scripts/doctor.sh --json

# بازیابی کامل: selftest + doctor + restart سرویس + sync کانفیگ + verify زنده
bash ~/.local/share/free-oc/scripts/recover.sh

# بازیابی کامل + آرشیو/صفر کردن تاریخچهٔ مصرف توکن
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage

# بازیابی کامل + پاک کردن حافظهٔ محلی cooldownها (upstream ریست نمی‌شود)
bash ~/.local/share/free-oc/scripts/recover.sh --reset-quota

# بازیابی سریع بدون تست زنده (اگر عمداً نمی‌خواهی درخواست واقعی بفرستی)
bash ~/.local/share/free-oc/scripts/recover.sh --no-verify
```

`doctor` بدون `--fix` فقط تشخیص می‌دهد و چیزی را تغییر نمی‌دهد. این موارد بررسی می‌شوند: سرویس systemd (یا PID fallback)، `/health`، `/v1/models`، صفحهٔ `/` و نمودار مصرف، `/usage`، `/quota`، وضعیت gate، laneهای egress و نبود افشای آدرس/پروکسی، فعال بودن autorotation/sync، fingerprint، کانفیگ OpenCode، متادیتای DeepSeek، و معتبر بودن `usage.json`/`quota.json`/`fingerprint.json`. `doctor --fix` در صورت نیاز سرویس را restart/بازسازی می‌کند، پوشهٔ state را می‌سازد، فایل‌های JSON خراب را با پسوند `.corrupt.<timestamp>.bak` آرشیو می‌کند و کانفیگ را همگام می‌کند (کانفیگ JSON خراب OpenCode را بازنویسی نمی‌کند؛ ابتدا از بکاپ برگردانید).

### لاگ سرویس

```bash
journalctl --user -u free-oc-gateway -n 100 --no-pager
journalctl --user -u free-oc-gateway -f
```

برای لاگ تشخیصی دقیق بدون چاپ کلید:

```bash
systemctl --user edit free-oc-gateway.service
```

```ini
[Service]
Environment=FREE_OC_DEBUG=1
```

سپس:

```bash
systemctl --user daemon-reload && systemctl --user restart free-oc-gateway
```

`FREE_OC_DEBUG_FULL=1` کل بدنهٔ درخواست کلاینت را هم لاگ می‌کند؛ فقط موقت استفاده کنید. آدرس پروکسی هرگز لاگ نمی‌شود.

### بررسی کانفیگ OpenCode

```bash
jq '{model, disabled_providers, models: (.providers["free-oc"].models | keys)}' \
  ~/.config/opencode/opencode.json
```

خروجی باید `model` را `free-oc/deepseek-v4.1-flash-free#max` نشان دهد و مدل‌های فعال در لیست باشند. برای بررسی بارگذاری واقعی توسط OpenCode نسخهٔ ۲ می‌توانید سرور ایزولهٔ موقت بالا بیاورید:

```bash
rm -rf /tmp/oc-check && mkdir -p /tmp/oc-check/opencode /tmp/oc-check-state /tmp/oc-check-cache /tmp/oc-check-data
cp ~/.config/opencode/opencode.json /tmp/oc-check/opencode/opencode.json
XDG_CONFIG_HOME=/tmp/oc-check XDG_STATE_HOME=/tmp/oc-check-state XDG_CACHE_HOME=/tmp/oc-check-cache XDG_DATA_HOME=/tmp/oc-check-data \
  opencode serve --hostname 127.0.0.1 --port 4103 > /tmp/oc-check.log 2>&1 &
PW=$(sed -n 's/^server password //p' /tmp/oc-check.log)
curl -s -u "opencode:$PW" 'http://127.0.0.1:4103/api/model?directory=/home/nariman/projects/bypass' \
  | jq '.data[] | {providerID, id, name, package, variants: [.variants[].id]}'
```

اگر در OpenCode Desktop مدل‌ها را نمی‌بینید، اول **OpenCode را کامل ببندید و دوباره باز کنید**؛ نسخهٔ در حال اجرا لیست قبلی را نگه می‌دارد.

---

## ۷. تنظیمات قابل تغییر (Environment Variables)

همه از طریق env یا `systemctl --user edit free-oc-gateway.service` قابل تنظیم‌اند:

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `FREE_OC_HOST` | `127.0.0.1` | آدرس listen؛ برای امنیت روی loopback نگه دارید |
| `FREE_OC_PORT` | `20129` | پورت محلی |
| `FREE_OC_UPSTREAM_BASE` | `https://opencode.ai/inference/openai/v1` | آدرس upstream |
| `FREE_OC_CATALOG_URL` | `https://models.opencode.ai/api.json` | منبع کشف مدل‌ها |
| `FREE_OC_DISABLE_DISCOVERY` | `0` | `1` = فقط کاتالوگ داخلی، بدون کشف زنده/خودکار |
| `FREE_OC_AUTO_SYNC_CONFIG` | `1` | `0` = غیرفعال کردن همگام‌سازی خودکار `opencode.json` |
| `FREE_OC_MAX_CONCURRENCY` | `2` | حداکثر درخواست هم‌زمان به upstream (۱ تا ۱۶) |
| `FREE_OC_MIN_INTERVAL_MS` | `200` | حداقل فاصلهٔ شروع درخواست‌ها به ms (۰ تا ۵۰۰۰) |
| `FREE_OC_MAX_ATTEMPTS` | `3` | تعداد تلاش برای مدل اصلی قبل از fallback (۱ تا ۶) |
| `FREE_OC_INLINE_RETRY_MS` | `8000` | سقف زمانی probe هم‌زمان با خنک‌بودن همهٔ laneها (۰ تا ۳۰۰۰۰) |
| `FREE_OC_SESSION_PER_REQUEST` | `1` | `1` = session تازه در هر درخواست و retry؛ `0` = حفظ session در طول گفتگو (retry همچنان تازه است) |
| `FREE_OC_DISABLE_FALLBACK` | `0` | `1` = غیرفعال کردن fallback رایگان |
| `FREE_OC_FALLBACK_MODELS` | لیست ۸ مدل | لیست comma-separated مدل‌های جایگزین رایگان به ترتیب اولویت |
| `FREE_OC_EGRESS_LANES` | خودکار | فیلتر نوع laneها: `ipv4`، `ipv6`، `proxy`، `direct`، `all` یا خالی/`auto` |
| `FREE_OC_PROXIES` | خالی | لیست comma/space-separated پروکسی‌های `http(s)://` یا `socks5(h)://` اختیاری؛ آدرس در پاسخ‌ها/لاگ چاپ نمی‌شود |
| `FREE_OC_CAPTURE_FINGERPRINT` | `1` | `0` = غیرفعال کردن گرفتن خودکار fingerprint از CLI |
| `OPENCODE_BIN` | خودکار | مسیر صریح باینری CLI برای fingerprint capture |
| `FREE_OC_USAGE_STATE_DIR` | `$XDG_STATE_HOME/free-oc` یا `~/.local/state/free-oc` | پوشهٔ ذخیرهٔ `usage.json`، `quota.json` و `fingerprint.json` |
| `FREE_OC_DEBUG` | `0` | لاگ خلاصهٔ درخواست‌ها |
| `FREE_OC_DEBUG_FULL` | `0` | لاگ کامل بدنهٔ درخواست کلاینت (با احتیاط) |

مثال pacing ملایم‌تر برای فاصله گرفتن از محدودیت:

```ini
[Service]
Environment=FREE_OC_MIN_INTERVAL_MS=400
Environment=FREE_OC_MAX_CONCURRENCY=1
Environment=FREE_OC_MAX_ATTEMPTS=4
```

بعد از تغییر:

```bash
systemctl --user daemon-reload
systemctl --user restart free-oc-gateway
```

---

## ۸. عیب‌یابی گام‌به‌گام

### الف) `429 FreeUsageLimitError`، `X-FreeOC-Circuit: open` یا `gate.status = throttled`

**کار دقیق بعد از خوردن محدودیت:**

1. وضعیت را ببینید؛ اگر خطای واقعی 429/403 است، `Retry-After` را جدی بگیرید:
   ```bash
   curl -s http://127.0.0.1:20129/health | jq '{gate, stats, egress, config}'
   curl -s http://127.0.0.1:20129/quota | jq '{lanes: [.lanes[].id], summary}'
   ```
2. اگر `retries`، `sessionRotations` یا `laneRotations` با موفقیت بالا می‌روند، گیت‌وی خودش دارد recover می‌کند؛ کاری لازم نیست.
3. اگر پاسخ‌ها هدر `X-FreeOC-Model` مدل دیگری دارند، DeepSeek موقتاً محدود شده و سیستم روی مدل رایگان دیگر کار می‌کند.
4. اگر `X-FreeOC-Circuit: open` دیدید و `quota.summary.activeCount > 0` است، همهٔ laneهای آن مدل تا زمان گزارش‌شده (`nextAvailableAt` / `Retry-After`) در حال خنک شدن‌اند و circuit breaker عمداً upstream را صدا نمی‌زند. صبر کنید یا پیکربندی lane/پروکسی و pacing را بهتر کنید.
5. اگر می‌خواهید cooldownهای محلی را از نو شروع کنید (فقط حافظهٔ محلی؛ سهمیه/بلاک سرور سر جایش است):
   ```bash
   bash ~/.local/share/free-oc/scripts/recover.sh --reset-quota
   ```
   یا برای بازیابی کامل محلی:
   ```bash
   bash ~/.local/share/free-oc/scripts/recover.sh
   ```
6. اگر همهٔ laneها خطای `IP_ABUSE`/`blocked` می‌دهند، محدودیت سطح IP است. تغییر session/مدل/restart اثری ندارد؛ باید صبر کنید یا آدرس/پروکسی خروجی دیگری (مثلاً `FREE_OC_PROXIES`) در اختیار داشته باشید. IP/پروکسی پولی یا سرویس ابری در این پروژه پیش‌فرض نیست.
7. اگر همهٔ مدل‌ها 429 می‌دهند، pacing را ملایم‌تر کنید:
   ```bash
   systemctl --user edit free-oc-gateway.service
   ```
   ```ini
   [Service]
   Environment=FREE_OC_MIN_INTERVAL_MS=400
   Environment=FREE_OC_MAX_CONCURRENCY=1
   ```
   ```bash
   systemctl --user daemon-reload
   systemctl --user restart free-oc-gateway
   ```

**نیازی به حذف کانفیگ OpenCode یا مدل‌ها نیست.**

### ب) در انتخابگر OpenCode مدل‌ها دیده نمی‌شوند یا خالی است

```bash
# ۱) وجود مدل‌ها در کانفیگ
jq '.providers["free-oc"].models | keys' ~/.config/opencode/opencode.json

# ۲) سالم بودن گیت‌وی و /v1/models
curl -s http://127.0.0.1:20129/v1/models | jq '.data | length'

# ۳) دکتر / رفع خودکار
bash ~/.local/share/free-oc/scripts/doctor.sh --fix

# ۴) در صورت نیاز همگام‌سازی دستی (بکاپ خودکار در صورت تغییر)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/configure-opencode.mjs
```

سپس OpenCode را **کامل ری‌استارت** کنید.

### ج) بررسی جدا بودن provider مدل‌های رایگان از provider رسمی

- `providers["free-oc"]` فقط مدل‌های رایگان فعال را نگه می‌دارد و هیچ provider رسمی/دیگری را تغییر نمی‌دهد.
- `disabled_providers` نباید شامل `"opencode"` باشد؛ provider رسمی فعال می‌ماند.
- ورودی تکراری قدیمی `provider["free-oc"]` حذف می‌شود، ولی سایر providerهای کاربر دست‌نخورده می‌مانند.
- `mcp` (از جمله `mcp.servers`) عیناً حفظ می‌شود.
- برای اطمینان:

```bash
jq '{model, disabled_providers, providers: (.providers | keys), mcp: (.mcp | keys)}' \
  ~/.config/opencode/opencode.json
```

### د) کانفیگ OpenCode خراب شده یا می‌خواهید برگردانید

بکاپ‌ها در `~/backups/free-oc/` هستند. **کل کانفیگ قدیمی را کپی نکنید** (ممکن است مدل‌ها/providerهای قدیمی مشکل‌دار داشته باشد)؛ فقط MCPها را بازیابی کنید:

```bash
ls -lt ~/backups/free-oc/ | head
jq '{mcp: .mcp}' ~/backups/free-oc/<backup>.bak > ~/.config/opencode/opencode.json
~/.bun/bin/bun ~/.local/share/free-oc/scripts/configure-opencode.mjs

# یا با استفاده از گزینهٔ صریح فقط-MCP برای کانفیگ ناموجود:
~/.bun/bin/bun ~/.local/share/free-oc/scripts/configure-opencode.mjs \
  --restore-mcp-from ~/backups/free-oc/<backup>.bak
```

`configure-opencode.mjs` فقط `providers["free-oc"]` را می‌سازد و اگر کانفیگ نبود، حداکثر `mcp` را از بکاپ می‌گیرد؛ هیچ مدل/provider/agent/تنظیمات قدیمی را برنمی‌گرداند. `install.sh` هم قبل از هر تغییر یک بکاپ در `~/backups/free-oc/install-<timestamp>/opencode.json` می‌سازد.

### هـ) سرویس بالا نمی‌آید یا پورت اشغال است

```bash
systemctl --user status free-oc-gateway --no-pager
journalctl --user -u free-oc-gateway -n 80 --no-pager
ss -ltnp | grep 20129
bash ~/.local/share/free-oc/scripts/doctor.sh --fix
```

- اگر پورت توسط سرویس دیگری اشغال است، یا آن را متوقف کنید یا با `FREE_OC_PORT=20130 bash install.sh` پورت دیگری بدهید (کانفیگ هم خودکار همان `baseURL` را می‌گیرد).
- اگر خطای `config` دارید، معمولاً JSON نامعتبر است؛ از بکاپ برگردانید.

### و) مطمئن نیستید `reasoning_effort: max` واقعاً ارسال می‌شود

1. `bun scripts/selftest.mjs` باید PASS بدهد.
2. در کانفیگ OpenCode مقدار `model` باید `free-oc/deepseek-v4.1-flash-free#max` باشد.
3. در سرور ایزوله، `/api/config` باید `model.variant = "max"` را نشان دهد.
4. در `/api/model` برای DeepSeek باید variantهای `["low","high","max"]` دیده شوند.

### ز) نیاز به تست بدون آسیب به سرویس زنده

`selftest.mjs` یک upstream جعلی و گیت‌وی موقت روی پورت تصادفی می‌سازد و به سرویس `20129`، OpenCode یا state واقعی دست نمی‌زند (usage/quota/fingerprint تست در پوشهٔ موقت است و پاک می‌شود). `verify.mjs` به سرویس زنده درخواست واقعی می‌فرستد و usage واقعی را افزایش می‌دهد و ممکن است سهمیهٔ واقعی مصرف شود.

### ح) چرا مصرف توکن صفر/ناقص است؟

- `/usage` را ببینید: اگر `missingUsage > 0` است یعنی upstream برای آن پاسخ‌ها فیلد `usage` نفرستاده است. گیت‌وی عمداً تخمین نمی‌زند و فقط اعداد دقیق upstream را ثبت می‌کند.
- اگر مدل fallback پاسخ داده باشد، مصرف زیر نام همان مدل جایگزین ثبت می‌شود (نه مدل درخواستی).
- اگر تاریخچه را ریست کرده‌اید یا `--reset-usage` اجرا شده، `since` جدید است.

### ط) lane/پروکسی درست کار نمی‌کند

- `curl -s http://127.0.0.1:20129/health | jq '.egress'` و `/quota` را ببینید؛ laneهای `proxy` فقط با تنظیم `FREE_OC_PROXIES` ظاهر می‌شوند و آدرسشان مخفی است.
- اگر `FREE_OC_EGRESS_LANES` را محدود کرده‌اید، مطمئن شوید نوع موردنظر (`ipv4`/`ipv6`/`proxy`/`direct`) در لیست است.
- اگر پروکسی کار نمی‌کند، `FREE_OC_PROXIES` را موقتاً بردارید و سرویس را restart کنید تا laneهای مستقیم برگردند.

---

## ۹. مدیریت سرویس، آپدیت و حذف کامل

### آپدیت بعد از تغییر کد مخزن

```bash
bash install.sh
```

نصب دوباره فایل‌ها را جایگزین می‌کند، سرویس را restart، کانفیگ را با بکاپ همگام و verify را اجرا می‌کند. فایل‌های state (`usage.json`، `quota.json`، `fingerprint.json`) در `~/.local/state/free-oc/` دست‌نخورده می‌مانند.

### دستورهای systemd

```bash
systemctl --user status free-oc-gateway
systemctl --user restart free-oc-gateway
systemctl --user stop free-oc-gateway
systemctl --user start free-oc-gateway
systemctl --user disable --now free-oc-gateway
```

### حذف کامل نصب

```bash
systemctl --user disable --now free-oc-gateway
rm -f ~/.config/systemd/user/free-oc-gateway.service
systemctl --user daemon-reload
rm -rf ~/.local/share/free-oc ~/.local/state/free-oc
# اختیاری: برگرداندن کانفیگ OpenCode از بکاپ
# cp ~/backups/free-oc/<backup>.bak ~/.config/opencode/opencode.json
```

---

## ۱۰. محدودیت‌های واقعی و انتظارات درست

- **سهمیهٔ سمت سرور قابل حذف نیست.** این سیستم شکل درخواست را درست می‌کند، session را تازه نگه می‌دارد، بین laneهای محلی می‌چرخد و رفتار شبکه‌ای را مهربان نگه می‌دارد؛ اما اگر OpenCode برای IP/پیشوند شبکه یا مدل ظرفیت تمام کرده باشد، ممکن است باز هم 429 ببینید. `recover.sh --reset-quota` فقط حافظهٔ محلی cooldown را پاک می‌کند، نه سهمیهٔ سرور را.
- **تعداد laneهای واقعی محدود است.** روی این دستگاه یک IPv4 و دو IPv6 روی یک اینترفیس وجود دارد و هر دو IPv6 در یک `/64` هستند؛ بنابراین تضمینی نیست upstream آن‌ها را متفاوت ببیند. افزودن آدرس/IP یا پروکسی نیازمند اختیارات/شبکهٔ بیشتر است؛ پروکسی‌های اختیاری از طریق `FREE_OC_PROXIES` پشتیبانی می‌شوند و آدرسشان محرمانه می‌ماند.
- **fallback یعنی تغییر مدل رایگان.** وقتی DeepSeek محدود است، پاسخ ممکن است از مدل رایگان دیگری بیاید و `X-FreeOC-Model` این را نشان می‌دهد. fallback فقط برای درخواست DeepSeek پیش‌فرض فعال است؛ برای غیرفعال کردن: `FREE_OC_DISABLE_FALLBACK=1`. هیچ مدل پولی یا محلی استفاده نمی‌شود و مدل پولی/ناشناخته 404 می‌گیرد.
- **fallback روی stream بعد از شروع پاسخ ممکن نیست.** تلاش مجدد/fallback قبل از ارسال هدرهای پاسخ انجام می‌شود؛ اگر اتصال stream وسط کار قطع شود، کلاینت باید دوباره درخواست بدهد.
- **`Retry-After` واقعی محترم است.** مقدارهای بزرگ (روزانه) تا سقف ۷ روز بدون truncate به کلاینت برگردانده می‌شوند و cooldown محلی همان بازه را نگه می‌دارد؛ اگر همهٔ مسیرها در cooldown باشند، پاسخی فوری با همان `Retry-After` می‌گیرید تا upstream را بی‌دلیل نکوبید.
- **fingerprint capture به CLI نصب‌شده وابسته است.** اگر `opencode` پیدا نشود یا اجرا نشود، snapshot قبلی یا پیش‌فرض ۱۲ ابزاری ۲.۶.۷ استفاده می‌شود؛ خطای capture فقط warn می‌شود.
- **Anthropic Messages adapter محلی است.** endpointهای `/v1/messages` و `/v1/messages/count_tokens` روی مدل‌های رایگان و `/chat/completions` upstream شبیه‌سازی شده‌اند؛ `count_tokens` تخمین `chars/4` است و عدد دقیق توکنایزر Anthropic نیست.
- **مدل‌ها دو منبع دارند:** کاتالوگ زندهٔ `models.opencode.ai/api.json` که با لیست upstream هم‌مقاطع می‌شود، و `gateway/fallback-catalog.json` فقط برای بوت آفلاین/نصب اولیه. مدل حذف‌شده از کاتالوگ زنده در `/v1/models` و کانفیگ خودکار حذف می‌شود.
- **provider رسمی `opencode` فعال و دست‌نخورده است.** مدل‌های رایگان مسیریاب در provider جداگانهٔ `free-oc` قرار دارند؛ ممکن است مدل‌های رایگان در هر دو provider دیده شوند اما دو مجموعه جدا هستند و خطای یکی روی دیگری اثر ندارد.
- **همگام‌سازی خودکار کانفیگ حداکثر تا اجرای بعدی کشف (۱ ساعت) یا restart گیت‌وی انجام می‌شود.** برای اعمال فوری می‌توانید `configure-opencode.mjs` را دستی اجرا کنید یا `recover.sh` بزنید.

---

## ۱۱. خلاصهٔ دستورهای پرکاربرد

```bash
# نصب / به‌روزرسانی / بازیابی کامل از مخزن
bash install.sh

# وضعیت سرویس
systemctl --user status free-oc-gateway

# صفحهٔ وضعیت انگلیسی + نمودار مصرف + lane/quota
# http://127.0.0.1:20129/

# سلامت، quota و مصرف JSON
curl -s http://127.0.0.1:20129/health | jq .
curl -s http://127.0.0.1:20129/quota | jq .
curl -s http://127.0.0.1:20129/usage | jq .

# دکتر (تشخیص) و دکتر با رفع خودکار
bash ~/.local/share/free-oc/scripts/doctor.sh
bash ~/.local/share/free-oc/scripts/doctor.sh --fix

# بازیابی کامل پس از محدودیت (ریست sessionهای محلی + restart + تست)
bash ~/.local/share/free-oc/scripts/recover.sh
# + آرشیو/صفر کردن تاریخچهٔ مصرف توکن
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage
# + پاک کردن حافظهٔ محلی cooldownها (سهمیهٔ upstream سر جایش می‌ماند)
bash ~/.local/share/free-oc/scripts/recover.sh --reset-quota

# تست آفلاین (بدون مصرف سهمیه)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ کامل
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs

# گرفتن fingerprint تازه از CLI
~/.bun/bin/bun ~/.local/share/free-oc/scripts/capture-fingerprint.mjs --json

# لاگ زنده
journalctl --user -u free-oc-gateway -f
```
