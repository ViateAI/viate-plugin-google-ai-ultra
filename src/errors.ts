import type { HttpExchange } from "@viateai/sdk";

const UPGRADE_URL = "https://ai.dev/ultra";
const GUIDE_URL = "https://ai.dev/connect";
/** Google sends a short default `Retry-After` when it has no reset time; only longer values are a reset. */
const MIN_RESET_SECONDS = 300;
/** Google's allowance text, e.g. "You've reached your monthly Google AI Ultra allowance in third-party apps." */
const ALLOWANCE_MESSAGE = /reached (?:your monthly|today's) .*?(?:allowance|limit)/i;
const SIGN_IN_AGAIN = "Your Google AI Ultra sign-in is no longer valid. Sign in again in Viate.";

export type FailureType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "rate_limit_error"
  | "api_error";

export type UpstreamFailure = {
  status: number;
  type: FailureType;
  code: string;
  message: string;
  retryAfter?: string;
};

type ErrorBody = {
  message: string;
  reason?: string;
  /** The `QuotaFailure` violation: the allowance one when present, else the first. */
  quota?: { allowance: boolean; limit?: number };
};

type RateLimit =
  | { kind: "per-minute" }
  | { kind: "not-on-plan" }
  | { kind: "allowance"; explained: boolean; resetSeconds: number | undefined };

/**
 * Classify a non-2xx Interactions response. Bodies come in three shapes: a JSON object, a JSON array of
 * `google.rpc.Status` objects (401 and gateway 403s), and an SSE `event: error` frame. The message keeps Google's own
 * text and adds what to do only where Google's text does not say it.
 */
export function classifyUpstreamFailure(input: {
  status: number;
  headers: Headers;
  body: string;
  modelId: string;
}): UpstreamFailure {
  const { status, headers, modelId } = input;
  const error = parseErrorBody(input.body);
  const message = (hint: string | undefined): string => [error.message, hint].filter(Boolean).join(" ");
  if (status === 429) {
    const limit = classifyRateLimit(error, headers);
    if (limit.kind === "not-on-plan") {
      return { status: 400, type: "invalid_request_error", code: "model_not_on_plan", message: notOnPlan(modelId) };
    }
    if (limit.kind === "allowance") {
      const resetsIn = limit.resetSeconds === undefined ? undefined : formatDuration(limit.resetSeconds);
      const hint = limit.explained
        ? [resetsIn && `Resets in ${resetsIn}.`, `Learn more: ${GUIDE_URL}`].filter(Boolean).join(" ")
        : `Monthly Google AI Ultra allowance reached${resetsIn ? ` (resets in ${resetsIn})` : ""}. Use a Gemini API key until then. Learn more: ${GUIDE_URL}`;
      return {
        status: 429,
        type: "rate_limit_error",
        code: "monthly_allowance_exhausted",
        message: message(hint),
        ...retryAfter(headers),
      };
    }
    return {
      status: 429,
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: message(undefined),
      ...retryAfter(headers),
    };
  }
  if (status === 401) {
    return { status: 401, type: "authentication_error", code: "sign_in_required", message: SIGN_IN_AGAIN };
  }
  if (status === 403) {
    if (error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" || /insufficient authentication scopes/i.test(error.message)) {
      return {
        status: 403,
        type: "permission_error",
        code: "insufficient_scope",
        message: message("Sign in again and approve the Google AI Ultra plan permissions."),
      };
    }
    if (error.reason === "SERVICE_DISABLED" || /oauth client is not authorized/i.test(error.message)) {
      return {
        status: 403,
        type: "permission_error",
        code: "client_not_authorized",
        message: message("The Google AI Ultra pilot is not available for this OAuth client."),
      };
    }
    return {
      status: 403,
      type: "permission_error",
      code: "plan_required",
      message: message(
        `Your Google account does not have an eligible Google AI Ultra plan. Upgrade at ${UPGRADE_URL}, or use a Gemini API key.`,
      ),
    };
  }
  if (status === 402) {
    return {
      status: 402,
      type: "permission_error",
      code: "plan_required",
      message: message(`Your Google account does not have an eligible Google AI Ultra plan. Upgrade at ${UPGRADE_URL}.`),
    };
  }
  if (status === 400) {
    const outsidePlan = /not supported for per-user quota|(?:isn't|aren't) supported for this request/i.test(error.message);
    return outsidePlan
      ? { status: 400, type: "invalid_request_error", code: "model_not_on_plan", message: message(notOnPlan(modelId)) }
      : { status: 400, type: "invalid_request_error", code: "invalid_request", message: message(undefined) };
  }
  return {
    status,
    type: "api_error",
    code: "upstream_error",
    message: message(`Google AI Ultra request failed (${status}).`),
  };
}

/** An OpenAI error body, with `retry-after` kept for callers that respect it. */
export function failureExchange(failure: UpstreamFailure): HttpExchange {
  const body = {
    error: {
      message: failure.message,
      type: failure.type,
      code: failure.code,
    },
  };
  return {
    status: failure.status,
    headers: {
      "content-type": "application/json",
      ...(failure.retryAfter ? { "retry-after": failure.retryAfter } : {}),
    },
    body: new Response(JSON.stringify(body)).body,
  };
}

function classifyRateLimit(error: ErrorBody, headers: Headers): RateLimit {
  const retryAfterSeconds = Number(headers.get("retry-after") ?? NaN);
  const wait = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0 ? retryAfterSeconds : undefined;
  const allowanceMessage = ALLOWANCE_MESSAGE.test(error.message);
  const sanitized =
    /rate limit exceeded(?: for model \S+)? \((?:limit: (\d+) )?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i.exec(
      error.message,
    );
  // A tier-upgrade text with no retry time is Google's zero-limit answer for a model outside the plan.
  const upgradeOnly =
    error.message.includes("Please upgrade your tier") &&
    !error.message.includes("Please retry in") &&
    wait === undefined;
  if (sanitized?.[1] === "0" || (!allowanceMessage && (error.quota?.limit === 0 || upgradeOnly))) {
    return { kind: "not-on-plan" };
  }
  if (allowanceMessage || sanitized || error.quota?.allowance || (wait !== undefined && wait >= MIN_RESET_SECONDS)) {
    return {
      kind: "allowance",
      explained: allowanceMessage,
      resetSeconds: wait !== undefined && wait >= MIN_RESET_SECONDS ? wait : undefined,
    };
  }
  return { kind: "per-minute" };
}

function retryAfter(headers: Headers): { retryAfter?: string } {
  const value = headers.get("retry-after");
  return value ? { retryAfter: value } : {};
}

function notOnPlan(modelId: string): string {
  return `${modelId} is not available on the Google AI Ultra plan. Choose another model.`;
}

/** "12d 4h", "5h 18m" or "7m" for a number of seconds, rounded up to whole minutes. */
function formatDuration(seconds: number): string {
  const totalMinutes = Math.ceil(seconds / 60);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Read message, `ErrorInfo.reason` and the quota violation from any of the three body shapes. */
function parseErrorBody(body: string): ErrorBody {
  const trimmed = body.trim();
  if (!trimmed) return { message: "" };
  const json = /^[[{]/.test(trimmed)
    ? trimmed
    : trimmed.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(json ?? "");
  } catch {
    return { message: trimmed };
  }
  const first: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  const error = objectValue(objectValue(first)?.error);
  if (typeof error?.message !== "string") return { message: trimmed };
  const details = Array.isArray(error.details) ? error.details : [];
  const detail = (suffix: string): Record<string, unknown> | undefined => {
    for (const entry of details) {
      const record = objectValue(entry);
      if (record && String(record["@type"]).endsWith(suffix)) return record;
    }
    return undefined;
  };
  const reason = detail("google.rpc.ErrorInfo")?.reason;
  const violations = detail("google.rpc.QuotaFailure")?.violations;
  const list = Array.isArray(violations)
    ? violations.map(objectValue).filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const isAllowance = (entry: Record<string, unknown>): boolean =>
    typeof entry.quotaId === "string" && /Month|Per30Days|Week|PerDay/.test(entry.quotaId);
  const violation = list.find(isAllowance) ?? list[0];
  const quotaValue = typeof violation?.quotaValue === "number" ? violation.quotaValue : Number(violation?.quotaValue);
  return {
    message: error.message,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(violation
      ? { quota: { allowance: isAllowance(violation), ...(Number.isFinite(quotaValue) ? { limit: quotaValue } : {}) } }
      : {}),
  };
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}