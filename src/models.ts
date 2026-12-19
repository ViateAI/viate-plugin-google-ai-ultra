import type { Model, ModelList } from "@viateai/sdk";

/**
 * The Google AI Ultra pilot has no model list endpoint. Google's partner docs fix the catalog below, together with
 * the thinking levels each model accepts.
 */
export type UltraModel = {
  id: string;
  name: string;
  thinking: readonly string[];
};

export const ULTRA_CONTEXT_LENGTH = 1_048_576;

export const ULTRA_MODELS: readonly UltraModel[] = [
  { id: "gemini-helium", name: "Gemini Helium", thinking: ["minimal", "low", "medium", "high", "xhigh"] },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinking: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", thinking: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinking: ["low", "medium", "high"] },
  { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", thinking: ["minimal", "low", "medium", "high"] },
];

const BY_ID = new Map(ULTRA_MODELS.map((model) => [model.id, model]));

export type ResolvedModel = {
  upstreamModel: string;
  thinkingLevel?: string;
};

/**
 * Resolve a requested model id to the id sent upstream and its thinking level.
 *
 * A listed id is the model. A listed id with one of that model's thinking suffixes (`gemini-4-neon-high`) splits into
 * base id and level. `reasoning_effort` wins over the suffix. Ids outside the catalog pass through unchanged, because
 * the upstream route stays open for ids the pilot adds later.
 */
export function resolveModel(model: string, effort?: string): ResolvedModel {
  const id = model.trim();
  if (!id) throw Object.assign(new Error("model is required"), { statusCode: 400 });
  const direct = BY_ID.get(id);
  if (direct) {
    return effort === undefined ? { upstreamModel: id } : { upstreamModel: id, thinkingLevel: levelFor(direct, effort) };
  }
  const family = splitSuffix(id);
  if (family) {
    const level = effort === undefined ? family.level : levelFor(family.model, effort);
    return { upstreamModel: family.model.id, thinkingLevel: level };
  }
  return { upstreamModel: id, ...(effort === undefined ? {} : { thinkingLevel: levelFor(undefined, effort) }) };
}

function splitSuffix(id: string): { model: UltraModel; level: string } | undefined {
  for (const model of ULTRA_MODELS) {
    if (!id.startsWith(`${model.id}-`)) continue;
    const level = id.slice(model.id.length + 1);
    if (model.thinking.includes(level)) return { model, level };
  }
  return undefined;
}

function levelFor(model: UltraModel | undefined, effort: string): string {
  const level = effort.trim().toLowerCase();
  if (!level) {
    throw Object.assign(new Error("reasoning effort is empty"), { statusCode: 400 });
  }
  const allowed = model ? model.thinking : ["minimal", "low", "medium", "high", "xhigh"];
  if (!allowed.includes(level)) {
    const name = model ? model.id : "this model";
    throw Object.assign(
      new Error(`reasoning effort "${effort}" is not supported by ${name}; use ${allowed.join(", ")}`),
      { statusCode: 400 },
    );
  }
  return level;
}

// Keep structural compatibility with published @viateai/sdk 2.0.0 while reporting input_modalities to newer gateways.
type UltraListedModel = Model & { input_modalities: readonly ("text" | "image")[] };

export function listUltraModels(): ModelList {
  return {
    object: "list",
    data: ULTRA_MODELS.map((model): UltraListedModel => ({
      id: model.id,
      object: "model",
      name: model.name,
      owned_by: "google",
      context_length: ULTRA_CONTEXT_LENGTH,
      input_modalities: ["text", "image"],
    })),
  };
}