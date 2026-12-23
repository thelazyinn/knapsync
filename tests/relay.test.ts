import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { keysFromCode, newCode, StorageError, type SyncStorage } from "../src/index.js";
import { cut, joiner, PIECE, roomUrl, type Socket } from "../src/relay/client.js";
import { type PretendStorage, pretendStorage } from "../src/testing.js";
import { type Clock, type NotesDevice, notesDevice } from "./device.js";
import { type PretendRelay, pretendRelay } from "./pretend-relay.js";

const SENTENCE = "The lighthouse keeper never came down again";

type Connected = NotesDevice & {
  /** Its latest connection to the relay. */
  socket(): Socket;
  /** Runs the timers that are due. False when none was. */
  tick(): boolean;
  /** Paths this device read from storage. */
  reads: string[];
  writes: string[];
  /** The last relay room it asked for. */
  url(): string;
  /** Its connections go nowhere. */
  isOffline: boolean;
  /** Its storage refuses the password. */
  isDenied: boolean;
  /** What it told the app had arrived. */
  arrived: string[][];
  /** Runs the next time it lists its storage. */
  onList: (() => void) | null;
};

type World = {
  relay: PretendRelay;
  storage: PretendStorage;
  clock: Clock;
  code: string;
  devices: Connected[];
  add(name: string, options?: { tidyAt?: number }): Promise<Connected>;
  /** Carries on until nothing is under way and nothing is due. */
  settle(until?: () => boolean): Promise<void>;
  /** Lets time pass, a little at a time so that a connection is kept up. */
  wait(ms: number): Promise<void>;
};

async function world({ sharedLimit = false } = {}): Promise<World> {
  const relay = pretendRelay();
  const storage = pretendStorage({ sharedLimit });
  const clock = { time: 1_000_000 };
  const code = await newCode("relay.test");
  const devices: Connected[] = [];
  const here: World = {
    relay,
    storage,
    clock,
    code,
    devices,
    async add(name, { tidyAt } = {}) {
      const timers = new Set<{ at: number; run: () => void }>();
      const reads: string[] = [];
      const writes: string[] = [];
      const arrived: string[][] = [];
      let connected: Connected | undefined;
      const counted: SyncStorage = {
        ...storage,
        async list(folder) {
          if (connected?.isDenied) throw new StorageError("denied", "Wrong password");
          const run = connected?.onList;
          if (connected) connected.onList = null;
          run?.();
          return storage.list(folder);
        },
        async read(path, tag) {
          if (connected?.isDenied) throw new StorageError("denied", "Wrong password");
          reads.push(path);
          return storage.read(path, tag);
        },
        write(path, bytes) {
          writes.push(path);
          return storage.write(path, bytes);
        },
      };
      let socket: Socket | null = null;
      let url = "";
      const device = await notesDevice(name, counted, code, clock, {
        setTimer(ms, run) {
          const timer = { at: clock.time + ms, run };
          timers.add(timer);
          return () => timers.delete(timer);
        },
        onChange: (items) => arrived.push(items),
        socket(asked) {
          url = asked;
          socket = relay.socket(connected?.isOffline ? `${asked}-nowhere` : asked);
          return socket;
        },
        ...(tidyAt && { limits: { recent: 100, log: 100, tidyAt } }),
      });
      connected = Object.assign(device, {
        reads,
        writes,
        arrived,
        url: () => url,
        isOffline: false,
        isDenied: false,
        onList: null,
        socket: () => socket as Socket,
        tick() {
          const due = [...timers].filter((timer) => timer.at <= clock.time);
          for (const timer of due) {
            timers.delete(timer);
            timer.run();
          }
          return due.length > 0;
        },
      });
      devices.push(connected);
      return connected;
    },
    async settle(until = () => false) {
      for (let i = 0; i < 100_000; i++) {
        await Promise.all(devices.map((device) => device.sync.settled()));
        if (until()) return;
        if (relay.deliver()) continue;
        if (!devices.map((device) => device.tick()).includes(true)) return;
      }
      throw new Error("It never went quiet");
    },
    async wait(ms) {
      for (let passed = 0; passed < ms; passed += 5_000) {
        clock.time += 5_000;
        await here.settle();
      }
    },
  };
  return here;
}

/** A phone and a laptop that are allowed, hold the same and are both in the room. */
async function pair(options: { sharedLimit?: boolean } = {}) {
  const here = await world(options);
  const phone = await here.add("phone");
  // As the app does when sync is set up or joined.
  await phone.sync.round({ save: true });
  const laptop = await here.add("laptop");
  await laptop.sync.round({ save: true });
  await phone.sync.round();
  await here.settle();
  await here.settle();
  return { ...here, phone, laptop };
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
}

const texts = async (device: NotesDevice) =>
  (await device.database.query("SELECT text FROM pages ORDER BY id")).map((row) => row.text);

/** As the app does after a write. */
async function written(device: NotesDevice) {
  await device.sync.round();
}

describe("a relay", () => {
  it("brings a change to the other device as soon as it is saved, and nobody reads it again", async () => {
    const { phone, laptop, settle, wait } = await pair({ sharedLimit: true });
    expect(phone.sync.status().relay).toBe("connected");
    laptop.reads.length = 0;
    phone.writes.length = 0;
    await phone.run("INSERT INTO folders VALUES ('f1', 'Through the relay', 1)");
    phone.sync.changed();
    await wait(5_000);
    await settle();
    expect(phone.writes.filter((path) => path.endsWith("device-phone/recent"))).toHaveLength(1);
    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.reads).toEqual([]);
    // The next look at storage finds the version it heard of.
    await laptop.sync.round();
    expect(laptop.reads.filter((path) => path.endsWith("device-phone/recent"))).toEqual([]);
  });

  it("says nothing of a change that couldn't be saved", async () => {
    const { phone, laptop, storage, settle, wait } = await pair();
    const original = storage.write;
    storage.write = () => Promise.reject(new StorageError("offline", "No connection"));
    await phone.run("INSERT INTO folders VALUES ('f1', 'Not saved yet', 1)");
    phone.sync.changed();
    await wait(5_000);
    expect(await laptop.database.query("SELECT id FROM folders")).toEqual([]);
    storage.write = original;
    await wait(60_000);
    await settle();
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("isn't needed by a new device, which reads storage with nobody else there", async () => {
    const { add, settle } = await world();
    const phone = await add("phone");
    for (let i = 0; i < 5; i++) await write(phone, `n${i}`);
    await phone.sync.round({ save: true });
    await settle();
    phone.isOffline = true;
    await phone.sync.close();
    const laptop = await add("laptop");
    await laptop.sync.round({ save: true });
    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.files.size).toBe(5);
    expect(laptop.sync.status()).toMatchObject({ state: "ready" });
  });

  it("isn't needed: with it down, everything arrives through storage", async () => {
    const { phone, laptop, relay, settle } = await pair();
    relay.setDown(true);
    await settle();
    await write(phone, "a");
    await written(phone);
    await laptop.sync.round();
    await settle();
    expect(await laptop.content()).toBe(await phone.content());
    expect(phone.sync.status()).toMatchObject({ state: "ready", relay: "unreachable" });
  });

  it("is joined again at once when the internet is back", async () => {
    const { phone, laptop, relay, settle, wait } = await pair();
    relay.setDown(true);
    await wait(10 * 60_000);
    relay.setDown(false);
    await settle();
    expect(phone.sync.status()).toMatchObject({ relay: "unreachable" });
    for (const device of [phone, laptop]) device.sync.wake();
    await settle();
    await write(phone, "a");
    await written(phone);
    laptop.reads.length = 0;
    await settle();
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("can't be found with the code alone", async () => {
    const { phone, laptop, code } = await pair();
    expect(phone.url()).toBe(laptop.url());
    const guess = roomUrl("relay.test", await (await keysFromCode(code)).roomId());
    expect(phone.url()).not.toBe(guess);
  });

  it("ignores what a stranger in the room sends", async () => {
    const { phone, laptop, relay, settle } = await pair();
    const stranger = relay.socket(phone.url());
    await settle();
    for (const piece of cut(new TextEncoder().encode("\0nonsense"))) stranger.send(piece);
    stranger.send(new Uint8Array([1, 2, 3]));
    await settle();
    await write(phone, "a");
    await written(phone);
    await settle();
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("says when many files have been stored, so nobody waits for the next look", async () => {
    const { phone, laptop, storage, settle, wait } = await pair();
    let open = () => {};
    const shut = new Promise<void>((done) => {
      open = done;
    });
    const gated = storage.write;
    Object.assign(storage, {
      write: async (path: string, bytes: Uint8Array) => {
        if (path.includes("/files/")) await shut;
        return gated(path, bytes);
      },
    });
    for (let i = 0; i < 8; i++) await write(phone, `n${i}`);
    await phone.sync.round({ files: false });
    open();
    await settle();
    await wait(5_000);
    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.files.size).toBe(8);
  });

  it("hears a new device at once, without waiting for the next look at storage", async () => {
    const here = await world();
    const phone = await here.add("phone");
    await phone.sync.round({ save: true });
    expect(phone.sync.status().relay).toBeUndefined();

    phone.sync.listen(true);
    await here.settle();
    expect(phone.sync.status().relay).toBe("connected");

    const before = here.clock.time;
    const laptop = await here.add("laptop");
    await laptop.sync.round({ save: true });
    await here.settle();

    expect(await phone.sync.devices()).toMatchObject([{ id: "device-laptop" }]);
    expect(here.clock.time).toBe(before);
  });

  it("leaves the room when it is told to stop and nobody else is there", async () => {
    const here = await world();
    const phone = await here.add("phone");
    await phone.sync.round({ save: true });
    phone.sync.listen(true);
    await here.settle();
    expect(phone.sync.status().relay).toBe("connected");

    phone.sync.listen(false);
    await here.settle();
    expect(phone.sync.status().relay).toBeUndefined();
  });
});

describe("leaving a relay room", () => {
  it("happens when sync is turned off while a round is under way", async () => {
    const { phone, relay, settle } = await pair();
    let left: Promise<void> | undefined;
    phone.onList = () => {
      left = phone.sync.leave();
    };
    await phone.sync.round();
    await left;
    await settle();
    // The laptop was told, and has nobody left to talk to either.
    expect(relay.sockets()).toHaveLength(0);
  });

  it("happens when sync pauses", async () => {
    const { phone, relay, settle } = await pair();
    phone.isDenied = true;
    await phone.sync.round();
    await settle();
    expect(phone.sync.status()).toMatchObject({ state: "paused", reason: "denied" });
    expect(relay.sockets()).toHaveLength(1);
  });

  it("happens after a device is removed, and nothing more is taken from it", async () => {
    const here = await pair();
    const { phone, laptop, settle } = here;
    const tablet = await here.add("tablet");
    await tablet.sync.round({ save: true });
    await phone.sync.round();
    await settle();
    await settle();

    await phone.sync.removeDevice("device-tablet");
    await settle();
    expect(tablet.sync.status()).toMatchObject({ state: "paused", reason: "removed" });
    expect(laptop.sync.status()).toMatchObject({ state: "ready" });
    await write(tablet, "after");
    await written(tablet);
    await settle();
    expect(await texts(laptop)).toEqual([]);
  });
});

describe("what goes through a relay", () => {
  it("is cut into pieces and put together again, also when two are mixed", () => {
    const one = crypto.getRandomValues(new Uint8Array(60_000));
    const big = new Uint8Array(PIECE * 2 + 5).fill(7);
    big.set(one, PIECE);
    const other = new Uint8Array(PIECE + 1).fill(9);
    const [a, b, c] = cut(big);
    const [d, e] = cut(other);
    const join = joiner();
    const out = [a, d, b, e, c].map((piece) => join(piece as Uint8Array));
    expect(out.slice(0, 3)).toEqual([null, null, null]);
    expect(Buffer.from(out[3] as Uint8Array).equals(Buffer.from(other))).toBe(true);
    expect(Buffer.from(out[4] as Uint8Array).equals(Buffer.from(big))).toBe(true);
  });

  it("has the same message types on both sides", () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
    expect(read("../relay/src/messages.ts")).toBe(read("../src/relay/messages.ts"));
  });
});
