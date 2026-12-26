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
const ok = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL  ${msg}`);
};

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
    ok(`anti-429 pacing configured: max ${health.config.maxConcurrency} concurrent, ${health.config.minIntervalMs} ms spacing, ${health.config.maxAttempts} attempts`);
  } else {
    fail(`pacing config missing in /health: ${JSON.stringify(health?.config || null)}`);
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
    html.includes("Usage by model")
  ) {
    ok("English status page at / is served with the live model catalog and token usage chart");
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
  } else {
    fail(`non-stream chat failed: HTTP ${r.res.status} ${r.text.slice(0, 300)}`);
    if (r.res.status === 429 || r.res.status === 403) {
      try {
        const h = await request(`${baseURL}/health`, {}, 5000);
        console.log("        health:", JSON.stringify({ gate: h.json?.gate || null }));
      } catch {}
    }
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
    fail(`stream chat failed: HTTP ${res.status}, chunks=${chunks.length}, content=${JSON.stringify(content)}`);
  }
} catch (err) {
  fail(`stream chat error: ${err.message}`);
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
  if (
    r.res.status === 200 &&
    usage.object === "usage" &&
    Number(total.requests) >= 2 &&
    Number(modelUsage.requests) >= 1 &&
    Number(total.totalTokens) > 0 &&
    Number(modelUsage.totalTokens) > 0 &&
    typeof usage.filePath === "string" &&
    usage.filePath.endsWith("usage.json") &&
    precise &&
    rV1.res.status === 200 &&
    usageV1.totals?.totalTokens === total.totalTokens &&
    usageV1.models?.[model]?.requests === modelUsage.requests
  ) {
    ok(
      `token usage tracked exactly: ${total.totalTokens} tokens, ${total.requests} responses, ` +
        `${modelUsage.totalTokens} tokens for ${model} (prompt/cached/completion/reasoning); /v1/usage matches`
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
  if (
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
  if (h.json?.gate?.status === "open" && !h.json?.gate?.lastError) {
    ok("upstream gate is open with no lingering error");
  } else {
    fail(`upstream gate not clean: ${JSON.stringify(h.json?.gate || null)}`);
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
  const staleLocalProvider =
    Object.entries(cfg?.provider || {}).some(([id, entry]) => id === "free-oc" || isLocalURL(providerURL(entry))) ||
    Object.entries(cfg?.providers || {}).some(
      ([id, entry]) => id !== "free-oc" && isLocalURL(providerURL(entry))
    );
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
    disabled.includes("opencode") &&
    !staleLocalProvider
  ) {
    ok(`OpenCode config OK: ${configFile} (default ${cfg.model}, duplicate built-in disabled, no stale local providers)`);
  } else {
    fail(`OpenCode config mismatch at ${configFile}: ${JSON.stringify({ model: cfg.model, provider: provider?.name, mode: provider?.settings?.baseURL, modelCount: modelIds.length, dsVariants, disabled, staleLocalProvider })}`);
  }
} catch (err) {
  fail(`OpenCode config error: ${err.message}`);
}

console.log("");
if (failures.length === 0) {
  console.log(`ALL CHECKS PASSED (${model}#${preferredVariant})`);
  process.exit(0);
} else {
  console.log(`${failures.length} CHECK(S) FAILED`);
  process.exit(1);
}
