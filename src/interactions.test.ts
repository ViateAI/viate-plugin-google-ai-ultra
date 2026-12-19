import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOpenAIChatUsage } from "@viateai/sdk";
import {
  buildInteractionRequest,
  createStreamState,
  encodeSse,
  streamChatCompletion,
  takeSseEvents,
  toOpenAIChatCompletion,
  toOpenAIStreamChunks,
} from "./interactions.js";
import { listUltraModels } from "./models.js";

const INTERACTION = {
  id: "v1_test",
  status: "completed",
  usage: {
    total_input_tokens: 11,
    total_output_tokens: 90,
    total_thought_tokens: 245,
    total_cached_tokens: 3,
    total_tool_use_tokens: 0,
    total_tokens: 346,
  },
  steps: [
    { type: "thought", signature: "sig", summary: [{ type: "text", text: "Thinking it through" }] },
    { type: "model_output", content: [{ type: "text", text: "Hello there" }] },
  ],
};

describe("interaction request", () => {
  it("maps the OpenAI conversation to typed steps and generation config", () => {
    const built = buildInteractionRequest({
      model: "gemini-4-neon-high",
      stream: true,
      temperature: 0.2,
      max_tokens: 2048,
      tool_choice: { type: "function", function: { name: "read_file" } },
      messages: [
        { role: "system", content: "Be brief" },
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "one moment",
          reasoning_content: "plan",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }],
        },
        { role: "tool", tool_call_id: "call_1", name: "read_file", content: "contents" },
      ],
      tools: [{ type: "function", function: { name: "read_file", description: "read", parameters: { type: "object" } } }],
    });
    assert.equal(built.upstreamModel, "gemini-4-neon");
    assert.deepEqual(built.payload, {
      model: "gemini-4-neon",
      store: false,
      stream: true,
      system_instruction: "Be brief",
      input: [
        { type: "user_input", content: [{ type: "text", text: "hi" }] },
        { type: "thought", summary: [{ type: "text", text: "plan" }] },
        { type: "model_output", content: [{ type: "text", text: "one moment" }] },
        { type: "thought", signature: "skip_thought_signature_validator" },
        { type: "function_call", id: "call_1", name: "read_file", arguments: { path: "a" } },
        { type: "function_result", call_id: "call_1", name: "read_file", result: "contents" },
      ],
      tools: [{ type: "function", name: "read_file", description: "read", parameters: { type: "object" } }],
      generation_config: {
        max_output_tokens: 2048,
        thinking_level: "high",
        thinking_summaries: "auto",
        tool_choice: { allowed_tools: { mode: "any", tools: ["read_file"] } },
      },
    });
  });

  it("carries base64 images and rejects remote image urls", () => {
    const built = buildInteractionRequest({
      model: "gemini-4-carbon",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      }],
    });
    assert.deepEqual((built.payload.input as Array<{ content: unknown[] }>)[0].content, [
      { type: "text", text: "what is this" },
      { type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" },
    ]);
    assert.throws(
      () => buildInteractionRequest({
        model: "gemini-4-carbon",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      }),
      /data URL/,
    );
  });

  it("keeps unlisted model ids open and rejects an unsupported thinking level", () => {
    const built = buildInteractionRequest({ model: "gemini-flash-lite-latest", messages: [{ role: "user", content: "hi" }] });
    assert.equal(built.upstreamModel, "gemini-flash-lite-latest");
    assert.equal(built.payload.generation_config, undefined);
    const effort = buildInteractionRequest({
      model: "gemini-4-hydrogen",
      reasoning_effort: "xhigh",
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal((effort.payload.generation_config as Record<string, unknown>).thinking_level, "xhigh");
    assert.throws(
      () => buildInteractionRequest({
        model: "gemini-4-carbon",
        reasoning: { effort: "xhigh" },
        messages: [{ role: "user", content: "hi" }],
      }),
      /not supported by gemini-4-carbon/,
    );
  });

  it("requires messages", () => {
    assert.throws(() => buildInteractionRequest({ model: "gemini-4-neon", messages: [] }), /messages are required/);
  });
});

describe("interaction responses", () => {
  it("builds an OpenAI completion with reasoning, text, and usage", () => {
    const completion = toOpenAIChatCompletion("gemini-4-neon", INTERACTION);
    assert.equal(completion.object, "chat.completion");
    const choice = (completion.choices as Array<Record<string, unknown>>)[0];
    assert.equal(choice.finish_reason, "stop");
    assert.deepEqual(choice.message, {
      role: "assistant",
      content: "Hello there",
      reasoning_content: "Thinking it through",
    });
    assert.deepEqual(completion.usage, {
      prompt_tokens: 11,
      completion_tokens: 335,
      total_tokens: 346,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens_details: { reasoning_tokens: 245 },
    });
  });

  it("turns function calls into tool calls and a tool_calls finish reason", () => {
    const completion = toOpenAIChatCompletion("gemini-4-neon", {
      status: "requires_action",
      steps: [{ type: "function_call", id: "call_9", name: "read_file", arguments: { path: "a" } }],
    });
    const choice = (completion.choices as Array<Record<string, unknown>>)[0];
    assert.equal(choice.finish_reason, "tool_calls");
    assert.deepEqual((choice.message as Record<string, unknown>).tool_calls, [{
      id: "call_9",
      type: "function",
      function: { name: "read_file", arguments: "{\"path\":\"a\"}" },
    }]);
  });

  it("maps incomplete interactions to a length finish reason", () => {
    const completion = toOpenAIChatCompletion("gemini-4-neon", { status: "incomplete", steps: [] });
    assert.equal((completion.choices as Array<Record<string, unknown>>)[0].finish_reason, "length");
  });
});

describe("interaction stream", () => {
  it("streams reasoning, text, tool arguments, and the final usage chunk", () => {
    const state = createStreamState();
    const events = [
      { event_type: "step.start", index: 0, step: { type: "thought" } },
      { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "why" } } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "model_output" } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: "he" } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: " " } },
      { event_type: "step.delta", index: 1, delta: { type: "text", text: "llo" } },
      { event_type: "step.stop", index: 1 },
      { event_type: "step.start", index: 2, step: { type: "function_call", id: "call_2", name: "read_file", arguments: {} } },
      { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: "{\"path\":" } },
      { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: "\"a\"}" } },
      { event_type: "step.stop", index: 2 },
      {
        event_type: "interaction.completed",
        interaction: { id: "v1_x", status: "requires_action", usage: { total_input_tokens: 5, total_output_tokens: 2, total_tokens: 7 } },
      },
    ];
    const frames = events.flatMap((event) => toOpenAIStreamChunks("gemini-4-neon", event, state));
    assert.deepEqual(frames.map((frame) => (frame.choices as Array<Record<string, unknown>>)[0]), [
      { index: 0, delta: { reasoning_content: "why" }, finish_reason: null },
      { index: 0, delta: { content: "he" }, finish_reason: null },
      { index: 0, delta: { content: " " }, finish_reason: null },
      { index: 0, delta: { content: "llo" }, finish_reason: null },
      {
        index: 0,
        delta: {
          tool_calls: [{ index: 0, id: "call_2", type: "function", function: { name: "read_file", arguments: "" } }],
        },
        finish_reason: null,
      },
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":" } }] }, finish_reason: null },
      { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"a\"}" } }] }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "tool_calls" },
    ]);
    assert.deepEqual(frames.at(-1)?.usage, {
      prompt_tokens: 5,
      completion_tokens: 2,
      total_tokens: 7,
    });
  });

  it("surfaces an upstream error frame", () => {
    const state = createStreamState();
    const frames = toOpenAIStreamChunks("gemini-4-neon", {
      event_type: "error",
      error: { message: "Deadline expired", code: "gateway_timeout" },
    }, state);
    assert.deepEqual(frames, [{
      error: { message: "Deadline expired", type: "api_error", code: "gateway_timeout" },
    }]);
  });

  it("rewrites an upstream SSE body into OpenAI chunks terminated by [DONE]", async () => {
    const upstream = [
      'event: interaction.created\ndata: {"event_type":"interaction.created","interaction":{"id":"v1"}}\n\n',
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"hi"}}\n\n',
      'event: step.stop\ndata: {"event_type":"step.stop","index":0}\n\n',
      'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_input_tokens":2,"total_output_tokens":1,"total_tokens":3}}}\n\n',
      "event: done\ndata: [DONE]\n\n",
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split inside a frame to exercise buffering.
        for (const entry of upstream) {
          const bytes = new TextEncoder().encode(entry);
          controller.enqueue(bytes.slice(0, 7));
          controller.enqueue(bytes.slice(7));
        }
        controller.close();
      },
    });
    const output = await readAll(streamChatCompletion(body, "gemini-4-neon"));
    assert.match(output, /data: \{"id":"chatcmpl-/);
    assert.match(output, /"delta":\{"content":"hi"\}/);
    assert.match(output, /"finish_reason":"stop"/);
    assert.match(output, /"usage":\{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3\}/);
    assert.ok(output.trimEnd().endsWith("data: [DONE]"));
    const frames = takeSseEvents(output).events;
    assert.deepEqual(parseOpenAIChatUsage(frames), {
      inputTokens: 2,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });
});

describe("model catalog", () => {
  it("lists the five pilot models and their thinking levels", () => {
    const list = listUltraModels();
    assert.deepEqual(list.data.map((model) => model.id), [
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ]);
    assert.equal(list.data[0].context_length, 1_048_576);
    assert.ok(encodeSse([]).byteLength === 0);
  });
});

async function readAll(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  assert.ok(stream);
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}