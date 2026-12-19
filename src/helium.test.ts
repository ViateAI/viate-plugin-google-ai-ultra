import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { ProviderConnection } from "@viateai/sdk";
import { chatCompletions, listModels, responses } from "./index.js";
import { buildInteractionRequest } from "./interactions.js";
import { listUltraModels, resolveModel, ULTRA_CONTEXT_LENGTH } from "./models.js";
import { createDpopKey } from "./oauth.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const CREDENTIALS = {
  accessToken: "access-helium",
  refreshToken: "refresh-helium",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  dpopKey: await createDpopKey(),
  clientId: "client-1",
  clientSecret: "secret-1",
  userAgent: "pi/1.9.0",
  email: "user@example.com",
};

const CONNECTION: ProviderConnection = {
  connectionId: "conn-helium",
  providerId: "google-ai-ultra",
  credentials: CREDENTIALS,
};

const HELIUM_TIERS = ["minimal", "low", "medium", "high", "xhigh"] as const;

describe("gemini-helium catalog and input modalities", () => {
  it("lists gemini-helium and reports text/image input modalities for all pilot models", async () => {
    const listed = listUltraModels();
    const viaHandler = await listModels({ headers: {} }, { ...CONNECTION, credentials: {} });
    for (const list of [listed, viaHandler]) {
      assert.deepEqual(list.data.map((model) => model.id), [
        "gemini-helium",
        "gemini-4-hydrogen",
        "gemini-4-neon",
        "gemini-4-carbon",
        "gemini-3.5-flash-lite",
      ]);
      for (const model of list.data) {
        assert.equal(model.context_length, ULTRA_CONTEXT_LENGTH);
        assert.equal(model.context_length, 1_048_576);
        assert.deepEqual(
          (model as { input_modalities?: readonly string[] }).input_modalities,
          ["text", "image"],
        );
      }
      assert.equal(list.data[0]?.name, "Gemini Helium");
    }
  });
});

describe("gemini-helium model resolution", () => {
  it("omits thinkingLevel by default and accepts all five thinking tiers and suffixes", () => {
    assert.deepEqual(resolveModel("gemini-helium"), { upstreamModel: "gemini-helium" });
    for (const tier of HELIUM_TIERS) {
      assert.deepEqual(resolveModel("gemini-helium", tier), {
        upstreamModel: "gemini-helium",
        thinkingLevel: tier,
      });
      assert.deepEqual(resolveModel(`gemini-helium-${tier}`), {
        upstreamModel: "gemini-helium",
        thinkingLevel: tier,
      });
    }
    assert.deepEqual(resolveModel("gemini-helium-low", "xhigh"), {
      upstreamModel: "gemini-helium",
      thinkingLevel: "xhigh",
    });
    assert.deepEqual(resolveModel("gemini-helium-xhigh", "minimal"), {
      upstreamModel: "gemini-helium",
      thinkingLevel: "minimal",
    });
  });

  it("rejects unsupported thinking levels with 400", () => {
    for (const invalid of ["max", "off", "   "]) {
      assert.throws(
        () => resolveModel("gemini-helium", invalid),
        (error: unknown) => statusCode(error) === 400,
      );
    }
    assert.throws(
      () => resolveModel("gemini-helium-low", "max"),
      (error: unknown) => statusCode(error) === 400 && /gemini-helium/.test(errorMessage(error)),
    );
  });
});

describe("gemini-helium chat completions", () => {
  it("forwards default, all five reasoning_effort tiers, and suffixed variants", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      seenBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        id: "v1_h",
        status: "completed",
        usage: { total_input_tokens: 2, total_output_tokens: 1, total_tokens: 3 },
        steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
      });
    };

    const bare = await chatCompletions({
      body: { model: "gemini-helium", messages: [{ role: "user", content: "hi" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(bare.status, 200);
    assert.equal(bare.upstreamModel, "gemini-helium");
    assert.equal(seenBodies[0]?.model, "gemini-helium");
    assert.equal(seenBodies[0]?.generation_config, undefined);

    for (const tier of HELIUM_TIERS) {
      const byParam = await chatCompletions({
        body: { model: "gemini-helium", reasoning_effort: tier, messages: [{ role: "user", content: "hi" }] },
        headers: {},
      }, CONNECTION);
      assert.equal(byParam.status, 200);
      assert.equal(byParam.upstreamModel, "gemini-helium");
      assert.deepEqual(seenBodies.at(-1)?.generation_config, {
        thinking_level: tier,
        thinking_summaries: "auto",
      });

      const bySuffix = await chatCompletions({
        body: { model: `gemini-helium-${tier}`, messages: [{ role: "user", content: "hi" }] },
        headers: {},
      }, CONNECTION);
      assert.equal(bySuffix.status, 200);
      assert.equal(bySuffix.upstreamModel, "gemini-helium");
      assert.equal(seenBodies.at(-1)?.model, "gemini-helium");
      assert.deepEqual(seenBodies.at(-1)?.generation_config, {
        thinking_level: tier,
        thinking_summaries: "auto",
      });
      const payload = await new Response(bySuffix.body).json() as Record<string, unknown>;
      assert.equal(payload.model, `gemini-helium-${tier}`);
    }
  });

  it("supports streaming, tool calling, and base64 image input on gemini-helium", async () => {
    const built = buildInteractionRequest({
      model: "gemini-helium-medium",
      stream: true,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "describe and check" },
            { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
          ],
        },
        {
          role: "assistant",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{\"k\":\"v\"}" } }],
        },
        { role: "tool", tool_call_id: "call_1", name: "lookup", content: "{\"ok\":true}" },
      ],
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    assert.equal(built.upstreamModel, "gemini-helium");
    assert.deepEqual(built.payload.generation_config, {
      thinking_level: "medium",
      thinking_summaries: "auto",
    });
    assert.deepEqual((built.payload.input as Array<{ content: unknown[] }>)[0]?.content, [
      { type: "text", text: "describe and check" },
      { type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" },
    ]);

    const upstream = [
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"thought"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"thought_summary","content":{"type":"text","text":"hmm"}}}\n\n',
      'event: step.start\ndata: {"event_type":"step.start","index":1,"step":{"type":"function_call","id":"call_2","name":"lookup"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":1,"delta":{"type":"arguments_delta","arguments":"{\\"k\\":\\"2\\"}"}}\n\n',
      'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"status":"requires_action","usage":{"total_input_tokens":3,"total_output_tokens":2,"total_tokens":5}}}\n\n',
    ];
    globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of upstream) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });

    const exchange = await chatCompletions({
      body: { model: "gemini-helium", reasoning_effort: "high", stream: true, messages: [{ role: "user", content: "go" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(exchange.status, 200);
    assert.equal(exchange.upstreamModel, "gemini-helium");
    const text = await readAll(exchange.body);
    assert.match(text, /"reasoning_content":"hmm"/);
    assert.match(text, /"name":"lookup"/);
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
  });

  it("rejects invalid effort with 400 before calling upstream", async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response("unexpected", { status: 500 });
    };
    const res = await chatCompletions({
      body: { model: "gemini-helium", reasoning_effort: "max", messages: [{ role: "user", content: "hi" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(res.status, 400);
    const body = await new Response(res.body).json() as { error?: { message?: string; code?: string } };
    assert.equal(body.error?.code, "invalid_request");
    assert.match(body.error?.message ?? "", /gemini-helium/);
    assert.equal(called, false);
  });
});

describe("gemini-helium responses", () => {
  it("supports default, all five reasoning.effort tiers, suffixed variants, tools, images, and streaming", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      seenBodies.push(parsed);
      if (parsed.stream === true) {
        const frames = [
          'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
          'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"stream-ok"}}\n\n',
          'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_input_tokens":2,"total_output_tokens":3,"total_tokens":5}}}\n\n',
        ];
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({
        status: "completed",
        usage: { total_input_tokens: 4, total_output_tokens: 2, total_tokens: 6 },
        steps: [
          { type: "model_output", content: [{ type: "text", text: "ok" }] },
          { type: "function_call", id: "call_r1", name: "lookup", arguments: { q: "x" } },
        ],
      });
    };

    const bare = await responses({
      body: {
        model: "gemini-helium",
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: "see" },
            { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=" },
          ],
        }],
        tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      },
      headers: {},
    }, CONNECTION);
    assert.equal(bare.status, 200);
    assert.equal(bare.upstreamModel, "gemini-helium");
    assert.equal(seenBodies[0]?.generation_config, undefined);
    assert.deepEqual((seenBodies[0]?.input as Array<{ content: unknown[] }>)[0]?.content, [
      { type: "text", text: "see" },
      { type: "image", mime_type: "image/png", data: "iVBORw0KGgo=" },
    ]);
    const bareBody = await new Response(bare.body).json() as Record<string, unknown>;
    assert.equal(bareBody.object, "response");
    assert.ok((bareBody.output as Array<{ type: string }>).some((item) => item.type === "function_call"));

    for (const tier of HELIUM_TIERS) {
      const res = await responses({
        body: { model: "gemini-helium", reasoning: { effort: tier }, input: "hi" },
        headers: {},
      }, CONNECTION);
      assert.equal(res.status, 200);
      assert.equal(res.upstreamModel, "gemini-helium");
      assert.deepEqual(seenBodies.at(-1)?.generation_config, {
        thinking_level: tier,
        thinking_summaries: "auto",
      });

      const suffixed = await responses({
        body: { model: `gemini-helium-${tier}`, input: "hi" },
        headers: {},
      }, CONNECTION);
      assert.equal(suffixed.status, 200);
      assert.equal(suffixed.upstreamModel, "gemini-helium");
      assert.deepEqual(seenBodies.at(-1)?.generation_config, {
        thinking_level: tier,
        thinking_summaries: "auto",
      });
    }

    const streamed = await responses({
      body: { model: "gemini-helium", reasoning: { effort: "xhigh" }, stream: true, input: "hi" },
      headers: {},
    }, CONNECTION);
    assert.equal(streamed.status, 200);
    const sse = await readAll(streamed.body);
    assert.match(sse, /stream-ok/);
    assert.match(sse, /event: response\.completed/);
  });

  it("rejects unsupported reasoning.effort with 400 before calling upstream", async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response("unexpected", { status: 500 });
    };
    const res = await responses({
      body: { model: "gemini-helium", reasoning: { effort: "max" }, input: "hi" },
      headers: {},
    }, CONNECTION);
    assert.equal(res.status, 400);
    const body = await new Response(res.body).json() as { error?: { message?: string; code?: string } };
    assert.equal(body.error?.code, "invalid_request");
    assert.match(body.error?.message ?? "", /gemini-helium/);
    assert.equal(called, false);
  });
});

function statusCode(error: unknown): number | undefined {
  return error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
    ? error.statusCode
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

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
