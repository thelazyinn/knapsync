import { describe, expect, it } from "vitest";
import { keysFromCode, newCode, type Status, StorageError } from "../src/index.js";
import { type PretendStorage, pretendStorage, STORAGE_CHECKS } from "../src/testing.js";
import { type Clock, type NotesDevice, notesDevice } from "./device.js";
import { KINDS } from "./notes-app.js";

const SENTENCE = "The lighthouse keeper never came down again";

/** A repeatable source of chance. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 48271) + 1) >>> 0;
    return state / 2 ** 32;
  };
}

async function pair(
  storage: PretendStorage = pretendStorage(),
  clock: Clock = { time: 1_000_000 },
) {
  const code = await newCode();
  const phone = await notesDevice("phone", storage, code, clock);
  await phone.sync.round();
  const laptop = await notesDevice("laptop", storage, code, clock);
  await laptop.sync.round();
  const [asked] = await phone.sync.round().then(() => phone.sync.devices());
  await phone.sync.allow(asked?.id ?? "");
  await laptop.sync.round();
  return { storage, clock, code, phone, laptop };
}

/** Rounds until both hold the same, for a storage that fails now and then. */
async function settleDown(devices: NotesDevice[], rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const device of devices) await device.sync.round({ save: true });
    const [first, ...others] = await Promise.all(devices.map((d) => d.content()));
    if (others.every((other) => other === first)) return;
  }
}

async function write(device: NotesDevice, id: string, text = SENTENCE) {
  await device.run("INSERT INTO folders VALUES (?, ?, 1)", `f${id}`, `Folder ${id}`);
  const picture = await device.addFile(new TextEncoder().encode(`picture ${id}`));
  await device.run(
    "INSERT INTO notes VALUES (?, ?, ?, ?, NULL, 1)",
    id,
    `f${id}`,
    `Note ${id}`,
    picture,
  );
  await device.run("INSERT INTO pages VALUES (?, ?, NULL, ?, 0, 1)", `${id}-1`, id, text);
  await device.run(
    "INSERT INTO pages VALUES (?, ?, ?, 'And then', 0, 2)",
    `${id}-2`,
    id,
    `${id}-1`,
  );
  await device.run("UPDATE notes SET openPageId = ? WHERE id = ?", `${id}-2`, id);
}

describe("two devices", () => {
  it("copy folders, notes, pages, positions and pictures to each other", async () => {
    const { phone, laptop } = await pair();
    await write(phone, "a");
    await phone.sync.round();
    await write(laptop, "b");
    await laptop.sync.round();
    await phone.sync.round();
    await laptop.sync.round();

    expect(await laptop.content()).toBe(await phone.content());
    expect(await phone.database.query("SELECT openPageId FROM notes ORDER BY id")).toEqual([
      { openPageId: "a-2" },
      { openPageId: "b-2" },
    ]);
    expect([...phone.files.keys()].sort()).toEqual([...laptop.files.keys()].sort());
    // A column that isn't sent is filled in by the receiver.
    expect(await laptop.database.query("SELECT words FROM pages WHERE id = 'a-1'")).toEqual([
      { words: 7 },
    ]);
  });

  it("copy later edits and removals of single rows", async () => {
    const { phone, laptop } = await pair();
    await write(phone, "a");
    await phone.sync.round();
    await laptop.sync.round();
    await laptop.run("UPDATE pages SET text = 'Changed' WHERE id = 'a-2'");
    await laptop.run("UPDATE notes SET openPageId = 'a-1' WHERE id = 'a'");
    await laptop.sync.round();
    await phone.sync.round();
    await phone.run("DELETE FROM pages WHERE id = 'a-2'");
    await phone.sync.round();
    await laptop.sync.round();

    expect(await laptop.content()).toBe(await phone.content());
    expect(await laptop.database.query("SELECT id FROM pages")).toEqual([{ id: "a-1" }]);
  });

  it("don't send an item while it is busy", async () => {
    const { phone, laptop } = await pair();
    await write(phone, "a", "…");
    await phone.sync.round();
    await laptop.sync.round();
    expect(await laptop.database.query("SELECT id FROM notes")).toEqual([]);

    await phone.run("UPDATE pages SET text = 'Done' WHERE id = 'a-1'");
    await phone.sync.round();
    await laptop.sync.round();
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("reads another device only once it is allowed", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    const stranger = await notesDevice("stranger", storage, code);
    await write(stranger, "a");
    await stranger.sync.round();
    await phone.sync.round();

    expect(await phone.database.query("SELECT id FROM notes")).toEqual([]);
    expect(await phone.sync.devices()).toMatchObject([{ name: "stranger", isAllowed: false }]);
  });

  it("doesn't pass on a device it only found when it joined", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    const stranger = await notesDevice("stranger", storage, code);
    await stranger.sync.round();
    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.round();
    await phone.sync.round();
    const found = (await phone.sync.devices()).find((d) => d.name === "laptop");
    await phone.sync.allow(found?.id ?? "");
    await laptop.sync.round();
    await phone.sync.round();

    expect(await phone.sync.devices()).toContainEqual(
      expect.objectContaining({ name: "stranger", isAllowed: false }),
    );
  });

  it("starts from what both already had", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await write(phone, "a");
    await phone.sync.round();
    const laptop = await notesDevice("laptop", storage, code);
    await write(laptop, "b");
    await laptop.sync.round();
    await phone.sync.round();
    await phone.sync.allow((await phone.sync.devices())[0]?.id ?? "");
    await settleDown([phone, laptop]);

    expect(await laptop.content()).toBe(await phone.content());
    expect(await phone.database.query("SELECT id FROM notes ORDER BY id")).toHaveLength(2);
  });
});

describe("a storage that misbehaves", () => {
  for (const [name, faults] of Object.entries({
    "old reads": { old: 0.4 },
    "half-written files": { cut: 0.3 },
    "missing files": { missing: 0.3 },
    "refused requests": { refused: 0.2 },
    everything: { old: 0.2, cut: 0.15, missing: 0.15, refused: 0.08 },
  })) {
    it(`is survived, with ${name}, and nothing is lost`, async () => {
      for (let seed = 1; seed <= 6; seed++) {
        const { storage, phone, laptop } = await pair(pretendStorage({ random: seeded(seed) }));
        storage.faults = faults;
        for (const id of ["a", "b", "c"]) {
          await write(phone, id);
          await phone.sync.round();
          await write(laptop, `l${id}`);
          await laptop.sync.round();
        }
        await settleDown([phone, laptop]);

        expect(await laptop.content(), `seed ${seed}`).toBe(await phone.content());
        expect(await phone.database.query("SELECT id FROM notes"), `seed ${seed}`).toHaveLength(6);
        storage.faults = {};
        await settleDown([phone, laptop], 5);
        for (let i = 0; i < 3; i++) await phone.sync.round().then(() => laptop.sync.round());
        expect([...laptop.files.keys()].sort()).toEqual([...phone.files.keys()].sort());
      }
    });
  }

  it("never holds readable text", async () => {
    const { storage, phone } = await pair();
    await write(phone, "a");
    await phone.sync.round();
    const everything = storage.received
      .map((bytes) => Buffer.from(bytes).toString("latin1"))
      .join();
    for (const readable of [SENTENCE, "Folder a", "picture a", "phone", "openPageId"]) {
      expect(everything.includes(readable), readable).toBe(false);
    }
  });
});

describe("closing the app during a save", () => {
  const small = { limits: { recent: 600, log: 900, tidyAt: 4 } };

  it("loses nothing at any point, while numbering files and tidying", async () => {
    for (let stop = 0; stop < 30; stop++) {
      const storage = pretendStorage();
      const code = await newCode();
      const phone = await notesDevice("phone", storage, code, undefined, small);
      await phone.sync.round();
      for (const id of ["a", "b", "c"]) {
        await write(phone, id);
        await phone.sync.round();
      }
      storage.stopAfter = storage.writes + stop;
      for (const id of ["d", "e", "f", "g"]) {
        await write(phone, id);
        await phone.sync.round();
      }
      storage.stopAfter = null;
      await phone.restart();
      await phone.sync.round({ save: true });

      const laptop = await notesDevice("laptop", storage, code);
      await settleDown([laptop], 3);
      expect(await laptop.content(), `after ${stop} writes`).toBe(await phone.content());
    }
  });
});

describe("tidying", () => {
  it("merges the numbered files, and a new device reads the result", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const small = { limits: { recent: 600, log: 900, tidyAt: 3 } };
    const phone = await notesDevice("phone", storage, code, undefined, small);
    for (const id of ["a", "b", "c", "d", "e"]) {
      await write(phone, id);
      await phone.sync.round();
    }
    await phone.run("DELETE FROM pages WHERE id = 'a-2'");
    await phone.sync.round();
    const paths = [...storage.files.keys()];
    expect(paths.filter((path) => path.includes("/base-")).length).toBeGreaterThan(0);
    expect(paths.filter((path) => path.includes("/log-")).length).toBeLessThan(5);

    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.round();
    expect(await laptop.content()).toBe(await phone.content());
  });
});

describe("an older copy of the merged file", () => {
  it("is not taken for the newer one under the same name", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const small = { limits: { recent: 600, log: 900, tidyAt: 2 } };
    const phone = await notesDevice("phone", storage, code, undefined, small);
    const isBase = (path: string) => path.includes("/base-");
    let older: [string, Uint8Array] | undefined;
    // Stop right after a merged file is written, before anything points at it.
    const original = storage.write;
    storage.write = async (path, bytes) => {
      const result = await original(path, bytes);
      if (isBase(path) && !older) {
        older = [path, bytes];
        storage.stopAfter = storage.writes;
      }
      return result;
    };
    for (const id of ["a", "b", "c", "d"]) {
      await write(phone, id);
      await phone.sync.round();
    }
    storage.stopAfter = null;
    await phone.sync.round({ save: true });
    const [path, bytes] = older as [string, Uint8Array];
    const newer = storage.files.get(path) as Uint8Array;
    expect(newer).not.toEqual(bytes);
    storage.files.set(path, bytes);

    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.round();
    storage.files.set(path, newer);
    await settleDown([laptop], 3);
    expect(await laptop.content()).toBe(await phone.content());
  });
});

describe("when to save", () => {
  const MINUTE = 60_000;

  async function writesFor(device: NotesDevice, storage: PretendStorage, save = false) {
    const before = storage.writes;
    const status = await device.sync.round({ save });
    return { status, writes: storage.writes - before };
  }

  it("saves every change at once when the limit isn't shared", async () => {
    const { storage, phone } = await pair();
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    expect((await writesFor(phone, storage)).writes).toBeGreaterThan(0);
  });

  it("waits up to 10 minutes when only one device is in use", async () => {
    const storage = pretendStorage({ sharedLimit: true });
    const clock = { time: 1_000_000 };
    const phone = await notesDevice("phone", storage, await newCode(), clock);
    await phone.sync.round({ save: true });
    await phone.run("INSERT INTO history VALUES ('1', 'x')");

    const first = await writesFor(phone, storage);
    expect(first.writes).toBe(0);
    expect((first.status as Status).isWaiting).toBe(true);
    clock.time += 9 * MINUTE;
    expect((await writesFor(phone, storage)).writes).toBe(0);
    clock.time += MINUTE;
    expect((await writesFor(phone, storage)).writes).toBe(1);
    expect((await writesFor(phone, storage)).writes).toBe(0);
  });

  it("saves at once when the app is left or another device in use lacks the change", async () => {
    const storage = pretendStorage({ sharedLimit: true });
    const { phone, clock } = await pair(storage);
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    expect((await writesFor(phone, storage)).writes).toBe(1);

    const solo = pretendStorage({ sharedLimit: true });
    const alone = await notesDevice("alone", solo, await newCode(), clock);
    await alone.sync.round({ save: true });
    await alone.run("INSERT INTO history VALUES ('1', 'x')");
    expect((await writesFor(alone, solo, true)).writes).toBe(1);
  });

  it("waits again once the other device is resting", async () => {
    const storage = pretendStorage({ sharedLimit: true });
    const { phone, clock } = await pair(storage);
    clock.time += 4 * 24 * 60 * MINUTE;
    await phone.sync.round({ save: true });
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    expect((await writesFor(phone, storage)).writes).toBe(0);
  });
});

describe("when something is wrong", () => {
  async function refusing(code: "denied" | "busy") {
    const delays: number[] = [];
    const storage = pretendStorage();
    const phone = await notesDevice("phone", storage, await newCode(), undefined, {
      setTimer: (ms) => {
        delays.push(ms);
        return () => {};
      },
    });
    let tries = 0;
    const list = storage.list;
    storage.list = () => {
      tries += 1;
      return Promise.reject(new StorageError(code, "No"));
    };
    return { delays, storage, phone, tries: () => tries, mend: () => (storage.list = list) };
  }

  it("never tries a refused password again by itself", async () => {
    const { phone, delays, tries, mend } = await refusing("denied");
    expect(await phone.sync.round()).toMatchObject({ state: "paused", reason: "denied" });
    await phone.sync.round();
    expect(tries()).toBe(1);
    expect(delays).toEqual([]);
    mend();
    expect(await phone.sync.round({ save: true })).toMatchObject({ state: "ready" });
  });

  it("waits longer after each refusal, up to five minutes", async () => {
    const { phone, delays, storage } = await refusing("busy");
    for (let i = 0; i < 9; i++) {
      expect(await phone.sync.round()).toMatchObject({ state: "problem", reason: "busy" });
    }
    expect(delays[0]).toBe(5_000);
    expect(storage.writes).toBe(0);
  });

  it("keeps changes waiting while storage is full", async () => {
    const storage = pretendStorage();
    const phone = await notesDevice("phone", storage, await newCode());
    await phone.sync.round();
    const original = storage.write;
    storage.write = () => Promise.reject(new StorageError("full", "No room"));
    await write(phone, "a");
    expect(await phone.sync.round()).toMatchObject({
      state: "problem",
      reason: "full",
      isWaiting: true,
    });
    storage.write = original;
    expect(await phone.sync.round()).toMatchObject({ state: "ready", isWaiting: false });
  });

  it("uploads everything after a switch to another storage service", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await write(phone, "a");
    await phone.sync.round();
    const next = pretendStorage();
    phone.sync.connect(next, await keysFromCode(code));
    await phone.sync.round();
    const laptop = await notesDevice("laptop", next, code);
    await laptop.sync.round();
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("stops when an older copy of the database is running", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    const [before] = await phone.database.query(
      "SELECT lastChange, folderJson FROM knapsync_state",
    );
    await write(phone, "a");
    await phone.sync.round();
    await phone.run(
      "UPDATE knapsync_state SET lastChange = ?, folderJson = ?",
      before?.lastChange ?? null,
      before?.folderJson ?? null,
    );
    await phone.restart();

    expect(await phone.sync.round()).toMatchObject({ state: "paused", reason: "copy" });
  });

  it("keeps a kind it doesn't know until the app is updated", async () => {
    const { phone, laptop, storage, code, clock } = await pair();
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    await phone.sync.round();
    const old = await notesDevice("old", storage, code, clock, {
      kinds: KINDS.filter((kind) => kind.kind !== "history"),
    });
    await old.sync.round();
    expect(await old.database.query("SELECT id FROM history")).toEqual([]);
    expect(await old.database.query("SELECT item FROM knapsync_held")).toEqual([
      { item: "history:1" },
    ]);
    expect(await laptop.sync.round()).toMatchObject({ state: "ready" });
  });
});

describe("the pretend storage", () => {
  for (const check of STORAGE_CHECKS) {
    it(`passes: ${check.name}`, async () => {
      await check.run(pretendStorage());
    });
  }
});

describe("what a round is doing", () => {
  it("is told while it saves, and while a device is removed", async () => {
    const steps: string[] = [];
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice(
      "phone",
      storage,
      code,
      { time: 1_000_000 },
      {
        onStatus: ({ activity }) => {
          if (activity) steps.push(`${activity.step}${activity.total ? `:${activity.total}` : ""}`);
        },
      },
    );
    await phone.run("INSERT INTO folders VALUES ('f', 'Notes', 1)");
    await phone.sync.round({ save: true });
    expect(steps).toContain("storage");
    expect(steps).toContain("saving");

    steps.length = 0;
    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.round();
    const [asked] = await phone.sync.devices();
    await phone.sync.removeDevice(asked?.id ?? "device-laptop");
    expect(steps.find((step) => step.startsWith("removing:"))).toBeDefined();
  });
});

describe("a device that joins", () => {
  it("shows in the status until it is allowed, so a screen looks again", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.round();
    expect((await phone.sync.round()).unallowed).toBe(1);
    const [asked] = await phone.sync.devices();
    expect((await phone.sync.allow(asked?.id ?? "")).unallowed).toBeUndefined();
  });
});
