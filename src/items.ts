/**
 * Moves one item between the database and the shape the conflict rules work on. Only the rows
 * some change touched are loaded: all the others are the same on every side.
 */
import type { Context, State } from "./context.js";
import type { SqlStatement } from "./database.js";
import type { PositionValue } from "./format.js";
import type { SyncTable } from "./kinds.js";
import { type Change, type Head, type Item, newItem, type Row } from "./settle.js";
import { deleteItem, deleteRow, readRows, rowKey, splitKey, unlink, writeRow } from "./tables.js";

export type Loaded = {
  name: string;
  item: Item;
  values: Map<string, string | null>;
  writers: Map<string, { deviceId: string; number: number }>;
  applied: Item["applied"];
  beforeIds: number[];
  positions: PositionValue[];
  wasDeleted: boolean;
};

export const changeId = (change: { deviceId: string; number: number }) =>
  `${change.deviceId}:${change.number}`;

/** The current synced values of rows, by their keys in the item. */
export async function readValues(
  context: Context,
  name: string,
  keys: Iterable<string>,
): Promise<Map<string, string | null>> {
  const byTable = new Map<string, string[]>();
  for (const key of keys) {
    const { table, keyJson } = splitKey(key);
    if (!table) continue;
    const list = byTable.get(table) ?? [];
    list.push(keyJson);
    byTable.set(table, list);
  }
  const values = new Map<string, string | null>();
  for (const [table, list] of byTable) {
    const described = context.schema.table(name, table);
    const rows = await readRows(context.database, described, described.columns, list);
    for (const [keyJson, value] of rows) values.set(rowKey(table, keyJson), value);
  }
  return values;
}

export async function loadItem(
  context: Context,
  name: string,
  extraKeys: Iterable<string> = [],
): Promise<Loaded> {
  const { database } = context;
  const item = newItem();
  const [stored] = await database.query(
    "SELECT headJson, waitingJson, asideJson, positionsJson FROM knapsync_items WHERE item = ?",
    [name],
  );
  let positions: PositionValue[] = [];
  if (stored) {
    item.head = JSON.parse(String(stored.headJson)) as Head;
    item.waiting = JSON.parse(String(stored.waitingJson)) as Head[];
    for (const change of JSON.parse(String(stored.asideJson)) as Change[]) {
      item.aside.set(changeId(change), change);
    }
    positions = JSON.parse(String(stored.positionsJson)) as PositionValue[];
  }
  const before = await database.query(
    `SELECT id, deviceId, number, sortOrder, at, key, beforeValue, beforeDevice, beforeNumber
     FROM knapsync_before WHERE item = ? ORDER BY id`,
    [name],
  );
  item.applied = before.map((row) => ({
    deviceId: String(row.deviceId),
    number: Number(row.number),
    order: Number(row.sortOrder),
    at: row.at === null ? undefined : Number(row.at),
    key: String(row.key),
    ...(row.beforeNumber === -1 ? { forgotten: true as const } : {}),
    before:
      row.beforeDevice === null
        ? undefined
        : {
            value: row.beforeValue as string | null,
            deviceId: String(row.beforeDevice),
            number: Number(row.beforeNumber),
          },
  }));
  const keys = new Set(extraKeys);
  for (const undo of item.applied) keys.add(undo.key);
  for (const change of item.aside.values()) for (const row of change.rows) keys.add(row.key);
  const values = await readValues(context, name, keys);
  const written = await database.query(
    `SELECT key, deviceId, number FROM knapsync_rows
     WHERE item = ? AND part = 'main' AND key IN (SELECT value FROM json_each(?))`,
    [name, JSON.stringify([...keys])],
  );
  const writers = new Map(
    written.map((row) => [
      String(row.key),
      { deviceId: String(row.deviceId), number: Number(row.number) },
    ]),
  );
  for (const key of keys) {
    const value = values.get(key) ?? null;
    const writer = writers.get(key);
    if (writer) item.rows.set(key, { value, ...writer });
    else if (value !== null) item.rows.set(key, { value, deviceId: "", number: 0 });
  }
  return {
    name,
    item,
    values,
    writers,
    applied: [...item.applied],
    beforeIds: before.map((row) => Number(row.id)),
    positions,
    wasDeleted: item.head.deleted,
  };
}

const newerThan = (a: PositionValue, b: PositionValue) =>
  a.at > b.at || (a.at === b.at && a.deviceId > b.deviceId);

/** Of two records for the same row, the later one stays. */
export function mergePositions(a: PositionValue[], b: PositionValue[]): PositionValue[] {
  const byKey = new Map(a.map((position) => [position.key, position]));
  for (const position of b) {
    const old = byKey.get(position.key);
    if (!old || newerThan(position, old)) byKey.set(position.key, position);
  }
  return [...byKey.values()];
}

/** Parents before the rows that name them. */
function parentsFirst<T extends { keyJson: string; value: string }>(
  table: SyncTable,
  rows: T[],
): T[] {
  const column = table.parent;
  if (!column) return rows;
  const byId = new Map(rows.map((row) => [(JSON.parse(row.keyJson) as unknown[])[0], row]));
  const done = new Set<T>();
  const out: T[] = [];
  const visit = (row: T) => {
    const chain: T[] = [];
    let at: T | undefined = row;
    while (at && !done.has(at)) {
      done.add(at);
      chain.push(at);
      at = byId.get((JSON.parse(at.value) as Record<string, unknown>)[column]);
    }
    out.push(...chain.reverse());
  };
  for (const row of rows) visit(row);
  return out;
}

/** The statements that make the app's rows match what the rules decided. */
function appStatements(context: Context, loaded: Loaded, at: number): SqlStatement[] {
  const { name, item, values } = loaded;
  const tables = context.schema.kindOf(name)?.tables ?? [];
  const changed: { table: string; keyJson: string; value: string | null; before: string | null }[] =
    [];
  for (const key of new Set([...values.keys(), ...item.rows.keys()])) {
    const value = item.rows.get(key)?.value ?? null;
    const before = values.get(key) ?? null;
    if (value !== before) changed.push({ ...splitKey(key), value, before });
  }
  const statements: SqlStatement[] = [];
  for (const table of [...tables].reverse()) {
    for (const row of changed) {
      if (row.table !== table.table || row.value !== null) continue;
      if (table.key.length === 1 && table.key[0] === "id") {
        const [id] = JSON.parse(row.keyJson) as string[];
        statements.push(...unlink(context.schema, table.table, id ?? null));
      }
      statements.push(deleteRow(table, row.keyJson));
    }
  }
  for (const table of tables) {
    const rows = changed.flatMap((row) =>
      row.table === table.table && row.value !== null ? [{ ...row, value: row.value }] : [],
    );
    for (const row of parentsFirst(table, rows)) {
      statements.push(...writeRow(table, row.keyJson, row.value, row.before, at));
    }
  }
  return statements;
}

export type Saved = {
  /** What knapsync remembers about the item. */
  state: SqlStatement[];
  /** What changes in the app's tables. Run unrecorded. */
  app: SqlStatement[];
};

export function saveItem(
  context: Context,
  loaded: Loaded,
  { writeRows, at }: { writeRows: boolean; at: number },
): Saved {
  const { name, item } = loaded;
  const head = {
    sql: `INSERT INTO knapsync_items (item, headJson, waitingJson, asideJson, positionsJson)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (item) DO UPDATE SET headJson = excluded.headJson,
          waitingJson = excluded.waitingJson, asideJson = excluded.asideJson,
          positionsJson = excluded.positionsJson`,
    params: [
      name,
      JSON.stringify(item.head),
      JSON.stringify(item.waiting),
      JSON.stringify([...item.aside.values()]),
      JSON.stringify(loaded.positions),
    ],
  };
  if (item.head.deleted) {
    return {
      state: [
        head,
        { sql: "DELETE FROM knapsync_before WHERE item = ?", params: [name] },
        { sql: "DELETE FROM knapsync_rows WHERE item = ?", params: [name] },
      ],
      app: writeRows && !loaded.wasDeleted ? deleteItem(context.schema, name) : [],
    };
  }
  const state: SqlStatement[] = [head];
  let same = 0;
  while (same < loaded.applied.length && item.applied[same] === loaded.applied[same]) same += 1;
  if (same < loaded.beforeIds.length) {
    state.push({
      sql: "DELETE FROM knapsync_before WHERE item = ? AND id >= ?",
      params: [name, loaded.beforeIds[same] as number],
    });
  }
  for (const undo of item.applied.slice(same)) {
    state.push({
      sql: `INSERT INTO knapsync_before
            (item, deviceId, number, sortOrder, at, key, beforeValue, beforeDevice, beforeNumber)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        name,
        undo.deviceId,
        undo.number,
        undo.order,
        undo.at ?? null,
        undo.key,
        undo.before?.value ?? null,
        undo.before?.deviceId ?? null,
        undo.forgotten ? -1 : (undo.before?.number ?? null),
      ],
    });
  }
  const meta = new Map<string, { order: number; at: number }>();
  for (const change of [...item.applied, ...item.aside.values()]) {
    meta.set(changeId(change), { order: change.order, at: change.at ?? at });
  }
  for (const key of new Set([...loaded.writers.keys(), ...item.rows.keys()])) {
    const row: Row | undefined = item.rows.get(key);
    const old = loaded.writers.get(key);
    if (!row?.number) {
      if (old) {
        state.push({
          sql: "DELETE FROM knapsync_rows WHERE item = ? AND key = ? AND part = 'main'",
          params: [name, key],
        });
      }
      continue;
    }
    if (old && old.deviceId === row.deviceId && old.number === row.number) continue;
    const found = meta.get(changeId(row));
    state.push(
      writerStatement(name, key, "main", row, found?.order ?? row.number, found?.at ?? at),
    );
  }
  return { state, app: writeRows ? appStatements(context, loaded, at) : [] };
}

/**
 * Rows that are again as an earlier change of this device, or of a removed one, wrote them, after
 * a later change was taken back. The files holding them may be tidied away by now, so this device
 * sends them once more.
 */
export function restored(loaded: Loaded, state: State, removed: Set<string>): Change[] {
  const { item, writers } = loaded;
  if (item.head.deleted) return [];
  const changes = new Map<string, Change>();
  for (const [key, row] of item.rows) {
    const old = writers.get(key);
    if (old?.deviceId === row.deviceId && old.number === row.number) continue;
    const isMine = row.deviceId === state.deviceId && row.number <= state.lastChange;
    if (!row.number || !(isMine || removed.has(row.deviceId))) continue;
    const id = changeId(row);
    const made = item.applied.find((undo) => changeId(undo) === id);
    const change = changes.get(id) ?? {
      deviceId: row.deviceId,
      number: row.number,
      order: made?.order ?? row.number,
      at: made?.at,
      rows: [],
    };
    change.rows.push({ key, value: row.value });
    changes.set(id, change);
  }
  return [...changes.values()];
}

export type Writer = { at: number; deviceId: string };

/** Who wrote each row of an item last, and when by that device's clock. */
export async function writers(
  context: Context,
  item: string,
  part: "main" | "position",
): Promise<Map<string, Writer>> {
  const rows = await context.database.query(
    "SELECT key, at, deviceId FROM knapsync_rows WHERE item = ? AND part = ?",
    [item, part],
  );
  return new Map(
    rows.map((row) => [String(row.key), { at: Number(row.at), deviceId: String(row.deviceId) }]),
  );
}

export async function removedDevices(context: Context): Promise<Set<string>> {
  const rows = await context.database.query("SELECT id FROM knapsync_devices WHERE isRemoved = 1");
  return new Set(rows.map((row) => String(row.id)));
}

export const writerStatement = (
  item: string,
  key: string,
  part: "main" | "position",
  change: { deviceId: string; number: number },
  order: number,
  at: number,
): SqlStatement => ({
  sql: `INSERT INTO knapsync_rows (item, key, part, deviceId, number, sortOrder, at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (item, key, part) DO UPDATE SET
        deviceId = excluded.deviceId, number = excluded.number, sortOrder = excluded.sortOrder,
        at = excluded.at`,
  params: [item, key, part, change.deviceId, change.number, order, at],
});

export const deviceOf = (state: State) => ({ id: state.deviceId, lastChange: state.lastChange });
