/** Turns change recording on and off, and lets the app write without being recorded. */
import type { Database, SqlStatement } from "./database.js";
import type { SyncKind } from "./kinds.js";
import { TABLES, TABLES_VERSION } from "./schema.js";
import { entries, itemSql, keySql, triggers } from "./triggers.js";

/** Wraps statements so the triggers don't see them. Use only while sync is set up. */
export function unrecorded(statements: readonly SqlStatement[]): SqlStatement[] {
  if (statements.length === 0) return [];
  return [
    { sql: "UPDATE knapsync_state SET recording = 0" },
    ...statements,
    { sql: "UPDATE knapsync_state SET recording = 1" },
  ];
}

export async function isInstalled(database: Database): Promise<boolean> {
  const rows = await database.query(
    "SELECT 1 AS x FROM sqlite_schema WHERE type = 'table' AND name = 'knapsync_state'",
  );
  return rows.length > 0;
}

async function namesOf(database: Database, type: "table" | "trigger"): Promise<string[]> {
  const rows = await database.query(
    "SELECT name FROM sqlite_schema WHERE type = ? AND name LIKE 'knapsync!_%' ESCAPE '!'",
    [type],
  );
  return rows.map((row) => String(row.name));
}

/** The statements that stop recording. For a database about to be migrated or copied. */
export async function dropTriggers(database: Database): Promise<SqlStatement[]> {
  return (await namesOf(database, "trigger")).map((name) => ({ sql: `DROP TRIGGER ${name}` }));
}

/** Creates the tables and the triggers, or brings them up to date with the descriptions. */
export async function install(database: Database, kinds: readonly SyncKind[]): Promise<void> {
  const wanted = triggers(kinds);
  const hash = fingerprint([...TABLES, ...wanted.map((trigger) => trigger.sql)].join("\n"));
  if (await isInstalled(database)) {
    const [state] = await database.query("SELECT triggersHash FROM knapsync_state");
    const present = new Set(await namesOf(database, "trigger"));
    const isCurrent =
      state?.triggersHash === hash &&
      present.size === wanted.length &&
      wanted.every((trigger) => present.has(trigger.name));
    if (isCurrent) return;
  }
  await database.batch([
    ...TABLES.map((sql) => ({ sql })),
    {
      sql: "INSERT INTO knapsync_state (id, version) SELECT 1, ? WHERE NOT EXISTS (SELECT 1 FROM knapsync_state)",
      params: [TABLES_VERSION],
    },
    ...(await dropTriggers(database)),
    ...wanted.map(({ sql }) => ({ sql })),
    { sql: "UPDATE knapsync_state SET triggersHash = ?, recording = 1", params: [hash] },
  ]);
}

/** Removes everything knapsync added to the database. */
export async function uninstall(database: Database): Promise<void> {
  const tables = await namesOf(database, "table");
  await database.batch(
    [...(await dropTriggers(database)), ...tables.map((name) => ({ sql: `DROP TABLE ${name}` }))],
    { erase: true },
  );
}

/** Notes every row the database already has, so it is sent to the other devices. */
export function markAll(kinds: readonly SyncKind[]): SqlStatement[] {
  return entries(kinds).flatMap(({ kind, table }) => {
    const item = itemSql(kind, table, "t");
    const where = table.where ? ` AND (${table.where.replaceAll("$row.", "t.")})` : "";
    const parts = ["main", ...(table.position ? ["position"] : [])];
    return parts.map((part) => ({
      sql: `INSERT INTO knapsync_pending (tbl, part, key, item, beforeJson)
SELECT '${table.table}', '${part}', ${keySql(table, "t")}, ${item}, NULL FROM ${table.table} t
WHERE (${item}) IS NOT NULL${where} AND NOT EXISTS (SELECT 1 FROM knapsync_pending p
  WHERE p.tbl = '${table.table}' AND p.part = '${part}' AND p.key = ${keySql(table, "t")})`,
    }));
  });
}

/** A short stand-in for a long text, only used to notice that it changed. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `${text.length}-${hash.toString(16)}`;
}
