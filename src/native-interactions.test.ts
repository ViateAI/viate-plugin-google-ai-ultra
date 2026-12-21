import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { silentPluginLogger, type ProviderConnection } from "@viateai/sdk";
import { interactions, plugin, responses } from "./index.js";
import { buildInteractionRequest, INTERACTIONS_URL } from "./interactions.js";
import { responsesRequestToChat } from "./responses.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const CONNECTION: ProviderConnection = {
  connectionId: "conn-1",
  providerId: "google-ai-ultra",
  credentials: {
    accessToken: "access-token-1",
    userAgent: "approved-client/2.1.0",
  },
};

describe("native interactions passthrough", () => {
  it("registers interactions capability on the provider handler", () => {
    let registered: Record<string, unknown> | undefined;
    plugin.register({
      registerProvider: (handler) => {
        registered = handler as Record<string, unknown>;
      },
      log: silentPluginLogger(),
    });
    assert.equal(typeof registered?.interactions, "function");
    assert.equal(typeof registered?.chatCompletions, "function");
    assert.equal(typeof registered?.responses, "function");
  });

  it("returns 400 HttpExchange without throwing when body is invalid or model is missing", async () => {
    const missingModel = await interactions({ body: { input: [] }, headers: {} }, CONNECTION);
    assert.equal(missingModel.status, 400);
    assert.match(await new Response(missingModel.body).text(), /model is required/);

    const nonObject = await interactions({ body: "not-an-object", headers: {} }, CONNECTION);
    assert.equal(nonObject.status, 400);

    const blankModel = await interactions({ body: { model: "   " }, headers: {} }, CONNECTION);
    assert.equal(blankModel.status, 400);
  });

  it("passes non-streaming native Interactions payload and response through untouched", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};
    const upstreamRaw = JSON.stringify({
      id: "int_native_1",
      status: "completed",
      steps: [
        { type: "thought", signature: "opaque_sig_123", summary: [{ type: "text", text: "reasoning" }] },
        { type: "model_output", content: [{ type: "text", text: "answer" }] },
      ],
      usage: {
        total_input_tokens: 120,
        total_output_tokens: 30,
        total_thought_tokens: 15,
        total_cached_tokens: 40,
      },
    });
    globalThis.fetch = (async (input, init) => {
      seenUrl = String(input);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(upstreamRaw, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }) as typeof fetch;

    const exchange = await interactions(
      {
        headers: { "user-agent": "evil-caller/9.9.9" },
        body: {
          model: "gemini-4-neon-high",
          system_instruction: "stay native",
          previous_interaction_id: "int_prev",
          generation_config: { max_output_tokens: 1024, thinking_summaries: "auto" },
          tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
          input: [
            { type: "user_input", content: [{ type: "text", text: "hello" }] },
            { type: "thought", signature: "prior_sig_999" },
          ],
        },
      },
      CONNECTION,
    );

    assert.equal(seenUrl, INTERACTIONS_URL);
    assert.equal(seenHeaders.authorization, "Bearer access-token-1");
    assert.equal(seenHeaders["content-type"], "application/json");
    assert.equal(seenHeaders.accept, "application/json");
    assert.equal(seenHeaders["user-agent"], "approved-client/2.1.0");

    assert.equal(seenBody.model, "gemini-4-neon");
    assert.equal(seenBody.store, false);
    assert.equal(seenBody.system_instruction, "stay native");
    assert.equal(seenBody.previous_interaction_id, "int_prev");
    assert.deepEqual(seenBody.generation_config, {
      max_output_tokens: 1024,
      thinking_summaries: "auto",
      thinking_level: "high",
    });
    assert.deepEqual(seenBody.input, [
      { type: "user_input", content: [{ type: "text", text: "hello" }] },
      { type: "thought", signature: "prior_sig_999" },
    ]);

    assert.equal(exchange.status, 200);
    assert.equal(exchange.upstreamModel, "gemini-4-neon");
    assert.equal(exchange.headers["content-type"], "application/json; charset=utf-8");
    const responseText = await new Response(exchange.body).text();
    assert.equal(responseText, upstreamRaw);
    assert.deepEqual(exchange.parseUsage?.([JSON.parse(responseText)]), {
      inputTokens: 120,
      outputTokens: 45,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });
  });

  it("keeps explicit store, explicit thinking_level, and unknown model names intact", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      sentPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ id: "int_ok", status: "completed", steps: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await interactions(
      {
        headers: {},
        body: {
          model: "gemini-4-neon-high",
          store: true,
          generation_config: { thinking_level: "low" },
          input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        },
      },
      CONNECTION,
    );
    assert.equal(sentPayloads[0]?.model, "gemini-4-neon");
    assert.equal(sentPayloads[0]?.store, true);
    assert.deepEqual(sentPayloads[0]?.generation_config, { thinking_level: "low" });

    const unknownExchange = await interactions(
      {
        headers: {},
        body: {
          model: "gemini-future-preview",
          input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        },
      },
      CONNECTION,
    );
    assert.equal(sentPayloads[1]?.model, "gemini-future-preview");
    assert.equal(sentPayloads[1]?.store, false);
    assert.equal(sentPayloads[1]?.generation_config, undefined);
    assert.equal(unknownExchange.upstreamModel, "gemini-future-preview");
  });

  it("passes streaming native Interactions SSE through untouched and parses interaction.completed usage", async () => {
    let seenAccept = "";
    const rawSse = [
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"thought","signature":"sig_live"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":1,"delta":{"type":"text","text":"hello"}}\n\n',
      'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"id":"int_s","status":"completed","usage":{"total_input_tokens":80,"total_output_tokens":12,"total_thought_tokens":8,"total_cached_tokens":20}}}\n\n',
    ].join("");
    globalThis.fetch = (async (_input, init) => {
      seenAccept = ((init?.headers ?? {}) as Record<string, string>).accept ?? "";
      return new Response(rawSse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const exchange = await interactions(
      {
        headers: {},
        body: {
          model: "gemini-4-neon",
          stream: true,
          input: [{ type: "user_input", content: [{ type: "text", text: "stream please" }] }],
        },
      },
      CONNECTION,
    );

    assert.equal(seenAccept, "text/event-stream");
    assert.equal(exchange.status, 200);
    assert.equal(exchange.headers["content-type"], "text/event-stream");
    assert.equal(exchange.headers["cache-control"], "no-cache");
    assert.equal(await new Response(exchange.body).text(), rawSse);
    assert.deepEqual(
      exchange.parseUsage?.([
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "hello" } },
        {
          event_type: "interaction.completed",
          interaction: {
            id: "int_s",
            status: "completed",
            usage: {
              total_input_tokens: 80,
              total_output_tokens: 12,
              total_thought_tokens: 8,
              total_cached_tokens: 20,
            },
          },
        },
      ]),
      {
        inputTokens: 80,
        outputTokens: 20,
        cacheReadTokens: 20,
        cacheWriteTokens: 0,
      },
    );
  });

  it("passes non-2xx upstream status, headers including retry-after, and raw Google error body through untouched", async () => {
    const rawGoogleError = JSON.stringify({
      error: {
        code: 429,
        message: "Resource has been exhausted (e.g. check quota).",
        status: "RESOURCE_EXHAUSTED",
      },
    });
    globalThis.fetch = (async () =>
      new Response(rawGoogleError, {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "42" },
      })) as typeof fetch;

    const exchange = await interactions(
      {
        headers: {},
        body: {
          model: "gemini-4-neon",
          input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
        },
      },
      CONNECTION,
    );

    assert.equal(exchange.status, 429);
    assert.equal(exchange.headers["content-type"], "application/json");
    assert.equal(exchange.headers["retry-after"], "42");
    assert.equal(await new Response(exchange.body).text(), rawGoogleError);
  });
});

describe("OpenAI multi-turn tool call name backfill regression", () => {
  it("backfills function_result.name in Chat Completions when role=tool omits name", () => {
    const built = buildInteractionRequest({
      model: "gemini-4-neon",
      messages: [
        { role: "user", content: "check weather and time" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } },
            { id: "call_2", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "sunny" },
        { role: "tool", tool_call_id: "call_2", name: "explicit_time", content: "12:00" },
      ],
    });
    const steps = built.payload.input as Array<Record<string, unknown>>;
    const results = steps.filter((step) => step.type === "function_result");
    assert.deepEqual(results, [
      { type: "function_result", call_id: "call_1", name: "get_weather", result: "sunny" },
      { type: "function_result", call_id: "call_2", name: "explicit_time", result: "12:00" },
    ]);
  });

  it("backfills tool name in Responses API function_call_output and sends function_result.name upstream", async () => {
    const converted = responsesRequestToChat({
      model: "gemini-4-neon",
      input: [
        { type: "message", role: "user", content: "run two tools" },
        { type: "function_call", id: "fc_1", call_id: "call_a", name: "read_file", arguments: '{"path":"a.txt"}' },
        { type: "function_call", id: "fc_2", call_id: "call_b", name: "list_dir", arguments: '{"dir":"."}' },
        { type: "function_call_output", call_id: "call_a", output: "hello" },
        { type: "function_call_output", call_id: "call_b", output: "a.txt" },
      ],
    });
    assert.equal(converted.ok, true);
    if (!converted.ok) return;
    const toolMessages = (converted.chat.messages as Array<Record<string, unknown>>).filter(
      (msg) => msg.role === "tool",
    );
    assert.deepEqual(
      toolMessages.map((msg) => ({ call_id: msg.tool_call_id, name: msg.name })),
      [
        { call_id: "call_a", name: "read_file" },
        { call_id: "call_b", name: "list_dir" },
      ],
    );

    let sentSteps: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { input: Array<Record<string, unknown>> };
      sentSteps = payload.input;
      return new Response(
        JSON.stringify({
          id: "int_resp",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "done" }] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const exchange = await responses(
      {
        headers: {},
        body: {
          model: "gemini-4-neon",
          input: [
            { type: "message", role: "user", content: "run tool" },
            { type: "function_call", call_id: "call_x", name: "search", arguments: '{"q":"viate"}' },
            { type: "function_call_output", call_id: "call_x", output: "found" },
          ],
        },
      },
      CONNECTION,
    );
    assert.equal(exchange.status, 200);
    const fnResult = sentSteps.find((step) => step.type === "function_result");
    assert.deepEqual(fnResult, {
      type: "function_result",
      call_id: "call_x",
      name: "search",
      result: "found",
    });
  });
});
