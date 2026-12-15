import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  closeUltraLoopback,
  createDpopKey,
  createDpopProof,
  exchangeAuthorizationCode,
  generatePkce,
  listenForCallback,
  QUOTA_SCOPE,
  refreshTokens,
  sha256Base64url,
  TokenRequestError,
  TOKEN_URL,
} from "./oauth.js";

const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await closeUltraLoopback();
});

describe("DPoP and PKCE", () => {
  it("signs a raw P-256 proof with the public key only in the header", async () => {
    const key = await createDpopKey();
    const proof = await createDpopProof(key, { jti: "jti-1", nonce: "n-1" });
    const [header, payload, signature] = proof.split(".");
    const headerJson = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as Record<string, unknown>;
    assert.deepEqual(headerJson, {
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: "EC", crv: "P-256", x: key.x, y: key.y },
    });
    assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), {
      jti: "jti-1",
      htm: "POST",
      htu: TOKEN_URL,
      iat: JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).iat,
      nonce: "n-1",
    });
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: key.x, y: key.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      Buffer.from(signature, "base64url"),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    assert.equal(valid, true);
    assert.equal(Buffer.from(signature, "base64url").byteLength, 64);
  });

  it("derives a PKCE S256 challenge", async () => {
    const pkce = await generatePkce();
    assert.equal(pkce.challenge, await sha256Base64url(pkce.verifier));
    assert.ok(pkce.verifier.length >= 43);
  });
});

describe("authorization code exchange", () => {
  const key = createDpopKey();

  async function codeInput(overrides: Record<string, unknown> = {}) {
    return {
      clientId: "client-1",
      clientSecret: "secret-1",
      code: "code-1",
      redirectUri: "http://127.0.0.1:4321/oauth2callback",
      verifier: "verifier-1",
      nonce: "nonce-1",
      dpopKey: await key,
      signal: AbortSignal.timeout(5_000),
      ...overrides,
    };
  }

  it("stores tokens, account, and client configuration after checking scope and ID token", async () => {
    let request: { headers: Headers; body: string } | undefined;
    globalThis.fetch = async (input, init) => {
      request = { headers: new Headers(init?.headers), body: String(init?.body) };
      const idToken = `x.${Buffer.from(JSON.stringify({
        iss: "https://accounts.google.com",
        aud: "client-1",
        nonce: "nonce-1",
        exp: Math.floor(Date.now() / 1000) + 600,
        sub: "sub-1",
        email: "user@example.com",
      })).toString("base64url")}.y`;
      return Response.json({
        access_token: "access-1",
        refresh_token: "refresh-1",
        expires_in: 3599,
        scope: `openid email ${QUOTA_SCOPE}`,
        id_token: idToken,
      });
    };
    const result = await exchangeAuthorizationCode(await codeInput());
    assert.equal(result.accessToken, "access-1");
    assert.equal(result.refreshToken, "refresh-1");
    assert.equal(result.email, "user@example.com");
    assert.equal(result.sub, "sub-1");
    assert.ok(request);
    assert.equal(request.headers.get("dpop")?.split(".").length, 3);
    const payload = JSON.parse(Buffer.from(request.headers.get("dpop")!.split(".")[1], "base64url").toString("utf8"));
    assert.equal(payload.jti, await sha256Base64url("code-1"));
    const form = new URLSearchParams(request.body);
    assert.equal(form.get("code_verifier"), "verifier-1");
    assert.equal(form.get("redirect_uri"), "http://127.0.0.1:4321/oauth2callback");
  });

  it("fails loudly without the plan scope or a refresh token", async () => {
    globalThis.fetch = async () => Response.json({
      access_token: "access-1",
      refresh_token: "refresh-1",
      scope: "openid email",
      expires_in: 3599,
    });
    await assert.rejects(async () => exchangeAuthorizationCode(await codeInput()), /did not grant the Google AI Ultra plan scope/);

    globalThis.fetch = async () => Response.json({
      access_token: "access-1",
      scope: `openid email ${QUOTA_SCOPE}`,
      expires_in: 3599,
    });
    await assert.rejects(async () => exchangeAuthorizationCode(await codeInput()), /Google sign-in failed/);
  });
});

describe("refresh", () => {
  const key = createDpopKey();

  async function refreshInput() {
    return {
      clientId: "client-1",
      clientSecret: "secret-1",
      refreshToken: "refresh-1",
      dpopKey: await key,
      signal: AbortSignal.timeout(5_000),
    };
  }

  it("retries with the nonce Google hands back", async () => {
    const proofs: Array<Record<string, unknown>> = [];
    let calls = 0;
    globalThis.fetch = async (_input, init) => {
      const dpop = new Headers(init?.headers).get("dpop") ?? "";
      proofs.push(JSON.parse(Buffer.from(dpop.split(".")[1], "base64url").toString("utf8")));
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "use_dpop_nonce" }), {
          status: 400,
          headers: { "dpop-nonce": "fresh-nonce" },
        });
      }
      return Response.json({ access_token: "access-2", expires_in: 3599 });
    };
    const result = await refreshTokens(await refreshInput());
    assert.equal(result.accessToken, "access-2");
    assert.equal(result.dpopNonce, "fresh-nonce");
    assert.equal(calls, 2);
    assert.equal(proofs[0].nonce, undefined);
    assert.equal(proofs[1].nonce, "fresh-nonce");
    assert.notEqual(proofs[0].jti, proofs[1].jti);
  });

  it("retries with the server clock when the proof time is rejected", async () => {
    const serverTime = Math.floor(Date.now() / 1000) - 3_600;
    let calls = 0;
    const times: unknown[] = [];
    globalThis.fetch = async (_input, init) => {
      const dpop = new Headers(init?.headers).get("dpop") ?? "";
      times.push(JSON.parse(Buffer.from(dpop.split(".")[1], "base64url").toString("utf8")).iat);
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "invalid_dpop_proof" }), {
          status: 400,
          headers: { date: new Date(serverTime * 1000).toUTCString() },
        });
      }
      return Response.json({ access_token: "access-2", expires_in: 3599 });
    };
    await refreshTokens(await refreshInput());
    assert.equal(calls, 2);
    assert.notEqual(times[0], serverTime);
    assert.equal(times[1], serverTime);
  });

  it("reports a final grant failure with Google's code", async () => {
    globalThis.fetch = async () => Response.json({ error: "invalid_grant", error_description: "expired" }, { status: 400 });
    await assert.rejects(async () => refreshTokens(await refreshInput()), (error: unknown) => {
      assert.ok(error instanceof TokenRequestError);
      assert.equal(error.code, "invalid_grant");
      return true;
    });
  });
});

describe("loopback callback", () => {
  it("forwards code and state to the admin callback, then stops listening", async () => {
    const callbackUrl = "http://127.0.0.1:9/api/admin/oauth/callback?state=abc";
    const { redirectUri } = await listenForCallback(callbackUrl, "abc");
    assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);
    const response = await fetch(`${redirectUri}?code=the-code&state=abc`, { redirect: "manual" });
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get("location") ?? "");
    assert.equal(location.pathname, "/api/admin/oauth/callback");
    assert.equal(location.searchParams.get("code"), "the-code");
    assert.equal(location.searchParams.get("state"), "abc");
    await response.body?.cancel();
    await assert.rejects(() => fetch(`${redirectUri}?code=again&state=abc`));
  });

  it("rejects a callback whose state does not match", async () => {
    const { redirectUri } = await listenForCallback("http://127.0.0.1:9/callback?state=abc", "abc");
    const response = await fetch(`${redirectUri}?code=the-code&state=other`, { redirect: "manual" });
    assert.equal(response.status, 400);
    await response.text();
  });
});