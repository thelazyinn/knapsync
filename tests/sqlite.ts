/** knapsync's `Database` on Node's built-in SQLite. */
import { DatabaseSync } from "node:sqlite";
import type { Database, SqlRow, SqlStatement, SqlValue } from "../src/index.js";

export type TestDatabase = Database & { exec(sql: string): void; close(): void };

export function openDatabase(path = ":memory:"): TestDatabase {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  const run = (sql: string, params: readonly SqlValue[] = []) => {
    db.prepare(sql).run(...params);
  };
  return {
    async query(sql, params = []) {
      return db.prepare(sql).all(...params) as SqlRow[];
    },
    async batch(statements: readonly SqlStatement[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { sql, params } of statements) run(sql, params);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
  };
}
