#!/usr/bin/env bun
// Merge the local Free OC provider into OpenCode's opencode.json.
// Preserves unrelated keys (MCP servers, permissions, other agents, ...).
// Model metadata and variants mirror https://models.opencode.ai/api.json.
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
const configFile = process.argv[2] || path.join(configDir, "opencode.json");

const host = process.env.FREE_OC_HOST || "127.0.0.1";
const port = process.env.FREE_OC_PORT || "20129";
const baseURL = process.env.FREE_OC_BRIDGE_URL || `http://${host}:${port}/v1`;
const providerId = "free-oc";
const preferredModelId = "deepseek-v4.1-flash-free";
const defaultVariant = "max"; // DeepSeek V4.1 Flash: reasoning effort max by default
const modelRef = process.env.FREE_OC_MODEL || `${providerId}/${preferredModelId}#${defaultVariant}`;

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

function loadConfig() {
  if (!fs.existsSync(configFile)) return { $schema: "https://opencode.ai/config.json" };
  const raw = fs.readFileSync(configFile, "utf8");
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error(`Cannot parse ${configFile}: ${err.message}`);
    console.error("Refusing to overwrite an invalid config. Fix it or move it aside first.");
    process.exit(1);
  }
}

function backupConfig() {
  if (!fs.existsSync(configFile)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const dir = path.join(HOME, "backups", "free-oc");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `opencode.json.${stamp}.bak`);
  fs.copyFileSync(configFile, target);
  fs.chmodSync(target, 0o600);
  return target;
}

function isLegacyLocalProvider(id, entry) {
  if (id === "opencode-free" || id === "opencode-zen" || id === "9router") return true;
  const url = entry && typeof entry === "object"
    ? (entry.options?.baseURL || entry.settings?.baseURL)
    : null;
  return typeof url === "string" && url.includes("127.0.0.1");
}

const config = loadConfig();
const backup = backupConfig();

// Prefer the live metadata served by the local gateway; fall back to the
// bundled catalog snapshot when the gateway is not reachable yet.
const discovered = await fetchGatewayModels();
const byId = new Map();
for (const raw of [...loadFallbackCatalog(), ...discovered]) {
  byId.set(raw.id, raw);
}
const ids = [...byId.keys()].sort((a, b) => {
  if (a === preferredModelId) return -1;
  if (b === preferredModelId) return 1;
  return a.localeCompare(b);
});

const models = {};
for (const id of ids) models[id] = buildModelEntry(byId.get(id));

// Drop older local provider entries talking to the same gateway.
if (config.provider && typeof config.provider === "object") {
  for (const [id, entry] of Object.entries(config.provider)) {
    if (id !== providerId && isLegacyLocalProvider(id, entry)) delete config.provider[id];
  }
  if (Object.keys(config.provider).length === 0) delete config.provider;
}
if (config.providers && typeof config.providers === "object") {
  for (const [id, entry] of Object.entries(config.providers)) {
    if (id !== providerId && isLegacyLocalProvider(id, entry)) delete config.providers[id];
  }
}
if (!config.providers || typeof config.providers !== "object") config.providers = {};
config.providers[providerId] = {
  name: "Free OC",
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL, apiKey: "public", provider: providerId },
  models,
};

// The built-in `opencode` provider exposes the same free models directly and
// shows a duplicate entry in the model picker. Disable it so only the bypass
// provider ("Free OC") remains visible for these models.
const disabled = new Set(Array.isArray(config.disabled_providers) ? config.disabled_providers : []);
disabled.add("opencode");
config.disabled_providers = [...disabled];

config.model = modelRef;
if (config.agent && typeof config.agent === "object") {
  for (const [name, agent] of Object.entries(config.agent)) {
    if (!agent || typeof agent !== "object" || !agent.model) continue;
    const value = String(agent.model);
    if (
      name === "explorer" ||
      /^(9router|opencode-zen|opencode|free-oc|opencode-free)\//.test(value)
    ) {
      const slash = value.indexOf("/");
      const tail = slash >= 0 ? value.slice(slash + 1).split("#")[0] : "";
      agent.model = models[tail]
        ? `${providerId}/${tail}${tail === preferredModelId ? `#${defaultVariant}` : ""}`
        : modelRef;
    }
  }
}

fs.mkdirSync(path.dirname(configFile), { recursive: true });
let mode = 0o644;
try {
  mode = fs.statSync(configFile).mode & 0o777;
} catch {}
const tmp = `${configFile}.free-oc.tmp.${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode });
fs.renameSync(tmp, configFile);

console.log(`Configured ${configFile}`);
console.log(`  provider: ${providerId} (Free OC) -> ${baseURL} (apiKey: public)`);
console.log(`  default model: ${config.model}`);
console.log(`  models: ${Object.keys(models).length} (full metadata + all reasoning variants)`);
console.log(`  disabled duplicate built-in provider: opencode`);
if (backup) console.log(`  backup: ${backup}`);
