import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { DataSource } from "typeorm";
import type { SyncedRow } from "@synclinejs/core";
import { SyncRow } from "../entities/sync-row.js";
import { createSyncRouter } from "../router.js";
import { createTestDataSource, resetTables } from "./db.js";

/*
 * Sobe o servidor de sync de verdade (Express + MySQL de teste) numa porta
 * livre. Usado pelos testes e2e em tests/e2e.
 */

export interface TestServer {
  /** Ex.: "http://127.0.0.1:54321" */
  url: string;
  dataSource: DataSource;
  /** Lê uma linha direto do banco, no mesmo formato do cliente. */
  getRow(table: string, id: string): Promise<SyncedRow | undefined>;
  /** Apaga tudo entre um teste e outro. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startTestServer(tables = ["tasks"]): Promise<TestServer> {
  const dataSource = await createTestDataSource();

  const app = express();
  app.use(express.json());
  app.use(createSyncRouter({ dataSource, tables }));

  // porta 0 = o sistema escolhe uma livre
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    dataSource,

    async getRow(table, id) {
      const row = await dataSource.manager.findOneBy(SyncRow, { tableName: table, id });
      if (!row) return undefined;
      return { id: row.id, values: row.values, clocks: row.clocks, deleted: row.deleted };
    },

    reset: () => resetTables(dataSource),

    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await dataSource.destroy();
    },
  };
}
