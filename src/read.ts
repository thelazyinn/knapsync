/** Reads the other devices' folders into `knapsync_held`, to be applied afterwards. */
import type { Connected, State } from "./context.js";
import type { SqlStatement } from "./database.js";
import { type BaseFile, type Entry, type LogFile, paths, type Recent } from "./format.js";
import { isNewerFormat, NewerFormatError } from "./keys.js";
import { MovedError } from "./storage.js";

/** The tag of each file as last read in full, to skip what hasn't changed. */
export type Tags = Map<string, string>;

export const RESTING_AFTER = 3 * 24 * 60 * 60 * 1000;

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

export type ReadResult = {
  /** A device joined or stopped resting, so what is waiting should be saved at once. */
  isUrgent: boolean;
};

/** Takes in what a device says about its folder, whether it came from storage or a relay. */
export async function takeRecent(
  context: Connected,
  state: State,
  recent: Recent,
  /** Only who the device is, while this one is being filled by another. */
  skipData = false,
): Promise<ReadResult & { isComplete: boolean }> {
  const { database } = context;
  const id = recent.device;
  const space = await context.keys.space();
  const now = context.now();
  const [known] = await database.query("SELECT * FROM knapsync_devices WHERE id = ?", [id]);
  // 1: allowed by a person. 2: was already there when this device joined, so it is read, but
  // not vouched for. A device that lists us has allowed us, which makes it one of the first.
  const listsUs = recent.allowed.includes(state.deviceId);
  let standing = known ? Number(known.isAllowed) : state.folder.isFirstRound ? 2 : 0;
  if (standing === 2 && listsUs) standing = 1;
  const isRemoved = known?.isRemoved === 1;
  const wasOpened = Number(known?.openedAt ?? 0);
  const seenAt = Number(known?.lastSeenAt ?? now);
  const hasOpened = recent.openedAt !== wasOpened;
  const isUrgent = !known || (hasOpened && now - seenAt > RESTING_AFTER);
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO knapsync_devices (id, name, isAllowed, openedAt, lastSeenAt)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name,
            isAllowed = excluded.isAllowed, openedAt = excluded.openedAt,
            lastSeenAt = excluded.lastSeenAt`,
      params: [id, recent.name, standing, recent.openedAt, hasOpened ? now : seenAt],
    },
  ];
  if (standing === 0 || isRemoved) {
    await database.batch(statements);
    return { isUrgent, isComplete: false };
  }
  // What an allowed device has allowed or removed holds here too.
  for (const other of standing === 1 ? recent.allowed : []) {
    if (other === state.deviceId) continue;
    statements.push({
      sql: `INSERT INTO knapsync_devices (id, isAllowed, lastSeenAt) VALUES (?, 1, ?)
            ON CONFLICT (id) DO UPDATE SET isAllowed = 1`,
      params: [other, now],
    });
  }
  for (const other of standing === 1 ? recent.removed : []) {
    statements.push({
      sql: `INSERT INTO knapsync_devices (id, isRemoved, lastSeenAt) VALUES (?, 1, ?)
            ON CONFLICT (id) DO UPDATE SET isRemoved = 1`,
      params: [other, now],
    });
  }
  // Someone couldn't get these, so whoever has them stores them again.
  statements.push({
    sql: `UPDATE knapsync_files SET isUploaded = 0
          WHERE isWanted = 0 AND hash IN (SELECT value FROM json_each(?))`,
    params: [JSON.stringify(recent.wanted)],
  });
  if (skipData) {
    await database.batch(statements);
    return { isUrgent, isComplete: false };
  }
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
  await database.batch(statements);
  return { isUrgent, isComplete };
}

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

export async function readOthers(
  context: Connected,
  state: State,
  tags: Tags,
  skipData = false,
): Promise<ReadResult> {
  const { database, storage, keys } = context;
  const space = await keys.space();
  const folder = paths(space).devices;
  const listed = await storage.list(folder);
  if (listed.some((entry) => entry.path === paths(space).moved))
    await checkMoved(context, state.deviceId);
  const ids = listed
    .map((entry) => entry.path.slice(folder.length).split("/"))
    .filter((parts) => parts.length === 2 && parts[1] === "recent")
    .map((parts) => parts[0] as string)
    .filter((id) => id !== state.deviceId)
    .sort();
  const byPath = new Map(listed.map((entry) => [entry.path, entry]));
  let isUrgent = false;
  for (const id of ids) {
    const path = paths(space).recent(id);
    const knownTag = tags.get(path);
    if (knownTag !== undefined && byPath.get(path)?.tag === knownTag) continue;
    const found = await open<Recent>(context, path, knownTag);
    if (!found && state.folder.isFirstRound) {
      // There when this device joined, so it is one of the user's, readable yet or not.
      await database.batch([
        {
          sql: "INSERT OR IGNORE INTO knapsync_devices (id, isAllowed, lastSeenAt) VALUES (?, 2, ?)",
          params: [id, context.now()],
        },
      ]);
    }
    if (!found || found === "same" || found.value.device !== id) continue;
    const taken = await takeRecent(context, state, found.value, skipData);
    isUrgent ||= taken.isUrgent;
    if (taken.isComplete && found.tag) tags.set(path, found.tag);
  }
  return { isUrgent };
}
