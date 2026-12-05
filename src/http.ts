#!/usr/bin/env node
import type { NextFunction, Request, Response } from "express";

import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import "dotenv/config";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createServer, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createMcpServer } from "./mcp.js";
import { BudgetscoOAuthProvider } from "./oauth.js";
import { runWithAccessToken } from "./utils/api.utils.js";
import { BUDGETSCO_APP_BASE_URL, BUDGETSCO_APP_URL } from "./utils/urls.js";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, mcp-session-id, mcp-protocol-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "WWW-Authenticate",
};

const PUBLIC_DIR = fileURLToPath(new URL("../public", import.meta.url));
const MCP_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const MCP_RATE_LIMIT_MAX = 120;

export interface HttpServerOptions {
  jweSecret?: string;
  port?: number;
  publicUrl?: string;
}

/**
 * Creates the Express application for the hosted Budgetsco MCP server and its OAuth 2.1 endpoints.
 */
export function createHttpApp(
  options: HttpServerOptions = {},
): express.Express {
  const publicUrl = resolvePublicUrl(options.publicUrl, options.port);
  const resourceServerUrl = new URL("/mcp", publicUrl);
  const provider = new BudgetscoOAuthProvider({
    jweSecret: options.jweSecret,
    publicUrl,
    resourceServerUrl,
  });

  const app = express();
  app.disable("x-powered-by");
  // Trust one proxy hop (Fly Proxy) so express-rate-limit sees client IPs without permissive trust proxy errors
  app.set("trust proxy", 1);

  if (!process.env.VITEST) {
    app.use((req, res, next) => {
      if (req.path !== "/health") {
        res.on("finish", () => {
          const userAgent = (req.get("user-agent") ?? "-").replace(
            /[\r\n\t"]/g,
            " ",
          );
          console.error(
            `${req.method} ${req.path} ${res.statusCode} ua="${userAgent}"`,
          );
        });
      }
      next();
    });
  }

  app.get("/", (_req, res) => {
    res
      .status(200)
      .set({
        "Content-Security-Policy":
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
      })
      .type("html")
      .send(renderLandingHtml(publicUrl.origin, resourceServerUrl.href));
  });

  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.use(
    express.static(PUBLIC_DIR, {
      index: false,
      maxAge: "1d",
      setHeaders: (res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
      },
    }),
  );

  const sendPngIcon = (_req: Request, res: Response) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.sendFile(join(PUBLIC_DIR, "icons", "budgetsco_192x192_v1.png"));
  };
  app.get("/apple-touch-icon.png", sendPngIcon);
  app.get("/favicon.png", sendPngIcon);
  app.get("/logo.png", sendPngIcon);

  app.use(
    mcpAuthRouter({
      clientRegistrationOptions: {
        clientSecretExpirySeconds: 0,
      },
      issuerUrl: publicUrl,
      provider,
      resourceName: "Budgetsco MCP Server",
      resourceServerUrl,
      serviceDocumentationUrl: BUDGETSCO_APP_URL,
    }),
  );

  // Alias root PRM path for clients that do not append the /mcp resource path
  const rootProtectedResourceHandler = metadataHandler({
    authorization_servers: [publicUrl.href],
    resource: resourceServerUrl.href,
    resource_documentation: BUDGETSCO_APP_URL.href,
    resource_name: "Budgetsco MCP Server",
  });
  app.use("/.well-known/oauth-protected-resource", (req, res, next) => {
    if (req.path === "/") {
      rootProtectedResourceHandler(req, res, next);
      return;
    }
    next();
  });

  const bearerAuth = requireBearerAuth({
    resourceMetadataUrl:
      getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
    verifier: provider,
  });

  const mcpRateLimit = rateLimit({
    legacyHeaders: false,
    limit: MCP_RATE_LIMIT_MAX,
    message: {
      error: {
        code: -32000,
        message: "Too many requests",
      },
      id: null,
      jsonrpc: "2.0",
    },
    skip: (req) => req.method === "OPTIONS",
    standardHeaders: true,
    windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  });

  const setMcpCorsHeaders = (
    _req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    Object.entries(CORS_HEADERS).forEach(([key, value]) => {
      res.setHeader(key, value);
    });
    next();
  };

  app.all("/mcp", setMcpCorsHeaders, mcpRateLimit, (req, res, next) => {
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    const extractedToken = extractBearerToken(req.headers.authorization);
    if (extractedToken) {
      req.headers.authorization = `Bearer ${extractedToken}`;
    }

    bearerAuth(req, res, (err?: unknown) => {
      if (err) {
        next(err);
        return;
      }
      void handleMcpPost(req, res, publicUrl.origin).catch(next);
    });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    void _next;
    console.error("Error handling HTTP request:", err);
    if (res.headersSent) {
      return;
    }
    if (err instanceof URIError) {
      res.status(400).json({ error: "Invalid request URL" });
      return;
    }
    if (err instanceof SyntaxError && "status" in err && err.status === 400) {
      res.status(400).json({ error: "Invalid request body" });
      return;
    }
    if (req.path === "/mcp") {
      sendInternalServerError(res);
      return;
    }
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

/**
 * Creates the Node.js HTTP server for the hosted Budgetsco MCP endpoint.
 */
export function createHttpServer(options: HttpServerOptions = {}): Server {
  const app = createHttpApp(options);
  return createServer((req, res) => {
    try {
      new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    app(req, res);
  });
}

/**
 * Extracts a Bearer token from an Authorization header value.
 */
export function extractBearerToken(authHeader?: string): null | string {
  if (!authHeader) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) {
    return null;
  }

  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function handleMcpPost(
  req: Request,
  res: Response,
  iconBaseUrl: string,
): Promise<void> {
  const token = req.auth?.token;
  if (!token) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    await runWithAccessToken(token, async () => {
      const server = createMcpServer({ iconBaseUrl });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", () => {
        void Promise.allSettled([transport.close(), server.close()]);
      });

      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
  } catch (error) {
    console.error("Error handling MCP request:", error);
    sendInternalServerError(res);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(entry).href;
}

function parsePort(rawPort = process.env.PORT): number {
  const trimmed = rawPort?.trim();
  const port = trimmed ? Number(trimmed) : 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }
  return port;
}

function renderLandingHtml(origin: string, mcpUrl: string): string {
  const safeOrigin = escapeHtml(origin);
  const safeMcpUrl = escapeHtml(mcpUrl);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#047857" />
  <meta property="og:title" content="Budgetsco MCP Server" />
  <meta property="og:description" content="Manage transactions, budgets, categories, recurring transactions, and currency preferences in Budgetsco." />
  <meta property="og:image" content="${safeOrigin}/icons/budgetsco_512x512_v1.png" />
  <link rel="icon" type="image/x-icon" href="/favicon.ico" />
  <link rel="icon" type="image/png" sizes="192x192" href="/icons/budgetsco_192x192_v1.png" />
  <link rel="apple-touch-icon" href="/icons/budgetsco_192x192_v1.png" />
  <title>Budgetsco MCP Server</title>
  <style>
    :root {
      color-scheme: light dark;
      --primary: #047857;
      --bg: #ffffff;
      --bg-elevated: #f8fafc;
      --text: #374151;
      --text-strong: #111827;
      --border: #e5e7eb;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #222222;
        --bg-elevated: #2c2c2c;
        --text: #cdcdcd;
        --text-strong: #f3f4f6;
        --border: #383838;
      }
    }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 1.5rem;
      font-family: Inter, system-ui, -apple-system, sans-serif;
      background: var(--bg-elevated);
      color: var(--text);
    }
    .card {
      max-width: 440px;
      padding: 1.75rem;
      border-radius: 14px;
      background: var(--bg);
      border: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 0.75rem; margin-bottom: 1rem; }
    .brand img { width: 44px; height: 44px; border-radius: 10px; }
    h1 { margin: 0; font-size: 1.2rem; color: var(--text-strong); }
    code { word-break: break-all; }
    a { color: var(--primary); }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">
      <img src="/icons/budgetsco_192x192_v1.png" alt="Budgetsco logo" width="44" height="44" />
      <h1>Budgetsco MCP Server</h1>
    </div>
    <p>Streamable HTTP MCP endpoint: <code>${safeMcpUrl}</code></p>
    <p><a href="${escapeHtml(BUDGETSCO_APP_BASE_URL)}">Open Budgetsco</a></p>
  </main>
</body>
</html>`;
}

function resolvePublicUrl(explicitPublicUrl?: string, port = 8080): URL {
  const raw =
    explicitPublicUrl?.trim() ||
    process.env.PUBLIC_URL?.trim() ||
    `http://127.0.0.1:${port}`;
  const parsed = new URL(raw.replace(/\/+$/, ""));
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`PUBLIC_URL must use http or https: "${raw}"`);
  }
  return parsed;
}

function sendInternalServerError(res: ServerResponse): void {
  if (!res.headersSent) {
    sendJson(res, 500, {
      error: {
        code: -32603,
        message: "Internal server error",
      },
      id: null,
      jsonrpc: "2.0",
    });
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

if (isMainModule()) {
  const port = parsePort();
  const host = process.env.HOST ?? "0.0.0.0";
  const httpServer = createHttpServer({ port });

  httpServer.listen(port, host, () => {
    console.error(
      `Budgetsco MCP HTTP server listening on http://${host}:${port}/mcp`,
    );
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    console.error("Shutting down HTTP server...");
    const forceExitTimer = setTimeout(() => {
      console.error("Forced shutdown after timeout");
      process.exit(1);
    }, 4000);
    forceExitTimer.unref();

    httpServer.closeIdleConnections();
    httpServer.close(() => {
      clearTimeout(forceExitTimer);
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
