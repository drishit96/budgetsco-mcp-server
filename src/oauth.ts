import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Response } from "express";

import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { compactDecrypt, CompactEncrypt } from "jose";
import {
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import { ApiError, callApi, runWithAccessToken } from "./utils/api.utils.js";
import { BUDGETSCO_TOKENS_SETTINGS_URL } from "./utils/urls.js";

export const ACCESS_TOKEN_PREFIX = "bmcp_at_";
export const AUTH_CODE_PREFIX = "bmcp_ac_";
export const CLIENT_ID_PREFIX = "bmcp_cid_";
export const REFRESH_TOKEN_PREFIX = "bmcp_rt_";

const CSRF_TOKEN_PREFIX = "bmcp_csrf_";
const CSRF_COOKIE_NAME = "bmcp_auth_csrf";

const AUTH_CODE_TTL_SECONDS = 120;
const ACCESS_TOKEN_TTL_SECONDS = 3600;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const CSRF_TTL_SECONDS = 600;
const MAX_USED_AUTH_CODES = 10_000;
const MAX_CLIENT_NAME_LENGTH = 200;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MIN_PRODUCTION_JWE_SECRET_LENGTH = 16;

export interface BudgetscoOAuthProviderOptions {
  jweSecret?: string;
  publicUrl: URL;
  resourceServerUrl: URL;
}

type AccessTokenPayload = {
  clientId: string;
  exp: number;
  iat: number;
  pat: string;
  resource?: string;
  scopes: string[];
  typ: "access";
};

type AuthCodePayload = {
  clientId: string;
  codeChallenge: string;
  exp: number;
  iat: number;
  jti: string;
  pat: string;
  redirectUri: string;
  resource?: string;
  scopes: string[];
  typ: "auth_code";
};

type ClientPayload = {
  clientIdIssuedAt?: number;
  clientName?: string;
  clientSecret?: string;
  clientSecretExpiresAt?: number;
  iat: number;
  redirectUris: string[];
  scope?: string;
  tokenEndpointAuthMethod?: string;
  typ: "client";
};

type CsrfPayload = {
  clientId: string;
  codeChallenge: string;
  exp: number;
  iat: number;
  nonce: string;
  typ: "csrf";
};

type RefreshTokenPayload = {
  clientId: string;
  exp: number;
  iat: number;
  maxExp?: number;
  pat: string;
  resource?: string;
  scopes: string[];
  typ: "refresh";
};

type SealedPayload =
  | AccessTokenPayload
  | AuthCodePayload
  | ClientPayload
  | CsrfPayload
  | RefreshTokenPayload;

/**
 * Stateless OAuth 2.1 provider that seals registered clients, authorization
 * codes, and access/refresh tokens as encrypted JWEs (dir + A256GCM).
 */
export class BudgetscoOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  private readonly jweKey: Uint8Array;
  private readonly publicUrl: URL;
  private readonly resourceServerUrl: URL;
  private readonly usedAuthCodes = new Map<string, number>();

  constructor(options: BudgetscoOAuthProviderOptions) {
    this.jweKey = resolveJweKey(options.jweSecret);
    this.publicUrl = options.publicUrl;
    this.resourceServerUrl = options.resourceServerUrl;

    this.clientsStore = {
      getClient: async (clientId: string) => this.decodeClientId(clientId),
      registerClient: async (client: OAuthClientInformationFull) =>
        this.encodeClient(client),
    };
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    if (
      params.resource &&
      !isSameResource(params.resource.href, this.resourceServerUrl.href)
    ) {
      throw new InvalidTargetError("Invalid resource target");
    }

    const req = res.req;
    const isHttps = this.publicUrl.protocol === "https:" || Boolean(req.secure);

    if (req.method !== "POST") {
      await this.renderAuthorizePage(res, client, params, {
        isHttps,
        statusCode: 200,
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const csrfValid = await this.verifyCsrf(req.headers.cookie, body.csrf, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
    });
    if (!csrfValid) {
      await this.renderAuthorizePage(res, client, params, {
        errorMessage:
          "Your authorization session expired or was invalid. Please try again.",
        isHttps,
        statusCode: 403,
      });
      return;
    }

    if (body.action === "cancel") {
      this.clearCsrfCookie(res, isHttps);
      res.redirect(
        302,
        buildRedirectUrl(params.redirectUri, {
          error: "access_denied",
          error_description: "User denied access",
          state: params.state,
        }),
      );
      return;
    }

    const pat = typeof body.pat === "string" ? body.pat.trim() : "";
    if (!pat) {
      await this.renderAuthorizePage(res, client, params, {
        errorMessage: "Please enter your Budgetsco Personal Access Token.",
        isHttps,
        statusCode: 400,
      });
      return;
    }

    if (!isHeaderSafeToken(pat)) {
      await this.renderAuthorizePage(res, client, params, {
        errorMessage:
          "Invalid Personal Access Token format. Tokens must contain only visible ASCII characters.",
        isHttps,
        statusCode: 400,
      });
      return;
    }

    const validationResult = await validateBudgetscoPat(pat);
    if (!validationResult.ok) {
      await this.renderAuthorizePage(res, client, params, {
        errorMessage: validationResult.message,
        isHttps,
        statusCode: validationResult.statusCode,
      });
      return;
    }

    this.clearCsrfCookie(res, isHttps);

    const now = Math.floor(Date.now() / 1000);
    const scopes = (params.scopes ?? []).filter(Boolean);
    const code = await this.seal(AUTH_CODE_PREFIX, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      exp: now + AUTH_CODE_TTL_SECONDS,
      iat: now,
      jti: randomUUID(),
      pat,
      redirectUri: params.redirectUri,
      resource: params.resource?.href,
      scopes,
      typ: "auth_code",
    });

    res.redirect(
      302,
      buildRedirectUrl(params.redirectUri, {
        code,
        state: params.state,
      }),
    );
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const payload = await this.unsealAuthCode(client, authorizationCode);
    return payload.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = await this.unsealAuthCode(client, authorizationCode);

    if (redirectUri !== undefined && redirectUri !== payload.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match authorization");
    }

    if (
      resource !== undefined &&
      payload.resource !== undefined &&
      !isSameResource(resource.href, payload.resource)
    ) {
      throw new InvalidGrantError("resource does not match authorization");
    }

    if (
      resource !== undefined &&
      !isSameResource(resource.href, this.resourceServerUrl.href)
    ) {
      throw new InvalidTargetError("Invalid resource target");
    }

    this.consumeAuthCodeJti(payload.jti, payload.exp);

    const effectiveResource = payload.resource ?? resource?.href;
    return this.issueTokens({
      clientId: client.client_id,
      pat: payload.pat,
      resource: effectiveResource,
      scopes: payload.scopes,
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = await this.unseal<RefreshTokenPayload>(
      refreshToken,
      REFRESH_TOKEN_PREFIX,
      "refresh",
    );

    if (!payload || payload.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired refresh token");
    }

    const now = Math.floor(Date.now() / 1000);
    const maxExp = payload.maxExp ?? payload.exp;
    if (maxExp <= now) {
      throw new InvalidGrantError(
        "Refresh session expired; please re-authorize",
      );
    }

    const effectiveScopes = (scopes ?? payload.scopes).filter(Boolean);
    if (
      scopes &&
      !effectiveScopes.every((requested) => payload.scopes.includes(requested))
    ) {
      throw new InvalidScopeError("Requested scope exceeds granted scope");
    }

    if (
      resource !== undefined &&
      payload.resource !== undefined &&
      !isSameResource(resource.href, payload.resource)
    ) {
      throw new InvalidGrantError("resource does not match grant");
    }

    if (
      resource !== undefined &&
      !isSameResource(resource.href, this.resourceServerUrl.href)
    ) {
      throw new InvalidTargetError("Invalid resource target");
    }

    const patValidation = await validateBudgetscoPat(payload.pat);
    if (!patValidation.ok) {
      if (patValidation.statusCode === 401) {
        throw new InvalidGrantError("Personal Access Token is no longer valid");
      }
      throw new ServerError(patValidation.message);
    }

    const effectiveResource = payload.resource ?? resource?.href;
    return this.issueTokens({
      clientId: client.client_id,
      maxExp,
      pat: payload.pat,
      resource: effectiveResource,
      scopes: effectiveScopes,
    });
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!token.startsWith("bmcp_")) {
      if (!isHeaderSafeToken(token)) {
        throw new InvalidTokenError("Invalid access token format");
      }
      return {
        clientId: "pat",
        expiresAt: Math.floor(Date.now() / 1000) + ACCESS_TOKEN_TTL_SECONDS,
        scopes: [],
        token,
      };
    }

    const payload = await this.unseal<AccessTokenPayload>(
      token,
      ACCESS_TOKEN_PREFIX,
      "access",
    );

    if (!payload) {
      throw new InvalidTokenError("Invalid or expired access token");
    }

    if (
      payload.resource &&
      !isSameResource(payload.resource, this.resourceServerUrl.href)
    ) {
      throw new InvalidTokenError("Token was not issued for this resource");
    }

    return {
      clientId: payload.clientId,
      expiresAt: payload.exp,
      ...(payload.resource ? { resource: new URL(payload.resource) } : {}),
      scopes: payload.scopes,
      token: payload.pat,
    };
  }

  private clearCsrfCookie(res: Response, isHttps: boolean): void {
    res.setHeader(
      "Set-Cookie",
      buildCsrfCookie("", { isHttps, maxAgeSeconds: 0 }),
    );
  }

  private consumeAuthCodeJti(jti: string, exp: number): void {
    const now = Math.floor(Date.now() / 1000);
    for (const [id, expiresAt] of this.usedAuthCodes) {
      if (expiresAt <= now) {
        this.usedAuthCodes.delete(id);
      }
    }

    if (this.usedAuthCodes.has(jti)) {
      throw new InvalidGrantError("Authorization code has already been used");
    }

    if (this.usedAuthCodes.size >= MAX_USED_AUTH_CODES) {
      const oldestKey = this.usedAuthCodes.keys().next().value;
      if (oldestKey) {
        this.usedAuthCodes.delete(oldestKey);
      }
    }

    this.usedAuthCodes.set(jti, exp);
  }

  private async decodeClientId(
    clientId: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    const payload = await this.unseal<ClientPayload>(
      clientId,
      CLIENT_ID_PREFIX,
      "client",
    );

    if (
      !payload ||
      !Array.isArray(payload.redirectUris) ||
      payload.redirectUris.length === 0
    ) {
      return undefined;
    }

    return {
      client_id: clientId,
      ...(payload.clientIdIssuedAt !== undefined
        ? { client_id_issued_at: payload.clientIdIssuedAt }
        : {}),
      ...(payload.clientName !== undefined
        ? { client_name: payload.clientName }
        : {}),
      ...(payload.clientSecret !== undefined
        ? { client_secret: payload.clientSecret }
        : {}),
      ...(payload.clientSecretExpiresAt !== undefined
        ? { client_secret_expires_at: payload.clientSecretExpiresAt }
        : {}),
      redirect_uris: payload.redirectUris,
      ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
      ...(payload.tokenEndpointAuthMethod !== undefined
        ? { token_endpoint_auth_method: payload.tokenEndpointAuthMethod }
        : {}),
    };
  }

  private async encodeClient(
    client: Omit<
      OAuthClientInformationFull,
      "client_id_issued_at" | "client_id"
    > &
      Partial<
        Pick<OAuthClientInformationFull, "client_id_issued_at" | "client_id">
      >,
  ): Promise<OAuthClientInformationFull> {
    if (
      !Array.isArray(client.redirect_uris) ||
      client.redirect_uris.length === 0
    ) {
      throw new InvalidClientMetadataError(
        "At least one redirect_uri is required",
      );
    }
    if (client.redirect_uris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError(
        `Too many redirect_uris (max ${MAX_REDIRECT_URIS})`,
      );
    }
    if (
      client.redirect_uris.some((uri) => uri.length > MAX_REDIRECT_URI_LENGTH)
    ) {
      throw new InvalidClientMetadataError(
        "redirect_uri exceeds maximum length",
      );
    }
    if (
      client.client_name !== undefined &&
      client.client_name.length > MAX_CLIENT_NAME_LENGTH
    ) {
      throw new InvalidClientMetadataError(
        "client_name exceeds maximum length",
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const issuedAt = client.client_id_issued_at ?? now;
    const clientId = await this.seal(CLIENT_ID_PREFIX, {
      clientIdIssuedAt: issuedAt,
      ...(client.client_name !== undefined
        ? { clientName: client.client_name }
        : {}),
      ...(client.client_secret !== undefined
        ? { clientSecret: client.client_secret }
        : {}),
      ...(client.client_secret_expires_at !== undefined
        ? { clientSecretExpiresAt: client.client_secret_expires_at }
        : {}),
      iat: issuedAt,
      redirectUris: client.redirect_uris,
      ...(client.scope !== undefined ? { scope: client.scope } : {}),
      ...(client.token_endpoint_auth_method !== undefined
        ? { tokenEndpointAuthMethod: client.token_endpoint_auth_method }
        : {}),
      typ: "client",
    });

    return {
      ...client,
      client_id: clientId,
      client_id_issued_at: issuedAt,
    };
  }

  private async issueTokens(params: {
    clientId: string;
    maxExp?: number;
    pat: string;
    resource?: string;
    scopes: string[];
  }): Promise<OAuthTokens> {
    const now = Math.floor(Date.now() / 1000);
    const maxExp = params.maxExp ?? now + REFRESH_TOKEN_TTL_SECONDS;
    const refreshExp = Math.min(now + REFRESH_TOKEN_TTL_SECONDS, maxExp);
    const accessToken = await this.seal(ACCESS_TOKEN_PREFIX, {
      clientId: params.clientId,
      exp: Math.min(now + ACCESS_TOKEN_TTL_SECONDS, maxExp),
      iat: now,
      pat: params.pat,
      resource: params.resource,
      scopes: params.scopes,
      typ: "access",
    });

    const refreshToken = await this.seal(REFRESH_TOKEN_PREFIX, {
      clientId: params.clientId,
      exp: refreshExp,
      iat: now,
      maxExp,
      pat: params.pat,
      resource: params.resource,
      scopes: params.scopes,
      typ: "refresh",
    });

    return {
      access_token: accessToken,
      expires_in: Math.max(1, Math.min(ACCESS_TOKEN_TTL_SECONDS, maxExp - now)),
      refresh_token: refreshToken,
      ...(params.scopes.length > 0 ? { scope: params.scopes.join(" ") } : {}),
      token_type: "Bearer",
    };
  }

  private async renderAuthorizePage(
    res: Response,
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    options: {
      errorMessage?: string;
      isHttps: boolean;
      statusCode: number;
    },
  ): Promise<void> {
    const nonce = randomBytes(16).toString("hex");
    const now = Math.floor(Date.now() / 1000);
    const csrfToken = await this.seal(CSRF_TOKEN_PREFIX, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      exp: now + CSRF_TTL_SECONDS,
      iat: now,
      nonce,
      typ: "csrf",
    });

    res.setHeader(
      "Set-Cookie",
      buildCsrfCookie(nonce, {
        isHttps: options.isHttps,
        maxAgeSeconds: CSRF_TTL_SECONDS,
      }),
    );
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    );
    res
      .status(options.statusCode)
      .type("html")
      .send(
        renderAuthorizeHtml({
          client,
          csrfToken,
          errorMessage: options.errorMessage,
          params,
        }),
      );
  }

  private async seal(prefix: string, payload: SealedPayload): Promise<string> {
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const jwe = await new CompactEncrypt(plaintext)
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .encrypt(this.jweKey);
    return `${prefix}${jwe}`;
  }

  private async unseal<T extends SealedPayload>(
    token: string,
    expectedPrefix: string,
    expectedType: T["typ"],
  ): Promise<null | T> {
    if (!token.startsWith(expectedPrefix)) {
      return null;
    }

    const rawJwe = token.slice(expectedPrefix.length);
    try {
      const { plaintext } = await compactDecrypt(rawJwe, this.jweKey);
      const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as Record<
        string,
        unknown
      >;

      if (parsed.typ !== expectedType) {
        return null;
      }

      if (expectedType !== "client") {
        const now = Math.floor(Date.now() / 1000);
        if (typeof parsed.exp !== "number" || parsed.exp <= now) {
          return null;
        }
      }

      return parsed as T;
    } catch {
      return null;
    }
  }

  private async unsealAuthCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<AuthCodePayload> {
    const payload = await this.unseal<AuthCodePayload>(
      authorizationCode,
      AUTH_CODE_PREFIX,
      "auth_code",
    );

    if (!payload || payload.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid or expired authorization code");
    }

    return payload;
  }

  private async verifyCsrf(
    cookieHeader: string | undefined,
    csrfField: unknown,
    expected: { clientId: string; codeChallenge: string },
  ): Promise<boolean> {
    if (typeof csrfField !== "string") {
      return false;
    }

    const cookieNonce = parseCookieValue(cookieHeader, CSRF_COOKIE_NAME);
    if (!cookieNonce) {
      return false;
    }

    const payload = await this.unseal<CsrfPayload>(
      csrfField,
      CSRF_TOKEN_PREFIX,
      "csrf",
    );
    if (
      !payload ||
      payload.clientId !== expected.clientId ||
      payload.codeChallenge !== expected.codeChallenge
    ) {
      return false;
    }

    const a = Buffer.from(cookieNonce, "utf8");
    const b = Buffer.from(payload.nonce, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

export function isHeaderSafeToken(token: string): boolean {
  return /^[\x21-\x7e]+$/.test(token);
}

export function resolveJweKey(explicitSecret?: string): Uint8Array {
  const configured =
    explicitSecret !== undefined
      ? explicitSecret.trim()
      : process.env.OAUTH_JWE_SECRET?.trim();

  if (explicitSecret !== undefined && !configured) {
    throw new Error("OAUTH_JWE_SECRET must not be empty.");
  }

  if (configured) {
    if (
      process.env.NODE_ENV === "production" &&
      configured.length < MIN_PRODUCTION_JWE_SECRET_LENGTH
    ) {
      throw new Error(
        `OAUTH_JWE_SECRET must be at least ${MIN_PRODUCTION_JWE_SECRET_LENGTH} characters in production.`,
      );
    }

    return new Uint8Array(
      hkdfSync(
        "sha256",
        Buffer.from(configured, "utf8"),
        Buffer.from("budgetsco-mcp-oauth-salt-v1", "utf8"),
        Buffer.from("jwe-a256gcm-key", "utf8"),
        32,
      ),
    );
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "OAUTH_JWE_SECRET environment variable is required in production.",
    );
  }

  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) {
    console.warn(
      "OAUTH_JWE_SECRET is not set; using an ephemeral per-process JWE key.",
    );
  }

  return randomBytes(32);
}

function buildCsrfCookie(
  value: string,
  options: { isHttps: boolean; maxAgeSeconds: number },
): string {
  const parts = [
    `${CSRF_COOKIE_NAME}=${value}`,
    "Path=/authorize",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function buildRedirectUrl(
  redirectUri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      url.searchParams.set(key, value);
    }
  }
  return url.href;
}

function comparableResource(value: string): string {
  const hashIndex = value.indexOf("#");
  const withoutFragment = hashIndex === -1 ? value : value.slice(0, hashIndex);
  return withoutFragment.replace(/\/$/, "");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isSameResource(a: string, b: string): boolean {
  return comparableResource(a) === comparableResource(b);
}

function parseCookieValue(
  cookieHeader: string | undefined,
  name: string,
): null | string {
  if (!cookieHeader) {
    return null;
  }

  for (const part of cookieHeader.split(";")) {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }
    const key = part.slice(0, separatorIndex).trim();
    if (key === name) {
      return part.slice(separatorIndex + 1).trim();
    }
  }

  return null;
}

function renderAuthorizeHtml(options: {
  client: OAuthClientInformationFull;
  csrfToken: string;
  errorMessage?: string;
  params: AuthorizationParams;
}): string {
  const { client, csrfToken, errorMessage, params } = options;
  const clientLabel = client.client_name?.trim() || "An MCP client";
  let redirectOrigin = params.redirectUri;
  try {
    const parsed = new URL(params.redirectUri);
    redirectOrigin =
      parsed.origin !== "null"
        ? parsed.origin
        : parsed.host
          ? `${parsed.protocol}//${parsed.host}`
          : params.redirectUri;
  } catch {
    // Keep raw redirectUri fallback when URL parsing fails
  }

  const hiddenFields: Array<[string, string | undefined]> = [
    ["client_id", client.client_id],
    ["redirect_uri", params.redirectUri],
    ["response_type", "code"],
    ["code_challenge", params.codeChallenge],
    ["code_challenge_method", "S256"],
    ["state", params.state],
    [
      "scope",
      params.scopes && params.scopes.length > 0
        ? params.scopes.join(" ")
        : undefined,
    ],
    ["resource", params.resource?.href],
    ["csrf", csrfToken],
  ];

  const hiddenInputsHtml = hiddenFields
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`,
    )
    .join("\n        ");

  const errorBannerHtml = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#047857" />
  <link rel="icon" type="image/x-icon" href="/favicon.ico" />
  <link rel="icon" type="image/png" sizes="192x192" href="/icons/budgetsco_192x192_v1.png" />
  <link rel="apple-touch-icon" href="/icons/budgetsco_192x192_v1.png" />
  <title>Authorize Budgetsco MCP</title>
  <style>
    :root {
      color-scheme: light dark;
      --primary-color: #047857;
      --primary-dark-color: #064e3b;
      --text-color-primary: #374151;
      --text-color-primary-dark: #111827;
      --text-color-secondary: #656565;
      --text-color-urgent: #7f1d1d;
      --text-color-accent: #047857;
      --border-color: #e5e7eb;
      --border-color-accent: #047857;
      --bg-color: #ffffff;
      --bg-color-elevated: #f8fafc;
      --bg-color-urgent: #fef2f2;
      --bg-color-accent: rgb(236, 253, 245);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --primary-color: #047857;
        --primary-dark-color: #064e3b;
        --text-color-primary: #cdcdcd;
        --text-color-primary-dark: #cdcdcd;
        --text-color-secondary: #c1c1c1;
        --text-color-urgent: #fca5a5;
        --text-color-accent: #059669;
        --border-color: #383838;
        --border-color-accent: #059669;
        --bg-color: #222222;
        --bg-color-elevated: #2c2c2c;
        --bg-color-urgent: rgba(127, 29, 29, 0.25);
        --bg-color-accent: rgba(236, 253, 245, 0.08);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg-color-elevated);
      color: var(--text-color-primary);
    }
    .card {
      width: 100%;
      max-width: 440px;
      padding: 1.75rem;
      border-radius: 14px;
      border: 1px solid var(--border-color);
      background: var(--bg-color);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin-bottom: 1.25rem;
    }
    .brand img {
      width: 44px;
      height: 44px;
      border-radius: 10px;
      flex-shrink: 0;
    }
    .brand-title {
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
    }
    .badge {
      display: inline-block;
      width: fit-content;
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--text-color-accent);
      background: var(--bg-color-accent);
      border: 1px solid color-mix(in srgb, var(--border-color-accent) 30%, transparent);
    }
    h1 {
      margin: 0;
      font-size: 1.2rem;
      color: var(--text-color-primary-dark);
    }
    p {
      margin: 0 0 1rem;
      line-height: 1.5;
      font-size: 0.95rem;
      color: var(--text-color-primary);
    }
    .meta {
      padding: 0.75rem;
      margin-bottom: 1rem;
      border-radius: 8px;
      font-size: 0.85rem;
      color: var(--text-color-secondary);
      background: var(--bg-color-elevated);
      border: 1px solid var(--border-color);
      word-break: break-word;
    }
    .error {
      padding: 0.75rem;
      margin-bottom: 1rem;
      border-radius: 8px;
      font-size: 0.9rem;
      color: var(--text-color-urgent);
      background: var(--bg-color-urgent);
      border: 1px solid color-mix(in srgb, var(--text-color-urgent) 30%, transparent);
    }
    label {
      display: block;
      font-size: 0.9rem;
      font-weight: 600;
      color: var(--text-color-primary-dark);
      margin-bottom: 0.4rem;
    }
    input[type="password"] {
      width: 100%;
      padding: 0.65rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border-color);
      background: var(--bg-color);
      color: var(--text-color-primary-dark);
      font-size: 0.95rem;
      margin-bottom: 0.5rem;
    }
    input[type="password"]:focus {
      outline: none;
      border-color: var(--primary-color);
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary-color) 25%, transparent);
    }
    .hint {
      margin: 0 0 1.25rem;
      font-size: 0.83rem;
      color: var(--text-color-secondary);
    }
    .hint a {
      color: var(--text-color-accent);
      text-underline-offset: 2px;
    }
    .actions { display: flex; flex-direction: row-reverse; gap: 0.75rem; }
    button {
      flex: 1;
      padding: 0.7rem 1rem;
      border-radius: 8px;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
    }
    button:focus-visible {
      outline: 2px solid var(--primary-color);
      outline-offset: 2px;
    }
    .primary {
      border: 1px solid var(--primary-color);
      background: var(--primary-color);
      color: #ffffff;
    }
    .primary:hover {
      background: var(--primary-dark-color);
      border-color: var(--primary-dark-color);
    }
    .secondary {
      background: var(--bg-color);
      color: var(--text-color-accent);
      border: 1px solid var(--border-color-accent);
    }
    .secondary:hover {
      background: var(--bg-color-accent);
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <img src="/icons/budgetsco_192x192_v1.png" alt="Budgetsco logo" width="44" height="44" />
      <div class="brand-title">
        <span class="badge">Budgetsco MCP</span>
        <h1>Authorize Access</h1>
      </div>
    </div>
    <p><strong>${escapeHtml(clientLabel)}</strong> is requesting access to your Budgetsco account.</p>
    <div class="meta">Redirect destination: <code>${escapeHtml(redirectOrigin)}</code></div>
    ${errorBannerHtml}
    <form method="POST" action="/authorize">
      ${hiddenInputsHtml}
      <label for="pat">Personal Access Token</label>
      <input
        id="pat"
        name="pat"
        type="password"
        autocomplete="off"
        placeholder="budgetsco_pat_..."
        required
      />
      <p class="hint">
        Generate or manage tokens in
        <a href="${escapeHtml(BUDGETSCO_TOKENS_SETTINGS_URL)}" target="_blank" rel="noopener noreferrer">Budgetsco Settings</a>.
      </p>
      <div class="actions">
        <button class="primary" type="submit">Authorize</button>
        <button class="secondary" type="submit" name="action" value="cancel" formnovalidate>Cancel</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

async function validateBudgetscoPat(
  pat: string,
): Promise<{ message: string; ok: false; statusCode: number } | { ok: true }> {
  try {
    await runWithAccessToken(pat, () => callApi({ path: "/currency/get" }));
    return { ok: true };
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403)
    ) {
      return {
        message:
          "Invalid Personal Access Token. Please check your token and try again.",
        ok: false,
        statusCode: 401,
      };
    }

    return {
      message:
        "Could not verify token with Budgetsco right now. Please try again.",
      ok: false,
      statusCode: 502,
    };
  }
}
