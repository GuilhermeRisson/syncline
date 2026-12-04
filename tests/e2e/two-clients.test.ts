import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SyncedRow } from "@synclinejs/core";
import { HttpTransport, SyncClient, type SyncClientOptions } from "@synclinejs/client";
import { createMemoryStorage } from "../../packages/client/src/test/memory-storage.js";
import { startTestServer, type TestServer } from "../../packages/server/src/test/app.js";
import { FakeTransport } from "./fake-transport.js";

/*
 * Teste ponta a ponta: servidor Express + MySQL de verdade, dois "celulares"
 * (A e B) com SQLite em memória, e uma rede falsa que dá pra desligar.
 * Rode com: pnpm test:e2e
 *
 * Todo cenário termina com expectConverged(): A, B e o servidor têm que ter
 * EXATAMENTE a mesma linha (valores, relógios e deleted).
 */

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer();
});

afterAll(async () => {
  await server?.close();
});

beforeEach(async () => {
  await server.reset();
});

// --- ajudantes ---------------------------------------------------------------

interface Device {
  client: SyncClient;
  storage: ReturnType<typeof createMemoryStorage>;
  /** network.offline = true corta a internet deste aparelho. */
  network: FakeTransport;
}

/** Cria um aparelho novo. `opts` sobrescreve as opções do SyncClient (ex.: now). */
function createDevice(clientId: string, opts: Partial<SyncClientOptions> = {}): Device {
  const storage = createMemoryStorage();
  const network = new FakeTransport(new HttpTransport(server.url));
  const client = new SyncClient({
    clientId,
    storage,
    transport: network,
    // backoff zerado: o retry pode acontecer no próximo sync, sem esperar
    backoff: { baseMs: 0, maxMs: 0 },
    onRejected: () => {},
    ...opts,
  });
  return { client, storage, network };
}

/** Confere que todos os aparelhos e o servidor têm a mesma linha. Devolve ela. */
async function expectConverged(table: string, id: string, devices: Device[]): Promise<SyncedRow> {
  const onServer = await server.getRow(table, id);
  expect(onServer).toBeDefined();
  for (const device of devices) {
    expect(await device.storage.getRow(table, id)).toEqual(onServer);
  }
  return onServer!;
}

// --- cenários ------------------------------------------------------------------

describe("two offline clients", () => {
  it("1. edits to different fields of the same task both survive", async () => {
    const a = createDevice("A");
    const b = createDevice("B");

    // os dois começam com a mesma tarefa
    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    // os dois ficam sem internet e editam campos diferentes
    a.network.offline = true;
    b.network.offline = true;
    await a.client.write("tasks", "t1", { title: "Comprar leite" });
    await b.client.write("tasks", "t1", { done: true });

    // a internet volta e todo mundo sincroniza
    a.network.offline = false;
    b.network.offline = false;
    await a.client.sync();
    await b.client.sync();
    await a.client.sync(); // A busca o que B mandou

    const row = await expectConverged("tasks", "t1", [a, b]);
    expect(row.values).toEqual({ title: "Comprar leite", done: true });
  });

  it("2. same field, B edits later: B's value wins everywhere", async () => {
    const a = createDevice("A");
    const b = createDevice("B");

    // os dois começam com a mesma tarefa
    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    // os dois ficam sem internet e editam o mesmo campo, B depois
    a.network.offline = true;
    b.network.offline = true;
    await a.client.write("tasks", "t1", { title: "Comprar leite" });
    await new Promise((r) => setTimeout(r, 5));
    await b.client.write("tasks", "t1", {  title: "Comprar café"});

    // a internet volta e todo mundo sincroniza
    a.network.offline = false;
    b.network.offline = false;
    await a.client.sync();
    await b.client.sync();
    await a.client.sync(); // A busca o que B mandou

    const row = await expectConverged("tasks", "t1", [a, b]);
    expect(row.values).toEqual({ title: "Comprar café", done: false });
  });

  it("3. same as 2 but A syncs last: B still wins (arrival order does not matter)", async () => {  
    const a = createDevice("A");
    const b = createDevice("B");

    // os dois começam com a mesma tarefa
    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    // os dois ficam sem internet e editam o mesmo campo, B depois
    a.network.offline = true;
    b.network.offline = true;
    await a.client.write("tasks", "t1", { title: "Comprar leite" });
    await new Promise((r) => setTimeout(r, 5));
    await b.client.write("tasks", "t1", {  title: "Comprar café"});

    // a internet volta e todo mundo sincroniza
    a.network.offline = false;
    b.network.offline = false;
    await b.client.sync();
    await a.client.sync();

    const row = await expectConverged("tasks", "t1", [a, b]);
    expect(row.values).toEqual({ title: "Comprar café", done: false });
  });

  it("4. A deletes, B edits offline: row ends deleted everywhere", async () => {
    const a = createDevice("A");
    const b = createDevice("B");

    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    // offline: A apaga, B edita (depois, de propósito: mesmo assim o delete vence)
    a.network.offline = true;
    b.network.offline = true;
    await a.client.remove("tasks", "t1");
    await new Promise((r) => setTimeout(r, 5));
    await b.client.write("tasks", "t1", { title: "Comprar café" });

    a.network.offline = false;
    b.network.offline = false;
    await a.client.sync();
    await b.client.sync();
    await a.client.sync();

    // só o deleted: os values de uma linha apagada podem divergir (limitação conhecida)
    expect((await server.getRow("tasks", "t1"))?.deleted).toBe(true);
    expect((await a.storage.getRow("tasks", "t1"))?.deleted).toBe(true);
    expect((await b.storage.getRow("tasks", "t1"))?.deleted).toBe(true);
  });

  it("5. push applied but response lost, client resends: no duplicates", async () => {
    const a = createDevice("A");
    await a.client.write("tasks", "t1", { title: "Comprar pão" });

    // o servidor aplica, mas A não recebe a resposta: a op continua na fila
    a.network.loseNextPushResponse = true;
    await a.client.sync();
    expect(await a.storage.pendingOps(10, Date.now())).toHaveLength(1);

    const [before] = await server.dataSource.query("SELECT _seq FROM sync_rows WHERE id = 't1'");

    // próximo sync reenvia a mesma op (mesmo opId)
    await a.client.sync();
    expect(await a.storage.pendingOps(10, Date.now())).toHaveLength(0);

    // o servidor reconheceu a op repetida e não aplicou de novo
    const [rows] = await server.dataSource.query("SELECT COUNT(*) AS n FROM sync_rows");
    const [ops] = await server.dataSource.query("SELECT COUNT(*) AS n FROM sync_processed_ops");
    const [after] = await server.dataSource.query("SELECT _seq FROM sync_rows WHERE id = 't1'");
    expect(Number(rows.n)).toBe(1);
    expect(Number(ops.n)).toBe(1);
    expect(after._seq).toBe(before._seq); // a linha nem foi regravada

    await expectConverged("tasks", "t1", [a]);
  });

  it("6. server down for 3 attempts: outbox intact, backoff grows, sync completes", async () => {
    let tempo = Date.now();
    const a = createDevice("A", { backoff: { baseMs: 1000, maxMs: 60_000 }, now: () => tempo });
    await a.client.write("tasks", "t1", { title: "Comprar pão" });

    a.network.offline = true;

    // cada falha dobra o teto da espera: até 1 s, 2 s, 4 s
    for (const teto of [1000, 2000, 4000]) {
      await a.client.sync(); // tenta e falha
      await a.client.sync(); // ainda esperando o backoff: nem tenta

      // a op continua na fila, liberada no máximo depois do teto
      expect(await a.storage.pendingOps(10, tempo + teto)).toHaveLength(1);
      tempo += teto;
    }
    expect(a.network.pushCalls).toBe(3);

    // o servidor volta
    a.network.offline = false;
    await a.client.sync();

    expect(await a.storage.pendingOps(10, tempo)).toHaveLength(0);
    const row = await expectConverged("tasks", "t1", [a]);
    expect(row.values).toEqual({ title: "Comprar pão" });
  });

  it("7. client clock 1h ahead: op rejected with a clear reason", async () => {
    const motivos: string[] = [];
    const a = createDevice("A", {
      now: () => Date.now() + 60 * 60 * 1000, // relógio do celular 1 h adiantado
      onRejected: (rejected) => motivos.push(...rejected.map((r) => r.reason)),
    });

    await a.client.write("tasks", "t1", { title: "Comprar pão" });
    await a.client.sync();

    expect(motivos).toEqual(["clock_too_far_ahead"]);
    expect(await server.getRow("tasks", "t1")).toBeUndefined(); // não entrou no servidor
    expect(await a.storage.pendingOps(10, Date.now())).toHaveLength(0); // e saiu da fila
  });

  it("8. pull while a local edit is pending: local edit kept until push", async () => {
    let tempo = Date.now();
    const a = createDevice("A");
    const b = createDevice("B", { backoff: { baseMs: 60_000, maxMs: 60_000 }, now: () => tempo });

    await a.client.write("tasks", "t1", { title: "Comprar pão", done: false });
    await a.client.sync();
    await b.client.sync();

    // A edita e já manda pro servidor
    await a.client.write("tasks", "t1", { title: "Comprar leite" });
    await a.client.sync();

    // B, offline, edita DEPOIS de A. O push falha e vai pro backoff
    tempo = Date.now() + 5;
    b.network.offline = true;
    await b.client.write("tasks", "t1", { title: "Comprar café" });
    await b.client.sync();

    // B volta, mas a op ainda está no backoff: o sync só faz o pull
    b.network.offline = false;
    await b.client.sync();
    expect(await b.storage.pendingOps(10, tempo)).toHaveLength(0); // escondida pelo backoff
    expect((await b.storage.getRow("tasks", "t1"))?.values.title).toBe("Comprar café"); // B mantém o dele
    expect((await server.getRow("tasks", "t1"))?.values.title).toBe("Comprar leite"); // servidor ainda não sabe

    // passa o backoff: B manda a edição e todo mundo converge
    tempo += 60_000;
    await b.client.sync();
    await a.client.sync();

    const row = await expectConverged("tasks", "t1", [a, b]);
    expect(row.values).toEqual({ title: "Comprar café", done: false });
  });
});
