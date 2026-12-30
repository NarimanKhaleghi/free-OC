// English-language local status page for the Free OC gateway.
// Rendered only from in-memory/persistent local state; never prints credentials.
import type { GatewayState } from "./app.ts";
import type { UsageData, UsageTotals } from "./usage.ts";
import { PREFERRED_MODEL_ID, opencodePackageFor, variantsForModel, type ModelInfo } from "./models.ts";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmt(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)).toLocaleString("en-US") : "0";
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  return `${iso.replace("T", " ").slice(0, 19)} UTC`;
}

function formatLimit(m: ModelInfo): string {
  const l = m.limit || {};
  const parts = [l.context ? `${l.context.toLocaleString("en-US")} ctx` : ""];
  if (l.input) parts.push(`${l.input.toLocaleString("en-US")} in`);
  if (l.output) parts.push(`${l.output.toLocaleString("en-US")} out`);
  return parts.filter(Boolean).join(" · ") || "—";
}

function formatModalities(m: ModelInfo): string {
  const input = m.modalities?.input || [];
  const output = m.modalities?.output || [];
  return `${input.join(", ") || "text"} → ${output.join(", ") || "text"}`;
}

function formatVariants(m: ModelInfo): string {
  const variants = variantsForModel(m);
  if (variants.length === 0) return `<span class="muted">Reasoning on/off only</span>`;
  const chips = variants
    .map((v) => `<span class="chip${v.id === "max" && m.id === PREFERRED_MODEL_ID ? " chip-accent" : ""}">${esc(v.id)}</span>`)
    .join("");
  return `<div class="chips">${chips}</div>`;
}

function emptyTotals(): UsageTotals {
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

interface UsageRow {
  id: string;
  name: string;
  active: boolean;
  totals: UsageTotals;
}

function buildUsageRows(models: ModelInfo[], usage: UsageData): UsageRow[] {
  const map = new Map<string, UsageRow>();
  for (const model of models) {
    map.set(model.id, {
      id: model.id,
      name: model.name || model.id,
      active: true,
      totals: usage.models[model.id] || emptyTotals(),
    });
  }
  for (const [id, totals] of Object.entries(usage.models)) {
    if (!map.has(id)) {
      map.set(id, { id, name: id, active: false, totals });
    }
  }
  return [...map.values()].sort((a, b) => {
    const ta = a.totals.totalTokens || a.totals.promptTokens + a.totals.completionTokens;
    const tb = b.totals.totalTokens || b.totals.promptTokens + b.totals.completionTokens;
    if (tb !== ta) return tb - ta;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

function usageSummaryHtml(usage: UsageData): string {
  const t = usage.totals;
  return `
    <div class="card"><div class="k">Total tokens</div><div class="v">${fmt(t.totalTokens)}</div><div class="card-sub">prompt + completion</div></div>
    <div class="card"><div class="k">Prompt tokens</div><div class="v">${fmt(t.promptTokens)}</div><div class="card-sub">cached: ${fmt(t.cachedTokens)}</div></div>
    <div class="card"><div class="k">Completion tokens</div><div class="v">${fmt(t.completionTokens)}</div><div class="card-sub">reasoning: ${fmt(t.reasoningTokens)}</div></div>
    <div class="card"><div class="k">Tracked responses</div><div class="v">${fmt(t.requests)}</div><div class="card-sub">missing usage: ${fmt(t.missingUsage)}</div></div>`;
}

function usageChartHtml(rows: UsageRow[], usage: UsageData): string {
  const maxTotal = Math.max(
    1,
    ...rows.map((row) => row.totals.totalTokens || row.totals.promptTokens + row.totals.completionTokens)
  );
  const grandTotal = usage.totals.totalTokens || usage.totals.promptTokens + usage.totals.completionTokens;
  return rows
    .map((row) => {
      const t = row.totals;
      const total = t.totalTokens || t.promptTokens + t.completionTokens;
      const prompt = Math.max(0, t.promptTokens);
      const completion = Math.max(0, t.completionTokens);
      const cached = Math.min(prompt, Math.max(0, t.cachedTokens));
      const reasoning = Math.min(completion, Math.max(0, t.reasoningTokens));
      const inputPlain = prompt - cached;
      const outputPlain = completion - reasoning;
      const barBase = prompt + completion;
      const outerPct = total > 0 ? Math.max(0.5, Math.min(100, (total / maxTotal) * 100)) : 0;
      const sharePct = grandTotal > 0 ? (total / grandTotal) * 100 : 0;
      const seg = (value: number, cls: string, label: string) => {
        if (value <= 0 || barBase <= 0) return "";
        return `<span class="bar-seg ${cls}" style="flex:${value} 1 0" title="${esc(label)}: ${fmt(value)}"></span>`;
      };
      const segments =
        barBase > 0
          ? seg(inputPlain, "seg-input", "Input (non-cached)") +
            seg(cached, "seg-cached", "Cached input") +
            seg(outputPlain, "seg-output", "Output (non-reasoning)") +
            seg(reasoning, "seg-reasoning", "Reasoning")
          : total > 0
            ? `<span class="bar-seg seg-input" style="flex:1 1 100%" title="Total: ${fmt(total)}"></span>`
            : "";
      const fill = outerPct > 0
        ? `<div class="bar-fill" style="width:${outerPct.toFixed(3)}%">${segments}</div>`
        : "";
      return `<div class="usage-row">
        <div class="usage-label">
          <div class="model-name">${esc(row.name)} ${row.active ? "" : '<span class="badge badge-muted">historical</span>'}</div>
          <div class="model-id">${esc(row.id)}</div>
        </div>
        <div class="bar-track" title="${esc(row.id)} · total ${fmt(total)} tokens · ${sharePct.toFixed(1)}% of all tokens">${fill}</div>
        <div class="bar-total">${fmt(total)} <span class="muted small">tokens · ${sharePct.toFixed(1)}%</span></div>
      </div>`;
    })
    .join("\n");
}

function usageTableHtml(rows: UsageRow[], usage: UsageData): string {
  const grandTotal = usage.totals.totalTokens || usage.totals.promptTokens + usage.totals.completionTokens;
  const body = rows
    .map((row) => {
      const t = row.totals;
      const total = t.totalTokens || t.promptTokens + t.completionTokens;
      const share = grandTotal > 0 ? `${((total / grandTotal) * 100).toFixed(2)}%` : "0.00%";
      return `<tr class="${row.active ? "" : "historical-row"}">
        <td>
          <div class="model-name">${esc(row.name)}</div>
          <div class="model-id">${esc(row.id)}${row.active ? "" : " · removed from active catalog"}</div>
        </td>
        <td class="num">${fmt(t.requests)}</td>
        <td class="num">${fmt(t.promptTokens)}</td>
        <td class="num">${fmt(t.cachedTokens)}</td>
        <td class="num">${fmt(t.completionTokens)}</td>
        <td class="num">${fmt(t.reasoningTokens)}</td>
        <td class="num"><strong>${fmt(total)}</strong></td>
        <td class="num">${share}</td>
        <td class="num">${fmt(t.missingUsage)}</td>
        <td class="mono small">${esc(formatTimestamp(t.lastUsedAt))}</td>
      </tr>`;
    })
    .join("\n");
  return body;
}

export interface PanelOptions {
  url: string;
  upstream: string;
  maxConcurrency: number;
  minIntervalMs: number;
  fallbackEnabled: boolean;
  fallbackModels: string[];
  autoSyncConfig: boolean;
  usageFile: string | null;
  host: string;
  port: number;
}

export function renderPanel(state: GatewayState, opts: PanelOptions): string {
  const status = state.gate.status;
  const statusLabel = {
    open: "Healthy · upstream accepting requests",
    throttled: "Rate limited · backing off and rotating session",
    blocked: "Egress flagged · waiting for cooldown",
    error: "Upstream error",
    unknown: "Waiting for first upstream request",
  }[status] || status;
  const statusClass = status === "open" ? "ok" : status === "unknown" ? "idle" : "warn";

  const models = state.models;
  const preferred = models.find((m) => m.id === PREFERRED_MODEL_ID);
  const rows = models
    .map((m) => {
      const isDefault = m.id === PREFERRED_MODEL_ID;
      const pkg = opencodePackageFor(m);
      return `<tr class="${isDefault ? "featured" : ""}">
        <td>
          <div class="model-name">${esc(m.name)} ${isDefault ? '<span class="badge">DEFAULT · max effort</span>' : ""}</div>
          <div class="model-id">${esc(m.id)}</div>
          ${m.description ? `<div class="model-desc">${esc(m.description)}</div>` : ""}
        </td>
        <td>${formatVariants(m)}</td>
        <td class="num">${esc(formatLimit(m))}</td>
        <td class="mono small">${esc(formatModalities(m))}</td>
        <td class="mono small">${esc(pkg)}</td>
        <td class="mono small">${esc(m.release_date || "—")}</td>
      </tr>`;
    })
    .join("\n");

  const err = state.gate.lastError;
  const lastErrorHtml = err
    ? `<div class="error-box">
        <div><strong>Last upstream error</strong> <span class="mono small">${esc(err.at)}</span></div>
        <div class="mono">HTTP ${esc(err.status)} · ${esc(err.type)}</div>
        <div class="small">${esc(err.message)}${err.logId ? ` <span class="muted">(log ${esc(err.logId)})</span>` : ""}</div>
      </div>`
    : `<div class="muted">No upstream errors recorded in this process.</div>`;

  const fallbackText = opts.fallbackEnabled
    ? `Enabled (${opts.fallbackModels.length} free models, in order)`
    : "Disabled";
  const autoSyncText = opts.autoSyncConfig ? "Enabled (hourly discovery + startup)" : "Disabled";
  const sessionRotationText = state.config.rotateSessionPerRequest
    ? "Enabled (fresh upstream session per request and per retry)"
    : "Retries only (session reused while active)";
  const lanes = state.egress.lanes || [];
  const quota = state.egress.quota;
  const activeCooldowns = quota?.cooldowns || [];
  const laneBlocks = quota?.laneBlocks || [];
  const laneRows = lanes
    .map((lane) => {
      const isLast = lane.id === state.egress.lastLaneId;
      return `<tr class="${isLast ? "featured" : ""}">
        <td><div class="model-name mono">${esc(lane.id)} ${isLast ? '<span class="badge">LAST USED</span>' : ""}</div></td>
        <td class="mono small">${esc(lane.kind)}</td>
        <td class="num">${lane.family ? `IPv${esc(lane.family)}` : "system"}</td>
        <td class="small">${lane.boundLocalAddress ? "bound local source" : "default route"}</td>
        <td class="small">${lane.proxy ? "configured proxy (hidden)" : "direct"}</td>
      </tr>`;
    })
    .join("\n");
  const cooldownRows = activeCooldowns
    .map(
      (c) => `<tr>
        <td class="mono small">${esc(c.model)}</td>
        <td class="mono small">${esc(c.lane)}</td>
        <td class="small">${esc(c.category)} · HTTP ${esc(c.status)} ${esc(c.type)}</td>
        <td class="num">${esc(c.failures)}</td>
        <td class="num">${esc(c.retryAfterSec)}s</td>
        <td class="mono small">${esc(formatTimestamp(c.until))}</td>
      </tr>`
    )
    .join("\n");
  const laneBlockRows = laneBlocks
    .map(
      (b) => `<tr>
        <td class="mono small">${esc(b.lane)}</td>
        <td class="small">${esc(b.category)}</td>
        <td class="num">${esc(b.failures)}</td>
        <td class="num">${esc(b.retryAfterSec)}s</td>
        <td class="mono small">${esc(formatTimestamp(b.until))}</td>
      </tr>`
    )
    .join("\n");
  const cooldownHtml =
    activeCooldowns.length === 0 && laneBlockRows.length === 0
      ? `<div class="muted">No active cooldowns. Failed free-model lanes cool down independently and persist in <span class="mono">quota.json</span>.</div>`
      : `${laneBlockRows ? `<h3 style="margin:4px 0 10px;font-size:13px;font-weight:600">Lane-wide blocks</h3><div class="table-scroll"><table><thead><tr><th>Egress lane</th><th>Category</th><th>Failures</th><th>Retry after</th><th>Until</th></tr></thead><tbody>${laneBlockRows}</tbody></table></div>` : ""}
         ${cooldownRows ? `<h3 style="margin:14px 0 10px;font-size:13px;font-weight:600">Model × lane cooldowns</h3><div class="table-scroll"><table><thead><tr><th>Model</th><th>Egress lane</th><th>Error</th><th>Failures</th><th>Retry after</th><th>Until</th></tr></thead><tbody>${cooldownRows}</tbody></table></div>` : ""}`;
  const usage = state.usage;
  const usageRows = buildUsageRows(models, usage);
  const usageFileDisplay = opts.usageFile
    ? opts.usageFile.replace(/^\/home\/[^/]+/, "~")
    : "in-memory only";
  const totalUsageTokens = usage.totals.totalTokens || usage.totals.promptTokens + usage.totals.completionTokens;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Free OC Gateway · Local Status</title>
  <style>
    :root { color-scheme: dark; --bg:#0b0d10; --panel:#12161c; --line:#232a33; --text:#e8edf3; --muted:#8c98a8; --accent:#67e8a5; --warn:#f5b96b; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:14px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
    .wrap { max-width:1240px; margin:0 auto; padding:32px 24px 56px; }
    header { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:16px; border-bottom:1px solid var(--line); padding-bottom:20px; margin-bottom:24px; }
    h1 { margin:0; font-size:22px; letter-spacing:-.02em; }
    .sub { color:var(--muted); font-size:13px; margin-top:4px; }
    .pill { display:inline-flex; align-items:center; gap:8px; border:1px solid var(--line); border-radius:999px; padding:6px 13px; font-size:12px; background:#151a21; }
    .dot { width:8px; height:8px; border-radius:50%; background:var(--muted); }
    .pill.ok .dot { background:var(--accent); box-shadow:0 0 10px rgba(103,232,165,.55); }
    .pill.warn .dot { background:var(--warn); }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(165px,1fr)); gap:12px; margin-bottom:24px; }
    .usage-grid { margin-bottom:18px; }
    .card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
    .card .k { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em; }
    .card .v { font-size:21px; font-weight:600; margin-top:4px; font-variant-numeric:tabular-nums; }
    .card .card-sub { color:var(--muted); font-size:11px; margin-top:2px; font-variant-numeric:tabular-nums; }
    section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:18px 20px; margin-bottom:18px; }
    h2 { margin:0 0 14px; font-size:14px; letter-spacing:.01em; }
    .kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px 24px; }
    .kv div { display:flex; justify-content:space-between; gap:12px; border-bottom:1px dashed var(--line); padding-bottom:6px; }
    .kv span:first-child { color:var(--muted); }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
    .small { font-size:12px; }
    .muted { color:var(--muted); }
    .badge { display:inline-block; border:1px solid rgba(103,232,165,.35); color:var(--accent); background:rgba(103,232,165,.08); border-radius:4px; font-size:10px; font-weight:600; padding:2px 6px; margin-left:6px; letter-spacing:.03em; vertical-align:middle; }
    .badge-muted { border-color:var(--line); color:var(--muted); background:#151a21; }
    .chips { display:flex; flex-wrap:wrap; gap:4px; }
    .chip { border:1px solid var(--line); border-radius:4px; padding:1px 6px; font-size:11px; color:var(--text); background:#171c24; font-family:ui-monospace,monospace; }
    .chip-accent { border-color:rgba(103,232,165,.5); color:var(--accent); }
    table { width:100%; border-collapse:collapse; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
    th { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.06em; font-weight:600; white-space:nowrap; }
    tr.featured { background:rgba(103,232,165,.035); }
    tr.historical-row { opacity:.72; }
    .model-name { font-weight:600; }
    .model-id { color:var(--muted); font-size:12px; font-family:ui-monospace,monospace; }
    .model-desc { color:var(--muted); font-size:12px; margin-top:4px; max-width:380px; }
    .num { font-variant-numeric:tabular-nums; font-size:12px; white-space:nowrap; }
    .error-box { border:1px solid rgba(245,185,107,.35); background:rgba(245,185,107,.06); border-radius:8px; padding:12px 14px; }
    .error-box > div + div { margin-top:4px; }
    footer { color:var(--muted); font-size:12px; text-align:center; margin-top:26px; }
    button { background:#1b222c; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:6px 12px; font:inherit; cursor:pointer; }
    button:hover { border-color:#3a4656; }
    .table-scroll { overflow-x:auto; }
    .legend { display:flex; flex-wrap:wrap; gap:14px; font-size:12px; color:var(--muted); margin-bottom:12px; }
    .legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:5px; vertical-align:middle; }
    .usage-row { display:grid; grid-template-columns:minmax(180px,260px) 1fr 160px; gap:14px; align-items:center; padding:9px 0; border-bottom:1px dashed var(--line); }
    .usage-row:last-child { border-bottom:0; }
    .usage-label .model-name { font-size:13px; }
    .bar-track { height:16px; background:#0d1117; border:1px solid var(--line); border-radius:4px; overflow:hidden; }
    .bar-fill { height:100%; display:flex; min-width:2px; }
    .bar-seg { height:100%; display:block; min-width:1px; }
    .seg-input { background:#4f8ff7; }
    .seg-cached { background:#2dd4bf; }
    .seg-output { background:#67e8a5; }
    .seg-reasoning { background:#c084fc; }
    .bar-total { text-align:right; font-variant-numeric:tabular-nums; font-size:12px; white-space:nowrap; }
    .usage-meta { color:var(--muted); font-size:12px; margin:10px 0 0; line-height:1.7; }
    .empty-usage { color:var(--muted); padding:12px 0; }
    @media (max-width:760px) { .usage-row { grid-template-columns:1fr; gap:6px; } .bar-total { text-align:left; } }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Free OC Gateway</h1>
        <div class="sub">Local OpenAI-compatible gateway for OpenCode free models · loopback only</div>
      </div>
      <div style="display:flex;align-items:center;gap:10px">
        <span id="statusPill" class="pill ${statusClass}"><span class="dot"></span><span id="statusText">${esc(statusLabel)}</span></span>
        <button onclick="location.reload()">Refresh</button>
      </div>
    </header>

    <div class="grid">
      <div class="card"><div class="k">Requests</div><div class="v" id="statRequests">${state.stats.requests}</div></div>
      <div class="card"><div class="k">Completed</div><div class="v" id="statCompleted">${state.stats.completed}</div></div>
      <div class="card"><div class="k">Failed</div><div class="v" id="statFailed">${state.stats.failed}</div></div>
      <div class="card"><div class="k">Session retries</div><div class="v" id="statRetries">${state.stats.retries}</div></div>
      <div class="card"><div class="k">Session rotations</div><div class="v" id="statSessionRotations">${state.stats.sessionRotations}</div></div>
      <div class="card"><div class="k">Lane rotations</div><div class="v" id="statLaneRotations">${state.stats.laneRotations}</div></div>
      <div class="card"><div class="k">Circuit skips</div><div class="v" id="statCircuitSkips">${state.stats.circuitSkips}</div></div>
      <div class="card"><div class="k">Fallback switches</div><div class="v" id="statFallbacks">${state.stats.fallbacks}</div></div>
      <div class="card"><div class="k">Active models</div><div class="v" id="statModels">${models.length}</div></div>
      <div class="card"><div class="k">Last success</div><div class="v small mono" id="statSuccess">${esc(formatTimestamp(state.gate.lastSuccessAt))}</div></div>
    </div>

    <section>
      <h2>Gateway configuration</h2>
      <div class="kv">
        <div><span>Listen</span><span class="mono">${esc(opts.url)}</span></div>
        <div><span>Upstream</span><span class="mono">${esc(opts.upstream)}</span></div>
        <div><span>Runtime</span><span class="mono">${esc(state.runtime || "")}</span></div>
        <div><span>Catalog source</span><span class="mono">${esc(state.modelsSource)}</span></div>
        <div><span>Default model</span><span class="mono">${esc(preferred ? `${PREFERRED_MODEL_ID}#max` : "—")}</span></div>
        <div><span>Default reasoning effort</span><span class="mono">${esc(preferred ? "max" : "—")}</span></div>
        <div><span>Request pacing</span><span class="mono">max ${opts.maxConcurrency} concurrent · ${opts.minIntervalMs} ms spacing</span></div>
        <div><span>Automatic model fallback</span><span class="small">${esc(fallbackText)}</span></div>
        <div><span>OpenCode config auto-sync</span><span class="small">${esc(autoSyncText)}</span></div>
        <div><span>Session rotation</span><span class="small">${esc(sessionRotationText)}</span></div>
        <div><span>Egress lanes</span><span class="mono">${lanes.length} configured · last used ${esc(state.egress.lastLaneId || "—")}</span></div>
        <div><span>Free-model cooldowns</span><span class="mono">${activeCooldowns.length} active${quota?.nextAvailableAt ? ` · next ${esc(formatTimestamp(quota.nextAvailableAt))}` : ""}</span></div>
      </div>
    </section>

    <section>
      <h2>Egress lanes &amp; quota cooldowns <span class="muted small">(session/IP rotation · loopback-only gate)</span></h2>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Lane</th><th>Kind</th><th>Family</th><th>Source binding</th><th>Transport</th></tr></thead>
          <tbody>${laneRows}</tbody>
        </table>
      </div>
      ${cooldownHtml}
      <p class="usage-meta">
        The gateway rotates fresh upstream sessions, rotates free models on fallback, and round-robins requests across these egress lanes.
        Cooldowns honor the upstream <span class="mono">Retry-After</span> and are persisted so restarts fail fast instead of hammering a limited lane.
        Upstream server-side free-usage quotas, region blocks and abuse enforcement remain authoritative and cannot be reset locally.
      </p>
    </section>

    <section>
      <h2>Token usage <span class="muted small">(persistent exact accounting per model)</span></h2>
      <div class="grid usage-grid" id="usageSummary">${usageSummaryHtml(usage)}</div>
      <h3 style="margin:4px 0 10px;font-size:13px;font-weight:600">Usage by model</h3>
      <div class="legend">
        <span><i class="seg-input" style="background:#4f8ff7"></i>Input (non-cached)</span>
        <span><i style="background:#2dd4bf"></i>Cached input</span>
        <span><i style="background:#67e8a5"></i>Output (non-reasoning)</span>
        <span><i style="background:#c084fc"></i>Reasoning</span>
      </div>
      <div id="usageChart">
        ${usageRows.length ? usageChartHtml(usageRows, usage) : '<div class="empty-usage">No usage recorded yet.</div>'}
      </div>
      <div class="table-scroll" style="margin-top:14px">
        <table>
          <thead><tr><th>Model</th><th>Responses</th><th>Prompt</th><th>Cached</th><th>Completion</th><th>Reasoning</th><th>Total</th><th>Share</th><th>Missing usage</th><th>Last used</th></tr></thead>
          <tbody id="usageTable">${usageRows.length ? usageTableHtml(usageRows, usage) : '<tr><td colspan="10" class="muted">No responses recorded yet.</td></tr>'}</tbody>
        </table>
      </div>
      <p class="usage-meta" id="usageMeta">
        Usage totals come from upstream <span class="mono">usage</span> objects and are persisted to
        <span class="mono">${esc(usageFileDisplay)}</span>.<br />
        Since <span class="mono">${esc(formatTimestamp(usage.since))}</span> · Updated <span class="mono">${esc(formatTimestamp(usage.updatedAt))}</span> ·
        Total tokens <span class="mono">${fmt(totalUsageTokens)}</span> ·
        Reasoning tokens are a subset of completion; cached tokens are a subset of prompt; total = prompt + completion.
      </p>
    </section>

    <section>
      <h2>Model catalog <span class="muted small">(${models.length} active free models · full upstream metadata)</span></h2>
      <div class="table-scroll">
        <table>
          <thead><tr><th>Model</th><th>Reasoning variants</th><th>Token limits</th><th>Modalities</th><th>Package</th><th>Released</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>

    <section>
      <h2>Upstream status</h2>
      ${lastErrorHtml}
    </section>

    <footer>Local service · no credentials stored or displayed · data refreshes automatically</footer>
  </div>
  <script>
    function escHtml(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    function fmtNum(value) {
      var n = Number(value);
      return Number.isFinite(n) ? Math.max(0, Math.trunc(n)).toLocaleString('en-US') : '0';
    }
    function fmtTime(iso) {
      if (!iso) return '—';
      return String(iso).replace('T', ' ').slice(0, 19) + ' UTC';
    }
    function emptyTotals() {
      return { requests:0, missingUsage:0, promptTokens:0, completionTokens:0, totalTokens:0, cachedTokens:0, reasoningTokens:0, firstUsedAt:null, lastUsedAt:null };
    }
    function buildUsageRows(data) {
      var map = {};
      var active = Array.isArray(data.activeModels) ? data.activeModels : [];
      active.forEach(function (m) {
        if (!m || !m.id) return;
        map[m.id] = { id:m.id, name:m.name || m.id, active:true, totals:(data.models && data.models[m.id]) || emptyTotals() };
      });
      var models = data.models && typeof data.models === 'object' ? data.models : {};
      Object.keys(models).forEach(function (id) {
        if (!map[id]) map[id] = { id:id, name:id, active:false, totals:models[id] || emptyTotals() };
      });
      return Object.keys(map).map(function (id) { return map[id]; }).sort(function (a, b) {
        var ta = a.totals.totalTokens || a.totals.promptTokens + a.totals.completionTokens;
        var tb = b.totals.totalTokens || b.totals.promptTokens + b.totals.completionTokens;
        if (tb !== ta) return tb - ta;
        if (a.active !== b.active) return a.active ? -1 : 1;
        return a.id.localeCompare(b.id);
      });
    }
    function renderUsage(data) {
      var t = data.totals || emptyTotals();
      var summary = document.getElementById('usageSummary');
      if (summary) {
        summary.innerHTML =
          '<div class="card"><div class="k">Total tokens</div><div class="v">' + fmtNum(t.totalTokens) + '</div><div class="card-sub">prompt + completion</div></div>' +
          '<div class="card"><div class="k">Prompt tokens</div><div class="v">' + fmtNum(t.promptTokens) + '</div><div class="card-sub">cached: ' + fmtNum(t.cachedTokens) + '</div></div>' +
          '<div class="card"><div class="k">Completion tokens</div><div class="v">' + fmtNum(t.completionTokens) + '</div><div class="card-sub">reasoning: ' + fmtNum(t.reasoningTokens) + '</div></div>' +
          '<div class="card"><div class="k">Tracked responses</div><div class="v">' + fmtNum(t.requests) + '</div><div class="card-sub">missing usage: ' + fmtNum(t.missingUsage) + '</div></div>';
      }
      var rows = buildUsageRows(data);
      var maxTotal = 1;
      rows.forEach(function (row) {
        var total = row.totals.totalTokens || row.totals.promptTokens + row.totals.completionTokens;
        if (total > maxTotal) maxTotal = total;
      });
      var grandTotal = t.totalTokens || t.promptTokens + t.completionTokens;
      var chart = document.getElementById('usageChart');
      if (chart) {
        if (!rows.length) {
          chart.innerHTML = '<div class="empty-usage">No usage recorded yet.</div>';
        } else {
          chart.innerHTML = rows.map(function (row) {
            var rt = row.totals;
            var total = rt.totalTokens || rt.promptTokens + rt.completionTokens;
            var prompt = Math.max(0, rt.promptTokens);
            var completion = Math.max(0, rt.completionTokens);
            var cached = Math.min(prompt, Math.max(0, rt.cachedTokens));
            var reasoning = Math.min(completion, Math.max(0, rt.reasoningTokens));
            var inputPlain = prompt - cached;
            var outputPlain = completion - reasoning;
            var barBase = prompt + completion;
            var outerPct = total > 0 ? Math.max(0.5, Math.min(100, (total / maxTotal) * 100)) : 0;
            var sharePct = grandTotal > 0 ? (total / grandTotal) * 100 : 0;
            function seg(value, cls, label) {
              if (value <= 0 || barBase <= 0) return '';
              return '<span class="bar-seg ' + cls + '" style="flex:' + value + ' 1 0" title="' + escHtml(label + ': ' + fmtNum(value)) + '"></span>';
            }
            var segments = barBase > 0
              ? seg(inputPlain, 'seg-input', 'Input (non-cached)') + seg(cached, 'seg-cached', 'Cached input') + seg(outputPlain, 'seg-output', 'Output (non-reasoning)') + seg(reasoning, 'seg-reasoning', 'Reasoning')
              : (total > 0 ? '<span class="bar-seg seg-input" style="flex:1 1 100%" title="Total: ' + fmtNum(total) + '"></span>' : '');
            var fill = outerPct > 0
              ? '<div class="bar-fill" style="width:' + outerPct.toFixed(3) + '%">' + segments + '</div>'
              : '';
            return '<div class="usage-row">' +
              '<div class="usage-label"><div class="model-name">' + escHtml(row.name) + (row.active ? '' : ' <span class="badge badge-muted">historical</span>') + '</div><div class="model-id">' + escHtml(row.id) + '</div></div>' +
              '<div class="bar-track" title="' + escHtml(row.id + ' · total ' + fmtNum(total) + ' tokens · ' + sharePct.toFixed(1) + '% of all tokens') + '">' + fill + '</div>' +
              '<div class="bar-total">' + fmtNum(total) + ' <span class="muted small">tokens · ' + sharePct.toFixed(1) + '%</span></div>' +
              '</div>';
          }).join('\\n');
        }
      }
      var table = document.getElementById('usageTable');
      if (table) {
        if (!rows.length) {
          table.innerHTML = '<tr><td colspan="10" class="muted">No responses recorded yet.</td></tr>';
        } else {
          table.innerHTML = rows.map(function (row) {
            var rt = row.totals;
            var total = rt.totalTokens || rt.promptTokens + rt.completionTokens;
            var share = grandTotal > 0 ? ((total / grandTotal) * 100).toFixed(2) + '%' : '0.00%';
            return '<tr class="' + (row.active ? '' : 'historical-row') + '">' +
              '<td><div class="model-name">' + escHtml(row.name) + '</div><div class="model-id">' + escHtml(row.id) + (row.active ? '' : ' · removed from active catalog') + '</div></td>' +
              '<td class="num">' + fmtNum(rt.requests) + '</td>' +
              '<td class="num">' + fmtNum(rt.promptTokens) + '</td>' +
              '<td class="num">' + fmtNum(rt.cachedTokens) + '</td>' +
              '<td class="num">' + fmtNum(rt.completionTokens) + '</td>' +
              '<td class="num">' + fmtNum(rt.reasoningTokens) + '</td>' +
              '<td class="num"><strong>' + fmtNum(total) + '</strong></td>' +
              '<td class="num">' + share + '</td>' +
              '<td class="num">' + fmtNum(rt.missingUsage) + '</td>' +
              '<td class="mono small">' + escHtml(fmtTime(rt.lastUsedAt)) + '</td>' +
              '</tr>';
          }).join('\\n');
        }
      }
      var meta = document.getElementById('usageMeta');
      if (meta) {
        var fileText = data.filePath ? String(data.filePath).replace(/^\\/home\\/[^\\/]+/, '~') : 'in-memory only';
        meta.innerHTML = 'Usage totals come from upstream <span class="mono">usage</span> objects and are persisted to <span class="mono">' + escHtml(fileText) + '</span>.<br />' +
          'Since <span class="mono">' + escHtml(fmtTime(data.since)) + '</span> · Updated <span class="mono">' + escHtml(fmtTime(data.updatedAt)) + '</span> · ' +
          'Total tokens <span class="mono">' + fmtNum(grandTotal) + '</span> · ' +
          'Reasoning tokens are a subset of completion; cached tokens are a subset of prompt; total = prompt + completion.';
      }
    }
    async function poll() {
      try {
        var responses = await Promise.all([
          fetch('/health', { cache: 'no-store' }),
          fetch('/usage', { cache: 'no-store' })
        ]);
        if (responses[0].ok) {
          var j = await responses[0].json();
          var pill = document.getElementById('statusPill');
          var label = {
            open: 'Healthy · upstream accepting requests',
            throttled: 'Rate limited · backing off and rotating session',
            blocked: 'Egress flagged · waiting for cooldown',
            error: 'Upstream error',
            unknown: 'Waiting for first upstream request'
          }[j.gate.status] || j.gate.status;
          pill.className = 'pill ' + (j.gate.status === 'open' ? 'ok' : j.gate.status === 'unknown' ? 'idle' : 'warn');
          document.getElementById('statusText').textContent = label;
          document.getElementById('statRequests').textContent = j.stats.requests;
          document.getElementById('statCompleted').textContent = j.stats.completed;
          document.getElementById('statFailed').textContent = j.stats.failed;
          document.getElementById('statRetries').textContent = j.stats.retries;
          document.getElementById('statSessionRotations').textContent = j.stats.sessionRotations;
          document.getElementById('statLaneRotations').textContent = j.stats.laneRotations;
          document.getElementById('statCircuitSkips').textContent = j.stats.circuitSkips;
          document.getElementById('statFallbacks').textContent = j.stats.fallbacks;
          document.getElementById('statModels').textContent = j.models.length;
          document.getElementById('statSuccess').textContent = j.gate.lastSuccessAt ? j.gate.lastSuccessAt.replace('T',' ').slice(0,19) + ' UTC' : '—';
        }
        if (responses[1].ok) {
          renderUsage(await responses[1].json());
        }
      } catch (e) {}
    }
    setInterval(poll, 5000);
  </script>
</body>
</html>`;
}
