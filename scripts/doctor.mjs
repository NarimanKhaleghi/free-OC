#!/usr/bin/env bun
// Free OC doctor: checks the local gateway, OpenCode config, usage persistence
// and model catalog. With --fix it repairs common local problems (service down,
// stale/incomplete config, missing state directory); --restart forces a restart.
// It never touches upstream quota, credentials or third-party services.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as spawnChild } from "node:child_process";

const HOME = process.env.HOME || os.homedir();
const HOST = process.env.FREE_OC_HOST || "127.0.0.1";
const PORT = process.env.FREE_OC_PORT || "20129";
const authority = `${HOST.includes(":") ? `[${HOST}]` : HOST}:${PORT}`;
const baseURL = `http://${authority}`;
const INSTALL_DIR = process.env.FREE_OC_INSTALL_DIR || path.join(HOME, ".local", "share", "free-oc");
const GATEWAY_ENTRY = path.join(INSTALL_DIR, "gateway", "server.ts");
const CONFIGURE_SCRIPT = path.join(INSTALL_DIR, "scripts", "configure-opencode.mjs");
const configDir = process.env.XDG_CONFIG_HOME
  ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
  : path.join(HOME, ".config", "opencode");
const configFile = path.join(configDir, "opencode.json");
const stateRoot = process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state");
const stateDir = process.env.FREE_OC_USAGE_STATE_DIR || path.join(stateRoot, "free-oc");
const pidFile = path.join(stateRoot, "free-oc", "gateway.pid");
const logFile = path.join(stateRoot, "free-oc", "gateway.log");
const preferredModel = "deepseek-v4.1-flash-free";
const providerId = "free-oc";
const serviceName = "free-oc-gateway";

const args = new Set(process.argv.slice(2));
const fix = args.has("--fix") || args.has("--restart");
const forceRestart = args.has("--restart");
const jsonOutput = args.has("--json");

const results = [];
const fixNotes = [];

function record(name, status, detail) {
  results.push({ name, status, detail });
  if (!jsonOutput) {
    const tag = status === "pass" ? "PASS" : status === "warn" ? "WARN" : "FAIL";
    console.log(`  ${tag}  ${name}${detail ? `: ${detail}` : ""}`);
  }
}

function run(cmd, cmdArgs = [], timeoutMs = 15000) {
  try {
    const proc = Bun.spawnSync({
      cmd: [cmd, ...cmdArgs],
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
      timeout: timeoutMs,
    });
    const decoder = new TextDecoder();
    return {
      code: proc.exitCode,
      stdout: decoder.decode(proc.stdout || new Uint8Array()).trim(),
      stderr: decoder.decode(proc.stderr || new Uint8Array()).trim(),
    };
  } catch (err) {
    return { code: 127, stdout: "", stderr: String(err?.message || err) };
  }
}

async function fetchText(url, timeoutMs = 8000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch (err) {
    return { ok: false, status: 0, text: "", error: String(err?.message || err) };
  }
}

async function fetchJson(url, timeoutMs = 8000) {
  const r = await fetchText(url, timeoutMs);
  let json = null;
  try {
    json = JSON.parse(r.text);
  } catch {}
  return { ...r, json };
}

function hasSystemd() {
  return run("systemctl", ["--user", "show-environment"]).code === 0;
}

function serviceUnitExists() {
  return hasSystemd() && run("systemctl", ["--user", "cat", `${serviceName}.service`]).code === 0;
}

function serviceActive() {
  if (serviceUnitExists()) return run("systemctl", ["--user", "is-active", serviceName]).stdout === "active";
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (pid > 0) {
      process.kill(pid, 0);
      return true;
    }
  } catch {}
  return false;
}

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const h = await fetchJson(`${baseURL}/health`, 2000);
    if (h.ok && h.json?.provider === "free-oc-gateway" && h.json?.status === "ok") return h.json;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

function startWithoutSystemd() {
  if (!fs.existsSync(GATEWAY_ENTRY)) {
    return { ok: false, detail: `installed gateway missing at ${GATEWAY_ENTRY}` };
  }
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(logFile, "a", 0o600);
  try {
    const child = spawnChild(process.execPath, [GATEWAY_ENTRY], {
      env: { ...process.env, FREE_OC_HOST: HOST, FREE_OC_PORT: PORT },
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    child.unref();
    fs.writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600 });
    return { ok: true, detail: `started with nohup-style Bun process (PID ${child.pid})` };
  } finally {
    fs.closeSync(fd);
  }
}

function stopWithoutSystemd() {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    if (pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
        return true;
      } catch {}
    }
  } catch {}
  return false;
}

async function restartGateway() {
  if (serviceUnitExists()) {
    run("systemctl", ["--user", "enable", `${serviceName}.service`]);
    const r = run("systemctl", ["--user", "restart", serviceName], 20000);
    fixNotes.push(r.code === 0 ? "Restarted systemd service free-oc-gateway" : `systemctl restart failed: ${r.stderr.slice(0, 200)}`);
    return r.code === 0;
  }
  if (hasSystemd()) {
    // Unit was lost: recreate a minimal user unit from the installed files.
    const unitDir = path.join(HOME, ".config", "systemd", "user");
    const unitPath = path.join(unitDir, `${serviceName}.service`);
    fs.mkdirSync(unitDir, { recursive: true });
    fs.writeFileSync(
      unitPath,
      `[Unit]\nDescription=Free OC local gateway (OpenCode free models over Bun)\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${HOME}\nExecStart=${process.execPath} ${GATEWAY_ENTRY}\nRestart=always\nRestartSec=2\nEnvironment=FREE_OC_HOST=${HOST}\nEnvironment=FREE_OC_PORT=${PORT}\nNoNewPrivilege=true\n\n[Install]\nWantedBy=default.target\n`,
      { mode: 0o644 }
    );
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", `${serviceName}.service`]);
    const r = run("systemctl", ["--user", "restart", serviceName], 20000);
    fixNotes.push(r.code === 0 ? "Recreated and started systemd service free-oc-gateway" : `recreated unit restart failed: ${r.stderr.slice(0, 200)}`);
    return r.code === 0;
  }
  stopWithoutSystemd();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const started = startWithoutSystemd();
  fixNotes.push(started.detail);
  return started.ok;
}

function describeService() {
  if (serviceUnitExists()) return `systemd user unit active=${serviceActive() ? "yes" : "no"}`;
  if (hasSystemd()) return "systemd available but unit is missing";
  return "systemd user manager unavailable; using PID file fallback";
}

async function runConfigure() {
  if (!fs.existsSync(CONFIGURE_SCRIPT)) {
    return { ok: false, detail: `configure script missing at ${CONFIGURE_SCRIPT}` };
  }
  if (!fs.existsSync(GATEWAY_ENTRY)) {
    return { ok: false, detail: `installed gateway missing at ${GATEWAY_ENTRY}` };
  }
  const r = run(process.execPath, [CONFIGURE_SCRIPT], 20000);
  return { ok: r.code === 0, detail: r.code === 0 ? (r.stdout.split("\n")[0] || "configured") : r.stderr.slice(0, 300) };
}

function hasSecretLeak(value) {
  if (Array.isArray(value)) return value.some(hasSecretLeak);
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key.toLowerCase() === "localaddress" || key.toLowerCase() === "proxyurl") return true;
      if (hasSecretLeak(item)) return true;
    }
    return false;
  }
  return typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(value);
}

async function inspect() {
  results.length = 0;

  lastServices = serviceActive();
  lastHealth = await fetchJson(`${baseURL}/health`, 3000);
  const healthOk = lastHealth.ok && lastHealth.json?.provider === "free-oc-gateway" && lastHealth.json?.status === "ok";

  if (lastServices) record("service", "pass", describeService());
  else record("service", "fail", describeService());

  if (healthOk) record("health", "pass", `runtime ${lastHealth.json.runtime}, version ${lastHealth.json.version}`);
  else record("health", "fail", `gateway not healthy at ${baseURL} (${lastHealth.error || `HTTP ${lastHealth.status}`})`);

  const modelsRes = await fetchJson(`${baseURL}/v1/models`, 5000);
  const liveModels = Array.isArray(modelsRes.json?.data) ? modelsRes.json.data : [];
  const liveIds = liveModels.map((m) => m?.id).filter(Boolean);
  if (modelsRes.ok && liveIds.length > 0) {
    if (liveIds.includes(preferredModel)) record("models endpoint", "pass", `${liveIds.length} active free models including ${preferredModel}`);
    else record("models endpoint", "fail", `${preferredModel} is missing from ${liveIds.length} active models`);
  } else {
    record("models endpoint", "fail", `/v1/models unavailable (${modelsRes.error || `HTTP ${modelsRes.status}`})`);
  }

  const panelRes = await fetchText(`${baseURL}/`, 5000);
  if (
    panelRes.ok &&
    /<html[^>]*lang="en"/i.test(panelRes.text) &&
    panelRes.text.includes("Token usage") &&
    panelRes.text.includes("Usage by model") &&
    panelRes.text.includes("Model catalog") &&
    panelRes.text.includes("Egress lanes") &&
    panelRes.text.includes("Session rotations")
  ) {
    record("status page", "pass", "English page with model catalog, egress lanes, rotation stats and token usage chart");
  } else {
    record("status page", "fail", `status page mismatch at / (${panelRes.error || `HTTP ${panelRes.status}`})`);
  }

  const usageRes = await fetchJson(`${baseURL}/usage`, 5000);
  if (usageRes.ok && usageRes.json?.totals && usageRes.json?.models && typeof usageRes.json.totals.totalTokens === "number") {
    record("usage endpoint", "pass", `${usageRes.json.totals.requests} tracked responses, ${usageRes.json.totals.totalTokens} tokens`);
  } else {
    record("usage endpoint", "fail", `/usage unavailable (${usageRes.error || `HTTP ${usageRes.status}`})`);
  }

  if (healthOk) {
    const gate = lastHealth.json?.gate?.status;
    if (gate === "open" || gate === "unknown") record("upstream gate", "pass", `status=${gate}`);
    else {
      const msg = lastHealth.json?.gate?.lastError?.message || "no error detail";
      record("upstream gate", "warn", `status=${gate} (${String(msg).slice(0, 160)}); upstream rate/IP limits cannot be reset locally`);
    }
    if (lastHealth.json?.config?.autoSyncConfig === true) {
      record("config auto-sync", "pass", "enabled (startup + hourly discovery)");
    } else {
      record("config auto-sync", "warn", "disabled via FREE_OC_AUTO_SYNC_CONFIG=0");
    }
    const lanes = Array.isArray(lastHealth.json?.egress?.lanes) ? lastHealth.json.egress.lanes : [];
    const leaked = hasSecretLeak(lastHealth.json?.egress?.lanes || []);
    if (lanes.length > 0 && lanes.every((l) => l?.id && l?.kind) && !leaked) {
      record("egress lanes", "pass", `${lanes.length} lane(s): ${lanes.map((l) => l.id).join(", ")}${lastHealth.json?.egress?.lastLaneId ? ` (last ${lastHealth.json.egress.lastLaneId})` : ""}`);
    } else {
      record("egress lanes", "fail", `invalid or leaking lane summary: ${JSON.stringify(lastHealth.json?.egress?.lanes || null).slice(0, 200)}`);
    }
    if (lastHealth.json?.config?.rotateSessionPerRequest === true) {
      record("session rotation", "pass", "fresh upstream session per request and per retry");
    } else {
      record("session rotation", "warn", "per-request rotation disabled (fresh session only on retry)");
    }
    const quota = lastHealth.json?.egress?.quota;
    if (quota && typeof quota.activeCount === "number") {
      if (quota.activeCount === 0 && quota.laneBlockCount === 0) {
        record("quota ledger", "pass", "no active model/lane cooldowns");
      } else {
        record("quota ledger", "warn", `${quota.activeCount} active cooldown(s), ${quota.laneBlockCount} lane block(s), next available ${quota.nextAvailableAt || "unknown"}; upstream limits cannot be reset locally`);
      }
    } else {
      record("quota ledger", "fail", "quota summary missing from /health");
    }
    const fp = lastHealth.json?.fingerprint;
    if (fp && typeof fp === "object" && Number(fp.toolCount) > 0) {
      record("fingerprint", "pass", `${fp.toolCount} tools, UA ${fp.userAgent}, snapshot ${fp.exists ? `captured at ${fp.capturedAt}` : "bundled/pending capture"}`);
    } else {
      record("fingerprint", "fail", "fingerprint summary missing from /health");
    }
  }

  const quotaRes = await fetchJson(`${baseURL}/quota`, 5000);
  if (
    quotaRes.ok &&
    quotaRes.json?.object === "quota" &&
    Array.isArray(quotaRes.json?.lanes) &&
    typeof quotaRes.json?.summary?.activeCount === "number"
  ) {
    record("quota endpoint", "pass", `${quotaRes.json.summary.activeCount} active cooldown(s), ${quotaRes.json.summary.laneBlockCount} lane block(s)`);
  } else {
    record("quota endpoint", "fail", `/quota unavailable or invalid (${quotaRes.error || `HTTP ${quotaRes.status}`})`);
  }

  // OpenCode config checks.
  let cfg = null;
  try {
    cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch (err) {
    record("OpenCode config", "fail", `cannot read/parse ${configFile}: ${err.message}`);
  }
  if (cfg) {
    const provider = cfg?.providers?.[providerId];
    const cfgIds = Object.keys(provider?.models || {});
    const disabled = Array.isArray(cfg?.disabled_providers) ? cfg.disabled_providers : [];
    const legacySingularFreeOc = Boolean(cfg?.provider && Object.prototype.hasOwnProperty.call(cfg.provider, providerId));
    const modelRef = typeof cfg?.model === "string" ? cfg.model : "";
    const mcpServers =
      cfg?.mcp && typeof cfg.mcp === "object" && cfg.mcp.servers && typeof cfg.mcp.servers === "object"
        ? Object.keys(cfg.mcp.servers).length
        : cfg?.mcp && typeof cfg.mcp === "object"
          ? Object.keys(cfg.mcp).length
          : 0;
    const mcpCount = mcpServers;
    const modelOk =
      provider?.name === "Free OC" &&
      provider?.settings?.baseURL === `${baseURL}/v1` &&
      cfgIds.length > 0 &&
      (liveIds.length === 0 || JSON.stringify([...cfgIds].sort()) === JSON.stringify([...liveIds].sort())) &&
      modelRef.startsWith(`${providerId}/`) &&
      cfgIds.includes(modelRef.slice(`${providerId}/`.length).split("#")[0]) &&
      !disabled.includes("opencode") &&
      !legacySingularFreeOc;
    if (modelOk) {
      record("OpenCode config", "pass", `${cfgIds.length} models, default ${modelRef}, official opencode provider enabled, user MCP preserved (${mcpCount})`);
    } else {
      record("OpenCode config", "fail", `config mismatch at ${configFile}: models=${cfgIds.length}, live=${liveIds.length}, default=${modelRef || "missing"}, disabled=${JSON.stringify(disabled)}, legacySingularFreeOc=${legacySingularFreeOc}`);
    }
    if (mcpCount > 0) record("OpenCode MCP", "pass", `${mcpCount} user MCP server(s) preserved`);
    else record("OpenCode MCP", "warn", "no MCP servers found in config");
    const ds = provider?.models?.[preferredModel];
    if (ds) {
      const effort = ds?.capabilities?.reasoning?.effort || [];
      const variants = (ds?.variants || []).map((v) => v.id);
      if (ds.limit?.context === 200000 && ds.limit?.output === 32000 && variants.includes("max") && effort.includes("max")) {
        record("DeepSeek metadata", "pass", `200k ctx / 32k out, variants ${variants.join("/")}`);
      } else {
        record("DeepSeek metadata", "warn", `unexpected metadata/variants: ${JSON.stringify({ limit: ds.limit, variants })}`);
      }
    }
  }

  // Persistent usage state directory (non-destructive check).
  if (!fs.existsSync(stateDir)) {
    record("usage state directory", "warn", `${stateDir} does not exist yet (created on first tracked response or by --fix)`);
  } else {
    try {
      fs.accessSync(stateDir, fs.constants.R_OK | fs.constants.W_OK);
      const usageFile = path.join(stateDir, "usage.json");
      if (fs.existsSync(usageFile)) {
        try {
          const saved = JSON.parse(fs.readFileSync(usageFile, "utf8"));
          if (!saved || typeof saved !== "object" || typeof saved.totals?.totalTokens !== "number") {
            throw new Error("missing totals.totalTokens");
          }
          record("usage state directory", "pass", `${stateDir} (usage.json valid, ${saved.totals.requests} tracked responses)`);
        } catch (err) {
          record("usage state directory", "fail", `${usageFile} is not valid usage JSON: ${err.message}`);
        }
      } else {
        record("usage state directory", "pass", `${stateDir} (writable, no tracked responses yet)`);
      }
      for (const [name, validate] of [
        [
          "quota.json",
          (saved) => saved && typeof saved === "object" && saved.buckets && typeof saved.buckets === "object" && saved.lanes && typeof saved.lanes === "object",
        ],
        [
          "fingerprint.json",
          (saved) => saved && typeof saved === "object" && Array.isArray(saved.tools) && saved.tools.length > 0,
        ],
      ]) {
        const file = path.join(stateDir, name);
        if (!fs.existsSync(file)) continue;
        try {
          const saved = JSON.parse(fs.readFileSync(file, "utf8"));
          if (!validate(saved)) throw new Error("unexpected shape");
          record(`state ${name}`, "pass", `${file} is valid`);
        } catch (err) {
          record(`state ${name}`, "fail", `${file} is invalid: ${err.message}`);
        }
      }
    } catch (err) {
      record("usage state directory", "fail", `${stateDir}: ${err.message}`);
    }
  }

  return { healthOk, liveIds, cfg };
}

let lastServices = false;
let lastHealth = { ok: false, status: 0, json: null, error: "not checked" };

if (!jsonOutput) console.log("== Free OC doctor ==");

await inspect();

if (fix) {
  let changed = false;

  const healthBefore = await fetchJson(`${baseURL}/health`, 2000);
  if (forceRestart || !lastServices || !healthBefore.ok) {
    await restartGateway();
    await waitForHealth(15000);
    changed = true;
  }

  if (!fs.existsSync(stateDir)) {
    try {
      fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      fixNotes.push(`Created usage state directory ${stateDir}`);
      changed = true;
    } catch (err) {
      fixNotes.push(`Could not create usage state directory ${stateDir}: ${err.message}`);
    }
  }

  const stateFiles = [
    [
      "usage.json",
      (saved) => saved && typeof saved === "object" && typeof saved.totals?.totalTokens === "number",
    ],
    [
      "quota.json",
      (saved) => saved && typeof saved === "object" && saved.buckets && typeof saved.buckets === "object" && saved.lanes && typeof saved.lanes === "object",
    ],
    [
      "fingerprint.json",
      (saved) => saved && typeof saved === "object" && Array.isArray(saved.tools) && saved.tools.length > 0,
    ],
  ];
  for (const [name, validate] of stateFiles) {
    const file = path.join(stateDir, name);
    if (!fs.existsSync(file)) continue;
    let invalid = false;
    try {
      invalid = !validate(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      invalid = true;
    }
    if (invalid) {
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(".", "");
      const base = name.replace(/\.json$/, "");
      const archived = path.join(stateDir, `${base}.corrupt.${stamp}.bak`);
      try {
        fs.renameSync(file, archived);
        fixNotes.push(`Archived invalid ${name} to ${archived}`);
        changed = true;
      } catch (err) {
        fixNotes.push(`Could not archive invalid ${name}: ${err.message}`);
      }
    }
  }

  const healthAfter = await waitForHealth(10000);
  if (healthAfter) {
    const cfgRes = await runConfigure();
    if (cfgRes.ok) {
      fixNotes.push("Re-checked OpenCode config against live gateway models");
      changed = true;
    } else {
      fixNotes.push(`OpenCode configure failed: ${cfgRes.detail}`);
    }
  } else {
    fixNotes.push("Gateway is not healthy after restart; skipped OpenCode config sync");
  }

  if (changed) {
    if (!jsonOutput) {
      console.log("\n== Repair actions ==");
      for (const note of fixNotes) console.log(`  - ${note}`);
      console.log("\n== Re-check ==");
    }
    await inspect();
  }
}

const failures = results.filter((r) => r.status === "fail");
const warnings = results.filter((r) => r.status === "warn");

if (jsonOutput) {
  console.log(JSON.stringify({ ok: failures.length === 0, failures, warnings, results, fixNotes }, null, 2));
} else {
  console.log("");
  if (failures.length === 0) {
    console.log(`DOCTOR OK: ${results.length - warnings.length} checks passed${warnings.length ? `, ${warnings.length} warning(s)` : ""}`);
    if (warnings.length) {
      for (const w of warnings) console.log(`  WARN: ${w.name}: ${w.detail}`);
    }
  } else {
    console.log(`DOCTOR FAILED: ${failures.length} failed, ${warnings.length} warning(s)`);
    for (const f of failures) console.log(`  FAIL: ${f.name}: ${f.detail}`);
    if (!fix) console.log("Run with --fix (or run scripts/recover.mjs) to repair local issues.");
  }
}

process.exit(failures.length === 0 ? 0 : 1);
