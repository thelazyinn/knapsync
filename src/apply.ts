/** Applies what was read, following the conflict rules. */
import { type Connected, type State, saveState } from "./context.js";
import type { SqlStatement } from "./database.js";
import type { Entry, FileRef, PositionValue } from "./format.js";
import { deviceOf, loadItem, mergePositions, saveItem, writerStatement } from "./items.js";
import type { SyncKind } from "./kinds.js";
import { append } from "./outbox.js";
import { busyItems, entryOf } from "./pack.js";
import { unrecorded } from "./recording.js";
import { isReady, receive, settle, type Version } from "./settle.js";
import {
  deleteRow,
  insertFile,
  readRows,
  splitItem,
  splitKey,
  unlink,
  writePosition,
  writeRow,
} from "./tables.js";

type Held = { id: number; deviceId: string; entry: Entry };

type Writer = { at: number; deviceId: string };

const isNewer = (a: Writer, b: Writer | undefined) =>
  !b || a.at > b.at || (a.at === b.at && a.deviceId > b.deviceId);

async function fileStatements(context: Connected, refs: FileRef[]): Promise<SqlStatement[]> {
  const statements: SqlStatement[] = [];
  for (const ref of refs) {
    const isHere = (await context.files.get(ref.hash)) !== undefined;
    statements.push(insertFile(context.schema.fileTable, ref.hash, ref.row), {
      sql: `INSERT INTO knapsync_files (hash, byteSize, isUploaded, isWanted) VALUES (?, ?, 1, ?)
            ON CONFLICT (hash) DO UPDATE SET byteSize = max(byteSize, excluded.byteSize),
            isUploaded = 1, isWanted = excluded.isWanted`,
      params: [ref.hash, ref.size, isHere ? 0 : 1],
    });
  }
  return statements;
}

async function writers(
  context: Connected,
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

/** Position records newer than what this device has written for the same row. */
async function positionStatements(
  context: Connected,
  item: string,
  positions: PositionValue[],
): Promise<SqlStatement[]> {
  if (positions.length === 0) return [];
  const known = await writers(context, item, "position");
  return positions
    .filter((position) => !(known.get(position.key) && !isNewer(position, known.get(position.key))))
    .map((position) => {
      const { table, keyJson } = splitKey(position.key);
      return writePosition(context.schema.table(item, table), keyJson, position.value);
    });
}

/** For kinds that never ask: of two writes to a row, the later one stays. */
async function newestStatements(
  context: Connected,
  item: string,
  held: Held[],
): Promise<{ app: SqlStatement[]; state: SqlStatement[] }> {
  const app: SqlStatement[] = [];
  const state: SqlStatement[] = [];
  const known = await writers(context, item, "main");
  const changes = held
    .flatMap((h) => h.entry.changes)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.deviceId < b.deviceId ? -1 : 1));
  const values = new Map<string, string | null>();
  for (const change of changes) {
    const writer = { at: change.at ?? 0, deviceId: change.deviceId };
    for (const { key, value } of change.rows) {
      if (!isNewer(writer, known.get(key))) continue;
      known.set(key, writer);
      values.set(key, value);
      state.push(writerStatement(item, key, "main", change, change.order, writer.at));
    }
  }
  for (const [key, value] of values) {
    const { table: name, keyJson } = splitKey(key);
    const table = context.schema.table(item, name);
    if (value === null) {
      if (table.key.length === 1 && table.key[0] === "id") {
        const [id] = JSON.parse(keyJson) as string[];
        app.push(...unlink(context.schema, table.table, id ?? null));
      }
      app.push(deleteRow(table, keyJson));
    } else {
      const before = (await readRows(context.database, table, table.columns, [keyJson])).get(
        keyJson,
      );
      const at = known.get(key)?.at ?? context.now();
      app.push(...writeRow(table, keyJson, value, before ?? null, at));
    }
  }
  return { app, state };
}

async function hasPending(context: Connected, item: string): Promise<boolean> {
  const rows = await context.database.query(
    "SELECT 1 AS x FROM knapsync_pending WHERE item = ? LIMIT 1",
    [item],
  );
  return rows.length > 0;
}

async function applyItem(
  context: Connected,
  state: State,
  name: string,
  kind: SyncKind,
  held: Held[],
): Promise<boolean> {
  const now = context.now();
  const statements: SqlStatement[] = [];
  const files = await fileStatements(
    context,
    held.flatMap((h) => h.entry.files ?? []),
  );
  const positions = held.flatMap((h) => h.entry.positions ?? []);
  const app: SqlStatement[] = [...files];
  const own: SqlStatement[] = [];
  if (kind.conflict === "ask") {
    const keys = held.flatMap((h) => h.entry.changes.flatMap((c) => c.rows.map((row) => row.key)));
    const loaded = await loadItem(context, name, keys);
    for (const { entry } of held) {
      if (entry.head) receive(loaded.item, { head: entry.head, changes: entry.changes });
    }
    loaded.positions = mergePositions(loaded.positions, positions);
    const updates = settle(deviceOf(state), loaded.item);
    const saved = saveItem(context, loaded, { writeRows: true, at: now });
    app.push(...saved.app);
    own.push(...saved.state);
    // Two devices that agreed by themselves tell the others which history to keep.
    for (const update of updates) own.push(append(state, entryOf(name, update, []), now));
    if (!loaded.item.head.deleted && loaded.item.waiting.length === 0) {
      app.push(...(await positionStatements(context, name, loaded.positions)));
    }
  } else {
    const newest = await newestStatements(context, name, held);
    app.push(...newest.app, ...(await positionStatements(context, name, positions)));
    own.push(...newest.state);
  }
  if (app.length > 0) {
    const { id } = splitItem(name);
    app.push(...(kind.after?.([id]) ?? []));
  }
  statements.push(
    // Fails the whole batch if the user changed the item a moment ago.
    {
      sql: "INSERT INTO knapsync_guard SELECT 1 FROM knapsync_pending WHERE item = ? LIMIT 1",
      params: [name],
    },
    ...unrecorded(app),
    ...own,
    saveState(state),
    {
      sql: "DELETE FROM knapsync_held WHERE id IN (SELECT value FROM json_each(?))",
      params: [JSON.stringify(held.map((h) => h.id))],
    },
  );
  await context.database.batch(statements);
  return app.length > 0;
}

export type Applied = {
  /** Items whose rows changed here. */
  items: string[];
  /** The first item that couldn't be written. The others were still applied. */
  error?: unknown;
};

export async function applyHeld(context: Connected, state: State): Promise<Applied> {
  const rows = await context.database.query(
    "SELECT id, deviceId, item, entryJson FROM knapsync_held ORDER BY id",
  );
  const result: Applied = { items: [] };
  if (rows.length === 0) return result;
  const devices = await context.database.query("SELECT id, readChange FROM knapsync_devices");
  const read: Version = Object.fromEntries(
    devices.map((d) => [String(d.id), Number(d.readChange)]),
  );
  read[state.deviceId] = state.lastChange;
  const items = new Map<string, Held[]>();
  for (const row of rows) {
    const held = {
      id: Number(row.id),
      deviceId: String(row.deviceId),
      entry: JSON.parse(String(row.entryJson)) as Entry,
    };
    // Held back until everything it builds on has been read.
    if (held.entry.head && !isReady(held.entry.head, held.deviceId, read)) continue;
    const list = items.get(String(row.item)) ?? [];
    items.set(String(row.item), list);
    list.push(held);
  }
  const busy = new Set(await busyItems(context));
  const order = [...items.keys()].sort((a, b) => context.schema.rank(a) - context.schema.rank(b));
  for (const name of order) {
    const kind = context.schema.kindOf(name);
    // A kind from a newer app waits here until this one is updated.
    if (!kind || busy.has(name) || (await hasPending(context, name))) continue;
    const seq = state.folder.seq;
    try {
      if (await applyItem(context, state, name, kind, items.get(name) as Held[])) {
        result.items.push(name);
      }
    } catch (error) {
      state.folder.seq = seq;
      if (!(await hasPending(context, name))) result.error ??= error;
    }
  }
  return result;
}
