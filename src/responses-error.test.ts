import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { streamResponses } from "./responses.js";

describe("responses stream failures", () => {
  it("ends with an error event when the upstream fails after the headers", async () => {
    const upstream = [
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"partial"}}\n\n',
      'event: error\ndata: {"event_type":"error","error":{"message":"Deadline expired","code":"gateway_timeout"}}\n\n',
    ];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of upstream) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    });
    const output = await readAll(streamResponses(body, "gemini-4-neon"));
    assert.match(output, /"type":"error"/);
    assert.match(output, /"code":"gateway_timeout"/);
    assert.doesNotMatch(output, /response\.completed/);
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