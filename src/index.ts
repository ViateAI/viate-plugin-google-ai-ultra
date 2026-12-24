import {
  definePlugin,
  parseOpenAIChatUsage,
  parseOpenAIResponsesUsage,
  type AuthMethod,
  type CredentialsWrite,
  type HttpExchange,
  type JsonGetRequest,
  type JsonPostRequest,
  type KeepaliveInput,
  type KeepaliveResult,
  type ModelList,
  type OAuthExchangeInput,
  type OAuthStartContext,
  type OAuthStartResult,
  type PluginContext,
  type ProviderConnection,
  type ProviderHandler,
  type ViatePlugin,
} from "@viateai/sdk";
import { assertUserAgent, expiresAtMs, normalizeCredentials as normalizeStoredCredentials, readCredentials, readDpopKey, type UltraCredentials } from "./credentials.js";
import { classifyUpstreamFailure, failureExchange } from "./errors.js";
import {
  buildInteractionRequest,
  INTERACTIONS_URL,
  parseInteractionsUsage,
  streamChatCompletion,
  toOpenAIChatCompletion,
  type InteractionRequest,
} from "./interactions.js";
import { listUltraModels, resolveModel } from "./models.js";
import {
  AUTHORIZE_URL,
  closeUltraLoopback,
  createDpopKey,
  exchangeAuthorizationCode,
  generatePkce,
  listenForCallback,
  randomToken,
  refreshTokens,
  SCOPES,
  TokenRequestError,
  type DpopKey,
} from "./oauth.js";
import { chatCompletionToResponse, responsesRequestToChat, streamResponses } from "./responses.js";

export const PROVIDER_ID = "google-ai-ultra";
/** Refresh this long before the access token expires, as Google's docs ask. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const MIN_SHORT_REFRESH_MS = 30 * 1000;
const DEFAULT_REFRESH_MS = 50 * 60 * 1000;

export const authMethods: AuthMethod[] = [
  {
    id: "oauth",
    label: "Google sign-in",
    type: "oauth",
    fields: [
      {
        key: "clientId",
        label: "OAuth client id",
        kind: "string",
        placeholder: "1234567890-abc.apps.googleusercontent.com",
        description: "The approved Desktop app client id for the Google AI Ultra pilot. Blank keeps the stored value.",
      },
      {
        key: "clientSecret",
        label: "OAuth client secret",
        kind: "secret",
        description: "The same client's secret. Blank keeps the stored value.",
      },
      {
        key: "userAgent",
        label: "Client version",
        kind: "string",
        placeholder: "pi/1.9.0",
        description: "The approved client's version string, sent as User-Agent. Blank keeps the stored value.",
      },
    ],
  },
  {
    id: "credentials",
    label: "Import credentials",
    type: "credentials",
    fields: [
      {
        key: "json",
        label: "Credentials JSON",
        kind: "textarea",
        rows: 8,
        description: "A stored Google AI Ultra credential: accessToken, optionally refreshToken, dpopKey, clientId, clientSecret, userAgent, email.",
      },
    ],
  },
];

// Keep structural compatibility with published @viateai/sdk 2.0.0 while exposing interactions to newer gateways.
type UltraProviderHandler = ProviderHandler & {
  interactions(request: JsonPostRequest, connection: ProviderConnection): Promise<HttpExchange>;
};

export const plugin: ViatePlugin = definePlugin({
  id: PROVIDER_ID,
  register(ctx: PluginContext) {
    const handler: UltraProviderHandler = {
      id: PROVIDER_ID,
      authMethods,
      normalizeCredentials,
      startOAuth,
      exchangeOAuth,
      keepalive,
      chatCompletions,
      responses,
      interactions,
      listModels,
    };
    ctx.registerProvider(handler);
  },
});

export default plugin;

export function normalizeCredentials(input: unknown): CredentialsWrite {
  return normalizeStoredCredentials(input);
}

export type OAuthSession = {
  state: string;
  verifier: string;
  nonce: string;
  dpopKey: DpopKey;
  clientId: string;
  clientSecret: string;
  userAgent: string;
  redirectUri: string;
};

/**
 * Start the Google sign-in for the client parameters the admin typed. A blank field falls back to the stored
 * connection, so signing in again after the seven-day authorization expires needs only a new consent.
 */
export async function startOAuth(ctx: OAuthStartContext): Promise<OAuthStartResult> {
  const stored = storedCredentials(ctx.credentials);
  const input = ctx.input ?? {};
  const clientId = pick(input.clientId, stored.clientId, "clientId");
  const clientSecret = pick(input.clientSecret, stored.clientSecret, "clientSecret");
  const userAgent = assertUserAgent(pick(input.userAgent, stored.userAgent, "userAgent"));
  const callback = new URL(ctx.callbackUrl);
  const state = callback.searchParams.get("state") || randomToken(16);
  const { verifier, challenge } = await generatePkce();
  const nonce = randomToken(24);
  const dpopKey = await createDpopKey();
  const { redirectUri } = await listenForCallback(ctx.callbackUrl, state);
  const authorizationUrl = new URL(AUTHORIZE_URL);
  authorizationUrl.search = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    nonce,
    access_type: "offline",
    prompt: "consent",
  }).toString();
  const session: OAuthSession = { state, verifier, nonce, dpopKey, clientId, clientSecret, userAgent, redirectUri };
  return { type: "authorization_url", authorizationUrl: authorizationUrl.toString(), session };
}

export async function exchangeOAuth(input: OAuthExchangeInput): Promise<CredentialsWrite> {
  const session = readSession(input.session);
  if (input.state && session.state && input.state !== session.state) throw new Error("OAuth state mismatch");
  const code = authorizationCode(input.code, session.state);
  const tokens = await exchangeAuthorizationCode({
    clientId: session.clientId,
    clientSecret: session.clientSecret,
    code,
    redirectUri: session.redirectUri,
    verifier: session.verifier,
    nonce: session.nonce,
    dpopKey: session.dpopKey,
    signal: AbortSignal.timeout(60_000),
  });
  await closeUltraLoopback();
  return normalizeStoredCredentials({
    ...tokens,
    dpopKey: session.dpopKey,
    clientId: session.clientId,
    clientSecret: session.clientSecret,
    userAgent: session.userAgent,
  });
}

function nextRefreshDelayMs(nextExpiryMs: number | undefined, now = Date.now()): number {
  if (nextExpiryMs === undefined) {
    return DEFAULT_REFRESH_MS;
  }
  const ttlMs = nextExpiryMs - now;
  if (ttlMs > REFRESH_SKEW_MS) {
    return ttlMs - REFRESH_SKEW_MS;
  }
  return Math.max(MIN_SHORT_REFRESH_MS, Math.floor(ttlMs * 0.8));
}

export async function keepalive(input: KeepaliveInput): Promise<KeepaliveResult> {
  let credentials: UltraCredentials;
  try {
    credentials = readCredentials(input.credentials);
  } catch (error) {
    return keepaliveFailure(input, "needs_reauth", error instanceof Error ? error.message : "credentials are invalid");
  }
  const expires = expiresAtMs(credentials);
  if (input.reason !== "request" && expires !== undefined && expires - Date.now() > REFRESH_SKEW_MS) {
    return { status: "ok", nextDueMs: expires - Date.now() - REFRESH_SKEW_MS };
  }
  const { refreshToken, dpopKey, clientId, clientSecret } = credentials;
  if (!refreshToken || !dpopKey || !clientId || !clientSecret) {
    return keepaliveFailure(input, "needs_reauth", "the connection is missing its refresh credentials; sign in again");
  }
  try {
    const refreshed = await refreshTokens({
      clientId,
      clientSecret,
      refreshToken,
      dpopKey,
      ...(credentials.dpopNonce ? { dpopNonce: credentials.dpopNonce } : {}),
      signal: input.signal,
    });
    const next = normalizeStoredCredentials({ ...credentials, ...refreshed });
    const nextExpiry = expiresAtMs(next.credentials as UltraCredentials);
    return {
      status: "ok",
      credentials: next.credentials,
      ...(next.displayLabel ? { displayLabel: next.displayLabel } : {}),
      nextDueMs: nextRefreshDelayMs(nextExpiry),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const final = error instanceof TokenRequestError && (error.code === "invalid_grant" || error.code === "unauthorized_client");
    return keepaliveFailure(input, final ? "needs_reauth" : "failed", message);
  }
}

export async function chatCompletions(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  const body = record(request.body) ?? {};
  const built = buildRequestOrExchange(body);
  if ("status" in built) return built;
  return exchange(request, connection, built, body);
}

export async function responses(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  const body = record(request.body) ?? {};
  const converted = responsesRequestToChat(body);
  if (!converted.ok) {
    return failureExchange({
      status: converted.status,
      type: "invalid_request_error",
      code: "invalid_request",
      message: converted.message,
    });
  }
  const built = buildRequestOrExchange(converted.chat);
  if ("status" in built) return built;
  return exchange(request, connection, built, converted.chat, true);
}

export async function interactions(
  request: JsonPostRequest,
  connection: ProviderConnection,
): Promise<HttpExchange> {
  const body = record(request.body);
  const rawModel = firstString(body?.model);
  if (!body || !rawModel) {
    return googleBadRequest("model is required");
  }
  const resolved = resolveModel(rawModel);
  const payload: Record<string, unknown> = {
    ...body,
    model: resolved.upstreamModel,
  };
  if (body.store === undefined) {
    payload.store = false;
  }
  if (resolved.thinkingLevel) {
    const existingConfig = record(body.generation_config);
    if (!existingConfig) {
      if (body.generation_config === undefined) {
        payload.generation_config = { thinking_level: resolved.thinkingLevel };
      }
    } else if (existingConfig.thinking_level === undefined) {
      payload.generation_config = { ...existingConfig, thinking_level: resolved.thinkingLevel };
    }
  }
  const credentials = readCredentials(connection.credentials);
  const stream = payload.stream === true;
  const response = await fetch(INTERACTIONS_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credentials.accessToken}`,
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
      ...(credentials.userAgent ? { "user-agent": credentials.userAgent } : {}),
    },
    body: JSON.stringify(payload),
    signal: request.signal,
  });
  const contentType =
    response.headers.get("content-type") || (response.ok && stream ? "text/event-stream" : "application/json");
  const headers: Record<string, string> = { "content-type": contentType };
  const cacheControl = response.headers.get("cache-control");
  if (cacheControl) {
    headers["cache-control"] = cacheControl;
  } else if (response.ok && stream) {
    headers["cache-control"] = "no-cache";
  }
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    headers["retry-after"] = retryAfter;
  }
  return {
    status: response.status,
    headers,
    body: response.body,
    upstreamModel: resolved.upstreamModel,
    ...(response.ok ? { parseUsage: parseInteractionsUsage } : {}),
  };
}

function googleBadRequest(message: string): HttpExchange {
  return {
    status: 400,
    headers: { "content-type": "application/json" },
    body: new Response(
      JSON.stringify({
        error: { code: 400, message, status: "INVALID_ARGUMENT" },
      }),
    ).body,
  };
}

// Return 400 validation failures as HttpExchange so the gateway does not treat them as unhealthy connections (503).
function buildRequestOrExchange(body: Record<string, unknown>): InteractionRequest | HttpExchange {
  try {
    return buildInteractionRequest(body);
  } catch (error) {
    if (typeof error === "object" && error !== null && "statusCode" in error && error.statusCode === 400) {
      return failureExchange({
        status: 400,
        type: "invalid_request_error",
        code: "invalid_request",
        message: error instanceof Error ? error.message : "invalid request",
      });
    }
    throw error;
  }
}

export async function listModels(
  _request: JsonGetRequest,
  _connection: ProviderConnection,
): Promise<ModelList> {
  return listUltraModels();
}

async function exchange(
  request: JsonPostRequest,
  connection: ProviderConnection,
  built: InteractionRequest,
  body: Record<string, unknown>,
  responses = false,
): Promise<HttpExchange> {
  const credentials = readCredentials(connection.credentials);
  const stream = built.payload.stream === true;
  const requested = firstString(body.model) ?? built.upstreamModel;
  const response = await fetch(INTERACTIONS_URL, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credentials.accessToken}`,
      "content-type": "application/json",
      accept: stream ? "text/event-stream" : "application/json",
      ...(credentials.userAgent ? { "user-agent": credentials.userAgent } : {}),
    },
    body: JSON.stringify(built.payload),
    signal: request.signal,
  });
  if (!response.ok) {
    return failureExchange(classifyUpstreamFailure({
      status: response.status,
      headers: response.headers,
      body: await response.text(),
      modelId: built.upstreamModel,
    }));
  }
  if (!stream) {
    const payload = await response.json().catch(() => null);
    const completion = toOpenAIChatCompletion(requested, payload);
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: new Response(JSON.stringify(
        responses ? chatCompletionToResponse(requested, completion) : completion,
      )).body,
      parseUsage: responses ? parseOpenAIResponsesUsage : parseOpenAIChatUsage,
      upstreamModel: built.upstreamModel,
    };
  }
  return {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    body: responses
      ? streamResponses(response.body, requested)
      : streamChatCompletion(response.body, requested),
    parseUsage: responses ? parseOpenAIResponsesUsage : parseOpenAIChatUsage,
    upstreamModel: built.upstreamModel,
  };
}

function keepaliveFailure(input: KeepaliveInput, status: "needs_reauth" | "failed", error: string): KeepaliveResult {
  input.log.warn({ status, error }, "Google AI Ultra token refresh failed");
  return { status, error };
}

function storedCredentials(value: unknown): Partial<UltraCredentials> {
  const stored = record(value);
  if (!stored) return {};
  return {
    clientId: firstString(stored.clientId),
    clientSecret: firstString(stored.clientSecret),
    userAgent: firstString(stored.userAgent),
  };
}

function pick(input: unknown, stored: string | undefined, field: string): string {
  const typed = typeof input === "string" ? input.trim() : "";
  const value = typed || stored?.trim();
  if (!value) {
    throw new Error(`${field} is required; enter the OAuth client configured for the Google AI Ultra pilot`);
  }
  return value;
}

function readSession(value: unknown): OAuthSession {
  const session = record(value);
  if (!session) throw new Error("the OAuth session is missing; start the sign-in again");
  const dpopKey = readDpopKey(session.dpopKey);
  const state = firstString(session.state);
  const verifier = firstString(session.verifier);
  const nonce = firstString(session.nonce);
  const clientId = firstString(session.clientId);
  const clientSecret = firstString(session.clientSecret);
  const userAgent = firstString(session.userAgent);
  const redirectUri = firstString(session.redirectUri);
  if (!dpopKey || !state || !verifier || !nonce || !clientId || !clientSecret || !userAgent || !redirectUri) {
    throw new Error("the OAuth session is incomplete; start the sign-in again");
  }
  return { state, verifier, nonce, dpopKey, clientId, clientSecret, userAgent, redirectUri };
}

/** The pasted value is either the bare authorization code or the full callback URL from the browser. */
function authorizationCode(value: string | undefined, state: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) throw new Error("the OAuth callback is missing the authorization code");
  if (!/^https?:\/\//i.test(trimmed)) return trimmed;
  const url = new URL(trimmed);
  if (url.searchParams.get("state") !== state) throw new Error("OAuth state mismatch");
  const error = url.searchParams.get("error");
  if (error === "access_denied") throw new Error("Google sign-in was canceled");
  if (error) throw new Error(`Google sign-in failed: ${error}`);
  const code = url.searchParams.get("code")?.trim();
  if (!code) throw new Error("the OAuth callback is missing the authorization code");
  return code;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}