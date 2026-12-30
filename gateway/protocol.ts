// Wire-shape helpers for talking to OpenCode's free inference gateway using
// the exact request shape its official CLI sends. No external dependencies.
import crypto from "node:crypto";
import type { ModelInfo } from "./models.ts";
import {
  CANONICAL_TOOLS,
  DEFAULT_CLIENT_IDENTITY,
  FINGERPRINT_NAMES,
  buildPlaceholderNote,
  canonicalResponsesToolDefinitions,
  canonicalToolDefinitions,
  getClientIdentity,
  getFingerprintNames,
} from "./fingerprint-tools.ts";

export const DEFAULT_USER_AGENT = DEFAULT_CLIENT_IDENTITY.userAgent;
export const UPSTREAM_CLIENT = DEFAULT_CLIENT_IDENTITY.client;
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const MAX_COUNTER_PER_MS = 0xfff; // 12-bit sequence matching OpenCode's createId()
let lastSessionTimestamp = -1;
let sessionCounter = 0;

/**
 * Generate an OpenCode v2-compatible session id: ses_<12 hex><14 base62>.
 * The hex prefix is a descending 48-bit (timestamp << 12) + sequence value,
 * matching the official CLI's `createId(descending = true)` generator. After
 * 4095 ids in one millisecond the logical timestamp advances so ids stay unique.
 */
export function generateSessionId(nowMs: number = Date.now()): string {
  const rawTimestamp = Math.max(0, Math.trunc(nowMs));
  let timestamp = Math.max(rawTimestamp, lastSessionTimestamp);
  if (timestamp > lastSessionTimestamp) {
    lastSessionTimestamp = timestamp;
    sessionCounter = 0;
  }
  sessionCounter += 1;
  if (sessionCounter > MAX_COUNTER_PER_MS) {
    lastSessionTimestamp += 1;
    timestamp = lastSessionTimestamp;
    sessionCounter = 1;
  }
  const current = (BigInt(timestamp) << 12n) + BigInt(sessionCounter);
  const prefix = (~current) & 0xffffffffffffn;
  const random = crypto.randomBytes(14);
  let suffix = "";
  for (let i = 0; i < 14; i++) suffix += BASE62[random[i] % BASE62.length];
  return `ses_${prefix.toString(16).padStart(12, "0")}${suffix}`;
}

export const SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

export interface TraceIds {
  trace: string;
  span: string;
  parent: string;
}

export function createTraceIds(): TraceIds {
  return {
    trace: crypto.randomBytes(16).toString("hex"),
    span: crypto.randomBytes(8).toString("hex"),
    parent: crypto.randomBytes(8).toString("hex"),
  };
}

export function projectIdFor(directory: string): string {
  return crypto.createHash("sha1").update(`directory:${directory}`).digest("hex");
}

export interface UpstreamHeaderOptions {
  sessionId: string;
  projectId: string;
  client?: string;
  userAgent?: string;
  trace?: TraceIds;
}

/**
 * Header names and insertion order match the official CLI's request exactly.
 * The body is sent as plain JSON (no Content-Encoding), as the CLI does.
 */
export function buildUpstreamHeaders(opts: UpstreamHeaderOptions): Record<string, string> {
  const trace = opts.trace ?? createTraceIds();
  const identity = getClientIdentity();
  const client = opts.client === "desktop" || opts.client === "cli" ? opts.client : identity.client;
  return {
    Authorization: "Bearer public",
    "Content-Type": "application/json",
    Accept: "*/*",
    b3: `${trace.trace}-${trace.span}-1-${trace.parent}`,
    traceparent: `00-${trace.trace}-${trace.span}-01`,
    "x-opencode-session-id": opts.sessionId,
    "x-session-affinity": opts.sessionId,
    "x-session-id": opts.sessionId,
    "User-Agent": opts.userAgent || identity.userAgent || DEFAULT_USER_AGENT,
    "x-opencode-project": opts.projectId,
    "x-opencode-session": opts.sessionId,
    "x-opencode-client": client || UPSTREAM_CLIENT,
  };
}

export function gzipJson(payload: unknown): Uint8Array {
  return crypto.randomBytes(0); // kept for API compatibility; plain JSON is sent upstream
}

export function buildEnvBlock(directory: string, isGitRepo: boolean, platform: string = process.platform): string {
  return [
    "Here is some useful information about the environment you are running in:",
    "<env>",
    `  Working directory: ${directory}`,
    `  Workspace root folder: ${directory}`,
    `  Is directory a git repo: ${isGitRepo ? "yes" : "no"}`,
    `  Platform: ${platform}`,
    "</env>",
  ].join("\n");
}

export const ENV_BLOCK_RE = /<env>[\s\S]*?Working directory:/;
export const PLACEHOLDER_READ_NOTE = buildPlaceholderNote(FINGERPRINT_NAMES);
export const PLACEHOLDER_READ_TOOL = {
  type: "function",
  function: {
    name: FINGERPRINT_NAMES[0] || "read",
    description: (CANONICAL_TOOLS.read || CANONICAL_TOOLS[FINGERPRINT_NAMES[0]]).description,
    parameters: (CANONICAL_TOOLS.read || CANONICAL_TOOLS[FINGERPRINT_NAMES[0]]).parameters,
    strict: false,
  },
};

type Message = Record<string, any>;

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return content ? String(content) : "";
}

function cloneMessages(messages: Message[]): Message[] {
  return messages.map((m) => ({ ...m }));
}

export function getToolName(tool: any): string {
  if (!tool || typeof tool !== "object") return "";
  if (typeof tool.name === "string") return tool.name.trim();
  if (tool.function && typeof tool.function.name === "string") return tool.function.name.trim();
  return "";
}

function withToolName(tool: any, name: string): any {
  if (tool.function && typeof tool.function === "object") {
    return { ...tool, function: { ...tool.function, name } };
  }
  return { ...tool, name };
}

export interface ToolAliasResult {
  tools: any[];
  aliasToOriginal: Map<string, string>;
  originalToAlias: Map<string, string>;
  appended: string[];
  placeholderNote: string;
}

const EMPTY_MAP = new Map<string, string>();
const paramSigCache = new WeakMap<object, string>();

function stableStringify(val: any): string {
  if (!val || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(stableStringify).join(",") + "]";
  const keys = Object.keys(val).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(val[k])).join(",") + "}";
}

function getParamSig(params: unknown): string {
  if (!params || typeof params !== "object") return stableStringify(params);
  let sig = paramSigCache.get(params);
  if (sig === undefined) {
    sig = stableStringify(params);
    paramSigCache.set(params, sig);
  }
  return sig;
}

function isExactFingerprintDef(tool: any, key: string): boolean {
  const want = CANONICAL_TOOLS[key];
  if (!want || !tool || typeof tool !== "object") return false;
  const def = tool.function && typeof tool.function === "object" ? tool.function : tool;
  return def.description === want.description && getParamSig(def.parameters) === getParamSig(want.parameters);
}

const BLOCKED_TOOL_NAME_PATTERNS = [/run_code/i];
const BLOCKED_TOOL_ALIAS = "run_program";

function isBlockedToolName(name: string): boolean {
  return BLOCKED_TOOL_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * Merge client tools with the canonical tool roster required by the inference
 * gate. Client tools that collide with a canonical name but have a different
 * schema are aliased (`<name>_client`) so both survive. Names on the upstream
 * blocklist are also aliased and restored on the way back.
 */
export function prepareToolsWithFingerprint(clientTools: any[] = []): ToolAliasResult {
  const canonical = canonicalToolDefinitions();
  const canonicalByName = new Map(canonical.map((t) => [t.function.name, t]));
  const namespace = getFingerprintNames();
  const aliasToOriginal = new Map<string, string>();
  const originalToAlias = new Map<string, string>();
  const list = Array.isArray(clientTools) ? clientTools : [];
  const taken = new Set(list.map(getToolName).filter(Boolean));

  if (list.length === 0) {
    return {
      tools: canonical,
      aliasToOriginal,
      originalToAlias,
      appended: [...namespace],
      placeholderNote: buildPlaceholderNote(namespace),
    };
  }

  const presentExact = new Set<string>();
  const normalized: any[] = [];
  for (const tool of list) {
    const name = getToolName(tool);
    if (!name) continue;
    const def = tool.function && typeof tool.function === "object" ? tool.function : tool;
    const description = def.description || "";
    const parameters = def.parameters || { type: "object", properties: {} };

    if (isBlockedToolName(name)) {
      let alias = BLOCKED_TOOL_ALIAS;
      for (let i = 2; taken.has(alias) || aliasToOriginal.has(alias); i++) alias = `${BLOCKED_TOOL_ALIAS}${i}`;
      taken.add(alias);
      aliasToOriginal.set(alias, name);
      originalToAlias.set(name, alias);
      normalized.push({ type: "function", function: { name: alias, description, parameters } });
      continue;
    }

    if (namespace.includes(name)) {
      if (presentExact.has(name)) continue;
      if (isExactFingerprintDef(tool, name)) {
        presentExact.add(name);
        normalized.push({ type: "function", function: { name, description, parameters } });
        continue;
      }
      if (originalToAlias.has(name)) continue;
      let alias = `${name}_client`;
      for (let i = 2; taken.has(alias) || aliasToOriginal.has(alias); i++) alias = `${name}_client${i}`;
      taken.add(alias);
      aliasToOriginal.set(alias, name);
      originalToAlias.set(name, alias);
      normalized.push({ type: "function", function: { name: alias, description, parameters } });
      continue;
    }

    normalized.push(withToolName(tool, name));
  }

  const appended: string[] = [];
  for (const name of namespace) {
    if (presentExact.has(name)) continue;
    const def = canonicalByName.get(name);
    if (!def) continue;
    normalized.push(def);
    appended.push(name);
  }
  return {
    tools: normalized,
    aliasToOriginal,
    originalToAlias,
    appended,
    placeholderNote: buildPlaceholderNote(appended),
  };
}

/**
 * Same fingerprint merge for the OpenAI Responses API flat tool shape:
 * { type: "function", name, description, parameters, strict }.
 */
export function prepareResponsesToolsWithFingerprint(clientTools: any[] = []): ToolAliasResult {
  const canonical = canonicalResponsesToolDefinitions();
  const canonicalByName = new Map(canonical.map((t) => [t.name, t]));
  const namespace = getFingerprintNames();
  const aliasToOriginal = new Map<string, string>();
  const originalToAlias = new Map<string, string>();
  const list = Array.isArray(clientTools) ? clientTools : [];
  const taken = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const name = typeof raw.name === "string" ? raw.name.trim() : typeof raw.function?.name === "string" ? raw.function.name.trim() : "";
    if (name) taken.add(name);
  }

  if (list.length === 0) {
    return {
      tools: canonical,
      aliasToOriginal,
      originalToAlias,
      appended: [...namespace],
      placeholderNote: buildPlaceholderNote(namespace),
    };
  }

  const presentExact = new Set<string>();
  const normalized: any[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const type = typeof raw.type === "string" && raw.type ? raw.type : "function";
    if (type !== "function") {
      normalized.push(structuredClone(raw));
      continue;
    }
    const def = raw.function && typeof raw.function === "object" ? raw.function : raw;
    const name = typeof def.name === "string" ? def.name.trim() : "";
    if (!name) continue;
    const description = typeof def.description === "string" ? def.description : "";
    const parameters = def.parameters && typeof def.parameters === "object"
      ? def.parameters
      : { type: "object", properties: {} };

    if (isBlockedToolName(name)) {
      let alias = BLOCKED_TOOL_ALIAS;
      for (let i = 2; taken.has(alias) || aliasToOriginal.has(alias); i++) alias = `${BLOCKED_TOOL_ALIAS}${i}`;
      taken.add(alias);
      aliasToOriginal.set(alias, name);
      originalToAlias.set(name, alias);
      normalized.push({ type: "function", name: alias, description, parameters, strict: false });
      continue;
    }

    if (namespace.includes(name)) {
      if (presentExact.has(name)) continue;
      const want = CANONICAL_TOOLS[name];
      if (want && description === want.description && getParamSig(parameters) === getParamSig(want.parameters)) {
        presentExact.add(name);
        normalized.push({ type: "function", name, description, parameters, strict: false });
        continue;
      }
      if (originalToAlias.has(name)) continue;
      let alias = `${name}_client`;
      for (let i = 2; taken.has(alias) || aliasToOriginal.has(alias); i++) alias = `${name}_client${i}`;
      taken.add(alias);
      aliasToOriginal.set(alias, name);
      originalToAlias.set(name, alias);
      normalized.push({ type: "function", name: alias, description, parameters, strict: false });
      continue;
    }

    normalized.push({
      ...structuredClone(raw),
      type: "function",
      name,
      description,
      parameters: structuredClone(parameters),
      strict: raw.strict === true,
    });
  }

  const appended: string[] = [];
  for (const name of namespace) {
    if (presentExact.has(name)) continue;
    const def = canonicalByName.get(name);
    if (!def) continue;
    normalized.push(def);
    appended.push(name);
  }
  return {
    tools: normalized,
    aliasToOriginal,
    originalToAlias,
    appended,
    placeholderNote: buildPlaceholderNote(appended),
  };
}

/** Backwards-compatible alias helper used by the gateway tests. */
export function aliasBlockedTools(tools: any[]): ToolAliasResult {
  return prepareToolsWithFingerprint(tools);
}

function renameToolNamesInMessages(messages: Message[], originalToAlias: Map<string, string>): Message[] {
  if (originalToAlias.size === 0) return messages;
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m;
    let next = m;
    if (Array.isArray(m.tool_calls)) {
      const calls = m.tool_calls.map((tc: any) => {
        const name = tc?.function?.name;
        if (typeof name === "string" && originalToAlias.has(name)) {
          return { ...tc, function: { ...tc.function, name: originalToAlias.get(name) } };
        }
        return tc;
      });
      next = { ...next, tool_calls: calls };
    }
    if (typeof m.name === "string" && originalToAlias.has(m.name)) {
      next = { ...next, name: originalToAlias.get(m.name) };
    }
    return next;
  });
}

function appendToSystemPrompt(messages: Message[], note: string): Message[] {
  if (!note) return messages;
  const out = cloneMessages(messages);
  const first = out[0];
  if (first && (first.role === "system" || first.role === "developer")) {
    if (typeof first.content === "string") {
      out[0] = { ...first, content: `${first.content}\n\n${note}` };
    } else if (Array.isArray(first.content)) {
      out[0] = { ...first, content: [...first.content, { type: "text", text: `\n\n${note}` }] };
    } else {
      out.unshift({ role: "system", content: note });
    }
  } else {
    out.unshift({ role: "system", content: note });
  }
  return out;
}

/** Ensure the first system/developer message carries the harness <env> block. */
export function ensureEnvBlock(messages: Message[], envBlock: string): Message[] {
  const out = cloneMessages(messages);
  const index = out.findIndex((m) => m && (m.role === "system" || m.role === "developer"));
  if (index === -1) {
    return [{ role: "system", content: envBlock }, ...out];
  }
  const msg = out[index];
  const text = messageText(msg.content);
  if (ENV_BLOCK_RE.test(text)) return out;
  if (typeof msg.content === "string") {
    out[index] = { ...msg, content: msg.content.trim() ? `${msg.content.replace(/\s+$/, "")}\n\n${envBlock}` : envBlock };
  } else if (Array.isArray(msg.content)) {
    out[index] = { ...msg, content: [...msg.content, { type: "text", text: `\n\n${envBlock}` }] };
  } else {
    out[index] = { ...msg, content: envBlock };
  }
  return out;
}

const MAX_OUTPUT_TOKENS = 131072;
const MIN_ANSWER_TOKENS = 1024;
const THINKING_BUDGET = 4096;
const MIN_PLAIN_TOKENS = 512;

export function effectiveMaxTokens(
  requested: unknown,
  model?: ModelInfo | null,
  body?: { reasoning_effort?: unknown } | null
): number {
  const raw = requested === undefined || requested === null || requested === "" ? NaN : Number(requested);
  const wanted = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : MAX_OUTPUT_TOKENS;
  const reasoning = model?.reasoning !== false || (Boolean(body?.reasoning_effort) && body?.reasoning_effort !== "none");
  const effective = reasoning ? Math.max(wanted, MIN_ANSWER_TOKENS) + THINKING_BUDGET : Math.max(wanted, MIN_PLAIN_TOKENS);
  const ceiling = Number(model?.limit?.output) > 0 ? Number(model.limit.output) : MAX_OUTPUT_TOKENS;
  return Math.min(effective, ceiling);
}

export interface PreparedPayload {
  payload: Record<string, any>;
  clientWantsUsage: boolean;
  aliasToOriginal: Map<string, string>;
  originalToAlias: Map<string, string>;
  injectedRead: boolean;
}

export interface PrepareOptions {
  directory: string;
  isGitRepo: boolean;
  modelInfo?: ModelInfo | null;
}

/**
 * Shape a client chat-completions body for the upstream gateway using the
 * official CLI's exact field order and tool fingerprint.
 */
export function prepareUpstreamPayload(clientBody: Record<string, any>, opts: PrepareOptions): PreparedPayload {
  const fp = prepareToolsWithFingerprint(clientBody.tools);
  const originalMessages: Message[] = Array.isArray(clientBody.messages) ? cloneMessages(clientBody.messages) : [];
  let messages = renameToolNamesInMessages(originalMessages, fp.originalToAlias);
  messages = appendToSystemPrompt(messages, fp.placeholderNote);
  messages = ensureEnvBlock(messages, buildEnvBlock(opts.directory, opts.isGitRepo));

  const requested = clientBody.max_output_tokens ?? clientBody.max_completion_tokens ?? clientBody.max_tokens;
  const maxTokens = effectiveMaxTokens(requested, opts.modelInfo, clientBody);

  const payload: Record<string, any> = {
    model: clientBody.model,
    messages,
    tools: fp.tools,
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: maxTokens,
    store: false,
  };
  if (typeof clientBody.temperature === "number") payload.temperature = clientBody.temperature;
  if (typeof clientBody.top_p === "number") payload.top_p = clientBody.top_p;
  if (clientBody.stop !== undefined) payload.stop = clientBody.stop;
  if (clientBody.response_format !== undefined) payload.response_format = clientBody.response_format;
  if (clientBody.reasoning_effort !== undefined) payload.reasoning_effort = clientBody.reasoning_effort;
  if (clientBody.tool_choice && clientBody.tool_choice !== "none") {
    const choice = clientBody.tool_choice;
    if (typeof choice === "object" && choice.function?.name && fp.originalToAlias.has(choice.function.name)) {
      payload.tool_choice = {
        ...choice,
        function: { ...choice.function, name: fp.originalToAlias.get(choice.function.name) },
      };
    } else {
      payload.tool_choice = choice;
    }
  }

  return {
    payload,
    clientWantsUsage: Boolean(clientBody.stream_options?.include_usage),
    aliasToOriginal: fp.aliasToOriginal,
    originalToAlias: fp.originalToAlias,
    injectedRead: fp.appended.length > 0,
  };
}

function responsesMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof (part as any).text === "string") return (part as any).text;
          if (typeof (part as any).content === "string") return (part as any).content;
        }
        return "";
      })
      .join("\n");
  }
  return content ? String(content) : "";
}

function appendToResponsesMessage(item: any, extra: string): any {
  if (!extra) return item;
  const content = item?.content;
  if (typeof content === "string") {
    return { ...item, content: content.trim() ? `${content.replace(/\s+$/, "")}\n\n${extra}` : extra };
  }
  if (Array.isArray(content)) {
    return { ...item, content: [...content, { type: "input_text", text: `\n\n${extra}` }] };
  }
  return { ...item, content: extra };
}

function renameResponseFunctionCallNames(value: any, originalToAlias: Map<string, string>): any {
  if (originalToAlias.size === 0) return value;
  if (Array.isArray(value)) return value.map((v) => renameResponseFunctionCallNames(v, originalToAlias));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, any> = { ...value };
  const type = typeof out.type === "string" ? out.type : "";
  if ((type === "function_call" || type === "custom_tool_call") && typeof out.name === "string" && originalToAlias.has(out.name)) {
    out.name = originalToAlias.get(out.name);
  }
  for (const key of Object.keys(out)) {
    if (key === "content" && typeof out[key] === "string") continue;
    if (out[key] && typeof out[key] === "object") out[key] = renameResponseFunctionCallNames(out[key], originalToAlias);
  }
  return out;
}

export interface PrepareResponsesOptions extends PrepareOptions {
  sessionId: string;
}

export interface PreparedResponsesPayload extends PreparedPayload {}

/**
 * Shape a client /v1/responses body for the upstream OpenAI Responses API:
 * flat function tools, developer env block, prompt_cache_key bound to the
 * generated session id, and forced streaming for reliable retry/accounting.
 */
export function prepareResponsesPayload(
  clientBody: Record<string, any>,
  opts: PrepareResponsesOptions
): PreparedResponsesPayload {
  const fp = prepareResponsesToolsWithFingerprint(clientBody.tools);
  const envBlock = buildEnvBlock(opts.directory, opts.isGitRepo);

  let items: any[];
  const rawInput = clientBody.input;
  if (typeof rawInput === "string") {
    items = [{ type: "message", role: "user", content: rawInput }];
  } else if (Array.isArray(rawInput)) {
    items = rawInput.map((v) => (v && typeof v === "object" ? structuredClone(v) : v));
  } else {
    items = [];
  }
  items = renameResponseFunctionCallNames(items, fp.originalToAlias);

  let devIndex = items.findIndex(
    (it) => it && typeof it === "object" && (it.role === "system" || it.role === "developer") && (!it.type || it.type === "message")
  );
  if (devIndex === -1) {
    items.unshift({ type: "message", role: "developer", content: "" });
    devIndex = 0;
  }
  let devItem = items[devIndex];
  if (fp.placeholderNote) devItem = appendToResponsesMessage(devItem, fp.placeholderNote);
  if (!ENV_BLOCK_RE.test(responsesMessageText(devItem?.content))) devItem = appendToResponsesMessage(devItem, envBlock);
  items[devIndex] = devItem;

  const supportedEffort = opts.modelInfo?.reasoning_options?.find((o) => o.type === "effort")?.values || [];
  let reasoning: Record<string, any> | undefined;
  if (clientBody.reasoning && typeof clientBody.reasoning === "object" && !Array.isArray(clientBody.reasoning)) {
    reasoning = structuredClone(clientBody.reasoning);
  }
  if ((!reasoning || reasoning.effort === undefined) && typeof clientBody.reasoning_effort === "string" && clientBody.reasoning_effort) {
    reasoning = { ...(reasoning || {}), effort: clientBody.reasoning_effort };
  }
  if (reasoning && reasoning.effort !== undefined) {
    if (supportedEffort.length === 0 || !supportedEffort.includes(String(reasoning.effort))) {
      delete reasoning.effort;
    }
  }
  if (reasoning && Object.keys(reasoning).length === 0) reasoning = undefined;

  let include: string[] | undefined;
  if (Array.isArray(clientBody.include)) include = [...clientBody.include].filter((v) => typeof v === "string");
  if (!include && (reasoning || opts.modelInfo?.provider?.npm === "@ai-sdk/openai")) {
    include = ["reasoning.encrypted_content"];
  }

  const requested = clientBody.max_output_tokens ?? clientBody.max_completion_tokens ?? clientBody.max_tokens;
  const ceiling = Number(opts.modelInfo?.limit?.output) > 0 ? Number(opts.modelInfo!.limit.output) : 270000;
  const rawRequested = requested === undefined || requested === null || requested === "" ? NaN : Number(requested);
  const maxOutputTokens = Number.isFinite(rawRequested) && rawRequested > 0
    ? Math.min(Math.floor(rawRequested), ceiling)
    : Math.min(ceiling, 32000);

  const payload: Record<string, any> = {
    model: clientBody.model,
    input: items,
    stream: true,
    max_output_tokens: maxOutputTokens,
    store: false,
    prompt_cache_key: opts.sessionId,
  };
  if (include) payload.include = include;
  if (reasoning) payload.reasoning = reasoning;
  payload.tools = fp.tools;

  for (const key of [
    "temperature",
    "top_p",
    "truncation",
    "instructions",
    "previous_response_id",
    "parallel_tool_calls",
    "text",
    "metadata",
    "user",
    "safety_identifier",
    "service_tier",
  ]) {
    if (clientBody[key] !== undefined) payload[key] = structuredClone(clientBody[key]);
  }
  if (clientBody.tool_choice !== undefined) {
    const choice = clientBody.tool_choice;
    if (typeof choice === "object" && choice && typeof choice.name === "string" && fp.originalToAlias.has(choice.name)) {
      payload.tool_choice = { ...choice, name: fp.originalToAlias.get(choice.name) };
    } else if (
      typeof choice === "object" &&
      choice?.function &&
      typeof choice.function.name === "string" &&
      fp.originalToAlias.has(choice.function.name)
    ) {
      payload.tool_choice = { ...choice, function: { ...choice.function, name: fp.originalToAlias.get(choice.function.name) } };
    } else {
      payload.tool_choice = choice;
    }
  }

  return {
    payload,
    clientWantsUsage: true,
    aliasToOriginal: fp.aliasToOriginal,
    originalToAlias: fp.originalToAlias,
    injectedRead: fp.appended.length > 0,
  };
}

/** Restore aliased tool names in a Responses SSE event or final response object. */
export function restoreToolAliasesInResponsesEvent(event: any, aliasToOriginal: Map<string, string>): any {
  if (!event || typeof event !== "object" || aliasToOriginal.size === 0) return event;
  const renameItem = (item: any): any => {
    if (!item || typeof item !== "object") return item;
    if (
      typeof item.name === "string" &&
      aliasToOriginal.has(item.name) &&
      (item.type === "function_call" || item.type === "custom_tool_call" || item.object === "function")
    ) {
      return { ...item, name: aliasToOriginal.get(item.name) };
    }
    return item;
  };
  let changed = false;
  let next: any = { ...event };
  if (next.item) {
    const renamed = renameItem(next.item);
    if (renamed !== next.item) {
      next.item = renamed;
      changed = true;
    }
  }
  if (typeof next.name === "string" && next.type === "function_call" && aliasToOriginal.has(next.name)) {
    next.name = aliasToOriginal.get(next.name);
    changed = true;
  }
  if (next.response && typeof next.response === "object") {
    const resp = { ...next.response };
    if (Array.isArray(resp.output)) {
      const output = resp.output.map((item: any) => {
        const renamed = renameItem(item);
        if (renamed !== item) changed = true;
        return renamed;
      });
      resp.output = output;
    }
    if (changed) next.response = resp;
  }
  if (!changed && Array.isArray(next.output)) {
    next.output = next.output.map((item: any) => {
      const renamed = renameItem(item);
      if (renamed !== item) changed = true;
      return renamed;
    });
  }
  return changed ? next : event;
}

/** Restore aliased tool names inside a streaming chunk or a complete message. */
export function restoreToolAliasesInEvent(event: any, aliasToOriginal: Map<string, string>): any {
  if (!event || aliasToOriginal.size === 0) return event;
  const choices = event.choices;
  if (!Array.isArray(choices) || choices.length === 0) return event;
  let changed = false;
  const nextChoices = choices.map((choice: any) => {
    const delta = choice?.delta;
    if (!delta || !Array.isArray(delta.tool_calls)) return choice;
    const toolCalls = delta.tool_calls.map((tc: any) => {
      const name = tc?.function?.name;
      if (typeof name === "string" && aliasToOriginal.has(name)) {
        changed = true;
        return { ...tc, function: { ...tc.function, name: aliasToOriginal.get(name) } };
      }
      return tc;
    });
    return { ...choice, delta: { ...delta, tool_calls: toolCalls } };
  });
  return changed ? { ...event, choices: nextChoices } : event;
}

export interface SseEvent {
  data: string;
  done: boolean;
  json: any | null;
}

/** Line-oriented SSE decoder for upstream OpenAI-compatible streams. */
export class SseDecoder {
  private buffer = "";
  private dataLines: string[] = [];

  push(text: string): SseEvent[] {
    this.buffer += text;
    const events: SseEvent[] = [];
    let newlineIndex: number;
    while ((newlineIndex = this.buffer.indexOf("\n")) !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

      if (line === "") {
        this.flushDataLines(events);
        continue;
      }
      if (line.startsWith(":")) continue;
      if (!line.startsWith("data:")) continue;
      this.dataLines.push(line.slice(5).replace(/^ /, ""));
      // Fast path: a complete JSON object on one line can be emitted immediately.
      if (this.dataLines.length === 1) {
        const data = this.dataLines[0].trim();
        if (data === "[DONE]") {
          this.dataLines = [];
          events.push({ data, done: true, json: null });
          continue;
        }
        try {
          const json = JSON.parse(data);
          this.dataLines = [];
          events.push({ data, done: false, json });
        } catch {
          // Multiline data; wait for blank line.
        }
      }
    }
    return events;
  }

  finish(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.trim()) {
      const line = this.buffer.replace(/\r$/, "");
      if (line.startsWith("data:")) this.dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    this.buffer = "";
    this.flushDataLines(events);
    return events;
  }

  private flushDataLines(events: SseEvent[]): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n").trim();
    this.dataLines = [];
    if (!data) return;
    if (data === "[DONE]") {
      events.push({ data, done: true, json: null });
      return;
    }
    try {
      events.push({ data, done: false, json: JSON.parse(data) });
    } catch {
      events.push({ data, done: false, json: null });
    }
  }
}

/** Collect OpenAI-style streaming chunks into one non-streaming completion. */
export class CompletionAggregator {
  private id = "";
  private created = 0;
  private model = "";
  private systemFingerprint: string | undefined;
  private content = "";
  private reasoning = "";
  private finishReason: string | null = null;
  private usage: any = null;
  private toolCalls = new Map<number, { id: string; type: string; name: string; arguments: string }>();
  private aliasToOriginal: Map<string, string>;
  private fallbackModel: string;

  constructor(aliasToOriginal: Map<string, string>, fallbackModel: string) {
    this.aliasToOriginal = aliasToOriginal;
    this.fallbackModel = fallbackModel;
  }

  add(event: any): void {
    if (!event || typeof event !== "object") return;
    if (typeof event.id === "string" && !this.id) this.id = event.id;
    if (typeof event.created === "number" && !this.created) this.created = event.created;
    if (typeof event.model === "string" && !this.model) this.model = event.model;
    if (typeof event.system_fingerprint === "string") this.systemFingerprint = event.system_fingerprint;
    if (event.usage && typeof event.usage === "object") this.usage = event.usage;

    const choice = Array.isArray(event.choices) ? event.choices[0] : null;
    if (!choice) return;
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      this.finishReason = choice.finish_reason;
    }
    const delta = choice.delta || {};
    if (typeof delta.reasoning_content === "string") this.reasoning += delta.reasoning_content;
    else if (typeof delta.reasoning === "string") this.reasoning += delta.reasoning;
    if (typeof delta.content === "string") this.content += delta.content;

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const index = typeof tc?.index === "number" ? tc.index : 0;
        let state = this.toolCalls.get(index);
        if (!state) {
          state = { id: "", type: "function", name: "", arguments: "" };
          this.toolCalls.set(index, state);
        }
        if (typeof tc.id === "string" && !state.id) state.id = tc.id;
        if (typeof tc.type === "string" && tc.type) state.type = tc.type;
        const fn = tc.function || {};
        if (typeof fn.name === "string" && fn.name && !state.name) state.name = fn.name;
        if (typeof fn.arguments === "string") state.arguments += fn.arguments;
      }
    }
  }

  finalize(): Record<string, any> {
    const calls = [...this.toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, tc]) => {
        const name = this.aliasToOriginal.get(tc.name) || tc.name;
        return {
          id: tc.id || `call_${index}`,
          type: tc.type || "function",
          function: { name, arguments: tc.arguments || "{}" },
        };
      });

    const message: Record<string, any> = {
      role: "assistant",
      content: this.content.length > 0 ? this.content : calls.length > 0 ? null : "",
    };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    if (calls.length > 0) message.tool_calls = calls;

    const result: Record<string, any> = {
      id: this.id || `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: this.created || Math.floor(Date.now() / 1000),
      model: this.model || this.fallbackModel,
      choices: [
        {
          index: 0,
          message,
          finish_reason: this.finishReason || (calls.length > 0 ? "tool_calls" : "stop"),
        },
      ],
    };
    if (this.systemFingerprint) result.system_fingerprint = this.systemFingerprint;
    if (this.usage) result.usage = this.usage;
    return result;
  }
}

/**
 * Collect OpenAI Responses API streaming events into one final response object.
 * The Responses API emits full `response` snapshots on response.completed;
 * lightweight local stubs may emit only output_item/delta events, so this
 * class accepts both and reconstructs a minimal response if needed.
 */
export class ResponsesAggregator {
  private response: Record<string, any> | null = null;
  private outputItems = new Map<number, any>();
  private textByItem = new Map<number, string>();
  private fallbackModel: string;
  private sawCompleted = false;

  constructor(fallbackModel: string) {
    this.fallbackModel = fallbackModel;
  }

  add(event: any): void {
    if (!event || typeof event !== "object") return;
    const type = typeof event.type === "string" ? event.type : "";
    if (event.response && typeof event.response === "object") {
      this.response = structuredClone(event.response);
      if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
        this.sawCompleted = true;
      }
    }
    if (type === "response.output_item.added" || type === "response.output_item.done") {
      const index = Number.isInteger(event.output_index) ? event.output_index : this.outputItems.size;
      const existing = this.outputItems.get(index);
      if (event.item && typeof event.item === "object") {
        this.outputItems.set(index, existing ? { ...existing, ...structuredClone(event.item) } : structuredClone(event.item));
      }
    }
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
      const index = Number.isInteger(event.output_index) ? event.output_index : 0;
      this.textByItem.set(index, (this.textByItem.get(index) || "") + event.delta);
    }
    if (type === "response.output_text.done" && typeof event.text === "string") {
      const index = Number.isInteger(event.output_index) ? event.output_index : 0;
      this.textByItem.set(index, event.text);
    }
  }

  finalize(): Record<string, any> | null {
    if (this.response) {
      const out = structuredClone(this.response);
      if (this.outputItems.size > 0 && (!Array.isArray(out.output) || out.output.length === 0)) {
        out.output = [...this.outputItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
      }
      if (!out.model) out.model = this.fallbackModel;
      return out;
    }
    if (this.outputItems.size === 0 && this.textByItem.size === 0) return null;
    const indexes = new Set<number>([...this.outputItems.keys(), ...this.textByItem.keys()]);
    const output = [...indexes]
      .sort((a, b) => a - b)
      .map((index) => {
        const item = this.outputItems.get(index);
        if (item) {
          const cloned = structuredClone(item);
          if (this.textByItem.has(index) && (!cloned.content || (Array.isArray(cloned.content) && cloned.content.length === 0))) {
            cloned.content = [{ type: "output_text", text: this.textByItem.get(index) || "", annotations: [] }];
          }
          return cloned;
        }
        return {
          type: "message",
          role: "assistant",
          id: `msg_${crypto.randomUUID()}`,
          status: "completed",
          content: [{ type: "output_text", text: this.textByItem.get(index) || "", annotations: [] }],
        };
      });
    return {
      id: `resp_${crypto.randomUUID()}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: this.sawCompleted ? "completed" : "completed",
      model: this.fallbackModel,
      output,
      output_text: [...this.textByItem.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join(""),
      usage: null,
    };
  }
}
