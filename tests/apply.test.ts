import { describe, expect, it } from "vitest";
import { writeRow } from "../src/tables.js";
import { KINDS, notesDatabase } from "./notes-app.js";

const table = (kind: string) => {
  const found = KINDS.find((one) => one.kind === kind)?.tables[0];
  if (!found) throw new Error(kind);
  return found;
};

async function write(kind: string, key: string[], value: Record<string, unknown>) {
  const database = notesDatabase();
  await database.batch(writeRow(table(kind), JSON.stringify(key), JSON.stringify(value), null, 1));
  return database;
}

describe("a row from another device", () => {
  it("writes only described columns, and only to the row its key names", async () => {
    const database = await write("folder", ["mine"], {
      id: "other",
      name: "Poems",
      updatedAt: 999,
      "name) --": 1,
    });
    expect(await database.query("SELECT * FROM folders")).toEqual([
      { id: "mine", name: "Poems", updatedAt: 1 },
    ]);
  });

  it("never creates a row that stays on each device", async () => {
    const database = await write("setting", ["zoom"], { value: "4" });
    expect(await database.query("SELECT * FROM settings")).toEqual([]);
  });
});
