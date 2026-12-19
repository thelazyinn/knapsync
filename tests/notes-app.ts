/** A small made-up app: notes in folders, with replies, pictures, tags, settings and a log. */
import type { RowValue, SyncKind } from "../src/index.js";
import { openDatabase, type TestDatabase } from "./sqlite.js";

export const SCHEMA = `
CREATE TABLE files (hash TEXT PRIMARY KEY, mimeType TEXT NOT NULL, byteSize INTEGER NOT NULL,
  createdAt INTEGER NOT NULL) STRICT;
CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
CREATE TABLE notes (id TEXT PRIMARY KEY, folderId TEXT REFERENCES folders(id), title TEXT NOT NULL,
  pictureHash TEXT REFERENCES files(hash), openPageId TEXT, updatedAt INTEGER NOT NULL) STRICT;
CREATE TABLE pages (id TEXT PRIMARY KEY, noteId TEXT NOT NULL REFERENCES notes(id),
  parentId TEXT REFERENCES pages(id), text TEXT NOT NULL, words INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL) STRICT;
CREATE TABLE tags (noteId TEXT NOT NULL REFERENCES notes(id), tag TEXT NOT NULL,
  colour TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY (noteId, tag)) STRICT;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updatedAt INTEGER NOT NULL) STRICT;
CREATE TABLE extras (id TEXT PRIMARY KEY, code TEXT NOT NULL) STRICT;
CREATE TABLE history (id TEXT PRIMARY KEY, what TEXT NOT NULL) STRICT;
CREATE TABLE window_size (id INTEGER PRIMARY KEY, width INTEGER NOT NULL) STRICT;
`;

/** A second page holding the other device's text, next to the one that was changed twice. */
function secondPage(ours: RowValue, theirs: RowValue): RowValue | null {
  if (theirs.table !== "pages") return null;
  return { table: theirs.table, key: [`${ours.key[0]}-too`], values: theirs.values };
}

export const KINDS: readonly SyncKind[] = [
  {
    kind: "folder",
    conflict: "ask",
    removal: "deleted",
    tables: [
      { table: "folders", key: ["id"], item: "$row.id", columns: ["name"], stamp: ["updatedAt"] },
    ],
  },
  {
    kind: "note",
    conflict: "ask",
    removal: "deleted",
    keepBoth: secondPage,
    delete: (id) =>
      [
        "DELETE FROM pages WHERE noteId = ?",
        "DELETE FROM tags WHERE noteId = ?",
        "DELETE FROM notes WHERE id = ?",
      ].map((sql) => ({ sql, params: [id] })),
    busy: "SELECT noteId AS id FROM pages WHERE text = '…'",
    tables: [
      {
        table: "notes",
        key: ["id"],
        item: "$row.id",
        columns: ["folderId", "title", "pictureHash"],
        position: ["openPageId"],
        stamp: ["updatedAt"],
        links: [{ column: "folderId", to: "folders", missing: "null" }],
      },
      {
        table: "pages",
        key: ["id"],
        item: "$row.noteId",
        columns: ["noteId", "parentId", "text", "createdAt"],
        parent: "parentId",
        derive: (row) => ({ words: String(row.text).split(/\s+/).filter(Boolean).length }),
      },
    ],
  },
  {
    kind: "tag",
    conflict: "newest",
    removal: "wins",
    tables: [
      {
        table: "tags",
        key: ["noteId", "tag"],
        item: "$row.noteId || '/' || $row.tag",
        columns: ["colour"],
        stamp: ["updatedAt"],
        links: [{ column: "noteId", to: "notes", missing: "dropRow" }],
      },
    ],
  },
  {
    kind: "setting",
    conflict: "ask",
    removal: "value",
    tables: [
      {
        table: "settings",
        key: ["key"],
        item: "$row.key",
        columns: ["value"],
        stamp: ["updatedAt"],
        where: "$row.key <> 'zoom'",
      },
    ],
  },
  {
    // Can come back under the same id, like an installed addon.
    kind: "extra",
    conflict: "ask",
    removal: "wins",
    tables: [{ table: "extras", key: ["id"], item: "$row.id", columns: ["code"] }],
  },
  {
    kind: "history",
    conflict: "never",
    removal: "value",
    tables: [{ table: "history", key: ["id"], item: "$row.id", columns: ["what"] }],
  },
];

export const FILE_TABLE = {
  table: "files",
  hash: "hash",
  columns: ["mimeType", "byteSize", "createdAt"],
};

export function notesDatabase(path?: string): TestDatabase {
  const database = openDatabase(path);
  database.exec(SCHEMA);
  return database;
}
