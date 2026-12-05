import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACCESS_TOKEN_PREFIX,
  BudgetscoOAuthProvider,
  CLIENT_ID_PREFIX,
  isHeaderSafeToken,
  REFRESH_TOKEN_PREFIX,
  resolveJweKey,
} from "./oauth.js";

function createProvider(secret = "unit-test-jwe-secret-123456") {
  const publicUrl = new URL("https://budgetsco-mcp.fly.dev");
  const resourceServerUrl = new URL("/mcp", publicUrl);
  return new BudgetscoOAuthProvider({
    jweSecret: secret,
    publicUrl,
    resourceServerUrl,
  });
}

describe("oauth", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalSecret = process.env.OAUTH_JWE_SECRET;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (originalNodeEnv !== undefined) {
      process.env.NODE_ENV = originalNodeEnv;
    } else {
      delete process.env.NODE_ENV;
    }
    if (originalSecret !== undefined) {
      process.env.OAUTH_JWE_SECRET = originalSecret;
    } else {
      delete process.env.OAUTH_JWE_SECRET;
    }
  });

  describe("resolveJweKey", () => {
    it("throws in production when OAUTH_JWE_SECRET is missing or too short", () => {
      process.env.NODE_ENV = "production";
      delete process.env.OAUTH_JWE_SECRET;

      expect(() => resolveJweKey()).toThrow("OAUTH_JWE_SECRET");

      process.env.OAUTH_JWE_SECRET = "too-short";
      expect(() => resolveJweKey()).toThrow("at least 16 characters");

      expect(() => resolveJweKey("   ")).toThrow("must not be empty");
    });

    it("derives a deterministic 32-byte key from secret", () => {
      const a = resolveJweKey("my-secret");
      const b = resolveJweKey("my-secret");
      expect(a).toHaveLength(32);
      expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    });
  });

  describe("clientsStore", () => {
    it("seals and restores public and confidential registered clients", async () => {
      const provider = createProvider();
      const input = {
        client_name: "VS Code",
        client_secret: "secret-abc",
        client_secret_expires_at: 0,
        redirect_uris: ["http://127.0.0.1:33418/callback"],
        token_endpoint_auth_method: "client_secret_post",
      };

      const registered = await provider.clientsStore.registerClient!(input);
      expect(registered.client_id.startsWith(CLIENT_ID_PREFIX)).toBe(true);
      expect(registered.client_id_issued_at).toBeTypeOf("number");

      const restored = await provider.clientsStore.getClient(
        registered.client_id,
      );
      expect(restored).toEqual(registered);
    });

    it("rejects empty redirect_uris and oversized metadata on registration", async () => {
      const provider = createProvider();

      await expect(
        provider.clientsStore.registerClient!({
          redirect_uris: [],
          token_endpoint_auth_method: "none",
        }),
      ).rejects.toThrow(InvalidClientMetadataError);

      await expect(
        provider.clientsStore.registerClient!({
          client_name: "a".repeat(201),
          redirect_uris: ["http://127.0.0.1:1234/cb"],
          token_endpoint_auth_method: "none",
        }),
      ).rejects.toThrow(InvalidClientMetadataError);
    });

    it("returns undefined for invalid or wrong-key client_id", async () => {
      const providerA = createProvider("secret-a");
      const providerB = createProvider("secret-b");

      const registered = await providerA.clientsStore.registerClient!({
        redirect_uris: ["http://127.0.0.1:1234/cb"],
        token_endpoint_auth_method: "none",
      });

      expect(await providerA.clientsStore.getClient("not-a-client")).toBe(
        undefined,
      );
      expect(await providerB.clientsStore.getClient(registered.client_id)).toBe(
        undefined,
      );
    });
  });

  describe("tokens and verification", () => {
    it("issues, verifies, refreshes, and expires JWE tokens", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
      let patValid = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          patValid
            ? new Response(JSON.stringify({ currency: "USD" }), {
                headers: { "Content-Type": "application/json" },
                status: 200,
              })
            : new Response(JSON.stringify({ error: "Unauthorized" }), {
                headers: { "Content-Type": "application/json" },
                status: 401,
              }),
        ),
      );

      const provider = createProvider();
      const client = await provider.clientsStore.registerClient!({
        redirect_uris: ["http://127.0.0.1:4000/cb"],
        token_endpoint_auth_method: "none",
      });

      const codeChallenge = createHash("sha256")
        .update("verifier")
        .digest("base64url");

      const sealAuthCode = (
        provider as unknown as {
          seal: (prefix: string, payload: unknown) => Promise<string>;
        }
      ).seal.bind(provider);

      const now = Math.floor(Date.now() / 1000);
      const code = await sealAuthCode("bmcp_ac_", {
        clientId: client.client_id,
        codeChallenge,
        exp: now + 120,
        iat: now,
        jti: "jti-1",
        pat: "user-pat-1",
        redirectUri: "http://127.0.0.1:4000/cb",
        resource: "https://budgetsco-mcp.fly.dev/mcp",
        scopes: ["budgetsco:read"],
        typ: "auth_code",
      });

      expect(await provider.challengeForAuthorizationCode(client, code)).toBe(
        codeChallenge,
      );

      await expect(
        provider.exchangeAuthorizationCode(
          client,
          code,
          undefined,
          "http://127.0.0.1:9999/wrong",
        ),
      ).rejects.toThrow(InvalidGrantError);

      const tokens = await provider.exchangeAuthorizationCode(
        client,
        code,
        undefined,
        "http://127.0.0.1:4000/cb",
        new URL("https://budgetsco-mcp.fly.dev/mcp"),
      );

      expect(tokens.access_token.startsWith(ACCESS_TOKEN_PREFIX)).toBe(true);
      expect(tokens.refresh_token?.startsWith(REFRESH_TOKEN_PREFIX)).toBe(true);

      await expect(
        provider.exchangeAuthorizationCode(client, code),
      ).rejects.toThrow(InvalidGrantError);

      const authInfo = await provider.verifyAccessToken(tokens.access_token);
      expect(authInfo.token).toBe("user-pat-1");
      expect(authInfo.clientId).toBe(client.client_id);
      expect(authInfo.scopes).toEqual(["budgetsco:read"]);

      // Refresh token cannot be used as an access token
      await expect(
        provider.verifyAccessToken(tokens.refresh_token!),
      ).rejects.toThrow(InvalidTokenError);

      // Scope escalation on refresh is rejected
      await expect(
        provider.exchangeRefreshToken(client, tokens.refresh_token!, ["admin"]),
      ).rejects.toThrow(InvalidScopeError);

      const refreshed = await provider.exchangeRefreshToken(
        client,
        tokens.refresh_token!,
        ["budgetsco:read"],
      );
      expect(
        (await provider.verifyAccessToken(refreshed.access_token)).token,
      ).toBe("user-pat-1");

      // Advance past 1-hour access token expiry
      vi.advanceTimersByTime(3601 * 1000);
      await expect(
        provider.verifyAccessToken(refreshed.access_token),
      ).rejects.toThrow(InvalidTokenError);

      // Revoked PAT is rejected during refresh
      patValid = false;
      await expect(
        provider.exchangeRefreshToken(client, refreshed.refresh_token!),
      ).rejects.toThrow(InvalidGrantError);

      // Refresh token cannot extend past absolute 30-day session cap
      patValid = true;
      vi.advanceTimersByTime(30 * 24 * 60 * 60 * 1000);
      await expect(
        provider.exchangeRefreshToken(client, refreshed.refresh_token!),
      ).rejects.toThrow(InvalidGrantError);
    });

    it("rejects tampered bmcp_ tokens, rejects unsafe PAT chars, and allows valid raw PAT fallback", async () => {
      const provider = createProvider();

      await expect(
        provider.verifyAccessToken(`${ACCESS_TOKEN_PREFIX}tampered`),
      ).rejects.toThrow(InvalidTokenError);

      await expect(provider.verifyAccessToken("bad\ntoken")).rejects.toThrow(
        InvalidTokenError,
      );

      expect(isHeaderSafeToken("budgetsco_pat_abc-123")).toBe(true);
      expect(isHeaderSafeToken("bad token")).toBe(false);
      expect(isHeaderSafeToken("bad\rtoken")).toBe(false);

      const rawPatInfo = await provider.verifyAccessToken("raw-pat-value");
      expect(rawPatInfo.token).toBe("raw-pat-value");
      expect(rawPatInfo.clientId).toBe("pat");
    });
  });
});
