#!/usr/bin/env bun
// Offline self-test for the Free OC gateway's anti-limit behaviour.
// Starts a local fake upstream, then checks:
//   - exact outgoing payload (forced SSE, max effort, tools, env, session ids)
//   - 429 recovery with exponential backoff and a fresh session id
//   - automatic fallback to another free model with unsupported effort stripped
//   - concurrency cap + request spacing without deadlocks
// No network access is used by this test.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startGateway } from "../gateway/app.ts";
import { fallbackModelList, PREFERRED_MODEL_ID } from "../gateway/models.ts";

const tmpBase = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir();
const usageTmpRoot = fs.mkdtempSync(path.join(tmpBase, "free-oc-selftest-"));

const failures = [];
const ok = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  failures.push(msg);
  console.log(`  FAIL  ${msg}`);
};

let handler = null;
const captured = [];
let active = 0;
let maxActive = 0;

const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      return Response.json({ object: "list", data: fallbackModelList().map((m) => ({ id: m.id })) });
    }
    const raw = await req.text();
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {}
    const headers = {};
    for (const [k, v] of req.headers.entries()) headers[k.toLowerCase()] = v;
    active += 1;
    maxActive = Math.max(maxActive, active);
    captured.push({ at: Date.now(), path: url.pathname, headers, body, raw });
    try {
      if (handler) return await handler({ body, headers, raw });
      return sse("DEFAULT_OK", body?.model);
    } finally {
      active -= 1;
    }
  },
});

function sse(content, model = PREFERRED_MODEL_ID) {
  const chunk = {
    id: "chatcmpl-selftest",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  };
  const end = {
    id: "chatcmpl-selftest",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 3,
      total_tokens: 13,
      prompt_tokens_details: { cached_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 },
    },
  };
  return new Response(
    `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info() {}, warn() {} };

async function startTestGateway(opts = {}) {
  const { usageStateDir = fs.mkdtempSync(path.join(usageTmpRoot, "gw-")), ...rest } = opts;
  return startGateway({
    host: "127.0.0.1",
    port: 0,
    upstreamBase: `http://127.0.0.1:${stub.port}`,
    catalogUrl: `http://127.0.0.1:${stub.port}/api.json`,
    discover: false,
    autoSyncConfig: false,
    models: fallbackModelList(),
    minIntervalMs: 0,
    maxAttempts: 1,
    logger: quiet,
    usageStateDir,
    ...rest,
  });
}

async function chat(gw, body, timeoutMs = 15000) {
  const res = await fetch(`${gw.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      messages: [{ role: "user", content: "Reply with exactly: SELFTEST" }],
      stream: false,
      max_tokens: 32,
      reasoning_effort: "max",
      ...body,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, text, json };
}

const SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const REQUIRED_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "b3",
  "traceparent",
  "x-opencode-session-id",
  "x-session-affinity",
  "x-session-id",
  "user-agent",
  "x-opencode-project",
  "x-opencode-session",
  "x-opencode-client",
];

console.log("== Free OC offline self-test ==");

// 1. Exact outgoing request shape with DeepSeek max effort.
try {
  captured.length = 0;
  handler = ({ body }) => sse("SELFTEST_OK", body?.model);
  const gw = await startTestGateway({ maxAttempts: 1 });
  const r = await chat(gw);
  const sent = captured[0];
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  const toolNames = (sent?.body?.tools || []).map((t) => t?.function?.name);
  const systemMessage = sent?.body?.messages?.[0]?.content || "";
  if (r.res.status === 200 && content.includes("SELFTEST_OK")) {
    ok(`non-stream client got 200 and assembled content (${JSON.stringify(content)})`);
  } else {
    fail(`non-stream request failed: HTTP ${r.res.status} ${r.text.slice(0, 240)}`);
  }
  if (
    sent &&
    sent.body.model === PREFERRED_MODEL_ID &&
    sent.body.stream === true &&
    sent.body.stream_options?.include_usage === true &&
    sent.body.max_completion_tokens === 5120 &&
    sent.body.store === false &&
    sent.body.reasoning_effort === "max"
  ) {
    ok("upstream payload: forced SSE, store=false, reasoning_effort=max, max_completion_tokens=5120");
  } else {
    fail(`upstream payload shape mismatch: ${JSON.stringify(sent?.body && { ...sent.body, tools: undefined, messages: undefined })}`);
  }
  if (
    JSON.stringify(toolNames) === JSON.stringify(["read", "shell"]) &&
    (sent.body.tools || []).every((t) => t?.function?.strict === false)
  ) {
    ok("canonical read+shell tools injected with exact schemas (strict:false)");
  } else {
    fail(`canonical tools mismatch: ${JSON.stringify(toolNames)}`);
  }
  if (
    typeof systemMessage === "string" &&
    systemMessage.includes("Do not call the `read` or `shell` tools") &&
    systemMessage.includes("<env>") &&
    systemMessage.includes("Working directory:")
  ) {
    ok("system prompt carries placeholder note and <env> block");
  } else {
    fail(`system prompt missing placeholder/env block: ${JSON.stringify(systemMessage.slice(0, 200))}`);
  }
  const headerSet = sent?.headers || {};
  const missing = REQUIRED_HEADERS.filter((h) => !(h in headerSet));
  if (
    missing.length === 0 &&
    SESSION_RE.test(headerSet["x-opencode-session-id"] || "") &&
    /^opencode\/latest\/\d+\.\d+\.\d+\/cli$/.test(headerSet["user-agent"] || "") &&
    headerSet["x-opencode-session-id"] === headerSet["x-session-affinity"] &&
    headerSet["x-opencode-session-id"] === headerSet["x-session-id"]
  ) {
    ok("upstream headers match CLI shape with a valid v2 session id");
  } else {
    fail(`upstream headers mismatch: missing=${missing.join(",")}, ua=${headerSet["user-agent"]}, sid=${headerSet["x-opencode-session-id"]}`);
  }
  if (headerSet["content-encoding"] === undefined && !sent.raw.startsWith("\x1f\x8b")) {
    ok("request body is plain JSON (not gzipped)");
  } else {
    fail("request body was unexpectedly compressed");
  }
  await gw.close();
} catch (err) {
  fail(`payload test error: ${err?.message || err}`);
}

// 2. 429 -> backoff -> fresh session -> success.
try {
  captured.length = 0;
  let calls = 0;
  handler = ({ body }) => {
    calls += 1;
    if (calls === 1) {
      return Response.json(
        { error: { type: "FreeUsageLimitError", message: "Rate limit exceeded" } },
        { status: 429 }
      );
    }
    return sse("RETRY_OK", body?.model);
  };
  const gw = await startTestGateway({ maxAttempts: 2, minIntervalMs: 0 });
  const started = Date.now();
  const r = await chat(gw);
  const elapsed = Date.now() - started;
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  const sids = captured.map((c) => c.headers["x-opencode-session-id"]);
  if (r.res.status === 200 && content.includes("RETRY_OK")) {
    ok(`recovered from 429 after ${elapsed} ms with automatic retry`);
  } else {
    fail(`429 retry did not succeed: HTTP ${r.res.status} ${r.text.slice(0, 240)}`);
  }
  if (captured.length === 2 && sids[0] !== sids[1] && elapsed >= 700) {
    ok("retry used a fresh session id after exponential backoff");
  } else {
    fail(`retry session/backoff mismatch: calls=${captured.length}, sids=${JSON.stringify(sids)}, elapsed=${elapsed}`);
  }
  if (gw.state.stats.retries >= 1 && gw.state.gate.status === "open" && !gw.state.gate.lastError) {
    ok("stats recorded the retry and gate returned to open");
  } else {
    fail(`retry stats mismatch: ${JSON.stringify({ stats: gw.state.stats, gate: gw.state.gate })}`);
  }
  await gw.close();
} catch (err) {
  fail(`retry test error: ${err?.message || err}`);
}

// 3. DeepSeek still throttled -> automatic fallback to big-pickle.
try {
  captured.length = 0;
  handler = ({ body }) => {
    if (body?.model === PREFERRED_MODEL_ID) {
      return Response.json(
        { error: { type: "FreeUsageLimitError", message: "Free usage exceeded for this session" } },
        { status: 429, headers: { "Retry-After": "0" } }
      );
    }
    return sse("FALLBACK_OK", body?.model);
  };
  const gw = await startTestGateway({
    maxAttempts: 1,
    fallbackEnabled: true,
    fallbackModels: ["big-pickle"],
  });
  const r = await chat(gw);
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  const fallbackHeader = r.res.headers.get("x-freeoc-model");
  const first = captured[0];
  const second = captured[1];
  if (r.res.status === 200 && content.includes("FALLBACK_OK") && fallbackHeader === "big-pickle") {
    ok(`fallback returned 200 via big-pickle (X-FreeOC-Model: ${fallbackHeader})`);
  } else {
    fail(`fallback failed: HTTP ${r.res.status}, header=${fallbackHeader}, ${r.text.slice(0, 240)}`);
  }
  if (
    captured.length === 2 &&
    first?.body?.model === PREFERRED_MODEL_ID &&
    first?.body?.reasoning_effort === "max" &&
    second?.body?.model === "big-pickle" &&
    second?.body?.reasoning_effort === undefined &&
    first?.headers["x-opencode-session-id"] !== second?.headers["x-opencode-session-id"]
  ) {
    ok("fallback stripped unsupported reasoning_effort and rotated the session");
  } else {
    fail(`fallback payload mismatch: ${JSON.stringify(captured.map((c) => ({ model: c.body?.model, effort: c.body?.reasoning_effort, sid: c.headers["x-opencode-session-id"] })))}`);
  }
  if (gw.state.stats.fallbacks === 1) {
    ok("stats recorded one fallback");
  } else {
    fail(`fallback stats mismatch: ${JSON.stringify(gw.state.stats)}`);
  }
  const usageRes = await fetch(`${gw.url}/usage`, { signal: AbortSignal.timeout(5000) });
  const usageJson = await usageRes.json();
  if (
    usageRes.status === 200 &&
    usageJson.models?.["big-pickle"]?.requests === 1 &&
    usageJson.models?.["big-pickle"]?.totalTokens === 13 &&
    usageJson.models?.[PREFERRED_MODEL_ID] === undefined
  ) {
    ok("fallback token usage attributed to big-pickle (not the throttled model)");
  } else {
    fail(`fallback usage attribution mismatch: ${JSON.stringify(usageJson.models || null)}`);
  }
  await gw.close();
} catch (err) {
  fail(`fallback test error: ${err?.message || err}`);
}

// 4. Concurrency cap + spacing without deadlock.
try {
  captured.length = 0;
  active = 0;
  maxActive = 0;
  handler = async ({ body }) => {
    await sleep(60);
    return sse("CONCURRENT_OK", body?.model);
  };
  const gw = await startTestGateway({ maxConcurrency: 2, minIntervalMs: 40, maxAttempts: 1 });
  const started = Date.now();
  const results = await Promise.all(
    [1, 2, 3, 4].map((i) =>
      chat(gw, { messages: [{ role: "user", content: `Reply with exactly: C${i}` }] }, 15000)
    )
  );
  const elapsed = Date.now() - started;
  if (results.every((r) => r.res.status === 200)) {
    ok(`4 concurrent requests all completed (${elapsed} ms) without deadlock`);
  } else {
    fail(`concurrent requests failed: ${results.map((r) => r.res.status).join(",")}`);
  }
  if (maxActive <= 2) {
    ok(`upstream concurrency never exceeded cap (peak ${maxActive})`);
  } else {
    fail(`upstream concurrency cap breached: peak ${maxActive}`);
  }
  const times = captured.map((c) => c.at).sort((a, b) => a - b);
  const minGap = times.length >= 2 ? Math.min(...times.slice(1).map((t, i) => t - times[i])) : 0;
  if (times.length === 4 && minGap >= 25) {
    ok(`request spacing respected (min gap ${minGap} ms, configured 40 ms)`);
  } else {
    fail(`request spacing mismatch: count=${times.length}, minGap=${minGap} ms`);
  }
  if (gw.state.stats.completed === 4 && gw.state.stats.failed === 0) {
    ok("concurrency stats: 4 completed, 0 failed");
  } else {
    fail(`concurrency stats mismatch: ${JSON.stringify(gw.state.stats)}`);
  }
  await gw.close();
} catch (err) {
  fail(`concurrency test error: ${err?.message || err}`);
}

// 5. English status page on /.
try {
  const gw = await startTestGateway({ maxAttempts: 1 });
  const res = await fetch(`${gw.url}/`, { signal: AbortSignal.timeout(5000) });
  const html = await res.text();
  let scriptOk = false;
  try {
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    if (match) {
      new Function(match[1]);
      scriptOk = true;
    }
  } catch {}
  if (
    res.status === 200 &&
    res.headers.get("content-type")?.includes("text/html") &&
    /<html[^>]*lang="en"/i.test(html) &&
    html.includes("Free OC Gateway") &&
    html.includes("DeepSeek V4.1 Flash 1214 Free") &&
    html.includes("Model catalog") &&
    html.includes("Token usage") &&
    html.includes("Usage by model") &&
    scriptOk
  ) {
    ok("English status page renders at / with token-usage chart section and valid polling script");
  } else {
    fail(`status page check failed: HTTP ${res.status}, scriptOk=${scriptOk}`);
  }
  await gw.close();
} catch (err) {
  fail(`status page test error: ${err?.message || err}`);
}

// 6. Persistent exact token usage accounting (non-stream + stream) and panel chart.
try {
  const usageDir = fs.mkdtempSync(path.join(usageTmpRoot, "persist-"));
  handler = ({ body }) => sse("USAGE_OK", body?.model);
  const gw = await startTestGateway({ maxAttempts: 1, usageStateDir: usageDir });

  const r1 = await chat(gw);
  const streamRes = await fetch(`${gw.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      messages: [{ role: "user", content: "Reply with exactly: STREAM_USAGE" }],
      stream: true,
      max_tokens: 32,
      reasoning_effort: "max",
    }),
    signal: AbortSignal.timeout(15000),
  });
  const streamText = await streamRes.text();
  const usageRes = await fetch(`${gw.url}/usage`, { signal: AbortSignal.timeout(5000) });
  const usageJson = await usageRes.json();
  const t = usageJson.totals || {};
  const m = usageJson.models?.[PREFERRED_MODEL_ID] || {};
  const expectedTotals = {
    requests: 2,
    promptTokens: 20,
    completionTokens: 6,
    totalTokens: 26,
    cachedTokens: 4,
    reasoningTokens: 2,
    missingUsage: 0,
  };
  const totalsOk = Object.entries(expectedTotals).every(([k, v]) => t[k] === v);
  const modelOk = Object.entries(expectedTotals).every(([k, v]) => m[k] === v);
  if (r1.res.status === 200 && streamRes.status === 200 && streamText.includes("data: [DONE]") && totalsOk && modelOk) {
    ok("usage accounting captured exact prompt/completion/cached/reasoning/total for non-stream + stream");
  } else {
    fail(
      `usage accounting mismatch: totals=${JSON.stringify(t)}, model=${JSON.stringify(m)}, status=${r1.res.status}/${streamRes.status}`
    );
  }

  const savedFile = path.join(usageDir, "usage.json");
  let savedOk = false;
  try {
    const saved = JSON.parse(fs.readFileSync(savedFile, "utf8"));
    savedOk =
      saved.totals?.totalTokens === 26 &&
      saved.models?.[PREFERRED_MODEL_ID]?.totalTokens === 26 &&
      typeof saved.updatedAt === "string";
  } catch {}
  if (savedOk) {
    ok("usage totals persisted atomically to state directory usage.json");
  } else {
    fail("usage.json was not written or has wrong contents");
  }

  const panelHtml = await (await fetch(`${gw.url}/`, { signal: AbortSignal.timeout(5000) })).text();
  if (
    panelHtml.includes("Usage by model") &&
    panelHtml.includes(PREFERRED_MODEL_ID) &&
    panelHtml.includes("26") &&
    panelHtml.includes("persistent exact accounting") &&
    panelHtml.includes('class="bar-track"') &&
    panelHtml.includes('class="bar-fill"') &&
    panelHtml.includes('class="usage-row"')
  ) {
    ok("status page renders per-model token usage chart from persisted data");
  } else {
    fail("status page did not render persisted token usage chart");
  }
  await gw.close();

  const gw2 = await startTestGateway({ maxAttempts: 1, usageStateDir: usageDir });
  const persisted = await (await fetch(`${gw2.url}/usage`, { signal: AbortSignal.timeout(5000) })).json();
  if (persisted.totals?.totalTokens === 26 && persisted.models?.[PREFERRED_MODEL_ID]?.requests === 2) {
    ok("usage history reloaded after gateway restart");
  } else {
    fail(`usage history not reloaded: ${JSON.stringify(persisted.totals || null)}`);
  }
  await gw2.close();
} catch (err) {
  fail(`usage accounting test error: ${err?.message || err}`);
}

// 7. Missing upstream usage is counted, never estimated.
try {
  handler = ({ body }) =>
    new Response(
      `data: ${JSON.stringify({
        id: "chatcmpl-no-usage",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body?.model,
        choices: [{ index: 0, delta: { content: "NO_USAGE_OK" }, finish_reason: "stop" }],
      })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  const gw = await startTestGateway({ maxAttempts: 1 });
  const r = await chat(gw);
  const usage = await (await fetch(`${gw.url}/usage`, { signal: AbortSignal.timeout(5000) })).json();
  const h = await (await fetch(`${gw.url}/health`, { signal: AbortSignal.timeout(5000) })).json();
  if (
    r.res.status === 200 &&
    usage.totals?.requests === 1 &&
    usage.totals?.missingUsage === 1 &&
    usage.totals?.totalTokens === 0 &&
    usage.models?.[PREFERRED_MODEL_ID]?.missingUsage === 1 &&
    h.usage?.totals?.missingUsage === 1
  ) {
    ok("missing upstream usage is counted as missingUsage without fabricating token numbers");
  } else {
    fail(`missing usage accounting mismatch: ${JSON.stringify({ status: r.res.status, usage, healthUsage: h.usage })}`);
  }
  await gw.close();
} catch (err) {
  fail(`missing usage test error: ${err?.message || err}`);
}

// 8. OpenCode config sync: exclusive active models, stale cleanup, no-op, backups.
try {
  const root = fs.mkdtempSync(path.join(usageTmpRoot, "config-"));
  const cfgDir = path.join(root, "opencode");
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgFile = path.join(cfgDir, "opencode.json");
  const catalog = fallbackModelList();
  const preferred = catalog.find((m) => m.id === PREFERRED_MODEL_ID);
  const bigPickle = catalog.find((m) => m.id === "big-pickle");
  if (!preferred || !bigPickle) throw new Error("bundled catalog missing preferred or big-pickle");
  const modelsA = [preferred, bigPickle];
  const modelsFileA = path.join(root, "models-a.json");
  const modelsFileB = path.join(root, "models-b.json");
  const modelsFileEmpty = path.join(root, "models-empty.json");
  fs.writeFileSync(modelsFileA, JSON.stringify({ data: modelsA }));
  fs.writeFileSync(modelsFileB, JSON.stringify({ data: [bigPickle] }));
  fs.writeFileSync(modelsFileEmpty, JSON.stringify({ data: [] }));

  fs.writeFileSync(
    cfgFile,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "free-oc/stale-model-free#max",
        provider: {
          "old-local": { options: { baseURL: "http://127.0.0.1:20129/v1" } },
        },
        providers: {
          "free-oc": {
            name: "Free OC",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://127.0.0.1:20129/v1", apiKey: "public", provider: "free-oc" },
            models: { "stale-model-free": { modelID: "stale-model-free" } },
          },
          "old-local": {
            name: "Old Local",
            settings: { baseURL: "http://127.0.0.1:9999/v1" },
            models: {},
          },
        },
        disabled_providers: [],
        agent: { explorer: { model: "old-local/big-pickle" } },
      },
      null,
      2
    ) + "\n"
  );

  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: root,
    FREE_OC_HOST: "127.0.0.1",
    FREE_OC_PORT: "20129",
  };
  delete env.FREE_OC_MODEL;
  const configureScript = path.join(import.meta.dir, "configure-opencode.mjs");
  const runConfigure = (modelsFile) => {
    const p = Bun.spawnSync({
      cmd: [process.execPath, configureScript, "--quiet", "--models-file", modelsFile],
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: p.exitCode,
      stdout: new TextDecoder().decode(p.stdout || new Uint8Array()).trim(),
      stderr: new TextDecoder().decode(p.stderr || new Uint8Array()).trim(),
    };
  };
  const backupsDir = path.join(root, "backups", "free-oc");
  const backupCount = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).length : 0);

  const r1 = runConfigure(modelsFileA);
  const cfg1 = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const ds = cfg1?.providers?.["free-oc"]?.models?.[PREFERRED_MODEL_ID];
  if (
    r1.code === 0 &&
    r1.stdout.includes("changed") &&
    JSON.stringify(Object.keys(cfg1.providers["free-oc"].models).sort()) ===
      JSON.stringify(modelsA.map((m) => m.id).sort()) &&
    !cfg1.providers["old-local"] &&
    !cfg1.provider &&
    cfg1.disabled_providers.includes("opencode") &&
    cfg1.model === `free-oc/${PREFERRED_MODEL_ID}#max` &&
    cfg1.agent?.explorer?.model === "free-oc/big-pickle" &&
    ds?.limit?.context === 200000 &&
    ds?.limit?.output === 32000 &&
    JSON.stringify(ds?.capabilities?.reasoning?.effort) === JSON.stringify(["low", "high", "max"]) &&
    JSON.stringify((ds?.variants || []).map((v) => v.id)) === JSON.stringify(["low", "high", "max"]) &&
    backupCount() === 1
  ) {
    ok("config sync drops stale/removed models and old local providers, preserves exact metadata, writes one backup");
  } else {
    fail(
      `config sync first run mismatch: code=${r1.code} stdout=${r1.stdout} stderr=${r1.stderr} backups=${backupCount()} model=${cfg1?.model} models=${JSON.stringify(Object.keys(cfg1?.providers?.["free-oc"]?.models || {}))}`
    );
  }

  const r2 = runConfigure(modelsFileA);
  if (r2.code === 0 && !r2.stdout.includes("changed") && backupCount() === 1) {
    ok("config sync is a true no-op with no extra backup when config is already current");
  } else {
    fail(`config sync no-op mismatch: code=${r2.code} stdout=${r2.stdout} backups=${backupCount()}`);
  }

  const r3 = runConfigure(modelsFileB);
  const cfg3 = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const ids3 = Object.keys(cfg3?.providers?.["free-oc"]?.models || {});
  if (
    r3.code === 0 &&
    r3.stdout.includes("changed") &&
    JSON.stringify(ids3) === JSON.stringify(["big-pickle"]) &&
    cfg3.model === "free-oc/big-pickle" &&
    backupCount() === 2
  ) {
    ok("config sync removes deleted models and moves the default to a surviving free model");
  } else {
    fail(`config sync removal mismatch: code=${r3.code} model=${cfg3?.model} ids=${JSON.stringify(ids3)} backups=${backupCount()}`);
  }

  const r4 = runConfigure(modelsFileEmpty);
  const cfg4 = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  if (r4.code !== 0 && JSON.stringify(Object.keys(cfg4?.providers?.["free-oc"]?.models || {})) === JSON.stringify(["big-pickle"]) && backupCount() === 2) {
    ok("config sync refuses an empty model list and leaves the existing config untouched");
  } else {
    fail(`config sync empty-list guard mismatch: code=${r4.code} stderr=${r4.stderr} backups=${backupCount()}`);
  }
} catch (err) {
  fail(`config sync test error: ${err?.message || err}`);
}

stub.stop(true);
try {
  fs.rmSync(usageTmpRoot, { recursive: true, force: true });
} catch {}
console.log("");
if (failures.length === 0) {
  console.log("ALL OFFLINE SELF-TESTS PASSED");
  process.exit(0);
} else {
  console.log(`${failures.length} SELF-TEST(S) FAILED`);
  process.exit(1);
}
