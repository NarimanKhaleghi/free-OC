// Persistent quota/cooldown ledger + circuit-breaker state for the Free OC
// gateway. Every upstream failure that can be mitigated locally (quota,
// rate-limit, forbidden, overload, network) cools down a (model, egress lane)
// bucket; shared quota errors and IP-abuse flags cool down the whole lane.
// State is atomic JSON in the gateway state directory so restarts do not
// hammer an upstream that already said "wait until X".
import fs from "node:fs";
import path from "node:path";
import type { ErrorCategory } from "./errors.ts";

export const QUOTA_FILE = "quota.json";

export interface QuotaBucketState {
  model: string;
  lane: string;
  until: number;
  at: number;
  status: number;
  type: string;
  category: ErrorCategory;
  failures: number;
  lastSuccessAt: string | null;
}

export interface QuotaLaneBlockState {
  lane: string;
  until: number;
  at: number;
  status: number;
  type: string;
  category: ErrorCategory;
  failures: number;
}

interface PersistedQuotaState {
  version: 1;
  updatedAt: string;
  buckets: Record<string, QuotaBucketState>;
  lanes: Record<string, QuotaLaneBlockState>;
}

export interface QuotaFailureInput {
  model: string;
  lane: string;
  category: ErrorCategory;
  status: number;
  type: string;
  cooldownMs: number;
  laneWide?: boolean;
  nowMs?: number;
}

export interface QuotaBucketView {
  model: string;
  lane: string;
  category: ErrorCategory;
  status: number;
  type: string;
  failures: number;
  until: string;
  retryAfterSec: number;
  laneWide: boolean;
}

export interface QuotaSummary {
  updatedAt: string;
  activeCount: number;
  laneBlockCount: number;
  nextAvailableAt: string | null;
  cooldowns: QuotaBucketView[];
  laneBlocks: Array<{ lane: string; category: ErrorCategory; until: string; retryAfterSec: number; failures: number }>;
}

/**
 * Errors that apply to every model sharing an egress IP, not just one model.
 * Quota/rate limits stay per (model, lane) so a fresh session or a different
 * free model on the same address can still be attempted; only explicit
 * IP-abuse blocks cool down the whole lane.
 */
export function isLaneWideError(info: { category: ErrorCategory; type?: string; message?: string }): boolean {
  return info.category === "IP_ABUSE";
}

function emptyState(): PersistedQuotaState {
  return { version: 1, updatedAt: new Date().toISOString(), buckets: {}, lanes: {} };
}

function validCategory(value: unknown): ErrorCategory {
  const allowed: ErrorCategory[] = [
    "QUOTA",
    "RATE_LIMIT",
    "FORBIDDEN",
    "REGION_BLOCKED",
    "IP_ABUSE",
    "AUTH",
    "FINGERPRINT_REJECTED",
    "UPGRADE_REQUIRED",
    "MODEL_DEPRECATED",
    "OVERLOADED",
    "NETWORK",
    "TIMEOUT",
    "BAD_REQUEST",
    "UNKNOWN",
  ];
  return allowed.includes(value as ErrorCategory) ? (value as ErrorCategory) : "UNKNOWN";
}

function toNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export class QuotaLedger {
  private readonly file: string | null;
  private state: PersistedQuotaState;
  private dirty = false;

  constructor(stateDir: string | null) {
    this.file = stateDir ? path.join(stateDir, QUOTA_FILE) : null;
    this.state = this.load();
  }

  get filePath(): string | null {
    return this.file;
  }

  private load(): PersistedQuotaState {
    if (!this.file) return emptyState();
    try {
      if (!fs.existsSync(this.file)) return emptyState();
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object") return emptyState();
      const now = Date.now();
      const state = emptyState();
      state.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : state.updatedAt;
      for (const [key, value] of Object.entries(raw.buckets && typeof raw.buckets === "object" ? raw.buckets : {})) {
        const b = value as Record<string, any>;
        const until = toNumber(b?.until);
        if (!until || until <= now) continue;
        state.buckets[key] = {
          model: typeof b.model === "string" ? b.model : key.split("|")[0] || "unknown",
          lane: typeof b.lane === "string" ? b.lane : key.split("|")[1] || "direct",
          until,
          at: toNumber(b.at, now),
          status: toNumber(b.status, 429),
          type: typeof b.type === "string" ? b.type : "unknown",
          category: validCategory(b.category),
          failures: Math.max(1, toNumber(b.failures, 1)),
          lastSuccessAt: typeof b.lastSuccessAt === "string" ? b.lastSuccessAt : null,
        };
      }
      for (const [laneId, value] of Object.entries(raw.lanes && typeof raw.lanes === "object" ? raw.lanes : {})) {
        const b = value as Record<string, any>;
        const until = toNumber(b?.until);
        if (!until || until <= now) continue;
        state.lanes[laneId] = {
          lane: laneId,
          until,
          at: toNumber(b.at, now),
          status: toNumber(b.status, 429),
          type: typeof b.type === "string" ? b.type : "unknown",
          category: validCategory(b.category),
          failures: Math.max(1, toNumber(b.failures, 1)),
        };
      }
      return state;
    } catch {
      return emptyState();
    }
  }

  private save(): void {
    this.dirty = true;
    if (!this.file) return;
    try {
      const now = Date.now();
      this.prune(now);
      this.state.updatedAt = new Date().toISOString();
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch {
      // Cooldown persistence must never break request handling.
    }
  }

  private prune(now: number): void {
    for (const [key, bucket] of Object.entries(this.state.buckets)) {
      if (bucket.until <= now) delete this.state.buckets[key];
    }
    for (const [laneId, block] of Object.entries(this.state.lanes)) {
      if (block.until <= now) delete this.state.lanes[laneId];
    }
  }

  private key(model: string, lane: string): string {
    return `${model}|${lane}`;
  }

  laneBlocked(lane: string, now = Date.now()): boolean {
    const block = this.state.lanes[lane];
    return Boolean(block && block.until > now);
  }

  bucketCooling(model: string, lane: string, now = Date.now()): boolean {
    if (this.laneBlocked(lane, now)) return true;
    const bucket = this.state.buckets[this.key(model, lane)];
    return Boolean(bucket && bucket.until > now);
  }

  bucketRemaining(model: string, lane: string, now = Date.now()): number {
    const bucket = this.state.buckets[this.key(model, lane)];
    const laneBlock = this.state.lanes[lane];
    return Math.max(0, (bucket?.until || 0) - now, (laneBlock?.until || 0) - now);
  }

  /** Minimum positive wait among lanes that are cooling for this model. */
  minRemainingForModel(model: string, lanes: string[], now = Date.now()): number {
    let min = 0;
    for (const lane of lanes) {
      const remaining = this.bucketRemaining(model, lane, now);
      if (remaining > 0 && (min === 0 || remaining < min)) min = remaining;
    }
    return min;
  }

  /** Minimum positive wait among all lane-wide blocks (any model). */
  minLaneBlockRemaining(lanes: string[], now = Date.now()): number {
    let min = 0;
    for (const lane of lanes) {
      const block = this.state.lanes[lane];
      const remaining = block ? block.until - now : 0;
      if (remaining > 0 && (min === 0 || remaining < min)) min = remaining;
    }
    return min;
  }

  recordFailure(input: QuotaFailureInput): void {
    const now = input.nowMs ?? Date.now();
    const until = now + Math.max(0, Math.floor(input.cooldownMs));
    if (until <= now) return;
    const key = this.key(input.model, input.lane);
    const previous = this.state.buckets[key];
    const previousFailures = previous && previous.until > now ? previous.failures : 0;
    const bucket: QuotaBucketState = {
      model: input.model,
      lane: input.lane,
      until: Math.max(until, previous && previous.until > now ? previous.until : 0),
      at: now,
      status: input.status,
      type: input.type,
      category: input.category,
      failures: previousFailures + 1,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
    };
    this.state.buckets[key] = bucket;
    if (input.laneWide) {
      const prevBlock = this.state.lanes[input.lane];
      const prevBlockFailures = prevBlock && prevBlock.until > now ? prevBlock.failures : 0;
      this.state.lanes[input.lane] = {
        lane: input.lane,
        until: Math.max(until, prevBlock && prevBlock.until > now ? prevBlock.until : 0),
        at: now,
        status: input.status,
        type: input.type,
        category: input.category,
        failures: prevBlockFailures + 1,
      };
    }
    this.save();
  }

  recordSuccess(model: string, lane: string): boolean {
    const key = this.key(model, lane);
    let changed = this.dirty;
    if (this.state.buckets[key]) {
      delete this.state.buckets[key];
      changed = true;
    }
    if (this.state.lanes[lane]) {
      delete this.state.lanes[lane];
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  markSuccessMeta(model: string, lane: string): void {
    const bucket = this.state.buckets[this.key(model, lane)];
    if (bucket) {
      bucket.lastSuccessAt = new Date().toISOString();
      this.save();
    }
  }

  summary(now = Date.now()): QuotaSummary {
    const cooldowns: QuotaBucketView[] = [];
    for (const bucket of Object.values(this.state.buckets)) {
      if (bucket.until <= now) continue;
      cooldowns.push({
        model: bucket.model,
        lane: bucket.lane,
        category: bucket.category,
        status: bucket.status,
        type: bucket.type,
        failures: bucket.failures,
        until: new Date(bucket.until).toISOString(),
        retryAfterSec: Math.max(1, Math.ceil((bucket.until - now) / 1000)),
        laneWide: this.laneBlocked(bucket.lane, now),
      });
    }
    cooldowns.sort((a, b) => a.retryAfterSec - b.retryAfterSec || a.model.localeCompare(b.model) || a.lane.localeCompare(b.lane));
    const laneBlocks = Object.values(this.state.lanes)
      .filter((block) => block.until > now)
      .map((block) => ({
        lane: block.lane,
        category: block.category,
        until: new Date(block.until).toISOString(),
        retryAfterSec: Math.max(1, Math.ceil((block.until - now) / 1000)),
        failures: block.failures,
      }))
      .sort((a, b) => a.retryAfterSec - b.retryAfterSec || a.lane.localeCompare(b.lane));
    let nextUntil = 0;
    for (const bucket of Object.values(this.state.buckets)) {
      if (bucket.until > now && (!nextUntil || bucket.until < nextUntil)) nextUntil = bucket.until;
    }
    for (const block of Object.values(this.state.lanes)) {
      if (block.until > now && (!nextUntil || block.until < nextUntil)) nextUntil = block.until;
    }
    return {
      updatedAt: this.state.updatedAt,
      activeCount: cooldowns.length,
      laneBlockCount: laneBlocks.length,
      nextAvailableAt: nextUntil ? new Date(nextUntil).toISOString() : null,
      cooldowns,
      laneBlocks,
    };
  }
}
