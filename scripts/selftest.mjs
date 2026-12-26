#!/usr/bin/env bun
// Offline self-test for the Free OC gateway's anti-limit behaviour.
// Starts a local fake upstream, then checks:
//   - exact outgoing payload (forced SSE, max effort, tools, env, session ids)
//   - 429 recovery with exponential backoff and a fresh session id
//   - automatic fallback to another free model with unsupported effort stripped
//   - concurrency cap + request spacing without deadlocks
// No network access is used by this test.
import { startGateway } from "../gateway/app.ts";
import { fallbackModelList, PREFERRED_MODEL_ID } from "../gateway/models.ts";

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
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  };
  return new Response(
    `data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "Content-Type": "text/event-stream" } }
  );
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info() {}, warn() {} };

async function startTestGateway(opts = {}) {
  return startGateway({
    host: "127.0.0.1",
    port: 0,
    upstreamBase: `http://127.0.0.1:${stub.port}`,
    catalogUrl: `http://127.0.0.1:${stub.port}/api.json`,
    discover: false,
    models: fallbackModelList(),
    minIntervalMs: 0,
    maxAttempts: 1,
    logger: quiet,
    ...opts,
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
  if (
    res.status === 200 &&
    res.headers.get("content-type")?.includes("text/html") &&
    /<html[^>]*lang="en"/i.test(html) &&
    html.includes("Free OC Gateway") &&
    html.includes("DeepSeek V4.1 Flash 1214 Free") &&
    html.includes("Model catalog")
  ) {
    ok("English status page renders at /");
  } else {
    fail(`status page check failed: HTTP ${res.status}`);
  }
  await gw.close();
} catch (err) {
  fail(`status page test error: ${err?.message || err}`);
}

stub.stop(true);
console.log("");
if (failures.length === 0) {
  console.log("ALL OFFLINE SELF-TESTS PASSED");
  process.exit(0);
} else {
  console.log(`${failures.length} SELF-TEST(S) FAILED`);
  process.exit(1);
}
