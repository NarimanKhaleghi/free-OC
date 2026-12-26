// Free OC gateway: a small local OpenAI-compatible server for OpenCode's
// free models. Runs under Bun and speaks the official client request shape to
// the upstream inference gateway.
import dns from "node:dns";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";

// See server.ts: prefer the healthy IPv4 path when the host is dual-stack.
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}
import path from "node:path";
import crypto from "node:crypto";
import {
  DEFAULT_USER_AGENT,
  SESSION_ID_RE,
  SseDecoder,
  CompletionAggregator,
  buildUpstreamHeaders,
  createTraceIds,
  generateSessionId,
  getToolName,
  prepareUpstreamPayload,
  projectIdFor,
  restoreToolAliasesInEvent,
} from "./protocol.ts";
import {
  DEFAULT_CATALOG_URL,
  PREFERRED_MODEL_ID,
  discoverFreeModels,
  fallbackModelList,
  opencodePackageFor,
  variantsForModel,
  type ModelInfo,
} from "./models.ts";
import { renderPanel } from "./panel.ts";
import { UsageStore, defaultUsageStateDir, type UsageData } from "./usage.ts";

export const GATEWAY_VERSION = "1.0.0";
export const GATEWAY_PROVIDER = "free-oc-gateway";
export const DEFAULT_UPSTREAM_BASE = "https://opencode.ai/inference/openai/v1";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 20129;

const MAX_BODY_BYTES = 30 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;
const MODEL_DISCOVERY_TTL_MS = 60 * 60 * 1000;
const SESSION_TTL_MS = 3 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const DEFAULT_FALLBACK_MODELS = [
  "big-pickle",
  "mimo-v2.6-flash-free",
  "flint-v1.1-free",
  "hy4-flash-free",
  "muse-ember-1.1-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "iceman-free",
];

export interface LastErrorInfo {
  at: string;
  status: number;
  type: string;
  message: string;
  logId: string | null;
  ipAbuse: boolean;
}

export interface GatewayState {
  runtime: string;
  config: {
    maxConcurrency: number;
    minIntervalMs: number;
    maxAttempts: number;
    fallbackEnabled: boolean;
    fallbackModels: string[];
    autoSyncConfig: boolean;
  };
  stats: {
    requests: number;
    completed: number;
    failed: number;
    retries: number;
    fallbacks: number;
  };
  gate: {
    status: "unknown" | "open" | "throttled" | "blocked" | "error";
    lastSuccessAt: string | null;
    lastError: LastErrorInfo | null;
  };
  models: ModelInfo[];
  modelsSource: "bundled" | "catalog";
  usage: UsageData;
}

export interface Logger {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
}

export interface StartGatewayOptions {
  host?: string;
  port?: number;
  upstreamBase?: string;
  catalogUrl?: string;
  discover?: boolean;
  discoveryTtlMs?: number;
  cwd?: string;
  models?: ModelInfo[];
  logger?: Logger;
  maxConcurrency?: number;
  minIntervalMs?: number;
  maxAttempts?: number;
  fallbackEnabled?: boolean;
  fallbackModels?: string[];
  autoSyncConfig?: boolean;
  usageStateDir?: string | null;
}

export interface RunningGateway {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  state: GatewayState;
  refreshModels: () => Promise<void>;
  close: () => Promise<void>;
}

interface SessionEntry {
  sid: string;
  lastUsed: number;
}

class SessionStore {
  private map = new Map<string, SessionEntry>();

  get size(): number {
    return this.map.size;
  }

  getOrCreate(key: string): string {
    const now = Date.now();
    const existing = this.map.get(key);
    if (existing && now - existing.lastUsed < SESSION_TTL_MS) {
      existing.lastUsed = now;
      return existing.sid;
    }
    const sid = generateSessionId();
    this.set(key, sid, now);
    return sid;
  }

  regenerate(key: string): string {
    const sid = generateSessionId();
    this.set(key, sid, Date.now());
    return sid;
  }

  private set(key: string, sid: string, now: number): void {
    this.map.delete(key);
    this.map.set(key, { sid, lastUsed: now });
    if (this.map.size <= MAX_SESSIONS) return;
    const entries = [...this.map.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    const removeCount = this.map.size - MAX_SESSIONS;
    for (let i = 0; i < removeCount; i++) this.map.delete(entries[i][0]);
  }
}

class RequestPacer {
  private active = 0;
  private waiters: Array<() => void> = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastStart = 0;
  private pausedUntil = 0;

  constructor(private maxConcurrent: number, private minIntervalMs: number) {}

  /** Push back every queued request after a throttle response. */
  pause(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.min(60_000, ms));
    this.arm();
  }

  async acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      this.waiters.push(() => {
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          this.active = Math.max(0, this.active - 1);
          this.pump();
        };
        resolve(release);
      });
      this.pump();
    });
  }

  private arm(delayMs?: number): void {
    if (this.timer || this.waiters.length === 0) return;
    const now = Date.now();
    const earliest = Math.max(this.pausedUntil, this.lastStart + this.minIntervalMs);
    const delay = delayMs ?? Math.max(1, earliest - now);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, delay);
    this.timer.unref?.();
  }

  private pump(): void {
    if (this.timer || this.waiters.length === 0) return;
    if (this.active >= this.maxConcurrent) return;
    const now = Date.now();
    const earliest = Math.max(this.pausedUntil, this.lastStart + this.minIntervalMs);
    if (now < earliest) {
      this.arm(earliest - now);
      return;
    }
    const wake = this.waiters.shift();
    if (!wake) return;
    this.active += 1;
    this.lastStart = now;
    wake();
    if (this.waiters.length > 0) {
      if (this.active < this.maxConcurrent && this.minIntervalMs <= 0 && Date.now() >= this.pausedUntil) {
        this.pump();
      } else {
        this.arm();
      }
    }
  }
}

function numberEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

function isGitRepo(directory: string): boolean {
  let dir = path.resolve(directory);
  while (true) {
    try {
      fs.statSync(path.join(dir, ".git"));
      return true;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function jsonResponse(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(text)),
    ...headers,
  });
  res.end(text);
}

function readRequestBody(req: http.IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (err: Error | null) => {
      if (done) return;
      done = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      if (err) reject(err);
      else resolve(Buffer.concat(chunks));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        finish(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(null);
    const onError = (err: Error) => finish(err);
    const onAborted = () => finish(new Error("Request aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function safeParseJson(text: string): any | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sessionKeyFor(req: http.IncomingMessage, body: Record<string, any>): string {
  for (const name of [
    "x-opencode-session",
    "x-opencode-session-id",
    "x-session-id",
    "x-session-affinity",
    "session-id",
  ]) {
    const value = req.headers[name];
    if (typeof value === "string" && value.trim()) return `hdr:${value.trim().slice(0, 256)}`;
  }
  const sample = JSON.stringify(body?.messages?.slice?.(0, 2) ?? body?.messages ?? []).slice(0, 2048);
  return `msg:${crypto.createHash("sha1").update(sample).digest("hex")}`;
}

function requestLogId(headers: Headers): string | null {
  return headers.get("x-opencode-log-id") || headers.get("x-request-id") || null;
}

function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const text = String(raw).trim();
  if (/^\d+$/.test(text)) {
    const secs = Number(text);
    return secs > 0 ? Math.min(30_000, secs * 1000) : null;
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  const delta = at - Date.now();
  return delta > 0 ? Math.min(30_000, delta) : null;
}

function parseUpstreamError(status: number, text: string, json: any | null, headers: Headers): LastErrorInfo {
  const type = String(json?.error?.type || json?.type || (status === 429 ? "FreeUsageLimitError" : "upstream_error"));
  const message = String(json?.error?.message || json?.message || text.slice(0, 600) || `HTTP ${status}`);
  const ipAbuse = /abusive traffic|detect abuse/i.test(message) || /abusive traffic|detect abuse/i.test(text);
  return {
    at: new Date().toISOString(),
    status,
    type,
    message,
    logId: requestLogId(headers),
    ipAbuse,
  };
}

function shouldRetry(info: LastErrorInfo): boolean {
  if (info.ipAbuse) return false;
  return info.status === 0 || info.status === 403 || info.status === 426 || info.status === 429 || info.status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function adaptPayloadForModel(
  clientBody: Record<string, any>,
  targetModel: string,
  info: ModelInfo | null,
  opts: { directory: string; isGitRepo: boolean }
): ReturnType<typeof prepareUpstreamPayload> {
  const supportedEffort = info?.reasoning_options?.find((o) => o.type === "effort")?.values || [];
  const body = { ...clientBody, model: targetModel };
  if (body.reasoning_effort !== undefined) {
    if (supportedEffort.length === 0 || !supportedEffort.includes(String(body.reasoning_effort))) {
      delete body.reasoning_effort;
    }
  }
  return prepareUpstreamPayload(body, { ...opts, modelInfo: info });
}

function allowedHost(host: string, reqHost: string | undefined): boolean {
  if (!reqHost) return false;
  const clean = reqHost.toLowerCase().replace(/:\d+$/, "");
  const loopback = host.toLowerCase().replace(/^\[|\]$/g, "");
  return clean === loopback || clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

export async function startGateway(options: StartGatewayOptions = {}): Promise<RunningGateway> {
  const host = options.host || DEFAULT_HOST;
  const requestedPort = options.port === undefined ? DEFAULT_PORT : options.port;
  const upstreamBase = (options.upstreamBase || DEFAULT_UPSTREAM_BASE).replace(/\/+$/, "");
  const catalogUrl = options.catalogUrl || DEFAULT_CATALOG_URL;
  const cwd = options.cwd || process.cwd();
  const logger: Logger = options.logger || { info: console.log, warn: console.warn };
  const userAgent = DEFAULT_USER_AGENT;
  const projectId = projectIdFor(cwd);
  const gitRepo = isGitRepo(cwd);
  const sessions = new SessionStore();
  const config = {
    maxConcurrency: options.maxConcurrency ?? numberEnv("FREE_OC_MAX_CONCURRENCY", 2, 1, 16),
    minIntervalMs: options.minIntervalMs ?? numberEnv("FREE_OC_MIN_INTERVAL_MS", 200, 0, 5000),
    maxAttempts: options.maxAttempts ?? numberEnv("FREE_OC_MAX_ATTEMPTS", 3, 1, 6),
    fallbackEnabled: options.fallbackEnabled ?? process.env.FREE_OC_DISABLE_FALLBACK !== "1",
    fallbackModels: options.fallbackModels ?? (process.env.FREE_OC_FALLBACK_MODELS
      ? process.env.FREE_OC_FALLBACK_MODELS.split(",").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_FALLBACK_MODELS),
    autoSyncConfig: options.autoSyncConfig ?? process.env.FREE_OC_AUTO_SYNC_CONFIG !== "0",
  };
  const pacer = new RequestPacer(config.maxConcurrency, config.minIntervalMs);
  const usageStateDir =
    options.usageStateDir === undefined
      ? process.env.FREE_OC_USAGE_STATE_DIR || defaultUsageStateDir()
      : options.usageStateDir;
  const usageStore = new UsageStore(usageStateDir);

  const state: GatewayState = {
    runtime: `bun/${(globalThis as any).Bun?.version || process.versions.bun || process.version}`,
    config,
    stats: { requests: 0, completed: 0, failed: 0, retries: 0, fallbacks: 0 },
    gate: { status: "unknown", lastSuccessAt: null, lastError: null },
    models: options.models ? options.models.map((m) => ({ ...m })) : fallbackModelList(),
    modelsSource: "bundled",
    usage: usageStore.snapshot(),
  };

  function recordUsage(modelId: string, usage: unknown): void {
    usageStore.record(modelId, usage);
    state.usage = usageStore.snapshot();
  }

  function modelInfo(id: string): ModelInfo | null {
    return state.models.find((m) => m.id === id) || null;
  }

  function recordSuccess(): void {
    state.gate.status = "open";
    state.gate.lastSuccessAt = new Date().toISOString();
    state.gate.lastError = null;
  }

  function recordFailure(info: LastErrorInfo): void {
    state.gate.lastError = info;
    if (info.ipAbuse) state.gate.status = "blocked";
    else if (info.status === 429 || info.status === 403 || info.status === 426) state.gate.status = "throttled";
    else state.gate.status = "error";
  }

  let configSyncInFlight = false;

  async function syncOpencodeConfig(models: ModelInfo[]): Promise<void> {
    if (!config.autoSyncConfig || configSyncInFlight) return;
    const script = path.resolve(import.meta.dir, "..", "scripts", "configure-opencode.mjs");
    if (!fs.existsSync(script)) return;
    configSyncInFlight = true;
    let tmpDir: string | null = null;
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "free-oc-models-"));
      const modelsFile = path.join(tmpDir, "models.json");
      const payload = {
        data: models.map((m) => ({
          ...m,
          object: "model",
          created: 0,
          owned_by: "opencode",
          package: opencodePackageFor(m),
          variants: variantsForModel(m),
        })),
      };
      fs.writeFileSync(modelsFile, JSON.stringify(payload), { mode: 0o600 });
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [script, "--quiet", "--models-file", modelsFile], {
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += String(d)));
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.on("error", (err) => resolve({ code: 1, stdout, stderr: String(err?.message || err) }));
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
      if (result.code !== 0) {
        logger.warn(`[free-oc] OpenCode config auto-sync failed: ${result.stderr.trim().slice(0, 300)}`);
      } else if (result.stdout.includes("changed")) {
        logger.info("[free-oc] OpenCode model catalog config auto-synced with discovered free models");
      }
    } catch (err: any) {
      logger.warn(`[free-oc] OpenCode config auto-sync skipped: ${err?.message || err}`);
    } finally {
      configSyncInFlight = false;
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {}
      }
    }
  }

  async function refreshModels(): Promise<void> {
    try {
      const found = await discoverFreeModels(upstreamBase, catalogUrl, userAgent);
      const before = state.models.map((m) => m.id).join(",");
      const after = found.map((m) => m.id).join(",");
      state.models = found;
      state.modelsSource = "catalog";
      if (before !== after) logger.info(`[free-oc] models refreshed: ${found.length} free models (${after})`);
      void syncOpencodeConfig(found);
    } catch (err: any) {
      logger.warn(`[free-oc] model discovery skipped (${err?.message || err}); using bundled catalog`);
    }
  }

  let discoveryTimer: ReturnType<typeof setInterval> | null = null;
  if (options.discover !== false) {
    void refreshModels();
    discoveryTimer = setInterval(() => void refreshModels(), options.discoveryTtlMs || MODEL_DISCOVERY_TTL_MS);
    discoveryTimer.unref?.();
  }

  interface UpstreamResult {
    status: number;
    text: string;
    json: any | null;
    info: LastErrorInfo;
    headers: Headers;
  }

  async function postUpstream(
    payload: Record<string, any>,
    sessionId: string,
    project: string,
    signal: AbortSignal
  ): Promise<{ ok: true; response: Response } | { ok: false; error: UpstreamResult }> {
    const release = await pacer.acquire();
    try {
      const headers = buildUpstreamHeaders({
        sessionId,
        projectId: project,
        client: "cli",
        userAgent,
        trace: createTraceIds(),
      });
      const response = await fetch(`${upstreamBase}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });
      if (response.ok) return { ok: true, response };
      const text = await response.text();
      const json = safeParseJson(text);
      // Throttle the shared pacer so concurrent requests do not pile onto a
      // 429 while this one is backing off.
      if (response.status === 429 || response.status === 403 || response.status === 426) {
        pacer.pause(retryAfterMs(response.headers) ?? 1000);
      }
      return {
        ok: false,
        error: {
          status: response.status,
          text,
          json,
          info: parseUpstreamError(response.status, text, json, response.headers),
          headers: response.headers,
        },
      };
    } finally {
      release();
    }
  }

  async function handleCompletion(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = await readRequestBody(req);
    let clientBody: Record<string, any>;
    try {
      clientBody = JSON.parse(raw.toString("utf8"));
      if (!clientBody || typeof clientBody !== "object" || Array.isArray(clientBody)) throw new Error("body must be an object");
    } catch (err: any) {
      jsonResponse(res, 400, { error: { message: `Invalid JSON body: ${err.message}`, type: "invalid_request_error", code: 400 } });
      return;
    }
    if (typeof clientBody.model !== "string" || !clientBody.model.trim()) {
      jsonResponse(res, 400, { error: { message: "Missing required field: model", type: "invalid_request_error", code: 400 } });
      return;
    }
    if (!Array.isArray(clientBody.messages) || clientBody.messages.length === 0) {
      jsonResponse(res, 400, { error: { message: "Missing required field: messages", type: "invalid_request_error", code: 400 } });
      return;
    }

    const model = clientBody.model.trim();
    const info = modelInfo(model);
    const clientStream = clientBody.stream === true;
    if (process.env.FREE_OC_DEBUG === "1") {
      const sys = clientBody.messages.find((m: any) => m && (m.role === "system" || m.role === "developer"));
      logger.info(
        `[debug] headers session=${req.headers["x-opencode-session"] || "-"} sidHdr=${req.headers["x-opencode-session-id"] || "-"} proj=${req.headers["x-opencode-project"] || "-"}`
      );
      if (process.env.FREE_OC_DEBUG_FULL === "1") logger.info(`[debug-full] ${JSON.stringify(clientBody)}`);
      logger.info(
        `[debug] request ${clientStream ? "stream" : "nonstream"} model=${model} reasoning_effort=${clientBody.reasoning_effort ?? "-"} ` +
          `msgs=${clientBody.messages.length} roles=${clientBody.messages.map((m: any) => m?.role).join(",")} ` +
          `tools=[${(Array.isArray(clientBody.tools) ? clientBody.tools : []).map(getToolName).join(",")}] ` +
          `keys=[${Object.keys(clientBody).join(",")}] ` +
          `sysTail=${JSON.stringify(String(sys?.content ?? "").slice(-160))}`
      );
    }
    const sessionKey = sessionKeyFor(req, clientBody);
    let sid = sessions.getOrCreate(sessionKey);
    const downstreamProject = req.headers["x-opencode-project"];
    const project = typeof downstreamProject === "string" && /^[0-9a-f]{40}$/i.test(downstreamProject)
      ? downstreamProject.toLowerCase()
      : projectId;

    state.stats.requests += 1;
    let recordedUsage = false;
    const recordRequestUsage = (modelId: string, usage: unknown) => {
      if (recordedUsage) return;
      recordedUsage = true;
      recordUsage(modelId, usage);
    };

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(new Error("upstream timeout")), UPSTREAM_TIMEOUT_MS);
    const onClose = () => {
      if (!res.writableEnded) abortController.abort(new Error("client closed"));
    };
    res.on("close", onClose);

    let clientAborted = false;
    try {
      const prepareOpts = { directory: cwd, isGitRepo: gitRepo };
      const targets: Array<{ model: string; info: ModelInfo | null }> = [{ model, info }];
      if (config.fallbackEnabled && model === PREFERRED_MODEL_ID) {
        for (const fallbackId of config.fallbackModels) {
          if (fallbackId !== model && modelInfo(fallbackId)) targets.push({ model: fallbackId, info: modelInfo(fallbackId) });
        }
      }

      let upstream: Response | null = null;
      let prepared: ReturnType<typeof prepareUpstreamPayload> | null = null;
      let finalError: UpstreamResult | null = null;
      let activeTarget = targets[0];
      let stopRetrying = false;

      for (let t = 0; t < targets.length && !upstream && !stopRetrying; t++) {
        activeTarget = targets[t];
        const attempts = t === 0 ? config.maxAttempts : 1;
        for (let attempt = 0; attempt < attempts; attempt++) {
          if (attempt > 0 || t > 0) {
            sid = sessions.regenerate(sessionKey);
            state.stats.retries += 1;
          }
          const nextPrepared = adaptPayloadForModel(clientBody, activeTarget.model, activeTarget.info, prepareOpts);
          try {
            const outcome = await postUpstream(nextPrepared.payload, sid, project, abortController.signal);
            if (outcome.ok) {
              upstream = outcome.response;
              prepared = nextPrepared;
              state.stats.completed += 1;
              recordSuccess();
              if (t > 0) {
                state.stats.fallbacks += 1;
                logger.warn(`[free-oc] switched to fallback model ${activeTarget.model} after ${model} was throttled`);
              }
              break;
            }
            const err = outcome.error;
            recordFailure(err.info);
            finalError = err;
            logger.warn(
              `[free-oc] upstream attempt ${attempt + 1}/${attempts} (${activeTarget.model}) failed: HTTP ${err.status} ${err.info.type}` +
                `${err.info.logId ? ` (log ${err.info.logId})` : ""}: ${err.info.message.slice(0, 240)}`
            );
            if (err.info.ipAbuse) {
              stopRetrying = true;
              break;
            }
            if (attempt + 1 < attempts && shouldRetry(err.info)) {
              const retryAfter = retryAfterMs(err.headers);
              const delay = Math.max(retryAfter ?? 0, Math.min(8000, 800 * 2 ** attempt));
              logger.warn(`[free-oc] backing off ${delay} ms then retrying ${activeTarget.model} with a fresh session`);
              await sleep(delay);
              continue;
            }
            break;
          } catch (err: any) {
            if (abortController.signal.aborted) {
              if (String(abortController.signal.reason?.message || "").includes("client closed")) {
                clientAborted = true;
                return;
              }
              const errInfo: LastErrorInfo = {
                at: new Date().toISOString(),
                status: 504,
                type: "timeout",
                message: "Upstream request timed out",
                logId: null,
                ipAbuse: false,
              };
              recordFailure(errInfo);
              finalError = {
                status: 504,
                text: JSON.stringify({ error: { message: errInfo.message, type: errInfo.type, code: 504 } }),
                json: null,
                info: errInfo,
                headers: new Headers(),
              };
              stopRetrying = true;
              break;
            }
            const errInfo: LastErrorInfo = {
              at: new Date().toISOString(),
              status: 0,
              type: "network_error",
              message: String(err?.message || err),
              logId: null,
              ipAbuse: false,
            };
            recordFailure(errInfo);
            finalError = {
              status: 502,
              text: JSON.stringify({ error: { message: errInfo.message, type: errInfo.type, code: 502 } }),
              json: null,
              info: errInfo,
              headers: new Headers(),
            };
            if (attempt + 1 < attempts) {
              const delay = Math.min(4000, 1000 * 2 ** attempt);
              logger.warn(`[free-oc] upstream fetch failed (${errInfo.message}); retrying in ${delay} ms`);
              await sleep(delay);
              continue;
            }
            break;
          }
        }
      }

      if (!upstream) {
        state.stats.failed += 1;
      }
      if (process.env.FREE_OC_DEBUG === "1") {
        logger.info(`[debug] result ${clientStream ? "stream" : "nonstream"} ${upstream ? "upstream-ok" : `failed:${finalError?.info.type || "unknown"}`}`);
      }
      const extraHeaders: Record<string, string> = {};
      if (upstream && activeTarget.model !== model) extraHeaders["X-FreeOC-Model"] = activeTarget.model;
      if (finalError?.info.ipAbuse) extraHeaders["X-FreeOC-Gate"] = "ip-abuse";
      if (finalError?.status === 429) extraHeaders["Retry-After"] = "1";

      if (!upstream && finalError) {
        const errorBody = finalError.json ?? {
          error: { message: finalError.info.message, type: finalError.info.type, code: finalError.status },
        };
        jsonResponse(res, finalError.status, errorBody, extraHeaders);
        return;
      }
      if (!upstream || !prepared) {
        jsonResponse(res, 502, { error: { message: "No upstream response", type: "upstream_error", code: 502 } }, extraHeaders);
        return;
      }

      const contentType = upstream.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream") || !upstream.body) {
        // Rare non-SSE success: proxy JSON or adapt to client stream mode.
        const text = await upstream.text();
        const json = safeParseJson(text);
        recordRequestUsage(activeTarget.model, json?.usage ?? null);
        if (clientStream) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            ...extraHeaders,
          });
          const choice = json?.choices?.[0];
          if (choice?.message) {
            res.write(
              `data: ${JSON.stringify({
                id: json.id,
                object: "chat.completion.chunk",
                created: json.created,
                model: json.model || activeTarget.model,
                choices: [{ index: 0, delta: choice.message, finish_reason: choice.finish_reason || "stop" }],
              })}\n\n`
            );
          }
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          jsonResponse(res, 200, json ?? text, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
        }
        return;
      }

      const decoder = new SseDecoder();
      const reader = upstream.body.getReader();
      const textDecoder = new TextDecoder();

      if (clientStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
          ...extraHeaders,
        });
        let doneSent = false;
        let streamError: LastErrorInfo | null = null;
        let lastUsage: unknown = null;
        let streamHadError = false;

        const forwardEvents = (events: ReturnType<SseDecoder["push"]>) => {
          for (const event of events) {
            if (event.done) {
              if (!doneSent) {
                res.write("data: [DONE]\n\n");
                doneSent = true;
              }
              continue;
            }
            if (!event.json) continue;
            if (event.json.error) {
              streamHadError = true;
              const text = JSON.stringify(event.json);
              streamError = {
                at: new Date().toISOString(),
                status: 502,
                type: String(event.json?.error?.type || "stream_error"),
                message: String(event.json?.error?.message || text),
                logId: null,
                ipAbuse: /abusive traffic|detect abuse/i.test(text),
              };
              recordFailure(streamError);
              state.stats.failed += 1;
              logger.warn(`[free-oc] upstream stream error (${streamError.type}): ${text.slice(0, 240)}`);
              res.write(`data: ${text}\n\n`);
              continue;
            }
            if (event.json.usage && typeof event.json.usage === "object") lastUsage = event.json.usage;
            const transformed = restoreToolAliasesInEvent(event.json, prepared!.aliasToOriginal);
            const isUsageOnlyChunk =
              transformed.usage &&
              (!Array.isArray(transformed.choices) || transformed.choices.length === 0);
            if (isUsageOnlyChunk && !prepared!.clientWantsUsage) continue;
            res.write(`data: ${JSON.stringify(transformed)}\n\n`);
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) forwardEvents(decoder.push(textDecoder.decode(value, { stream: true })));
            if (doneSent) break;
          }
          if (!doneSent) {
            forwardEvents(decoder.push(textDecoder.decode()));
            forwardEvents(decoder.finish());
          }
        } catch (err: any) {
          if (abortController.signal.aborted) {
            clientAborted = true;
            return;
          }
          streamHadError = true;
          logger.warn(`[free-oc] upstream stream read error: ${err?.message || err}`);
          if (!res.writableEnded) {
            const payload = { error: { message: String(err?.message || err), type: "stream_error", code: 502 } };
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          }
        } finally {
          try {
            await reader.cancel();
          } catch {}
        }
        if (!streamHadError) recordRequestUsage(activeTarget.model, lastUsage);
        if (!doneSent && !res.writableEnded) res.write("data: [DONE]\n\n");
        if (!res.writableEnded) res.end();
        return;
      }

      // Non-streaming client: aggregate upstream SSE into one JSON response.
      const aggregator = new CompletionAggregator(prepared.aliasToOriginal, activeTarget.model);
      let streamError: LastErrorInfo | null = null;
      let eventCount = 0;
      const collectEvents = (events: ReturnType<SseDecoder["push"]>) => {
        for (const event of events) {
          if (event.done) continue;
          if (!event.json) continue;
          if (event.json.error) {
            const text = JSON.stringify(event.json);
            streamError = {
              at: new Date().toISOString(),
              status: 502,
              type: String(event.json?.error?.type || "stream_error"),
              message: String(event.json?.error?.message || text),
              logId: null,
              ipAbuse: /abusive traffic|detect abuse/i.test(text),
            };
            continue;
          }
          eventCount += 1;
          aggregator.add(event.json);
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) collectEvents(decoder.push(textDecoder.decode(value, { stream: true })));
        }
        collectEvents(decoder.push(textDecoder.decode()));
        collectEvents(decoder.finish());
      } catch (err: any) {
        if (abortController.signal.aborted) {
          clientAborted = true;
          return;
        }
        streamError = {
          at: new Date().toISOString(),
          status: 502,
          type: "stream_error",
          message: String(err?.message || err),
          logId: null,
          ipAbuse: false,
        };
      } finally {
        try {
          await reader.cancel();
        } catch {}
      }

      if (streamError) {
        recordFailure(streamError);
        state.stats.failed += 1;
        logger.warn(`[free-oc] upstream stream error (${streamError.type}): ${streamError.message.slice(0, 240)}`);
        const headers: Record<string, string> = { ...extraHeaders };
        if (streamError.ipAbuse) headers["X-FreeOC-Gate"] = "ip-abuse";
        jsonResponse(res, 502, { error: { message: streamError.message, type: streamError.type, code: 502 } }, headers);
        return;
      }
      if (eventCount === 0) {
        const errInfo: LastErrorInfo = {
          at: new Date().toISOString(),
          status: 502,
          type: "empty_stream",
          message: "Upstream returned an empty stream",
          logId: null,
          ipAbuse: false,
        };
        recordFailure(errInfo);
        state.stats.failed += 1;
        jsonResponse(res, 502, { error: { message: errInfo.message, type: errInfo.type, code: 502 } }, extraHeaders);
        return;
      }
      const finalJson = aggregator.finalize();
      recordRequestUsage(activeTarget.model, (finalJson as any).usage ?? null);
      jsonResponse(res, 200, finalJson, extraHeaders);
    } finally {
      clearTimeout(timeout);
      res.off("close", onClose);
      if (clientAborted) {
        try {
          res.destroy();
        } catch {}
      }
    }
  }

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${host}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && pathname === "/") {
      if (!allowedHost(host, req.headers.host)) {
        jsonResponse(res, 403, { error: { message: "Invalid Host header", type: "forbidden", code: 403 } });
        return;
      }
      const panel = renderPanel(state, {
        url: `http://${host.includes(":") ? `[${host}]` : host}:${(server.address() as any)?.port || requestedPort}`,
        upstream: upstreamBase,
        maxConcurrency: config.maxConcurrency,
        minIntervalMs: config.minIntervalMs,
        fallbackEnabled: config.fallbackEnabled,
        fallbackModels: config.fallbackModels,
        autoSyncConfig: config.autoSyncConfig,
        usageFile: usageStore.filePath,
        host,
        port: (server.address() as any)?.port || requestedPort,
      });
      jsonResponse(res, 200, panel, {
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
        "X-Content-Type-Options": "nosniff",
      });
      return;
    }

    if (req.method === "GET" && pathname === "/health") {
      jsonResponse(res, 200, {
        status: "ok",
        provider: GATEWAY_PROVIDER,
        version: GATEWAY_VERSION,
        runtime: state.runtime,
        upstream: upstreamBase,
        uptimeSec: Math.round(process.uptime()),
        models: state.models.map((m) => m.id),
        modelsSource: state.modelsSource,
        sessions: sessions.size,
        stats: state.stats,
        gate: state.gate,
        usage: {
          since: state.usage.since,
          updatedAt: state.usage.updatedAt,
          totals: state.usage.totals,
        },
        config: {
          maxConcurrency: config.maxConcurrency,
          minIntervalMs: config.minIntervalMs,
          maxAttempts: config.maxAttempts,
          fallbackEnabled: config.fallbackEnabled,
          fallbackModels: config.fallbackModels,
          autoSyncConfig: config.autoSyncConfig,
        },
      });
      return;
    }

    if (req.method === "GET" && (pathname === "/usage" || pathname === "/v1/usage")) {
      const snapshot = usageStore.snapshot();
      jsonResponse(res, 200, {
        object: "usage",
        provider: GATEWAY_PROVIDER,
        version: GATEWAY_VERSION,
        filePath: usageStore.filePath,
        activeModels: state.models.map((m) => ({ id: m.id, name: m.name })),
        ...snapshot,
      });
      return;
    }

    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
      jsonResponse(res, 200, {
        object: "list",
        data: state.models.map((m) => ({
          ...m,
          object: "model",
          created: 0,
          owned_by: "opencode",
          package: opencodePackageFor(m),
          variants: variantsForModel(m),
        })),
      });
      return;
    }

    if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
      await handleCompletion(req, res);
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    jsonResponse(res, 404, { error: { message: `Not found: ${req.method} ${pathname}`, type: "not_found", code: 404 } });
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err: any) => {
      logger.warn(`[free-oc] request handler error: ${err?.stack || err}`);
      if (!res.headersSent) {
        jsonResponse(res, 500, { error: { message: "Internal gateway error", type: "internal_error", code: 500 } });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : requestedPort;
  const actualHost = host.includes(":") ? `[${host}]` : host;

  return {
    server,
    host,
    port: actualPort,
    url: `http://${actualHost}:${actualPort}`,
    state,
    refreshModels,
    close: async () => {
      if (discoveryTimer) clearInterval(discoveryTimer);
      await new Promise<void>((resolve) => {
        (server as any).closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

export { PREFERRED_MODEL_ID, SESSION_ID_RE, effectiveMaxTokens };
