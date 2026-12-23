/**
 * Files go to storage once, in parts, so a broken connection continues from the last part. They
 * travel beside the changes, several at a time, so that text never waits for them.
 */
import type { Connected } from "./context.js";
import { FILE_PART, paths } from "./format.js";

/** Files moved at the same time. Browsers open six connections to one address. */
const AT_ONCE = 6;
/** So many missing files in a row means their owner is still storing them. */
const GIVE_UP_AFTER = 6;
/**
 * On a service whose limit everyone shares, so many files come at once and the rest at this pace.
 * One new device with a thousand pictures would otherwise use a quarter of it for minutes.
 */
const PACED_AFTER = 100;
const PACE = 200;
const FIRST_WAIT = 60_000;
const LAST_WAIT = 30 * 60_000;
/** Asked for this often in vain, a file counts as one nobody stored. */
export const MISSED = 3;

export const partsOf = (size: number) => Math.max(1, Math.ceil(size / FILE_PART));

/** Runs `work` on each, a few at a time. The first failure stops the rest and is thrown. */
async function each<T>(all: T[], work: (one: T) => Promise<void>, isOver: () => boolean) {
  const left = [...all];
  let failure: { error: unknown } | null = null;
  const lane = async () => {
    while (left.length > 0 && !failure && !isOver()) {
      try {
        await work(left.shift() as T);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
}

export type Moving = {
  /** False once the connection was replaced: nothing is written or noted for it any more. */
  isCurrent(): boolean;
  /** Called after each file, with how many are done. */
  onFile?(done: number, total: number): void;
  /** Called before a part is written, with where. */
  onWrite?(path: string): void;
};

export async function waitingUploads({ database }: Connected) {
  const rows = await database.query(
    "SELECT hash, byteSize FROM knapsync_files WHERE isUploaded = 0 AND isWanted = 0 ORDER BY hash",
  );
  return rows.map((row) => ({ hash: String(row.hash), size: Number(row.byteSize) }));
}

/** Stores every file storage doesn't have yet. Returns how many it stored. */
export async function uploadFiles(context: Connected, moving: Moving): Promise<number> {
  const { database, files, storage, keys } = context;
  const waiting = await waitingUploads(context);
  if (waiting.length === 0) return 0;
  const space = await keys.space();
  let done = 0;
  let stored = 0;
  await each(
    waiting,
    async ({ hash }) => {
      const blob = await files.get(hash);
      // Not here: whoever has it stores it.
      if (blob) {
        const name = await keys.fileName(hash);
        for (let part = 0; part < partsOf(blob.size); part++) {
          if (!moving.isCurrent()) return;
          const path = paths(space).filePart(name, part);
          const bytes = new Uint8Array(
            await blob.slice(part * FILE_PART, (part + 1) * FILE_PART).arrayBuffer(),
          );
          const sealed = await keys.seal(path, bytes);
          if (!moving.isCurrent()) return;
          moving.onWrite?.(path);
          await storage.write(path, sealed);
        }
        if (!moving.isCurrent()) return;
        await database.batch([
          {
            sql: "UPDATE knapsync_files SET isUploaded = 1, byteSize = ? WHERE hash = ?",
            params: [blob.size, hash],
          },
        ]);
        stored += 1;
      }
      done += 1;
      moving.onFile?.(done, waiting.length);
    },
    () => !moving.isCurrent(),
  );
  return stored;
}

/** Null when storage doesn't have it, or not whole. */
async function fetchFile(context: Connected, hash: string, size: number): Promise<boolean> {
  const { storage, keys } = context;
  const space = await keys.space();
  const name = await keys.fileName(hash);
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let part = 0; part < partsOf(size); part++) {
    const path = paths(space).filePart(name, part);
    const found = await storage.read(path);
    if (!found || found === "same") return false;
    try {
      parts.push(new Uint8Array(await keys.open(path, found.bytes)));
    } catch {
      // Cut off or damaged: the file stays wanted, and its owner stores it again.
      return false;
    }
  }
  return storeFile(context, hash, parts);
}

/** Puts the parts together and keeps them. False when they don't make the file asked for. */
async function storeFile(
  { files, database, schema }: Connected,
  hash: string,
  parts: Uint8Array<ArrayBuffer>[],
): Promise<boolean> {
  const { table, hash: column, columns } = schema.fileTable;
  const [row] = columns.includes("mimeType")
    ? await database.query(`SELECT mimeType FROM ${table} WHERE ${column} = ?`, [hash])
    : [];
  const stored = await files.put(new Blob(parts, { type: String(row?.mimeType ?? "") }));
  return stored === hash;
}

/** Files whose rows have arrived and whose bytes haven't, less those that nobody has stored. */
export async function wantedFiles({ database, misses }: Connected) {
  // A size below zero says the device that sent the row didn't have the file either.
  const rows = await database.query(
    "SELECT hash, byteSize FROM knapsync_files WHERE isWanted = 1 AND byteSize >= 0 ORDER BY hash",
  );
  return rows
    .map((row) => ({ hash: String(row.hash), size: Number(row.byteSize) }))
    .map((file) => ({ ...file, isMissed: (misses.get(file.hash)?.tries ?? 0) >= MISSED }));
}

/** Gets the files that are wanted. Returns how many it got. */
export async function downloadFiles(context: Connected, moving: Moving): Promise<number> {
  const { misses, database } = context;
  const now = context.now();
  const wanted = (await wantedFiles(context)).filter(({ hash }) => {
    const wait = (misses.get(hash)?.nextAt ?? 0) - now;
    // Longer than any wait there is: the clock was set back.
    return wait <= 0 || wait > LAST_WAIT;
  });
  let count = 0;
  let inVain = 0;
  let started = 0;
  let nextStart = 0;
  const pace = async () => {
    if (!context.storage.sharedLimit || ++started <= PACED_AFTER) return;
    const at = Math.max(Date.now(), nextStart);
    nextStart = at + PACE;
    await new Promise((done) => setTimeout(done, at - Date.now()));
  };
  await each(
    wanted,
    async ({ hash, size }) => {
      await pace();
      if (!moving.isCurrent()) return;
      if (!(await fetchFile(context, hash, size))) {
        inVain += 1;
        const tries = (misses.get(hash)?.tries ?? 0) + 1;
        const wait = Math.min(FIRST_WAIT * 2 ** (tries - 1), LAST_WAIT);
        misses.set(hash, { tries, nextAt: context.now() + wait });
        return;
      }
      inVain = 0;
      misses.delete(hash);
      await database.batch([
        { sql: "UPDATE knapsync_files SET isWanted = 0 WHERE hash = ?", params: [hash] },
      ]);
      count += 1;
      moving.onFile?.(count, wanted.length);
    },
    () => !moving.isCurrent() || inVain >= GIVE_UP_AFTER,
  );
  return count;
}
