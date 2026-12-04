import type { PullResponse, PushRequest, PushResponse } from "@synclinejs/core";
import type { Transport } from "./transport.js";

export class HttpTransport implements Transport {
  constructor(
    private readonly baseUrl: string,
    private readonly headers: Record<string, string> = {},
  ) {}

  async push(req: PushRequest): Promise<PushResponse> {
    const res = await fetch(`${this.baseUrl}/sync/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...this.headers },
      body: JSON.stringify(req),
    });
    if (!res.ok) throw new Error(`push failed: HTTP ${res.status}`);
    return (await res.json()) as PushResponse;
  }

  async pull(since: number, limit: number): Promise<PullResponse> {
    const res = await fetch(`${this.baseUrl}/sync/pull?since=${since}&limit=${limit}`, {headers: this.headers,});
    if (!res.ok) throw new Error(`pull failed: HTTP ${res.status}`);
    return (await res.json()) as PullResponse;
  }
}