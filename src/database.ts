export type SqlValue = string | number | null;
export type SqlStatement = { sql: string; params?: readonly SqlValue[] };
export type SqlRow = Record<string, SqlValue>;

/** What knapsync needs from a SQLite database. */
export type Database = {
  query(sql: string, params?: readonly SqlValue[]): Promise<SqlRow[]>;
  /** Runs every statement or none. `erase` also wipes deleted content from any journal. */
  batch(statements: readonly SqlStatement[], options?: { erase?: boolean }): Promise<void>;
};
