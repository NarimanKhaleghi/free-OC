# free-OC — گیت‌وی محلی و خودبازیاب مدل‌های رایگان OpenCode

این پروژه یک گیت‌وی محلی و سبک با **Bun** است که روی `127.0.0.1:20129` گوش می‌دهد و مدل‌های رایگان OpenCode را به شکل **دقیقاً مطابق درخواست کلاینت رسمی OpenCode** به سرور استنتاج OpenCode ارسال می‌کند. هدف اصلی این است که **DeepSeek V4.1 Flash 1214 Free** با بیشترین سطح استدلال (`max`) به‌صورت پیش‌فرض کار کند و درخواست‌ها به‌جای خوردن به `429 FreeUsageLimitError`، با کنترل نرخ، تلاش مجدد هوشمند و جایگزینی خودکار مدل مدیریت شوند.

> **صداقت فنی:** هیچ ابزار محلی نمی‌تواند سهمیهٔ سمت سرور OpenCode را «حذف» کند. اگر سرور تصمیم بگیرد به یک IP سهمیه بدهد یا موقتاً محدود کند، گیت‌وی نمی‌تواند آن را از بین ببرد. کاری که این گیت‌وی انجام می‌دهد این است که **علت‌های قابل‌رفعِ 429 را از بین می‌برد** (شکل نادرست درخواست، هدرها، ابزارها، session، IPv6، پشت‌سرهم فرستادن درخواست‌ها، نبود backoff و نبود جایگزین) و در صورت بروز محدودیت واقعی، **خودش عقب می‌کشد، session را عوض می‌کند و در صورت لزوم به مدل رایگان دیگری سوییچ می‌کند**.

---

## ۱. معماری در یک نگاه

```text
OpenCode (CLI / Desktop)
        │  provider: free-oc  →  http://127.0.0.1:20129/v1
        │  model: free-oc/deepseek-v4.1-flash-free#max
        ▼
┌──────────────────────────────────────────────────────────┐
│  free-oc-gateway.service  (Bun, 127.0.0.1:20129 only)    │
│                                                          │
│  /                      → English status dashboard       │
│  /health                → JSON health / stats / gate     │
│  /v1/models             → 9 free models + full metadata  │
│  /v1/chat/completions   → protocol transform + resilience │
│                                                          │
│  • official CLI headers, UA, session-id format           │
│  • canonical read + shell tools (strict:false)           │
│  • force upstream SSE, store:false, token budget         │
│  • IPv4-first DNS                                        │
│  • concurrency cap + minimum spacing + 429 pacer pause   │
│  • exponential backoff + Retry-After + fresh session     │
│  • automatic fallback to other free models               │
└──────────────────────────────────────────────────────────┘
        │  HTTPS (Bun fetch, exact wire shape)
        ▼
https://opencode.ai/inference/openai/v1/chat/completions
```

فایل‌های اصلی:

| مسیر | نقش |
|---|---|
| `gateway/server.ts` | نقطهٔ ورود سرویس؛ خواندن env، اجرای Bun، خاموشی تمیز |
| `gateway/app.ts` | سرور HTTP، pacing، retry، fallback، session store، `/health` |
| `gateway/protocol.ts` | ساخت هدرها/بدنهٔ رسمی، session id نسخهٔ ۲، ابزارها، مونتاژ SSE |
| `gateway/fingerprint-tools.ts` | تعریف دقیق ابزارهای `read` و `shell` مورد نیاز گیت |
| `gateway/models.ts` | کشف زندهٔ مدل‌های رایگان + کاتالوگ fallback + variantها |
| `gateway/fallback-catalog.json` | ۹ مدل فعال با متادیتای کامل (منبع آفلاین) |
| `gateway/panel.ts` | صفحهٔ وضعیت انگلیسی `GET /` |
| `scripts/configure-opencode.mjs` | ادغام امن provider و مدل‌ها در `opencode.json` + بکاپ |
| `scripts/verify.mjs` | تست end-to-end روی نصب زنده (سلامت، صفحه، مدل‌ها، چت stream/non-stream، کانفیگ) |
| `scripts/selftest.mjs` | تست آفلاین با upstream جعلی (اثبات شکل درخواست، 429، fallback، قفل‌نشدن concurrency) |
| `install.sh` | نصب فایل‌ها، سرویس systemd کاربری، کانفیگ و اجرای verify |
| `systemd/free-oc-gateway.service.in` | قالب سرویس systemd |

---

## ۲. نصب و راه‌اندازی سریع

از ریشهٔ مخزن:

```bash
bash install.sh
```

این اسکریپت به‌صورت خودکار:

1. وجود Bun را بررسی می‌کند (در صورت نبودن نصبش می‌کند).
2. `gateway/` و `scripts/` را در `~/.local/share/free-oc` کپی می‌کند.
3. سرویس کاربری `free-oc-gateway.service` را می‌سازد، فعال و اجرا می‌کند.
4. از `~/.config/opencode/opencode.json` بکاپ می‌گیرد و provider `free-oc` را با ۹ مدل کامل و همهٔ variantها merge می‌کند.
5. `disabled_providers` را طوری تنظیم می‌کند که provider تکراری داخلی `opencode` در انتخابگر مدل دیده نشود.
6. مدل پیش‌فرض را روی `free-oc/deepseek-v4.1-flash-free#max` می‌گذارد.
7. `verify.mjs` را اجرا می‌کند و تا سبز نشدن همهٔ تست‌ها ادامه می‌دهد.

**بعد از نصب، OpenCode را کامل ببند و دوباره باز کن** (یا یک سشن جدید بساز). مدل‌های قدیمی پاک نشده‌اند؛ در کانفیگ جدید ۹ مدل زیر با نام `free-oc/...` قرار دارند:

- `deepseek-v4.1-flash-free` — پیش‌فرض، variantهای `low` / `high` / `max` (پیش‌فرض `max`)
- `muse-ember-1.1-free` — variantهای `minimal` / `low` / `medium` / `high` / `xhigh` / `max` (پکیج Responses)
- `nemotron-3.5-super-vl-free` — variantهای `none` / `minimal` / `low` / `medium` / `high` / `xhigh`
- `hy4-flash-free` — variantهای `none` / `high`
- `big-pickle`
- `mimo-v2.6-flash-free`
- `iceman-free`
- `nemotron-3.5-lightning-free`
- `flint-v1.1-free`

> در انتخابگر مدل، نام provider به‌صورت **Free OC** دیده می‌شود. مدل‌های `free-oc/*` نسخهٔ جایگزین همان مدل‌های رایگان هستند و provider داخلی `opencode` عمداً غیرفعال شده تا مدل‌ها دوبار نمایش داده نشوند.

### بررسی سریع بعد از نصب

```bash
systemctl --user status free-oc-gateway
curl -s http://127.0.0.1:20129/health
curl -s http://127.0.0.1:20129/v1/models
```

صفحهٔ وضعیت انگلیسی در مرورگر: <http://127.0.0.1:20129/>

---

## ۳. این سیستم دقیقاً چطور محدودیت‌ها را دور می‌زند؟

OpenCode سمت سرور یک «گیت» دارد که درخواست‌های رایگان را می‌سنجد. بخش بزرگی از `429`هایی که کاربران می‌گیرند، نه سهمیهٔ واقعی بلکه **شکل نادرست درخواست** است. گیت‌وی این لایه‌ها را دقیقاً بازسازی می‌کند:

| مشکل رایج | کاری که گیت‌وی انجام می‌دهد |
|---|---|
| هدرها یا User-Agent غیررسمی | همان ترتیب و مقادیر کلاینت رسمی: `Authorization: Bearer public`، `Accept: */*`، `b3`، `traceparent`، `User-Agent: opencode/latest/2.6.7/cli`، `x-opencode-client: cli` |
| session id نامعتبر | تولید `ses_` با ۱۲ هگز timestamp معکوس + ۱۴ کاراکتر base62، دقیقاً مطابق الگوریتم CLI نسخهٔ ۲؛ چرخش session در هر retry و fallback |
| نبود ابزار `read` / `shell` یا اسکیمای نادرست | تزریق تعریف دقیق `read` و `shell` با `strict:false`؛ اگر ابزار کلاینت هم‌نام ولی با اسکیمای متفاوت باشد به `read_client` / `shell_client` alias می‌شود و در پاسخ نام اصلی برمی‌گردد |
| نبود بلوک `<env>` یا placeholder | افزودن جملهٔ placeholder ابزارها و بلوک `<env>` با `Working directory:` به ابتدای پیام system |
| `stream:false` مستقیم | همیشه upstream را با `stream:true` و `stream_options.include_usage` می‌فرستد و برای کلاینت non-stream پاسخ SSE را به JSON کامل تبدیل می‌کند |
| gzip بودن بدنه یا فیلدهای اضافه | بدنه **JSON خام** بدون فشرده‌سازی و با ترتیب فیلدهای کلاینت رسمی: `model`، `messages`، `tools`، `stream`، `stream_options`، `max_completion_tokens`، `store:false` |
| بودجهٔ توکن کم برای مدل‌های استدلالی | `max_completion_tokens` مؤثر = `max(درخواست کلاینت, 1024) + 4096` و محدود به سقف `limit.output` مدل؛ مثلاً برای DeepSeek با درخواست ۳۲ توکنی می‌شود ۵۱۲۰ که جا برای فکر کردن و جواب دارد |
| مسیر IPv6 ناسالم | `dns.setDefaultResultOrder("ipv4first")` تا درخواست‌ها اول از IPv4 بروند (IPv6 به‌عنوان fallback حفظ می‌شود) |
| ارسال پشت‌سرهم یا هم‌زمان زیاد | RequestPacer با سقف هم‌زمانی (پیش‌فرض ۲) و فاصلهٔ زمانی حداقل (پیش‌فرض ۲۰۰ms) بین شروع درخواست‌ها |
| 429 و هدر `Retry-After` | عقب‌نشینی نمایی (۸۰۰ms، ۱۶۰۰ms، ...) + احترام به `Retry-After`، توقف مشترک pacer برای بقیهٔ درخواست‌ها، چرخش session و تلاش مجدد |
| سهمیهٔ یک مدل | در صورت ادامهٔ 429 روی DeepSeek، سوییچ خودکار به مدل‌های رایگان دیگر به ترتیب `big-pickle`، `mimo-v2.6-flash-free`، `flint-v1.1-free`، `hy4-flash-free`، `muse-ember-1.1-free`، `nemotron-3.5-lightning-free`، `nemotron-3.5-super-vl-free`، `iceman-free`؛ هدر پاسخ `X-FreeOC-Model` مدل جایگزین را نشان می‌دهد |
| عدم تطابق `reasoning_effort` با مدل جایگزین | اگر مدل مقصد آن سطح effort را نداشته باشد، `reasoning_effort` حذف می‌شود تا درخواست fallback رد نشود |

### اثبات عملی این ادعاها

اسکریپت `scripts/selftest.mjs` بدون تماس با اینترنت یک upstream جعلی بالا می‌آورد و دقیقاً بررسی می‌کند که:

- بدنهٔ ارسالی شامل `reasoning_effort: "max"`، `stream: true`، `store: false`، `max_completion_tokens: 5120` و ابزارهای `read` و `shell` با `strict: false` است.
- هدرها کامل‌اند و session id الگوی معتبر دارد.
- پاسخ 429 باعث backoff و session جدید می‌شود و درخواست بعدی موفق می‌شود.
- اگر DeepSeek هم‌چنان 429 بدهد، fallback به `big-pickle` انجام می‌شود، `reasoning_effort` نامعتبر حذف می‌شود و session عوض می‌شود.
- چهار درخواست هم‌زمان با سقف هم‌زمانی ۲ و فاصلهٔ ۴۰ms بدون deadlock کامل می‌شوند و سقف رعایت می‌شود.
- صفحهٔ انگلیسی `/` درست رندر می‌شود.

اجرا:

```bash
bun scripts/selftest.mjs
```

خروجی مورد انتظار: `ALL OFFLINE SELF-TESTS PASSED`.

---

## ۴. صفحهٔ وضعیت، APIها و شاخص‌های سلامت

### `GET /` — صفحهٔ وضعیت انگلیسی

در مرورگر `http://127.0.0.1:20129/` را باز کنید. صفحه هر ۵ ثانیه `/health` را poll می‌کند و نشان می‌دهد:

- وضعیت گیت بالادست (Healthy / Rate limited / Egress flagged / Error / Waiting)
- تعداد کل درخواست‌ها، کامل‌شده، ناموفق، retryهای session، تعداد fallback و تعداد مدل‌های فعال
- تنظیمات فعلی: آدرس listen، upstream، catalog source، مدل پیش‌فرض و effort، pacing، وضعیت fallback
- جدول کامل ۹ مدل با variantها، limit، modality، package و تاریخ انتشار
- آخرین خطای upstream (status، type، message، log id) در صورت وجود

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
  "gate": {
    "status": "open",
    "lastSuccessAt": "2026-12-26T12:14:11.518Z",
    "lastError": null
  },
  "config": {
    "maxConcurrency": 2,
    "minIntervalMs": 200,
    "maxAttempts": 3,
    "fallbackEnabled": true,
    "fallbackModels": ["big-pickle", "..."]
  }
}
```

معنی `gate.status`:

| مقدار | معنی | کار درست |
|---|---|---|
| `unknown` | هنوز درخواستی به upstream نرفته | یک پیام تستی بفرستید یا `verify.mjs` را اجرا کنید |
| `open` | آخرین درخواست موفق بوده | عادی |
| `throttled` | آخرین خطا 429/403/426 بوده؛ گیت‌وی در حال backoff/چرخش session/fallback است | صبر کنید؛ `/health` را ببینید؛ در صورت ادامه pacing را ملایم‌تر کنید |
| `blocked` | پیام upstream شامل abuse/ip-throttle بوده (سطح IP) | چند دقیقه صبر کنید؛ این مورد با تغییر session حل نمی‌شود |
| `error` | خطای شبکه/5xx/سایر | `lastError` و لاگ سرویس را ببینید |

### `GET /v1/models`

لیست ۹ مدل فعال را با **متادیتای کامل** برمی‌گرداند: `name`، `description`، `family`، `reasoning`، `reasoning_options`، `tool_call`، `limit`، `modalities`، `cost`، `release_date`، `canonical_model_id` و همچنین فیلدهای کمکی `package` (پکیج OpenCode) و `variants` (variantهای دقیق انتخابگر).

### `POST /v1/chat/completions`

هم حالت `stream:true` و هم `stream:false` و هم `tools` را پشتیبانی می‌کند. اگر fallback فعال شده باشد، هدر پاسخ `X-FreeOC-Model: <model>` مدل واقعی پاسخ‌دهنده را نشان می‌دهد.

---

## ۵. دفترچهٔ عملیاتی روزمره

### بررسی سلامت در یک نگاه

```bash
# سرویس
systemctl --user status free-oc-gateway --no-pager

# سلامت و آمار
curl -s http://127.0.0.1:20129/health | jq '{status, runtime, modelsSource, stats, gate, config}'

# لیست مدل‌ها و variantها
curl -s http://127.0.0.1:20129/v1/models | jq '.data[] | {id, name, package, variants: [.variants[].id]}'

# پورت در حال گوش دادن (باید فقط 127.0.0.1 باشد)
ss -ltnp | grep 20129
```

### تست دستی سریع مدل پیش‌فرض با `max`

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

تست stream:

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

### اجرای تست‌های کامل

```bash
# تست آفلاین منطق ضد-محدودیت (بدون اینترنت)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ نصب: سلامت، صفحه، /v1/models، متادیتا، چت non-stream و stream با max، کانفیگ OpenCode
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs
```

### لاگ سرویس

```bash
journalctl --user -u free-oc-gateway -n 100 --no-pager
journalctl --user -u free-oc-gateway -f
```

برای لاگ تشخیصی دقیق درخواست‌ها (بدون چاپ کلید؛ فقط خلاصهٔ درخواست):

```bash
systemctl --user edit free-oc-gateway.service
```

و در فایل بازشده:

```ini
[Service]
Environment=FREE_OC_DEBUG=1
```

سپس:

```bash
systemctl --user daemon-reload && systemctl --user restart free-oc-gateway
journalctl --user -u free-oc-gateway -f
```

`FREE_OC_DEBUG_FULL=1` کل بدنهٔ درخواست کلاینت را هم لاگ می‌کند؛ فقط موقت و در صورت نیاز استفاده کنید.

### بررسی کانفیگ OpenCode و اینکه مدل‌ها واقعاً دیده می‌شوند

```bash
# مدل پیش‌فرض و مدل‌های تعریف‌شده
jq '{model, disabled_providers, models: (.providers["free-oc"].models | keys)}' \
  ~/.config/opencode/opencode.json
```

خروجی باید `model` را `free-oc/deepseek-v4.1-flash-free#max` نشان دهد و هر ۹ مدل در لیست باشند.

برای اطمینان از اینکه خود OpenCode نسخهٔ ۲ این کانفیگ را درست بارگذاری می‌کند، می‌توانید یک سرور ایزولهٔ موقت روی پورت دیگر بالا بیاورید:

```bash
rm -rf /tmp/oc-check && mkdir -p /tmp/oc-check/opencode /tmp/oc-check-state /tmp/oc-check-cache /tmp/oc-check-data
cp ~/.config/opencode/opencode.json /tmp/oc-check/opencode/opencode.json
XDG_CONFIG_HOME=/tmp/oc-check XDG_STATE_HOME=/tmp/oc-check-state XDG_CACHE_HOME=/tmp/oc-check-cache XDG_DATA_HOME=/tmp/oc-check-data \
  opencode serve --hostname 127.0.0.1 --port 4103 > /tmp/oc-check.log 2>&1 &
# رمز خروجی لاگ را بردارید:
#   PW=$(sed -n 's/^server password //p' /tmp/oc-check.log)
#   curl -s -u "opencode:$PW" 'http://127.0.0.1:4103/api/model?directory=/home/nariman/projects/bypass' | jq '.data[] | {providerID, id, name, package, variants: [.variants[].id]}'
```

اگر در OpenCode Desktop مدل‌ها را نمی‌بینید، اول مطمئن شوید **OpenCode را کامل بسته و دوباره باز کرده‌اید**؛ نسخه‌ای که قبل از تغییر کانفیگ اجرا شده باشد لیست قدیمی را نگه می‌دارد.

---

## ۶. تنظیمات قابل تغییر (Environment Variables)

همه از طریق env یا `systemctl --user edit free-oc-gateway.service` قابل تنظیم‌اند:

| متغیر | پیش‌فرض | توضیح |
|---|---|---|
| `FREE_OC_HOST` | `127.0.0.1` | آدرس listen؛ برای امنیت روی loopback نگه دارید |
| `FREE_OC_PORT` | `20129` | پورت محلی |
| `FREE_OC_UPSTREAM_BASE` | `https://opencode.ai/inference/openai/v1` | آدرس upstream |
| `FREE_OC_CATALOG_URL` | `https://models.opencode.ai/api.json` | منبع کشف مدل‌ها |
| `FREE_OC_DISABLE_DISCOVERY` | `0` | اگر `1` شود، فقط کاتالوگ داخلی استفاده می‌شود |
| `FREE_OC_MAX_CONCURRENCY` | `2` | حداکثر درخواست هم‌زمان به upstream (۱ تا ۱۶) |
| `FREE_OC_MIN_INTERVAL_MS` | `200` | حداقل فاصلهٔ شروع درخواست‌ها به میلی‌ثانیه (۰ تا ۵۰۰۰) |
| `FREE_OC_MAX_ATTEMPTS` | `3` | تعداد تلاش برای مدل اصلی قبل از fallback (۱ تا ۶) |
| `FREE_OC_DISABLE_FALLBACK` | `0` | اگر `1` شود fallback غیرفعال می‌شود |
| `FREE_OC_FALLBACK_MODELS` | لیست ۸ مدل | لیست comma-separated مدل‌های جایگزین به ترتیب اولویت |
| `FREE_OC_DEBUG` | `0` | لاگ خلاصهٔ درخواست‌ها |
| `FREE_OC_DEBUG_FULL` | `0` | لاگ کامل بدنهٔ درخواست کلاینت (با احتیاط) |

مثال تنظیم ملایم‌تر برای دور ماندن بیشتر از محدودیت:

```ini
[Service]
Environment=FREE_OC_MIN_INTERVAL_MS=350
Environment=FREE_OC_MAX_CONCURRENCY=1
Environment=FREE_OC_MAX_ATTEMPTS=4
```

بعد از تغییر:

```bash
systemctl --user daemon-reload
systemctl --user restart free-oc-gateway
```

---

## ۷. عیب‌یابی گام‌به‌گام

### الف) `429 FreeUsageLimitError` یا `gate.status = throttled`

1. `/health` را ببینید: `gate.lastError`، `stats.retries` و `stats.fallbacks` را بخوانید.
2. اگر `retries` بالا رفت ولی `completed` هم بالا رفت، یعنی سیستم دارد خودش recover می‌کند.
3. اگر `fallbacks` بالا رفت و پاسخ‌ها با `X-FreeOC-Model` مدل دیگری را نشان می‌دهند، یعنی DeepSeek موقتاً محدود شده و سیستم روی مدل دیگر کار می‌کند.
4. اگر همهٔ مدل‌ها 429 می‌دهند:
   - `FREE_OC_MIN_INTERVAL_MS` را بیشتر کنید (مثلاً ۴۰۰ یا ۶۰۰) و `FREE_OC_MAX_CONCURRENCY=1` بگذارید.
   - چند دقیقه صبر کنید؛ این معمولاً سهمیهٔ موقت سمت سرور است.
5. اگر `gate.status = blocked` و در پیام `abusive traffic` یا `detect abuse` هست، این محدودیت سطح IP است. گیت‌وی با تغییر session یا مدل نمی‌تواند آن را دور بزند؛ باید تا رفع محدودیت صبر کنید یا مسیر شبکه/خروجی دیگری (که در این پروژه پیش‌فرض نیست) استفاده کنید.

### ب) در انتخابگر OpenCode مدل‌ها دیده نمی‌شوند یا خالی است

```bash
# ۱) وجود ۹ مدل در کانفیگ
jq '.providers["free-oc"].models | keys' ~/.config/opencode/opencode.json

# ۲) سالم بودن گیت‌وی و /v1/models
curl -s http://127.0.0.1:20129/v1/models | jq '.data | length'

# ۳) در صورت نیاز اجرای دوبارهٔ کانفیگ (بکاپ خودکار می‌گیرد)
~/.bun/bin/bun ~/.local/share/free-oc/scripts/configure-opencode.mjs ~/.config/opencode/opencode.json
```

سپس OpenCode را **کامل ری‌استارت** کنید. اگر باز هم خالی بود، با روش سرور ایزوله در بخش ۵ بررسی کنید که OpenCode کانفیگ را می‌خواند یا نه.

### ج) دوبار دیده شدن مدل‌های رایگان یا دیده شدن provider قدیمی

- در کانفیگ باید `disabled_providers` شامل `"opencode"` باشد.
- نباید provider دیگری با `baseURL` لوکال در `provider` یا `providers` باقی مانده باشد. اسکریپت `configure-opencode.mjs` این پاک‌سازی را انجام می‌دهد.
- برای اطمینان:

```bash
jq '{disabled_providers, providers: (.providers | keys), legacy: (.provider // null)}' ~/.config/opencode/opencode.json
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
```

- اگر پورت توسط سرویس دیگری اشغال است، یا آن را متوقف کنید یا با `FREE_OC_PORT=20130 bash install.sh` پورت دیگری بدهید (و `baseURL` کانفیگ هم خودکار همان می‌شود).
- اگر خطای `config` دارید، لاگ را بخوانید؛ معمولاً مشکل JSON نامعتبر است که با بکاپ قابل برگشت است.

### و) مطمئن نیستید `reasoning_effort: max` واقعاً ارسال می‌شود

1. `bun scripts/selftest.mjs` باید PASS بدهد (این تست بدنهٔ upstream را با `reasoning_effort: "max"` بررسی می‌کند).
2. در کانفیگ OpenCode مقدار `model` باید `free-oc/deepseek-v4.1-flash-free#max` باشد.
3. در سرور ایزوله، `/api/config` باید `model.variant = "max"` را نشان دهد.
4. در `/api/model` برای DeepSeek باید variantهای `["low","high","max"]` دیده شوند.

### ز) نیاز به تست بدون آسیب به سرویس زنده

`selftest.mjs` یک upstream جعلی روی پورت موقت و یک گیت‌وی موقت روی پورت تصادفی می‌سازد و به سرویس `20129` یا OpenCode دست نمی‌زند. `verify.mjs` به سرویس زنده درخواست واقعی می‌فرستد.

---

## ۸. مدیریت سرویس، آپدیت و حذف کامل

### آپدیت بعد از تغییر کد مخزن

```bash
bash install.sh
```

نصب دوباره فایل‌ها را جایگزین می‌کند، کانفیگ را با بکاپ به‌روز می‌کند و verify را اجرا می‌کند.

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
rm -rf ~/.local/share/free-oc
# اختیاری: برگرداندن کانفیگ OpenCode از بکاپ
# cp ~/backups/free-oc/<backup>.bak ~/.config/opencode/opencode.json
```

---

## ۹. محدودیت‌های واقعی و انتظارات درست

- **سهمیهٔ سمت سرور قابل حذف نیست.** این سیستم فقط شکل درخواست را درست می‌کند و رفتار شبکه‌ای را مهربان نگه می‌دارد؛ اگر OpenCode برای یک IP یا مدل ظرفیت تمام شده باشد، ممکن است باز هم 429 ببینید.
- **fallback یعنی تغییر مدل.** وقتی DeepSeek محدود است، پاسخ ممکن است از `big-pickle` یا مدل دیگری بیاید. هدر `X-FreeOC-Model` این را شفاف نشان می‌دهد. اگر نمی‌خواهید این اتفاق بیفتد، `FREE_OC_DISABLE_FALLBACK=1` بگذارید.
- **fallback روی stream بعد از شروع پاسخ ممکن نیست.** تلاش مجدد و fallback قبل از ارسال هدرهای پاسخ انجام می‌شوند؛ اگر اتصال stream وسط کار قطع شود، کلاینت باید دوباره درخواست بدهد.
- **بدون VPS، بدون تونل و بدون کلید.** همه‌چیز روی `127.0.0.1` اجرا می‌شود و کلید خصوصی‌ای در کار نیست؛ `apiKey` فقط رشتهٔ `public` است.
- **داده‌های مدل‌ها دو منبع دارند:** کاتالوگ زندهٔ `models.opencode.ai/api.json` که با لیست مدل‌های upstream هم‌مقاطع می‌شود، و `gateway/fallback-catalog.json` برای زمانی که اینترنت/کاتالوگ در دسترس نیست. اگر مدلی از upstream حذف شود، در کشف زنده حذف می‌شود.

---

## ۱۰. خلاصهٔ دستورهای پرکاربرد

```bash
# نصب / به‌روزرسانی کامل
bash install.sh

# وضعیت سرویس
systemctl --user status free-oc-gateway

# صفحهٔ وضعیت انگلیسی
# http://127.0.0.1:20129/

# سلامت JSON
curl -s http://127.0.0.1:20129/health | jq .

# تست آفلاین ضد-تحریم
~/.bun/bin/bun ~/.local/share/free-oc/scripts/selftest.mjs

# تست زندهٔ کامل
~/.bun/bin/bun ~/.local/share/free-oc/scripts/verify.mjs

# لاگ زنده
journalctl --user -u free-oc-gateway -f
```
