/** Applies what was read, following the conflict rules. */
import { type Connected, type State, saveState } from "./context.js";
import type { SqlStatement } from "./database.js";
import type { Entry, FileRef, PositionValue } from "./format.js";
import {
  deviceOf,
  loadItem,
  mergePositions,
  removedDevices,
  restored,
  saveItem,
  type Writer,
  writerStatement,
  writers,
} from "./items.js";
import type { Link, SyncKind, SyncTable } from "./kinds.js";
import { append } from "./outbox.js";
import { busyItems, entryOf, fileRefs } from "./pack.js";
import { unrecorded } from "./recording.js";
import {
  answer,
  type Device,
  type Item,
  isReady,
  preview,
  question,
  receive,
  repair,
  settle,
  type Update,
  type Version,
} from "./settle.js";
import {
  deleteRow,
  insertFile,
  readRows,
  relink,
  splitItem,
  splitKey,
  unlink,
  writePosition,
  writeRow,
} from "./tables.js";

/** Items applied before screens are told, while there are more. */
const TELL_EVERY = 40;

type Held = { id: number; deviceId: string; entry: Entry };

/** False when the entries name a table or column from a newer app. */
function isUnderstood(kind: SyncKind, held: Held[]): boolean {
  const known = (key: string, value: string | null, part: "columns" | "position") => {
    if (key === "") return true;
    const table = kind.tables.find((t) => t.table === splitKey(key).table);
    if (!table) return false;
    const columns: readonly string[] = [...(table[part] ?? []), ...table.key];
    return value === null || Object.keys(JSON.parse(value)).every((c) => columns.includes(c));
  };
  return held.every(
    ({ entry }) =>
      entry.changes.every((change) =>
        change.rows.every((row) => known(row.key, row.value, "columns")),
      ) && (entry.positions ?? []).every((p) => known(p.key, p.value, "position")),
  );
}

/** A column that points at a row this device doesn't have, of an item still waiting. */
type Pointer = { target: string; link: Link; id: string; table: SyncTable; keyJson: string };

async function pointers(context: Connected, item: string, held: Held[], waiting: Set<string>) {
  const found: Pointer[] = [];
  for (const { entry } of held) {
    for (const { key, value } of entry.changes.flatMap((change) => change.rows)) {
      if (value === null || key === "") continue;
      const { table: name, keyJson } = splitKey(key);
      const table = context.schema.table(item, name);
      for (const { item: target, link, id } of context.schema.targets(table, keyJson, value)) {
        if (target === item || !waiting.has(target)) continue;
        const sql = `SELECT 1 AS x FROM ${link.to} WHERE id = ?`;
        const [here] = await context.database.query(sql, [id]);
        if (!here) found.push({ target, link, id, table, keyJson });
      }
    }
  }
  return found;
}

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

/** Position records newer than what this device has written for the same row. */
export async function positionStatements(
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

/**
 * For things that can come back under the same id, such as an addon, a removal isn't final. When
 * one side removed it and the other changed it, the removal is chosen, the same way everywhere.
 */
function chooseRemoval(kind: SyncKind, device: Device, item: Item): Update[] {
  const found = question(device, item);
  if (!found || kind.removal !== "wins") return [];
  const theirs = preview(device, item, found.head).rows;
  const root = kind.tables[0]?.table;
  const keys = [...new Set([...item.rows.keys(), ...theirs.keys()])].filter(
    (key) => splitKey(key).table === root,
  );
  if (keys.length === 0) return [];
  const isGone = (rows: Item["rows"]) =>
    keys.every((key) => (rows.get(key)?.value ?? null) === null);
  if (isGone(item.rows) === isGone(theirs)) return [];
  return answer(device, item, isGone(item.rows) ? "mine" : "theirs");
}

/** Marks the changes just made with the time, which is only ever shown. */
export function stampNew(device: Device, item: Item, updates: Update[], at: number): void {
  for (const change of updates.flatMap((update) => update.changes)) change.at ??= at;
  for (const undo of item.applied) if (undo.deviceId === device.id) undo.at ??= at;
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
  removed: Set<string>,
): Promise<{ isWritten: boolean; isReplaced: boolean }> {
  const now = context.now();
  const statements: SqlStatement[] = [];
  let isReplaced = false;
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
    const device = deviceOf(state);
    const before = ownState(device.id, loaded.item);
    const updates = settle(device, loaded.item);
    isReplaced = isReplacedBy(before, ownState(device.id, loaded.item));
    updates.push(...chooseRemoval(kind, device, loaded.item));
    const repaired = repair(device, loaded.item);
    if (repaired) updates.push(repaired);
    stampNew(device, loaded.item, updates, now);
    const again = restored(loaded, state, removed);
    if (again.length > 0) updates.push({ head: loaded.item.head, changes: again });
    state.lastChange = device.lastChange;
    const saved = saveItem(context, loaded, { writeRows: true, at: now });
    app.push(...saved.app);
    own.push(...saved.state);
    // Two devices that agreed by themselves tell the others which history to keep.
    for (const update of updates) {
      const values = update.changes.flatMap((change) => change.rows.map((row) => row.value));
      const refs = await fileRefs(context, values);
      own.push(append(state, entryOf(name, update, refs), now));
    }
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
  return { isWritten: app.length > 0, isReplaced };
}

/** This device's changes that are applied to the item, and what the item shows. */
function ownState(deviceId: string, item: Item): { own: Set<number>; shown: string } {
  const own = new Set(
    item.applied.filter((undo) => undo.deviceId === deviceId).map((undo) => undo.number),
  );
  const rows = [...item.rows].flatMap(([key, { value }]) => (value === null ? [] : [[key, value]]));
  return { own, shown: JSON.stringify(rows.sort()) };
}

/** True when a change made here was taken back and the item shows something else now. */
function isReplacedBy(before: ReturnType<typeof ownState>, after: ReturnType<typeof ownState>) {
  return [...before.own].some((n) => !after.own.has(n)) && before.shown !== after.shown;
}

export type Applied = {
  /** Items whose rows changed here. */
  items: string[];
  /** Items where another device's choice replaced a change made here, without asking. */
  replaced: string[];
  /** The first item that couldn't be written. The others were still applied. */
  error?: unknown;
};

export async function applyHeld(context: Connected, state: State): Promise<Applied> {
  const rows = await context.database.query(
    "SELECT id, deviceId, item, entryJson FROM knapsync_held ORDER BY id",
  );
  const result: Applied = { items: [], replaced: [] };
  if (rows.length === 0) return result;
  const known = await context.database.query(
    `SELECT id, max(number) AS number FROM (
       SELECT id, readChange AS number FROM knapsync_devices
       UNION ALL SELECT deviceId, number FROM knapsync_covered) GROUP BY id`,
  );
  const read: Version = Object.fromEntries(known.map((d) => [String(d.id), Number(d.number)]));
  read[state.deviceId] = state.lastChange;
  const removed = await removedDevices(context);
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
  // Everything read and not yet applied, ready or not.
  const waiting = new Set(rows.map((row) => String(row.item)));
  const later: Pointer[] = [];
  /** Items whose links are filled in at the end, which changes them once more. */
  const linked = new Set<string>();
  let done = 0;
  for (const name of order) {
    context.progress?.({ step: "applying", done, total: order.length });
    done += 1;
    const kind = context.schema.kindOf(name);
    const held = items.get(name) as Held[];
    // What comes from a newer app waits here until this one is updated.
    if (!kind || !isUnderstood(kind, held)) continue;
    if (busy.has(name) || (await hasPending(context, name))) continue;
    const points = await pointers(context, name, held, waiting);
    // Writing a row now would drop it or empty the link, so it waits for its target. A target
    // of a later kind may point back: that link is filled in afterwards instead.
    const rank = context.schema.rank(name);
    const isBlocked = points.some(
      (p) => p.link.missing === "dropRow" || context.schema.rank(p.target) < rank,
    );
    if (isBlocked) continue;
    const { seq } = state.folder;
    const { lastChange } = state;
    try {
      const done = await applyItem(context, state, name, kind, held, removed);
      if (done.isReplaced) result.replaced.push(name);
      if (done.isWritten) {
        result.items.push(name);
        waiting.delete(name);
        later.push(...points);
        if (points.length > 0) linked.add(name);
        if (result.items.length >= TELL_EVERY) {
          context.arrived?.(result.items.splice(0), result.replaced.splice(0));
        }
      }
    } catch (error) {
      state.folder.seq = seq;
      state.lastChange = lastChange;
      if (!(await hasPending(context, name))) result.error ??= error;
    }
  }
  const links = later.filter((p) => !waiting.has(p.target));
  if (links.length > 0) {
    await context.database.batch(
      unrecorded(links.map((p) => relink(p.table, p.keyJson, p.link.column, p.id))),
    );
    result.items = [...new Set([...result.items, ...linked])];
  }
  return result;
}

/**
 * Clears the text that changes replaced once every device has all of an item's changes, so none of
 * them is going to be taken back. Which changes were made is still remembered.
 */
export async function clearOld(context: Connected): Promise<void> {
  const devices = await context.database.query(
    "SELECT id, seenJson FROM knapsync_devices WHERE isAllowed > 0 AND isRemoved = 0",
  );
  if (devices.length === 0) return;
  const seen = devices.map((d) => ({
    id: String(d.id),
    seen: JSON.parse(String(d.seenJson)) as Version,
  }));
  const changes = await context.database.query(
    `SELECT DISTINCT b.item, b.deviceId, b.number, b.beforeValue IS NOT NULL AS hasText
     FROM knapsync_before b JOIN knapsync_items i ON i.item = b.item
     WHERE b.item IN (SELECT item FROM knapsync_before WHERE beforeValue IS NOT NULL)
     AND i.waitingJson = '[]' AND b.item NOT IN (SELECT item FROM knapsync_held)
     AND b.item NOT IN (SELECT item FROM knapsync_pending)`,
  );
  const unseen = new Set<string>();
  for (const change of changes) {
    const author = String(change.deviceId);
    const isSeen = seen.every(
      (other) => other.id === author || (other.seen[author] ?? 0) >= Number(change.number),
    );
    if (!isSeen) unseen.add(String(change.item));
  }
  const done = new Set(
    changes
      .filter((change) => change.hasText === 1 && !unseen.has(String(change.item)))
      .map((change) => String(change.item)),
  );
  if (done.size === 0) return;
  await context.database.batch(
    [
      {
        sql: `UPDATE knapsync_before SET beforeValue = NULL, beforeDevice = NULL, beforeNumber = -1
              WHERE beforeValue IS NOT NULL AND item IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify([...done])],
      },
    ],
    { erase: true },
  );
}
