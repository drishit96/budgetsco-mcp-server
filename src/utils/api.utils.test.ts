import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, callApi, runWithAccessToken } from "./api.utils.js";
import { BUDGETSCO_API_BASE_URL } from "./urls.js";

describe("api.utils", () => {
  const originalToken = process.env.BUDGETSCO_ACCESS_TOKEN;
  const originalApiUrl = process.env.BUDGETSCO_API_URL;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    delete process.env.BUDGETSCO_ACCESS_TOKEN;
    delete process.env.BUDGETSCO_API_URL;
    fetchMock.mockResolvedValue({
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ ok: true }),
      ok: true,
      status: 200,
      statusText: "OK",
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    if (originalToken !== undefined) {
      process.env.BUDGETSCO_ACCESS_TOKEN = originalToken;
    } else {
      delete process.env.BUDGETSCO_ACCESS_TOKEN;
    }
    if (originalApiUrl !== undefined) {
      process.env.BUDGETSCO_API_URL = originalApiUrl;
    } else {
      delete process.env.BUDGETSCO_API_URL;
    }
  });

  it("uses token from runWithAccessToken over env variable", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";

    await runWithAccessToken("request-token", () =>
      callApi({ path: "/currency/get" }),
    );

    expect(fetchMock).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer request-token",
        }),
      }),
    );
  });

  it("falls back to BUDGETSCO_ACCESS_TOKEN env variable", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";

    await callApi({ path: "/currency/get" });

    expect(fetchMock).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer env-token",
        }),
      }),
    );
  });

  it("uses BUDGETSCO_API_URL when configured", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";
    process.env.BUDGETSCO_API_URL = "http://localhost:8080/api/";

    await callApi({ path: "/currency/get" });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8080/api/currency/get",
      expect.any(Object),
    );
  });

  it("falls back to default API URL when BUDGETSCO_API_URL is empty or whitespace", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";
    process.env.BUDGETSCO_API_URL = "   ";

    await callApi({ path: "/currency/get" });

    expect(fetchMock).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.any(Object),
    );
  });

  it("passes an AbortSignal timeout to fetch", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";

    await callApi({ path: "/currency/get" });

    expect(fetchMock).toHaveBeenCalledWith(
      `${BUDGETSCO_API_BASE_URL}/currency/get`,
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("throws if no access token is available", async () => {
    await expect(callApi({ path: "/currency/get" })).rejects.toThrow(
      "Missing Budgetsco access token",
    );
  });

  it("throws ApiError with status and body on non-2xx responses", async () => {
    process.env.BUDGETSCO_ACCESS_TOKEN = "env-token";
    fetchMock.mockResolvedValue({
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ error: "Unauthorized" }),
      ok: false,
      status: 401,
      statusText: "Unauthorized",
    });

    await expect(callApi({ path: "/currency/get" })).rejects.toMatchObject({
      body: { error: "Unauthorized" },
      name: "ApiError",
      status: 401,
      statusText: "Unauthorized",
    });
    await expect(callApi({ path: "/currency/get" })).rejects.toBeInstanceOf(
      ApiError,
    );
  });
});
