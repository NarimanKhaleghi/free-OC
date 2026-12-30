#!/usr/bin/env bun
// Merge ONLY the local Free OC provider entry into OpenCode's opencode.json.
//
// Contract:
// - Official OpenCode defaults/providers/models are never disabled or modified.
// - Router models live exclusively under providers["free-oc"].
// - All user keys (MCP servers, agents, other providers, disabled_providers,
//   model choice) are preserved exactly. Only `free-oc` is maintained here.
// - Legacy singular provider.free-oc is removed to avoid duplicate entries.
// - If the config file is missing, only MCP servers may be restored from a
//   backup (never old models, providers, agents or other settings).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const FALLBACK_CATALOG_FILE = path.join(REPO_ROOT, "gateway", "fallback-catalog.json");
const HOME = process.env.HOME || os.homedir();
const configDir = process.env.XDG_CONFIG_HOME
  ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
  : path.join(HOME, ".config", "opencode");

const args = process.argv.slice(2);
let configArg = null;
let modelsFileArg = null;
let restoreMcpFromArg = null;
let quiet = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--quiet" || arg === "-q") quiet = true;
  else if (arg === "--models-file") modelsFileArg = args[++i] || "";
  else if (arg.startsWith("--models-file=")) modelsFileArg = arg.slice("--models-file=".length);
  else if (arg === "--restore-mcp-from") restoreMcpFromArg = args[++i] || null;
  else if (arg.startsWith("--restore-mcp-from=")) restoreMcpFromArg = arg.slice("--restore-mcp-from=".length);
  else if (arg === "--config") configArg = args[++i] || null;
  else if (arg.startsWith("--config=")) configArg = arg.slice("--config=".length);
  else if (!arg.startsWith("-")) configArg = arg;
}

const configFile = configArg || path.join(configDir, "opencode.json");
const host = process.env.FREE_OC_HOST || "127.0.0.1";
const port = process.env.FREE_OC_PORT || "20129";
const baseURL = process.env.FREE_OC_BRIDGE_URL || `http://${host}:${port}/v1`;
const providerId = "free-oc";
const preferredModelId = "deepseek-v4.1-flash-free";
const defaultVariant = "max"; // DeepSeek V4.1 Flash: reasoning effort max by default

function log(...values) {
  if (!quiet) console.log(...values);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function displayName(id) {
  return id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function opencodePackageFor(raw) {
  if (raw.package) return raw.package;
  return raw.provider?.npm === "@ai-sdk/openai"
    ? "@opencode/ai/providers/openai/responses"
    : "@opencode/ai/providers/openai-compatible";
}

function deriveVariants(raw, pkg) {
  const effort = (raw.reasoning_options || []).find((o) => o.type === "effort")?.values || [];
  const responsesExtras = pkg.endsWith("/responses")
    ? { reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }
    : {};
  return effort.map((value) => ({
    id: value,
    settings: { reasoningEffort: value, ...responsesExtras },
  }));
}

function buildModelEntry(raw) {
  const id = raw.id;
  const pkg = opencodePackageFor(raw);
  const entry = {
    modelID: id,
    type: "chat",
    family: raw.family,
    name: raw.name || displayName(id),
    releaseDate: raw.release_date,
    package: pkg,
  };
  const compatibility = raw.interleaved && raw.interleaved.field
    ? { reasoningField: raw.interleaved.field }
    : undefined;
  if (compatibility) entry.compatibility = compatibility;
  const cost = raw.cost || {};
  const effortValues = (raw.reasoning_options || []).find((o) => o.type === "effort")?.values || [];
  const hasToggle = (raw.reasoning_options || []).some((o) => o.type === "toggle");
  entry.capabilities = {
    tools: raw.tool_call !== false,
    input: raw.modalities?.input || [],
    output: raw.modalities?.output || ["text"],
    // Explicit reasoning description prevents OpenCode from injecting its
    // generic low/medium/high variants on models that have no effort levels.
    reasoning: raw.reasoning
      ? { supported: true, toggle: hasToggle || effortValues.length === 0, effort: effortValues.length ? effortValues : undefined }
      : { supported: false },
  };
  if (entry.capabilities.reasoning.effort === undefined) delete entry.capabilities.reasoning.effort;
  if (typeof raw.temperature === "boolean") entry.capabilities.temperature = raw.temperature;
  const variants = Array.isArray(raw.variants) ? raw.variants : deriveVariants(raw, pkg);
  if (variants.length > 0) entry.variants = variants;
  entry.cost = {
    input: Number(cost.input) || 0,
    output: Number(cost.output) || 0,
    cache_read: Number(cost.cache_read) || 0,
    cache_write: Number(cost.cache_write) || 0,
  };
  entry.limit = { ...(raw.limit || { context: 200000, output: 32000 }) };
  for (const key of Object.keys(entry)) {
    if (entry[key] === undefined) delete entry[key];
  }
  return entry;
}

async function fetchGatewayModels() {
  try {
    const res = await fetch(`${baseURL}/models`, {
      headers: { Authorization: "Bearer public" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.data || []).filter((m) => m && typeof m.id === "string");
  } catch {
    return [];
  }
}

function loadFallbackCatalog() {
  if (!fs.existsSync(FALLBACK_CATALOG_FILE)) return [];
  try {
    const json = JSON.parse(fs.readFileSync(FALLBACK_CATALOG_FILE, "utf8"));
    return Object.entries(json).map(([id, m]) => ({ ...m, id }));
  } catch {
    return [];
  }
}

function loadModelInputFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`Cannot read models file ${file}: ${err.message}`);
  }
  const list = Array.isArray(raw) ? raw : raw?.data;
  const valid = Array.isArray(list) ? list.filter((m) => m && typeof m.id === "string") : [];
  if (valid.length === 0) fail(`Models file ${file} contains no active models; refusing to wipe config`);
  return valid;
}

async function resolveActiveModels() {
  if (modelsFileArg) {
    return { list: loadModelInputFile(modelsFileArg), source: "models-file" };
  }
  const discovered = await fetchGatewayModels();
  if (discovered.length > 0) return { list: discovered, source: "gateway" };
  const fallback = loadFallbackCatalog();
  if (fallback.length === 0) fail("No models available from gateway or bundled catalog");
  return { list: fallback, source: "bundled-catalog" };
}

/** Extract ONLY the mcp/mcpServers block from a config or backup file. */
function readMcpFromFile(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object") {
      if (raw.mcp && typeof raw.mcp === "object" && !Array.isArray(raw.mcp)) {
        return { key: "mcp", value: raw.mcp };
      }
      if (raw.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)) {
        return { key: "mcpServers", value: raw.mcpServers };
      }
    }
  } catch {
    // Ignore malformed/invalid backups; never copy non-MCP data.
  }
  return null;
}

/** Find the newest backup under ~/backups/free-oc that carries MCP servers. */
function findNewestBackupMcp() {
  const root = path.join(HOME, "backups", "free-oc");
  if (!fs.existsSync(root)) return null;
  const candidates = [];
  const visit = (dir, depth) => {
    if (depth > 2) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile() && /^opencode\.json(?:\.|$)/.test(entry.name)) {
        try {
          candidates.push({ file: full, mtime: fs.statSync(full).mtimeMs });
        } catch {}
      }
    }
  };
  visit(root, 0);
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const candidate of candidates) {
    const mcp = readMcpFromFile(candidate.file);
    if (mcp && Object.keys(mcp.value).length > 0) return { ...mcp, from: candidate.file };
  }
  return null;
}

function loadConfig() {
  if (!fs.existsSync(configFile)) return { $schema: "https://opencode.ai/config.json" };
  const raw = fs.readFileSync(configFile, "utf8");
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : fail(`Cannot parse ${configFile}: config root must be an object`);
  } catch (err) {
    console.error(`Cannot parse ${configFile}: ${err.message}`);
    console.error("Refusing to overwrite an invalid config. Fix it or move it aside first.");
    process.exit(1);
  }
}

function backupConfig() {
  if (!fs.existsSync(configFile)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(".", "");
  const dir = path.join(HOME, "backups", "free-oc");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let target = path.join(dir, `opencode.json.${stamp}.bak`);
  for (let n = 1; fs.existsSync(target); n++) {
    target = path.join(dir, `opencode.json.${stamp}-${n}.bak`);
  }
  fs.copyFileSync(configFile, target);
  fs.chmodSync(target, 0o600);
  return target;
}

const config = loadConfig();
const { list: activeList, source: modelsSource } = await resolveActiveModels();

// If the config has no MCP block at all, restore ONLY MCP servers from the
// explicit backup or the newest backup under ~/backups/free-oc. Nothing else
// from a backup (models, providers, agents, settings) is ever copied.
let restoredMcpFrom = null;
if (!config.mcp && !config.mcpServers) {
  const seeded = restoreMcpFromArg
    ? (() => {
        const mcp = readMcpFromFile(restoreMcpFromArg);
        return mcp ? { ...mcp, from: restoreMcpFromArg } : null;
      })()
    : findNewestBackupMcp();
  if (seeded) {
    config[seeded.key] = seeded.value;
    restoredMcpFrom = seeded.from;
  }
}

// Authoritative active set for the Free OC provider only.
const byId = new Map();
for (const raw of activeList) {
  byId.set(raw.id, raw);
}
const ids = [...byId.keys()].sort((a, b) => {
  if (a === preferredModelId) return -1;
  if (b === preferredModelId) return 1;
  return a.localeCompare(b);
});

const models = {};
for (const id of ids) models[id] = buildModelEntry(byId.get(id));
const hasPreferred = Boolean(models[preferredModelId]);
const defaultModelId = hasPreferred ? preferredModelId : ids[0];
const defaultRef = hasPreferred
  ? `${providerId}/${preferredModelId}#${defaultVariant}`
  : `${providerId}/${defaultModelId}`;
const modelRef = process.env.FREE_OC_MODEL || defaultRef;

// Never disable OpenCode's built-in/official provider. Only remove the entry
// this project historically added ("opencode") while preserving all other
// user-chosen disabled_providers entries.
if (Array.isArray(config.disabled_providers)) {
  const kept = config.disabled_providers.filter((id) => id !== "opencode");
  if (kept.length === 0) delete config.disabled_providers;
  else config.disabled_providers = kept;
}

// Remove only the legacy singular free-oc entry (duplicate prevention).
// Other entries in the singular `provider` map belong to the user and remain.
if (config.provider && typeof config.provider === "object" && !Array.isArray(config.provider)) {
  if (Object.prototype.hasOwnProperty.call(config.provider, providerId)) {
    delete config.provider[providerId];
  }
  if (Object.keys(config.provider).length === 0) delete config.provider;
}

// Maintain ONLY providers["free-oc"]; leave every other provider untouched.
if (!config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) {
  config.providers = {};
}
config.providers[providerId] = {
  name: "Free OC",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL, apiKey: "public", provider: providerId },
  models,
};

// Default model: preserve explicit user choice (including official models).
// Manage only missing/empty defaults or references inside free-oc.
const currentModel = typeof config.model === "string" ? config.model : "";
if (process.env.FREE_OC_MODEL) {
  config.model = modelRef;
} else if (!currentModel) {
  config.model = modelRef;
} else if (currentModel.startsWith(`${providerId}/`)) {
  const currentTail = currentModel.slice(providerId.length + 1).split("#")[0];
  if (!models[currentTail]) {
    config.model = modelRef;
  } else if (currentModel === `${providerId}/${preferredModelId}` && hasPreferred) {
    config.model = `${providerId}/${preferredModelId}#${defaultVariant}`;
  }
}

// Do not touch config.agent, config.mcp, other providers, permissions, etc.
const nextText = JSON.stringify(config, null, 2) + "\n";
const previousText = fs.existsSync(configFile) ? fs.readFileSync(configFile, "utf8") : null;
if (previousText === nextText) {
  if (quiet) process.exit(0);
  console.log(`Configured ${configFile}`);
  console.log(`  already up to date (${Object.keys(models).length} models from ${modelsSource})`);
  process.exit(0);
}

const backup = backupConfig();

fs.mkdirSync(path.dirname(configFile), { recursive: true });
let mode = 0o644;
try {
  mode = fs.statSync(configFile).mode & 0o777;
} catch {}
const tmp = `${configFile}.free-oc.tmp.${process.pid}`;
fs.writeFileSync(tmp, nextText, { mode });
fs.renameSync(tmp, configFile);

if (quiet) {
  console.log("changed");
  process.exit(0);
}
console.log(`Configured ${configFile}`);
console.log(`  provider: ${providerId} (Free OC) -> ${baseURL} (apiKey: public)`);
console.log(`  default model: ${config.model}`);
console.log(`  models: ${Object.keys(models).length} (active catalog source: ${modelsSource})`);
console.log(`  official OpenCode provider: untouched/enabled`);
if (restoredMcpFrom) console.log(`  mcp servers restored only from backup: ${restoredMcpFrom}`);
if (backup) console.log(`  backup: ${backup}`);
