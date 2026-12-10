import type Database from "better-sqlite3";
import type { Operation, SyncedRow } from "@synclinejs/core";
import type { Storage } from "./types.js";

/*
 * Storage local usando better-sqlite3 (SQLite no Node).
 * Nos testes: new BetterSqliteStorage(new Database(":memory:"))
 *
 * Tabelas:
 *   sync_rows   -> os dados (uma linha por registro, valores em JSON)
 *   sync_outbox -> fila do que ainda não foi enviado ao servidor
 *   sync_meta   -> chave/valor (ex.: "cursor", "hlc")
 */
export class BetterSqliteStorage implements Storage {
  constructor(private readonly db: Database.Database) {
    db.exec(`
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
    `);
  }

  async getRow(table: string, id: string): Promise<SyncedRow | undefined> {
    const row = this.db
      .prepare("SELECT * FROM sync_rows WHERE table_name = ? AND id = ?")
      .get(table, id) as
      | { id: string; values_json: string; clocks_json: string; deleted: number }
      | undefined;

    if (!row) return undefined;

    return {
      id: row.id,
      values: JSON.parse(row.values_json),
      clocks: JSON.parse(row.clocks_json),
      deleted: row.deleted === 1,
    };
  }

  async listRows(table: string): Promise<SyncedRow[]> {
    const rows = this.db
      .prepare("SELECT * FROM sync_rows WHERE table_name = ? AND deleted = 0 ORDER BY rowid")
      .all(table) as { id: string; values_json: string; clocks_json: string }[];

    return rows.map((row) => ({
      id: row.id,
      values: JSON.parse(row.values_json),
      clocks: JSON.parse(row.clocks_json),
      deleted: false,
    }));
  }

  async putRow(table: string, row: SyncedRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_rows (table_name, id, values_json, clocks_json, deleted)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (table_name, id) DO UPDATE SET
           values_json = excluded.values_json,
           clocks_json = excluded.clocks_json,
           deleted     = excluded.deleted`,
      )
      .run(table, row.id, JSON.stringify(row.values), JSON.stringify(row.clocks), row.deleted ? 1 : 0);
  }

  async enqueue(op: Operation): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_outbox (op_id, table_name, row_id, payload, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(op.opId, op.table, op.rowId, JSON.stringify(op), Date.now());
  }

  async pendingOps(limit: number, now: number): Promise<Operation[]> {
    const rows = this.db
      .prepare(
        `SELECT payload FROM sync_outbox
         WHERE next_attempt_at <= ?
         ORDER BY created_at, rowid
         LIMIT ?`,
      )
      .all(now, limit) as { payload: string }[];

    return rows.map((r) => JSON.parse(r.payload) as Operation);
  }

  async ack(opIds: string[]): Promise<void> {
    if (opIds.length === 0) return;
    const marks = opIds.map(() => "?").join(", ");
    this.db.prepare(`DELETE FROM sync_outbox WHERE op_id IN (${marks})`).run(...opIds);
  }

  async scheduleRetry(opIds: string[], nextAttemptAt: number): Promise<void> {
    if (opIds.length === 0) return;
    const marks = opIds.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE sync_outbox
         SET attempts = attempts + 1, next_attempt_at = ?
         WHERE op_id IN (${marks})`,
      )
      .run(nextAttemptAt, ...opIds);
  }

  async getMeta(key: string): Promise<string | undefined> {
    const row = this.db.prepare("SELECT value FROM sync_meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  async setMeta(key: string, value: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.db.exec("BEGIN");
    try {
      const result = await fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
