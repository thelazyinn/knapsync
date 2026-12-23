import { describe, expect, it } from "vitest";
import { type Choice, keysFromCode, newCode, type SyncOptions } from "../src/index.js";
import { pretendStorage } from "../src/testing.js";
import { type NotesDevice, notesDevice } from "./device.js";

async function devices(...names: string[]) {
  return devicesWith({}, ...names);
}

async function devicesWith(options: Record<string, Partial<SyncOptions>>, ...names: string[]) {
  const storage = pretendStorage();
  const code = await newCode();
  const clock = { time: 1_000_000 };
  const all: NotesDevice[] = [];
  for (const name of names) {
    const device = await notesDevice(name, storage, code, clock, options[name]);
    await device.sync.round();
    all.push(device);
    for (const other of all.slice(0, -1)) {
      await other.sync.round();
    }
    await device.sync.round();
  }
  return { storage, code, clock, all };
}

async function catchUp(...all: NotesDevice[]) {
  for (let i = 0; i < 3; i++) for (const device of all) await device.sync.round();
}

/** Two devices that hold the same note and have each changed its page. */
async function conflict(options: Record<string, Partial<SyncOptions>> = {}) {
  const found = await devicesWith(options, "phone", "laptop");
  const [phone, laptop] = found.all as [NotesDevice, NotesDevice];
  await phone.run("INSERT INTO notes VALUES ('n', NULL, 'Note', NULL, NULL, 1)");
  await phone.run("INSERT INTO pages VALUES ('p', 'n', NULL, 'Start', 0, 1)");
  await catchUp(phone, laptop);
  await phone.run("UPDATE pages SET text = 'From the phone' WHERE id = 'p'");
  await laptop.run("UPDATE pages SET text = 'From the laptop' WHERE id = 'p'");
  await catchUp(phone, laptop);
  return { ...found, phone, laptop };
}

async function reply(device: NotesDevice, choice: Choice) {
  const [found] = await device.sync.questions();
  await device.sync.answer(found?.item ?? "", choice, found?.revision ?? "");
}

const texts = async (device: NotesDevice) =>
  (await device.database.query("SELECT text FROM pages ORDER BY text")).map((row) => row.text);

describe("a conflict", () => {
  it("is asked on both devices, which keep their own until answered", async () => {
    const { phone, laptop } = await conflict();
    expect(await texts(phone)).toEqual(["From the phone"]);
    expect(await texts(laptop)).toEqual(["From the laptop"]);
    for (const device of [phone, laptop]) {
      expect(device.sync.status().questions).toBe(1);
      expect(await device.sync.questions()).toMatchObject([
        { item: "note:n", canAnswer: true, canKeepBoth: true },
      ]);
    }
    expect((await phone.sync.questions())[0]).toMatchObject({
      devices: ["laptop"],
      mine: [{ values: { text: "From the phone" } }],
      theirs: [{ values: { text: "From the laptop" } }],
    });
  });

  it("answered with this device's version, replaces the other's without asking", async () => {
    const { phone, laptop } = await conflict();
    await reply(phone, "mine");
    await catchUp(phone, laptop);
    expect(await texts(laptop)).toEqual(["From the phone"]);
    expect(await laptop.content()).toBe(await phone.content());
    expect(await laptop.sync.questions()).toEqual([]);
    expect(await phone.sync.questions()).toEqual([]);
  });

  it("tells the device whose change was replaced, and only that one", async () => {
    const replaced: Record<string, string[]> = { phone: [], laptop: [] };
    const hear = (name: string) => ({
      onChange: (_: string[], r: string[]) => replaced[name]?.push(...r),
    });
    const { phone, laptop } = await conflict({ phone: hear("phone"), laptop: hear("laptop") });
    await reply(phone, "mine");
    await catchUp(phone, laptop);
    expect(replaced).toEqual({ phone: [], laptop: ["note:n"] });
  });

  it("still asks when this device was edited after the question", async () => {
    const { phone, laptop } = await conflict();
    await reply(phone, "mine");
    await laptop.run("UPDATE pages SET text = 'Typed since' WHERE id = 'p'");
    await catchUp(phone, laptop);
    expect(await texts(laptop)).toEqual(["Typed since"]);
    expect(await laptop.sync.questions()).toMatchObject([{ canAnswer: true }]);
  });

  it("ignores an answer to a question that has changed since it was shown", async () => {
    const { phone, laptop } = await conflict();
    const [shown] = await phone.sync.questions();
    await phone.run("UPDATE pages SET text = 'Typed since' WHERE id = 'p'");
    await phone.sync.answer("note:n", "theirs", shown?.revision ?? "");
    expect(await texts(phone)).toEqual(["Typed since"]);
    expect(await phone.sync.questions()).toHaveLength(1);
    await catchUp(phone, laptop);
    expect(await texts(phone)).toEqual(["Typed since"]);
  });

  it("answered with both, keeps the other text beside this one", async () => {
    const { phone, laptop } = await conflict();
    await reply(phone, "both");
    await catchUp(phone, laptop);
    expect(await texts(phone)).toEqual(["From the laptop", "From the phone"]);
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("is not raised when a note was deleted: deleting wins", async () => {
    const { phone, laptop } = await conflict();
    await phone.run("DELETE FROM pages WHERE noteId = 'n'");
    await phone.run("DELETE FROM notes WHERE id = 'n'");
    await laptop.run("UPDATE pages SET text = 'Hours of writing' WHERE id = 'p'");
    await catchUp(phone, laptop);
    for (const device of [phone, laptop]) {
      expect(await texts(device)).toEqual([]);
      expect(await device.sync.questions()).toEqual([]);
    }
  });

  it("is not raised for something that can return, when one side removed it", async () => {
    const { all } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await phone.run("INSERT INTO extras VALUES ('e', 'one')");
    await catchUp(phone, laptop);
    await phone.run("DELETE FROM extras WHERE id = 'e'");
    await laptop.run("UPDATE extras SET code = 'two' WHERE id = 'e'");
    await catchUp(phone, laptop);
    for (const device of [phone, laptop]) {
      expect(await device.database.query("SELECT * FROM extras")).toEqual([]);
      expect(await device.sync.questions()).toEqual([]);
    }
    await laptop.run("INSERT INTO extras VALUES ('e', 'three')");
    await catchUp(laptop, phone);
    expect(await phone.database.query("SELECT code FROM extras")).toEqual([{ code: "three" }]);
  });

  it("takes the newest for what never asks, and the newest position", async () => {
    const { all, clock } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await phone.run("INSERT INTO notes VALUES ('n', NULL, 'Note', NULL, NULL, 1)");
    await phone.run("INSERT INTO pages VALUES ('p', 'n', NULL, 'One', 0, 1)");
    await phone.run("INSERT INTO pages VALUES ('q', 'n', 'p', 'Two', 0, 2)");
    await catchUp(phone, laptop);

    await phone.run("INSERT INTO tags VALUES ('n', 'red', 'old', 1)");
    await phone.run("UPDATE notes SET openPageId = 'p' WHERE id = 'n'");
    await phone.sync.round();
    clock.time += 1000;
    await laptop.run("INSERT INTO tags VALUES ('n', 'red', 'new', 1)");
    await laptop.run("UPDATE notes SET openPageId = 'q' WHERE id = 'n'");
    await catchUp(laptop, phone);

    for (const device of [phone, laptop]) {
      expect(await device.database.query("SELECT colour FROM tags")).toEqual([{ colour: "new" }]);
      expect(await device.database.query("SELECT openPageId FROM notes")).toEqual([
        { openPageId: "q" },
      ]);
    }
  });
});

describe("old values", () => {
  it("leave the device once every device has the change", async () => {
    const { all } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await phone.run("INSERT INTO notes VALUES ('n', NULL, 'Note', NULL, NULL, 1)");
    await phone.run("INSERT INTO pages VALUES ('p', 'n', NULL, 'A secret', 0, 1)");
    await catchUp(phone, laptop);
    await phone.run("DELETE FROM pages WHERE id = 'p'");
    await catchUp(phone, laptop);
    for (const device of [phone, laptop]) {
      const kept = await device.database.query("SELECT beforeValue FROM knapsync_before");
      expect(JSON.stringify(kept)).not.toContain("A secret");
    }
  });
});

describe("removing a device", () => {
  it("turns it off, keeps what it wrote, and asks nothing of the others", async () => {
    const { storage, all, code, clock } = await devices("phone", "laptop", "lost");
    const [phone, laptop, lost] = all as [NotesDevice, NotesDevice, NotesDevice];
    await catchUp(...all);
    // Nobody has read this yet.
    await lost.run("INSERT INTO folders VALUES ('f', 'From the lost one', 1)");
    await lost.sync.round();
    expect(await phone.sync.removeDevice("device-lost")).toMatchObject({ state: "ready" });
    expect(await laptop.sync.round()).toMatchObject({ state: "ready" });
    expect(await laptop.content()).toBe(await phone.content());
    expect(await phone.database.query("SELECT id FROM folders")).toHaveLength(1);

    await lost.run("INSERT INTO folders VALUES ('g', 'Unheard', 1)");
    expect(await lost.sync.round()).toMatchObject({ state: "paused", reason: "removed" });
    await catchUp(phone, laptop);
    expect(await phone.database.query("SELECT id FROM folders")).toHaveLength(1);
    const listed = (await laptop.sync.devices()).find((d) => d.name === "lost");
    expect(listed?.isRemoved).toBe(true);

    const joiner = await notesDevice("new", storage, code, clock);
    await catchUp(joiner);
    expect(await joiner.content()).toBe(await phone.content());
  });

  it("still brings its last changes to a device that hadn't read them", async () => {
    // The name sorts after the phone, so the laptop hears of the removal first.
    const { all } = await devices("laptop", "phone", "watch");
    const [laptop, phone, watch] = all as [NotesDevice, NotesDevice, NotesDevice];
    await catchUp(...all);
    await watch.run("INSERT INTO folders VALUES ('f', 'From the watch', 1)");
    await watch.sync.round();
    await phone.sync.removeDevice("device-watch");
    await laptop.sync.round();
    expect(await laptop.database.query("SELECT id FROM folders")).toHaveLength(1);
  });

  it("holds after its files were cleared away", async () => {
    const { storage, all, code, clock } = await devices("phone", "lost");
    const [phone, lost] = all as [NotesDevice, NotesDevice];
    await lost.run("INSERT INTO folders VALUES ('f', 'From the lost one', 1)");
    await catchUp(lost, phone);
    await phone.sync.removeDevice("device-lost");
    // The next tidy deletes what the first one replaced.
    const [row] = await phone.database.query("SELECT folderJson FROM knapsync_state");
    const folder = { ...JSON.parse(String(row?.folderJson)), needsTidy: true };
    await phone.run("UPDATE knapsync_state SET folderJson = ?", JSON.stringify(folder));
    await phone.sync.round();
    expect([...storage.files.keys()].filter((path) => path.includes("device-lost"))).toEqual([]);

    expect(await lost.sync.round()).toMatchObject({ state: "paused", reason: "removed" });
    expect([...storage.files.keys()].filter((path) => path.includes("device-lost"))).toEqual([]);
    const joiner = await notesDevice("new", storage, code, clock);
    await catchUp(joiner);
    expect(await joiner.content()).toBe(await phone.content());
  });
});

describe("leaving", () => {
  it("saves the last changes and takes the device off the others' lists", async () => {
    const { storage, all, code, clock } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await laptop.run("INSERT INTO folders VALUES ('f', 'The last one', 1)");
    await laptop.sync.leave();
    await phone.sync.round();
    expect(await phone.database.query("SELECT id FROM folders")).toHaveLength(1);
    expect(await phone.sync.devices()).toMatchObject([{ name: "laptop", isRemoved: true }]);
    await phone.sync.leave();

    // Everyone left, and what they had is still there for whoever comes next.
    const joiner = await notesDevice("new", storage, code, clock);
    await catchUp(joiner);
    expect(await joiner.database.query("SELECT id FROM folders")).toHaveLength(1);
  });
});

describe("moving to a new code", () => {
  it("tells the others before it empties anything", async () => {
    const { storage, all } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    const remove = storage.delete.bind(storage);
    storage.delete = async () => {
      throw new Error("The app was closed");
    };
    await expect(phone.sync.moveOn()).rejects.toThrow("The app was closed");
    storage.delete = remove;
    expect(await laptop.sync.round()).toMatchObject({ state: "paused", reason: "moved" });
  });

  it("takes everyone along, and nothing is written in the old place", async () => {
    const { storage, all, clock } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await laptop.run("INSERT INTO folders VALUES ('f', 'Folder', 1)");
    await catchUp(laptop, phone);
    await phone.sync.moveOn();
    const next = await newCode();
    const space = await (await keysFromCode(next)).space();
    phone.sync.connect(storage, await keysFromCode(next));
    await phone.sync.round();
    const old = () => [...storage.files.keys()].filter((path) => !path.startsWith(space));
    const before = old();
    expect(await laptop.sync.round()).toMatchObject({ state: "paused", reason: "moved" });
    expect(old()).toEqual(before);
    laptop.sync.connect(storage, await keysFromCode(next));
    await phone.run("INSERT INTO folders VALUES ('g', 'Afterwards', 1)");
    await catchUp(phone, laptop);
    expect(await laptop.content()).toBe(await phone.content());
    const joiner = await notesDevice("new", storage, next, clock);
    await catchUp(joiner);
    expect(await joiner.content()).toBe(await phone.content());
  });
});

describe("an emptied storage", () => {
  it("is filled again by each device, and nothing is deleted", async () => {
    const { storage, all, code, clock } = await devices("phone", "laptop");
    const [phone, laptop] = all as [NotesDevice, NotesDevice];
    await phone.run("INSERT INTO folders VALUES ('f', 'Phone', 1)");
    await laptop.run("INSERT INTO folders VALUES ('g', 'Laptop', 1)");
    await catchUp(phone, laptop);
    const before = await phone.content();
    storage.files.clear();
    await catchUp(phone, laptop);
    expect(await phone.content()).toBe(before);
    expect(await laptop.content()).toBe(before);

    const joiner = await notesDevice("new", storage, code, clock);
    await catchUp(joiner);
    expect(await joiner.content()).toBe(before);
  });
});

/** Random work on three devices, with questions answered as they come. */
describe("three devices at random", () => {
  const RUNS = Number(process.env.KNAPSYNC_RUNS ?? 12);

  // Seed 85 once put a change below one that comes before it in the order.
  const SEEDS = [...Array.from({ length: RUNS }, (_, i) => i + 1), ...(RUNS < 85 ? [85] : [])];
  for (const seed of SEEDS) {
    it(`end up the same, and so does a device that joins later (seed ${seed})`, async () => {
      let state = seed * 7919;
      const random = () => {
        state = (Math.imul(state, 48271) + 1) >>> 0;
        return state / 2 ** 32;
      };
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
      const { storage, all, code, clock } = await devices("a", "b", "c");
      let made = 0;

      const act = async (device: NotesDevice) => {
        const ids = async (table: string) =>
          (await device.database.query(`SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);
        const notes = await ids("notes");
        const pages = await ids("pages");
        const id = `${++made}`;
        const value = pick(["one", "two", "three"]);
        const choice = random();
        if (choice < 0.12 || notes.length === 0) {
          await device.run("INSERT INTO notes VALUES (?, NULL, ?, NULL, NULL, 1)", `n${id}`, value);
          await device.run(
            "INSERT INTO pages VALUES (?, ?, NULL, ?, 0, 1)",
            `p${id}`,
            `n${id}`,
            value,
          );
        } else if (choice < 0.35 && pages.length > 0) {
          await device.run("UPDATE pages SET text = ? WHERE id = ?", value, pick(pages) as string);
        } else if (choice < 0.5) {
          await device.run("UPDATE notes SET title = ? WHERE id = ?", value, pick(notes) as string);
        } else if (choice < 0.62) {
          await device.run(
            "INSERT INTO pages VALUES (?, ?, NULL, ?, 0, 2)",
            `p${id}`,
            pick(notes) as string,
            value,
          );
        } else if (choice < 0.68 && pages.length > 0) {
          const page = pick(pages) as string;
          await device.run("UPDATE notes SET openPageId = NULL WHERE openPageId = ?", page);
          await device.run("DELETE FROM pages WHERE id = ?", page);
        } else if (choice < 0.74) {
          const note = pick(notes) as string;
          await device.run("DELETE FROM pages WHERE noteId = ?", note);
          await device.run("DELETE FROM tags WHERE noteId = ?", note);
          await device.run("DELETE FROM notes WHERE id = ?", note);
        } else if (choice < 0.86) {
          await device.run(
            "INSERT INTO settings VALUES ('font', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            value,
          );
        } else if (choice < 0.93) {
          await device.run("DELETE FROM extras WHERE id = 'e'");
        } else {
          await device.run(
            "INSERT INTO extras VALUES ('e', ?) ON CONFLICT (id) DO UPDATE SET code = excluded.code",
            value,
          );
        }
      };

      const round = async (device: NotesDevice) => {
        const status = await device.sync.round();
        expect(status.reason, status.message).toBeUndefined();
      };

      const answerOne = async (device: NotesDevice) => {
        const open = (await device.sync.questions()).filter((q) => q.canAnswer);
        if (open.length === 0) return false;
        const found = pick(open);
        const choices: Choice[] = ["mine", "theirs"];
        if (found.canKeepBoth) choices.push("both");
        if (found.canAccept) choices.push("accept");
        const status = await device.sync.answer(found.item, pick(choices), found.revision);
        expect(status.reason, status.message).toBeUndefined();
        return true;
      };

      for (let step = 0; step < 120; step++) {
        const device = pick(all);
        clock.time += 1000;
        const what = random();
        if (what < 0.5) await act(device);
        else if (what < 0.85) await round(device);
        else await answerOne(device);
      }

      let isQuiet = false;
      for (let i = 0; i < 40 && !isQuiet; i++) {
        for (const device of all) await round(device);
        isQuiet = true;
        for (const device of all) if (await answerOne(device)) isQuiet = false;
      }
      expect(isQuiet).toBe(true);
      await catchUp(...all);

      const [first, ...others] = await Promise.all(all.map((d) => d.content()));
      for (const other of others) expect(other).toBe(first);
      for (const device of all) expect(await device.sync.questions()).toEqual([]);

      const later = await notesDevice("later", storage, code, clock);
      await catchUp(later);
      expect(await later.content()).toBe(first);
    });
  }
});
