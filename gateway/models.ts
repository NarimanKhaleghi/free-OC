// Free-model catalog used by the local Free OC gateway.
// Metadata mirrors https://models.opencode.ai/api.json (cost.input === 0),
// including limits, modalities, reasoning options and compatibility fields.
import bundledCatalog from "./fallback-catalog.json" with { type: "json" };

export interface ModelLimit {
  context?: number;
  input?: number;
  output?: number;
}

export interface ModelReasoningOption {
  type: string;
  values?: string[];
}

export interface ModelInfo {
  id: string;
  name: string;
  description?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: ModelReasoningOption[];
  tool_call?: boolean;
  interleaved?: { field?: string } | false;
  structured_output?: boolean;
  temperature?: boolean;
  knowledge?: string;
  release_date?: string;
  last_updated?: string;
  modalities?: { input?: string[]; output?: string[] };
  open_weights?: boolean;
  limit: ModelLimit;
  provider?: { api?: string; npm?: string };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  canonical_model_id?: string;
  status?: string;
}

export interface ModelVariant {
  id: string;
  settings: Record<string, unknown>;
}

export const PREFERRED_MODEL_ID = "deepseek-v4.1-flash-free";
export const DEFAULT_VARIANT_BY_MODEL: Record<string, string> = {
  [PREFERRED_MODEL_ID]: "max",
};
export const DEFAULT_CATALOG_URL = "https://models.opencode.ai/api.json";
export const DEFAULT_UPSTREAM_BASE = "https://opencode.ai/inference/openai/v1";

const FALLBACK_ORDER = [
  "deepseek-v4.1-flash-free",
  "big-pickle",
  "mimo-v2.6-flash-free",
  "iceman-free",
  "nemotron-3.5-super-vl-free",
  "nemotron-3.5-lightning-free",
  "hy4-flash-free",
  "muse-ember-1.1-free",
  "flint-v1.1-free",
];

const catalogMap = bundledCatalog as Record<string, ModelInfo>;

export const FALLBACK_MODELS: ModelInfo[] = FALLBACK_ORDER.map((id) => ({
  ...catalogMap[id],
  id,
  limit: { ...catalogMap[id].limit },
}));

export function usesResponsesPackage(model: ModelInfo): boolean {
  return model.provider?.npm === "@ai-sdk/openai";
}

export function opencodePackageFor(model: ModelInfo): string {
  if (usesResponsesPackage(model)) return "@opencode/ai/providers/openai/responses";
  return "@opencode/ai/providers/openai-compatible";
}

/** Generate the exact OpenCode picker variants from the catalog's reasoning options. */
export function variantsForModel(model: ModelInfo): ModelVariant[] {
  const effort = model.reasoning_options?.find((opt) => opt.type === "effort")?.values || [];
  const responsesExtras = usesResponsesPackage(model)
    ? { reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }
    : {};
  return effort.map((value) => ({
    id: value,
    settings: { reasoningEffort: value, ...responsesExtras },
  }));
}

export function isFreeCatalogModel(model: ModelInfo | null | undefined): boolean {
  if (!model || model.status === "deprecated") return false;
  const input = Number(model.cost?.input);
  const output = Number(model.cost?.output);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input !== 0 || output !== 0) return false;
  // Only models served by OpenCode's own free inference gateway.
  const api = model.provider?.api;
  return !api || api.replace(/\/+$/, "") === DEFAULT_UPSTREAM_BASE;
}

function priorityOf(id: string, fallbackIndex: Map<string, number>): number {
  if (id === PREFERRED_MODEL_ID) return -1;
  const index = fallbackIndex.get(id);
  return index === undefined ? 1_000_000 : index;
}

function sortModels(models: ModelInfo[]): ModelInfo[] {
  const fallbackIndex = new Map(FALLBACK_ORDER.map((id, i) => [id, i]));
  return [...models].sort((a, b) => {
    const pa = priorityOf(a.id, fallbackIndex);
    const pb = priorityOf(b.id, fallbackIndex);
    if (pa !== pb) return pa - pb;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Discover active free models from the public catalog, intersected with the
 * models the inference gateway currently exposes. Falls back to the bundled
 * catalog if either endpoint is unavailable.
 */
export async function discoverFreeModels(
  upstreamBase: string,
  catalogUrl: string,
  userAgent: string
): Promise<ModelInfo[]> {
  const signalFor = () => AbortSignal.timeout(15000);
  const [catalogRes, modelsRes] = await Promise.all([
    fetch(catalogUrl, { headers: { "User-Agent": userAgent }, signal: signalFor() }),
    fetch(`${upstreamBase}/models`, {
      headers: { Authorization: "Bearer public", "User-Agent": userAgent },
      signal: signalFor(),
    }),
  ]);
  if (!catalogRes.ok) throw new Error(`catalog HTTP ${catalogRes.status}`);
  if (!modelsRes.ok) throw new Error(`models HTTP ${modelsRes.status}`);

  const catalog = (await catalogRes.json()) as { opencode?: { models?: Record<string, ModelInfo> } };
  const upstream = (await modelsRes.json()) as { data?: Array<{ id?: string }> };
  const upstreamIds = new Set((upstream.data || []).map((m) => m?.id).filter(Boolean));
  const modelMap = catalog?.opencode?.models || {};

  const found: ModelInfo[] = [];
  for (const [id, raw] of Object.entries(modelMap)) {
    if (!raw || !isFreeCatalogModel(raw)) continue;
    if (upstreamIds.size > 0 && !upstreamIds.has(id)) continue;
    found.push({
      ...raw,
      id,
      name: raw.name || id,
      limit: { ...raw.limit },
      ...(raw.modalities ? { modalities: { ...raw.modalities } } : {}),
      ...(raw.cost ? { cost: { ...raw.cost } } : {}),
    });
  }
  if (found.length === 0) throw new Error("no active free models in catalog");
  return sortModels(found);
}

export function fallbackModelList(): ModelInfo[] {
  return FALLBACK_MODELS.map((m) => ({
    ...m,
    limit: { ...m.limit },
    ...(m.modalities ? { modalities: { ...m.modalities } } : {}),
    ...(m.cost ? { cost: { ...m.cost } } : {}),
  }));
}
