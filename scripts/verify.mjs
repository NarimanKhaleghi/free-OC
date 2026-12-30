#!/usr/bin/env bun
// End-to-end verification for the local Free OC gateway and OpenCode config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = process.env.HOME || os.homedir();
const host = process.env.FREE_OC_HOST || "127.0.0.1";
const port = process.env.FREE_OC_PORT || "20129";
const authority = `${host.includes(":") ? `[${host}]` : host}:${port}`;
const baseURL = `http://${authority}`;
const model = process.env.FREE_OC_MODEL_ID || "deepseek-v4.1-flash-free";
const preferredVariant = "max";
const configDir = process.env.XDG_CONFIG_HOME
  ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
  : path.join(HOME, ".config", "opencode");
const configFile = path.join(configDir, "opencode.json");

const failures = [];
let upstreamLimited = 0;
const ok = (msg) => console.log(`  PASS  ${msg}`);
const skip = (msg) => console.log(`  SKIP  ${msg}`);
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL  ${msg}`);
};

function hasSecretLeak(value) {
  if (Array.isArray(value)) return value.some(hasSecretLeak);
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key.toLowerCase() === "localaddress" || key.toLowerCase() === "proxyurl") return true;
      if (hasSecretLeak(item)) return true;
    }
    return false;
  }
  return typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(value);
}

function isUpstreamEnforcement(r) {
  const category = String(r.res.headers.get("x-freeoc-category") || "").toUpperCase();
  const gate = String(r.res.headers.get("x-freeoc-gate") || "").toLowerCase();
  return (
    (r.res.status === 429 || r.res.status === 403) &&
    (["QUOTA", "RATE_LIMIT", "REGION_BLOCKED", "IP_ABUSE"].includes(category) ||
      ["quota", "rate-limit", "region-blocked", "ip-abuse"].includes(gate))
  );
}

function noteUpstreamLimit(label, r) {
  upstreamLimited += 1;
  const category = r.res.headers.get("x-freeoc-category") || r.res.headers.get("x-freeoc-gate") || "upstream";
  const retry = r.res.headers.get("retry-after");
  skip(`${label}: upstream enforced ${category} (HTTP ${r.res.status}${retry ? `, Retry-After ${retry}s` : ""})`);
}

async function request(url, options = {}, timeoutMs = 70000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, text, json };
}

function sameArray(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isLocalURL(url) {
  return typeof url === "string" && /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url);
}

function providerURL(entry) {
  return entry && typeof entry === "object"
    ? entry.options?.baseURL || entry.settings?.baseURL || null
    : null;
}

console.log("== Free OC verification ==");

let health = null;
try {
  const r = await request(`${baseURL}/health`, {}, 8000);
  health = r.json;
  if (r.res.status === 200 && health?.status === "ok" && health?.provider === "free-oc-gateway") {
    ok(`gateway health: ok (runtime ${health.runtime}, version ${health.version})`);
  } else {
    fail(`health check failed (HTTP ${r.res.status}, provider=${health?.provider})`);
  }
  if (String(health?.runtime || "").startsWith("bun/")) {
    ok(`runtime is Bun (${health.runtime})`);
  } else {
    fail(`gateway is not running on Bun: runtime=${health?.runtime}`);
  }
  if (Number(health?.config?.maxConcurrency) >= 1 && Number(health?.config?.minIntervalMs) >= 0) {
    ok(`anti-429 pacing configured: max ${health.config.maxConcurrency} concurrent, ${health.config.minIntervalMs} ms spacing, ${health.config.maxAttempts} attempts, ${health.config.inlineRetryMs} ms inline probe window`);
  } else {
    fail(`pacing config missing in /health: ${JSON.stringify(health?.config || null)}`);
  }
  if (typeof health?.config?.rotateSessionPerRequest === "boolean") {
    ok(`session rotation per request is ${health.config.rotateSessionPerRequest ? "enabled (fresh session per request/retry)" : "disabled (retry only)"}`);
  } else {
    fail(`rotateSessionPerRequest missing in /health: ${JSON.stringify(health?.config || null)}`);
  }
  const lanes = Array.isArray(health?.egress?.lanes) ? health.egress.lanes : [];
  const laneSecretsLeaked = hasSecretLeak(health?.egress?.lanes || []);
  if (
    lanes.length >= 1 &&
    lanes.every((lane) => typeof lane?.id === "string" && typeof lane?.kind === "string") &&
    !laneSecretsLeaked &&
    typeof health?.egress?.quota?.activeCount === "number"
  ) {
    ok(`egress lanes detected: ${lanes.map((l) => l.id).join(", ")} (last ${health.egress.lastLaneId || "none"})`);
  } else {
    fail(`egress lane summary invalid or leaked secrets in /health: ${JSON.stringify(health?.egress || null).slice(0, 300)}`);
  }
  const fp = health?.fingerprint;
  if (fp && typeof fp === "object" && Number(fp.toolCount) > 0 && typeof fp.userAgent === "string") {
    ok(`fingerprint subsystem: ${fp.toolCount} tools, UA ${fp.userAgent}, snapshot ${fp.exists ? `captured ${fp.capturedAt}` : "pending/bundled"}`);
  } else {
    fail(`fingerprint summary missing in /health: ${JSON.stringify(fp || null)}`);
  }
  const s = health?.stats || {};
  if (
    ["sessionRotations", "laneRotations", "circuitSkips"].every((k) => typeof s[k] === "number")
  ) {
    ok(`rotation stats exposed: sessionRotations=${s.sessionRotations}, laneRotations=${s.laneRotations}, circuitSkips=${s.circuitSkips}, retries=${s.retries}, fallbacks=${s.fallbacks}`);
  } else {
    fail(`rotation stats missing in /health: ${JSON.stringify(s)}`);
  }
  if (typeof health?.config?.autoSyncConfig === "boolean") {
    ok(`OpenCode config auto-sync is ${health.config.autoSyncConfig ? "enabled (startup + hourly discovery)" : "disabled"}`);
  } else {
    fail(`autoSyncConfig missing in /health: ${JSON.stringify(health?.config || null)}`);
  }
  if (health?.usage?.totals && typeof health.usage.totals.totalTokens === "number" && typeof health.usage.since === "string") {
    ok(`/health exposes usage summary (${health.usage.totals.requests} responses, ${health.usage.totals.totalTokens} tokens since ${health.usage.since})`);
  } else {
    fail(`usage summary missing in /health: ${JSON.stringify(health?.usage || null)}`);
  }
  const gate = health?.gate?.status;
  if (gate === "open" || gate === "unknown") {
    ok(`upstream gate status: ${gate}`);
  } else {
    fail(`upstream gate status: ${gate} (${JSON.stringify(health?.gate?.lastError || null)})`);
  }
} catch (err) {
  fail(`gateway is not reachable at ${baseURL}: ${err.message}`);
  console.error("\nStart it with: systemctl --user start free-oc-gateway");
  process.exit(1);
}

// English status page at /.
try {
  const r = await request(`${baseURL}/`, { headers: { Accept: "text/html" } }, 8000);
  const html = r.text || "";
  if (
    r.res.status === 200 &&
    r.res.headers.get("content-type")?.includes("text/html") &&
    /<html[^>]*lang="en"/i.test(html) &&
    html.includes("Free OC Gateway") &&
    html.includes("DeepSeek V4.1 Flash 1214 Free") &&
    html.includes("Model catalog") &&
    html.includes("Gateway configuration") &&
    html.includes("Token usage") &&
    html.includes("Usage by model") &&
    html.includes("Egress lanes") &&
    html.includes("Session rotations") &&
    html.includes("Lane rotations")
  ) {
    ok("English status page at / is served with live model catalog, egress lanes, rotation stats and token usage chart");
  } else {
    fail(`status page check failed (HTTP ${r.res.status}, content-type=${r.res.headers.get("content-type")})`);
  }
} catch (err) {
  fail(`status page error: ${err.message}`);
}

// Models endpoint: full metadata + OpenCode package + reasoning variants.
let liveModels = [];
try {
  let r = await request(`${baseURL}/v1/models`, { headers: { Authorization: "Bearer public" } }, 15000);
  if (r.res.status === 429 || (r.json?.data || []).length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    r = await request(`${baseURL}/v1/models`, { headers: { Authorization: "Bearer public" } }, 15000);
  }
  liveModels = Array.isArray(r.json?.data) ? r.json.data : [];
  const ids = liveModels.map((m) => m?.id).filter(Boolean);
  if (r.res.status === 200 && ids.includes(model) && ids.length === 9) {
    ok(`/v1/models lists ${ids.length} active free models including ${model}`);
  } else {
    fail(`/v1/models expected 9 models including ${model} (HTTP ${r.res.status}, ids=${ids.join(",")})`);
  }

  const ds = liveModels.find((m) => m.id === model);
  const dsVariants = (ds?.variants || []).map((v) => v.id);
  if (
    ds &&
    ds.name === "DeepSeek V4.1 Flash 1214 Free" &&
    ds.family === "deepseek-flash-free" &&
    ds.reasoning === true &&
    ds.tool_call === true &&
    ds.attachment === true &&
    ds.limit?.context === 200000 &&
    ds.limit?.output === 32000 &&
    sameArray(ds.modalities?.input, ["text", "image"]) &&
    ds.cost?.input === 0 &&
    ds.cost?.output === 0 &&
    ds.package === "@opencode/ai/providers/openai-compatible" &&
    sameArray(dsVariants, ["low", "high", "max"])
  ) {
    ok(`DeepSeek metadata is complete and exact (200k ctx / 32k out, variants ${dsVariants.join("/")})`);
  } else {
    fail(`DeepSeek metadata mismatch: ${JSON.stringify({ name: ds?.name, limit: ds?.limit, variants: dsVariants, package: ds?.package })}`);
  }

  const muse = liveModels.find((m) => m.id === "muse-ember-1.1-free");
  const museVariants = (muse?.variants || []).map((v) => v.id);
  if (
    muse &&
    muse.package === "@opencode/ai/providers/openai/responses" &&
    sameArray(museVariants, ["minimal", "low", "medium", "high", "xhigh", "max"])
  ) {
    ok(`Muse Ember uses the Responses package with variants ${museVariants.join("/")}`);
  } else {
    fail(`Muse Ember metadata mismatch: ${JSON.stringify({ package: muse?.package, variants: museVariants })}`);
  }

  const incomplete = liveModels.filter(
    (m) =>
      !m.id ||
      !m.name ||
      !m.description ||
      !m.limit?.context ||
      !m.limit?.output ||
      !Array.isArray(m.modalities?.input) ||
      !Array.isArray(m.modalities?.output) ||
      typeof m.package !== "string" ||
      !Array.isArray(m.variants)
  );
  if (incomplete.length === 0) {
    ok("all models expose complete metadata, package and variants");
  } else {
    fail(`incomplete model entries: ${incomplete.map((m) => m.id).join(",")}`);
  }
} catch (err) {
  fail(`/v1/models error: ${err.message}`);
}

// Non-stream request with DeepSeek max effort: exercises forced upstream SSE,
// non-stream aggregation, and reasoning_effort passthrough.
try {
  const r = await request(`${baseURL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with exactly: FREE_OK" }],
      stream: false,
      max_tokens: 64,
      reasoning_effort: preferredVariant,
    }),
  });
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  if (
    r.res.status === 200 &&
    r.res.headers.get("content-type")?.includes("application/json") &&
    String(content).includes("FREE_OK")
  ) {
    ok(`non-stream chat completion at reasoning_effort=${preferredVariant}: 200 (${JSON.stringify(content).slice(0, 80)})`);
  } else if (isUpstreamEnforcement(r)) {
    noteUpstreamLimit("non-stream chat", r);
  } else {
    fail(`non-stream chat failed: HTTP ${r.res.status} ${r.text.slice(0, 300)}`);
    try {
      const h = await request(`${baseURL}/health`, {}, 5000);
      console.log("        health:", JSON.stringify({ gate: h.json?.gate || null }));
    } catch {}
  }
} catch (err) {
  fail(`non-stream chat error: ${err.message}`);
}

// Streaming request with a client read tool and max effort.
try {
  const readTool = {
    type: "function",
    function: {
      name: "read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  };
  const res = await fetch(`${baseURL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: "Reply with exactly: STREAM_OK" }],
      tools: [readTool],
      stream: true,
      max_tokens: 64,
      reasoning_effort: preferredVariant,
    }),
    signal: AbortSignal.timeout(70000),
  });
  const text = await res.text();
  const chunks = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => line.slice(6).trim())
    .filter((data) => data && data !== "[DONE]");
  let content = "";
  for (const chunk of chunks) {
    try {
      const json = JSON.parse(chunk);
      const delta = json?.choices?.[0]?.delta?.content;
      if (typeof delta === "string") content += delta;
    } catch {}
  }
  if (
    res.status === 200 &&
    res.headers.get("content-type")?.includes("text/event-stream") &&
    chunks.length > 0 &&
    content.includes("STREAM_OK") &&
    text.includes("data: [DONE]")
  ) {
    ok(`stream chat with read tool at reasoning_effort=${preferredVariant}: 200 (${chunks.length} chunks, content ${JSON.stringify(content)})`);
  } else {
    const category = String(res.headers.get("x-freeoc-category") || "").toUpperCase();
    const gate = String(res.headers.get("x-freeoc-gate") || "").toLowerCase();
    if ((res.status === 429 || res.status === 403) && (["QUOTA", "RATE_LIMIT", "REGION_BLOCKED", "IP_ABUSE"].includes(category) || ["quota", "rate-limit", "region-blocked", "ip-abuse"].includes(gate))) {
      noteUpstreamLimit("stream chat", { res });
    } else {
      fail(`stream chat failed: HTTP ${res.status}, chunks=${chunks.length}, content=${JSON.stringify(content)}`);
    }
  }
} catch (err) {
  fail(`stream chat error: ${err.message}`);
}

// Responses API adapter: live non-stream round trip through upstream /responses.
try {
  const r = await request(`${baseURL}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model,
      input: "Reply with exactly: RESP_OK",
      stream: false,
      max_output_tokens: 64,
      reasoning: { effort: preferredVariant },
    }),
  });
  const textOut = (r.json?.output || [])
    .flatMap((item) => item?.content || [])
    .map((part) => part?.text || "")
    .join("");
  if (
    r.res.status === 200 &&
    r.res.headers.get("content-type")?.includes("application/json") &&
    r.json?.object === "response" &&
    r.json?.status === "completed" &&
    String(textOut).includes("RESP_OK")
  ) {
    ok(`Responses API non-stream adapter: 200 (model ${r.res.headers.get("x-freeoc-model") || model}, text ${JSON.stringify(textOut).slice(0, 80)})`);
  } else if (isUpstreamEnforcement(r)) {
    noteUpstreamLimit("Responses API adapter", r);
  } else {
    fail(`Responses API adapter failed: HTTP ${r.res.status} ${r.text.slice(0, 300)}`);
  }
} catch (err) {
  fail(`Responses API adapter error: ${err.message}`);
}

// Anthropic Messages compatibility adapter: live non-stream round trip + local count_tokens.
try {
  const r = await request(`${baseURL}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": "public", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 64,
      system: "Be terse.",
      messages: [{ role: "user", content: "Reply with exactly: ANTHROPIC_OK" }],
      stream: false,
    }),
  });
  const textOut = (r.json?.content || [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text || "")
    .join("");
  if (
    r.res.status === 200 &&
    r.json?.type === "message" &&
    r.json?.role === "assistant" &&
    String(textOut).includes("ANTHROPIC_OK") &&
    typeof r.json?.usage?.input_tokens === "number"
  ) {
    ok(`Anthropic Messages adapter: 200 (model ${r.res.headers.get("x-freeoc-model") || model}, text ${JSON.stringify(textOut).slice(0, 80)})`);
  } else if (isUpstreamEnforcement(r)) {
    noteUpstreamLimit("Anthropic Messages adapter", r);
  } else {
    fail(`Anthropic Messages adapter failed: HTTP ${r.res.status} ${r.text.slice(0, 300)}`);
  }
  const beforeStats = (await request(`${baseURL}/health`, {}, 5000)).json?.stats?.requests;
  const ct = await request(`${baseURL}/v1/messages/count_tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Count tokens locally." }] }),
  });
  const afterStats = (await request(`${baseURL}/health`, {}, 5000)).json?.stats?.requests;
  if (
    ct.res.status === 200 &&
    Number(ct.json?.input_tokens) > 0 &&
    ct.res.headers.get("x-freeoc-token-estimate") === "chars/4" &&
    beforeStats === afterStats
  ) {
    ok(`Anthropic count_tokens is local only (${ct.json.input_tokens} estimated tokens, no upstream request)`);
  } else {
    fail(`Anthropic count_tokens mismatch: HTTP ${ct.res.status} body=${ct.text.slice(0, 160)} before=${beforeStats} after=${afterStats}`);
  }
} catch (err) {
  fail(`Anthropic adapter error: ${err.message}`);
}

// Persistent quota/circuit-breaker endpoint and non-leaking lane metadata.
try {
  const r = await request(`${baseURL}/quota`, {}, 8000);
  const q = r.json || {};
  const badLane = (q.lanes || []).find((lane) => "localAddress" in lane || "proxyUrl" in lane || /@/.test(String(lane.label)));
  if (
    r.res.status === 200 &&
    q.object === "quota" &&
    Array.isArray(q.lanes) &&
    q.lanes.length >= 1 &&
    typeof q.summary?.activeCount === "number" &&
    typeof q.summary?.laneBlockCount === "number" &&
    !badLane &&
    (q.summary.activeCount === 0 || (Array.isArray(q.summary.cooldowns) && q.summary.cooldowns.length === q.summary.activeCount))
  ) {
    ok(`quota ledger endpoint OK: ${q.summary.activeCount} active cooldown(s), ${q.summary.laneBlockCount} lane block(s), next ${q.summary.nextAvailableAt || "none"}`);
  } else {
    fail(`quota endpoint mismatch: HTTP ${r.res.status} body=${r.text.slice(0, 240)}`);
  }
} catch (err) {
  fail(`/quota error: ${err.message}`);
}

// Persistent token usage endpoint: exact per-model accounting from upstream usage.
try {
  const r = await request(`${baseURL}/usage`, {}, 8000);
  const usage = r.json || {};
  const total = usage.totals || {};
  const modelUsage = usage.models?.[model] || {};
  const modelTotals = Object.values(usage.models || {});
  const summedTokens = modelTotals.reduce((sum, m) => sum + Number(m?.totalTokens || 0), 0);
  const summedMissing = modelTotals.reduce((sum, m) => sum + Number(m?.missingUsage || 0), 0);
  const rV1 = await request(`${baseURL}/v1/usage`, {}, 8000);
  const usageV1 = rV1.json || {};
  const activeIds = (usage.activeModels || []).map((m) => m.id).sort();
  const liveIds = liveModels.map((m) => m.id).sort();
  const precise =
    Number(total.totalTokens) === summedTokens &&
    Number(total.missingUsage) === summedMissing &&
    Number(total.promptTokens) + Number(total.completionTokens) === Number(total.totalTokens) &&
    Number(total.cachedTokens) <= Number(total.promptTokens) &&
    Number(total.reasoningTokens) <= Number(total.completionTokens) &&
    sameArray(activeIds, liveIds);
  const liveActivityOk =
    upstreamLimited > 0
      ? Number(total.requests) >= 0 && Number(modelUsage.requests || 0) >= 0
      : Number(total.requests) >= 2 &&
        Number(modelUsage.requests) >= 1 &&
        Number(total.totalTokens) > 0 &&
        Number(modelUsage.totalTokens) > 0;
  if (
    r.res.status === 200 &&
    usage.object === "usage" &&
    liveActivityOk &&
    typeof usage.filePath === "string" &&
    usage.filePath.endsWith("usage.json") &&
    precise &&
    rV1.res.status === 200 &&
    usageV1.totals?.totalTokens === total.totalTokens &&
    usageV1.models?.[model]?.requests === modelUsage.requests
  ) {
    ok(
      `token usage tracked exactly: ${total.totalTokens} tokens, ${total.requests} responses, ` +
        `${modelUsage.totalTokens} tokens for ${model} (prompt/cached/completion/reasoning); /v1/usage matches` +
        (upstreamLimited > 0 ? " (no new tokens while upstream quota is enforced)" : "")
    );
  } else {
    fail(
      `token usage mismatch: ${JSON.stringify({
        status: r.res.status,
        v1Status: rV1.res.status,
        filePath: usage.filePath,
        precise,
        totals: total,
        model: modelUsage,
        activeIdsMatch: sameArray(activeIds, liveIds),
      })}`
    );
  }
} catch (err) {
  fail(`/usage error: ${err.message}`);
}

// After tracked requests, the status page must render chart bars and breakdown rows.
try {
  const page = await request(`${baseURL}/`, { headers: { Accept: "text/html" } }, 8000);
  const html = page.text || "";
  if (upstreamLimited > 0 && !html.includes('class="usage-row"')) {
    skip("status page token usage chart: no successful live responses while upstream quota is enforced");
  } else if (
    page.res.status === 200 &&
    html.includes('class="usage-row"') &&
    html.includes('class="bar-track"') &&
    html.includes('class="bar-fill"') &&
    html.includes('id="usageTable"') &&
    html.includes(model) &&
    html.includes("bar-seg")
  ) {
    ok(`status page renders per-model token usage bars and breakdown table for ${model}`);
  } else {
    fail(`status page usage chart missing after tracked requests (HTTP ${page.res.status})`);
  }
} catch (err) {
  fail(`status page usage chart error: ${err.message}`);
}

// Gate should now be open after successful requests.
try {
  const h = await request(`${baseURL}/health`, {}, 5000);
  const g = h.json?.gate || null;
  const gCat = String(g?.lastError?.category || "").toUpperCase();
  if (g?.status === "open" && !g?.lastError) {
    ok("upstream gate is open with no lingering error");
  } else if (
    upstreamLimited > 0 &&
    g?.status === "throttled" &&
    ["QUOTA", "RATE_LIMIT", "REGION_BLOCKED", "IP_ABUSE"].includes(gCat)
  ) {
    skip(`upstream gate is throttled by upstream ${gCat} (honest error preserved)`);
  } else {
    fail(`upstream gate not clean: ${JSON.stringify(g)}`);
  }
} catch (err) {
  fail(`post-check health error: ${err.message}`);
}

// OpenCode config sanity: new providers format, exact model metadata, #max default.
try {
  const cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const provider = cfg?.providers?.["free-oc"];
  const fallbackProvider = cfg?.provider?.["free-oc"];
  const expectedRef = `free-oc/${model}#${preferredVariant}`;
  const disabled = Array.isArray(cfg?.disabled_providers) ? cfg.disabled_providers : [];
  const modelIds = Object.keys(provider?.models || {}).sort();
  const liveIds = liveModels.map((m) => m.id).sort();
  const ds = provider?.models?.[model];
  const dsVariants = (ds?.variants || []).map((v) => v.id);
  const legacyFreeOc = Object.prototype.hasOwnProperty.call(cfg?.provider || {}, "free-oc");
  const mcpOk = Boolean(cfg?.mcp && typeof cfg.mcp === "object" && Object.keys(cfg.mcp).length > 0);
  if (
    provider?.name === "Free OC" &&
    provider?.package === "@opencode/ai/providers/openai-compatible" &&
    provider?.settings?.baseURL === `${baseURL}/v1` &&
    provider?.settings?.apiKey === "public" &&
    !fallbackProvider &&
    sameArray(modelIds, liveIds) &&
    ds?.name === "DeepSeek V4.1 Flash 1214 Free" &&
    ds?.modelID === model &&
    ds?.limit?.context === 200000 &&
    ds?.limit?.output === 32000 &&
    ds?.capabilities?.reasoning?.supported === true &&
    sameArray(ds?.capabilities?.reasoning?.effort, ["low", "high", "max"]) &&
    sameArray(dsVariants, ["low", "high", "max"]) &&
    provider?.models?.["muse-ember-1.1-free"]?.package === "@opencode/ai/providers/openai/responses" &&
    cfg.model === expectedRef &&
    !disabled.includes("opencode") &&
    !legacyFreeOc &&
    mcpOk
  ) {
    ok(`OpenCode config OK: ${configFile} (default ${cfg.model}, official opencode provider left enabled, free-oc isolated, user MCP servers preserved)`);
  } else {
    fail(`OpenCode config mismatch at ${configFile}: ${JSON.stringify({ model: cfg.model, provider: provider?.name, mode: provider?.settings?.baseURL, modelCount: modelIds.length, dsVariants, disabled, legacyFreeOc, mcpOk })}`);
  }
} catch (err) {
  fail(`OpenCode config error: ${err.message}`);
}

console.log("");
if (failures.length === 0) {
  console.log(
    `ALL CHECKS PASSED (${model}#${preferredVariant})` +
      (upstreamLimited > 0 ? ` — ${upstreamLimited} live completion probe(s) skipped honestly due to upstream enforcement` : "")
  );
  process.exit(0);
} else {
  console.log(`${failures.length} CHECK(S) FAILED`);
  process.exit(1);
}
