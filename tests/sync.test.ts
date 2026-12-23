import { describe, expect, it } from "vitest";
import { keysFromCode, newCode, StorageError } from "../src/index.js";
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
  await phone.sync.round();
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
        for (let i = 0; i < 3; i++)
          await phone.sync.round({ save: true }).then(() => laptop.sync.round());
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
        // Stored, but the answer is lost, so it is written again under the same name.
        throw new StorageError("offline", "No answer");
      }
      return result;
    };
    for (const id of ["a", "b", "c", "d"]) {
      await write(phone, id);
      await phone.sync.round();
    }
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

  it("saves every change at once on a shared limit too", async () => {
    const storage = pretendStorage({ sharedLimit: true });
    const { phone } = await pair(storage);
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    const { status, writes } = await writesFor(phone, storage);
    expect(writes).toBe(1);
    expect(status.isWaiting).toBe(false);
  });

  it("says how far it has read within 10 minutes when the limit is shared", async () => {
    const storage = pretendStorage({ sharedLimit: true });
    const { phone, laptop, clock } = await pair(storage);
    await phone.run("INSERT INTO history VALUES ('1', 'x')");
    await phone.sync.round();
    const first = await writesFor(laptop, storage);
    expect(first.writes).toBe(0);
    expect(first.status.isWaiting).toBe(false);
    clock.time += 10 * MINUTE;
    expect((await writesFor(laptop, storage)).writes).toBe(1);
    expect((await writesFor(laptop, storage)).writes).toBe(0);
  });
});

describe("when something is wrong", () => {
  async function refusing(code: "denied") {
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

  /** How long this device waited before each of its next tries. */
  async function waits(code: "offline" | "busy", wakesAt = -1) {
    const storage = pretendStorage();
    const clock = { time: 1_000_000 };
    const delays: number[] = [];
    let run = () => {};
    const phone = await notesDevice("phone", storage, await newCode(), clock, {
      setTimer: (ms, work) => {
        delays.push(ms);
        run = work;
        return () => {};
      },
    });
    storage.list = () => Promise.reject(new StorageError(code, "No"));
    await phone.sync.round();
    for (let i = 0; i < 8; i++) {
      clock.time += delays.at(-1) ?? 0;
      if (i === wakesAt) phone.sync.wake();
      run();
      await phone.sync.settled();
      expect(phone.sync.status()).toMatchObject({ state: "problem", reason: code });
    }
    expect(storage.writes).toBe(0);
    return delays;
  }

  it("waits longer after each failure, up to five minutes", async () => {
    expect(await waits("offline")).toEqual(
      [5, 10, 20, 40, 80, 160, 300, 300, 300].map((seconds) => seconds * 1000),
    );
  });

  it("starts with short waits again when the internet is back", async () => {
    expect(await waits("offline", 4)).toEqual(
      [5, 10, 20, 40, 80, 5, 10, 20, 40].map((seconds) => seconds * 1000),
    );
  });

  it("gives a busy service its break, also when the internet is back", async () => {
    expect((await waits("busy", 4)).at(5)).toBeGreaterThanOrEqual(150_000);
  });

  it("waits longer when the service is busy, and not as long as every other device", async () => {
    const delays = await waits("busy");
    [30, 60, 120, 240, 300, 300, 300, 300, 300].forEach((most, i) => {
      expect(delays[i]).toBeLessThanOrEqual(most * 1000);
      expect(delays[i]).toBeGreaterThanOrEqual(most * 500);
    });
    expect(new Set(delays.slice(4)).size).toBeGreaterThan(1);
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
  it("is told while it saves, and while everyone moves to a new code", async () => {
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
    await phone.sync.moveOn();
    expect(steps.find((step) => step.startsWith("removing:"))).toBeDefined();
  });
});

describe("a device that joins", () => {
  it("knows that the first one is still storing its things, and finds it afterwards", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const laptop = await notesDevice("laptop", storage, code);
    await laptop.sync.setUp("laptop", { isJoining: true });
    expect(await laptop.sync.round()).toMatchObject({ isFirstRound: true });

    const phone = await notesDevice("phone", storage, code);
    await write(phone, "a");
    await phone.sync.round();
    expect((await laptop.sync.round()).isFirstRound).toBeUndefined();
    expect(await laptop.content()).toBe(await phone.content());
    await phone.sync.round();
    expect(await phone.sync.devices()).toMatchObject([{ name: "laptop" }]);
  });

  it("is read by the others at once", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    const laptop = await notesDevice("laptop", storage, code);
    await write(laptop, "a");
    await laptop.sync.round();
    await phone.sync.round();
    expect(await phone.content()).toBe(await laptop.content());
  });
});

describe("files", () => {
  /** A storage whose files answer only when `open` is called. */
  function held(storage: PretendStorage, what: "read" | "write") {
    let open = () => {};
    const shut = new Promise<void>((done) => {
      open = done;
    });
    const call = storage[what].bind(storage) as (...args: unknown[]) => Promise<never>;
    Object.assign(storage, {
      [what]: async (path: string, ...rest: unknown[]) => {
        if (path.includes("/files/")) await shut;
        return call(path, ...rest);
      },
    });
    return () => open();
  }

  async function many(device: NotesDevice, count = 20) {
    for (let i = 0; i < count; i++) await write(device, `n${i}`);
  }

  it("don't hold up the text that uses them when there are many", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    const laptop = await notesDevice("laptop", storage, code);
    await many(phone);
    const open = held(storage, "write");
    expect(await phone.sync.round({ files: false })).toMatchObject({ isWaiting: true });
    await laptop.sync.round({ files: false });
    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.files.size).toBe(0);

    open();
    await phone.sync.settled();
    expect(phone.sync.status().isWaiting).toBe(false);
  });

  it("go along with the change when there are few", async () => {
    const { phone, storage } = await pair();
    await write(phone, "a");
    const paths: string[] = [];
    const original = storage.write;
    storage.write = (path, bytes) => {
      paths.push(path.includes("/files/") ? "file" : "text");
      return original(path, bytes);
    };
    await phone.sync.round({ files: false });
    expect(paths).toEqual(["file", "text"]);
  });

  it("move several at a time", async () => {
    const storage = pretendStorage();
    const phone = await notesDevice("phone", storage, await newCode());
    await many(phone);
    let waiting = 0;
    let open = () => {};
    const four = new Promise<void>((done) => {
      open = done;
    });
    const original = storage.write;
    storage.write = async (path, bytes) => {
      if (path.includes("/files/")) {
        waiting += 1;
        // The first ones finish only when four are under way.
        if (waiting === 4) open();
        await four;
      }
      return original(path, bytes);
    };
    expect(await phone.sync.round()).toMatchObject({ isWaiting: false });
  });

  it("that fail don't keep screens from hearing what arrived", async () => {
    const { phone, storage, code } = await pair();
    await write(phone, "a");
    await phone.sync.round();
    const heard: string[] = [];
    const tablet = await notesDevice("tablet", storage, code, undefined, {
      onChange: (items) => heard.push(...items),
    });
    const original = storage.read;
    storage.read = async (path, tag) => {
      if (path.includes("/files/")) throw new StorageError("busy", "Slow down");
      return original(path, tag);
    };
    expect(await tablet.sync.round()).toMatchObject({ state: "problem", reason: "busy" });
    expect(heard).toContain("note:a");
    storage.read = original;
    expect(await tablet.sync.round({ save: true })).toMatchObject({ state: "ready" });
    expect(tablet.files.size).toBe(1);
  });

  it("that no device has don't leave sync loading for ever", async () => {
    const { phone, laptop, clock } = await pair();
    await write(phone, "a");
    phone.files.clear();
    for (let i = 0; i < 4; i++) {
      await phone.sync.round();
      await laptop.sync.round();
      clock.time += 60 * 60_000;
    }
    expect(laptop.sync.status()).toMatchObject({ state: "ready" });
  });

  it("that went missing are stored again by whoever has them", async () => {
    const { phone, laptop, storage, clock } = await pair();
    await write(phone, "a");
    await phone.sync.round();
    for (const path of storage.files.keys()) {
      if (path.includes("/files/")) storage.files.delete(path);
    }
    for (let i = 0; i < 5; i++) {
      await laptop.sync.round();
      await phone.sync.round();
      clock.time += 60 * 60_000;
    }
    expect(laptop.files.size).toBe(1);
  });
});

describe("a screen", () => {
  it("doesn't wait for a round to hear the questions", async () => {
    const storage = pretendStorage();
    const phone = await notesDevice("phone", storage, await newCode());
    let open = () => {};
    const shut = new Promise<void>((done) => {
      open = done;
    });
    const original = storage.write;
    storage.write = async (path, bytes) => {
      await shut;
      return original(path, bytes);
    };
    const round = phone.sync.round();
    expect(await phone.sync.questions()).toEqual([]);
    open();
    await round;
  });
});
