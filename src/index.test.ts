import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseOpenAIChatUsage, silentPluginLogger } from "@viateai/sdk";
import type { ProviderConnection } from "@viateai/sdk";
import { closeUltraLoopback, createDpopKey, QUOTA_SCOPE } from "./oauth.js";
import { authMethods, chatCompletions, exchangeOAuth, keepalive, listModels, normalizeCredentials, plugin, responses, startOAuth } from "./index.js";

const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await closeUltraLoopback();
});

const CREDENTIALS = {
  accessToken: "access-1",
  refreshToken: "refresh-1",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  dpopKey: await createDpopKey(),
  clientId: "client-1",
  clientSecret: "secret-1",
  userAgent: "pi/1.9.0",
  email: "user@example.com",
};

const CONNECTION: ProviderConnection = {
  connectionId: "conn-1",
  providerId: "google-ai-ultra",
  credentials: CREDENTIALS,
};

describe("plugin surface", () => {
  it("registers the provider and leaves client parameters to the admin", () => {
    const registered: string[] = [];
    plugin.register({ registerProvider: (handler) => registered.push(handler.id), log: silentPluginLogger() });
    assert.deepEqual(registered, ["google-ai-ultra"]);
    assert.equal(plugin.id, "google-ai-ultra");
    const oauth = authMethods.find((method) => method.id === "oauth");
    assert.equal(oauth?.type, "oauth");
    const fields = oauth && "fields" in oauth ? oauth.fields ?? [] : [];
    assert.deepEqual(fields.map((field) => field.key), ["clientId", "clientSecret", "userAgent"]);
    // Blank on re-authorization must fall back to the stored connection, so the form cannot force a value.
    assert.ok(fields.every((field) => !field.required && field.defaultValue === undefined));
  });

  it("lists the pilot catalog without credentials", async () => {
    const list = await listModels({ headers: {} }, { ...CONNECTION, credentials: {} });
    assert.deepEqual(list.data.map((model) => model.id), [
      "gemini-helium",
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ]);
  });

  it("normalizes an imported credential document", () => {
    const parsed = normalizeCredentials({
      json: JSON.stringify({
        access_token: "access-2",
        refresh_token: "refresh-2",
        expires_in: 60,
        dpopKey: { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" },
        client_id: "client-2",
        client_secret: "secret-2",
        user_agent: "pi/1.9.0",
        email: "user@example.com",
      }),
    });
    const stored = parsed.credentials as Record<string, unknown>;
    assert.equal(stored.accessToken, "access-2");
    assert.equal(stored.clientId, "client-2");
    assert.equal(stored.userAgent, "pi/1.9.0");
    assert.deepEqual(stored.dpopKey, { kty: "EC", crv: "P-256", x: "x", y: "y", d: "d" });
    assert.equal(parsed.displayLabel, "user@example.com");
    assert.throws(() => normalizeCredentials({ json: JSON.stringify({ refreshToken: "only" }) }), /accessToken is required/);
    const anonymous = normalizeCredentials({ accessToken: "access-3" });
    assert.equal(anonymous.displayLabel, "Google AI Ultra account");
    assert.ok(!String(anonymous.displayLabel).includes("access-3"));
  });
});

describe("OAuth start", () => {
  const callbackUrl = "http://localhost:9/api/admin/oauth/callback?state=state-1";

  it("requires the client parameters on a first sign-in", async () => {
    await assert.rejects(() => startOAuth({ connectionId: "conn-1", credentials: {}, callbackUrl }), /clientId is required/);
  });

  it("builds a PKCE authorization URL on loopback and keeps the parameters in the session", async () => {
    const started = await startOAuth({
      connectionId: "conn-1",
      credentials: {},
      input: { clientId: "client-1", clientSecret: "secret-1", userAgent: "pi/1.9.0" },
      callbackUrl,
    });
    assert.equal(started.type, "authorization_url");
    if (started.type !== "authorization_url") return;
    const url = new URL(started.authorizationUrl);
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("client_id"), "client-1");
    assert.equal(url.searchParams.get("state"), "state-1");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.ok(url.searchParams.get("code_challenge"));
    assert.ok(url.searchParams.get("nonce"));
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "consent");
    assert.deepEqual(url.searchParams.get("scope")?.split(" "), [
      "openid",
      "email",
      "profile",
      QUOTA_SCOPE,
    ]);
    assert.match(url.searchParams.get("redirect_uri") ?? "", /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
    const session = started.session as Record<string, unknown>;
    assert.equal(session.clientId, "client-1");
    assert.equal(session.clientSecret, "secret-1");
    assert.equal(session.userAgent, "pi/1.9.0");
  });

  it("reuses the stored client parameters when the form is blank", async () => {
    const started = await startOAuth({
      connectionId: "conn-1",
      credentials: CREDENTIALS,
      input: { clientId: "", clientSecret: "", userAgent: "" },
      callbackUrl,
    });
    assert.equal(started.type, "authorization_url");
    if (started.type !== "authorization_url") return;
    const url = new URL(started.authorizationUrl);
    assert.equal(url.searchParams.get("client_id"), "client-1");
    assert.equal((started.session as Record<string, unknown>).userAgent, "pi/1.9.0");
  });

  it("rejects a user agent that would break the header", async () => {
    await assert.rejects(() => startOAuth({
      connectionId: "conn-1",
      credentials: {},
      input: { clientId: "client-1", clientSecret: "secret-1", userAgent: "pi/1.9.0\r\nx-evil: 1" },
      callbackUrl,
    }), /userAgent/);
  });
});

describe("OAuth exchange", () => {
  const callbackUrl = "http://localhost:9/api/admin/oauth/callback?state=state-1";

  async function startedSession() {
    const started = await startOAuth({
      connectionId: "conn-1",
      credentials: {},
      input: { clientId: "client-1", clientSecret: "secret-1", userAgent: "pi/1.9.0" },
      callbackUrl,
    });
    if (started.type !== "authorization_url") throw new Error("unexpected start result");
    return started.session;
  }

  it("accepts the pasted callback URL, stores the client configuration, and labels the account", async () => {
    const session = await startedSession();
    const nonce = (session as Record<string, unknown>).nonce;
    globalThis.fetch = async () => Response.json({
      access_token: "access-9",
      refresh_token: "refresh-9",
      expires_in: 3599,
      scope: `openid email profile ${QUOTA_SCOPE}`,
      id_token: `x.${Buffer.from(JSON.stringify({
        iss: "accounts.google.com",
        aud: "client-1",
        nonce,
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: "sub-9",
        email: "user@example.com",
      })).toString("base64url")}.y`,
    });
    const result = await exchangeOAuth({
      connectionId: "conn-1",
      credentials: {},
      code: `${callbackUrl.replace("localhost:9", "127.0.0.1:4321")}&code=the-code`,
      state: "state-1",
      session,
    });
    const stored = result.credentials as Record<string, unknown>;
    assert.equal(result.displayLabel, "user@example.com");
    assert.equal(stored.accessToken, "access-9");
    assert.equal(stored.clientId, "client-1");
    assert.equal(stored.clientSecret, "secret-1");
    assert.equal(stored.userAgent, "pi/1.9.0");
    assert.equal(stored.email, "user@example.com");
    assert.equal(stored.sub, "sub-9");
    assert.equal(stored.dpopNonce, undefined);
    assert.ok(stored.dpopKey);
  });

  it("rejects a pasted URL from another sign-in", async () => {
    const session = await startedSession();
    await assert.rejects(() => exchangeOAuth({
      connectionId: "conn-1",
      credentials: {},
      code: "http://127.0.0.1:4321/oauth2callback?code=c&state=other",
      state: "state-1",
      session,
    }), /state mismatch/);
  });
});

describe("keepalive", () => {
  it("waits while the access token is fresh", async () => {
    globalThis.fetch = async () => {
      throw new Error("must not refresh");
    };
    const result = await keepalive({
      connectionId: "conn-1",
      credentials: CREDENTIALS,
      signal: AbortSignal.timeout(5_000),
      reason: "timer",
      log: silentPluginLogger(),
    });
    assert.equal(result.status, "ok");
    assert.ok((result.nextDueMs ?? 0) > 0);
  });

  it("refreshes an expiring token and keeps the client configuration", async () => {
    globalThis.fetch = async () => Response.json({
      access_token: "access-2",
      expires_in: 3599,
      refresh_token: "refresh-2",
    });
    const result = await keepalive({
      connectionId: "conn-1",
      credentials: { ...CREDENTIALS, expiresAt: new Date(Date.now() - 1_000).toISOString() },
      signal: AbortSignal.timeout(5_000),
      reason: "timer",
      log: silentPluginLogger(),
    });
    assert.equal(result.status, "ok");
    const stored = result.credentials as Record<string, unknown>;
    assert.equal(stored.accessToken, "access-2");
    assert.equal(stored.refreshToken, "refresh-2");
    assert.equal(stored.clientId, "client-1");
    assert.equal(stored.clientSecret, "secret-1");
    assert.equal(stored.userAgent, "pi/1.9.0");
    assert.equal(stored.email, "user@example.com");
    assert.ok(stored.dpopKey);
    assert.ok((result.nextDueMs ?? 0) > 0);
  });

  it("asks for a new sign-in when Google finally rejects the grant", async () => {
    globalThis.fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
    const result = await keepalive({
      connectionId: "conn-1",
      credentials: { ...CREDENTIALS, expiresAt: new Date(Date.now() - 1_000).toISOString() },
      signal: AbortSignal.timeout(5_000),
      reason: "timer",
      log: silentPluginLogger(),
    });
    assert.equal(result.status, "needs_reauth");
    assert.match(result.error ?? "", /invalid_grant/);
  });

  it("asks for a new sign-in when the refresh material is gone", async () => {
    const result = await keepalive({
      connectionId: "conn-1",
      credentials: { accessToken: "access-1", expiresAt: new Date(Date.now() - 1_000).toISOString() },
      signal: AbortSignal.timeout(5_000),
      reason: "timer",
      log: silentPluginLogger(),
    });
    assert.equal(result.status, "needs_reauth");
    assert.match(result.error ?? "", /refresh credentials/);
  });

  for (const [expiresInSec, expectedMinMs, expectedMaxMs] of [
    [240, 188_000, 193_000],
    [60, 45_000, 49_000],
    [10, 30_000, 30_000],
    [0, 30_000, 30_000],
  ] as const) {
    it(`backs off short-lived access tokens (expires_in=${expiresInSec}s) instead of polling every second`, async () => {
      globalThis.fetch = async () => Response.json({
        access_token: `short-${expiresInSec}`,
        expires_in: expiresInSec,
      });
      const result = await keepalive({
        connectionId: "conn-1",
        credentials: { ...CREDENTIALS, expiresAt: new Date(Date.now() - 1_000).toISOString() },
        signal: AbortSignal.timeout(5_000),
        reason: "timer",
        log: silentPluginLogger(),
      });
      assert.equal(result.status, "ok");
      assert.ok((result.nextDueMs ?? 0) >= 30_000, `expected >= 30000, got ${result.nextDueMs}`);
      assert.ok((result.nextDueMs ?? 0) >= expectedMinMs, `expected >= ${expectedMinMs}, got ${result.nextDueMs}`);
      assert.ok((result.nextDueMs ?? 0) <= expectedMaxMs, `expected <= ${expectedMaxMs}, got ${result.nextDueMs}`);
    });
  }

  it("refreshes immediately on reason=request even when local expiresAt is still fresh", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const result = await keepalive({
      connectionId: "conn-1",
      credentials: { ...CREDENTIALS, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() },
      signal: AbortSignal.timeout(5_000),
      reason: "request",
      log: silentPluginLogger(),
    });
    assert.equal(calls, 1);
    assert.equal(result.status, "needs_reauth");
    assert.match(result.error ?? "", /invalid_grant/);
  });
});

describe("chat completions", () => {
  it("posts a stateless interaction and returns an OpenAI completion", async () => {
    let seen: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
    globalThis.fetch = async (input, init) => {
      seen = {
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      };
      return Response.json({
        id: "v1_1",
        status: "completed",
        usage: { total_input_tokens: 4, total_output_tokens: 2, total_tokens: 6 },
        steps: [{ type: "model_output", content: [{ type: "text", text: "pong" }] }],
      });
    };
    const exchange = await chatCompletions({
      body: { model: "gemini-4-neon-high", messages: [{ role: "user", content: "ping" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(exchange.status, 200);
    assert.equal(exchange.upstreamModel, "gemini-4-neon");
    assert.ok(seen);
    assert.equal(seen.url, "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota");
    assert.equal(seen.headers.get("authorization"), "Bearer access-1");
    assert.equal(seen.headers.get("user-agent"), "pi/1.9.0");
    assert.equal(seen.headers.get("accept"), "application/json");
    assert.equal(seen.headers.get("dpop"), null);
    assert.equal(seen.headers.get("x-goog-api-key"), null);
    assert.deepEqual(seen.body, {
      model: "gemini-4-neon",
      store: false,
      stream: false,
      input: [{ type: "user_input", content: [{ type: "text", text: "ping" }] }],
      generation_config: { thinking_level: "high", thinking_summaries: "auto" },
    });
    const payload = await new Response(exchange.body).json() as Record<string, unknown>;
    assert.equal(payload.model, "gemini-4-neon-high");
    const choice = (payload.choices as Array<Record<string, unknown>>)[0];
    assert.equal((choice.message as Record<string, unknown>).content, "pong");
    assert.deepEqual(exchange.parseUsage?.([payload]), {
      inputTokens: 4,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("streams OpenAI chunks from the step events", async () => {
    const upstream = [
      'event: step.start\ndata: {"event_type":"step.start","index":0,"step":{"type":"model_output"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"po"}}\n\n',
      'event: step.delta\ndata: {"event_type":"step.delta","index":0,"delta":{"type":"text","text":"ng"}}\n\n',
      'event: interaction.completed\ndata: {"event_type":"interaction.completed","interaction":{"status":"completed","usage":{"total_input_tokens":1,"total_output_tokens":2,"total_tokens":3}}}\n\n',
    ];
    globalThis.fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of upstream) controller.enqueue(new TextEncoder().encode(frame));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const exchange = await chatCompletions({
      body: { model: "gemini-4-carbon", stream: true, messages: [{ role: "user", content: "ping" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(exchange.status, 200);
    assert.equal(exchange.headers["content-type"], "text/event-stream");
    const text = await readAll(exchange.body);
    assert.match(text, /"content":"po"/);
    assert.match(text, /"content":"ng"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.ok(text.trimEnd().endsWith("data: [DONE]"));
    const frames = text
      .split("\n\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)) as unknown);
    assert.deepEqual(parseOpenAIChatUsage(frames), {
      inputTokens: 1,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  it("maps upstream limits and authorization failures to OpenAI errors", async () => {
    globalThis.fetch = async () => Response.json({
      error: { message: "Quota exceeded for quota metric 'requests'", code: 429 },
    }, { status: 429, headers: { "retry-after": "31" } });
    const limited = await chatCompletions({
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers["retry-after"], "31");
    const limitedBody = await new Response(limited.body).json() as { error: Record<string, unknown> };
    assert.equal(limitedBody.error.type, "rate_limit_error");
    assert.equal(limitedBody.error.code, "rate_limit_exceeded");

    globalThis.fetch = async () => Response.json([{ error: {
      message: "Request had insufficient authentication scopes",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
    } }], { status: 403 });
    const denied = await chatCompletions({
      body: { model: "gemini-4-neon", messages: [{ role: "user", content: "hi" }] },
      headers: {},
    }, CONNECTION);
    assert.equal(denied.status, 403);
    const deniedBody = await new Response(denied.body).json() as { error: Record<string, unknown> };
    assert.equal(deniedBody.error.type, "permission_error");
    assert.equal(deniedBody.error.code, "insufficient_scope");
  });
});

describe("responses", () => {
  it("rejects server-side response state before calling upstream", async () => {
    globalThis.fetch = async () => {
      throw new Error("must not call upstream");
    };
    const exchange = await responses({
      body: { model: "gemini-4-neon", input: "hi", previous_response_id: "resp_1" },
      headers: {},
    }, CONNECTION);
    assert.equal(exchange.status, 400);
    const body = await new Response(exchange.body).json() as { error: Record<string, unknown> };
    assert.match(String(body.error.message), /previous_response_id/);
  });

  it("returns a Responses object with output_text and usage", async () => {
    globalThis.fetch = async () => Response.json({
      status: "completed",
      usage: { total_input_tokens: 3, total_output_tokens: 4, total_tokens: 7 },
      steps: [{ type: "model_output", content: [{ type: "text", text: "hello" }] }],
    });
    const exchange = await responses({
      body: { model: "gemini-4-hydrogen", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] },
      headers: {},
    }, CONNECTION);
    assert.equal(exchange.status, 200);
    const body = await new Response(exchange.body).json() as Record<string, unknown>;
    assert.equal(body.object, "response");
    assert.equal(body.status, "completed");
    const output = body.output as Array<Record<string, unknown>>;
    assert.deepEqual((output[0].content as Array<Record<string, unknown>>)[0].text, "hello");
    assert.deepEqual(body.usage, {
      input_tokens: 3,
      output_tokens: 4,
      total_tokens: 7,
    });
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