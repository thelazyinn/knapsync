/** Things that go wrong halfway, and what must not follow from them. */
import { describe, expect, it } from "vitest";
import { newCode, StorageError, type SyncStorage } from "../src/index.js";
import { pretendStorage } from "../src/testing.js";
import { type NotesDevice, notesDevice } from "./device.js";

const MINUTE = 60_000;

async function writeNote(device: NotesDevice, id: string) {
  await device.run("INSERT INTO folders VALUES (?, 'Folder', 1)", `f-${id}`);
  const picture = await device.addFile(new TextEncoder().encode(`picture ${id}`));
  await device.run("INSERT INTO notes VALUES (?, ?, 'Note', ?, NULL, 1)", id, `f-${id}`, picture);
  await device.run("INSERT INTO pages VALUES (?, ?, NULL, 'text', 0, 1)", `${id}-1`, id);
}

/** Timers that run when the test lets time pass. */
function timers(clock: { time: number }) {
  const due = new Set<{ at: number; ms: number; run: () => void }>();
  return {
    due,
    setTimer(ms: number, run: () => void) {
      const timer = { at: clock.time + ms, ms, run };
      due.add(timer);
      return () => due.delete(timer);
    },
    async pass(ms: number, device: NotesDevice) {
      const end = clock.time + ms;
      for (;;) {
        const next = [...due].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        due.delete(next);
        clock.time = Math.max(clock.time, next.at);
        next.run();
        await device.sync.settled();
      }
      clock.time = end;
    },
  };
}

const isPicture = (path: string) => path.includes("/files/");

describe("a picture that can't be stored", () => {
  for (const code of ["full", "busy"] as const) {
    it(`is tried less and less often while storage is ${code}, and text carries on`, async () => {
      const storage = pretendStorage({ sharedLimit: true });
      const clock = { time: 1_000_000 };
      const time = timers(clock);
      let lists = 0;
      let tries = 0;
      let isRefusing = true;
      const picky: SyncStorage = {
        ...storage,
        list(folder) {
          lists += 1;
          return storage.list(folder);
        },
        write(path, bytes) {
          if (!isPicture(path) || !isRefusing) return storage.write(path, bytes);
          tries += 1;
          return Promise.reject(new StorageError(code, "No"));
        },
      };
      const phone = await notesDevice("phone", picky, await newCode(), clock, {
        pollEvery: 45_000,
        setTimer: time.setTimer,
      });
      await writeNote(phone, "n");
      await phone.sync.round({ save: true });
      lists = 0;
      tries = 0;
      await time.pass(30 * MINUTE, phone);
      expect(tries).toBeGreaterThan(2);
      expect(tries).toBeLessThan(20);
      expect(lists).toBeLessThan(8);
      expect(phone.sync.status()).toMatchObject({ state: "problem", reason: code });
      isRefusing = false;
      let open = () => {};
      const gate = new Promise<void>((done) => {
        open = done;
      });
      const write = picky.write;
      picky.write = async (path, bytes) => {
        if (isPicture(path)) await gate;
        return write(path, bytes);
      };
      // While it is on its way, slowly, nothing else has to happen.
      for (const timer of [...time.due]) {
        time.due.delete(timer);
        clock.time = Math.max(clock.time, timer.at);
        timer.run();
      }
      await phone.sync.round({ files: false });
      expect(Math.min(...[...time.due].map((timer) => timer.ms))).toBeGreaterThan(0);
      open();
      await phone.sync.settled();
      await time.pass(5 * MINUTE, phone);
      expect(phone.sync.status()).toMatchObject({ state: "ready", isWaiting: false });
    });
  }

  it("stops being stored under a code the others have left", async () => {
    const storage = pretendStorage();
    const code = await newCode();
    const phone = await notesDevice("phone", storage, code);
    await phone.sync.round();
    let open = () => {};
    const gate = new Promise<void>((done) => {
      open = done;
    });
    let refusals = 2;
    const slow: SyncStorage = {
      ...storage,
      async write(path, bytes) {
        if (isPicture(path)) await gate;
        return storage.write(path, bytes);
      },
      async delete(path) {
        if (refusals-- > 0) throw new StorageError("busy", "Slow down");
        return storage.delete(path);
      },
    };
    const laptop = await notesDevice("laptop", slow, code);
    for (let i = 0; i < 20; i++) await writeNote(laptop, `n${i}`);
    await laptop.sync.round({ save: true, files: false });
    await phone.sync.round();
    await phone.sync.moveOn();
    expect(await laptop.sync.round({ save: true, files: false })).toMatchObject({
      state: "paused",
      reason: "moved",
    });
    open();
    await laptop.sync.settled();
    expect([...storage.files.keys()].filter(isPicture)).toEqual([]);
  });
});

describe("a clock set back", () => {
  it("doesn't stop a device from looking", async () => {
    const clock = { time: 100 * 24 * 60 * MINUTE };
    const time = timers(clock);
    const phone = await notesDevice("phone", pretendStorage(), await newCode(), clock, {
      pollEvery: 45_000,
      setTimer: time.setTimer,
    });
    await phone.sync.round();
    clock.time -= 30 * 24 * 60 * MINUTE;
    for (const timer of [...time.due]) {
      time.due.delete(timer);
      timer.run();
    }
    await phone.sync.settled();
    expect(Math.min(...[...time.due].map((timer) => timer.ms))).toBeLessThanOrEqual(45_000);
  });
});

describe("tidying that is cut short", () => {
  for (const file of ["/base-", "/recent"]) {
    it(`at ${file} doesn't hold back what is written while a question waits`, async () => {
      const storage = pretendStorage({ sharedLimit: true });
      const code = await newCode();
      const phone = await notesDevice("phone", storage, code);
      await writeNote(phone, "a");
      await phone.sync.round();
      const laptop = await notesDevice("laptop", storage, code);
      await laptop.sync.round();
      await phone.sync.round();
      const old = await notesDevice("old", storage, code);
      await writeNote(old, "c");
      for (const device of [old, phone, laptop]) await device.sync.round();
      const write = storage.write;
      let isCut = false;
      let isAfterBase = false;
      storage.write = async (path, bytes) => {
        if (path.includes("/base-")) isAfterBase = true;
        if (path.includes(file) && isAfterBase) {
          isCut = true;
          throw new StorageError("offline", "No");
        }
        return write(path, bytes);
      };
      await phone.sync.removeDevice("device-old");
      expect(isCut).toBe(true);
      storage.write = write;
      await laptop.run("UPDATE pages SET text = 'laptop' WHERE id = 'a-1'");
      await phone.run("UPDATE pages SET text = 'phone' WHERE id = 'a-1'");
      await laptop.sync.round({ save: true });
      await phone.sync.round({ save: true });
      expect(await phone.sync.questions()).toHaveLength(1);
      await phone.run("INSERT INTO folders VALUES ('later', 'Later', 1)");
      await phone.sync.round({ save: true });
      await laptop.sync.round({ save: true });
      expect(await laptop.database.query("SELECT id FROM folders WHERE id = 'later'")).toHaveLength(
        1,
      );
      expect(await laptop.database.query("SELECT id FROM folders WHERE id = 'f-c'")).toHaveLength(
        1,
      );
    });
  }
});
