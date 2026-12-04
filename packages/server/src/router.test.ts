import express from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { serialize, type Operation, type PullResponse, type PushResponse } from "@synclinejs/core";
import { createSyncRouter } from "./router.js";
import { createTestDataSource, resetTables } from "./test/db.js";

/*
 * Testes do servidor. Precisam de um MySQL de teste (veja o .env.example).
 * Rode com: pnpm test:server
 *
 * Cada teste começa com as tabelas vazias. As funções de ajuda abaixo montam
 * as requisições para você não repetir código.
 */

let dataSource: DataSource;
let app: express.Express;

beforeAll(async () => {
  dataSource = await createTestDataSource();
  app = express();
  app.use(express.json());
  app.use(createSyncRouter({ dataSource, tables: ["tasks"] }));
});

afterAll(async () => {
  await dataSource?.destroy();
});

beforeEach(async () => {
  await resetTables(dataSource);
});

// --- ajudantes ---------------------------------------------------------------

let opCounter = 0;

/** HLC em string, por padrão "agora" no aparelho A. */
const h = (wallTime = Date.now(), counter = 0, nodeId = "A") =>
  serialize({ wallTime, counter, nodeId });

/** Monta uma op com o mesmo HLC para todos os campos do patch. */
function op(
  rowId: string,
  patch: Record<string, unknown>,
  clock = h(),
  extra: Partial<Operation> = {},
): Operation {
  opCounter += 1;
  const clocks = Object.fromEntries(Object.keys(patch).map((campo) => [campo, clock]));
  return {
    opId: `00000000-0000-4000-8000-${String(opCounter).padStart(12, "0")}`,
    table: "tasks",
    rowId,
    patch,
    clocks,
    ...extra,
  };
}

async function push(ops: Operation[], clientId = "phone-A"): Promise<PushResponse> {
  const res = await request(app).post("/sync/push").send({ clientId, ops });
  expect(res.status).toBe(200);
  return res.body as PushResponse;
}

async function pull(since = 0, limit?: number): Promise<PullResponse> {
  const query = limit === undefined ? { since } : { since, limit };
  const res = await request(app).get("/sync/pull").query(query);
  expect(res.status).toBe(200);
  return res.body as PullResponse;
}

// --- push ----------------------------------------------------------------------

describe("POST /sync/push", () => {
  it("applies ops and returns their opIds in acks", async () => {
    const o1 = op("t1", { title: "Comprar pão", done: false });
    const o2 = op("t2", { title: "Lavar o carro", done: false });

    const res = await push([o1, o2]);

    expect(res.acks).toEqual([o1.opId, o2.opId]);
    expect(res.rejected).toEqual([]);

    const { changes } = await pull();
    expect(changes.map((c) => c.row.id).sort()).toEqual(["t1", "t2"]);
    expect(changes.find((c) => c.row.id === "t1")).toMatchObject({
      table: "tasks",
      row: { id: "t1", values: { title: "Comprar pão", done: false }, deleted: false },
    });
  });

  it("returns the server clock in serverTime", async () => {
    const before = Date.now();
    const res = await push([op("t1", { title: "x" })]);
    expect(res.serverTime).toBeGreaterThanOrEqual(before);
    expect(res.serverTime).toBeLessThanOrEqual(Date.now());
  });

  it("pushing the same batch twice changes nothing the second time", async () => {
    const batch = [op("t1", { title: "Comprar pão" }), op("t2", { title: "Lavar o carro" })];

    await push(batch);
    const first = await pull();

    // A rede caiu antes da resposta chegar, e o celular manda o mesmo lote de novo.
    const again = await push(batch);
    const second = await pull();

    expect(again.acks).toEqual(batch.map((o) => o.opId)); // continua confirmando
    expect(second).toEqual(first); // mas nada mudou (nem o _seq)
  });

  it("merges edits from two phones on different fields of the same row", async () => {
    await push([op("t1", { title: "Comprar pão", done: false }, h(1000, 0, "A"))], "phone-A");

    await push([op("t1", { title: "Comprar pão integral" }, h(2000, 0, "A"))], "phone-A");
    await push([op("t1", { done: true }, h(2000, 0, "B"))], "phone-B");

    const { changes } = await pull();
    expect(changes).toHaveLength(1);
    expect(changes[0]?.row.values).toEqual({ title: "Comprar pão integral", done: true });
  });

  it("an older write arriving late does not overwrite a newer one", async () => {
    await push([op("t1", { title: "nova" }, h(2000))]);
    await push([op("t1", { title: "velha" }, h(1000, 0, "B"))], "phone-B");

    const { changes } = await pull();
    expect(changes[0]?.row.values.title).toBe("nova");
  });

  it("delete wins over later edits", async () => {
    await push([op("t1", { title: "Comprar pão" }, h(1000))]);
    await push([op("t1", {}, h(2000), { delete: true })]);
    await push([op("t1", { title: "editada depois" }, h(3000, 0, "B"))], "phone-B");

    const { changes } = await pull();
    expect(changes[0]?.row.deleted).toBe(true);
  });

  it("rejects ops for tables that are not in `tables`", async () => {
    const ok = op("t1", { title: "x" });
    const bad = op("u1", { name: "x" }, h(), { table: "users" });

    const res = await push([ok, bad]);

    expect(res.acks).toEqual([ok.opId]);
    expect(res.rejected).toEqual([{ opId: bad.opId, reason: "unknown_table" }]);
  });

  it("rejects ops whose HLC is too far ahead of the server clock", async () => {
    const ok = op("t1", { title: "x" });
    const fromTheFuture = op("t2", { title: "y" }, h(Date.now() + 60 * 60 * 1000)); // 1 h no futuro

    const res = await push([ok, fromTheFuture]);

    expect(res.acks).toEqual([ok.opId]);
    expect(res.rejected).toEqual([{ opId: fromTheFuture.opId, reason: "clock_too_far_ahead" }]);
    const { changes } = await pull();
    expect(changes.map((c) => c.row.id)).toEqual(["t1"]); // a do futuro não foi gravada
  });
});

// --- pull ----------------------------------------------------------------------

describe("GET /sync/pull", () => {
  it("returns nothing and keeps the cursor when there are no changes", async () => {
    expect(await pull(0)).toEqual({ changes: [], nextCursor: 0, hasMore: false });
  });

  it("returns changes in _seq order with nextCursor and hasMore", async () => {
    await push([op("t1", { title: "1" })]);
    await push([op("t2", { title: "2" })]);
    await push([op("t3", { title: "3" })]);

    const page1 = await pull(0, 2);
    expect(page1.changes.map((c) => c.row.id)).toEqual(["t1", "t2"]);
    expect(page1.hasMore).toBe(true);

    const page2 = await pull(page1.nextCursor, 2);
    expect(page2.changes.map((c) => c.row.id)).toEqual(["t3"]);
    expect(page2.hasMore).toBe(false);

    const page3 = await pull(page2.nextCursor, 2);
    expect(page3).toEqual({ changes: [], nextCursor: page2.nextCursor, hasMore: false });
  });

  it("does not lose rows changed in the same batch when paginating", async () => {
    // Um lote só com 3 linhas, lido de 2 em 2. Se as 3 tivessem o mesmo _seq,
    // a segunda página pularia a terceira linha.
    await push([op("t1", { title: "1" }), op("t2", { title: "2" }), op("t3", { title: "3" })]);

    const page1 = await pull(0, 2);
    const page2 = await pull(page1.nextCursor, 2);

    const ids = [...page1.changes, ...page2.changes].map((c) => c.row.id);
    expect(ids).toEqual(["t1", "t2", "t3"]);
  });

  it("an edited row moves to the end and shows up again after the cursor", async () => {
    await push([op("t1", { title: "1" }, h(1000))]);
    await push([op("t2", { title: "2" }, h(1000))]);
    const { nextCursor } = await pull();

    await push([op("t1", { title: "1 editada" }, h(2000))]);

    const { changes } = await pull(nextCursor);
    expect(changes.map((c) => c.row.id)).toEqual(["t1"]);
    expect(changes[0]?.row.values.title).toBe("1 editada");
  });
});
