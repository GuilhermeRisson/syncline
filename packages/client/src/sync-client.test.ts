import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import {
  mergeRow,
  type PullResponse,
  type PushRequest,
  type PushResponse,
  type SyncedRow,
} from "@synclinejs/core";
import { BetterSqliteStorage } from "./storage/better-sqlite.js";
import { SyncClient } from "./sync-client.js";
import type { Transport } from "./transport.js";

/**
 * Servidor falso em memória: faz o mesmo que o router de verdade
 * (merge + _seq), só que sem MySQL. Tem um "interruptor" de rede.
 */
class FakeServer implements Transport {
  offline = false;
  pushCalls = 0;
  pageSize = 500;
  rejectAll = false;
  private seq = 0;
  readonly rows = new Map<string, { table: string; row: SyncedRow; seq: number }>();

  async push(req: PushRequest): Promise<PushResponse> {
    this.pushCalls++;
    if (this.offline) throw new Error("offline");
    if (this.rejectAll) {
      return {
        acks: [],
        rejected: req.ops.map((op) => ({ opId: op.opId, reason: "unknown_table" as const })),
        serverTime: 0,
      };
    }
    for (const op of req.ops) {
      const key = `${op.table}:${op.rowId}`;
      const merged = mergeRow(this.rows.get(key)?.row, op);
      this.rows.set(key, { table: op.table, row: merged, seq: ++this.seq });
    }
    return { acks: req.ops.map((op) => op.opId), rejected: [], serverTime: 0 };
  }

  async pull(since: number, limit: number): Promise<PullResponse> {
    if (this.offline) throw new Error("offline");
    const all = [...this.rows.values()].filter((r) => r.seq > since).sort((a, b) => a.seq - b.seq);
    const page = all.slice(0, Math.min(limit, this.pageSize));
    return {
      changes: page.map((r) => ({ table: r.table, row: r.row })),
      nextCursor: page.at(-1)?.seq ?? since,
      hasMore: all.length > page.length,
    };
  }
}

let time: number;
let server: FakeServer;

function makeClient(clientId: string) {
  const storage = new BetterSqliteStorage(new Database(":memory:"));
  const client = new SyncClient({
    clientId,
    storage,
    transport: server,
    now: () => time,
    backoff: { baseMs: 1000, maxMs: 60_000 },
    onRejected: () => {},
  });
  return { client, storage };
}

beforeEach(() => {
  time = 1_000_000;
  server = new FakeServer();
});

describe("write / remove (offline, local only)", () => {
  it("write saves the row locally and queues the op", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "Comprar pão" });

    expect((await storage.getRow("tasks", "t1"))?.values).toEqual({ title: "Comprar pão" });
    const pending = await storage.pendingOps(10, time);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.patch).toEqual({ title: "Comprar pão" });
    expect(pending[0]?.clocks.title).toMatch(/^\d{15}:\d{5}:a$/);
  });

  it("a second write merges into the same row", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "Comprar pão", done: false });
    time += 10;
    await client.write("tasks", "t1", { done: true });

    expect((await storage.getRow("tasks", "t1"))?.values).toEqual({ title: "Comprar pão", done: true });
    expect(await storage.pendingOps(10, time)).toHaveLength(2);
  });

  it("each write gets a later clock, even in the same millisecond", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "1" });
    await client.write("tasks", "t1", { title: "2" });

    expect((await storage.getRow("tasks", "t1"))?.values.title).toBe("2");
  });

  it("remove marks the row as deleted", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "x" });
    await client.remove("tasks", "t1");

    expect((await storage.getRow("tasks", "t1"))?.deleted).toBe(true);
    const pending = await storage.pendingOps(10, time);
    expect(pending.at(-1)?.delete).toBe(true);
  });
});

describe("sync: push", () => {
  it("sends the queue to the server and empties it", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "Comprar pão" });
    await client.sync();

    expect(server.rows.get("tasks:t1")?.row.values).toEqual({ title: "Comprar pão" });
    expect(await storage.pendingOps(10, time)).toHaveLength(0);
  });

  it("offline: keeps the op and schedules a retry", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "x" });

    server.offline = true;
    await client.sync();

    // ainda na fila, mas escondida até o horário do retry
    expect(await storage.pendingOps(10, time)).toHaveLength(0);
    expect(await storage.pendingOps(10, time + 1000)).toHaveLength(1);
  });

  it("back online: the retry goes through", async () => {
    const { client, storage } = makeClient("a");
    await client.write("tasks", "t1", { title: "x" });

    server.offline = true;
    await client.sync();
    server.offline = false;
    time += 1000;
    await client.sync();

    expect(server.rows.has("tasks:t1")).toBe(true);
    expect(await storage.pendingOps(10, time)).toHaveLength(0);
  });

  it("does not call the server before the retry time", async () => {
    const { client } = makeClient("a");
    await client.write("tasks", "t1", { title: "x" });

    server.offline = true;
    await client.sync(); // 1ª chamada, falha
    await client.sync(); // ainda no backoff: nem chama
    expect(server.pushCalls).toBe(1);
  });

  it("rejected ops leave the queue and are reported", async () => {
    const rejected: string[] = [];
    const storage = new BetterSqliteStorage(new Database(":memory:"));
    const client = new SyncClient({
      clientId: "a",
      storage,
      transport: server,
      now: () => time,
      onRejected: (r) => rejected.push(...r.map((x) => x.reason)),
    });
    server.rejectAll = true;

    await client.write("tasks", "t1", { title: "x" });
    await client.sync();

    expect(rejected).toEqual(["unknown_table"]);
    expect(await storage.pendingOps(10, time)).toHaveLength(0);
  });
});

describe("sync: pull", () => {
  it("brings changes made by another client", async () => {
    const a = makeClient("a");
    const b = makeClient("b");

    await a.client.write("tasks", "t1", { title: "Comprar pão" });
    await a.client.sync();
    await b.client.sync();

    expect((await b.storage.getRow("tasks", "t1"))?.values).toEqual({ title: "Comprar pão" });
  });

  it("saves the cursor so the next pull starts from there", async () => {
    const a = makeClient("a");
    const b = makeClient("b");

    await a.client.write("tasks", "t1", { title: "x" });
    await a.client.sync();
    await b.client.sync();

    expect(await b.storage.getMeta("cursor")).toBe("1");
  });

  it("follows hasMore through several pages", async () => {
    const a = makeClient("a");
    const b = makeClient("b");
    server.pageSize = 2;

    for (let i = 1; i <= 5; i++) await a.client.write("tasks", `t${i}`, { title: `task ${i}` });
    await a.client.sync();
    await b.client.sync();

    for (let i = 1; i <= 5; i++) {
      expect((await b.storage.getRow("tasks", `t${i}`))?.values.title).toBe(`task ${i}`);
    }
    expect(await b.storage.getMeta("cursor")).toBe("5");
  });

  it("offline edits to different fields both survive on both clients", async () => {
    const a = makeClient("a");
    const b = makeClient("b");

    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    time += 100;
    await a.client.write("tasks", "t1", { title: "Comprar leite" });
    await b.client.write("tasks", "t1", { done: true });

    await a.client.sync();
    await b.client.sync();
    await a.client.sync();

    const expected = { title: "Comprar leite", done: true };
    expect((await a.storage.getRow("tasks", "t1"))?.values).toEqual(expected);
    expect((await b.storage.getRow("tasks", "t1"))?.values).toEqual(expected);
    expect(server.rows.get("tasks:t1")?.row.values).toEqual(expected);
  });

  it("a delete on one client reaches the other", async () => {
    const a = makeClient("a");
    const b = makeClient("b");

    await a.client.write("tasks", "t1", { title: "x" });
    await a.client.sync();
    await b.client.sync();

    await a.client.remove("tasks", "t1");
    await a.client.sync();
    await b.client.sync();

    expect((await b.storage.getRow("tasks", "t1"))?.deleted).toBe(true);
  });
});
