import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpTransport } from "./http-transport.js";

// Troca o fetch global por um falso que devolve `body` com o `status` dado.
function mockFetch(status: number, body: unknown) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const transport = new HttpTransport("https://api.test", { Authorization: "Bearer abc" });

describe("push", () => {
  it("POSTs the request as JSON to /sync/push", async () => {
    const fetchMock = mockFetch(200, { acks: ["op-1"], rejected: [], serverTime: 123 });
    const req = { clientId: "a", ops: [] };

    const res = await transport.push(req);

    expect(res).toEqual({ acks: ["op-1"], rejected: [], serverTime: 123 });
    expect(fetchMock).toHaveBeenCalledWith("https://api.test/sync/push", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer abc" },
      body: JSON.stringify(req),
    });
  });

  it("throws when the server answers with an error", async () => {
    mockFetch(500, { error: "boom" });
    await expect(transport.push({ clientId: "a", ops: [] })).rejects.toThrow("HTTP 500");
  });

  it("throws when there is no network", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(transport.push({ clientId: "a", ops: [] })).rejects.toThrow();
  });
});

describe("pull", () => {
  it("GETs /sync/pull with since and limit in the query string", async () => {
    const fetchMock = mockFetch(200, { changes: [], nextCursor: 42, hasMore: false });

    const res = await transport.pull(10, 500);

    expect(res).toEqual({ changes: [], nextCursor: 42, hasMore: false });
    expect(fetchMock).toHaveBeenCalledWith("https://api.test/sync/pull?since=10&limit=500", {
      headers: { Authorization: "Bearer abc" },
    });
  });

  it("throws when the server answers with an error", async () => {
    mockFetch(401, { error: "unauthorized" });
    await expect(transport.pull(0, 500)).rejects.toThrow("HTTP 401");
  });
});
