/** Writes this device's folder: `recent`, the numbered files and, when tidying, `base`. */
import { type Connected, type Folder, type State, saveState } from "./context.js";
import { uploadFiles } from "./files.js";
import {
  type BaseFile,
  type Entry,
  LOG_LIMIT,
  type LogFile,
  type PositionValue,
  paths,
  RECENT_LIMIT,
  type Recent,
  TIDY_AT,
} from "./format.js";
import { readValues } from "./items.js";
import { fileRefs } from "./pack.js";
import type { Change, Head } from "./settle.js";
import { readRows, splitKey } from "./tables.js";

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function put({ storage, keys }: Connected, path: string, value: unknown) {
  return storage.write(path, await keys.seal(path, json(value)));
}

export type Limits = { recent: number; log: number; tidyAt: number };

export const LIMITS: Limits = { recent: RECENT_LIMIT, log: LOG_LIMIT, tidyAt: TIDY_AT };

/** What this device tells others besides its changes. */
export type News = Pick<Recent, "seen" | "allowed" | "removed" | "wanted" | "openedAt" | "name">;

export async function newsOf(context: Connected, state: State): Promise<News> {
  const devices = await context.database.query(
    "SELECT id, isAllowed, isRemoved, readChange FROM knapsync_devices ORDER BY id",
  );
  const wanted = await context.database.query(
    "SELECT hash FROM knapsync_files WHERE isWanted = 1 ORDER BY hash",
  );
  const active = devices.filter((d) => d.isAllowed && !d.isRemoved);
  return {
    name: state.name,
    openedAt: state.folder.openedAt,
    seen: Object.fromEntries(active.map((d) => [String(d.id), Number(d.readChange)])),
    // Only what a person allowed here or elsewhere is passed on, never what was taken on trust
    // when joining.
    allowed: active.filter((d) => d.isAllowed === 1).map((d) => String(d.id)),
    removed: devices.filter((d) => d.isRemoved).map((d) => String(d.id)),
    wanted: wanted.map((row) => String(row.hash)),
  };
}

export const hasNews = (state: State, news: News) =>
  state.folder.seq > state.folder.published.seq ||
  state.folder.published.news !== JSON.stringify(news);

async function writeRecent(
  context: Connected,
  state: State,
  news: News,
  folder: Folder,
  entries: Entry[],
) {
  const recent: Recent = {
    device: state.deviceId,
    ...news,
    lastChange: state.lastChange,
    seq: folder.seq,
    base: folder.base,
    logs: folder.logs,
    entries,
  };
  const space = await context.keys.space();
  return put(context, paths(space).recent(state.deviceId), recent);
}

/** Writes what is new. A crash at any point only leaves files that are written again. */
export async function save(
  context: Connected,
  state: State,
  limits: Limits = LIMITS,
): Promise<string | undefined> {
  await uploadFiles(context);
  const news = await newsOf(context, state);
  const space = await context.keys.space();
  const folder: Folder = { ...state.folder, logs: [...state.folder.logs] };
  const rows = await context.database.query(
    "SELECT seq, entryJson, size FROM knapsync_outbox WHERE seq > ? ORDER BY seq",
    [folder.loggedSeq],
  );
  let entries = rows.map((row) => JSON.parse(String(row.entryJson)) as Entry);
  if (rows.reduce((sum, row) => sum + Number(row.size), 0) > limits.recent) {
    let start = 0;
    let size = 0;
    for (let i = 0; i < rows.length; i++) {
      size += Number(rows[i]?.size);
      const isLast = i === rows.length - 1;
      if (!isLast && size + Number(rows[i + 1]?.size) <= limits.log) continue;
      const part = entries.slice(start, i + 1);
      const n = folder.nextFile++;
      await put(context, paths(space).log(state.deviceId, n), { entries: part } satisfies LogFile);
      folder.logs.push({ n, from: part[0]?.seq ?? 0, to: part.at(-1)?.seq ?? 0 });
      folder.loggedSeq = part.at(-1)?.seq ?? folder.loggedSeq;
      start = i + 1;
      size = 0;
    }
    entries = [];
  }
  const { tag } = await writeRecent(context, state, news, folder, entries);
  folder.published = { seq: folder.seq, news: JSON.stringify(news) };
  folder.dirtySince = null;
  folder.savedAt = context.now();
  state.folder = folder;
  await context.database.batch([
    saveState(state),
    { sql: "UPDATE knapsync_outbox SET isStored = 1" },
    { sql: "DELETE FROM knapsync_outbox WHERE seq <= ?", params: [folder.loggedSeq] },
  ]);
  return tag;
}

/** Tidying needs every edit packed and every question answered. */
export async function canTidy(context: Connected, state: State, limits: Limits): Promise<boolean> {
  if (!state.folder.needsTidy && state.folder.logs.length < limits.tidyAt) return false;
  const [busy] = await context.database.query(
    `SELECT EXISTS(SELECT 1 FROM knapsync_pending) + EXISTS(SELECT 1 FROM knapsync_packing)
     + EXISTS(SELECT 1 FROM knapsync_items WHERE waitingJson <> '[]') AS n`,
  );
  return Number(busy?.n) === 0;
}

type Own = {
  item: string;
  key: string;
  part: string;
  deviceId: string;
  number: number;
  sortOrder: number;
  at: number;
};

/** Each item's version, with the rows written last by this device or a removed one. */
async function baseEntries(context: Connected, state: State): Promise<Entry[]> {
  const { database } = context;
  const rows = (await database.query(
    `SELECT item, key, part, deviceId, number, sortOrder, at FROM knapsync_rows
     WHERE deviceId = ? OR deviceId IN (SELECT id FROM knapsync_devices WHERE isRemoved = 1)`,
    [state.deviceId],
  )) as unknown as Own[];
  const heads = await database.query("SELECT item, headJson FROM knapsync_items");
  const items = new Map<string, { head?: Head; rows: Own[] }>(
    heads.map((row) => [
      String(row.item),
      { head: JSON.parse(String(row.headJson)) as Head, rows: [] },
    ]),
  );
  for (const row of rows) {
    const item = items.get(row.item) ?? { rows: [] };
    items.set(row.item, item);
    item.rows.push(row);
  }
  const entries: Entry[] = [];
  for (const [name, { head, rows: own }] of items) {
    if (!context.schema.kindOf(name)) continue;
    const main = own.filter((row) => row.part === "main");
    const values = await readValues(
      context,
      name,
      main.map((row) => row.key),
    );
    const changes = new Map<string, Change>();
    for (const row of main) {
      const id = `${row.deviceId}:${row.number}`;
      const change = changes.get(id) ?? {
        deviceId: row.deviceId,
        number: row.number,
        order: row.sortOrder,
        at: row.at,
        rows: [],
      };
      changes.set(id, change);
      change.rows.push({ key: row.key, value: values.get(row.key) ?? null });
    }
    const positions: PositionValue[] = [];
    for (const row of own.filter((r) => r.part === "position")) {
      const { table, keyJson } = splitKey(row.key);
      const described = context.schema.table(name, table);
      const found = await readRows(database, described, described.position ?? [], [keyJson]);
      const value = found.get(keyJson);
      if (value) positions.push({ key: row.key, value, deviceId: row.deviceId, at: row.at });
    }
    if (!head && changes.size === 0 && positions.length === 0) continue;
    const files = await fileRefs(context, [...values.values()]);
    entries.push({
      seq: 0,
      item: name,
      ...(head && { head }),
      changes: [...changes.values()],
      ...(positions.length > 0 && { positions }),
      ...(files.length > 0 && { files }),
    });
  }
  return entries;
}

/**
 * Merges everything into a new `base`. The files it replaces are deleted by the next tidy, so a
 * device that is still reading them isn't interrupted.
 */
export async function tidy(context: Connected, state: State): Promise<string | undefined> {
  const space = await context.keys.space();
  const { storage } = context;
  for (const path of state.folder.garbage) await storage.delete(path);
  await uploadFiles(context);
  const news = await newsOf(context, state);
  const folder: Folder = { ...state.folder, garbage: [] };
  const n = folder.nextFile++;
  await put(context, paths(space).base(state.deviceId, n), {
    upTo: folder.seq,
    entries: await baseEntries(context, state),
  } satisfies BaseFile);
  folder.garbage = [
    ...(folder.base ? [paths(space).base(state.deviceId, folder.base.n)] : []),
    ...folder.logs.map((log) => paths(space).log(state.deviceId, log.n)),
  ];
  folder.base = { n, upTo: folder.seq };
  folder.logs = [];
  folder.loggedSeq = folder.seq;
  folder.needsTidy = false;
  const { tag } = await writeRecent(context, state, news, folder, []);
  folder.published = { seq: folder.seq, news: JSON.stringify(news) };
  folder.dirtySince = null;
  folder.savedAt = context.now();
  state.folder = folder;
  await context.database.batch([saveState(state), { sql: "DELETE FROM knapsync_outbox" }]);
  return tag;
}
