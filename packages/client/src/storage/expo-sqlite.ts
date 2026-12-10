import type { Operation, SyncedRow } from "@synclinejs/core";
import type { Storage } from "./types.js";

/*
 * Storage para o celular, usando expo-sqlite.
 * Mesmo SQL e mesmas tabelas do better-sqlite.ts, só que com a API
 * assíncrona do Expo.
 *
 * Uso no app:
 *   import * as SQLite from "expo-sqlite";
 *   const db = await SQLite.openDatabaseAsync("app.db");
 *   const storage = await ExpoSqliteStorage.open(db);
 *
 * No React Native não existe crypto.randomUUID(), então passe um gerador de
 * id para o SyncClient (ex.: expo-crypto):
 *   import * as Crypto from "expo-crypto";
 *   new SyncClient({ ..., storage, generateId: () => Crypto.randomUUID() });
 */

type BindValue = string | number | null | boolean | Uint8Array;

/**
 * The part of expo-sqlite's `SQLiteDatabase` this adapter uses. Declared here
 * so the package does not depend on expo-sqlite's types, and so tests can pass
 * a fake.
 */
export interface ExpoSqliteDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: BindValue[]): Promise<unknown>;
  getFirstAsync<T>(source: string, params: BindValue[]): Promise<T | null>;
  getAllAsync<T>(source: string, params: BindValue[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sync_rows (
    table_name  TEXT NOT NULL,
    id          TEXT NOT NULL,
    values_json TEXT NOT NULL,
    clocks_json TEXT NOT NULL,
    deleted     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (table_name, id)
  );
  CREATE TABLE IF NOT EXISTS sync_outbox (
    op_id           TEXT PRIMARY KEY,
    table_name      TEXT NOT NULL,
    row_id          TEXT NOT NULL,
    payload         TEXT NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export class ExpoSqliteStorage implements Storage {
  private constructor(private readonly db: ExpoSqliteDatabase) {}

  /** Creates the sync tables (if needed) and returns the storage. */
  static async open(db: ExpoSqliteDatabase): Promise<ExpoSqliteStorage> {
    await db.execAsync(SCHEMA);
    return new ExpoSqliteStorage(db);
  }

  async getRow(table: string, id: string): Promise<SyncedRow | undefined> {
    const row = await this.db.getFirstAsync<{
      id: string;
      values_json: string;
      clocks_json: string;
      deleted: number;
    }>("SELECT * FROM sync_rows WHERE table_name = ? AND id = ?", [table, id]);

    if (!row) return undefined;

    return {
      id: row.id,
      values: JSON.parse(row.values_json),
      clocks: JSON.parse(row.clocks_json),
      deleted: row.deleted === 1,
    };
  }

  async listRows(table: string): Promise<SyncedRow[]> {
    const rows = await this.db.getAllAsync<{ id: string; values_json: string; clocks_json: string }>(
      "SELECT * FROM sync_rows WHERE table_name = ? AND deleted = 0 ORDER BY rowid",
      [table],
    );

    return rows.map((row) => ({
      id: row.id,
      values: JSON.parse(row.values_json),
      clocks: JSON.parse(row.clocks_json),
      deleted: false,
    }));
  }

  async putRow(table: string, row: SyncedRow): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO sync_rows (table_name, id, values_json, clocks_json, deleted)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (table_name, id) DO UPDATE SET
         values_json = excluded.values_json,
         clocks_json = excluded.clocks_json,
         deleted     = excluded.deleted`,
      [table, row.id, JSON.stringify(row.values), JSON.stringify(row.clocks), row.deleted ? 1 : 0],
    );
  }

  async enqueue(op: Operation): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO sync_outbox (op_id, table_name, row_id, payload, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [op.opId, op.table, op.rowId, JSON.stringify(op), Date.now()],
    );
  }

  async pendingOps(limit: number, now: number): Promise<Operation[]> {
    const rows = await this.db.getAllAsync<{ payload: string }>(
      `SELECT payload FROM sync_outbox
       WHERE next_attempt_at <= ?
       ORDER BY created_at, rowid
       LIMIT ?`,
      [now, limit],
    );
    return rows.map((r) => JSON.parse(r.payload) as Operation);
  }

  async ack(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    const marks = opIds.map(() => "?").join(", ");
    await this.db.runAsync(`DELETE FROM sync_outbox WHERE op_id IN (${marks})`, opIds);
  }

  async scheduleRetry(opIds: string[], nextAttemptAt: number): Promise<void> {
    if (opIds.length === 0) return;
    const marks = opIds.map(() => "?").join(", ");
    await this.db.runAsync(
      `UPDATE sync_outbox
       SET attempts = attempts + 1, next_attempt_at = ?
       WHERE op_id IN (${marks})`,
      [nextAttemptAt, ...opIds],
    );
  }

  async getMeta(key: string): Promise<string | undefined> {
    const row = await this.db.getFirstAsync<{ value: string }>(
      "SELECT value FROM sync_meta WHERE key = ?",
      [key],
    );
    return row?.value;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO sync_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  /**
   * Uses withTransactionAsync. In expo-sqlite this transaction is not
   * exclusive: other queries running at the same time can end up inside it
   * (and be rolled back with it). Known limitation of v0.1: a write() that
   * runs while sync() is applying a pull page shares that transaction.
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    let result!: T;
    await this.db.withTransactionAsync(async () => {
      result = await fn();
    });
    return result;
  }
}
