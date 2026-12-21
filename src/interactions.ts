import { randomBytes } from "node:crypto";
import type { RequestUsage } from "@viateai/sdk";
import { resolveModel } from "./models.js";

export const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";

/** Signature value Google documents for replaying function calls that the model did not sign. */
const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

type Step = Record<string, unknown>;

export type InteractionRequest = {
  upstreamModel: string;
  payload: Record<string, unknown>;
};

/**
 * Build the stateless Interactions request. Every request sends `store: false` and the whole conversation as typed
 * steps (`user_input`, `thought`, `model_output`, `function_call`, `function_result`).
 */
export function buildInteractionRequest(body: Record<string, unknown>): InteractionRequest {
  const reasoning = asRecord(body.reasoning);
  const effort = firstString(body.reasoning_effort) ?? firstString(reasoning?.effort);
  const model = resolveModel(firstString(body.model) ?? "", effort);
  const conversation = toSteps(Array.isArray(body.messages) ? body.messages : []);
  if (conversation.steps.length === 0) {
    throw Object.assign(new Error("messages are required"), { statusCode: 400 });
  }
  const tools = toTools(body.tools);
  // The Interactions generation_config has no sampling controls: `temperature` and `top_p` have no wire field, so
  // requests that set them still run with the model's own sampling.
  const generation: Record<string, unknown> = {};
  const maxTokens = numberValue(body.max_tokens) ?? numberValue(body.max_completion_tokens);
  if (maxTokens !== undefined) generation.max_output_tokens = Math.floor(maxTokens);
  if (model.thinkingLevel) {
    generation.thinking_level = model.thinkingLevel;
    // Thinking summaries are what the chat and responses streams expose as `reasoning_content`.
    generation.thinking_summaries = "auto";
  }
  if (tools.length > 0) {
    const choice = toolChoice(body.tool_choice);
    if (choice !== undefined) generation.tool_choice = choice;
  }
  return {
    upstreamModel: model.upstreamModel,
    payload: {
      model: model.upstreamModel,
      store: false,
      stream: body.stream === true,
      ...(conversation.instruction ? { system_instruction: conversation.instruction } : {}),
      input: conversation.steps,
      ...(tools.length > 0 ? { tools } : {}),
      ...(Object.keys(generation).length > 0 ? { generation_config: generation } : {}),
    },
  };
}

/** Translate a non-streaming interaction (its `steps`) into an OpenAI chat completion. */
export function toOpenAIChatCompletion(model: string, payload: unknown): Record<string, unknown> {
  const root = asRecord(payload) ?? {};
  const steps = Array.isArray(root.steps) ? root.steps : [];
  let content = "";
  let reasoning = "";
  const toolCalls: Array<Record<string, unknown>> = [];
  for (const entry of steps) {
    const step = asRecord(entry);
    const type = firstString(step?.type);
    if (type === "thought") {
      reasoning += summaryText(step?.summary);
    } else if (type === "model_output") {
      content += contentText(step?.content);
    } else if (type === "function_call") {
      const name = firstString(step?.name);
      if (!name) continue;
      toolCalls.push({
        id: firstString(step?.id) ?? `call_${toolCalls.length}`,
        type: "function",
        function: { name, arguments: argumentsText(step?.arguments) },
      });
    }
  }
  const usage = openAIUsage(root.usage);
  return {
    id: `chatcmpl-${randomBytes(8).toString("hex")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: content || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: finishReason(firstString(root.status), toolCalls.length > 0),
    }],
    ...(usage ? { usage } : {}),
  };
}

export type StreamState = {
  id: string;
  created: number;
  nextTool: number;
  sawTool: boolean;
  finished: boolean;
  /** Step index on the wire to the content it carries. */
  steps: Map<number, { kind: "text" | "thought" } | { kind: "tool"; index: number }>;
};

export function createStreamState(): StreamState {
  return {
    id: `chatcmpl-${randomBytes(8).toString("hex")}`,
    created: Math.floor(Date.now() / 1000),
    nextTool: 0,
    sawTool: false,
    finished: false,
    steps: new Map(),
  };
}

export function toOpenAIStreamChunks(
  model: string,
  payload: unknown,
  state: StreamState,
): Array<Record<string, unknown>> {
  const root = asRecord(payload);
  if (!root) return [];
  const index = numberValue(root.index);
  switch (root.event_type) {
    case "step.start": {
      const step = asRecord(root.step);
      const type = firstString(step?.type);
      if (index === undefined || !type) return [];
      if (type === "thought" || type === "model_output") {
        state.steps.set(index, { kind: type === "thought" ? "thought" : "text" });
        return [];
      }
      if (type === "function_call") {
        const toolIndex = state.nextTool;
        state.nextTool += 1;
        state.sawTool = true;
        state.steps.set(index, { kind: "tool", index: toolIndex });
        return [chunk(state, model, {
          tool_calls: [{
            index: toolIndex,
            id: firstString(step?.id) ?? `call_${toolIndex}`,
            type: "function",
            function: { name: firstString(step?.name) ?? "", arguments: "" },
          }],
        }, null)];
      }
      return [];
    }
    case "step.delta": {
      if (index === undefined) return [];
      const carried = state.steps.get(index);
      const delta = asRecord(root.delta);
      if (!carried || !delta) return [];
      if (delta.type === "text" && carried.kind === "text") {
        const text = typeof delta.text === "string" ? delta.text : "";
        return text ? [chunk(state, model, { content: text }, null)] : [];
      }
      if (delta.type === "thought_summary" && carried.kind === "thought") {
        const text = contentText(delta.content);
        return text ? [chunk(state, model, { reasoning_content: text }, null)] : [];
      }
      if (delta.type === "arguments_delta" && carried.kind === "tool") {
        const args = typeof delta.arguments === "string" ? delta.arguments : "";
        return args
          ? [chunk(state, model, { tool_calls: [{ index: carried.index, function: { arguments: args } }] }, null)]
          : [];
      }
      return [];
    }
    case "interaction.completed": {
      const interaction = asRecord(root.interaction) ?? {};
      const usage = openAIUsage(interaction.usage);
      state.finished = true;
      return [{
        ...chunk(state, model, {}, finishReason(firstString(interaction.status), state.sawTool)),
        ...(usage ? { usage } : {}),
      }];
    }
    case "error": {
      state.finished = true;
      const error = asRecord(root.error);
      return [{
        error: {
          message: firstString(error?.message) ?? "Google AI Ultra stream error",
          type: "api_error",
          code: firstString(error?.code) ?? "upstream_error",
        },
      }];
    }
    default:
      return [];
  }
}

export function encodeSse(frames: Array<Record<string, unknown>>, done = false): Uint8Array {
  const lines = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`);
  if (done) lines.push("data: [DONE]\n\n");
  return new TextEncoder().encode(lines.join(""));
}

export function takeSseEvents(buffer: string): { events: unknown[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events: unknown[] = [];
  for (const part of parts) {
    const data = part
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      events.push(JSON.parse(data) as unknown);
    } catch {
      // Ignore non-JSON SSE comments.
    }
  }
  return { events, rest };
}

/** Rewrite the upstream step-event stream as OpenAI chat completion chunks. */
export function streamChatCompletion(
  body: ReadableStream<Uint8Array> | null,
  model: string,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const state = createStreamState();
  let pending = "";
  const decoder = new TextDecoder();
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const taken = takeSseEvents(pending);
      pending = taken.rest;
      const encoded = encodeSse(taken.events.flatMap((event) => toOpenAIStreamChunks(model, event, state)));
      if (encoded.byteLength > 0) controller.enqueue(encoded);
    },
    flush(controller) {
      pending += decoder.decode();
      const frames = pending.trim() ? takeSseEvents(`${pending}\n\n`).events : [];
      const tail = encodeSse([
        ...frames.flatMap((event) => toOpenAIStreamChunks(model, event, state)),
        ...(state.finished ? [] : [chunk(state, model, {}, state.sawTool ? "tool_calls" : "stop")]),
      ], true);
      if (tail.byteLength > 0) controller.enqueue(tail);
    },
  }));
}

function chunk(
  state: StreamState,
  model: string,
  delta: Record<string, unknown>,
  finish: string | null,
): Record<string, unknown> {
  return {
    id: state.id,
    object: "chat.completion.chunk",
    created: state.created,
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

function finishReason(status: string | undefined, sawTool: boolean): string {
  if (sawTool || status === "requires_action") return "tool_calls";
  if (status === "incomplete") return "length";
  return "stop";
}

function openAIUsage(value: unknown): Record<string, unknown> | undefined {
  const usage = asRecord(value);
  if (!usage) return undefined;
  const input = numberValue(usage.total_input_tokens) ?? 0;
  const output = numberValue(usage.total_output_tokens) ?? 0;
  const thought = numberValue(usage.total_thought_tokens) ?? 0;
  const toolUse = numberValue(usage.total_tool_use_tokens) ?? 0;
  const cached = numberValue(usage.total_cached_tokens) ?? 0;
  const completion = output + thought;
  return {
    prompt_tokens: input,
    completion_tokens: completion,
    total_tokens: numberValue(usage.total_tokens) ?? input + completion + toolUse,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(thought > 0 ? { completion_tokens_details: { reasoning_tokens: thought } } : {}),
  };
}

function hasInteractionsUsageKeys(usage: Record<string, unknown>): boolean {
  return (
    "total_input_tokens" in usage ||
    "total_output_tokens" in usage ||
    "total_thought_tokens" in usage ||
    "total_cached_tokens" in usage ||
    "total_tool_use_tokens" in usage
  );
}

function nonNegativeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Parse native Google Interactions usage from non-streaming responses or streaming interaction.completed frames. */
export function parseInteractionsUsage(frames: unknown[]): RequestUsage | null {
  for (let i = frames.length - 1; i >= 0; i -= 1) {
    const frame = asRecord(frames[i]);
    if (!frame) continue;
    const candidate = asRecord(frame.usage) ?? asRecord(asRecord(frame.interaction)?.usage);
    if (!candidate || !hasInteractionsUsageKeys(candidate)) continue;
    return {
      inputTokens: nonNegativeTokenCount(candidate.total_input_tokens),
      outputTokens:
        nonNegativeTokenCount(candidate.total_output_tokens) +
        nonNegativeTokenCount(candidate.total_thought_tokens),
      cacheReadTokens: nonNegativeTokenCount(candidate.total_cached_tokens),
      cacheWriteTokens: 0,
    };
  }
  return null;
}

function toSteps(messages: unknown[]): { instruction?: string; steps: Step[] } {
  const instruction: string[] = [];
  const steps: Step[] = [];
  const toolNamesByCallId = new Map<string, string>();
  for (const entry of messages) {
    const message = asRecord(entry);
    if (!message) continue;
    const role = firstString(message.role) ?? "user";
    if (role === "system" || role === "developer") {
      const text = contentText(message.content);
      if (text) instruction.push(text);
      continue;
    }
    if (role === "user") {
      const content = contentSteps(message.content);
      if (content.length > 0) steps.push({ type: "user_input", content });
      continue;
    }
    if (role === "assistant") {
      appendAssistantSteps(steps, message, toolNamesByCallId);
      continue;
    }
    if (role === "tool") {
      const callId = firstString(message.tool_call_id);
      if (!callId) {
        throw Object.assign(new Error("tool messages require tool_call_id"), { statusCode: 400 });
      }
      const name = firstString(message.name) ?? toolNamesByCallId.get(callId);
      steps.push({
        type: "function_result",
        call_id: callId,
        ...(name ? { name } : {}),
        result: contentText(message.content),
      });
    }
  }
  return { ...(instruction.length > 0 ? { instruction: instruction.join("\n\n") } : {}), steps };
}

function appendAssistantSteps(
  steps: Step[],
  message: Record<string, unknown>,
  toolNamesByCallId: Map<string, string>,
): void {
  const reasoning = firstString(message.reasoning_content) ?? firstString(message.reasoning);
  if (reasoning) {
    steps.push({ type: "thought", summary: [{ type: "text", text: reasoning }] });
  }
  const text = contentText(message.content);
  if (text) steps.push({ type: "model_output", content: [{ type: "text", text }] });
  if (!Array.isArray(message.tool_calls)) return;
  let signed = false;
  for (const entry of message.tool_calls) {
    const call = asRecord(entry);
    const fn = asRecord(call?.function);
    const name = firstString(fn?.name);
    if (!name) continue;
    // Upstream rejects a function call of the replayed turn without a signed thought step before it.
    if (!signed) {
      steps.push({ type: "thought", signature: SKIP_THOUGHT_SIGNATURE });
      signed = true;
    }
    const callId = firstString(call?.id) ?? `call_${steps.length}`;
    toolNamesByCallId.set(callId, name);
    steps.push({
      type: "function_call",
      id: callId,
      name,
      arguments: parseArguments(fn?.arguments),
    });
  }
}

function contentSteps(content: unknown): Step[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: Step[] = [];
  for (const entry of content) {
    const part = asRecord(entry);
    if (!part) continue;
    if (part.type === "text" && typeof part.text === "string" && part.text) {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type !== "image_url") continue;
    const url = typeof part.image_url === "string" ? part.image_url.trim() : firstString(asRecord(part.image_url)?.url);
    const dataUrl = url ? /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(url) : null;
    if (!dataUrl?.[1] || !dataUrl[2]) {
      throw Object.assign(
        new Error("image_url must be a base64 data URL; Google AI Ultra does not accept remote image URLs"),
        { statusCode: 400 },
      );
    }
    parts.push({ type: "image", mime_type: dataUrl[1], data: dataUrl[2].replace(/\s/g, "") });
  }
  return parts;
}

function toTools(value: unknown): Step[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw Object.assign(new Error("tools must be an array"), { statusCode: 400 });
  const tools: Step[] = [];
  for (const entry of value) {
    const tool = asRecord(entry);
    if (!tool) continue;
    const nested = asRecord(tool.function);
    const name = firstString(nested?.name) ?? firstString(tool.name);
    if (!name) continue;
    const parameters = asRecord(nested?.parameters) ?? asRecord(tool.parameters);
    const description = firstString(nested?.description) ?? firstString(tool.description);
    tools.push({
      type: "function",
      name,
      ...(description ? { description } : {}),
      ...(parameters ? { parameters } : {}),
    });
  }
  return tools;
}

function toolChoice(value: unknown): unknown {
  if (typeof value === "string") {
    const mode = value.trim().toLowerCase();
    if (mode === "auto") return "auto";
    if (mode === "none") return "none";
    if (mode === "required" || mode === "any") return "any";
    throw Object.assign(new Error(`tool_choice "${value}" is not supported`), { statusCode: 400 });
  }
  const record = asRecord(value);
  if (!record) return undefined;
  const name = firstString(asRecord(record.function)?.name) ?? firstString(record.name);
  if (record.type === "function" && name) {
    return { allowed_tools: { mode: "any", tools: [name] } };
  }
  throw Object.assign(new Error("tool_choice is invalid"), { statusCode: 400 });
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (asRecord(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Fall through to an empty argument object.
    }
    return {};
  }
  return asRecord(value) ?? {};
}

function argumentsText(value: unknown): string {
  if (typeof value === "string") return value;
  return value == null ? "{}" : JSON.stringify(value);
}

function summaryText(value: unknown): string {
  return contentText(value);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  const parts = Array.isArray(content) ? content : [content];
  return parts
    .map((entry) => {
      const part = asRecord(entry);
      return part?.type === "text" && typeof part.text === "string" ? part.text : "";
    })
    .filter(Boolean)
    .join("");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}