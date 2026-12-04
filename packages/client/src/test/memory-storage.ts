import Database from "better-sqlite3";
import { BetterSqliteStorage } from "../storage/better-sqlite.js";

/** Um "celular" novo: SQLite em memória, vazio. Usado nos testes e2e. */
export function createMemoryStorage(): BetterSqliteStorage {
  return new BetterSqliteStorage(new Database(":memory:"));
}
