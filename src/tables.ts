/** Reading and writing the app's own tables, going only by the descriptions. */
import type { Database, SqlStatement, SqlValue } from "./database.js";
import type { Columns, FileTable, Link, SyncKind, SyncTable } from "./kinds.js";
import { inRow } from "./triggers.js";

export const rowKey = (table: string, keyJson: string) => `${table}|${keyJson}`;

export function splitKey(key: string): { table: string; keyJson: string } {
  const at = key.indexOf("|");
  return { table: key.slice(0, at), keyJson: key.slice(at + 1) };
}

export function splitItem(item: string): { kind: string; id: string } {
  const at = item.indexOf(":");
  return { kind: item.slice(0, at), id: item.slice(at + 1) };
}

export class Schema {
  private readonly byName: Map<string, SyncKind>;

  constructor(
    readonly kinds: readonly SyncKind[],
    readonly fileTable: FileTable,
  ) {
    this.byName = new Map(kinds.map((kind) => [kind.kind, kind]));
  }

  kindOf(item: string): SyncKind | undefined {
    return this.byName.get(splitItem(item).kind);
  }

  /** Where the item's kind stands in the order things must be written. */
  rank(item: string): number {
    return this.kinds.findIndex((kind) => kind.kind === splitItem(item).kind);
  }

  /** The item that is one row of `table` with this id, when rows there are items of their own. */
  private itemOf(table: string, id: string): string | undefined {
    const kind = this.kinds.find((k) =>
      k.tables.some((t) => t.table === table && t.item === "$row.id"),
    );
    return kind && `${kind.kind}:${id}`;
  }

  /** The items a row points at, with the column that does and the id in it. */
  targets(
    table: SyncTable,
    keyJson: string,
    value: string,
  ): { item: string; link: Link; id: string }[] {
    const row: Columns = { ...keyValues(table, keyJson), ...(JSON.parse(value) as Columns) };
    return (table.links ?? []).flatMap((link) => {
      const id = row[link.column];
      const item = typeof id === "string" ? this.itemOf(link.to, id) : undefined;
      return typeof id === "string" && item ? [{ item, link, id }] : [];
    });
  }

  table(item: string, table: string): SyncTable {
    const found = this.kindOf(item)?.tables.find((t) => t.table === table);
    if (!found) throw new Error(`No table ${table} is described for ${item}`);
    return found;
  }
}

const matches = (table: SyncTable, row: string, keyExpr: string) =>
  table.key
    .map((column, i) => `${row}.${column} IS json_extract(${keyExpr}, '$[${i}]')`)
    .join(" AND ");

const only = (table: SyncTable, row: string) =>
  table.where ? ` AND (${inRow(table.where, row)})` : "";

const object = (columns: readonly string[], row: string) =>
  `json_object(${columns.map((column) => `'${column}', ${row}.${column}`).join(", ")})`;

/** The SQL that reads one row's synced columns, or null. `keyExpr` gives the key as JSON. */
export const rowValueSql = (table: SyncTable, columns: readonly string[], keyExpr: string) =>
  `(SELECT ${object(columns, "t")} FROM ${table.table} t WHERE ${matches(table, "t", keyExpr)}${only(table, "t")} LIMIT 1)`;

/** The current values of several rows of one table, by key. Missing rows are null. */
export async function readRows(
  database: Database,
  table: SyncTable,
  columns: readonly string[],
  keys: string[],
): Promise<Map<string, string | null>> {
  const rows = await database.query(
    `SELECT k.value AS key, ${rowValueSql(table, columns, "k.value")} AS value FROM json_each(?) k`,
    [JSON.stringify(keys)],
  );
  return new Map(rows.map((row) => [String(row.key), row.value as string | null]));
}

const literal = (value: SqlValue) => ({ sql: "?", params: [value] });

type Expr = { sql: string; params: SqlValue[] };

const exists = (link: Link, value: SqlValue): Expr => ({
  sql: `(? IS NULL OR EXISTS (SELECT 1 FROM ${link.to} WHERE id = ?))`,
  params: [value, value],
});

const keyValues = (table: SyncTable, keyJson: string): Columns => {
  const values = JSON.parse(keyJson) as SqlValue[];
  return Object.fromEntries(table.key.map((column, i) => [column, values[i] ?? null]));
};

export function deleteRow(table: SyncTable, keyJson: string): SqlStatement {
  return {
    sql: `DELETE FROM ${table.table} WHERE ${matches(table, table.table, "?1")}${only(table, table.table)}`,
    params: [keyJson],
  };
}

const whereKey = (table: SyncTable, keyJson: string): Expr => {
  const values = JSON.parse(keyJson) as SqlValue[];
  return {
    sql: table.key.map((column) => `${column} IS ?`).join(" AND "),
    params: table.key.map((_, i) => values[i] ?? null),
  };
};

/**
 * Writes a row that arrived, whether or not it is here already. A column pointing at something
 * this device doesn't have is emptied, or the row is left out, as the description says.
 */
export function writeRow(
  table: SyncTable,
  keyJson: string,
  value: string,
  before: string | null,
  at: number,
): SqlStatement[] {
  const sent = JSON.parse(value) as Columns;
  // Only described columns, whatever else was sent. The key says which row, and nothing may
  // change that.
  const arrived = Object.fromEntries(
    table.columns.flatMap((column) =>
      !table.key.includes(column) && column in sent ? [[column, sent[column] ?? null]] : [],
    ),
  );
  const derived = table.derive?.(arrived, before === null ? null : (JSON.parse(before) as Columns));
  const columns: Columns = {
    ...keyValues(table, keyJson),
    ...arrived,
    ...Object.fromEntries((table.stamp ?? []).map((column) => [column, at])),
    ...derived,
  };
  const exprs = new Map<string, Expr>(
    Object.entries(columns).map(([column, v]) => [column, literal(v)]),
  );
  const conditions: Expr[] = [];
  for (const link of table.links ?? []) {
    if (!(link.column in columns)) continue;
    const target = columns[link.column] ?? null;
    const found = exists(link, target);
    if (link.missing === "dropRow") {
      conditions.push(found);
      continue;
    }
    for (const [column, gone] of [[link.column, "NULL"], ...Object.entries(link.with ?? {})]) {
      const kept = exprs.get(column as string);
      if (!kept) continue;
      exprs.set(column as string, {
        sql: `CASE WHEN ${found.sql} THEN ${kept.sql} ELSE ${gone} END`,
        params: [...found.params, ...kept.params],
      });
    }
  }
  const names = [...exprs.keys()];
  const sets = names.filter((name) => !table.key.includes(name));
  const where = whereKey(table, keyJson);
  const and = conditions.map((c) => ` AND ${c.sql}`).join("");
  const andParams = conditions.flatMap((c) => c.params);
  const statements: SqlStatement[] = [];
  if (sets.length > 0) {
    statements.push({
      sql: `UPDATE ${table.table} SET ${sets.map((name) => `${name} = ${exprs.get(name)?.sql}`).join(", ")}
WHERE ${where.sql}${only(table, table.table)}${and}`,
      params: [
        ...sets.flatMap((name) => exprs.get(name)?.params ?? []),
        ...where.params,
        ...andParams,
      ],
    });
  }
  if (!table.onlyUpdate) {
    const fill = Object.entries(table.fill ?? {}).filter(([column]) => !exprs.has(column));
    const all = [...names, ...fill.map(([column]) => column)];
    const values = [...names.map((name) => exprs.get(name)?.sql), ...fill.map(([, sql]) => sql)];
    // A row that the description leaves on each device is never put there by another.
    const allowed = table.where ? ` WHERE ${inRow(table.where, "arrived")}` : " WHERE 1";
    statements.push({
      sql: `INSERT INTO ${table.table} (${all.join(", ")})
SELECT * FROM (SELECT ${values.map((sql, i) => `${sql} AS ${all[i]}`).join(", ")}) AS arrived${allowed}
AND NOT EXISTS (SELECT 1 FROM ${table.table} WHERE ${where.sql})${and}`,
      params: [
        ...names.flatMap((name) => exprs.get(name)?.params ?? []),
        ...where.params,
        ...andParams,
      ],
    });
  }
  return statements;
}

/** Moves a position, but only when what it names is here. */
export function writePosition(table: SyncTable, keyJson: string, value: string): SqlStatement {
  const columns = JSON.parse(value) as Columns;
  const names = Object.keys(columns).filter((name) => table.position?.includes(name));
  const conditions = (table.links ?? [])
    .filter((link) => names.includes(link.column))
    .map((link) => exists(link, columns[link.column] ?? null));
  const where = whereKey(table, keyJson);
  return {
    sql: `UPDATE ${table.table} SET ${names.map((name) => `${name} = ?`).join(", ")}
WHERE ${where.sql}${conditions.map((c) => ` AND ${c.sql}`).join("")}`,
    params: [
      ...names.map((name) => columns[name] ?? null),
      ...where.params,
      ...conditions.flatMap((c) => c.params),
    ],
  };
}

/** Run before rows with these ids go: whatever points at them is emptied or dropped first. */
export function unlink(schema: Schema, target: string, id: SqlValue): SqlStatement[] {
  const seen = new Set<string>();
  const statements: SqlStatement[] = [];
  for (const kind of schema.kinds) {
    for (const table of kind.tables) {
      for (const link of table.links ?? []) {
        const name = `${table.table}.${link.column}`;
        if (link.to !== target || seen.has(name)) continue;
        seen.add(name);
        const sets = [
          `${link.column} = NULL`,
          ...Object.entries(link.with ?? {}).map(([column, sql]) => `${column} = ${sql}`),
        ];
        const emptied = link.missing === "null";
        statements.push({
          sql: emptied
            ? `UPDATE ${table.table} SET ${sets.join(", ")} WHERE ${link.column} = ?`
            : `DELETE FROM ${table.table} WHERE ${link.column} = ?`,
          params: [id],
        });
      }
    }
  }
  return statements;
}

/** Everything it takes to remove a whole item here. */
export function deleteItem(schema: Schema, item: string): SqlStatement[] {
  const kind = schema.kindOf(item);
  const root = kind?.tables[0];
  if (!kind || !root) return [];
  const { id } = splitItem(item);
  const links = root.key.length === 1 && root.key[0] === "id" ? unlink(schema, root.table, id) : [];
  const own =
    kind.delete?.(id) ??
    [...kind.tables].reverse().map((table) => ({
      sql: `DELETE FROM ${table.table} WHERE (${inRow(table.item, table.table)}) = ?${only(table, table.table)}`,
      params: [id],
    }));
  return [...links, ...own];
}

const FINGERPRINT = /^[0-9a-f]{64}$/;

/** The strings in a row, however deep in its JSON, that look like a file's fingerprint. */
export function fingerprints(value: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof value === "string") {
    if (FINGERPRINT.test(value)) found.add(value);
    else if (value.startsWith("{") || value.startsWith("[")) {
      try {
        fingerprints(JSON.parse(value), found);
      } catch {
        // Text that only looks like JSON holds no file.
      }
    }
  } else if (value && typeof value === "object") {
    for (const inner of Object.values(value)) fingerprints(inner, found);
  }
  return found;
}

export function insertFile(
  table: FileTable,
  hash: string,
  row: Record<string, SqlValue>,
): SqlStatement {
  const columns = table.columns.filter((column) => column in row);
  return {
    sql: `INSERT OR IGNORE INTO ${table.table} (${[table.hash, ...columns].join(", ")})
VALUES (${["?", ...columns.map(() => "?")].join(", ")})`,
    params: [hash, ...columns.map((column) => row[column] ?? null)],
  };
}

/** Fills in a link that was left empty because its target wasn't there yet. */
export function relink(
  table: SyncTable,
  keyJson: string,
  column: string,
  target: SqlValue,
): SqlStatement {
  return {
    sql: `UPDATE ${table.table} SET ${column} = ? WHERE ${column} IS NULL AND ${matches(table, table.table, "?")}`,
    params: [target, ...table.key.map(() => keyJson)],
  };
}
