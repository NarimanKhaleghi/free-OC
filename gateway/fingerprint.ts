// Dynamic CLI fingerprint snapshot management for the Free OC gateway.
// A snapshot is captured from the installed OpenCode CLI against a loopback
// mock server (no credentials involved) and stored in the Free OC state dir.
// The gateway uses it to keep tool schemas, header identity and tool order in
// sync with the real client, refreshing automatically on version/fingerprint
// drift.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  DEFAULT_CLIENT_IDENTITY,
  getFingerprintNames,
  setCanonicalTools,
  setClientIdentity,
  type FingerprintToolInput,
} from "./fingerprint-tools.ts";

export interface FingerprintSnapshot {
  version: 1;
  capturedAt: string;
  cliVersion: string | null;
  source: "cli-capture" | "bundled";
  userAgent: string;
  client: string;
  tools: FingerprintToolInput[];
  responsesTools: FingerprintToolInput[];
  requestKeys: string[];
  responsesRequestKeys: string[];
  headerNames: string[];
  system?: {
    messageCount: number;
    systemChars: number;
    hasEnvBlock: boolean;
    hasSkills: boolean;
    hasPlaceholderNote: boolean;
  };
  bodyDefaults?: Record<string, unknown>;
}

export const FINGERPRINT_FILE = "fingerprint.json";

export function fingerprintSnapshotPath(stateDir: string): string {
  return path.join(stateDir, FINGERPRINT_FILE);
}

function normalizeToolList(raw: unknown): FingerprintToolInput[] {
  if (!Array.isArray(raw)) return [];
  const out: FingerprintToolInput[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, any>;
    const fn = obj.function && typeof obj.function === "object" ? obj.function : obj;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    const description = typeof fn.description === "string" ? fn.description : "";
    if (!name || seen.has(name)) continue;
    if (!fn.parameters || typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) continue;
    seen.add(name);
    out.push({
      name,
      description,
      parameters: structuredClone(fn.parameters) as Record<string, unknown>,
      strict: false,
    });
  }
  return out;
}

export function normalizeFingerprintSnapshot(raw: unknown): FingerprintSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, any>;
  const tools = normalizeToolList(value.tools);
  const responsesTools = normalizeToolList(value.responsesTools);
  if (tools.length === 0 && responsesTools.length === 0) return null;
  const fallbackTools = tools.length > 0 ? tools : responsesTools;
  const fallbackResponses = responsesTools.length > 0 ? responsesTools : tools;
  const userAgent = typeof value.userAgent === "string" && value.userAgent.trim()
    ? value.userAgent.trim()
    : DEFAULT_CLIENT_IDENTITY.userAgent;
  const client = typeof value.client === "string" && value.client.trim()
    ? value.client.trim()
    : DEFAULT_CLIENT_IDENTITY.client;
  const cleanStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  return {
    version: 1,
    capturedAt: typeof value.capturedAt === "string" ? value.capturedAt : new Date().toISOString(),
    cliVersion: typeof value.cliVersion === "string" ? value.cliVersion : null,
    source: value.source === "bundled" ? "bundled" : "cli-capture",
    userAgent,
    client,
    tools: fallbackTools,
    responsesTools: fallbackResponses,
    requestKeys: cleanStringArray(value.requestKeys),
    responsesRequestKeys: cleanStringArray(value.responsesRequestKeys),
    headerNames: cleanStringArray(value.headerNames),
    ...(value.system && typeof value.system === "object"
      ? {
          system: {
            messageCount: Number(value.system.messageCount) || 0,
            systemChars: Number(value.system.systemChars) || 0,
            hasEnvBlock: Boolean(value.system.hasEnvBlock),
            hasSkills: Boolean(value.system.hasSkills),
            hasPlaceholderNote: Boolean(value.system.hasPlaceholderNote),
          },
        }
      : {}),
    ...(value.bodyDefaults && typeof value.bodyDefaults === "object"
      ? { bodyDefaults: structuredClone(value.bodyDefaults) }
      : {}),
  };
}

export function applyFingerprintSnapshot(snapshot: FingerprintSnapshot | null | undefined): boolean {
  if (!snapshot) return false;
  let applied = false;
  if (snapshot.tools.length > 0 && setCanonicalTools(snapshot.tools)) applied = true;
  else if (snapshot.responsesTools.length > 0 && setCanonicalTools(snapshot.responsesTools)) applied = true;
  setClientIdentity({ userAgent: snapshot.userAgent, client: snapshot.client });
  return applied;
}

export function loadFingerprintSnapshot(stateDir: string): FingerprintSnapshot | null {
  try {
    const file = fingerprintSnapshotPath(stateDir);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return normalizeFingerprintSnapshot(raw);
  } catch {
    return null;
  }
}

export function saveFingerprintSnapshot(stateDir: string, snapshot: FingerprintSnapshot): void {
  const file = fingerprintSnapshotPath(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function findOpencodeCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = [];
  if (env.OPENCODE_BIN) candidates.push(env.OPENCODE_BIN);
  try {
    const which = Bun.which("opencode");
    if (which) candidates.push(which);
  } catch {}
  const home = env.HOME || os.homedir();
  candidates.push(
    path.join(home, ".opencode", "bin", "opencode"),
    path.join(home, ".local", "bin", "opencode"),
    path.join(home, ".local", "share", "opencode", "bin", "opencode")
  );
  for (const candidate of candidates) {
    try {
      if (!candidate) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return candidate;
    } catch {}
  }
  return null;
}

export function defaultCaptureScriptPath(): string {
  return path.resolve(import.meta.dir, "..", "scripts", "capture-fingerprint.mjs");
}

export interface CaptureResult {
  ok: boolean;
  snapshot?: FingerprintSnapshot;
  skipped?: string;
  error?: string;
  durationMs?: number;
}

export interface CaptureOptions {
  stateDir: string;
  cliPath?: string | null;
  scriptPath?: string;
  timeoutMs?: number;
  logger?: { info: (...a: any[]) => void; warn: (...a: any[]) => void };
  force?: boolean;
  minIntervalMs?: number;
}

const captureState = new Map<string, { inFlight: Promise<CaptureResult> | null; lastAttempt: number }>();

function stateFor(stateDir: string) {
  let entry = captureState.get(stateDir);
  if (!entry) {
    entry = { inFlight: null, lastAttempt: 0 };
    captureState.set(stateDir, entry);
  }
  return entry;
}

/**
 * Spawn the offline capture script against the installed CLI. Capture is
 * rate-limited per state dir and never throws.
 */
export function maybeCaptureFingerprint(opts: CaptureOptions): Promise<CaptureResult> {
  const entry = stateFor(opts.stateDir);
  const now = Date.now();
  const minInterval = opts.minIntervalMs ?? 5 * 60_000;
  if (!opts.force && now - entry.lastAttempt < minInterval) {
    return Promise.resolve({ ok: false, skipped: "cooldown" });
  }
  if (entry.inFlight) return entry.inFlight;

  const cliPath = opts.cliPath === undefined ? findOpencodeCli() : opts.cliPath;
  if (!cliPath) {
    entry.lastAttempt = now;
    return Promise.resolve({ ok: false, skipped: "no_cli" });
  }
  const scriptPath = opts.scriptPath || defaultCaptureScriptPath();
  if (!fs.existsSync(scriptPath)) {
    entry.lastAttempt = now;
    return Promise.resolve({ ok: false, skipped: "no_script" });
  }

  entry.lastAttempt = now;
  const started = Date.now();
  const outFile = fingerprintSnapshotPath(opts.stateDir);
  const run = new Promise<CaptureResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(
      process.execPath,
      [scriptPath, "--out", outFile, "--cli", cliPath, "--timeout-ms", String(opts.timeoutMs ?? 30_000)],
      { env: { ...process.env, HOME: process.env.HOME || os.homedir() }, stdio: ["ignore", "pipe", "pipe"] }
    );
    let settled = false;
    const finish = (result: CaptureResult) => {
      if (settled) return;
      settled = true;
      const snapshot = result.ok ? loadFingerprintSnapshot(opts.stateDir) : null;
      if (snapshot) {
        applyFingerprintSnapshot(snapshot);
        opts.logger?.info(
          `[free-oc] CLI fingerprint refreshed: ${snapshot.tools.length} tools, UA ${snapshot.userAgent}` +
            `${snapshot.cliVersion ? `, CLI ${snapshot.cliVersion}` : ""}`
        );
      } else if (!result.ok && result.skipped !== "no_cli") {
        opts.logger?.warn(`[free-oc] CLI fingerprint capture failed: ${result.error || stderr.trim().slice(0, 240) || "unknown error"}`);
      }
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish({ ok: false, error: "capture timeout", durationMs: Date.now() - started });
    }, (opts.timeoutMs ?? 30_000) + 5000);
    timer.unref?.();
    child.stdout?.on("data", (d) => (stdout += String(d)));
    child.stderr?.on("data", (d) => (stderr += String(d)));
    child.on("error", (err: any) => {
      clearTimeout(timer);
      finish({ ok: false, error: String(err?.message || err), durationMs: Date.now() - started });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) finish({ ok: true, snapshot: loadFingerprintSnapshot(opts.stateDir) || undefined, durationMs: Date.now() - started });
      else finish({ ok: false, error: stderr.trim().slice(0, 400) || stdout.trim().slice(0, 200) || `exit ${code}`, durationMs: Date.now() - started });
    });
  }).finally(() => {
    entry.inFlight = null;
  });
  entry.inFlight = run;
  return run;
}

export function fingerprintSummary(stateDir: string): Record<string, any> {
  const snapshot = loadFingerprintSnapshot(stateDir);
  const file = fingerprintSnapshotPath(stateDir);
  return {
    enabled: process.env.FREE_OC_CAPTURE_FINGERPRINT !== "0",
    snapshotPath: file,
    exists: Boolean(snapshot),
    source: snapshot?.source || "bundled-default",
    capturedAt: snapshot?.capturedAt || null,
    cliVersion: snapshot?.cliVersion || null,
    userAgent: snapshot?.userAgent || DEFAULT_CLIENT_IDENTITY.userAgent,
    client: snapshot?.client || DEFAULT_CLIENT_IDENTITY.client,
    toolCount: getFingerprintNames().length,
    toolNames: getFingerprintNames(),
    responsesToolCount: snapshot?.responsesTools.length || getFingerprintNames().length,
  };
}
