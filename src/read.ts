/** Reads the other devices' folders into `knapsync_held`, to be applied afterwards. */
import { type Connected, type State, saveState } from "./context.js";
import type { SqlStatement } from "./database.js";
import { type BaseFile, type Entry, type LogFile, paths, type Recent } from "./format.js";
import { removedDevices } from "./items.js";
import { isNewerFormat, NewerFormatError } from "./keys.js";
import { MovedError } from "./storage.js";

/** The tag of each file as last read in full, to skip what hasn't changed. */
export type Tags = Map<string, string>;

/**
 * A file, decrypted. "same" when the tag still matches. Null when it is missing, cut off or damaged:
 * none of these says anything, so it is tried again later.
 */
export async function open<T>(
  { storage, keys }: Connected,
  path: string,
  tag?: string,
): Promise<{ value: T; tag?: string } | "same" | null> {
  const found = await storage.read(path, tag);
  if (found === null || found === "same") return found;
  // Seen here, since an error from `keys.open` may cross a process as plain text.
  if (isNewerFormat(found.bytes)) throw new NewerFormatError();
  try {
    const value = JSON.parse(new TextDecoder().decode(await keys.open(path, found.bytes))) as T;
    return { value, tag: found.tag };
  } catch {
    return null;
  }
}

/** Throws when the devices of this space have moved to another code. */
export async function checkMoved(context: Connected, deviceId: string): Promise<void> {
  const { moved } = paths(await context.keys.space());
  const found = await open<{ removed?: string[] }>(context, moved);
  if (found === null || found === "same") return;
  throw new MovedError(found.value.removed?.includes(deviceId) ?? false);
}

/** The entries after `from` that can be had now, in order and without gaps. */
async function entriesAfter(
  context: Connected,
  space: string,
  recent: Recent,
  from: number,
): Promise<{ entries: Entry[]; upTo: number }> {
  const entries: Entry[] = [];
  let upTo = from;
  const take = (list: Entry[]) => {
    for (const entry of list) {
      if (entry.seq <= upTo) continue;
      if (entry.seq !== upTo + 1) return;
      entries.push(entry);
      upTo = entry.seq;
    }
  };
  if (recent.base && upTo < recent.base.upTo) {
    const found = await open<BaseFile>(context, paths(space).base(recent.device, recent.base.n));
    if (!found || found === "same" || found.value.upTo < recent.base.upTo) return { entries, upTo };
    entries.push(...found.value.entries);
    upTo = recent.base.upTo;
  }
  for (const log of [...recent.logs].sort((a, b) => a.n - b.n)) {
    if (log.to <= upTo) continue;
    const found = await open<LogFile>(context, paths(space).log(recent.device, log.n));
    if (!found || found === "same") return { entries, upTo };
    take(found.value.entries);
    // An older copy of a numbered file holds less than it should.
    if (upTo < log.to) return { entries, upTo };
  }
  take(recent.entries);
  return { entries, upTo };
}

/**
 * Takes in what a device says about its folder, whether it came from storage or a relay. True when
 * everything it has written is here now. Throws when it says that this device was removed.
 */
export async function takeRecent(
  context: Connected,
  state: State,
  recent: Recent,
): Promise<boolean> {
  const { database } = context;
  const id = recent.device;
  if (recent.removed.includes(state.deviceId)) throw new MovedError(true);
  const space = await context.keys.space();
  const now = context.now();
  const [known] = await database.query("SELECT * FROM knapsync_devices WHERE id = ?", [id]);
  // What a removed device wrote is in the folder of whoever removed it.
  if (known?.isRemoved === 1) return true;
  const hasOpened = recent.openedAt !== Number(known?.openedAt ?? 0);
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO knapsync_devices (id, name, isAllowed, openedAt, lastSeenAt)
            VALUES (?, ?, 1, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name,
            isAllowed = 1, openedAt = excluded.openedAt, lastSeenAt = excluded.lastSeenAt`,
      params: [
        id,
        recent.name,
        recent.openedAt,
        hasOpened ? now : Number(known?.lastSeenAt ?? now),
      ],
    },
  ];
  const gone = await removedDevices(context);
  const news = recent.removed.filter((other) => !gone.has(other));
  for (const other of news) statements.push(removal(other, now));
  // Someone couldn't get these, so whoever has them stores them again.
  statements.push({
    sql: `UPDATE knapsync_files SET isUploaded = 0
          WHERE isWanted = 0 AND hash IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(recent.wanted)],
  });
  statements.push(...coveredStatements(state, recent.covers));
  const readSeq = Number(known?.readSeq ?? 0);
  let isComplete = false;
  // A lower number is an older copy of the file.
  if (recent.seq >= readSeq) {
    const { entries, upTo } = await entriesAfter(context, space, recent, readSeq);
    isComplete = upTo >= recent.seq;
    for (const entry of entries) statements.push(heldStatement(id, entry));
    statements.push({
      sql: "UPDATE knapsync_devices SET readSeq = ? WHERE id = ?",
      params: [upTo, id],
    });
    if (isComplete) {
      statements.push({
        sql: "UPDATE knapsync_devices SET readChange = ?, seenJson = ? WHERE id = ?",
        params: [recent.lastChange, JSON.stringify(recent.seen), id],
      });
    }
  }
  // Everything it wrote is here, so nothing is lost by not reading it any more.
  const isLeaving = recent.hasLeft === true && isComplete;
  if (isLeaving) statements.push(removal(id, now));
  if (isLeaving || news.length > 0) {
    // This device's folder is to hold the rows of a device that is gone.
    state.folder.needsTidy = true;
    statements.push(saveState(state));
  }
  await database.batch(statements);
  return isComplete;
}

/** Stops counting a device as one in use. */
export const removal = (id: string, now: number): SqlStatement => ({
  sql: `INSERT INTO knapsync_devices (id, isAllowed, isRemoved, lastSeenAt) VALUES (?, 1, 1, ?)
        ON CONFLICT (id) DO UPDATE SET isRemoved = 1`,
  params: [id, now],
});

export const heldStatement = (deviceId: string, entry: Entry): SqlStatement => ({
  sql: "INSERT INTO knapsync_held (deviceId, item, entryJson) VALUES (?, ?, ?)",
  params: [deviceId, entry.item, JSON.stringify(entry)],
});

/** Changes of other devices that a folder says it includes. */
export const coveredStatements = (state: State, covers: Record<string, number>): SqlStatement[] =>
  Object.entries(covers)
    .filter(([other]) => other !== state.deviceId)
    .map(([other, number]) => ({
      sql: `INSERT INTO knapsync_covered (deviceId, number) VALUES (?, ?)
            ON CONFLICT (deviceId) DO UPDATE SET number = max(number, excluded.number)`,
      params: [other, number],
    }));

/**
 * Reads the devices whose folder changed. `isKnownOnly` asks only about the devices seen before,
 * which costs far less than a list on a service that counts requests.
 */
export async function readOthers(
  context: Connected,
  state: State,
  tags: Tags,
  isKnownOnly = false,
): Promise<void> {
  const { database } = context;
  const space = await context.keys.space();
  const listed = isKnownOnly
    ? await knownDevices(context, space)
    : await listDevices(context, state);
  for (const { id, path, tag } of listed) {
    const knownTag = tags.get(path);
    if (tag !== undefined && knownTag === tag) continue;
    const found = await open<Recent>(context, path, knownTag);
    if (!found && state.folder.isFirstRound) {
      // There when this device joined, so it is one of the user's, readable yet or not.
      await database.batch([
        {
          sql: "INSERT OR IGNORE INTO knapsync_devices (id, isAllowed, lastSeenAt) VALUES (?, 1, ?)",
          params: [id, context.now()],
        },
      ]);
    }
    if (!found || found === "same" || found.value.device !== id) continue;
    const isComplete = await takeRecent(context, state, found.value);
    if (isComplete && found.tag) tags.set(path, found.tag);
  }
}

type Listed = { id: string; path: string; tag?: string };

async function knownDevices({ database }: Connected, space: string): Promise<Listed[]> {
  const rows = await database.query(
    "SELECT id FROM knapsync_devices WHERE isRemoved = 0 ORDER BY id",
  );
  return rows.map(({ id }) => ({ id: String(id), path: paths(space).recent(String(id)) }));
}

async function listDevices(context: Connected, state: State): Promise<Listed[]> {
  const space = await context.keys.space();
  const folder = paths(space).devices;
  const listed = await context.storage.list(folder);
  if (listed.some((entry) => entry.path === paths(space).moved))
    await checkMoved(context, state.deviceId);
  return listed
    .map((entry) => ({ ...entry, parts: entry.path.slice(folder.length).split("/") }))
    .filter(({ parts }) => parts.length === 2 && parts[1] === "recent")
    .map(({ parts, path, tag }) => ({ id: parts[0] as string, path, tag }))
    .filter(({ id }) => id !== state.deviceId)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}
