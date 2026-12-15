import type { CredentialsWrite } from "@viateai/sdk";
import type { DpopKey } from "./oauth.js";

export type UltraCredentials = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  refreshExpiresAt?: string;
  dpopKey?: DpopKey;
  dpopNonce?: string;
  clientId?: string;
  clientSecret?: string;
  userAgent?: string;
  email?: string;
  sub?: string;
};

/**
 * Credentials as stored in the connection. A pasted JSON document is accepted as the single `json` field the admin
 * form renders, and the same document's camelCase or snake_case keys are accepted directly by `normalizeCredentials`.
 */
export function normalizeCredentials(input: unknown): CredentialsWrite {
  const record = inputRecord(input);
  const accessToken = firstString(record.accessToken, record.access_token, record.token);
  if (!accessToken) throw new Error("accessToken is required");
  const dpopKey = readDpopKey(record.dpopKey ?? record.dpop_key);
  const userAgent = firstString(record.userAgent, record.user_agent);
  if (userAgent) assertUserAgent(userAgent);
  const credentials: UltraCredentials = {
    accessToken,
    ...optional("refreshToken", firstString(record.refreshToken, record.refresh_token, record.refresh)),
    ...optional("expiresAt", expiryValue(record)),
    ...optional("refreshExpiresAt", firstString(record.refreshExpiresAt, record.refresh_expires_at)),
    ...(dpopKey ? { dpopKey } : {}),
    ...optional("dpopNonce", firstString(record.dpopNonce, record.dpop_nonce)),
    ...optional("clientId", firstString(record.clientId, record.client_id)),
    ...optional("clientSecret", firstString(record.clientSecret, record.client_secret)),
    ...(userAgent ? { userAgent } : {}),
    ...optional("email", firstString(record.email)),
    ...optional("sub", firstString(record.sub)),
  };
  return {
    credentials,
    displayLabel: credentials.email ?? (credentials.sub ? `Google AI Ultra …${credentials.sub.slice(-6)}` : "Google AI Ultra account"),
  };
}

export function readCredentials(input: unknown): UltraCredentials {
  const record = inputRecord(input);
  const accessToken = firstString(record.accessToken, record.access_token, record.token);
  if (!accessToken) {
    throw Object.assign(new Error("Google AI Ultra credentials are missing; sign in again"), { statusCode: 401 });
  }
  const dpopKey = readDpopKey(record.dpopKey ?? record.dpop_key);
  return {
    accessToken,
    ...optional("refreshToken", firstString(record.refreshToken, record.refresh_token, record.refresh)),
    ...optional("expiresAt", expiryValue(record)),
    ...optional("refreshExpiresAt", firstString(record.refreshExpiresAt, record.refresh_expires_at)),
    ...(dpopKey ? { dpopKey } : {}),
    ...optional("dpopNonce", firstString(record.dpopNonce, record.dpop_nonce)),
    ...optional("clientId", firstString(record.clientId, record.client_id)),
    ...optional("clientSecret", firstString(record.clientSecret, record.client_secret)),
    ...optional("userAgent", firstString(record.userAgent, record.user_agent)),
    ...optional("email", firstString(record.email)),
    ...optional("sub", firstString(record.sub)),
  };
}

/** A client version sent as `User-Agent`; a value with line breaks or control characters is rejected. */
export function assertUserAgent(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("userAgent must be a single header value without control characters");
  }
  return trimmed;
}

export function readDpopKey(value: unknown): DpopKey | undefined {
  const record = objectValue(value);
  if (!record) return undefined;
  const { kty, crv, x, y, d } = record;
  if (typeof x !== "string" || typeof y !== "string" || typeof d !== "string" || !x || !y || !d) return undefined;
  return { kty: "EC", crv: "P-256", x, y, d };
}

export function expiresAtMs(credentials: UltraCredentials): number | undefined {
  if (!credentials.expiresAt) return undefined;
  const parsed = Date.parse(credentials.expiresAt);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function inputRecord(input: unknown): Record<string, unknown> {
  if (typeof input === "string") {
    const parsed: unknown = JSON.parse(input);
    const record = objectValue(parsed);
    if (!record) throw new Error("credentials must be a JSON object");
    return record;
  }
  const record = objectValue(input);
  if (!record) throw new Error("credentials must be an object");
  const json = record.json;
  if (typeof json === "string" && json.trim()) {
    const parsed: unknown = JSON.parse(json);
    const inner = objectValue(parsed);
    if (!inner) throw new Error("credentials must be a JSON object");
    return inner;
  }
  return record;
}

function expiryValue(record: Record<string, unknown>): string | undefined {
  const explicit = firstString(record.expiresAt, record.expires_at, record.expires);
  if (explicit) {
    const parsed = Date.parse(explicit);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    const seconds = Number(explicit);
    if (Number.isFinite(seconds) && seconds > 0) return new Date(seconds * 1000).toISOString();
  }
  const expiresIn = numberValue(record.expires_in ?? record.expiresIn);
  if (expiresIn !== undefined && expiresIn > 0) return new Date(Date.now() + expiresIn * 1000).toISOString();
  return undefined;
}

function optional<K extends keyof UltraCredentials>(
  key: K,
  value: UltraCredentials[K] | undefined,
): Pick<UltraCredentials, K> | Record<string, never> {
  return value === undefined || value === "" ? {} : { [key]: value } as Pick<UltraCredentials, K>;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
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

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}