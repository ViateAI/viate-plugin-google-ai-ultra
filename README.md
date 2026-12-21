# @viateai/plugin-google-ai-ultra

Viate provider for a Google AI Ultra subscription through Google's third-party client pilot (2026-12-09 to
2027-01-09). Provider id: `google-ai-ultra`.

The gateway speaks native Google Interactions (`POST /v1beta/interactions` and `POST /v1beta/interactions:createPerUserQuota`)
as well as OpenAI chat completions and responses. All three target the Gemini Interactions API:
`POST https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota` with the OAuth access token as
a plain `Bearer` token and the stored approved client `User-Agent`.

Native `interactions` requests pass through without OpenAI translation: native `input` steps (including `thought.signature`),
`system_instruction`, `tools`, `generation_config`, SSE event streams, and non-2xx upstream Google errors (including
`Retry-After`) are forwarded as-is. When `store` is omitted, the plugin defaults `store: false`; suffixed model ids such
as `gemini-4-neon-high` split into the base model id and populate `generation_config.thinking_level` when not already set.

For OpenAI chat completions and responses, requests are stateless (`store: false`) and send the whole conversation as typed
steps. `previous_response_id`, conversation state, background responses, and `store: true` are rejected. Send the full input.

## Client parameters

Google approves each Desktop app OAuth client separately and does not let one client use another's. This package ships
none. The administrator enters the approved client id, client secret, and client version string (`User-Agent`, e.g.
`pi/1.9.0`) in the connection form. They are stored with the connection and reused, so signing in again after the
seven-day authorization expires only needs a new Google consent.

## Connection

Authorization-code OAuth with PKCE (S256) and DPoP (RFC 9449). The scope is
`openid email profile https://www.googleapis.com/auth/generative-language.peruserquota`. The sign-in fails, without
touching the stored connection, when Google does not return the plan scope, a refresh token, or a valid ID token.

The plugin listens on `127.0.0.1` at an ephemeral port and path `/oauth2callback`, on the computer running the gateway.
It forwards `code` and `state` to the admin callback, then closes. A pasted callback URL also works: the plugin checks
its `state` and extracts the code. The listener closes after ten minutes otherwise.

Refresh uses the stored DPoP key and the latest `DPoP-Nonce`. Two rejections are retried once each:
`use_dpop_nonce` takes the fresh nonce from the response, and `invalid_dpop_proof` takes the proof time from Google's
`Date` header. `invalid_grant` and `unauthorized_client` mark the connection as needing a new sign-in.

A credential import also works: JSON with `accessToken` (or `access_token`), and optionally `refreshToken`, `dpopKey`,
`dpopNonce`, `clientId`, `clientSecret`, `userAgent`, `email`, `sub`, `expiresAt`, `refreshExpiresAt`.

## Models

The pilot has no model list endpoint, so the catalog is fixed by Google's partner docs:

| Model | Thinking levels |
| --- | --- |
| `gemini-helium` | `minimal`, `low`, `medium`, `high`, `xhigh` |
| `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` |
| `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` |
| `gemini-4-carbon` | `low`, `medium`, `high` |
| `gemini-3.5-flash-lite` | `minimal`, `low`, `medium`, `high` |

A request may select the level with `reasoning_effort` (chat) or `reasoning.effort` (responses), or with a suffixed
model id such as `gemini-4-neon-high`. An id outside the catalog passes through unchanged, because the upstream route
stays open for ids the pilot adds later. Thinking summaries are always requested, so the level produces
`reasoning_content` in chat streams and `response.reasoning_summary_text.delta` events in responses streams.

Input supports text and base64 `image_url` data URLs. Remote image URLs are rejected, because the pilot only accepts
inline data.

The Interactions `generation_config` has no sampling controls. `temperature` and `top_p` are accepted and ignored, and
the thinking level is the only tuning knob the pilot exposes.

## Errors

Upstream failures become OpenAI error bodies with a distinct code:

| Cause | Status | `error.code` |
| --- | --- | --- |
| Per-minute rate limit | 429 | `rate_limit_exceeded` (`Retry-After` passed through) |
| Shared monthly allowance spent | 429 | `monthly_allowance_exhausted` |
| Model outside the plan | 400 | `model_not_on_plan` |
| Expired or revoked sign-in | 401 | `sign_in_required` |
| Missing plan scope | 403 | `insufficient_scope` |
| Client not authorized for the pilot | 403 | `client_not_authorized` |
| Account without an Ultra plan | 403 / 402 | `plan_required` |

There is no quota endpoint and no image generation on this plan, so the plugin implements neither `subscription` nor any
image, audio, embedding, or video capability.

## Install

This package is not published to npm. Clone the repository, compile it, and install that directory. `viate.entry` is
`dist/index.js`, and `dist/` is not in git. The installer runs with `ignore-scripts=true`, so it will not compile the
package for you.

Node.js >= 24. pnpm 12.16.1, pinned by `packageManager`.

```bash
git clone https://github.com/ViateAI/viate-plugin-google-ai-ultra.git
cd viate-plugin-google-ai-ultra
pnpm install
pnpm build
viate plugin add "$PWD"
```

`$PWD` is passed to `pnpm add` by the `viate` process. From the admin plugin source field, use the same directory as an
absolute path that process can read.

`@viateai/sdk` is a peer of `^2.0.0`; the gateway removes it at install and loads its own copy. `plugin add` stages a
pending workspace. Restart the gateway to load it.

To install a newer checkout, pull, run `pnpm install` and `pnpm build` again, then `viate plugin add "$PWD"` again, and
restart.