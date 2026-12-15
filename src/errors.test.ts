import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyUpstreamFailure, failureExchange } from "./errors.js";

function classify(status: number, body: unknown, headers: Record<string, string> = {}) {
  return classifyUpstreamFailure({
    status,
    headers: new Headers(headers),
    body: typeof body === "string" ? body : JSON.stringify(body),
    modelId: "gemini-4-neon",
  });
}

describe("upstream failures", () => {
  it("keeps a per-minute limit retryable and passes Retry-After through", () => {
    const failure = classify(429, {
      error: { message: "Resource has been exhausted (e.g. check quota).", code: 429 },
    }, { "retry-after": "31" });
    assert.equal(failure.status, 429);
    assert.equal(failure.type, "rate_limit_error");
    assert.equal(failure.code, "rate_limit_exceeded");
    assert.equal(failure.retryAfter, "31");
    assert.match(failure.message, /exhausted/);
  });

  it("names the shared monthly allowance as exhausted", () => {
    const failure = classify(429, {
      error: {
        message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
        code: 429,
      },
    }, { "retry-after": "1036800" });
    assert.equal(failure.code, "monthly_allowance_exhausted");
    assert.match(failure.message, /allowance/);
    assert.match(failure.message, /Resets in 12d 0h/);
    assert.equal(failure.retryAfter, "1036800");
  });

  it("reports a zero-limit model as outside the plan", () => {
    const failure = classify(429, {
      error: {
        message: "Quota exceeded for quota metric 'requests' (limit: 0 requests per day)",
        details: [{
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [{ quotaId: "GenerateRequestsPerDay", quotaValue: 0 }],
        }],
      },
    });
    assert.equal(failure.status, 400);
    assert.equal(failure.code, "model_not_on_plan");
    assert.match(failure.message, /gemini-4-neon is not available on the Google AI Ultra plan/);
  });

  it("reports a 400 that names an unsupported model as outside the plan", () => {
    const failure = classify(400, {
      error: { message: "gemini-4-neon is not supported for per-user quota", code: 400 },
    });
    assert.equal(failure.code, "model_not_on_plan");
    assert.match(failure.message, /not available on the Google AI Ultra plan/);

    const invalid = classify(400, { error: { message: "Invalid JSON payload received.", code: 400 } });
    assert.equal(invalid.code, "invalid_request");
    assert.match(invalid.message, /Invalid JSON payload/);
  });

  it("asks for a new sign-in on an expired token or missing scope", () => {
    const expired = classify(401, [{ error: { message: "Request had invalid authentication credentials." } }]);
    assert.equal(expired.status, 401);
    assert.equal(expired.code, "sign_in_required");
    assert.match(expired.message, /sign-in is no longer valid|Sign in again/);

    const scope = classify(403, [{
      error: {
        message: "Request had insufficient authentication scopes",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
      },
    }]);
    assert.equal(scope.code, "insufficient_scope");
  });

  it("separates a disabled client from a missing plan", () => {
    const disabled = classify(403, [{
      error: {
        message: "The OAuth client is not authorized for this API.",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED" }],
      },
    }]);
    assert.equal(disabled.code, "client_not_authorized");

    const plan = classify(403, { error: { message: "Google AI Ultra subscription required." } });
    assert.equal(plan.code, "plan_required");
    assert.match(plan.message, /ai.dev\/ultra/);
  });

  it("reads an SSE error frame and falls back to the raw body", () => {
    const sse = classify(429, 'event: error\ndata: {"error":{"message":"Please retry in 9s.","code":429}}');
    assert.equal(sse.code, "rate_limit_exceeded");
    assert.match(sse.message, /retry in 9s/);

    const raw = classify(500, "upstream exploded");
    assert.equal(raw.status, 500);
    assert.equal(raw.type, "api_error");
    assert.match(raw.message, /upstream exploded/);
  });

  it("renders an OpenAI error body", async () => {
    const exchange = failureExchange({
      status: 429,
      type: "rate_limit_error",
      code: "monthly_allowance_exhausted",
      message: "gone",
      retryAfter: "60",
    });
    assert.equal(exchange.status, 429);
    assert.equal(exchange.headers["retry-after"], "60");
    assert.deepEqual(await new Response(exchange.body).json(), {
      error: { message: "gone", type: "rate_limit_error", code: "monthly_allowance_exhausted" },
    });
  });
});