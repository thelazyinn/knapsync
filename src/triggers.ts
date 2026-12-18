/** Database triggers that note which rows changed, so no feature code has to remember sync. */
import type { SyncKind, SyncTable } from "./kinds.js";

export const inRow = (sql: string, row: string) => sql.replaceAll("$row.", `${row}.`);

export const itemSql = (kind: SyncKind, table: SyncTable, row: string) =>
  `'${kind.kind}:' || (${inRow(table.item, row)})`;

export const keySql = (table: SyncTable, row: string) =>
  `json_array(${table.key.map((column) => `${row}.${column}`).join(", ")})`;

export const valuesSql = (columns: readonly string[], row: string) =>
  `json_object(${columns.map((column) => `'${column}', ${row}.${column}`).join(", ")})`;

/** Every synced table with its kind, in a fixed order. */
export function entries(kinds: readonly SyncKind[]): { kind: SyncKind; table: SyncTable }[] {
  return kinds.flatMap((kind) => kind.tables.map((table) => ({ kind, table })));
}

type Trigger = { name: string; sql: string };

export function triggers(kinds: readonly SyncKind[]): Trigger[] {
  return entries(kinds).flatMap(({ kind, table }, index) => {
    const parts = [
      { part: "main", columns: table.columns },
      ...(table.position ? [{ part: "position", columns: table.position }] : []),
    ];
    return parts.flatMap(({ part, columns }) => {
      const note = (row: string, before: string) => {
        const item = itemSql(kind, table, row);
        const key = keySql(table, row);
        // Not `INSERT OR IGNORE`: the conflict rule of the statement that fired the trigger
        // would replace it.
        return `INSERT INTO knapsync_pending (tbl, part, key, item, beforeJson)
  SELECT '${table.table}', '${part}', ${key}, ${item}, ${before}
  WHERE (${item}) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM knapsync_pending
    WHERE tbl = '${table.table}' AND part = '${part}' AND key = ${key});`;
      };
      const when = (row: string, more?: string) =>
        [
          "(SELECT recording FROM knapsync_state) = 1",
          ...(table.where ? [`(${inRow(table.where, row)})`] : []),
          ...(more ? [more] : []),
        ].join(" AND ");
      const differs = `(${columns.map((c) => `old.${c} IS NOT new.${c}`).join(" OR ")})`;
      const create = (event: "insert" | "update" | "delete", condition: string, body: string) => {
        const name = `knapsync_${index}_${part}_${event}`;
        const sql = `CREATE TRIGGER ${name} AFTER ${event.toUpperCase()} ON ${table.table}
WHEN ${condition}
BEGIN
  ${body}
END`;
        return { name, sql };
      };
      return [
        create("insert", when("new"), note("new", "NULL")),
        // A row that is only its key is never changed, only added and removed.
        ...(columns.length > 0
          ? [create("update", when("new", differs), note("new", valuesSql(columns, "old")))]
          : []),
        create("delete", when("old"), note("old", valuesSql(columns, "old"))),
      ];
    });
  });
}
