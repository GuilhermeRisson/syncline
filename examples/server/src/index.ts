import "reflect-metadata";
import { existsSync } from "node:fs";
import express from "express";
import mysql from "mysql2/promise";
import { DataSource } from "typeorm";
import { createSyncRouter, syncEntities, SyncRow } from "@synclinejs/server";

/*
 * Servidor de exemplo para o app examples/todo-app.
 * Usa o mesmo .env da raiz do repo (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD),
 * mas num banco próprio: syncline_example (troque com EXAMPLE_DB_NAME).
 *
 * Rode com: pnpm --filter @synclinejs/example-server dev
 */

const envFile = new URL("../../../.env", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

const db = {
  host: process.env.DB_HOST ?? "127.0.0.1",
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? "root",
  password: process.env.DB_PASSWORD ?? "",
  database: process.env.EXAMPLE_DB_NAME ?? "syncline_example",
};
const port = Number(process.env.PORT ?? 3000);

// 1. cria o banco se ainda não existir
const conn = await mysql.createConnection({ host: db.host, port: db.port, user: db.user, password: db.password });
await conn.query(`CREATE DATABASE IF NOT EXISTS \`${db.database}\``);
await conn.end();

// 2. conecta com TypeORM e cria as tabelas do sync
const dataSource = new DataSource({
  type: "mysql",
  ...db,
  username: db.user,
  entities: syncEntities,
  synchronize: true, // só para o exemplo; em produção use migrations
});
await dataSource.initialize();
await dataSource.query("INSERT IGNORE INTO sync_counter (id, value) VALUES (1, 0)");

// 3. sobe o Express com o router do syncline
const app = express();
app.use(express.json());

app.use((req, _res, next) => {
  console.log(`${new Date().toLocaleTimeString()} ${req.method} ${req.url}`);
  next();
});

app.use(createSyncRouter({ dataSource, tables: ["tasks"] }));

// Para conferir no navegador o que está no servidor
app.get("/debug/rows", async (_req, res) => {
  const rows = await dataSource.manager.find(SyncRow, { order: { seq: "ASC" } });
  res.json(rows);
});

app.listen(port, "0.0.0.0", () => {
  console.log(`syncline example server on http://0.0.0.0:${port}`);
  console.log("No celular, use o IP da sua máquina na rede (ex.: http://192.168.0.10:3000)");
});
