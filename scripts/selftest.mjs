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
import { getFingerprintNames, getClientIdentity, resetCanonicalTools } from "../gateway/fingerprint-tools.ts";
import { applyFingerprintSnapshot, loadFingerprintSnapshot, saveFingerprintSnapshot } from "../gateway/fingerprint.ts";

const CANONICAL_TOOL_NAMES = [
  "edit",
  "glob",
  "grep",
  "question",
  "read",
  "shell",
  "skill",
  "subagent",
  "webfetch",
  "websearch",
  "write",
  "execute",
];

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
      if (handler) return await handler({ body, headers, raw, path: url.pathname });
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
    captureFingerprint: false,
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

async function postJson(gw, pathname, body, timeoutMs = 15000) {
  const res = await fetch(`${gw.url}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { res, text, json };
}

function parseSse(text) {
  const events = [];
  for (const block of String(text).split(/\n\n+/)) {
    let event = null;
    const data = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length === 0) continue;
    const joined = data.join("\n");
    let json = null;
    try {
      json = JSON.parse(joined);
    } catch {}
    events.push({ event, data: joined, json });
  }
  return events;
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
    JSON.stringify(toolNames) === JSON.stringify(CANONICAL_TOOL_NAMES) &&
    (sent.body.tools || []).every((t) => t?.function?.strict === false)
  ) {
    ok("canonical 12-tool roster injected with exact schemas (strict:false)");
  } else {
    fail(`canonical tools mismatch: ${JSON.stringify(toolNames)}`);
  }
  if (
    typeof systemMessage === "string" &&
    systemMessage.includes("Do not call the") &&
    systemMessage.includes("tools; they are placeholders that do nothing") &&
    CANONICAL_TOOL_NAMES.every((name) => systemMessage.includes(`\`${name}\``)) &&
    systemMessage.includes("<env>") &&
    systemMessage.includes("Working directory:")
  ) {
    ok("system prompt carries placeholder note for all 12 tools and <env> block");
  } else {
    fail(`system prompt missing placeholder/env block: ${JSON.stringify(systemMessage.slice(0, 200))}`);
  }
  const headerSet = sent?.headers || {};
  const missing = REQUIRED_HEADERS.filter((h) => !(h in headerSet));
  const uaMatch = /^opencode\/latest\/\d+\.\d+\.\d+\/(desktop|cli)$/.exec(headerSet["user-agent"] || "");
  if (
    missing.length === 0 &&
    SESSION_RE.test(headerSet["x-opencode-session-id"] || "") &&
    uaMatch &&
    headerSet["x-opencode-client"] === uaMatch[1] &&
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

  const originalMcp = {
    servers: {
      playwright: { type: "local", command: ["/usr/bin/true"] },
      browse: { type: "local", command: ["/usr/bin/true"], environment: { KEEP: "1" } },
    },
  };
  const originalAgent = { explorer: { model: "old-local/big-pickle" } };
  fs.writeFileSync(
    cfgFile,
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "free-oc/stale-model-free#max",
        provider: {
          "old-singular": { options: { baseURL: "http://127.0.0.1:19000/v1" } },
          "free-oc": { options: { baseURL: "http://127.0.0.1:20129/v1" } },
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
            models: { "kept-model": { modelID: "kept-model" } },
          },
        },
        disabled_providers: ["opencode", "user-disabled"],
        agent: originalAgent,
        mcp: originalMcp,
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
    cfg1.providers["old-local"]?.name === "Old Local" &&
    cfg1.providers["old-local"]?.models?.["kept-model"]?.modelID === "kept-model" &&
    cfg1.provider?.["old-singular"] &&
    !cfg1.provider?.["free-oc"] &&
    JSON.stringify(cfg1.disabled_providers) === JSON.stringify(["user-disabled"]) &&
    cfg1.model === `free-oc/${PREFERRED_MODEL_ID}#max` &&
    JSON.stringify(cfg1.agent) === JSON.stringify(originalAgent) &&
    JSON.stringify(cfg1.mcp) === JSON.stringify(originalMcp) &&
    ds?.limit?.context === 200000 &&
    ds?.limit?.output === 32000 &&
    JSON.stringify(ds?.capabilities?.reasoning?.effort) === JSON.stringify(["low", "high", "max"]) &&
    JSON.stringify((ds?.variants || []).map((v) => v.id)) === JSON.stringify(["low", "high", "max"]) &&
    backupCount() === 1
  ) {
    ok("config sync only manages providers.free-oc: official provider stays enabled, user providers/MCP/agents/disabled_providers preserved exactly");
  } else {
    fail(
      `config sync first run mismatch: code=${r1.code} stdout=${r1.stdout} stderr=${r1.stderr} backups=${backupCount()} model=${cfg1?.model} models=${JSON.stringify(Object.keys(cfg1?.providers?.["free-oc"]?.models || {}))} disabled=${JSON.stringify(cfg1?.disabled_providers)}`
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

  // User-chosen official model must never be overwritten by free-oc sync.
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ ...cfg4, model: "opencode/official-default", disabled_providers: undefined }, null, 2) + "\n"
  );
  const r5 = runConfigure(modelsFileA);
  const cfg5 = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  if (r5.code === 0 && cfg5.model === "opencode/official-default" && !("disabled_providers" in cfg5)) {
    ok("config sync preserves a user-chosen official OpenCode model and never disables official providers");
  } else {
    fail(`official model preservation mismatch: code=${r5.code} model=${cfg5.model} disabled=${JSON.stringify(cfg5.disabled_providers)}`);
  }

  // Missing config: only MCP servers may be restored from a backup; old models,
  // providers, agents and settings from the backup must be ignored.
  const backupFile = path.join(root, "old-backup.json");
  fs.writeFileSync(
    backupFile,
    JSON.stringify(
      {
        model: "old-provider/old-model",
        mcp: originalMcp,
        agent: { explorer: { model: "old-provider/old-model" } },
        providers: { "old-provider": { models: { "old-model": { modelID: "old-model" } } } },
        disabled_providers: ["opencode"],
        extraSetting: true,
      },
      null,
      2
    ) + "\n"
  );
  fs.rmSync(cfgFile, { force: true });
  const r6 = runConfigure(modelsFileA);
  const cfg6 = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  if (
    r6.code === 0 &&
    JSON.stringify(cfg6.mcp) === JSON.stringify(originalMcp) &&
    !cfg6.provider &&
    !("old-provider" in (cfg6.providers || {})) &&
    !cfg6.disabled_providers &&
    !("extraSetting" in cfg6)
  ) {
    ok("missing config restores MCP servers from newest backup only (no old models/providers/agents/settings)");
  } else {
    fail(`MCP-only restore mismatch: code=${r6.code} keys=${JSON.stringify(Object.keys(cfg6 || {}))} providers=${JSON.stringify(Object.keys(cfg6?.providers || {}))}`);
  }
} catch (err) {
  fail(`config sync test error: ${err?.message || err}`);
}

// 9. Egress lane + session rotation (fresh session on retry; round-robin lanes).
try {
  captured.length = 0;
  let call = 0;
  const lanes = [
    { id: "lane-a", kind: "direct", label: "lane-a" },
    { id: "lane-b", kind: "direct", label: "lane-b" },
  ];
  handler = ({ body }) => {
    call += 1;
    if (call === 1) {
      return Response.json(
        { error: { type: "RateLimitError", message: "Rate limit exceeded for this model" } },
        { status: 429 }
      );
    }
    return sse("LANE_OK", body?.model);
  };
  const gw = await startTestGateway({
    maxAttempts: 2,
    fallbackEnabled: false,
    egressLanes: lanes,
    rotateSessionPerRequest: false,
  });
  const r = await chat(gw);
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  const sids = captured.map((c) => c.headers["x-opencode-session-id"]);
  if (
    r.res.status === 200 &&
    content.includes("LANE_OK") &&
    captured.length === 2 &&
    sids[0] !== sids[1] &&
    r.res.headers.get("x-freeoc-lane") === "lane-b" &&
    gw.state.stats.laneRotations === 1 &&
    gw.state.stats.retries === 1 &&
    gw.state.stats.fallbacks === 0
  ) {
    ok("egress lane rotation: 429 on lane-a -> fresh session on lane-b -> 200");
  } else {
    fail(
      `lane rotation mismatch: status=${r.res.status} lane=${r.res.headers.get("x-freeoc-lane")} calls=${captured.length} stats=${JSON.stringify(gw.state.stats)} text=${r.text.slice(0, 160)}`
    );
  }
  await gw.close();

  captured.length = 0;
  handler = ({ body }) => sse("HEALTHY_LANE_OK", body?.model);
  const rr = await startTestGateway({
    maxAttempts: 1,
    fallbackEnabled: false,
    egressLanes: lanes,
    rotateSessionPerRequest: false,
  });
  const l1 = await chat(rr, { messages: [{ role: "user", content: "lane round robin 1" }] });
  const l2 = await chat(rr, { messages: [{ role: "user", content: "lane round robin 2" }] });
  const lane1 = l1.res.headers.get("x-freeoc-lane");
  const lane2 = l2.res.headers.get("x-freeoc-lane");
  if (l1.res.status === 200 && l2.res.status === 200 && lane1 && lane2 && lane1 !== lane2) {
    ok(`proactive lane round-robin across healthy requests (${lane1} -> ${lane2})`);
  } else {
    fail(`lane round-robin mismatch: ${lane1} -> ${lane2}`);
  }
  await rr.close();

  captured.length = 0;
  handler = ({ body }) => sse("SESSION_OK", body?.model);
  const gw2 = await startTestGateway({ maxAttempts: 1, fallbackEnabled: false });
  const s1 = await chat(gw2, { messages: [{ role: "user", content: "session per request 1" }] });
  const s2 = await chat(gw2, { messages: [{ role: "user", content: "session per request 2" }] });
  const perReqSids = captured.map((c) => c.headers["x-opencode-session-id"]);
  if (
    s1.res.status === 200 &&
    s2.res.status === 200 &&
    perReqSids.length === 2 &&
    perReqSids[0] !== perReqSids[1] &&
    gw2.state.config.rotateSessionPerRequest === true
  ) {
    ok("fresh upstream session id generated per request by default");
  } else {
    fail(`per-request session rotation mismatch: calls=${captured.length} sids=${JSON.stringify(perReqSids)}`);
  }
  await gw2.close();
} catch (err) {
  fail(`lane/session rotation test error: ${err?.message || err}`);
}

// 10. Honest Retry-After, fail-fast circuit breaker, persistent quota ledger.
try {
  captured.length = 0;
  const stateDir = fs.mkdtempSync(path.join(usageTmpRoot, "quota-"));
  const lanes = [
    { id: "lane-a", kind: "direct", label: "lane-a" },
    { id: "lane-b", kind: "direct", label: "lane-b" },
  ];
  const quotaError = {
    type: "error",
    error: {
      type: "FreeUsageLimitError",
      message: "Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go to keep going.",
    },
  };
  handler = () => Response.json(quotaError, { status: 429, headers: { "Retry-After": "3600" } });
  const gw = await startTestGateway({
    maxAttempts: 2,
    fallbackEnabled: false,
    egressLanes: lanes,
    usageStateDir: stateDir,
    rotateSessionPerRequest: false,
  });
  const r1 = await chat(gw);
  const ra1 = Number(r1.res.headers.get("retry-after"));
  const firstSids = captured.map((c) => c.headers["x-opencode-session-id"]);
  const quotaFile = path.join(stateDir, "quota.json");
  let savedBuckets = 0;
  try {
    const saved = JSON.parse(fs.readFileSync(quotaFile, "utf8"));
    savedBuckets = Object.keys(saved.buckets || {}).length;
  } catch {}
  if (
    r1.res.status === 429 &&
    captured.length === 2 &&
    firstSids[0] !== firstSids[1] &&
    ra1 >= 3500 &&
    ra1 <= 3600 &&
    r1.res.headers.get("x-freeoc-category") === "QUOTA" &&
    r1.res.headers.get("x-freeoc-gate") === "quota" &&
    r1.res.headers.get("x-freeoc-circuit") === "open" &&
    r1.json?.error?.type === "FreeUsageLimitError" &&
    savedBuckets === 2
  ) {
    ok(`honest 429: real Retry-After (${ra1}s) and upstream error body preserved, cooldowns persisted`);
  } else {
    fail(
      `honest 429 mismatch: status=${r1.res.status} calls=${captured.length} ra=${r1.res.headers.get("retry-after")} circuit=${r1.res.headers.get("x-freeoc-circuit")} buckets=${savedBuckets} body=${r1.text.slice(0, 160)}`
    );
  }

  const r2 = await chat(gw);
  const ra2 = Number(r2.res.headers.get("retry-after"));
  if (
    r2.res.status === 429 &&
    captured.length === 2 &&
    ra2 >= 3500 &&
    ra2 <= 3600 &&
    r2.res.headers.get("x-freeoc-circuit") === "open" &&
    gw.state.stats.circuitSkips >= 1
  ) {
    ok(`circuit breaker fails fast with zero upstream calls while cooling (Retry-After ${ra2}s)`);
  } else {
    fail(
      `circuit breaker mismatch: status=${r2.res.status} calls=${captured.length} ra=${ra2} skips=${gw.state.stats.circuitSkips}`
    );
  }
  await gw.close();

  const gw2 = await startTestGateway({
    maxAttempts: 2,
    fallbackEnabled: false,
    egressLanes: lanes,
    usageStateDir: stateDir,
    rotateSessionPerRequest: false,
  });
  const r3 = await chat(gw2);
  const health = await (await fetch(`${gw2.url}/health`, { signal: AbortSignal.timeout(5000) })).json();
  const quotaRes = await fetch(`${gw2.url}/quota`, { signal: AbortSignal.timeout(5000) });
  const quotaJson = await quotaRes.json();
  if (
    r3.res.status === 429 &&
    captured.length === 2 &&
    Number(r3.res.headers.get("retry-after")) > 60 &&
    r3.res.headers.get("x-freeoc-circuit") === "open" &&
    health.egress?.quota?.activeCount === 2 &&
    quotaRes.status === 200 &&
    quotaJson.summary?.activeCount === 2
  ) {
    ok("quota ledger persisted across restart: cooled lanes skipped without new upstream calls");
  } else {
    fail(
      `quota persistence mismatch: status=${r3.res.status} calls=${captured.length} ra=${r3.res.headers.get("retry-after")} health=${JSON.stringify(health.egress?.quota || null)}`
    );
  }
  await gw2.close();
} catch (err) {
  fail(`quota circuit test error: ${err?.message || err}`);
}

// 11. Free-only fallback across model rotation; paid/unknown models never called.
try {
  captured.length = 0;
  const lanes = [
    { id: "lane-a", kind: "direct", label: "lane-a" },
    { id: "lane-b", kind: "direct", label: "lane-b" },
  ];
  handler = ({ body }) =>
    body?.model === PREFERRED_MODEL_ID
      ? Response.json(
          { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached for this model" } },
          { status: 429, headers: { "Retry-After": "120" } }
        )
      : sse("FREE_FALLBACK_OK", body?.model);
  const gw = await startTestGateway({
    maxAttempts: 2,
    fallbackEnabled: true,
    fallbackModels: ["gpt-4o-paid", "big-pickle"],
    egressLanes: lanes,
    rotateSessionPerRequest: false,
  });
  const r = await chat(gw);
  const content = r.json?.choices?.[0]?.message?.content ?? "";
  const models = captured.map((c) => c.body?.model);
  const sids = captured.map((c) => c.headers["x-opencode-session-id"]);
  if (
    r.res.status === 200 &&
    content.includes("FREE_FALLBACK_OK") &&
    r.res.headers.get("x-freeoc-model") === "big-pickle" &&
    captured.length === 3 &&
    models[0] === PREFERRED_MODEL_ID &&
    models[1] === PREFERRED_MODEL_ID &&
    models[2] === "big-pickle" &&
    !models.includes("gpt-4o-paid") &&
    new Set(sids).size === 3 &&
    gw.state.stats.fallbacks === 1 &&
    gw.state.stats.laneRotations === 1
  ) {
    ok("per-model quota rotates lanes, then falls back to another free model with fresh session");
  } else {
    fail(
      `free fallback mismatch: status=${r.res.status} model=${r.res.headers.get("x-freeoc-model")} models=${JSON.stringify(models)} sids=${JSON.stringify(sids)} stats=${JSON.stringify(gw.state.stats)}`
    );
  }
  const beforeReject = captured.length;
  const rejected = await postJson(gw, "/v1/chat/completions", {
    model: "gpt-4o-paid",
    messages: [{ role: "user", content: "should not happen" }],
    stream: false,
  });
  const modelsRes = await (await fetch(`${gw.url}/v1/models`, { signal: AbortSignal.timeout(5000) })).json();
  const ids = (modelsRes.data || []).map((m) => m.id);
  if (
    rejected.res.status === 404 &&
    captured.length === beforeReject &&
    ids.length === 9 &&
    ids.every((id) => fallbackModelList().some((m) => m.id === id))
  ) {
    ok("paid/unknown model rejected with 404 before upstream; /v1/models exposes only the 9 active free models");
  } else {
    fail(
      `free-only guard mismatch: status=${rejected.res.status} calls=${captured.length - beforeReject} ids=${JSON.stringify(ids)}`
    );
  }
  await gw.close();
} catch (err) {
  fail(`free fallback/guard test error: ${err?.message || err}`);
}

// 12. OpenAI Responses API adapter (non-stream + stream).
try {
  captured.length = 0;
  const respObject = {
    id: "resp_selftest",
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: PREFERRED_MODEL_ID,
    output: [
      {
        type: "message",
        id: "msg_resp",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "RESP_OK", annotations: [] }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
  };
  handler = ({ path: reqPath }) => {
    if (!String(reqPath).endsWith("/responses")) {
      return Response.json({ error: { message: "wrong endpoint" } }, { status: 400 });
    }
    const events = [
      { type: "response.created", response: { ...respObject, status: "in_progress", output: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "RESP_", item_id: "msg_resp" },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK", item_id: "msg_resp" },
      { type: "response.completed", response: respObject },
    ];
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };
  const gw = await startTestGateway({ maxAttempts: 1, fallbackEnabled: false });
  const res = await fetch(`${gw.url}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      input: "Reply with exactly: RESP_OK",
      stream: false,
      max_output_tokens: 32,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json();
  const sent = captured[0];
  const names = (sent?.body?.tools || []).map((t) => t?.name ?? t?.function?.name);
  if (
    res.status === 200 &&
    json?.object === "response" &&
    json?.output?.[0]?.content?.[0]?.text === "RESP_OK" &&
    json?.usage?.total_tokens === 17 &&
    String(sent?.path).endsWith("/responses") &&
    sent.body.stream === true &&
    sent.body.store === false &&
    sent.body.max_output_tokens === 32 &&
    SESSION_RE.test(sent.body.prompt_cache_key || "") &&
    sent.body.prompt_cache_key === sent.headers["x-opencode-session-id"] &&
    sent.body.input?.[0]?.role === "developer" &&
    typeof sent.body.input?.[0]?.content === "string" &&
    sent.body.input[0].content.includes("Working directory:") &&
    JSON.stringify(names) === JSON.stringify(CANONICAL_TOOL_NAMES)
  ) {
    ok("Responses API adapter: upstream /responses payload + assembled non-stream response");
  } else {
    fail(
      `Responses non-stream mismatch: status=${res.status} body=${JSON.stringify(json).slice(0, 240)} sent=${JSON.stringify({ path: sent?.path, stream: sent?.body?.stream, store: sent?.body?.store, max: sent?.body?.max_output_tokens, cacheKey: sent?.body?.prompt_cache_key, names: names?.slice(0, 3) })}`
    );
  }
  const usageJson = await (await fetch(`${gw.url}/usage`, { signal: AbortSignal.timeout(5000) })).json();
  if (usageJson.models?.[PREFERRED_MODEL_ID]?.totalTokens === 17) {
    ok("Responses usage attributed to the free model");
  } else {
    fail(`Responses usage mismatch: ${JSON.stringify(usageJson.models?.[PREFERRED_MODEL_ID] || null)}`);
  }

  const streamRes = await fetch(`${gw.url}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      input: [{ type: "message", role: "user", content: "Reply with exactly: RESP_OK" }],
      stream: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const streamText = await streamRes.text();
  if (
    streamRes.status === 200 &&
    streamRes.headers.get("content-type")?.includes("text/event-stream") &&
    streamText.includes("event: response.output_text.delta") &&
    streamText.includes("event: response.completed") &&
    streamText.includes("RESP_OK")
  ) {
    ok("Responses streaming adapter forwards response events with text deltas");
  } else {
    fail(`Responses streaming mismatch: status=${streamRes.status} text=${streamText.slice(0, 240)}`);
  }
  await gw.close();
} catch (err) {
  fail(`Responses adapter test error: ${err?.message || err}`);
}

// 13. Anthropic Messages API compatibility (non-stream, tools SSE, count_tokens).
try {
  captured.length = 0;
  handler = ({ body }) => sse("ANTHROPIC_OK", body?.model);
  const gw = await startTestGateway({ maxAttempts: 1, fallbackEnabled: false });
  const res = await fetch(`${gw.url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      max_tokens: 64,
      system: "You are terse.",
      messages: [{ role: "user", content: "Say hi" }],
      stream: false,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json();
  const sent = captured[0];
  const sysMsg = sent?.body?.messages?.[0];
  if (
    res.status === 200 &&
    json?.type === "message" &&
    json?.role === "assistant" &&
    json?.content?.[0]?.type === "text" &&
    String(json.content[0].text).includes("ANTHROPIC_OK") &&
    json?.stop_reason === "end_turn" &&
    json?.usage?.input_tokens === 10 &&
    json?.usage?.output_tokens === 3 &&
    String(sent?.path).endsWith("/chat/completions") &&
    sysMsg?.role === "system" &&
    String(sysMsg?.content).startsWith("You are terse.") &&
    sent.body.max_completion_tokens === 5120
  ) {
    ok("Anthropic Messages adapter: request/response translation, system prompt, usage");
  } else {
    fail(
      `Anthropic non-stream mismatch: status=${res.status} body=${JSON.stringify(json).slice(0, 240)} sent=${JSON.stringify({ role: sysMsg?.role, max: sent?.body?.max_completion_tokens, contentStart: String(sysMsg?.content).slice(0, 40) })}`
    );
  }

  captured.length = 0;
  handler = ({ body }) => {
    const model = body?.model || PREFERRED_MODEL_ID;
    const chunk = (choices, usage) =>
      `data: ${JSON.stringify({
        id: "chatcmpl-tool",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices,
        ...(usage ? { usage } : {}),
      })}\n\n`;
    return new Response(
      chunk([{ index: 0, delta: { content: "Hello " }, finish_reason: null }]) +
        chunk([
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } },
              ],
            },
            finish_reason: null,
          },
        ]) +
        chunk([
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
            finish_reason: null,
          },
        ]) +
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }], {
          prompt_tokens: 10,
          completion_tokens: 6,
          total_tokens: 16,
        }) +
        "data: [DONE]\n\n",
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  };
  const sres = await fetch(`${gw.url}/v1/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": "public" },
    body: JSON.stringify({
      model: PREFERRED_MODEL_ID,
      max_tokens: 128,
      messages: [{ role: "user", content: "Read a file" }],
      stream: true,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const stext = await sres.text();
  const events = parseSse(stext);
  const types = events.map((e) => e.event);
  const messageStart = events.find((e) => e.event === "message_start");
  const toolStart = events.find(
    (e) => e.event === "content_block_start" && e.json?.content_block?.type === "tool_use"
  );
  const toolArgs = events
    .filter((e) => e.event === "content_block_delta" && e.json?.delta?.type === "input_json_delta")
    .map((e) => e.json.delta.partial_json)
    .join("");
  const textDelta = events
    .filter((e) => e.event === "content_block_delta" && e.json?.delta?.type === "text_delta")
    .map((e) => e.json.delta.text)
    .join("");
  const msgDelta = events.find((e) => e.event === "message_delta");
  if (
    sres.status === 200 &&
    sres.headers.get("content-type")?.includes("text/event-stream") &&
    messageStart &&
    toolStart?.json?.content_block?.name === "read" &&
    toolStart?.json?.content_block?.id === "call_1" &&
    textDelta === "Hello " &&
    toolArgs === '{"path":"a.txt"}' &&
    msgDelta?.json?.delta?.stop_reason === "tool_use" &&
    msgDelta?.json?.usage?.output_tokens === 6 &&
    types.includes("content_block_stop") &&
    types[types.length - 1] === "message_stop"
  ) {
    ok("Anthropic SSE translator: text + tool_use deltas, split args, stop_reason, usage");
  } else {
    fail(
      `Anthropic streaming mismatch: status=${sres.status} textDelta=${JSON.stringify(textDelta)} args=${JSON.stringify(toolArgs)} types=${JSON.stringify(types.slice(0, 12))} msgDelta=${JSON.stringify(msgDelta?.json || null)}`
    );
  }

  const beforeCount = captured.length;
  const ct = await postJson(gw, "/v1/messages/count_tokens", {
    model: PREFERRED_MODEL_ID,
    messages: [{ role: "user", content: "Count these tokens please." }],
  });
  if (
    ct.res.status === 200 &&
    Number(ct.json?.input_tokens) > 0 &&
    ct.res.headers.get("x-freeoc-token-estimate") === "chars/4" &&
    captured.length === beforeCount
  ) {
    ok("Anthropic count_tokens route returns a local estimate without an upstream call");
  } else {
    fail(`count_tokens mismatch: status=${ct.res.status} body=${ct.text.slice(0, 120)}`);
  }

  const bad = await postJson(gw, "/v1/messages", {
    model: "gpt-4o-paid",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  });
  if (
    bad.res.status === 404 &&
    bad.json?.type === "error" &&
    bad.json?.error?.type === "not_found_error" &&
    captured.length === beforeCount
  ) {
    ok("Anthropic error envelope preserves free-only model rejection");
  } else {
    fail(`Anthropic error envelope mismatch: status=${bad.res.status} body=${bad.text.slice(0, 160)}`);
  }
  await gw.close();
} catch (err) {
  fail(`Anthropic adapter test error: ${err?.message || err}`);
}

// 14. Fingerprint snapshot persistence/apply and safe reset.
try {
  const stateDir = fs.mkdtempSync(path.join(usageTmpRoot, "fp-"));
  const tools = CANONICAL_TOOL_NAMES.map((name) => ({
    name,
    description: `snapshot ${name}`,
    parameters: { type: "object", properties: { value: { type: "string" } } },
    strict: false,
  }));
  const snapshot = {
    version: 1,
    capturedAt: new Date().toISOString(),
    cliVersion: "2.6.7-test",
    source: "cli-capture",
    userAgent: "opencode/latest/2.6.7/cli",
    client: "cli",
    tools,
    responsesTools: tools,
    requestKeys: ["model", "messages"],
    responsesRequestKeys: ["model", "input"],
    headerNames: ["user-agent", "x-opencode-client"],
  };
  saveFingerprintSnapshot(stateDir, snapshot);
  const loaded = loadFingerprintSnapshot(stateDir);
  const applied = applyFingerprintSnapshot(loaded);
  const identity = getClientIdentity();
  const names = getFingerprintNames();
  if (
    loaded &&
    applied &&
    identity.userAgent === "opencode/latest/2.6.7/cli" &&
    identity.client === "cli" &&
    JSON.stringify(names) === JSON.stringify(CANONICAL_TOOL_NAMES)
  ) {
    ok("fingerprint snapshot persists and applies CLI identity + dynamic tool roster");
  } else {
    fail(`fingerprint apply mismatch: loaded=${Boolean(loaded)} applied=${applied} identity=${JSON.stringify(identity)}`);
  }
  resetCanonicalTools();
  const resetIdentity = getClientIdentity();
  if (
    resetIdentity.userAgent === "opencode/latest/2.6.7/desktop" &&
    resetIdentity.client === "desktop" &&
    JSON.stringify(getFingerprintNames()) === JSON.stringify(CANONICAL_TOOL_NAMES)
  ) {
    ok("fingerprint registry resets cleanly to the bundled 12-tool default");
  } else {
    fail(`fingerprint reset mismatch: ${JSON.stringify(resetIdentity)}`);
  }
} catch (err) {
  resetCanonicalTools();
  fail(`fingerprint test error: ${err?.message || err}`);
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
