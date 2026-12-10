import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import type { Operation, SyncedRow } from "@synclinejs/core";
import { ExpoSqliteStorage, type ExpoSqliteDatabase } from "./expo-sqlite.js";

/**
 * Imita a API assíncrona do expo-sqlite usando better-sqlite3 em memória.
 * O expo-sqlite só roda dentro de um app Expo; aqui testamos o SQL e a lógica
 * do adapter com os mesmos testes do better-sqlite.test.ts.
 */
function fakeExpoDb(): ExpoSqliteDatabase {
  const db = new Database(":memory:");
  return {
    async execAsync(sql) {
      db.exec(sql);
    },
    async runAsync(sql, params) {
      return db.prepare(sql).run(...params);
    },
    async getFirstAsync<T>(sql: string, params: unknown[]) {
      return (db.prepare(sql).get(...params) ?? null) as T | null;
    },
    async getAllAsync<T>(sql: string, params: unknown[]) {
      return db.prepare(sql).all(...params) as T[];
    },
    async withTransactionAsync(task) {
      db.exec("BEGIN");
      try {
        await task();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function op(opId: string, patch: Record<string, unknown> = { title: "x" }): Operation {
  return { opId, table: "tasks", rowId: "row-1", patch, clocks: { title: "000000000001000:00000:a" } };
}

const row: SyncedRow = {
  id: "row-1",
  values: { title: "Comprar pão", done: false },
  clocks: { title: "000000000001000:00000:a", done: "000000000001000:00000:a" },
  deleted: false,
};

let storage: ExpoSqliteStorage;

beforeEach(async () => {
  // banco novo e vazio em cada teste
  storage = await ExpoSqliteStorage.open(fakeExpoDb());
});

describe("rows", () => {
  it("returns undefined for a row that does not exist", async () => {
    expect(await storage.getRow("tasks", "nope")).toBeUndefined();
  });

  it("saves and reads a row back", async () => {
    await storage.putRow("tasks", row);
    expect(await storage.getRow("tasks", "row-1")).toEqual(row);
  });

  it("updates an existing row instead of duplicating", async () => {
    await storage.putRow("tasks", row);
    await storage.putRow("tasks", { ...row, values: { title: "Comprar leite", done: true }, deleted: true });

    const saved = await storage.getRow("tasks", "row-1");
    expect(saved?.values).toEqual({ title: "Comprar leite", done: true });
    expect(saved?.deleted).toBe(true);
  });

  it("listRows returns the table's rows that are not deleted", async () => {
    await storage.putRow("tasks", row);
    await storage.putRow("tasks", { ...row, id: "row-2" });
    await storage.putRow("tasks", { ...row, id: "row-3", deleted: true });
    await storage.putRow("notes", { ...row, id: "note-1" });

    const rows = await storage.listRows("tasks");
    expect(rows.map((r) => r.id)).toEqual(["row-1", "row-2"]);
    expect(rows[0]).toEqual(row);
  });

  it("keeps the same id in different tables apart", async () => {
    await storage.putRow("tasks", row);
    expect(await storage.getRow("notes", "row-1")).toBeUndefined();
  });
});

describe("outbox", () => {
  it("returns queued ops in insertion order", async () => {
    await storage.enqueue(op("op-1"));
    await storage.enqueue(op("op-2"));
    await storage.enqueue(op("op-3"));

    const pending = await storage.pendingOps(10, Date.now());
    expect(pending.map((o) => o.opId)).toEqual(["op-1", "op-2", "op-3"]);
    expect(pending[0]).toEqual(op("op-1"));
  });

  it("respects the limit", async () => {
    await storage.enqueue(op("op-1"));
    await storage.enqueue(op("op-2"));
    expect(await storage.pendingOps(1, Date.now())).toHaveLength(1);
  });

  it("ack removes ops from the queue", async () => {
    await storage.enqueue(op("op-1"));
    await storage.enqueue(op("op-2"));
    await storage.ack(["op-1"]);

    const pending = await storage.pendingOps(10, Date.now());
    expect(pending.map((o) => o.opId)).toEqual(["op-2"]);
  });

  it("scheduleRetry hides the op until next_attempt_at", async () => {
    await storage.enqueue(op("op-1"));
    await storage.scheduleRetry(["op-1"], 5000);

    expect(await storage.pendingOps(10, 4999)).toHaveLength(0);
    expect(await storage.pendingOps(10, 5000)).toHaveLength(1);
  });

  it("ack and scheduleRetry accept an empty list", async () => {
    await expect(storage.ack([])).resolves.toBeUndefined();
    await expect(storage.scheduleRetry([], 1)).resolves.toBeUndefined();
  });
});

describe("meta", () => {
  it("returns undefined for a missing key", async () => {
    expect(await storage.getMeta("cursor")).toBeUndefined();
  });

  it("sets and overwrites a value", async () => {
    await storage.setMeta("cursor", "10");
    await storage.setMeta("cursor", "42");
    expect(await storage.getMeta("cursor")).toBe("42");
  });
});

describe("transaction", () => {
  it("commits when fn succeeds", async () => {
    const result = await storage.transaction(async () => {
      await storage.setMeta("cursor", "1");
      return "ok";
    });

    expect(result).toBe("ok");
    expect(await storage.getMeta("cursor")).toBe("1");
  });

  it("rolls back everything when fn throws", async () => {
    await expect(
      storage.transaction(async () => {
        await storage.putRow("tasks", row);
        await storage.enqueue(op("op-1"));
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(await storage.getRow("tasks", "row-1")).toBeUndefined();
    expect(await storage.pendingOps(10, Date.now())).toHaveLength(0);
  });
});

describe("open", () => {
  it("can open the same database twice (tables are created only once)", async () => {
    const db = fakeExpoDb();
    const first = await ExpoSqliteStorage.open(db);
    await first.setMeta("cursor", "7");

    const second = await ExpoSqliteStorage.open(db);
    expect(await second.getMeta("cursor")).toBe("7");
  });
});
