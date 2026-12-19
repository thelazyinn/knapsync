import { describe, expect, it } from "vitest";
import {
  dropTriggers,
  install,
  isInstalled,
  markAll,
  uninstall,
  unrecorded,
} from "../src/index.js";
import { KINDS, notesDatabase } from "./notes-app.js";
import type { TestDatabase } from "./sqlite.js";

async function ready() {
  const database = notesDatabase();
  database.exec(`INSERT INTO folders VALUES ('f', 'Ideas', 0);
    INSERT INTO notes (id, folderId, title, updatedAt) VALUES ('n', 'f', 'Plan', 0);
    INSERT INTO pages (id, noteId, text, createdAt) VALUES ('p', 'n', 'One', 0);`);
  await install(database, KINDS);
  return database;
}

async function pending(database: TestDatabase) {
  const rows = await database.query(
    "SELECT tbl, part, key, item, beforeJson FROM knapsync_pending ORDER BY item, tbl, part, key",
  );
  return rows.map(
    (row) => `${row.item} ${row.tbl}${row.part === "main" ? "" : " position"} ${row.beforeJson}`,
  );
}

const change = (database: TestDatabase, sql: string, params: (string | number | null)[] = []) =>
  database.batch([{ sql, params }]);

describe("recording changes", () => {
  it("notes nothing when it is installed, or installed again", async () => {
    const database = await ready();
    await install(database, KINDS);
    expect(await pending(database)).toEqual([]);
    expect(await isInstalled(database)).toBe(true);
  });

  it("notes a change once, with what the row held before", async () => {
    const database = await ready();
    await change(database, "UPDATE notes SET title = 'Second' WHERE id = 'n'");
    await change(database, "UPDATE notes SET title = 'Third' WHERE id = 'n'");
    expect(await pending(database)).toEqual([
      'note:n notes {"folderId":"f","title":"Plan","pictureHash":null}',
    ]);
  });

  it("ignores writes that change nothing that travels", async () => {
    const database = await ready();
    await change(database, "UPDATE notes SET title = 'Plan', updatedAt = 9 WHERE id = 'n'");
    await change(database, "UPDATE pages SET words = 4 WHERE id = 'p'");
    await change(database, "INSERT OR IGNORE INTO folders VALUES ('f', 'Other', 1)");
    await change(database, "INSERT INTO window_size VALUES (1, 400)");
    await change(database, "INSERT INTO settings VALUES ('zoom', '2', 0)");
    expect(await pending(database)).toEqual([]);
  });

  it("notes position columns apart", async () => {
    const database = await ready();
    await change(database, "UPDATE notes SET openPageId = 'p' WHERE id = 'n'");
    expect(await pending(database)).toEqual(['note:n notes position {"openPageId":null}']);
  });

  it("notes inserts, upserts and deletes, even with the app's own conflict rules", async () => {
    const database = await ready();
    await change(database, "INSERT OR IGNORE INTO folders VALUES ('g', 'New', 1)");
    await change(
      database,
      `INSERT INTO settings VALUES ('theme', 'dark', 1)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    );
    await change(database, "DELETE FROM pages WHERE id = 'p'");
    expect(await pending(database)).toEqual([
      "folder:g folders null",
      'note:n pages {"noteId":"n","parentId":null,"text":"One","createdAt":0}',
      "setting:theme settings null",
    ]);
  });

  it("notes nothing for unrecorded statements, and records again afterwards", async () => {
    const database = await ready();
    await database.batch(unrecorded([{ sql: "UPDATE notes SET folderId = NULL" }]));
    expect(await pending(database)).toEqual([]);
    await change(database, "UPDATE folders SET name = 'Later'");
    expect(await pending(database)).toHaveLength(1);
  });

  it("keeps recording on when an unrecorded batch fails", async () => {
    const database = await ready();
    await expect(
      database.batch(unrecorded([{ sql: "INSERT INTO folders VALUES ('f', 'Again', 0)" }])),
    ).rejects.toThrow();
    await change(database, "UPDATE folders SET name = 'Later'");
    expect(await pending(database)).toHaveLength(1);
  });

  it("can note every row there is, once", async () => {
    const database = await ready();
    await database.batch([...markAll(KINDS), ...markAll(KINDS)]);
    expect((await pending(database)).map((line) => line.split(" ")[0])).toEqual([
      "folder:f",
      "note:n",
      "note:n",
      "note:n",
    ]);
  });

  it("brings the triggers up to date when the descriptions change", async () => {
    const database = await ready();
    await install(database, KINDS.slice(0, 1));
    await change(database, "UPDATE notes SET title = 'Unseen'");
    await change(database, "UPDATE folders SET name = 'Seen'");
    expect((await pending(database)).map((line) => line.split(" ")[0])).toEqual(["folder:f"]);
  });

  it("puts back a trigger that went missing", async () => {
    const database = await ready();
    await database.batch(await dropTriggers(database));
    await install(database, KINDS);
    await change(database, "UPDATE folders SET name = 'Seen'");
    expect(await pending(database)).toHaveLength(1);
  });

  it("removes everything it added", async () => {
    const database = await ready();
    await uninstall(database);
    expect(
      await database.query("SELECT name FROM sqlite_schema WHERE name LIKE 'knapsync%'"),
    ).toEqual([]);
  });
});
