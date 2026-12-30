// Upstream error taxonomy and Retry-After parsing for the Free OC gateway.
// Classification is deliberately conservative: only failures that can be
// addressed locally (new session, another egress lane, fallback model, offline
// retry) are marked retryable. Upstream quota, region blocks and abuse
// enforcement are reported honestly and never hidden.

export type ErrorCategory =
  | "QUOTA"
  | "RATE_LIMIT"
  | "FORBIDDEN"
  | "REGION_BLOCKED"
  | "IP_ABUSE"
  | "AUTH"
  | "FINGERPRINT_REJECTED"
  | "UPGRADE_REQUIRED"
  | "MODEL_DEPRECATED"
  | "OVERLOADED"
  | "NETWORK"
  | "TIMEOUT"
  | "BAD_REQUEST"
  | "UNKNOWN";

export interface UpstreamFailureInfo {
  at: string;
  status: number;
  type: string;
  message: string;
  logId: string | null;
  ipAbuse: boolean;
  category: ErrorCategory;
  retryable: boolean;
}

/**
 * Hard safety ceiling for honoring a very large Retry-After value. The real
 * upstream sends day-scale waits (observed 4086s..~77900s), so the old 30s cap
 * was dishonest. Only absurd values above 7 days are clamped locally.
 */
export const MAX_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Parse Retry-After (delta seconds or HTTP date) without the historical 30s
 * cap. Values are clamped only at the 7-day safety ceiling.
 */
export function retryAfterMs(headers: Headers, nowMs: number = Date.now()): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const secs = Number(text);
    if (!Number.isFinite(secs) || secs <= 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, secs * 1000);
  }
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  const delta = at - nowMs;
  return delta > 0 ? Math.min(MAX_RETRY_AFTER_MS, delta) : null;
}

export function requestLogIdFromHeaders(headers: Headers): string | null {
  return headers.get("x-opencode-log-id") || headers.get("x-request-id") || null;
}

const FINGERPRINT_RE =
  /fingerprint|tool[s]?[ _-]?(?:schema|definition|validation)|unknown (?:field|tool)|invalid (?:tool|schema|parameter)|missing (?:required )?tool|strict|unsupported (?:field|parameter)|extra fields|additional properties/i;

export function classifyUpstreamFailure(
  status: number,
  text: string,
  json: any | null,
  headers?: Headers
): UpstreamFailureInfo {
  const type = String(json?.error?.type || json?.type || (status === 429 ? "FreeUsageLimitError" : "upstream_error"));
  const message = String(json?.error?.message || json?.message || text.slice(0, 600) || `HTTP ${status}`);
  const haystack = `${type} ${message} ${text.slice(0, 2000)}`;
  const ipAbuse = /abusive traffic|detect abuse|abuse detected|ip[ _-]?(?:abuse|blocked|banned)/i.test(haystack);

  let category: ErrorCategory = "UNKNOWN";
  if (ipAbuse) {
    category = "IP_ABUSE";
  } else if (status === 401) {
    category = "AUTH";
  } else if (status === 403) {
    if (/region|country|territory|geo[ -]?block|not available in your/i.test(haystack) || type === "RegionError") {
      category = "REGION_BLOCKED";
    } else if (/free usage limit|rate limit|too many requests|quota/i.test(haystack)) {
      category = "QUOTA";
    } else if (/auth|api[ _-]?key|unauthori[sz]ed|forbidden|credential/i.test(haystack)) {
      category = "AUTH";
    } else {
      category = "FORBIDDEN";
    }
  } else if (status === 426) {
    category = "UPGRADE_REQUIRED";
  } else if (status === 429) {
    category = /free usage limit|freeusagelimiterror|free usage exceeded|quota/i.test(haystack) ? "QUOTA" : "RATE_LIMIT";
  } else if (status === 408 || status === 504) {
    category = "TIMEOUT";
  } else if (status === 404 || status === 410) {
    category = /model|deprecat|retired|not found/i.test(haystack) ? "MODEL_DEPRECATED" : "BAD_REQUEST";
  } else if (status === 400 || status === 422) {
    if (FINGERPRINT_RE.test(haystack)) category = "FINGERPRINT_REJECTED";
    else if (/model/i.test(haystack) && /not found|unsupported|invalid|deprecat|retired/i.test(haystack)) category = "MODEL_DEPRECATED";
    else category = "BAD_REQUEST";
  } else if (status >= 500) {
    category = "OVERLOADED";
  } else if (status === 0) {
    category = "NETWORK";
  } else if (status >= 200 && status < 300) {
    category = "UNKNOWN";
  }

  const retryable =
    category === "QUOTA" ||
    category === "RATE_LIMIT" ||
    category === "FORBIDDEN" ||
    category === "UPGRADE_REQUIRED" ||
    category === "FINGERPRINT_REJECTED" ||
    category === "OVERLOADED" ||
    category === "NETWORK" ||
    category === "TIMEOUT";

  return {
    at: new Date().toISOString(),
    status,
    type,
    message,
    logId: headers ? requestLogIdFromHeaders(headers) : null,
    ipAbuse,
    category,
    retryable,
  };
}

/** Default cooldown before a model/lane bucket should be tried again. */
export function defaultCooldownMs(category: ErrorCategory): number {
  switch (category) {
    case "QUOTA":
      return 60_000;
    case "RATE_LIMIT":
      return 30_000;
    case "FORBIDDEN":
      return 15_000;
    case "REGION_BLOCKED":
      return 30 * 60_000;
    case "IP_ABUSE":
      return 10 * 60_000;
    case "AUTH":
      return 10 * 60_000;
    case "UPGRADE_REQUIRED":
      return 10 * 60_000;
    case "FINGERPRINT_REJECTED":
      return 5 * 60_000;
    case "MODEL_DEPRECATED":
      return 24 * 60 * 60_000;
    case "OVERLOADED":
      return 15_000;
    case "NETWORK":
      return 10_000;
    case "TIMEOUT":
      return 15_000;
    default:
      return 5_000;
  }
}

export function cooldownMsForFailure(info: Pick<UpstreamFailureInfo, "category">, retryAfter?: number | null): number {
  const base = defaultCooldownMs(info.category);
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
    const floor = info.category === "QUOTA" ? 15_000 : info.category === "RATE_LIMIT" ? 5_000 : 0;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(base, retryAfter, floor));
  }
  return base;
}
