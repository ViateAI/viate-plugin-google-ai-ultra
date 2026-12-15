import { createServer, type Server } from "node:http";

export const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
export const SCOPES = `openid email profile ${QUOTA_SCOPE}`;

const CALLBACK_PATH = "/oauth2callback";
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 30_000;
/** Google's clock is used when ours is too far ahead for a valid DPoP proof. */
const MIN_RESET_SECONDS = 300;

const encoder = new TextEncoder();

/**
 * P-256 private key as stored in the connection. The DPoP header carries only the public fields: WebCrypto also
 * exports `ext` and `key_ops`, which Google rejects.
 */
export type DpopKey = {
  kty: "EC";
  crv: "P-256";
  x: string;
  y: string;
  d: string;
};

export type TokenResult = {
  status: number;
  body: Record<string, unknown>;
  /** `DPoP-Nonce` from the response, if Google sent one. */
  nonce?: string;
  /** Google's clock in Unix seconds, from the `Date` header. */
  serverTime?: number;
};

export type RefreshedTokens = {
  accessToken: string;
  expiresAt: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
  dpopNonce?: string;
};

export class TokenRequestError extends Error {
  readonly status: number;
  /** Google's `error` code, e.g. `invalid_grant` or `use_dpop_nonce`. */
  readonly code: string | undefined;

  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.name = "TokenRequestError";
    this.status = status;
    this.code = code;
  }
}

export function base64url(bytes: Uint8Array | ArrayBuffer): string {
  return Buffer.from(new Uint8Array(bytes)).toString("base64url");
}

export function randomToken(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function sha256Base64url(value: string): Promise<string> {
  return base64url(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export async function createDpopKey(): Promise<DpopKey> {
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey("jwk", privateKey);
  if (kty !== "EC" || crv !== "P-256" || !x || !y || !d) {
    throw new Error("failed to export the DPoP key");
  }
  return { kty: "EC", crv: "P-256", x, y, d };
}

export async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(48);
  return { verifier, challenge: await sha256Base64url(verifier) };
}

/**
 * Sign a DPoP proof (RFC 9449) for the token endpoint. WebCrypto ECDSA signatures are the raw 64-byte `R||S` form
 * Google requires; a DER signature is rejected.
 */
export async function createDpopProof(
  key: DpopKey,
  claims: { jti: string; nonce?: string; iat?: number },
): Promise<string> {
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty: key.kty, crv: key.crv, x: key.x, y: key.y } };
  const { jti, nonce, iat = Math.floor(Date.now() / 1000) } = claims;
  const payload = { jti, htm: "POST", htu: TOKEN_URL, iat, ...(nonce ? { nonce } : {}) };
  const input = `${base64url(encoder.encode(JSON.stringify(header)))}.${base64url(encoder.encode(JSON.stringify(payload)))}`;
  const signingKey = await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(input));
  return `${input}.${base64url(signature)}`;
}

export async function postToken(
  params: Record<string, string>,
  dpop: string,
  signal: AbortSignal,
): Promise<TokenResult> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", DPoP: dpop },
    body: new URLSearchParams(params),
    signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
  });
  const text = await response.text();
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { error: `HTTP ${response.status}`, error_description: text };
  } catch {
    body = { error: `HTTP ${response.status}`, error_description: text };
  }
  const nonce = response.headers.get("dpop-nonce") ?? undefined;
  const serverTime = Date.parse(response.headers.get("date") ?? "");
  return {
    status: response.status,
    body,
    ...(nonce ? { nonce } : {}),
    ...(Number.isNaN(serverTime) ? {} : { serverTime: Math.floor(serverTime / 1000) }),
  };
}

export type AuthorizationCodeInput = {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  verifier: string;
  nonce: string;
  dpopKey: DpopKey;
  signal: AbortSignal;
};

export type AuthorizationCodeResult = {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt?: string;
  email?: string;
  sub?: string;
};

/** Exchange the authorization code. Google burns the code on the first attempt, so the `jti` is the code's hash. */
export async function exchangeAuthorizationCode(input: AuthorizationCodeInput): Promise<AuthorizationCodeResult> {
  const proof = await createDpopProof(input.dpopKey, { jti: await sha256Base64url(input.code) });
  const result = await postToken({
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  }, proof, input.signal);
  const accessToken = stringValue(result.body.access_token);
  const refreshToken = stringValue(result.body.refresh_token);
  if (result.status !== 200 || !accessToken || !refreshToken) {
    throw tokenFailure("Google sign-in failed", result);
  }
  const scope = stringValue(result.body.scope) ?? "";
  if (!scope.split(" ").includes(QUOTA_SCOPE)) {
    throw new Error("Google did not grant the Google AI Ultra plan scope; sign in again and approve all permissions");
  }
  const claims = readIdToken(stringValue(result.body.id_token), input.nonce, input.clientId);
  const refreshExpiresIn = numberValue(result.body.refresh_token_expires_in);
  return {
    accessToken,
    refreshToken,
    expiresAt: expiry(result.body.expires_in),
    ...(refreshExpiresIn === undefined ? {} : { refreshExpiresAt: new Date(Date.now() + refreshExpiresIn * 1000).toISOString() }),
    ...(claims.email ? { email: claims.email } : {}),
    ...(claims.sub ? { sub: claims.sub } : {}),
  };
}

export type RefreshInput = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  dpopKey: DpopKey;
  dpopNonce?: string;
  signal: AbortSignal;
};

/**
 * Refresh the access token. Two rejections are fixed by one retry each: a stale nonce (`use_dpop_nonce`) takes the
 * fresh nonce from the response, and a clock ahead of Google's (`invalid_dpop_proof`) takes `iat` from its `Date`.
 */
export async function refreshTokens(input: RefreshInput): Promise<RefreshedTokens> {
  const proof: { nonce?: string; iat?: number } = input.dpopNonce ? { nonce: input.dpopNonce } : {};
  const request = async (): Promise<TokenResult> => {
    const dpop = await createDpopProof(input.dpopKey, { jti: randomToken(24), ...proof });
    return postToken({
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      client_id: input.clientId,
      client_secret: input.clientSecret,
    }, dpop, input.signal);
  };
  let result = await request();
  for (let retry = 0; retry < 2; retry += 1) {
    if (result.body.error === "use_dpop_nonce" && result.nonce && proof.nonce !== result.nonce) {
      proof.nonce = result.nonce;
    } else if (result.body.error === "invalid_dpop_proof" && proof.iat === undefined && result.serverTime !== undefined) {
      proof.iat = result.serverTime;
    } else {
      break;
    }
    result = await request();
  }
  const accessToken = stringValue(result.body.access_token);
  if (result.status !== 200 || !accessToken) {
    throw tokenFailure("Google token refresh failed", result);
  }
  const refreshExpiresIn = numberValue(result.body.refresh_token_expires_in);
  const nextRefresh = stringValue(result.body.refresh_token);
  const nonce = result.nonce ?? proof.nonce;
  return {
    accessToken,
    expiresAt: expiry(result.body.expires_in),
    ...(nextRefresh ? { refreshToken: nextRefresh } : {}),
    ...(refreshExpiresIn === undefined ? {} : { refreshExpiresAt: new Date(Date.now() + refreshExpiresIn * 1000).toISOString() }),
    ...(nonce ? { dpopNonce: nonce } : {}),
  };
}

function tokenFailure(prefix: string, result: TokenResult): TokenRequestError {
  const code = stringValue(result.body.error);
  const description = stringValue(result.body.error_description);
  return new TokenRequestError(
    [prefix, `${result.status}`, code, description].filter(Boolean).join(": ").replace(": ", " "),
    result.status,
    code,
  );
}

function expiry(expiresIn: unknown): string {
  const seconds = numberValue(expiresIn) ?? 3599;
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/** The ID token comes straight from Google over TLS, so claims are read without checking the signature. */
function readIdToken(idToken: string | undefined, nonce: string, clientId: string): { sub?: string; email?: string } {
  if (!idToken) throw new Error("Google sign-in returned no ID token");
  const segment = idToken.split(".")[1] ?? "";
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Google sign-in returned an unreadable ID token");
  }
  const issuer = stringValue(claims.iss);
  const expires = numberValue(claims.exp) ?? 0;
  const valid =
    (issuer === "https://accounts.google.com" || issuer === "accounts.google.com") &&
    claims.aud === clientId &&
    claims.nonce === nonce &&
    expires * 1000 > Date.now() - 60_000;
  if (!valid) throw new Error("Google sign-in returned an ID token that failed validation");
  return { sub: stringValue(claims.sub), email: stringValue(claims.email) };
}

export type Loopback = { redirectUri: string };

let active: { server: Server; close: () => Promise<void> } | undefined;

/**
 * Listen on loopback for Google's redirect, then forward `code` and `state` to the admin callback. Desktop app
 * clients accept any port. Only one sign-in listens at a time; a new one replaces the previous listener.
 */
export async function listenForCallback(callbackUrl: string, state: string): Promise<Loopback> {
  await closeUltraLoopback();
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${CALLBACK_HOST}`);
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error");
    const returned = url.searchParams.get("state");
    if (returned !== state) {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("sign-in state mismatch");
      void closeUltraLoopback();
      return;
    }
    const target = new URL(callbackUrl);
    if (code) target.searchParams.set("code", code);
    if (error) target.searchParams.set("error", error);
    target.searchParams.set("state", state);
    response.writeHead(302, { location: target.toString() }).end();
    void closeUltraLoopback();
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, CALLBACK_HOST, () => {
    server.off("error", listening.reject);
    listening.resolve();
  });
  await listening.promise;
  const timer = setTimeout(() => void closeUltraLoopback(), CALLBACK_TIMEOUT_MS);
  timer.unref();
  const close = async (): Promise<void> => {
    clearTimeout(timer);
    if (active?.server !== server) return;
    active = undefined;
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    server.closeAllConnections();
    await closed.promise;
  };
  active = { server, close };
  const address = server.address();
  if (!address || typeof address === "string") {
    await close();
    throw new Error("failed to start the local OAuth callback listener");
  }
  return { redirectUri: `http://${CALLBACK_HOST}:${address.port}${CALLBACK_PATH}` };
}

export async function closeUltraLoopback(): Promise<void> {
  const current = active;
  if (current) await current.close();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}