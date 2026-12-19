/** Sequences that once lost a row or left devices different. */
import { describe, expect, it } from "vitest";
import { type Keys, keysFromCode, newCode, StorageError } from "../src/index.js";
import { pretendStorage } from "../src/testing.js";
import { type NotesDevice, notesDevice } from "./device.js";
import { KINDS } from "./notes-app.js";

async function devices(names: string[], clocks: { time: number }[] = []) {
  const storage = pretendStorage();
  const code = await newCode();
  const clock = { time: 1_000_000_000 };
  const all: NotesDevice[] = [];
  for (const [i, name] of names.entries()) {
    const device = await notesDevice(name, storage, code, clocks[i] ?? clock);
    await device.sync.round();
    all.push(device);
    for (const other of all.slice(0, -1)) {
      await other.sync.round();
      for (const found of await other.sync.devices()) {
        if (!found.isAllowed) await other.sync.allow(found.id);
      }
    }
    await device.sync.round();
  }
  return { storage, code, clock, all };
}

async function catchUp(...all: NotesDevice[]) {
  for (let i = 0; i < 4; i++) for (const device of all) await device.sync.round({ save: true });
}

const rows = (device: NotesDevice, sql: string) => device.database.query(sql);

const note = (device: NotesDevice, id: string) =>
  device.run("INSERT INTO notes VALUES (?, NULL, ?, NULL, NULL, 1)", id, id);

describe("a row that points at another", () => {
  it("waits while the other is still being written", async () => {
    const { all } = await devices(["phone", "laptop"]);
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await note(phone, "n");
    await phone.run("INSERT INTO pages VALUES ('p', 'n', NULL, '…', 0, 1)");
    await phone.run("INSERT INTO tags VALUES ('n', 'red', 'r', 1)");
    await catchUp(phone, laptop);
    await phone.run("UPDATE pages SET text = 'done' WHERE id = 'p'");
    await catchUp(phone, laptop);
    expect(await rows(laptop, "SELECT noteId FROM tags")).toEqual([{ noteId: "n" }]);
  });
});

describe("a kind that takes the newest", () => {
  it("lets a later delete win over a device whose clock is ahead", async () => {
    const right = 1_000_000_000;
    const { all } = await devices(
      ["phone", "laptop"],
      [{ time: right + 3_600_000 }, { time: right }],
    );
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await note(phone, "n");
    await phone.run("INSERT INTO tags VALUES ('n', 'red', 'r', 1)");
    await catchUp(phone, laptop);
    await laptop.run("DELETE FROM tags");
    await catchUp(phone, laptop);
    expect(await rows(phone, "SELECT colour FROM tags")).toEqual([]);
  });
});

describe("publishing everything again", () => {
  it("carries on after a lost reply", async () => {
    const { all, storage } = await devices(["phone"]);
    const [phone] = all as [NotesDevice];
    await note(phone, "n");
    await catchUp(phone);
    storage.files.clear();
    const write = storage.write.bind(storage);
    let once = true;
    storage.write = async (path, bytes) => {
      const result = await write(path, bytes);
      if (once && path.endsWith("/recent")) {
        once = false;
        throw new StorageError("offline", "The reply was lost");
      }
      return result;
    };
    expect(await phone.sync.round({ save: true })).toMatchObject({ reason: "offline" });
    expect(await phone.sync.round({ save: true })).toMatchObject({ state: "ready" });
    await phone.restart();
    expect(await phone.sync.round({ save: true })).toMatchObject({ state: "ready" });
  });

  it("keeps an absent device's rows through a later tidy", async () => {
    const found = await devices(["phone", "tablet"]);
    const [phone, tablet] = found.all as [NotesDevice, NotesDevice];
    await note(tablet, "t");
    await catchUp(phone, tablet);
    found.storage.files.clear();
    await catchUp(phone);
    await note(phone, "x");
    await catchUp(phone);
    await phone.run("DELETE FROM notes WHERE id = 'x'");
    await catchUp(phone);
    const laptop = await notesDevice("laptop", found.storage, found.code, found.clock);
    await laptop.sync.round();
    await phone.sync.round();
    await phone.sync.allow("device-laptop");
    await catchUp(phone, laptop);
    expect(await rows(laptop, "SELECT id FROM notes")).toEqual([{ id: "t" }]);
  });

  it("keeps a removed device's rows that an answer takes over later", async () => {
    const found = await devices(["phone", "laptop", "lost"]);
    const [phone, laptop, lost] = found.all as [NotesDevice, NotesDevice, NotesDevice];
    await note(phone, "n");
    await phone.run("INSERT INTO pages VALUES ('p', 'n', NULL, 'Start', 0, 1)");
    await catchUp(phone, laptop, lost);
    await lost.run("UPDATE notes SET title = 'Lost title'");
    await lost.run("INSERT INTO pages VALUES ('q', 'n', 'p', 'Added on lost', 0, 2)");
    await phone.run("UPDATE notes SET title = 'Phone title'");
    await lost.sync.round({ save: true });
    await phone.sync.round({ save: true });
    await phone.sync.removeDevice("device-lost");
    const keys: Keys = await keysFromCode(await newCode());
    phone.sync.connect(found.storage, keys);
    laptop.sync.connect(found.storage, keys);
    await catchUp(phone, laptop);
    const [asked] = await phone.sync.questions();
    await phone.sync.answer(asked?.item ?? "", "theirs", asked?.revision ?? "");
    await catchUp(phone, laptop);
    for (const id of ["p", "q"]) {
      expect(await rows(laptop, `SELECT id FROM pages WHERE id = '${id}'`), id).toHaveLength(1);
    }
    expect(await laptop.content()).toBe(await phone.content());
  });
});

describe("a column this app doesn't know yet", () => {
  it("keeps the change until the app is updated", async () => {
    const { all, storage, code, clock } = await devices(["phone"]);
    const [phone] = all as [NotesDevice];
    const older = KINDS.map((kind) => ({
      ...kind,
      tables: kind.tables.map((table) =>
        table.table === "folders" ? { ...table, columns: [] } : table,
      ),
    }));
    const old = await notesDevice("old", storage, code, clock, { kinds: older });
    await catchUp(old, phone);
    await phone.sync.allow("device-old");
    await phone.run("INSERT INTO folders VALUES ('f', 'Folder', 7)");
    await catchUp(phone, old);
    expect(await rows(old, "SELECT id FROM folders")).toEqual([]);
    expect(await rows(old, "SELECT item FROM knapsync_held")).toEqual([{ item: "folder:f" }]);
  });
});

describe("a file that can't be read while joining", () => {
  it("still counts as a device the user has", async () => {
    const { all, storage, code, clock } = await devices(["phone"]);
    const [phone] = all as [NotesDevice];
    await note(phone, "n");
    await catchUp(phone);
    const read = storage.read.bind(storage);
    let cut = true;
    storage.read = async (path, tag) =>
      cut && path.endsWith("device-phone/recent") ? null : read(path, tag);
    const joiner = await notesDevice("joiner", storage, code, clock);
    await joiner.sync.round();
    cut = false;
    await joiner.sync.round();
    expect(await rows(joiner, "SELECT id FROM notes")).toEqual([{ id: "n" }]);
  });
});
