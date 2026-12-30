#!/usr/bin/env bun
// Offline dynamic fingerprint capture from the installed OpenCode CLI.
// Starts a loopback mock inference server, runs `opencode run --standalone`
// against it in an isolated temporary HOME, records the real request shape
// (headers identity, body fields, tool schemas) and writes a sanitized
// fingerprint.json. No API keys, session ids or user prompts are stored.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
let outFile = null;
let cliArg = null;
let timeoutMs = 20_000;
let quiet = false;
let jsonOut = false;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--out") outFile = args[++i] || null;
  else if (a.startsWith("--out=")) outFile = a.slice("--out=".length);
  else if (a === "--cli") cliArg = args[++i] || null;
  else if (a.startsWith("--cli=")) cliArg = a.slice("--cli=".length);
  else if (a === "--timeout-ms") timeoutMs = Number(args[++i]) || timeoutMs;
  else if (a.startsWith("--timeout-ms=")) timeoutMs = Number(a.slice("--timeout-ms=".length)) || timeoutMs;
  else if (a === "--quiet" || a === "-q") quiet = true;
  else if (a === "--json") jsonOut = true;
}

const HOME = process.env.HOME || os.homedir();
const stateRoot = process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state");
if (!outFile) outFile = path.join(stateRoot, "free-oc", "fingerprint.json");

function log(...values) {
  if (!quiet) console.error(...values);
}

function findCli() {
  if (cliArg) return cliArg;
  const candidates = [];
  if (process.env.OPENCODE_BIN) candidates.push(process.env.OPENCODE_BIN);
  if (typeof Bun !== "undefined" && Bun.which) {
    const which = Bun.which("opencode");
    if (which) candidates.push(which);
  }
  candidates.push(
    path.join(HOME, ".opencode", "bin", "opencode"),
    path.join(HOME, ".local", "bin", "opencode")
  );
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      fs.statSync(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

const cli = findCli();
if (!cli) {
  console.error("[capture] OpenCode CLI not found (set OPENCODE_BIN or install it)");
  process.exit(1);
}

function cliVersion(bin) {
  try {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
    const text = `${r.stdout || ""} ${r.stderr || ""}`;
    const match = text.match(/(\d+\.\d+\.\d+)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

const CHAT_MODEL = "deepseek-v4.1-flash-free";
const RESPONSES_MODEL = "muse-ember-1.1-free";
const chatConfig = {
  modelID: CHAT_MODEL,
  type: "chat",
  family: "deepseek-flash-free",
  name: "DeepSeek V4.1 Flash 1214 Free",
  releaseDate: "2026-12-14",
  package: "@opencode/ai/providers/openai-compatible",
  capabilities: {
    tools: true,
    input: ["text", "image"],
    output: ["text"],
    reasoning: { supported: true, toggle: true, effort: ["low", "high", "max"] },
    temperature: true,
  },
  variants: [
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "high", settings: { reasoningEffort: "high" } },
    { id: "max", settings: { reasoningEffort: "max" } },
  ],
  cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  limit: { context: 200000, output: 32000 },
};
const responsesConfig = {
  modelID: RESPONSES_MODEL,
  type: "chat",
  family: "muse-ember-free",
  name: "Muse Ember 1.1 Free",
  releaseDate: "2026-12-08",
  package: "@opencode/ai/providers/openai/responses",
  capabilities: {
    tools: true,
    input: ["text", "image"],
    output: ["text"],
    reasoning: { supported: true, toggle: true, effort: ["minimal", "low", "medium", "high", "xhigh", "max"] },
    temperature: true,
  },
  variants: ["minimal", "low", "medium", "high", "xhigh", "max"].map((id) => ({
    id,
    settings: { reasoningEffort: id, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] },
  })),
  cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  limit: { context: 1048576, output: 270000 },
};

const captured = new Map();

function captureFor(runId) {
  if (!captured.has(runId)) captured.set(runId, []);
  return captured.get(runId);
}

const mock = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/r\/([^/]+)(\/.*)$/);
    if (!m) return new Response("not found", { status: 404 });
    const runId = m[1];
    const rest = m[2];
    if (req.method === "GET" && rest.endsWith("/models")) {
      return Response.json({
        object: "list",
        data: [
          { id: CHAT_MODEL, object: "model", created: 0, owned_by: "capture" },
          { id: RESPONSES_MODEL, object: "model", created: 0, owned_by: "capture" },
        ],
      });
    }
    if (req.method === "POST") {
      const raw = await req.text();
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      const headers = {};
      req.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      captureFor(runId).push({
        at: Date.now(),
        path: rest,
        headers,
        body,
        rawLen: raw.length,
      });
      return Response.json(
        { error: { message: "capture complete", type: "invalid_request_error", code: 400 } },
        { status: 400 }
      );
    }
    return new Response("not found", { status: 404 });
  },
});

function makeRunDir(runId) {
  const base = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir();
  const root = fs.mkdtempSync(path.join(base, "free-oc-capture-"));
  for (const sub of ["config/opencode", "data", "state", "cache", "work"]) {
    fs.mkdirSync(path.join(root, sub), { recursive: true });
  }
  const config = {
    $schema: "https://opencode.ai/config.json",
    providers: {
      capture: {
        name: "Capture",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${mock.port}/r/${runId}/v1`,
          apiKey: "public",
          provider: "capture",
        },
        models: {
          [CHAT_MODEL]: chatConfig,
          [RESPONSES_MODEL]: responsesConfig,
        },
      },
    },
    model: `capture/${CHAT_MODEL}#max`,
  };
  fs.writeFileSync(path.join(root, "config/opencode/opencode.json"), JSON.stringify(config, null, 2));
  const env = { ...process.env };
  for (const key of [
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_MODEL",
    "OPENCODE_PROVIDER",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    delete env[key];
  }
  env.HOME = root;
  env.XDG_CONFIG_HOME = path.join(root, "config");
  env.XDG_DATA_HOME = path.join(root, "data");
  env.XDG_STATE_HOME = path.join(root, "state");
  env.XDG_CACHE_HOME = path.join(root, "cache");
  env.OPENCODE_DISABLE_FREE_MODELS = "1";
  env.NO_PROXY = "127.0.0.1,localhost,::1";
  env.no_proxy = env.NO_PROXY;
  return { root, work: path.join(root, "work"), env };
}

function runCli(runId, modelRef, kind) {
  const dir = makeRunDir(runId);
  const list = captureFor(runId);
  return new Promise((resolve) => {
    let settled = false;
    let killedByUs = false;
    const started = Date.now();
    const child = spawn(
      cli,
      ["run", "--standalone", "--format", "json", "-m", modelRef, "Reply with OK"],
      { cwd: dir.work, env: dir.env, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    const maybePrimary = () => {
      const endpoint = kind === "chat" ? "/v1/chat/completions" : "/v1/responses";
      const hasPrimary = list.some(
        (c) => c.path === endpoint && Array.isArray(c.body?.tools) && c.body.tools.length >= 6
      );
      if (hasPrimary && !settled) {
        // We already have the exact primary request; give the CLI a brief
        // moment to exit on the 400 response, then terminate it.
        const t = setTimeout(() => {
          if (!settled) {
            killedByUs = true;
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, 600);
        t.unref?.();
      }
    };
    const watcher = setInterval(maybePrimary, 150);
    const totalTimer = setTimeout(() => {
      if (!settled) {
        killedByUs = true;
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, timeoutMs);
    const done = () => {
      if (settled) return;
      settled = true;
      clearInterval(watcher);
      clearTimeout(totalTimer);
      try {
        fs.rmSync(dir.root, { recursive: true, force: true });
      } catch {}
      resolve({
        runId,
        kind,
        modelRef,
        durationMs: Date.now() - started,
        exitCode: child.exitCode,
        killedByUs,
        stdout: stdout.slice(0, 400),
        stderr: stderr.slice(0, 400),
        requests: list.slice(),
      });
    };
    child.on("close", done);
    child.on("error", (err) => {
      stderr += String(err?.message || err);
      done();
    });
  });
}

function normalizeToolList(tools) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(tools)) return out;
  for (const raw of tools) {
    if (!raw || typeof raw !== "object") continue;
    const fn = raw.function && typeof raw.function === "object" ? raw.function : raw;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name || seen.has(name)) continue;
    if (!fn.parameters || typeof fn.parameters !== "object") continue;
    seen.add(name);
    out.push({
      name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: structuredClone(fn.parameters),
      strict: false,
    });
  }
  return out;
}

function pickBest(requests, endpoint) {
  const matching = requests.filter((r) => r.path === endpoint && r.body && typeof r.body === "object");
  if (matching.length === 0) return null;
  const scored = matching.map((r) => ({
    r,
    tools: Array.isArray(r.body.tools) ? r.body.tools.length : 0,
    bytes: JSON.stringify(r.body).length,
  }));
  scored.sort((a, b) => b.tools - a.tools || b.bytes - a.bytes);
  return scored[0].r;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .join("\n");
  }
  return "";
}

async function main() {
  const version = cliVersion(cli);
  log(`[capture] CLI: ${cli} (version ${version || "unknown"})`);
  log(`[capture] mock server on 127.0.0.1:${mock.port}`);
  const chatRun = await runCli("chat", `capture/${CHAT_MODEL}#max`, "chat");
  const respRun = await runCli("responses", `capture/${RESPONSES_MODEL}#max`, "responses");

  const chatBest = pickBest(chatRun.requests, "/v1/chat/completions") || pickBest(chatRun.requests, "/chat/completions");
  const respBest = pickBest(respRun.requests, "/v1/responses") || pickBest(respRun.requests, "/responses");
  const chatTools = normalizeToolList(chatBest?.body?.tools);
  const responsesTools = normalizeToolList(respBest?.body?.tools);

  if (!chatBest && !respBest) {
    throw new Error(
      `no CLI request captured (chat exit ${chatRun.exitCode}, responses exit ${respRun.exitCode}): ${chatRun.stderr || respRun.stderr}`
    );
  }
  let tools = chatTools;
  if (tools.length === 0) {
    // Responses flat tools map 1:1 to chat function tools.
    tools = responsesTools;
  }
  if (responsesTools.length === 0) responsesTools.push(...tools);
  if (tools.length === 0) throw new Error("captured requests contained no tool definitions");

  const primary = chatBest || respBest;
  const headers = primary.headers || {};
  const fallbackHeaders = respBest?.headers || {};
  const userAgent =
    headers["user-agent"] || fallbackHeaders["user-agent"] || "opencode/latest/latest/desktop";
  const client =
    headers["x-opencode-client"] || fallbackHeaders["x-opencode-client"] || "desktop";
  const chatBody = chatBest?.body || {};
  const respBody = respBest?.body || {};
  const sysMessages = Array.isArray(chatBody.messages)
    ? chatBody.messages.filter((m) => m && (m.role === "system" || m.role === "developer"))
    : [];
  const sysText = contentText(sysMessages[0]?.content);
  const bodyDefaults = {};
  for (const [key, value] of Object.entries(chatBody)) {
    if (key === "messages" || key === "tools" || key === "model") continue;
    if (value === null || typeof value !== "object") bodyDefaults[key] = value;
  }

  const snapshot = {
    version: 1,
    capturedAt: new Date().toISOString(),
    cliVersion: version,
    source: "cli-capture",
    userAgent,
    client,
    tools,
    responsesTools,
    requestKeys: Object.keys(chatBody),
    responsesRequestKeys: Object.keys(respBody),
    headerNames: Object.keys(headers),
    system: {
      messageCount: Array.isArray(chatBody.messages) ? chatBody.messages.length : 0,
      systemChars: sysText.length,
      hasEnvBlock: /<env>[\s\S]*?Working directory:/.test(sysText),
      hasSkills: /<available_skills>/.test(sysText),
      hasPlaceholderNote: /Do not call the/.test(sysText),
    },
    bodyDefaults,
    toolsCaptured: {
      chat: chatRun.requests.length,
      responses: respRun.requests.length,
      chatTools: chatTools.length,
      responsesTools: responsesTools.length,
    },
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
  const tmp = `${outFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, outFile);
  const summary = {
    ok: true,
    outFile,
    cliVersion: version,
    userAgent,
    client,
    tools: tools.map((t) => t.name),
    responsesTools: responsesTools.map((t) => t.name),
    requestKeys: snapshot.requestKeys,
    responsesRequestKeys: snapshot.responsesRequestKeys,
    system: snapshot.system,
    toolsCaptured: snapshot.toolsCaptured,
  };
  if (jsonOut) console.log(JSON.stringify(summary));
  else if (!quiet) {
    console.log(`[capture] wrote ${outFile}`);
    console.log(`[capture] UA: ${userAgent} · client: ${client} · tools: ${tools.length} (${tools.map((t) => t.name).join(",")})`);
  }
}

try {
  await main();
  mock.stop(true);
  process.exit(0);
} catch (err) {
  try {
    mock.stop(true);
  } catch {}
  console.error(`[capture] failed: ${err?.message || err}`);
  process.exit(1);
}
