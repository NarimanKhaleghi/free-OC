# free-OC — گیت‌وی محلی، خودبازیاب و خودهمگام‌شوندهٔ مدل‌های رایگان OpenCode

این پروژه یک گیت‌وی محلی و سبک با **Bun** است که روی `127.0.0.1:20129` گوش می‌دهد و مدل‌های رایگان OpenCode را با شکل درخواست کلاینت رسمی به سرور استنتاج OpenCode می‌فرستد. هدف اصلی این است که **DeepSeek V4.1 Flash 1214 Free** با بیشترین سطح استدلال (`max`) پیش‌فرض باشد، خطاهای قابل‌رفع `429 FreeUsageLimitError` حذف شوند و در صورت محدودیت واقعی، سیستم خودش عقب بکشد، session را عوض کند و در صورت لزوم به مدل رایگان دیگری سوییچ کند.

> **صداقت فنی:** هیچ ابزار محلی نمی‌تواند سهمیهٔ سمت سرور OpenCode را «حذف» کند. اگر سرور برای یک IP یا مدل ظرفیت/محدودیت تعیین کند، گیت‌وی آن را از بین نمی‌برد. کاری که این گیت‌وی انجام می‌دهد:
> - علت‌های قابل‌رفع 429 را حذف می‌کند (شکل نادرست درخواست، هدرها، ابزارها، session، IPv6، ارسال پشت‌سرهم، نبود backoff و نبود جایگزین).
> - مصرف توکن را دقیق و پایدار گزارش می‌کند.
> - مدل‌های جدید/حذف‌شده را خودکار با کانفیگ OpenCode همگام می‌کند.
> - در محدودیت واقعی، خودش صبر/چرخش session/fallback می‌کند؛ اما «تضمین صفر شدن 429 سمت سرور» ادعای نادرستی است.

---

## ۱. معماری در یک نگاه

```text
OpenCode (Desktop / CLI)
        │  provider: free-oc  →  http://127.0.0.1:20129/v1
        │  model: free-oc/deepseek-v4.1-flash-free#max
        ▼
┌──────────────────────────────────────────────────────────────┐
│  free-oc-gateway.service  (Bun, فقط 127.0.0.1:20129)         │
│                                                              │
│  /                      → English status page + usage charts │
│  /health                → JSON health / stats / gate         │
│  /usage  (و /v1/usage)  → exact token accounting (persistent)│
│  /v1/models             → free models + full metadata        │
│  /v1/chat/completions   → protocol transform + resilience    │
│                                                              │
│  • headers/UA/session id دقیقاً مثل CLI رسمی                 │
│  • ابزارهای read + shell با strict:false                     │
│  • upstream SSE اجباری، store:false، بودجهٔ استدلالی         │
│  • IPv4-first DNS                                            │
│  • سقف هم‌زمانی + فاصلهٔ زمانی + توقف مشترک pacer روی 429    │
│  • backoff نمایی + Retry-After + session تازه               │
│  • fallback خودکار به مدل‌های رایگان دیگر                    │
│  • ثبت دقیق usage به تفکیک مدل در usage.json                 │
│  • کشف ساعتی مدل‌ها + همگام‌سازی خودکار opencode.json        │
└──────────────────────────────────────────────────────────────┘
        │  HTTPS
        ▼
https://opencode.ai/inference/openai/v1/chat/completions
        │
        ▼  (کشف کاتالوگ هر ساعت + استارت)
https://models.opencode.ai/api.json
```

فایل‌های اصلی:

| مسیر | نقش |
|---|---|
| `gateway/server.ts` | نقطهٔ ورود سرویس؛ env، IPv4-first، خاموشی تمیز |
| `gateway/app.ts` | سرور HTTP، pacing، retry، fallback، session، auto-sync کانفیگ، `/health`، `/usage` |
| `gateway/protocol.ts` | هدرها/بدنهٔ رسمی، session id نسخهٔ ۲، ابزارها، مونتاژ SSE |
| `gateway/fingerprint-tools.ts` | تعریف دقیق ابزارهای `read` و `shell` مورد نیاز گیت |
| `gateway/models.ts` | کشف زندهٔ مدل‌های رایگان + کاتالوگ fallback + variantها |
| `gateway/fallback-catalog.json` | ۹ مدل فعال با متادیتای کامل (منبع آفلاین) |
| `gateway/usage.ts` | حسابداری پایدار توکن از روی `usage` پاسخ/SSE upstream |
| `gateway/panel.ts` | صفحهٔ وضعیت انگلیسی `GET /` با نمودار مصرف هر مدل |
| `scripts/configure-opencode.mjs` | همگام‌سازی امن پیکربندی `opencode.json` + حذف مدل‌های حذف‌شده + بکاپ |
| `scripts/doctor.mjs` (`doctor.sh`) | بررسی و رفع خودکار مشکلات محلی رایج |
| `scripts/recover.mjs` (`recover.sh`) | ریست کامل محلی: selftest + doctor + restart + verify |
| `scripts/verify.mjs` | تست end-to-end نصب زنده (سلامت، صفحه، مدل‌ها، چت stream/non-stream، usage، کانفیگ) |
| `scripts/selftest.mjs` | تست آفلاین با upstream جعلی (payload، 429، fallback، concurrency، usage، panel) |
| `install.sh` | نصب فایل‌ها، سرویس systemd کاربری، کانفیگ و اجرای verify |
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
4. از `~/.config/opencode/opencode.json` بکاپ می‌گیرد و provider `free-oc` را با مدل‌های فعال، متادیتای کامل و همهٔ variantها همگام می‌کند.
5. `disabled_providers` شامل `"opencode"` می‌شود تا provider تکراری داخلی در انتخابگر دیده نشود.
6. مدل پیش‌فرض را روی `free-oc/deepseek-v4.1-flash-free#max` قرار می‌دهد (اگر انتخاب معتبر دیگری از قبل باشد، همگام‌سازی‌های خودکار بعدی آن را حفظ می‌کنند).
7. `verify.mjs` را اجرا می‌کند و تا سبز نشدن همهٔ تست‌ها ادامه می‌دهد.

**بعد از نصب، OpenCode را کامل ببند و دوباره باز کن** (یا یک سشن جدید بساز). provider داخلی `opencode` حذف نشده اما غیرفعال است؛ در کانفیگ جدید ۹ مدل زیر فقط از مسیر `free-oc/...` نمایش داده می‌شوند:

- `deepseek-v4.1-flash-free` — پیش‌فرض، variantهای `low` / `high` / `max` (پیش‌فرض `max`)
- `muse-ember-1.1-free` — variantهای `minimal` / `low` / `medium` / `high` / `xhigh` / `max` (پکیج Responses)
- `nemotron-3.5-super-vl-free` — variantهای `none` / `minimal` / `low` / `medium` / `high` / `xhigh`
- `hy4-flash-free` — variantهای `none` / `high`
- `big-pickle`
- `mimo-v2.6-flash-free`
- `iceman-free`
- `nemotron-3.5-lightning-free`
- `flint-v1.1-free`

> در انتخابگر مدل، نام provider به‌صورت **Free OC** دیده می‌شود. مدل‌های بدون بایپس/provider داخلی `opencode` حذف نشده‌اند؛ فقط کل provider داخلی `opencode` غیرفعال شده تا مدل‌های رایگان دوبار نمایش داده نشوند و فقط مسیر `free-oc` دیده شود. هر دو نسخهٔ **Desktop** و **CLI** از همین فایل `~/.config/opencode/opencode.json` می‌خوانند.

### بررسی سریع بعد از نصب

```bash
systemctl --user status free-oc-gateway
curl -s http://127.0.0.1:20129/health | jq '{status, runtime, modelsSource, stats, gate, usage}'
curl -s http://127.0.0.1:20129/v1/models | jq '.data | length'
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

OpenCode سمت سرور یک «گیت» دارد که درخواست‌های رایگان را می‌سنجد. بخش بزرگی از `429`ها نتیجهٔ شکل نادرست درخواست است. گیت‌وی این لایه‌ها را دقیقاً بازسازی می‌کند:

| مشکل رایج | کاری که گیت‌وی انجام می‌دهد |
|---|---|
| هدرها یا User-Agent غیررسمی | همان ترتیب/مقادیر کلاینت رسمی: `Authorization: Bearer public`، `Accept: */*`، `b3`، `traceparent`، `User-Agent: opencode/latest/2.6.7/cli`، `x-opencode-client: cli` |
| session id نامعتبر | تولید `ses_` با ۱۲ هگز timestamp معکوس + ۱۴ کاراکتر base62 مطابق CLI نسخهٔ ۲؛ چرخش session در هر retry/fallback |
| نبود ابزار `read` / `shell` یا اسکیمای نادرست | تزریق تعریف دقیق `read` و `shell` با `strict:false`؛ در صورت تضاد اسکیما، ابزار کلاینت به `read_client` / `shell_client` alias می‌شود و نام اصلی در پاسخ برمی‌گردد |
| نبود بلوک `<env>` یا placeholder | افزودن جملهٔ placeholder ابزارها و بلوک `<env>` با `Working directory:` به ابتدای پیام system |
| `stream:false` مستقیم | همیشه upstream با `stream:true` و `stream_options.include_usage:true` صدا زده می‌شود و برای کلاینت non-stream پاسخ SSE به JSON کامل تبدیل می‌شود |
| gzip بودن بدنه یا فیلد اضافه | بدنه **JSON خام** بدون فشرده‌سازی و با ترتیب فیلدهای کلاینت رسمی: `model`، `messages`، `tools`، `stream`، `stream_options`، `max_completion_tokens`، `store:false` |
| بودجهٔ توکن کم برای مدل‌های استدلالی | `max_completion_tokens` مؤثر = `max(درخواست کلاینت, 1024) + 4096` محدود به `limit.output` مدل؛ مثلاً درخواست ۳۲ توکنی DeepSeek → ۵۱۲۰ |
| مسیر IPv6 ناسالم | `dns.setDefaultResultOrder("ipv4first")` و حفظ IPv6 به‌عنوان fallback |
| ارسال پشت‌سرهم/هم‌زمان زیاد | RequestPacer با سقف هم‌زمانی (پیش‌فرض ۲) و حداقل فاصله (پیش‌فرض ۲۰۰ms) بین شروع درخواست‌ها |
| 429 و هدر `Retry-After` | backoff نمایی (۸۰۰ms، ۱۶۰۰ms، ...) + احترام به `Retry-After` + توقف مشترک pacer + session تازه + تلاش مجدد |
| سهمیهٔ یک مدل | در ادامهٔ 429 روی DeepSeek، سوییچ خودکار به ترتیب `big-pickle`، `mimo-v2.6-flash-free`، `flint-v1.1-free`، `hy4-flash-free`، `muse-ember-1.1-free`، `nemotron-3.5-lightning-free`، `nemotron-3.5-super-vl-free`، `iceman-free`؛ هدر پاسخ `X-FreeOC-Model` مدل واقعی پاسخ‌دهنده را نشان می‌دهد |
| عدم تطابق `reasoning_effort` با مدل جایگزین | اگر مدل مقصد آن effort را نداشته باشد، `reasoning_effort` حذف می‌شود |

### اثبات عملی

`scripts/selftest.mjs` بدون اینترنت یک upstream جعلی می‌سازد و بررسی می‌کند:

- بدنهٔ ارسالی شامل `reasoning_effort: "max"`، `stream: true`، `store: false`، `max_completion_tokens: 5120` و ابزارهای `read`/`shell` با `strict: false` است.
- هدرها کامل و session id معتبر است؛ بدنه gzip نیست.
- پاسخ 429 با backoff و session جدید ریکاوری می‌شود.
- اگر DeepSeek همچنان 429 بدهد، fallback به `big-pickle` انجام می‌شود، effort نامعتبر حذف و session عوض می‌شود و usage به مدل جایگزین نسبت داده می‌شود.
- چهار درخواست هم‌زمان با سقف ۲ و فاصلهٔ ۴۰ms بدون deadlock کامل می‌شوند.
- usage دقیق غیرstream و stream ثبت، در `usage.json` ذخیره و بعد از restart بازخوانی می‌شود.
- اگر upstream فیلد `usage` نفرستد، درخواست در `missingUsage` شمرده می‌شود و عدد توکن از خود ساخته نمی‌شود.
- صفحهٔ انگلیسی `/` با بخش نمودار مصرف و اسکریپت polling معتبر رندر می‌شود.
- همگام‌سازی کانفیگ: حذف مدل حذف‌شده/provider محلی قدیمی، حفظ متادیتای دقیق، تغییر خودکار مدل پیش‌فرض در صورت حذف DeepSeek، بکاپ فقط هنگام تغییر واقعی، no-op کامل در اجرای تکراری و رد کردن لیست خالی مدل‌ها.

```bash
bun scripts/selftest.mjs
# خروجی: ALL OFFLINE SELF-TESTS PASSED
```

---

## ۵. صفحهٔ وضعیت، مصرف دقیق توکن و APIها

### `GET /` — صفحهٔ وضعیت انگلیسی

در مرورگر `http://127.0.0.1:20129/` را باز کنید. صفحه هر ۵ ثانیه `/health` و `/usage` را poll می‌کند و نشان می‌دهد:

- وضعیت گیت بالادست (Healthy / Rate limited / Egress flagged / Error / Waiting)
- آمار پردازش: تعداد درخواست، کامل‌شده، ناموفق، retry، fallback، تعداد مدل فعال، آخرین موفقیت
- تنظیمات: listen، upstream، runtime، catalog source، مدل پیش‌فرض و effort، pacing، fallback، auto-sync کانفیگ
- **Token usage**:
  - کارت‌های مجموع: Total tokens، Prompt tokens (+ cached)، Completion tokens (+ reasoning)، Tracked responses (+ missing usage)
  - **نمودار میله‌ای مصرف هر مدل**: طول میلهٔ هر مدل نسبت به بیشترین مصرف‌کننده مقیاس می‌شود و داخل آن با تقسیم دقیق غیرهم‌پوشان به Input (non-cached)، Cached input، Output (non-reasoning) و Reasoning تقسیم می‌شود
  - جدول کامل تفکیک هر مدل: Responses، Prompt، Cached، Completion، Reasoning، Total، Share %، Missing usage، Last used
  - تاریخچهٔ مدل‌های حذف‌شده هم با برچسب `historical` حفظ و نمایش داده می‌شود
  - توضیح: cached زیرمجموعهٔ prompt است، reasoning زیرمجموعهٔ completion است و total = prompt + completion؛ پس جمع سگمنت‌های نمودار دقیقاً total است.
- جدول کامل مدل‌های فعال با variantها، limit، modality، package و تاریخ انتشار
- آخرین خطای upstream (status، type، message، log id)

### ذخیره‌سازی usage

- منبع اعداد، فیلد `usage` خود پاسخ/SSE upstream است (نه تخمین). برای همین گیت‌وی همیشه upstream را با `stream_options.include_usage:true` صدا می‌زند.
- مصرف در `~/.local/state/free-oc/usage.json` (یا `$XDG_STATE_HOME/free-oc/usage.json`) با نوشتن اتمیک ذخیره می‌شود و با restart سرویس از بین نمی‌رود.
- اگر پاسخ upstream فاقد `usage` باشد، درخواست در `missingUsage` شمرده می‌شود تا مشخص باشد عددی از دست رفته است.
- آمار in-memory (`stats`: requests/completed/failed/retries/fallbacks) با restart صفر می‌شود، اما usage پایدار می‌ماند.
- برای آرشیو و صفر کردن usage (سرویس ابتدا متوقف می‌شود تا آمار in-memory قدیمی دوباره `usage.json` را بازنویسی نکند، سپس فایل در همان پوشه با نام زمان‌دار آرشیو و سرویس دوباره راه‌اندازی می‌شود):

```bash
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage
```

یا فقط `GET /usage` را ببینید:

```bash
curl -s http://127.0.0.1:20129/usage | jq '{since, updatedAt, totals, models}'
```

### `GET /health`

```json
{
  "status": "ok",
  "provider": "free-oc-gateway",
  "version": "1.0.0",
  "runtime": "bun/1.5.0",
  "upstream": "https://opencode.ai/inference/openai/v1",
  "models": ["deepseek-v4.1-flash-free", "big-pickle", "..."],
  "modelsSource": "catalog",
  "stats": { "requests": 0, "completed": 0, "failed": 0, "retries": 0, "fallbacks": 0 },
  "gate": { "status": "open", "lastSuccessAt": "...", "lastError": null },
  "usage": { "since": "...", "updatedAt": "...", "totals": { "requests": 0, "totalTokens": 0 } },
  "config": {
    "maxConcurrency": 2,
    "minIntervalMs": 200,
    "maxAttempts": 3,
    "fallbackEnabled": true,
    "fallbackModels": ["big-pickle", "..."],
    "autoSyncConfig": true
  }
}
```

معنی `gate.status`:

| مقدار | معنی | کار درست |
|---|---|---|
| `unknown` | هنوز درخواستی به upstream نرفته | یک پیام تستی بفرستید یا `verify.mjs` را اجرا کنید |
| `open` | آخرین درخواست موفق بوده | عادی |
| `throttled` | آخرین خطا 429/403/426 بوده؛ در حال backoff/session/fallback | صبر کنید؛ `/health` را ببینید؛ در صورت ادامه pacing را ملایم‌تر کنید |
| `blocked` | پیام upstream شامل abuse/ip-throttle بوده (سطح IP) | چند دقیقه صبر کنید؛ تغییر session/مدل حلش نمی‌کند |
| `error` | خطای شبکه/5xx/سایر | `lastError` و لاگ سرویس را ببینید |

### سایر endpointها

- `GET /usage` و `GET /v1/usage`: اسنپ‌شات کامل usage (totals، models، filePath، activeModels).
- `GET /v1/models`: لیست مدل‌های فعال با متادیتای کامل + `package` + `variants`.
- `POST /v1/chat/completions`: پشتیبانی `stream:true/false` و `tools`؛ در صورت fallback هدر `X-FreeOC-Model` مدل واقعی پاسخ‌دهنده را نشان می‌دهد.

---

## ۶. دفترچهٔ عملیاتی روزمره

### بررسی سلامت

```bash
systemctl --user status free-oc-gateway --no-pager
curl -s http://127.0.0.1:20129/health | jq '{status, runtime, modelsSource, stats, gate, config}'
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

### تست‌های کامل

```bash
# تست آفلاین (بدون اینترنت، بدون مصرف سهمیه)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ کامل نصب
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs
```

### دکتر و بازیابی خودکار

```bash
# فقط تشخیص و بررسی (هیچ‌چیز را تغییر نمی‌دهد)
bash ~/.local/share/free-oc/scripts/doctor.sh

# تشخیص + رفع خودکار مشکلات محلی رایج (سرویس خواب/خراب، کانفیگ قدیمی/ناقص، پوشهٔ state، usage خراب)
bash ~/.local/share/free-oc/scripts/doctor.sh --fix

# اجبار به restart سرویس همراه با رفع مشکلات
bash ~/.local/share/free-oc/scripts/doctor.sh --restart

# خروجی JSON برای اسکریپت‌ها/مانیتورینگ
bash ~/.local/share/free-oc/scripts/doctor.sh --json

# بازیابی کامل: selftest + doctor + restart سرویس + sync کانفیگ + verify زنده
bash ~/.local/share/free-oc/scripts/recover.sh

# بازیابی کامل + آرشیو/صفر کردن تاریخچهٔ مصرف توکن
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage

# بازیابی سریع بدون تست زنده (اگر عمداً نمی‌خواهی درخواست واقعی بفرستی)
bash ~/.local/share/free-oc/scripts/recover.sh --no-verify
```

`doctor` بدون `--fix` فقط تشخیص می‌دهد و چیزی را تغییر نمی‌دهد. این موارد بررسی می‌شوند: سرویس systemd (یا PID fallback)، `/health`، `/v1/models`، صفحهٔ `/` و نمودار مصرف، `/usage`، وضعیت gate، فعال بودن auto-sync کانفیگ، کانفیگ OpenCode (تعداد/تطابق مدل‌ها، پیش‌فرض، غیرفعال بودن provider تکراری، نبود provider محلی قدیمی/تکراری)، متادیتای DeepSeek، معتبر و قابل‌نوشتن بودن پوشه/فایل state. `doctor --fix` در صورت نیاز سرویس را restart/بازسازی می‌کند، پوشهٔ state را می‌سازد، `usage.json` خراب را با پسوند `.corrupt.<timestamp>.bak` آرشیو می‌کند و کانفیگ را همگام می‌کند (کانفیگ JSON خراب را بازنویسی نمی‌کند؛ ابتدا از بکاپ برگردانید).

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

`FREE_OC_DEBUG_FULL=1` کل بدنهٔ درخواست کلاینت را هم لاگ می‌کند؛ فقط موقت استفاده کنید.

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

اگر در OpenCode Desktop مدل‌ها را نمی‌بینید، اول **OpenCode را کامل ببند و دوباره باز کنید**؛ نسخهٔ در حال اجرا لیست قبلی را نگه می‌دارد.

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
| `FREE_OC_DISABLE_FALLBACK` | `0` | `1` = غیرفعال کردن fallback |
| `FREE_OC_FALLBACK_MODELS` | لیست ۸ مدل | لیست comma-separated مدل‌های جایگزین به ترتیب اولویت |
| `FREE_OC_USAGE_STATE_DIR` | `$XDG_STATE_HOME/free-oc` یا `~/.local/state/free-oc` | پوشهٔ ذخیرهٔ `usage.json` |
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

### الف) `429 FreeUsageLimitError` یا `gate.status = throttled`

**کار دقیق بعد از خوردن محدودیت:**

1. **اول IP را عوض نکنید.** ابتدا ببینید مشکل محلی است یا سمت سرور:
   ```bash
   curl -s http://127.0.0.1:20129/health | jq '{gate, stats, config}'
   ```
2. اگر `retries` و `completed` با هم بالا می‌روند، گیت‌وی خودش دارد recover می‌کند؛ کاری لازم نیست.
3. اگر `fallbacks` بالا رفت یا پاسخ‌ها هدر `X-FreeOC-Model` مدل دیگری دارند، DeepSeek موقتاً محدود شده و سیستم روی مدل دیگر کار می‌کند.
4. اگر می‌خواهید همه‌چیز محلی از نو ریست شود (sessionهای در حافظه، آمار in-memory، کانفیگ و سرویس):
   ```bash
   bash ~/.local/share/free-oc/scripts/recover.sh
   ```
   این کار **سهمیهٔ سمت سرور OpenCode را ریست نمی‌کند**؛ فقط وضعیت محلی را تمیز، سرویس را restart و نصب را verify می‌کند. اگر خطای verify همچنان 429 بود، یعنی محدودیت واقعاً سمت سرور است.
5. اگر فقط می‌خواهید sessionها/آمار محلی سریع ریست شوند:
   ```bash
   systemctl --user restart free-oc-gateway
   ```
6. اگر همهٔ مدل‌ها 429 می‌دهند، pacing را ملایم‌تر کنید:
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
7. اگر `gate.status = blocked` و در پیام `abusive traffic` یا `detect abuse` بود، محدودیت سطح IP است. تغییر session/مدل/restart اثری ندارد؛ باید چند دقیقه تا چند ساعت صبر کنید. تغییر IP/خروجی فقط در همین حالت و در صورت ادامهٔ طولانی منطقی است و در این پروژه پیش‌فرض/خودکار نیست.

**نیازی به حذف کانفیگ OpenCode یا مدل‌ها نیست.** برای بازیابی محلی از `recover.sh` و برای بررسی از `doctor.sh` استفاده کنید.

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

### ج) دوبار دیده شدن مدل‌های رایگان یا دیده شدن provider قدیمی

- در کانفیگ باید `disabled_providers` شامل `"opencode"` باشد.
- نباید provider دیگری با `baseURL` لوکال در `provider` یا `providers` باقی مانده باشد؛ `configure-opencode.mjs` این پاک‌سازی را انجام می‌دهد.
- برای اطمینان:

```bash
jq '{disabled_providers, providers: (.providers | keys), legacy: (.provider // null)}' \
  ~/.config/opencode/opencode.json
```

### د) کانفیگ OpenCode خراب شده یا می‌خواهید برگردانید

بکاپ‌ها در `~/backups/free-oc/` هستند:

```bash
ls -lt ~/backups/free-oc/ | head
cp ~/backups/free-oc/opencode.json.<timestamp>.bak ~/.config/opencode/opencode.json
```

`install.sh` هم قبل از هر تغییر یک بکاپ در `~/backups/free-oc/install-<timestamp>/opencode.json` می‌سازد.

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

`selftest.mjs` یک upstream جعلی و گیت‌وی موقت روی پورت تصادفی می‌سازد و به سرویس `20129`، OpenCode یا usage واقعی دست نمی‌زند (usage تست در پوشهٔ موقت است و پاک می‌شود). `verify.mjs` به سرویس زنده درخواست واقعی می‌فرستد و usage واقعی را افزایش می‌دهد.

### ح) چرا مصرف توکن صفر/ناقص است؟

- `/usage` را ببینید: اگر `missingUsage > 0` است یعنی upstream برای آن پاسخ‌ها فیلد `usage` نفرستاده است. گیت‌وی عمداً تخمین نمی‌زند و فقط اعداد دقیق upstream را ثبت می‌کند.
- اگر مدل fallback پاسخ داده باشد، مصرف زیر نام همان مدل جایگزین ثبت می‌شود (نه مدل درخواستی).
- اگر تاریخچه را ریست کرده‌اید یا `--reset-usage` اجرا شده، `since` جدید است.

---

## ۹. مدیریت سرویس، آپدیت و حذف کامل

### آپدیت بعد از تغییر کد مخزن

```bash
bash install.sh
```

نصب دوباره فایل‌ها را جایگزین می‌کند، سرویس را restart، کانفیگ را با بکاپ همگام و verify را اجرا می‌کند.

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

- **سهمیهٔ سمت سرور قابل حذف نیست.** این سیستم شکل درخواست را درست می‌کند و رفتار شبکه‌ای را مهربان نگه می‌دارد؛ اگر OpenCode برای IP یا مدل ظرفیت تمام کرده باشد، ممکن است باز هم 429 ببینید. `recover.sh` وضعیت محلی را ریست می‌کند، نه سهمیهٔ سرور را.
- **fallback یعنی تغییر مدل.** وقتی DeepSeek محدود است، پاسخ ممکن است از مدل دیگری بیاید و `X-FreeOC-Model` این را نشان می‌دهد. برای غیرفعال کردن: `FREE_OC_DISABLE_FALLBACK=1`.
- **fallback روی stream بعد از شروع پاسخ ممکن نیست.** تلاش مجدد/fallback قبل از ارسال هدرهای پاسخ انجام می‌شود؛ اگر اتصال stream وسط کار قطع شود، کلاینت باید دوباره درخواست بدهد.
- **بدون VPS، Cloudflare Workers، Vercel، تونل یا کلید.** همه‌چیز روی `127.0.0.1` اجرا می‌شود و `apiKey` فقط رشتهٔ `public` است. poolهای کلادفلر/ورسل برای این کار لازم نیستند، IP خروجی را عوض می‌کنند ولی اثر انگشت/رفتار Bun را تضمین نمی‌کنند و پیچیدگی و ریسک کلید اضافه می‌آورند.
- **داده‌های مدل‌ها دو منبع دارند:** کاتالوگ زندهٔ `models.opencode.ai/api.json` که با لیست upstream هم‌مقاطع می‌شود، و `gateway/fallback-catalog.json` فقط برای بوت آفلاین/نصب اولیه. مدل حذف‌شده از کاتالوگ زنده در `/v1/models` و کانفیگ خودکار حذف می‌شود.
- **provider داخلی `opencode` عمداً غیرفعال است** تا مدل‌های رایگان دوبار نمایش داده نشوند. مدل‌های غیررایگان آن provider در این حالت در انتخابگر دیده نمی‌شوند؛ اگر روزی لازم شدند باید `disabled_providers` را دستی تغییر دهید (که باعث دوبار دیده شدن مدل‌های رایگان می‌شود).
- **همگام‌سازی خودکار کانفیگ حداکثر تا اجرای بعدی کشف (۱ ساعت) یا restart گیت‌وی انجام می‌شود.** برای اعمال فوری می‌توانید `configure-opencode.mjs` را دستی اجرا کنید یا `recover.sh` بزنید.

---

## ۱۱. خلاصهٔ دستورهای پرکاربرد

```bash
# نصب / به‌روزرسانی / بازیابی کامل از مخزن
bash install.sh

# وضعیت سرویس
systemctl --user status free-oc-gateway

# صفحهٔ وضعیت انگلیسی + نمودار مصرف
# http://127.0.0.1:20129/

# سلامت و مصرف JSON
curl -s http://127.0.0.1:20129/health | jq .
curl -s http://127.0.0.1:20129/usage | jq .

# دکتر (تشخیص) و دکتر با رفع خودکار
bash ~/.local/share/free-oc/scripts/doctor.sh
bash ~/.local/share/free-oc/scripts/doctor.sh --fix

# بازیابی کامل پس از محدودیت (ریست sessionهای محلی + restart + تست)
bash ~/.local/share/free-oc/scripts/recover.sh
# + آرشیو/صفر کردن تاریخچهٔ مصرف توکن
bash ~/.local/share/free-oc/scripts/recover.sh --reset-usage

# تست آفلاین (بدون مصرف سهمیه)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ کامل
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs

# لاگ زنده
journalctl --user -u free-oc-gateway -f
```
