/** A pretend device: the notes app, its files and a knapsync connected to a storage. */
import { createHash } from "node:crypto";
import {
  createSync,
  keysFromCode,
  type Sync,
  type SyncOptions,
  type SyncStorage,
} from "../src/index.js";
import { FILE_TABLE, KINDS, notesDatabase } from "./notes-app.js";
import type { TestDatabase } from "./sqlite.js";

export const fingerprint = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export type Clock = { time: number };

export type NotesDevice = {
  database: TestDatabase;
  files: Map<string, Blob>;
  sync: Sync;
  /** The same app started again, as after being closed. */
  restart(): Promise<void>;
  run(sql: string, ...params: (string | number | null)[]): Promise<void>;
  addFile(bytes: Uint8Array): Promise<string>;
  /** Every synced row, to compare two devices. */
  content(): Promise<string>;
};

const CONTENT = [
  "SELECT id, name FROM folders ORDER BY id",
  "SELECT id, folderId, title, pictureHash FROM notes ORDER BY id",
  "SELECT id, noteId, parentId, text, createdAt FROM pages ORDER BY id",
  "SELECT noteId, tag, colour FROM tags ORDER BY noteId, tag",
  "SELECT key, value FROM settings WHERE key <> 'zoom' ORDER BY key",
  "SELECT id, what FROM history ORDER BY id",
  "SELECT id, code FROM extras ORDER BY id",
  "SELECT hash, mimeType, byteSize FROM files ORDER BY hash",
];

export async function notesDevice(
  name: string,
  storage: SyncStorage,
  code: string,
  clock: Clock = { time: 1_000_000 },
  options: Partial<SyncOptions> = {},
): Promise<NotesDevice> {
  const database = notesDatabase();
  const files = new Map<string, Blob>();
  const start = async () => {
    const sync = createSync({
      database,
      kinds: KINDS,
      fileTable: FILE_TABLE,
      files: {
        async put(blob) {
          const hash = fingerprint(new Uint8Array(await blob.arrayBuffer()));
          files.set(hash, blob);
          return hash;
        },
        get: async (hash) => files.get(hash),
      },
      now: () => clock.time,
      // Tests run every round themselves.
      setTimer: () => () => {},
      ...options,
    });
    await sync.setUp(name);
    // The same ids in every run: ties between two histories are broken by them.
    await database.batch([
      { sql: "UPDATE knapsync_state SET deviceId = ?", params: [`device-${name}`] },
    ]);
    sync.connect(storage, await keysFromCode(code));
    return sync;
  };
  const device: NotesDevice = {
    database,
    files,
    sync: await start(),
    async restart() {
      await device.sync.close();
      device.sync = await start();
    },
    async run(sql, ...params) {
      await database.batch([{ sql, params }]);
    },
    async addFile(bytes) {
      const hash = fingerprint(bytes);
      files.set(hash, new Blob([new Uint8Array(bytes)], { type: "image/png" }));
      await database.batch([
        {
          sql: "INSERT OR IGNORE INTO files VALUES (?, 'image/png', ?, 1)",
          params: [hash, bytes.length],
        },
      ]);
      return hash;
    },
    async content() {
      const tables = [];
      for (const sql of CONTENT) tables.push(await database.query(sql));
      return JSON.stringify(tables);
    },
  };
  return device;
}
