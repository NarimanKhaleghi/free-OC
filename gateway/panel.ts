// English-language local status page for the Free OC gateway.
// Rendered only from in-memory state; never prints credentials or secrets.
import type { GatewayState } from "./app.ts";
import { PREFERRED_MODEL_ID, opencodePackageFor, variantsForModel, type ModelInfo } from "./models.ts";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

export interface PanelOptions {
  url: string;
  upstream: string;
  maxConcurrency: number;
  minIntervalMs: number;
  fallbackEnabled: boolean;
  fallbackModels: string[];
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
    .card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
    .card .k { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em; }
    .card .v { font-size:21px; font-weight:600; margin-top:4px; font-variant-numeric:tabular-nums; }
    section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:18px 20px; margin-bottom:18px; }
    h2 { margin:0 0 14px; font-size:14px; letter-spacing:.01em; }
    .kv { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:10px 24px; }
    .kv div { display:flex; justify-content:space-between; gap:12px; border-bottom:1px dashed var(--line); padding-bottom:6px; }
    .kv span:first-child { color:var(--muted); }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; }
    .small { font-size:12px; }
    .muted { color:var(--muted); }
    .badge { display:inline-block; border:1px solid rgba(103,232,165,.35); color:var(--accent); background:rgba(103,232,165,.08); border-radius:4px; font-size:10px; font-weight:600; padding:2px 6px; margin-left:6px; letter-spacing:.03em; vertical-align:middle; }
    .chips { display:flex; flex-wrap:wrap; gap:4px; }
    .chip { border:1px solid var(--line); border-radius:4px; padding:1px 6px; font-size:11px; color:var(--text); background:#171c24; font-family:ui-monospace,monospace; }
    .chip-accent { border-color:rgba(103,232,165,.5); color:var(--accent); }
    table { width:100%; border-collapse:collapse; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
    th { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.06em; font-weight:600; white-space:nowrap; }
    tr.featured { background:rgba(103,232,165,.035); }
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
      <div class="card"><div class="k">Fallback switches</div><div class="v" id="statFallbacks">${state.stats.fallbacks}</div></div>
      <div class="card"><div class="k">Active models</div><div class="v" id="statModels">${models.length}</div></div>
      <div class="card"><div class="k">Last success</div><div class="v small mono" id="statSuccess">${esc(state.gate.lastSuccessAt ? state.gate.lastSuccessAt.replace("T", " ").slice(0, 19) + " UTC" : "—")}</div></div>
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
      </div>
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
    async function poll() {
      try {
        const r = await fetch('/health', { cache: 'no-store' });
        if (!r.ok) return;
        const j = await r.json();
        const pill = document.getElementById('statusPill');
        const label = {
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
        document.getElementById('statFallbacks').textContent = j.stats.fallbacks;
        document.getElementById('statModels').textContent = j.models.length;
        document.getElementById('statSuccess').textContent = j.gate.lastSuccessAt ? j.gate.lastSuccessAt.replace('T',' ').slice(0,19) + ' UTC' : '—';
      } catch (e) {}
    }
    setInterval(poll, 5000);
  </script>
</body>
</html>`;
}
