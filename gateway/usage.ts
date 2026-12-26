// Persistent token-usage accounting for the Free OC gateway.
// Usage comes from the upstream OpenAI-compatible response/SSE `usage` object.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface UsageTotals {
  requests: number;
  missingUsage: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  firstUsedAt: string | null;
  lastUsedAt: string | null;
}

export interface UsageData {
  version: 1;
  since: string;
  updatedAt: string;
  totals: UsageTotals;
  models: Record<string, UsageTotals>;
}

export function emptyUsageTotals(): UsageTotals {
  return {
    requests: 0,
    missingUsage: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    firstUsedAt: null,
    lastUsedAt: null,
  };
}

function emptyUsageData(): UsageData {
  const now = new Date().toISOString();
  return {
    version: 1,
    since: now,
    updatedAt: now,
    totals: emptyUsageTotals(),
    models: {},
  };
}

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeTotals(raw: unknown): UsageTotals {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const totals = emptyUsageTotals();
  totals.requests = toCount(value.requests);
  totals.missingUsage = toCount(value.missingUsage);
  totals.promptTokens = toCount(value.promptTokens);
  totals.completionTokens = toCount(value.completionTokens);
  totals.totalTokens = toCount(value.totalTokens);
  totals.cachedTokens = toCount(value.cachedTokens);
  totals.reasoningTokens = toCount(value.reasoningTokens);
  totals.firstUsedAt = typeof value.firstUsedAt === "string" ? value.firstUsedAt : null;
  totals.lastUsedAt = typeof value.lastUsedAt === "string" ? value.lastUsedAt : null;
  return totals;
}

function loadUsageData(file: string): UsageData {
  const fallback = emptyUsageData();
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return fallback;
    const models: Record<string, UsageTotals> = {};
    if (parsed.models && typeof parsed.models === "object") {
      for (const [id, raw] of Object.entries(parsed.models)) {
        if (typeof id === "string" && id) models[id] = normalizeTotals(raw);
      }
    }
    return {
      version: 1,
      since: typeof parsed.since === "string" ? parsed.since : fallback.since,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : fallback.updatedAt,
      totals: normalizeTotals(parsed.totals),
      models,
    };
  } catch {
    return fallback;
  }
}

export function extractUsage(usage: unknown): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
} | null {
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, any>;
  const prompt = toCount(u.prompt_tokens ?? u.input_tokens);
  const completion = toCount(u.completion_tokens ?? u.output_tokens);
  const total = toCount(u.total_tokens) || prompt + completion;
  const promptDetails = u.prompt_tokens_details ?? u.input_tokens_details ?? {};
  const completionDetails = u.completion_tokens_details ?? u.output_tokens_details ?? {};
  const cached = toCount(promptDetails?.cached_tokens ?? u.cached_tokens);
  const reasoning = toCount(completionDetails?.reasoning_tokens ?? u.reasoning_tokens);
  if (prompt === 0 && completion === 0 && total === 0 && cached === 0 && reasoning === 0) {
    // A usage object was present but all counters are zero; still count the request.
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 };
  }
  return { promptTokens: prompt, completionTokens: completion, totalTokens: total, cachedTokens: cached, reasoningTokens: reasoning };
}

export function defaultUsageStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "free-oc");
}

export class UsageStore {
  private readonly file: string | null;
  readonly data: UsageData;

  constructor(stateDir: string | null) {
    this.file = stateDir ? path.join(stateDir, "usage.json") : null;
    this.data = this.file ? loadUsageData(this.file) : emptyUsageData();
  }

  get filePath(): string | null {
    return this.file;
  }

  record(model: string, usage: unknown): void {
    const id = typeof model === "string" && model.trim() ? model.trim() : "unknown";
    const now = new Date().toISOString();
    const parsed = extractUsage(usage);
    if (!this.data.models[id]) this.data.models[id] = emptyUsageTotals();
    for (const entry of [this.data.totals, this.data.models[id]]) {
      entry.requests += 1;
      if (!entry.firstUsedAt) entry.firstUsedAt = now;
      entry.lastUsedAt = now;
      if (parsed) {
        entry.promptTokens += parsed.promptTokens;
        entry.completionTokens += parsed.completionTokens;
        entry.totalTokens += parsed.totalTokens;
        entry.cachedTokens += parsed.cachedTokens;
        entry.reasoningTokens += parsed.reasoningTokens;
      } else {
        entry.missingUsage += 1;
      }
    }
    this.data.updatedAt = now;
    this.save();
  }

  snapshot(): UsageData {
    return structuredClone(this.data);
  }

  private save(): void {
    if (!this.file) return;
    try {
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      // Usage accounting must never break request handling.
    }
  }
}
