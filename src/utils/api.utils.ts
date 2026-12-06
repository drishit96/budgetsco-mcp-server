import { AsyncLocalStorage } from "node:async_hooks";

import { BUDGETSCO_API_BASE_URL } from "./urls.js";

interface ApiRequestConfig {
  body?: unknown;
  method?: "DELETE" | "GET" | "POST";
  path: string;
  queryParams?: Record<string, string[]>;
}

interface ApiResponse<T = unknown> {
  data: T;
  status: number;
  statusText: string;
}

/**
 * Error thrown when the upstream Budgetsco API responds with a non-2xx HTTP status.
 */
export class ApiError extends Error {
  readonly body: unknown;
  readonly status: number;
  readonly statusText: string;

  constructor(params: { body: unknown; status: number; statusText: string }) {
    super(JSON.stringify(params));
    this.name = "ApiError";
    this.body = params.body;
    this.status = params.status;
    this.statusText = params.statusText;
  }
}

const accessTokenStorage = new AsyncLocalStorage<string>();

export async function callApi<T>({
  body,
  method = "GET",
  path,
  queryParams,
}: ApiRequestConfig): Promise<ApiResponse<T>> {
  const url = new URL(`${getApiBaseUrl()}${path}`);

  if (queryParams) {
    Object.entries(queryParams).forEach(([key, values]) => {
      values.forEach((value) => {
        url.searchParams.append(key, value);
      });
    });
  }

  const response = await fetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${getAccessToken()}`,
      "Content-Type": "application/json",
    },
    method,
    signal: AbortSignal.timeout(30_000),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const contentType = response.headers.get("content-type");
  const isJson = contentType && contentType.includes("application/json");

  let responseBody;
  try {
    responseBody = isJson ? await response.json() : await response.text();
  } catch {
    responseBody = { message: "Failed to parse response" };
  }

  if (!response.ok) {
    throw new ApiError({
      body: responseBody,
      status: response.status,
      statusText: response.statusText,
    });
  }

  return {
    data: responseBody as T,
    status: response.status,
    statusText: response.statusText,
  };
}

/**
 * Runs a function within an async context bound to the given Budgetsco access token.
 */
export function runWithAccessToken<T>(token: string, fn: () => T): T {
  return accessTokenStorage.run(token, fn);
}

function getAccessToken(): string {
  const token =
    accessTokenStorage.getStore() ?? process.env.BUDGETSCO_ACCESS_TOKEN;

  if (!token) {
    throw new Error(
      "Missing Budgetsco access token. Provide a Bearer token or set BUDGETSCO_ACCESS_TOKEN.",
    );
  }

  return token;
}

function getApiBaseUrl(): string {
  const configured =
    process.env.BUDGETSCO_API_URL?.trim() || BUDGETSCO_API_BASE_URL;
  return configured.replace(/\/+$/, "");
}
