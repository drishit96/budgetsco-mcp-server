import type { AddressInfo } from "node:net";

import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHttpApp, createHttpServer, extractBearerToken } from "./http.js";
import {
  ACCESS_TOKEN_PREFIX,
  AUTH_CODE_PREFIX,
  CLIENT_ID_PREFIX,
  REFRESH_TOKEN_PREFIX,
} from "./oauth.js";
import {
  BUDGETSCO_API_BASE_URL,
  BUDGETSCO_APP_BASE_URL,
  BUDGETSCO_APP_URL,
  BUDGETSCO_TOKENS_SETTINGS_URL,
} from "./utils/urls.js";

function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { challenge, verifier };
}

function extractHiddenInput(html: string, name: string): string {
  const regex = new RegExp(`name="${name}" value="([^"]*)"`);
  const match = regex.exec(html);
  if (!match) {
    throw new Error(`Missing hidden input "${name}" in HTML`);
  }
  return match[1]
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

describe("http server", () => {
  let baseUrl: string;
  let port: number;
  let server: ReturnType<typeof createHttpServer>;

  beforeEach(async () => {
    let app: ReturnType<typeof createHttpApp>;
    server = createServer((req, res) => {
      try {
        new URL(req.url ?? "/", "http://localhost");
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid request URL" }));
        return;
      }
      app(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address() as AddressInfo;
        port = address.port;
        baseUrl = `http://127.0.0.1:${port}`;
        app = createHttpApp({
          jweSecret: "http-test-jwe-secret",
          port,
          publicUrl: baseUrl,
        });
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  });

  describe("extractBearerToken", () => {
    it("extracts valid bearer token", () => {
      expect(extractBearerToken("Bearer my-token")).toBe("my-token");
      expect(extractBearerToken("bearer  spaced-token ")).toBe("spaced-token");
    });

    it("returns null for missing or malformed headers", () => {
      expect(extractBearerToken(undefined)).toBeNull();
      expect(extractBearerToken("")).toBeNull();
      expect(extractBearerToken("Basic abc123")).toBeNull();
      expect(extractBearerToken("Bearer   ")).toBeNull();
    });
  });

  it("returns 200 on GET /health", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("returns 404 on unknown routes and 400 on malformed JSON bodies", async () => {
    const response = await fetch(`${baseUrl}/unknown`);
    expect(response.status).toBe(404);

    const badEncodingRes = await fetch(`${baseUrl}/%E0%A4%A`);
    expect(badEncodingRes.status).toBe(404);

    const badJsonRes = await fetch(`${baseUrl}/register`, {
      body: "{bad-json",
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.json()).toEqual({ error: "Invalid request body" });
  });

  it("returns 400 on malformed request URL via createHttpServer", async () => {
    const standalone = createHttpServer({ jweSecret: "standalone-secret" });
    await new Promise<void>((resolve) => {
      standalone.listen(0, "127.0.0.1", () => resolve());
    });
    const standalonePort = (standalone.address() as AddressInfo).port;

    try {
      const response = await new Promise<{ body: string; statusCode?: number }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              method: "GET",
              path: "http://[::1",
              port: standalonePort,
            },
            (res) => {
              let body = "";
              res.setEncoding("utf8");
              res.on("data", (chunk) => {
                body += chunk;
              });
              res.on("end", () => {
                resolve({ body, statusCode: res.statusCode });
              });
            },
          );
          req.on("error", reject);
          req.end();
        },
      );

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toEqual({
        error: "Invalid request URL",
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        standalone.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("returns 204 with CORS headers on OPTIONS /mcp", async () => {
    const response = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toBe(
      "POST, OPTIONS",
    );
    expect(response.headers.get("access-control-allow-headers")).toContain(
      "Authorization",
    );
    expect(response.headers.get("access-control-expose-headers")).toContain(
      "WWW-Authenticate",
    );
  });

  it.each(["GET", "DELETE"])(
    "returns 405 with Allow: POST and CORS headers on %s /mcp",
    async (method) => {
      const response = await fetch(`${baseUrl}/mcp`, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(response.headers.get("access-control-allow-methods")).toBe(
        "POST, OPTIONS",
      );
      expect(await response.json()).toEqual({ error: "Method not allowed" });
    },
  );

  it("returns 401 with resource_metadata on /mcp without Authorization header", async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      method: "POST",
    });

    expect(response.status).toBe(401);
    const wwwAuth = response.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("returns 401 for tampered OAuth JWE token on /mcp", async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${ACCESS_TOKEN_PREFIX}tampered`,
        "Content-Type": "application/json",
      },
      method: "POST",
    });

    expect(response.status).toBe(401);
  });

  it("serves Budgetsco logo, landing page with security headers, and favicon assets with CORS", async () => {
    const landingRes = await fetch(`${baseUrl}/`);
    expect(landingRes.status).toBe(200);
    expect(landingRes.headers.get("x-frame-options")).toBe("DENY");
    expect(landingRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(landingRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(landingRes.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    const landingHtml = await landingRes.text();
    expect(landingHtml).toContain("Budgetsco MCP Server");
    expect(landingHtml).toContain(`${baseUrl}/icons/budgetsco_512x512_v1.png`);

    const faviconRes = await fetch(`${baseUrl}/favicon.ico`);
    expect(faviconRes.status).toBe(200);
    expect(faviconRes.headers.get("content-type")).toContain("image/");
    expect(faviconRes.headers.get("access-control-allow-origin")).toBe("*");

    for (const path of [
      "/apple-touch-icon.png",
      "/favicon.png",
      "/logo.png",
      "/icons/budgetsco_192x192_v1.png",
    ]) {
      const iconRes = await fetch(`${baseUrl}${path}`);
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe("image/png");
      expect(iconRes.headers.get("access-control-allow-origin")).toBe("*");
    }
  });

  it("handles MCP initialize and tools/list with Bearer token (including extra spaces)", async () => {
    const initResponse = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
          protocolVersion: "2025-03-26",
        },
      }),
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "bearer  test-pat ",
        "Content-Type": "application/json",
      },
      method: "POST",
    });

    expect(initResponse.status).toBe(200);
    expect(initResponse.headers.get("ratelimit-limit")).toBe("120");
    const initText = await initResponse.text();
    expect(initText).toContain("Budgetsco MCP Server");
    expect(initText).toContain(`${baseUrl}/icons/budgetsco_192x192_v1.png`);
    expect(initText).toContain(BUDGETSCO_APP_BASE_URL);

    const toolsResponse = await fetch(`${baseUrl}/mcp`, {
      body: JSON.stringify({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/list",
      }),
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer test-pat",
        "Content-Type": "application/json",
      },
      method: "POST",
    });

    expect(toolsResponse.status).toBe(200);
    const toolsText = await toolsResponse.text();
    expect(toolsText).toContain("getTransactions");
  });

  const stubUpstreamFetch = (upstreamFetch: typeof fetch) => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      (
        input: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.startsWith(baseUrl)) {
          return realFetch(input, init);
        }
        return upstreamFetch(input, init);
      },
    );
    return realFetch;
  };

  const callGetCurrencyTool = (fetchFn: typeof fetch, token: string) =>
    fetchFn(`${baseUrl}/mcp`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {},
          name: "getCurrency",
        },
      }),
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    });

  it("forwards Bearer token on tools/call to Budgetsco API", async () => {
    const upstreamFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ currency: "USD" }), {
        headers: { "Content-Type": "application/json" },
        status: 200,
      }),
    );
    const realFetch = stubUpstreamFetch(upstreamFetch);

    const response = await callGetCurrencyTool(realFetch, "forwarded-pat");

    expect(response.status).toBe(200);
    const responseText = await response.text();
    expect(responseText).toContain("USD");

    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(upstreamFetch).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer forwarded-pat",
        }),
      }),
    );
  });

  it("isolates Bearer tokens across concurrent tools/call requests", async () => {
    const upstreamFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_input, init) => {
        const headers = new Headers(init?.headers);
        const auth = headers.get("Authorization");
        const delayMs = auth === "Bearer token-alpha" ? 30 : 10;
        await new Promise((resolve) => setTimeout(resolve, delayMs));

        return new Response(
          JSON.stringify({
            currency: auth === "Bearer token-alpha" ? "USD" : "EUR",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        );
      });
    const realFetch = stubUpstreamFetch(upstreamFetch);

    const [alphaRes, betaRes] = await Promise.all([
      callGetCurrencyTool(realFetch, "token-alpha"),
      callGetCurrencyTool(realFetch, "token-beta"),
    ]);

    expect(alphaRes.status).toBe(200);
    expect(betaRes.status).toBe(200);
    expect(await alphaRes.text()).toContain("USD");
    expect(await betaRes.text()).toContain("EUR");

    expect(upstreamFetch).toHaveBeenCalledTimes(2);
    const seenAuthHeaders = upstreamFetch.mock.calls.map((call) =>
      new Headers(call[1]?.headers).get("Authorization"),
    );
    expect(seenAuthHeaders).toEqual(
      expect.arrayContaining(["Bearer token-alpha", "Bearer token-beta"]),
    );
  });

  it("completes full OAuth 2.1 + PKCE flow with JWE sealing behind Fly Proxy headers", async () => {
    const upstreamFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_input, init) => {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer valid-user-pat") {
          return new Response(JSON.stringify({ currency: "INR" }), {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          headers: { "Content-Type": "application/json" },
          status: 401,
        });
      });
    const realFetch = stubUpstreamFetch(upstreamFetch);

    // 1. Discover protected resource metadata (both /mcp path and root alias)
    const prmRes = await realFetch(
      `${baseUrl}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      authorization_servers: string[];
      resource: string;
    };
    expect(prm.resource).toBe(`${baseUrl}/mcp`);
    expect(prm.authorization_servers[0]).toBe(`${baseUrl}/`);

    const rootPrmRes = await realFetch(
      `${baseUrl}/.well-known/oauth-protected-resource`,
    );
    expect(rootPrmRes.status).toBe(200);
    const rootPrm = (await rootPrmRes.json()) as {
      resource_documentation?: string;
    };
    expect(rootPrm.resource_documentation).toBe(BUDGETSCO_APP_URL.href);

    // 2. Discover authorization server metadata
    const asRes = await realFetch(
      `${baseUrl}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      registration_endpoint: string;
      token_endpoint: string;
    };

    // 3. Dynamic Client Registration (including X-Forwarded-For to verify trust proxy)
    const redirectUri = "http://127.0.0.1:49152/callback";
    const regRes = await realFetch(asMeta.registration_endpoint, {
      body: JSON.stringify({
        client_name: "Gemini Test Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
      },
      method: "POST",
    });
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };
    expect(client.client_id.startsWith(CLIENT_ID_PREFIX)).toBe(true);

    // 4. GET /authorize
    const { challenge, verifier } = createPkcePair();
    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("resource", `${baseUrl}/mcp`);

    const authPageRes = await realFetch(authUrl, {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    expect(authPageRes.status).toBe(200);
    const setCookie = authPageRes.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0];
    const html = await authPageRes.text();
    expect(authPageRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(authPageRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html).toContain("Gemini Test Client");
    expect(html).toContain("#047857");
    expect(html).toContain("/icons/budgetsco_192x192_v1.png");
    expect(html).toContain(BUDGETSCO_TOKENS_SETTINGS_URL);
    expect(html.indexOf('<button class="primary" type="submit">')).toBeLessThan(
      html.indexOf('<button class="secondary" type="submit" name="action"'),
    );
    const csrf = extractHiddenInput(html, "csrf");

    const buildFormBody = (extra: Record<string, string>) =>
      new URLSearchParams({
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf,
        redirect_uri: redirectUri,
        resource: `${baseUrl}/mcp`,
        response_type: "code",
        state: "xyz-state",
        ...extra,
      }).toString();

    // 5a. Missing CSRF cookie fails with 403
    const badCsrfRes = await realFetch(asMeta.authorization_endpoint, {
      body: buildFormBody({ pat: "valid-user-pat" }),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
      redirect: "manual",
    });
    expect(badCsrfRes.status).toBe(403);

    // 5a-2. Malformed PAT with newline/control chars fails with 400 instead of 502
    const badPatFormatRes = await realFetch(asMeta.authorization_endpoint, {
      body: buildFormBody({ pat: "bad\npat" }),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookiePair,
      },
      method: "POST",
      redirect: "manual",
    });
    expect(badPatFormatRes.status).toBe(400);
    const formatCookie = (
      badPatFormatRes.headers.get("set-cookie") ?? setCookie
    ).split(";")[0];
    const formatCsrf = extractHiddenInput(await badPatFormatRes.text(), "csrf");

    // 5b. Invalid PAT re-renders form with 401
    const badPatRes = await realFetch(asMeta.authorization_endpoint, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: formatCsrf,
        pat: "wrong-pat",
        redirect_uri: redirectUri,
        resource: `${baseUrl}/mcp`,
        response_type: "code",
        state: "xyz-state",
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: formatCookie,
      },
      method: "POST",
      redirect: "manual",
    });
    expect(badPatRes.status).toBe(401);
    const refreshedCookie = (
      badPatRes.headers.get("set-cookie") ?? setCookie
    ).split(";")[0];
    const refreshedCsrf = extractHiddenInput(await badPatRes.text(), "csrf");

    // 5c. Cancel redirects with error=access_denied
    const cancelRes = await realFetch(asMeta.authorization_endpoint, {
      body: new URLSearchParams({
        action: "cancel",
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: refreshedCsrf,
        redirect_uri: redirectUri,
        resource: `${baseUrl}/mcp`,
        response_type: "code",
        state: "xyz-state",
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: refreshedCookie,
      },
      method: "POST",
      redirect: "manual",
    });
    expect(cancelRes.status).toBe(302);
    expect(cancelRes.headers.get("location")).toContain("error=access_denied");

    // 5d. Valid PAT redirects with sealed auth code
    const approveRes = await realFetch(asMeta.authorization_endpoint, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code_challenge: challenge,
        code_challenge_method: "S256",
        csrf: refreshedCsrf,
        pat: "valid-user-pat",
        redirect_uri: redirectUri,
        resource: `${baseUrl}/mcp`,
        response_type: "code",
        state: "xyz-state",
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: refreshedCookie,
        "X-Forwarded-For": "203.0.113.10",
      },
      method: "POST",
      redirect: "manual",
    });
    expect(approveRes.status).toBe(302);
    const callbackUrl = new URL(approveRes.headers.get("location")!);
    const code = callbackUrl.searchParams.get("code")!;
    expect(code.startsWith(AUTH_CODE_PREFIX)).toBe(true);
    expect(callbackUrl.searchParams.get("state")).toBe("xyz-state");

    // 6. Exchange authorization_code for JWE access + refresh tokens
    const tokenRes = await realFetch(asMeta.token_endpoint, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        resource: `${baseUrl}/mcp`,
      }).toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Forwarded-For": "203.0.113.10",
      },
      method: "POST",
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token.startsWith(ACCESS_TOKEN_PREFIX)).toBe(true);
    expect(tokens.refresh_token.startsWith(REFRESH_TOKEN_PREFIX)).toBe(true);

    // Replaying the same auth code is rejected
    const replayRes = await realFetch(asMeta.token_endpoint, {
      body: new URLSearchParams({
        client_id: client.client_id,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    expect(replayRes.status).toBe(400);

    // 7. Use OAuth access token on /mcp and confirm unwrapped PAT reaches Budgetsco API
    upstreamFetch.mockClear();
    const mcpRes = await callGetCurrencyTool(realFetch, tokens.access_token);
    expect(mcpRes.status).toBe(200);
    expect(await mcpRes.text()).toContain("INR");
    expect(upstreamFetch).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer valid-user-pat",
        }),
      }),
    );

    // 8. Refresh token rotation works
    const refreshRes = await realFetch(asMeta.token_endpoint, {
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
      }).toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as { access_token: string };
    const mcpAfterRefresh = await callGetCurrencyTool(
      realFetch,
      rotated.access_token,
    );
    expect(mcpAfterRefresh.status).toBe(200);
  });

  it("includes CORS headers on 429 rate-limited responses on /mcp", async () => {
    const rateLimitedServer = createHttpServer({
      jweSecret: "rate-limit-test-secret",
    });
    await new Promise<void>((resolve) => {
      rateLimitedServer.listen(0, "127.0.0.1", () => resolve());
    });
    const rateLimitedPort = (rateLimitedServer.address() as AddressInfo).port;
    const rateLimitedUrl = `http://127.0.0.1:${rateLimitedPort}/mcp`;

    try {
      await Promise.all(
        Array.from({ length: 120 }, () =>
          fetch(rateLimitedUrl, { method: "POST" }),
        ),
      );

      const limitedRes = await fetch(rateLimitedUrl, { method: "POST" });
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.headers.get("access-control-allow-origin")).toBe("*");
      expect(limitedRes.headers.get("access-control-expose-headers")).toContain(
        "WWW-Authenticate",
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        rateLimitedServer.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("renders custom-scheme redirect destination cleanly on GET /authorize", async () => {
    const customRedirect = "vscode://budgetsco.mcp/callback";
    const regRes = await fetch(`${baseUrl}/register`, {
      body: JSON.stringify({
        client_name: "VS Code",
        redirect_uris: [customRedirect],
        token_endpoint_auth_method: "none",
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    expect(regRes.status).toBe(201);
    const client = (await regRes.json()) as { client_id: string };

    const { challenge } = createPkcePair();
    const authUrl = new URL(`${baseUrl}/authorize`);
    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", customRedirect);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const authPageRes = await fetch(authUrl);
    expect(authPageRes.status).toBe(200);
    const html = await authPageRes.text();
    expect(html).toContain("<code>vscode://budgetsco.mcp</code>");
    expect(html).not.toContain("<code>null</code>");
  });
});
