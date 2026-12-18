/** Turns what the triggers noted into changes, ready to be sent. */
import { type Context, readState, type State, saveState } from "./context.js";
import type { SqlStatement, SqlValue } from "./database.js";
import type { Entry, FileRef, PositionValue } from "./format.js";
import { deviceOf, loadItem, saveItem, writerStatement, writers } from "./items.js";
import type { SyncKind } from "./kinds.js";
import { append } from "./outbox.js";
import { type Change, pack, remove, type Update } from "./settle.js";
import { fingerprints, rowKey, rowValueSql } from "./tables.js";

/** The items being written right now, which are left alone. */
export async function busyItems(context: Context): Promise<string[]> {
  const busy: string[] = [];
  for (const kind of context.schema.kinds) {
    if (!kind.busy) continue;
    for (const row of await context.database.query(kind.busy)) busy.push(`${kind.kind}:${row.id}`);
  }
  return busy;
}

/** What is being written, and what points at it, so that a target is never sent after. */
async function heldBack(context: Context): Promise<string[]> {
  const busy = new Set(await busyItems(context));
  let known = 0;
  while (busy.size > known) {
    known = busy.size;
    for (const kind of context.schema.kinds) {
      for (const table of kind.tables) {
        if (!table.links) continue;
        const rows = await context.database.query(
          `SELECT p.item, p.key, ${rowValueSql(table, table.columns, "p.key")} AS value
           FROM knapsync_pending p WHERE p.tbl = ? AND p.part = 'main' AND p.item >= ? AND p.item < ?`,
          [table.table, `${kind.kind}:`, `${kind.kind};`],
        );
        for (const row of rows) {
          if (row.value === null) continue;
          const targets = context.schema.targets(table, String(row.key), String(row.value));
          if (targets.some((target) => busy.has(target.item))) busy.add(String(row.item));
        }
      }
    }
  }
  return [...busy];
}

/** Takes the noted rows out of `pending` with their values, all at one moment. */
async function stage(context: Context): Promise<void> {
  const busy = JSON.stringify(await heldBack(context));
  const statements: SqlStatement[] = [];
  for (const kind of context.schema.kinds) {
    for (const table of kind.tables) {
      const parts = [
        { part: "main", columns: table.columns },
        ...(table.position ? [{ part: "position", columns: table.position }] : []),
      ];
      for (const { part, columns } of parts) {
        statements.push({
          sql: `INSERT INTO knapsync_packing (tbl, part, key, item, beforeJson, valueJson)
SELECT p.tbl, p.part, p.key, p.item, p.beforeJson, ${rowValueSql(table, columns, "p.key")}
FROM knapsync_pending p WHERE p.tbl = ? AND p.part = ? AND p.item >= ? AND p.item < ?
AND p.item NOT IN (SELECT value FROM json_each(?))`,
          // ";" is the character after ":", so this is every item of the kind.
          params: [table.table, part, `${kind.kind}:`, `${kind.kind};`, busy],
        });
      }
    }
  }
  statements.push({
    sql: `DELETE FROM knapsync_pending WHERE item NOT IN (SELECT value FROM json_each(?))
AND EXISTS (SELECT 1 FROM knapsync_packing k WHERE k.tbl = knapsync_pending.tbl
  AND k.part = knapsync_pending.part AND k.key = knapsync_pending.key AND k.item = knapsync_pending.item)`,
    params: [busy],
  });
  await context.database.batch(statements);
}

type Noted = {
  tbl: string;
  part: string;
  key: string;
  before: string | null;
  value: string | null;
};

async function noted(context: Context): Promise<Map<string, Noted[]>> {
  const rows = await context.database.query(
    "SELECT tbl, part, key, item, beforeJson, valueJson FROM knapsync_packing ORDER BY rowid",
  );
  const items = new Map<string, Map<string, Noted>>();
  for (const row of rows) {
    const item = String(row.item);
    const list = items.get(item) ?? new Map<string, Noted>();
    items.set(item, list);
    const id = `${row.tbl}|${row.part}|${row.key}`;
    list.set(id, {
      tbl: String(row.tbl),
      part: String(row.part),
      key: String(row.key),
      before: list.get(id)?.before ?? (row.beforeJson as string | null),
      value: row.valueJson as string | null,
    });
  }
  return new Map([...items].map(([item, list]) => [item, [...list.values()]]));
}

/** The files these values point at, with what another device needs to list them. */
export async function fileRefs(context: Context, values: (string | null)[]): Promise<FileRef[]> {
  const found = new Set<string>();
  for (const value of values) fingerprints(value, found);
  if (found.size === 0) return [];
  const { fileTable } = context.schema;
  const rows = await context.database.query(
    `SELECT ${[fileTable.hash, ...fileTable.columns].join(", ")} FROM ${fileTable.table}
     WHERE ${fileTable.hash} IN (SELECT value FROM json_each(?))`,
    [JSON.stringify([...found])],
  );
  const known = await context.database.query(
    "SELECT hash, byteSize FROM knapsync_files WHERE hash IN (SELECT value FROM json_each(?))",
    [JSON.stringify([...found])],
  );
  const sizes = new Map(known.map((row) => [String(row.hash), Number(row.byteSize)]));
  const refs: FileRef[] = [];
  for (const row of rows) {
    const hash = String(row[fileTable.hash]);
    const size = sizes.get(hash) ?? (await context.files.get(hash))?.size ?? -1;
    const { [fileTable.hash]: _, ...rest } = row;
    refs.push({ hash, size, row: rest as Record<string, SqlValue> });
  }
  return refs;
}

export const fileStatements = (refs: FileRef[]): SqlStatement[] =>
  refs.map((ref) => ({
    sql: `INSERT INTO knapsync_files (hash, byteSize) VALUES (?, ?)
          ON CONFLICT (hash) DO UPDATE SET byteSize = max(byteSize, excluded.byteSize)`,
    params: [ref.hash, ref.size],
  }));

export const entryOf = (
  item: string,
  update: Update,
  files: FileRef[],
  positions: PositionValue[] = [],
): Omit<Entry, "seq"> => ({
  item,
  head: update.head,
  changes: update.changes,
  ...(positions.length > 0 && { positions }),
  ...(files.length > 0 && { files }),
});

async function packItem(
  context: Context,
  state: State,
  name: string,
  kind: SyncKind,
  rows: Noted[],
): Promise<SqlStatement[]> {
  const now = context.now();
  const device = deviceOf(state);
  // Never before the write it replaces, even when that device's clock runs ahead of this one.
  const after = async (part: "main" | "position", keys: string[]) => {
    const known = await writers(context, name, part);
    return Math.max(now, ...keys.map((key) => (known.get(key)?.at ?? 0) + 1));
  };
  const statements: SqlStatement[] = [];
  const main = rows.filter((row) => row.part === "main" && row.value !== row.before);
  const moved = rows.flatMap((row) =>
    row.part === "position" && row.value !== null && row.value !== row.before
      ? [{ key: rowKey(row.tbl, row.key), value: row.value }]
      : [],
  );
  const movedAt = await after(
    "position",
    moved.map((position) => position.key),
  );
  const positions: PositionValue[] = moved.map((position) => ({
    ...position,
    deviceId: device.id,
    at: movedAt,
  }));
  const files = await fileRefs(
    context,
    main.map((row) => row.value),
  );
  statements.push(...fileStatements(files));

  if (kind.conflict === "ask") {
    const root = rows.find((row) => row.part === "main" && row.tbl === kind.tables[0]?.table);
    const [known] = await context.database.query(
      "SELECT 1 AS x FROM knapsync_items WHERE item = ?",
      [name],
    );
    // A row that never left this device was never anyone else's, so its removal is no news.
    const isGone =
      kind.removal === "deleted" &&
      root !== undefined &&
      root.value === null &&
      (root.before !== null || known !== undefined);
    const keys = main.map((row) => rowKey(row.tbl, row.key));
    const loaded = await loadItem(context, name, isGone ? [] : keys);
    const { item } = loaded;
    let updates: Update[] = [];
    if (!item.head.deleted) {
      if (isGone) {
        updates = remove(device, item);
      } else if (main.length > 0) {
        for (const row of main) {
          const key = rowKey(row.tbl, row.key);
          const writer = loaded.writers.get(key) ?? { deviceId: "", number: 0 };
          const existed = row.before !== null || loaded.writers.has(key);
          item.unsaved.set(key, existed ? { value: row.before, ...writer } : undefined);
          item.rows.set(key, { value: row.value, deviceId: device.id, number: 0 });
        }
        const update = pack(device, item);
        if (update) updates = [update];
      }
    }
    for (const update of updates) {
      for (const change of update.changes) change.at = now;
      for (const undo of item.applied) {
        if (undo.deviceId === device.id && undo.at === undefined) undo.at = now;
      }
    }
    state.lastChange = device.lastChange;
    if (updates.length > 0) {
      statements.push(...saveItem(context, loaded, { writeRows: false, at: now }).state);
    }
    updates.forEach((update, i) => {
      statements.push(
        append(state, entryOf(name, update, i === 0 ? files : [], i === 0 ? positions : []), now),
      );
    });
    if (updates.length === 0 && positions.length > 0) {
      statements.push(append(state, { item: name, changes: [], positions }, now));
    }
    if (isGone) state.folder.needsTidy = true;
  } else {
    const changes: Change[] = [];
    if (main.length > 0) {
      const number = ++state.lastChange;
      const written = main.map((row) => ({ key: rowKey(row.tbl, row.key), value: row.value }));
      const at = await after(
        "main",
        written.map((row) => row.key),
      );
      const change: Change = { deviceId: device.id, number, order: number, at, rows: written };
      changes.push(change);
      for (const row of change.rows) {
        statements.push(writerStatement(name, row.key, "main", change, number, at));
      }
    }
    if (changes.length > 0 || positions.length > 0) {
      statements.push(
        append(
          state,
          {
            item: name,
            changes,
            ...(positions.length > 0 && { positions }),
            ...(files.length > 0 && { files }),
          },
          now,
        ),
      );
    }
  }
  for (const position of positions) {
    statements.push(
      writerStatement(
        name,
        position.key,
        "position",
        { deviceId: device.id, number: 0 },
        0,
        position.at,
      ),
    );
  }
  return statements;
}

/** Makes a change for every item with noted rows. */
export async function packPending(context: Context): Promise<void> {
  await stage(context);
  // Targets are sent first, so a reader that gets only part of the files gets them first too.
  const items = [...(await noted(context))].sort(
    ([a], [b]) => context.schema.rank(a) - context.schema.rank(b),
  );
  for (const [name, rows] of items) {
    const state = await readState(context.database);
    if (!state) return;
    const kind = context.schema.kindOf(name);
    const statements = kind ? await packItem(context, state, name, kind, rows) : [];
    await context.database.batch([
      ...statements,
      saveState(state),
      { sql: "DELETE FROM knapsync_packing WHERE item = ?", params: [name] },
    ]);
  }
}
