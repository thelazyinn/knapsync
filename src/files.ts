/** Files go to storage once, in parts, so a broken connection continues from the last part. */
import type { Connected } from "./context.js";
import { FILE_PART, paths } from "./format.js";

export const partsOf = (size: number) => Math.max(1, Math.ceil(size / FILE_PART));

/**
 * Stores every file storage doesn't have yet. It runs before the changes that use them are
 * written, so a reader never meets a change whose file is still to come.
 */
export async function uploadFiles(context: Connected): Promise<void> {
  const { database, files, storage, keys } = context;
  const waiting = await database.query(
    "SELECT hash FROM knapsync_files WHERE isUploaded = 0 AND isWanted = 0",
  );
  if (waiting.length === 0) return;
  const space = await keys.space();
  let done = 0;
  for (const row of waiting) {
    context.progress?.({ step: "uploading", done, total: waiting.length });
    done += 1;
    const hash = String(row.hash);
    const blob = await files.get(hash);
    // Not here: whoever has it stores it.
    if (!blob) continue;
    const name = await keys.fileName(hash);
    for (let part = 0; part < partsOf(blob.size); part++) {
      const path = paths(space).filePart(name, part);
      const bytes = new Uint8Array(
        await blob.slice(part * FILE_PART, (part + 1) * FILE_PART).arrayBuffer(),
      );
      await storage.write(path, await keys.seal(path, bytes));
    }
    await database.batch([
      {
        sql: "UPDATE knapsync_files SET isUploaded = 1, byteSize = ? WHERE hash = ?",
        params: [blob.size, hash],
      },
    ]);
  }
}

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
export async function storeFile(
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

/** Gets the files whose rows have arrived and whose bytes haven't. Returns how many it got. */
export async function downloadFiles(context: Connected): Promise<number> {
  const wanted = await context.database.query(
    "SELECT hash, byteSize FROM knapsync_files WHERE isWanted = 1",
  );
  let count = 0;
  for (const row of wanted) {
    context.progress?.({ step: "downloading", done: count, total: wanted.length });
    const hash = String(row.hash);
    const size = Number(row.byteSize);
    if (size < 0 || !(await fetchFile(context, hash, size))) continue;
    await context.database.batch([
      { sql: "UPDATE knapsync_files SET isWanted = 0 WHERE hash = ?", params: [hash] },
    ]);
    count += 1;
  }
  return count;
}
