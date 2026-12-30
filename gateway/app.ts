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
  ResponsesAggregator,
  buildUpstreamHeaders,
  createTraceIds,
  generateSessionId,
  getToolName,
  prepareResponsesPayload,
  prepareUpstreamPayload,
  projectIdFor,
  restoreToolAliasesInEvent,
  restoreToolAliasesInResponsesEvent,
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
import {
  classifyUpstreamFailure,
  cooldownMsForFailure,
  retryAfterMs as retryAfterFromHeaders,
  type UpstreamFailureInfo,
} from "./errors.ts";
import {
  detectEgressLanes,
  egressRequest,
  publicEgressLanes,
  type EgressLane,
} from "./egress.ts";
import { QuotaLedger, isLaneWideError } from "./quota.ts";
import { getClientIdentity } from "./fingerprint-tools.ts";
import {
  applyFingerprintSnapshot,
  fingerprintSummary,
  loadFingerprintSnapshot,
  maybeCaptureFingerprint,
} from "./fingerprint.ts";
import {
  AnthropicStreamTranslator,
  anthropicErrorBody,
  anthropicToChatBody,
  chatCompletionToAnthropic,
  estimateAnthropicInputTokens,
} from "./anthropic.ts";

export const GATEWAY_VERSION = "1.1.0";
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

export type LastErrorInfo = UpstreamFailureInfo;

export interface GatewayState {
  runtime: string;
  config: {
    maxConcurrency: number;
    minIntervalMs: number;
    maxAttempts: number;
    fallbackEnabled: boolean;
    fallbackModels: string[];
    autoSyncConfig: boolean;
    inlineRetryMs: number;
    rotateSessionPerRequest: boolean;
  };
  stats: {
    requests: number;
    completed: number;
    failed: number;
    retries: number;
    fallbacks: number;
    sessionRotations: number;
    laneRotations: number;
    circuitSkips: number;
  };
  gate: {
    status: "unknown" | "open" | "throttled" | "blocked" | "error";
    lastSuccessAt: string | null;
    lastError: LastErrorInfo | null;
  };
  models: ModelInfo[];
  modelsSource: "bundled" | "catalog";
  usage: UsageData;
  egress: {
    lanes: ReturnType<typeof publicEgressLanes>;
    quota: ReturnType<QuotaLedger["summary"]>;
    lastLaneId: string | null;
  };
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
  egressLanes?: EgressLane[];
  captureFingerprint?: boolean;
  inlineRetryMs?: number;
  rotateSessionPerRequest?: boolean;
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
  const sample = JSON.stringify(
    body?.messages?.slice?.(0, 2) ?? body?.messages ?? body?.input ?? []
  ).slice(0, 2048);
  return `msg:${crypto.createHash("sha1").update(sample).digest("hex")}`;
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

function adaptResponsesPayloadForModel(
  clientBody: Record<string, any>,
  targetModel: string,
  info: ModelInfo | null,
  opts: { directory: string; isGitRepo: boolean },
  sessionId: string
): ReturnType<typeof prepareResponsesPayload> {
  const body = { ...clientBody, model: targetModel };
  return prepareResponsesPayload(body, { ...opts, modelInfo: info, sessionId });
}

function supportedEffortFor(info: ModelInfo | null, effort: unknown): string | null {
  if (typeof effort !== "string" || !effort) return null;
  const values = info?.reasoning_options?.find((o) => o.type === "effort")?.values || [];
  return values.length > 0 && values.includes(effort) ? effort : null;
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
    inlineRetryMs: options.inlineRetryMs ?? numberEnv("FREE_OC_INLINE_RETRY_MS", 8000, 0, 30000),
    rotateSessionPerRequest:
      options.rotateSessionPerRequest ?? process.env.FREE_OC_SESSION_PER_REQUEST !== "0",
  };
  const pacer = new RequestPacer(config.maxConcurrency, config.minIntervalMs);
  const usageStateDir =
    options.usageStateDir === undefined
      ? process.env.FREE_OC_USAGE_STATE_DIR || defaultUsageStateDir()
      : options.usageStateDir;
  const usageStore = new UsageStore(usageStateDir);
  const quotaLedger = new QuotaLedger(usageStateDir);
  const loopbackUpstream = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(upstreamBase);
  const customEgressLanes = Boolean(options.egressLanes) || loopbackUpstream;
  let egressLanes: EgressLane[] = options.egressLanes
    ? options.egressLanes.map((lane) => ({ ...lane }))
    : loopbackUpstream
      ? [{ id: "direct", kind: "direct", label: "direct (system default source)" }]
      : detectEgressLanes();

  // IPv6 privacy/temporary addresses rotate periodically. Re-detect local
  // direct addresses so lanes never keep a stale source address (EADDRNOTAVAIL).
  function refreshEgressLanes(): boolean {
    if (customEgressLanes) return false;
    const fresh = detectEgressLanes();
    const signature = (lanes: EgressLane[]) =>
      lanes.map((l) => `${l.id}:${l.kind}:${l.family ?? ""}:${l.localAddress || ""}:${l.proxyUrl ? "proxy" : ""}`).join("|");
    if (signature(fresh) === signature(egressLanes)) return false;
    egressLanes = fresh;
    syncEgressState();
    logger.warn(`[free-oc] egress lanes refreshed (${fresh.map((l) => l.id).join(", ")})`);
    return true;
  }
  let egressCursor = 0;
  const laneBusy = new Map<string, number>();

  const fingerprintLoaded = usageStateDir ? applyFingerprintSnapshot(loadFingerprintSnapshot(usageStateDir)) : false;
  if (fingerprintLoaded && usageStateDir) {
    logger.info(
      `[free-oc] loaded CLI fingerprint snapshot (${getClientIdentity().userAgent}, ${fingerprintSummary(usageStateDir).toolCount} tools)`
    );
  }

  const state: GatewayState = {
    runtime: `bun/${(globalThis as any).Bun?.version || process.versions.bun || process.version}`,
    config,
    stats: {
      requests: 0,
      completed: 0,
      failed: 0,
      retries: 0,
      fallbacks: 0,
      sessionRotations: 0,
      laneRotations: 0,
      circuitSkips: 0,
    },
    gate: { status: "unknown", lastSuccessAt: null, lastError: null },
    models: options.models ? options.models.map((m) => ({ ...m })) : fallbackModelList(),
    modelsSource: "bundled",
    usage: usageStore.snapshot(),
    egress: {
      lanes: publicEgressLanes(egressLanes),
      quota: quotaLedger.summary(),
      lastLaneId: null,
    },
  };

  function syncEgressState(): void {
    state.egress = {
      lanes: publicEgressLanes(egressLanes),
      quota: quotaLedger.summary(),
      lastLaneId: state.egress.lastLaneId,
    };
  }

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
    syncEgressState();
  }

  function recordFailure(info: LastErrorInfo): void {
    state.gate.lastError = info;
    if (info.ipAbuse) state.gate.status = "blocked";
    else if (info.status === 429 || info.status === 403 || info.status === 426) state.gate.status = "throttled";
    else state.gate.status = "error";
    syncEgressState();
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
      const found = await discoverFreeModels(upstreamBase, catalogUrl, getClientIdentity().userAgent);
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

  let fingerprintTimer: ReturnType<typeof setInterval> | null = null;
  let fingerprintFirstTimer: ReturnType<typeof setTimeout> | null = null;
  if (options.captureFingerprint ?? process.env.FREE_OC_CAPTURE_FINGERPRINT !== "0") {
    if (usageStateDir) {
      const runCapture = () =>
        void maybeCaptureFingerprint({ stateDir: usageStateDir, logger, minIntervalMs: 5 * 60_000 });
      fingerprintFirstTimer = setTimeout(runCapture, 1500);
      fingerprintFirstTimer.unref?.();
      fingerprintTimer = setInterval(runCapture, 6 * 60 * 60_000);
      fingerprintTimer.unref?.();
    }
  }

  interface UpstreamResult {
    status: number;
    text: string;
    json: any | null;
    info: LastErrorInfo;
    headers: Headers;
    retryAfterMs: number | null;
  }

  interface PreparedAttempt {
    payload: Record<string, any>;
    clientWantsUsage: boolean;
    aliasToOriginal: Map<string, string>;
    originalToAlias: Map<string, string>;
    injectedRead: boolean;
  }

  async function postUpstream(
    payload: Record<string, any>,
    sessionId: string,
    project: string,
    endpointPath: string,
    lane: EgressLane,
    signal: AbortSignal
  ): Promise<{ ok: true; response: Response } | { ok: false; error: UpstreamResult }> {
    const release = await pacer.acquire();
    try {
      const headers = buildUpstreamHeaders({
        sessionId,
        projectId: project,
        trace: createTraceIds(),
      });
      const response = await egressRequest(lane, {
        url: `${upstreamBase}${endpointPath}`,
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });
      if (response.ok) return { ok: true, response };
      const text = await response.text();
      const json = safeParseJson(text);
      const info = classifyUpstreamFailure(response.status, text, json, response.headers);
      const parsedRetry = retryAfterFromHeaders(response.headers);
      if (response.status === 429 || response.status === 403 || response.status === 426 || response.status >= 500) {
        const pauseMs = parsedRetry !== null ? Math.min(parsedRetry, 5000) : 1000;
        pacer.pause(pauseMs);
      }
      return {
        ok: false,
        error: {
          status: response.status,
          text,
          json,
          info,
          headers: response.headers,
          retryAfterMs: parsedRetry,
        },
      };
    } finally {
      release();
    }
  }

  const PROBE_CATEGORIES = new Set([
    "QUOTA",
    "RATE_LIMIT",
    "FORBIDDEN",
    "UPGRADE_REQUIRED",
    "FINGERPRINT_REJECTED",
    "OVERLOADED",
    "NETWORK",
    "TIMEOUT",
  ]);

  function canRotateOnError(info: LastErrorInfo): boolean {
    return Boolean(info.retryable) || info.category === "IP_ABUSE";
  }

  function pickLaneForModel(model: string, tried: Set<string>, now = Date.now()): EgressLane | null {
    const count = egressLanes.length;
    for (let offset = 0; offset < count; offset++) {
      const index = (egressCursor + offset) % count;
      const lane = egressLanes[index];
      if (tried.has(lane.id)) continue;
      if (quotaLedger.bucketCooling(model, lane.id, now)) continue;
      egressCursor = (index + 1) % count;
      return lane;
    }
    return null;
  }

  function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason || new DOMException("Aborted", "AbortError"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  interface RotationResult {
    ok: boolean;
    upstream?: Response;
    prepared?: PreparedAttempt;
    target?: { model: string; info: ModelInfo | null };
    lane?: EgressLane;
    sid: string;
    error?: UpstreamResult;
    retryAfterMs: number | null;
    cooldownRemainingMs: number;
  }

  async function executeWithRotation(input: {
    initialModel: string;
    targets: Array<{ model: string; info: ModelInfo | null }>;
    sessionKey: string;
    project: string;
    signal: AbortSignal;
    endpointPath: string;
    prepare: (targetModel: string, info: ModelInfo | null, sessionId: string) => PreparedAttempt;
  }): Promise<RotationResult> {
    const { initialModel, targets, sessionKey, project, signal, endpointPath, prepare } = input;
    refreshEgressLanes();
    let sid = config.rotateSessionPerRequest
      ? sessions.regenerate(sessionKey)
      : sessions.getOrCreate(sessionKey);
    let finalError: UpstreamResult | null = null;
    let lastRetryAfterMs: number | null = null;
    let laneRotated = false;
    let circuitSkipped = false;
    let firstLaneSeen: string | null = null;
    let stopAllTargets = false;

    for (let t = 0; t < targets.length && !stopAllTargets; t++) {
      const target = targets[t];
      const attemptsForTarget = t === 0 ? config.maxAttempts : 1;
      const tried = new Set<string>();
      let probeUsed = false;
      let lastLane: EgressLane | null = null;
      let lastFailureInfo: LastErrorInfo | null = null;
      let lastFailureRetry: number | null = null;
      let attempt = 0;

      while (attempt < attemptsForTarget) {
        let lane: EgressLane | null = null;
        let isProbe = false;
        const available = pickLaneForModel(target.model, tried);
        if (available) {
          lane = available;
        } else {
          const canProbe =
            tried.size === 1 &&
            !probeUsed &&
            attempt > 0 &&
            attempt < attemptsForTarget &&
            lastFailureInfo &&
            PROBE_CATEGORIES.has(lastFailureInfo.category) &&
            (lastFailureRetry === null || lastFailureRetry <= config.inlineRetryMs);
          if (canProbe) {
            const backoff = Math.min(8000, 800 * 2 ** (attempt - 1));
            const delay = Math.max(lastFailureRetry ?? 0, backoff);
            if (delay > config.inlineRetryMs) break;
            logger.warn(
              `[free-oc] all egress lanes cooling for ${target.model}; probing single lane with fresh session after ${delay} ms`
            );
            await sleepWithSignal(delay, signal);
            lane = lastLane;
            isProbe = true;
            probeUsed = true;
          } else {
            if (tried.size === 0 && !circuitSkipped) {
              circuitSkipped = true;
              state.stats.circuitSkips += 1;
              logger.warn(`[free-oc] circuit breaker: all egress lanes cooling for ${target.model}; skipping upstream call`);
            }
            break;
          }
        }
        if (!lane) break;

        if (attempt > 0 || t > 0) {
          state.stats.retries += 1;
          sid = sessions.regenerate(sessionKey);
          state.stats.sessionRotations += 1;
        }
        if (firstLaneSeen === null) firstLaneSeen = lane.id;
        if (lastLane && lastLane.id !== lane.id && !laneRotated) {
          laneRotated = true;
          state.stats.laneRotations += 1;
        }
        if (!isProbe) tried.add(lane.id);
        lastLane = lane;
        attempt += 1;
        const prepared = prepare(target.model, target.info, sid);

        try {
          const outcome = await postUpstream(prepared.payload, sid, project, endpointPath, lane, signal);
          if (outcome.ok) {
            quotaLedger.recordSuccess(target.model, lane.id);
            state.egress.lastLaneId = lane.id;
            syncEgressState();
            if (t > 0) {
              state.stats.fallbacks += 1;
              logger.warn(`[free-oc] switched to fallback model ${target.model} after ${initialModel} was unavailable`);
            }
            return {
              ok: true,
              upstream: outcome.response,
              prepared,
              target,
              lane,
              sid,
              retryAfterMs: null,
              cooldownRemainingMs: 0,
            };
          }
          const err = outcome.error;
          finalError = err;
          recordFailure(err.info);
          lastRetryAfterMs = err.retryAfterMs;
          lastFailureInfo = err.info;
          lastFailureRetry = err.retryAfterMs;
          const laneWide = isLaneWideError({ category: err.info.category, type: err.info.type, message: err.info.message });
          const cooldownMs = cooldownMsForFailure(err.info, err.retryAfterMs);
          quotaLedger.recordFailure({
            model: target.model,
            lane: lane.id,
            category: err.info.category,
            status: err.status,
            type: err.info.type,
            cooldownMs,
            laneWide,
          });
          syncEgressState();
          logger.warn(
            `[free-oc] upstream attempt ${attempt}/${attemptsForTarget} (${target.model}) via ${lane.id} failed: ` +
              `HTTP ${err.status} ${err.info.type}/${err.info.category}${err.info.logId ? ` (log ${err.info.logId})` : ""}: ` +
              `${err.info.message.slice(0, 240)}; cooldown ${Math.ceil(cooldownMs / 1000)}s${laneWide ? " (lane-wide)" : ""}`
          );
          if (isProbe) break;
          if (!canRotateOnError(err.info)) {
            if (err.info.category === "BAD_REQUEST" || err.info.category === "AUTH") stopAllTargets = true;
            break;
          }
          // Loop; next iteration picks another available lane or probes once.
        } catch (err: any) {
          const abortReason = signal.aborted ? signal.reason : null;
          if (abortReason) {
            throw abortReason instanceof Error ? abortReason : new Error(String(abortReason));
          }
          const message = String(err?.message || err);
          const info = classifyUpstreamFailure(0, message, null, undefined);
          const synthetic: UpstreamResult = {
            status: 0,
            text: JSON.stringify({ error: { message, type: info.type, code: 502 } }),
            json: null,
            info,
            headers: new Headers(),
            retryAfterMs: null,
          };
          finalError = synthetic;
          recordFailure(info);
          lastRetryAfterMs = null;
          lastFailureInfo = info;
          lastFailureRetry = null;
          const cooldownMs = cooldownMsForFailure(info, null);
          quotaLedger.recordFailure({
            model: target.model,
            lane: lane.id,
            category: info.category,
            status: 0,
            type: info.type,
            cooldownMs,
            laneWide: false,
          });
          syncEgressState();
          logger.warn(`[free-oc] upstream fetch failed via ${lane.id} (${message}); cooldown ${Math.ceil(cooldownMs / 1000)}s`);
          // Address may have rotated (EADDRNOTAVAIL); refresh before the next lane.
          refreshEgressLanes();
          if (!canRotateOnError(info)) {
            if (info.category === "BAD_REQUEST" || info.category === "AUTH") stopAllTargets = true;
            break;
          }
        }
      }
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      }
    }

    const laneIds = egressLanes.map((lane) => lane.id);
    let cooldownRemainingMs = 0;
    const considerModel = (modelId: string) => {
      for (const laneId of laneIds) {
        const remaining = quotaLedger.bucketRemaining(modelId, laneId);
        if (remaining > 0 && (cooldownRemainingMs === 0 || remaining < cooldownRemainingMs)) {
          cooldownRemainingMs = remaining;
        }
      }
    };
    considerModel(initialModel);
    if (cooldownRemainingMs === 0) {
      for (const target of targets) considerModel(target.model);
    }
    let error = finalError;
    if (!error) {
      const remaining = cooldownRemainingMs;
      if (remaining > 0) {
        const seconds = Math.max(1, Math.ceil(remaining / 1000));
        const info: LastErrorInfo = {
          at: new Date().toISOString(),
          status: 429,
          type: "FreeOCQuotaCooldown",
          message: `All egress lanes are cooling down for ${initialModel}; next available in ~${seconds}s. Upstream free usage limits are enforced server-side.`,
          logId: null,
          ipAbuse: false,
          category: "QUOTA",
          retryable: true,
        };
        recordFailure(info);
        error = {
          status: 429,
          text: JSON.stringify({ error: { type: info.type, message: info.message, code: 429 } }),
          json: null,
          info,
          headers: new Headers(),
          retryAfterMs: remaining,
        };
      } else {
        const info: LastErrorInfo = {
          at: new Date().toISOString(),
          status: 502,
          type: "NoEgressLane",
          message: "No usable egress lane is available",
          logId: null,
          ipAbuse: false,
          category: "NETWORK",
          retryable: true,
        };
        recordFailure(info);
        error = {
          status: 502,
          text: JSON.stringify({ error: { type: info.type, message: info.message, code: 502 } }),
          json: null,
          info,
          headers: new Headers(),
          retryAfterMs: null,
        };
      }
    }
    const retryAfterMs =
      cooldownRemainingMs > 0
        ? cooldownRemainingMs
        : lastRetryAfterMs !== null
          ? lastRetryAfterMs
          : error.retryAfterMs;
    return {
      ok: false,
      sid,
      error,
      retryAfterMs,
      cooldownRemainingMs,
    };
  }

  function isClientClosedSignal(signal: AbortSignal): boolean {
    return signal.aborted && String((signal.reason as any)?.message || signal.reason || "").includes("client closed");
  }

  function streamFailureInfo(json: any, fallbackType = "stream_error"): LastErrorInfo {
    const text = JSON.stringify(json);
    const type = String(json?.error?.type || json?.type || fallbackType);
    const message = String(json?.error?.message || json?.response?.error?.message || json?.message || text);
    const ipAbuse = /abusive traffic|detect abuse/i.test(text);
    const quota = !ipAbuse && /rate.?limit|quota|free usage/i.test(`${type} ${message}`);
    return {
      at: new Date().toISOString(),
      status: quota ? 429 : 502,
      type,
      message,
      logId: null,
      ipAbuse,
      category: ipAbuse ? "IP_ABUSE" : quota ? "QUOTA" : "OVERLOADED",
      retryable: true,
    };
  }

  function errorHeadersFor(info: LastErrorInfo, retryAfterMs: number | null): Record<string, string> {
    const headers: Record<string, string> = {};
    if (info.ipAbuse) headers["X-FreeOC-Gate"] = "ip-abuse";
    else if (info.category === "QUOTA") headers["X-FreeOC-Gate"] = "quota";
    else if (info.category === "RATE_LIMIT") headers["X-FreeOC-Gate"] = "rate-limit";
    else if (info.category === "REGION_BLOCKED") headers["X-FreeOC-Gate"] = "region-blocked";
    else if (info.category === "FINGERPRINT_REJECTED") headers["X-FreeOC-Gate"] = "fingerprint";
    else if (info.category === "OVERLOADED") headers["X-FreeOC-Gate"] = "overloaded";
    else if (info.category === "NETWORK" || info.category === "TIMEOUT") headers["X-FreeOC-Gate"] = "network";
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
      headers["Retry-After"] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    }
    headers["X-FreeOC-Category"] = info.category;
    return headers;
  }

  function writeAnthropicSyntheticSse(res: http.ServerResponse, message: Record<string, any>): void {
    const send = (event: string, data: Record<string, any>) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const startMessage = {
      ...message,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { ...(message.usage || {}), output_tokens: 0 },
    };
    send("message_start", { type: "message_start", message: startMessage });
    let index = 0;
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type === "text") {
        send("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
        send("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: String(block.text || "") } });
        send("content_block_stop", { type: "content_block_stop", index });
        index += 1;
      } else if (block?.type === "tool_use") {
        send("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input || {}) },
        });
        send("content_block_stop", { type: "content_block_stop", index });
        index += 1;
      }
    }
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: message.stop_reason || "end_turn", stop_sequence: null },
      usage: message.usage || {},
    });
    send("message_stop", { type: "message_stop" });
  }

  interface DeliveryContext {
    res: http.ServerResponse;
    upstream: Response;
    prepared: PreparedAttempt;
    target: { model: string; info: ModelInfo | null };
    clientStream: boolean;
    extraHeaders: Record<string, string>;
    abortController: AbortController;
    onClientAbort: () => void;
    recordRequestUsage: (modelId: string, usage: unknown) => void;
  }

  async function deliverChat(ctx: DeliveryContext): Promise<void> {
    const { res, upstream, prepared, target, clientStream, extraHeaders, abortController, onClientAbort, recordRequestUsage } = ctx;
    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream") || !upstream.body) {
      const text = await upstream.text();
      const json = safeParseJson(text);
      recordRequestUsage(target.model, json?.usage ?? null);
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
              model: json.model || target.model,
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
            streamError = streamFailureInfo(event.json);
            recordFailure(streamError);
            state.stats.failed += 1;
            logger.warn(`[free-oc] upstream stream error (${streamError.type}): ${text.slice(0, 240)}`);
            res.write(`data: ${text}\n\n`);
            continue;
          }
          if (event.json.usage && typeof event.json.usage === "object") lastUsage = event.json.usage;
          const transformed = restoreToolAliasesInEvent(event.json, prepared.aliasToOriginal);
          const isUsageOnlyChunk =
            transformed.usage && (!Array.isArray(transformed.choices) || transformed.choices.length === 0);
          if (isUsageOnlyChunk && !prepared.clientWantsUsage) continue;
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
          if (isClientClosedSignal(abortController.signal)) onClientAbort();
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
      if (!streamHadError) recordRequestUsage(target.model, lastUsage);
      if (!doneSent && !res.writableEnded) res.write("data: [DONE]\n\n");
      if (!res.writableEnded) res.end();
      return;
    }

    const aggregator = new CompletionAggregator(prepared.aliasToOriginal, target.model);
    let streamError: LastErrorInfo | null = null;
    let eventCount = 0;
    let lastUsage: unknown = null;
    const collectEvents = (events: ReturnType<SseDecoder["push"]>) => {
      for (const event of events) {
        if (event.done) continue;
        if (!event.json) continue;
        if (event.json.usage && typeof event.json.usage === "object") lastUsage = event.json.usage;
        if (event.json.error) {
          streamError = streamFailureInfo(event.json);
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
        if (isClientClosedSignal(abortController.signal)) onClientAbort();
        return;
      }
      streamError = {
        at: new Date().toISOString(),
        status: 502,
        type: "stream_error",
        message: String(err?.message || err),
        logId: null,
        ipAbuse: false,
        category: "OVERLOADED",
        retryable: true,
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
      jsonResponse(res, 502, { error: { message: streamError.message, type: streamError.type, code: 502 } }, extraHeaders);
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
        category: "OVERLOADED",
        retryable: true,
      };
      recordFailure(errInfo);
      state.stats.failed += 1;
      jsonResponse(res, 502, { error: { message: errInfo.message, type: errInfo.type, code: 502 } }, extraHeaders);
      return;
    }
    const finalJson = aggregator.finalize();
    recordRequestUsage(target.model, (finalJson as any).usage ?? lastUsage ?? null);
    jsonResponse(res, 200, finalJson, extraHeaders);
  }

  async function deliverResponses(ctx: DeliveryContext): Promise<void> {
    const { res, upstream, prepared, target, clientStream, extraHeaders, abortController, onClientAbort, recordRequestUsage } = ctx;
    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream") || !upstream.body) {
      const text = await upstream.text();
      const json = safeParseJson(text);
      if (!json || typeof json !== "object") {
        jsonResponse(res, 502, { error: { message: "Upstream returned a non-JSON Responses payload", type: "upstream_error", code: 502 } }, extraHeaders);
        return;
      }
      recordRequestUsage(target.model, json.usage ?? null);
      if (clientStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...extraHeaders,
        });
        const created = { type: "response.created", response: { ...json, status: json.status || "in_progress", output: json.output || [] } };
        res.write(`event: response.created\ndata: ${JSON.stringify(created)}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: json })}\n\n`);
        res.end();
      } else {
        jsonResponse(res, 200, json, extraHeaders);
      }
      return;
    }

    const decoder = new SseDecoder();
    const reader = upstream.body.getReader();
    const textDecoder = new TextDecoder();
    const isErrorEvent = (j: any): boolean =>
      Boolean(j && typeof j === "object" && (j.type === "error" || j.type === "response.failed" || (j.error && typeof j.error === "object")));

    if (clientStream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        ...extraHeaders,
      });
      let lastUsage: unknown = null;
      let streamHadError = false;
      let eventCount = 0;
      const forwardEvents = (events: ReturnType<SseDecoder["push"]>) => {
        for (const event of events) {
          if (event.done) continue;
          if (!event.json) continue;
          const json = event.json;
          if (isErrorEvent(json)) {
            streamHadError = true;
            const info = streamFailureInfo(json, "response_error");
            recordFailure(info);
            state.stats.failed += 1;
            logger.warn(`[free-oc] upstream responses stream error (${info.type}): ${info.message.slice(0, 240)}`);
          }
          const usage = json?.response?.usage ?? json?.usage ?? null;
          if (usage && typeof usage === "object") lastUsage = usage;
          const transformed = restoreToolAliasesInResponsesEvent(json, prepared.aliasToOriginal);
          const name = typeof transformed?.type === "string" ? transformed.type : null;
          res.write(`${name ? `event: ${name}\n` : ""}data: ${JSON.stringify(transformed)}\n\n`);
          eventCount += 1;
        }
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) forwardEvents(decoder.push(textDecoder.decode(value, { stream: true })));
        }
        forwardEvents(decoder.push(textDecoder.decode()));
        forwardEvents(decoder.finish());
      } catch (err: any) {
        if (abortController.signal.aborted) {
          if (isClientClosedSignal(abortController.signal)) onClientAbort();
          return;
        }
        streamHadError = true;
        logger.warn(`[free-oc] upstream responses stream read error: ${err?.message || err}`);
        if (!res.writableEnded) {
          const payload = { type: "error", error: { type: "server_error", message: String(err?.message || err), code: 502 } };
          res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      } finally {
        try {
          await reader.cancel();
        } catch {}
      }
      if (!streamHadError) recordRequestUsage(target.model, lastUsage);
      if (!res.writableEnded) res.end();
      return;
    }

    const aggregator = new ResponsesAggregator(target.model);
    let streamError: LastErrorInfo | null = null;
    let eventCount = 0;
    let lastUsage: unknown = null;
    const collectEvents = (events: ReturnType<SseDecoder["push"]>) => {
      for (const event of events) {
        if (event.done) continue;
        if (!event.json) continue;
        const json = event.json;
        const usage = json?.response?.usage ?? json?.usage ?? null;
        if (usage && typeof usage === "object") lastUsage = usage;
        if (isErrorEvent(json)) {
          streamError = streamFailureInfo(json, "response_error");
          continue;
        }
        eventCount += 1;
        aggregator.add(json);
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
        if (isClientClosedSignal(abortController.signal)) onClientAbort();
        return;
      }
      streamError = {
        at: new Date().toISOString(),
        status: 502,
        type: "stream_error",
        message: String(err?.message || err),
        logId: null,
        ipAbuse: false,
        category: "OVERLOADED",
        retryable: true,
      };
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }
    if (streamError) {
      recordFailure(streamError);
      state.stats.failed += 1;
      logger.warn(`[free-oc] upstream responses stream error (${streamError.type}): ${streamError.message.slice(0, 240)}`);
      jsonResponse(
        res,
        502,
        { error: { message: streamError.message, type: streamError.type, code: 502 } },
        extraHeaders
      );
      return;
    }
    const finalJson = aggregator.finalize();
    if (eventCount === 0 || !finalJson) {
      const info: LastErrorInfo = {
        at: new Date().toISOString(),
        status: 502,
        type: "empty_stream",
        message: "Upstream returned an empty Responses stream",
        logId: null,
        ipAbuse: false,
        category: "OVERLOADED",
        retryable: true,
      };
      recordFailure(info);
      state.stats.failed += 1;
      jsonResponse(res, 502, { error: { message: info.message, type: info.type, code: 502 } }, extraHeaders);
      return;
    }
    recordRequestUsage(target.model, finalJson.usage ?? lastUsage ?? null);
    jsonResponse(res, 200, finalJson, extraHeaders);
  }

  async function deliverAnthropic(ctx: DeliveryContext): Promise<void> {
    const { res, upstream, prepared, target, clientStream, extraHeaders, abortController, onClientAbort, recordRequestUsage } = ctx;
    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.includes("text/event-stream") || !upstream.body) {
      const text = await upstream.text();
      const json = safeParseJson(text);
      if (!json || typeof json !== "object") {
        jsonResponse(res, 502, anthropicErrorBody(502, "Upstream returned an invalid completion payload"), extraHeaders);
        return;
      }
      recordRequestUsage(target.model, json.usage ?? null);
      const message = chatCompletionToAnthropic(json, target.model);
      if (clientStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          ...extraHeaders,
        });
        writeAnthropicSyntheticSse(res, message);
        res.end();
      } else {
        jsonResponse(res, 200, message, extraHeaders);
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
      const translator = new AnthropicStreamTranslator(target.model);
      let lastUsage: unknown = null;
      let streamHadError = false;
      const emit = (events: ReturnType<AnthropicStreamTranslator["push"]>) => {
        for (const ev of events) res.write(`event: ${ev.event}\ndata: ${ev.data}\n\n`);
      };
      const forwardEvents = (events: ReturnType<SseDecoder["push"]>) => {
        for (const event of events) {
          if (event.done) continue;
          if (!event.json) continue;
          const json = event.json;
          if (json.error) {
            streamHadError = true;
            const info = streamFailureInfo(json);
            recordFailure(info);
            state.stats.failed += 1;
            logger.warn(`[free-oc] upstream anthropic stream error (${info.type}): ${info.message.slice(0, 240)}`);
            const errPayload = anthropicErrorBody(info.status || 502, info.message);
            res.write(`event: error\ndata: ${JSON.stringify(errPayload)}\n\n`);
            continue;
          }
          if (json.usage && typeof json.usage === "object") lastUsage = json.usage;
          const transformed = restoreToolAliasesInEvent(json, prepared.aliasToOriginal);
          emit(translator.push(transformed));
        }
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) forwardEvents(decoder.push(textDecoder.decode(value, { stream: true })));
        }
        forwardEvents(decoder.push(textDecoder.decode()));
        forwardEvents(decoder.finish());
      } catch (err: any) {
        if (abortController.signal.aborted) {
          if (isClientClosedSignal(abortController.signal)) onClientAbort();
          return;
        }
        streamHadError = true;
        logger.warn(`[free-oc] upstream anthropic stream read error: ${err?.message || err}`);
        if (!res.writableEnded) {
          const errPayload = anthropicErrorBody(502, String(err?.message || err));
          res.write(`event: error\ndata: ${JSON.stringify(errPayload)}\n\n`);
        }
      } finally {
        try {
          await reader.cancel();
        } catch {}
      }
      emit(translator.finish());
      if (!streamHadError) recordRequestUsage(target.model, lastUsage);
      if (!res.writableEnded) res.end();
      return;
    }

    const aggregator = new CompletionAggregator(prepared.aliasToOriginal, target.model);
    let streamError: LastErrorInfo | null = null;
    let eventCount = 0;
    let lastUsage: unknown = null;
    const collectEvents = (events: ReturnType<SseDecoder["push"]>) => {
      for (const event of events) {
        if (event.done) continue;
        if (!event.json) continue;
        if (event.json.usage && typeof event.json.usage === "object") lastUsage = event.json.usage;
        if (event.json.error) {
          streamError = streamFailureInfo(event.json);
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
        if (isClientClosedSignal(abortController.signal)) onClientAbort();
        return;
      }
      streamError = {
        at: new Date().toISOString(),
        status: 502,
        type: "stream_error",
        message: String(err?.message || err),
        logId: null,
        ipAbuse: false,
        category: "OVERLOADED",
        retryable: true,
      };
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }
    if (streamError) {
      recordFailure(streamError);
      state.stats.failed += 1;
      logger.warn(`[free-oc] upstream anthropic stream error (${streamError.type}): ${streamError.message.slice(0, 240)}`);
      jsonResponse(res, 502, anthropicErrorBody(502, streamError.message), extraHeaders);
      return;
    }
    if (eventCount === 0) {
      const info: LastErrorInfo = {
        at: new Date().toISOString(),
        status: 502,
        type: "empty_stream",
        message: "Upstream returned an empty stream",
        logId: null,
        ipAbuse: false,
        category: "OVERLOADED",
        retryable: true,
      };
      recordFailure(info);
      state.stats.failed += 1;
      jsonResponse(res, 502, anthropicErrorBody(502, info.message), extraHeaders);
      return;
    }
    const finalChat = aggregator.finalize();
    recordRequestUsage(target.model, finalChat.usage ?? lastUsage ?? null);
    jsonResponse(res, 200, chatCompletionToAnthropic(finalChat, target.model), extraHeaders);
  }

  async function handleConversation(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    format: "chat" | "responses" | "anthropic"
  ): Promise<void> {
    const raw = await readRequestBody(req);
    let clientBody: Record<string, any>;
    try {
      clientBody = JSON.parse(raw.toString("utf8"));
      if (!clientBody || typeof clientBody !== "object" || Array.isArray(clientBody)) throw new Error("body must be an object");
    } catch (err: any) {
      const message = `Invalid JSON body: ${err.message}`;
      const body = format === "anthropic"
        ? anthropicErrorBody(400, message)
        : { error: { message, type: "invalid_request_error", code: 400 } };
      jsonResponse(res, 400, body);
      return;
    }

    if (typeof clientBody.model !== "string" || !clientBody.model.trim()) {
      const message = "Missing required field: model";
      const body = format === "anthropic"
        ? anthropicErrorBody(400, message)
        : { error: { message, type: "invalid_request_error", code: 400 } };
      jsonResponse(res, 400, body);
      return;
    }

    let internalBody: Record<string, any> = clientBody;
    let clientStream = clientBody.stream === true;
    if (format === "responses") {
      if (clientBody.input === undefined || clientBody.input === null) {
        jsonResponse(res, 400, {
          error: { message: "Missing required field: input", type: "invalid_request_error", code: 400 },
        });
        return;
      }
    } else if (format === "anthropic") {
      if (!Array.isArray(clientBody.messages) || clientBody.messages.length === 0) {
        jsonResponse(res, 400, anthropicErrorBody(400, "Missing required field: messages"));
        return;
      }
      const converted = anthropicToChatBody(clientBody);
      internalBody = converted.chatBody;
      clientStream = converted.clientStream;
    } else if (!Array.isArray(clientBody.messages) || clientBody.messages.length === 0) {
      jsonResponse(res, 400, { error: { message: "Missing required field: messages", type: "invalid_request_error", code: 400 } });
      return;
    }

    const model = clientBody.model.trim();
    const info = modelInfo(model);
    if (!info) {
      const message = `Unknown or non-free model: ${model}. Only active free models are served by this gateway.`;
      const body = format === "anthropic"
        ? anthropicErrorBody(404, message)
        : { error: { message, type: "invalid_request_error", code: "model_not_found" } };
      jsonResponse(res, 404, body);
      return;
    }

    if (process.env.FREE_OC_DEBUG === "1") {
      const debugMessages = Array.isArray(internalBody.messages) ? internalBody.messages : [];
      const sys = debugMessages.find((m: any) => m && (m.role === "system" || m.role === "developer"));
      logger.info(
        `[debug] headers session=${req.headers["x-opencode-session"] || "-"} sidHdr=${req.headers["x-opencode-session-id"] || "-"} proj=${req.headers["x-opencode-project"] || "-"}`
      );
      if (process.env.FREE_OC_DEBUG_FULL === "1") logger.info(`[debug-full] ${JSON.stringify(clientBody)}`);
      logger.info(
        `[debug] ${format} request ${clientStream ? "stream" : "nonstream"} model=${model} reasoning_effort=${internalBody.reasoning_effort ?? clientBody.reasoning_effort ?? "-"} ` +
          `msgs=${debugMessages.length} roles=${debugMessages.map((m: any) => m?.role).join(",")} ` +
          `tools=[${(Array.isArray(internalBody.tools) ? internalBody.tools : []).map(getToolName).join(",")}] ` +
          `keys=[${Object.keys(clientBody).join(",")}] ` +
          `sysTail=${JSON.stringify(String(sys?.content ?? "").slice(-160))}`
      );
    }

    const sessionKey = sessionKeyFor(req, format === "responses" ? clientBody : internalBody);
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
    let clientAborted = false;
    const onClose = () => {
      if (!res.writableEnded) abortController.abort(new Error("client closed"));
    };
    res.on("close", onClose);

    try {
      const prepareOpts = { directory: cwd, isGitRepo: gitRepo };
      const targets: Array<{ model: string; info: ModelInfo | null }> = [{ model, info }];
      if (config.fallbackEnabled && model === PREFERRED_MODEL_ID) {
        for (const fallbackId of config.fallbackModels) {
          if (fallbackId !== model && modelInfo(fallbackId)) targets.push({ model: fallbackId, info: modelInfo(fallbackId) });
        }
      }
      const prepare = (targetModel: string, targetInfo: ModelInfo | null, sessionId: string): PreparedAttempt =>
        format === "responses"
          ? adaptResponsesPayloadForModel(clientBody, targetModel, targetInfo, prepareOpts, sessionId)
          : adaptPayloadForModel(internalBody, targetModel, targetInfo, prepareOpts);

      let result: RotationResult;
      try {
        result = await executeWithRotation({
          initialModel: model,
          targets,
          sessionKey,
          project,
          signal: abortController.signal,
          endpointPath: format === "responses" ? "/responses" : "/chat/completions",
          prepare,
        });
      } catch (err: any) {
        if (abortController.signal.aborted) {
          if (isClientClosedSignal(abortController.signal)) {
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
            category: "TIMEOUT",
            retryable: true,
          };
          recordFailure(errInfo);
          state.stats.failed += 1;
          const headers = { ...errorHeadersFor(errInfo, 15000) };
          const body = format === "anthropic"
            ? anthropicErrorBody(504, errInfo.message)
            : { error: { message: errInfo.message, type: errInfo.type, code: 504 } };
          jsonResponse(res, 504, body, headers);
          return;
        }
        const errInfo = classifyUpstreamFailure(0, String(err?.message || err), null, undefined);
        recordFailure(errInfo);
        state.stats.failed += 1;
        const headers = { ...errorHeadersFor(errInfo, null) };
        const body = format === "anthropic"
          ? anthropicErrorBody(502, errInfo.message)
          : { error: { message: errInfo.message, type: errInfo.type, code: 502 } };
        jsonResponse(res, 502, body, headers);
        return;
      }

      if (result.ok && result.upstream && result.prepared && result.target && result.lane) {
        state.stats.completed += 1;
        recordSuccess();
        const extraHeaders: Record<string, string> = {};
        if (result.target.model !== model) extraHeaders["X-FreeOC-Model"] = result.target.model;
        extraHeaders["X-FreeOC-Lane"] = result.lane.id;
        const deliveryCtx: DeliveryContext = {
          res,
          upstream: result.upstream,
          prepared: result.prepared,
          target: result.target,
          clientStream,
          extraHeaders,
          abortController,
          onClientAbort: () => {
            clientAborted = true;
          },
          recordRequestUsage,
        };
        if (format === "chat") await deliverChat(deliveryCtx);
        else if (format === "responses") await deliverResponses(deliveryCtx);
        else await deliverAnthropic(deliveryCtx);
        return;
      }

      state.stats.failed += 1;
      if (process.env.FREE_OC_DEBUG === "1") {
        logger.info(`[debug] result ${clientStream ? "stream" : "nonstream"} failed:${result.error?.info.type || "unknown"}`);
      }
      const finalError = result.error;
      if (!finalError) {
        const fallbackBody = format === "anthropic"
          ? anthropicErrorBody(502, "No upstream response")
          : { error: { message: "No upstream response", type: "upstream_error", code: 502 } };
        jsonResponse(res, 502, fallbackBody);
        return;
      }
      const status =
        finalError.status >= 400 && finalError.status <= 599
          ? finalError.status
          : finalError.info.category === "TIMEOUT"
            ? 504
            : 502;
      const retryAfterMs = result.retryAfterMs ?? result.cooldownRemainingMs ?? null;
      const extraHeaders = errorHeadersFor(finalError.info, retryAfterMs);
      if (result.cooldownRemainingMs > 0) extraHeaders["X-FreeOC-Circuit"] = "open";
      if (format === "anthropic") {
        jsonResponse(res, status, anthropicErrorBody(status, finalError.info.message), extraHeaders);
        return;
      }
      const errorBody = finalError.json ?? safeParseJson(finalError.text) ?? {
        error: { message: finalError.info.message, type: finalError.info.type, code: status },
      };
      jsonResponse(res, status, errorBody, extraHeaders);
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

  async function handleCompletion(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await handleConversation(req, res, "chat");
  }

  async function handleResponses(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await handleConversation(req, res, "responses");
  }

  async function handleAnthropicMessages(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    await handleConversation(req, res, "anthropic");
  }

  async function handleAnthropicCountTokens(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = await readRequestBody(req);
    let clientBody: Record<string, any>;
    try {
      clientBody = JSON.parse(raw.toString("utf8"));
      if (!clientBody || typeof clientBody !== "object" || Array.isArray(clientBody)) throw new Error("body must be an object");
    } catch (err: any) {
      jsonResponse(res, 400, anthropicErrorBody(400, `Invalid JSON body: ${err.message}`));
      return;
    }
    if (!Array.isArray(clientBody.messages) || clientBody.messages.length === 0) {
      jsonResponse(res, 400, anthropicErrorBody(400, "Missing required field: messages"));
      return;
    }
    const { chatBody } = anthropicToChatBody(clientBody);
    jsonResponse(
      res,
      200,
      { input_tokens: estimateAnthropicInputTokens(chatBody) },
      { "X-FreeOC-Token-Estimate": "chars/4" }
    );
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
      refreshEgressLanes();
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
        egress: {
          lanes: state.egress.lanes,
          lastLaneId: state.egress.lastLaneId,
          quota: quotaLedger.summary(),
        },
        fingerprint: usageStateDir ? fingerprintSummary(usageStateDir) : null,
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
          inlineRetryMs: config.inlineRetryMs,
          rotateSessionPerRequest: config.rotateSessionPerRequest,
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

    if (req.method === "POST" && (pathname === "/v1/responses" || pathname === "/responses")) {
      await handleResponses(req, res);
      return;
    }

    if (req.method === "POST" && (pathname === "/v1/messages" || pathname === "/messages")) {
      await handleAnthropicMessages(req, res);
      return;
    }

    if (req.method === "POST" && (pathname === "/v1/messages/count_tokens" || pathname === "/messages/count_tokens")) {
      await handleAnthropicCountTokens(req, res);
      return;
    }

    if (req.method === "GET" && (pathname === "/quota" || pathname === "/v1/quota")) {
      refreshEgressLanes();
      jsonResponse(res, 200, {
        object: "quota",
        provider: GATEWAY_PROVIDER,
        version: GATEWAY_VERSION,
        updatedAt: state.usage.updatedAt,
        lanes: publicEgressLanes(egressLanes),
        summary: quotaLedger.summary(),
      });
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
      if (fingerprintTimer) clearInterval(fingerprintTimer);
      if (fingerprintFirstTimer) clearTimeout(fingerprintFirstTimer);
      await new Promise<void>((resolve) => {
        (server as any).closeAllConnections?.();
        server.close(() => resolve());
      });
    },
  };
}

export { PREFERRED_MODEL_ID, SESSION_ID_RE, effectiveMaxTokens };
