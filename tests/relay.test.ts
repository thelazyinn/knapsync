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
  await phone.sync.allow("device-laptop");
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

/** Long text that doesn't compress away, so that it takes several pieces to send. */
function long(seed: number, length: number): string {
  let state = seed + 1;
  let out = "";
  while (out.length < length) {
    state = (Math.imul(state, 48271) + 1) >>> 0;
    out += state.toString(36);
  }
  return out.slice(0, length);
}

describe("a relay", () => {
  it("brings a change to the other device before storage has it", async () => {
    const { phone, laptop, storage, settle } = await pair({ sharedLimit: true });
    expect(phone.sync.status().relay).toBe("connected");
    const before = storage.writes;

    await phone.run("INSERT INTO folders VALUES ('f1', 'Through the relay', 1)");
    await written(phone);
    await settle();

    expect(await laptop.database.query("SELECT name FROM folders")).toEqual([
      { name: "Through the relay" },
    ]);
    // The laptop said it has it, so neither has had to save.
    expect(storage.writes).toBe(before);
    expect(phone.sync.status().isWaiting).toBe(true);
  });

  it("saves after ten minutes what the other device confirmed", async () => {
    const { phone, storage, settle, wait } = await pair({ sharedLimit: true });
    const before = storage.writes;
    await write(phone, "a");
    await written(phone);
    await settle();
    await wait(11 * 60_000);
    expect(storage.writes).toBeGreaterThan(before);
    expect(phone.sync.status().isWaiting).toBe(false);
  });

  it("saves at once when the other device leaves without confirming", async () => {
    const { phone, laptop, relay, storage, settle } = await pair({ sharedLimit: true });
    const before = storage.writes;
    await write(phone, "a");
    await written(phone);
    relay.drop(laptop.socket());
    await settle();
    expect(storage.writes).toBeGreaterThan(before);
    expect(phone.sync.status().isWaiting).toBe(false);
  });

  it("fills a new device from the other one, pictures too, without reading its folder", async () => {
    const { add, settle, relay, clock } = await world();
    const phone = await add("phone");
    await write(phone, "a");
    await write(phone, "b");
    await phone.sync.round();
    const laptop = await add("laptop");
    await laptop.sync.round();
    await settle();
    // Nothing yet: the phone hasn't allowed it.
    expect(await texts(laptop)).toEqual([]);
    expect(laptop.sync.status()).toMatchObject({ state: "loading", fill: { isWaiting: true } });

    await phone.sync.round();
    await settle();
    await phone.sync.allow("device-laptop");
    await settle();
    clock.time += 1_000;
    await settle();

    expect(await laptop.content()).toBe(await phone.content());
    expect([...laptop.files.keys()].sort()).toEqual([...phone.files.keys()].sort());
    expect(laptop.sync.status()).toMatchObject({ state: "ready" });
    expect(laptop.sync.status().fill).toBeUndefined();
    expect(
      laptop.reads.filter((path) => /\/(files|devices\/device-phone\/(base|log))/.test(path)),
    ).toEqual([]);
    const sent = relay.received.map((bytes) => new TextDecoder().decode(bytes)).join("");
    expect(sent).not.toContain("lighthouse");
    expect(sent).not.toContain("Note a");
  });

  it("carries on with a first sync after the connection is lost", async () => {
    const { add, settle, relay, wait } = await world();
    const phone = await add("phone");
    for (let i = 0; i < 90; i++) await write(phone, `n${i}`, long(i, 30_000));
    await phone.sync.round();
    const laptop = await add("laptop");
    await laptop.sync.round();
    await phone.sync.round();
    await settle();
    await phone.sync.allow("device-laptop");
    await settle(() => (laptop.sync.status().fill?.done ?? 0) > 0);
    const reached = laptop.sync.status().fill?.done as number;
    const total = laptop.sync.status().fill?.total as number;
    expect(reached).toBeLessThan(total);

    relay.drop(laptop.socket());
    await settle();
    expect(laptop.sync.status().fill).toMatchObject({ isWaiting: true, done: reached });
    const before = relay.received.length;
    await wait(20_000);

    expect(await laptop.content()).toBe(await phone.content());
    // The pieces that had arrived weren't asked for again.
    const sent = relay.received.slice(before).reduce((sum, bytes) => sum + bytes.length, 0);
    expect(sent).toBeLessThan(90 * 30_000);
  });

  it("gets everything from storage when the other device isn't there", async () => {
    const { add, settle } = await world();
    const phone = await add("phone");
    await write(phone, "a");
    await phone.sync.round();
    await phone.sync.close();
    const laptop = await add("laptop");
    await laptop.sync.round();
    await settle();
    expect(await texts(laptop)).toEqual([]);
    expect(laptop.sync.status().fill?.isWaiting).toBe(true);

    await laptop.sync.fillFromStorage();
    await settle();
    expect(await texts(laptop)).toEqual([SENTENCE]);
    expect([...laptop.files.keys()]).toEqual([...phone.files.keys()]);
    expect(laptop.sync.status().fill).toBeUndefined();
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

  it("keeps in storage a change that another device only heard of", async () => {
    const { add, settle, relay, wait } = await world({ sharedLimit: true });
    const phone = await add("phone");
    await phone.sync.round({ save: true });
    const laptop = await add("laptop", { tidyAt: 1 });
    await laptop.sync.round({ save: true });
    await phone.sync.round();
    await settle();
    await phone.sync.allow("device-laptop");
    await settle();
    await wait(60_000);

    await phone.run("INSERT INTO folders VALUES ('f1', 'Only relayed', 1)");
    await written(phone);
    await settle();
    // The laptop's own writes make it tidy, which leaves out what the phone's folder holds.
    for (const id of ["f2", "f3"]) {
      await laptop.run("INSERT INTO folders VALUES (?, ?, 1)", id, long(1, 500));
      await laptop.sync.round({ save: true });
      await settle();
    }
    await phone.sync.close();
    relay.setDown(true);

    const tablet = await add("tablet");
    await tablet.sync.round();
    await tablet.sync.fillFromStorage();
    await settle();
    const names = await tablet.database.query("SELECT name FROM folders WHERE id = 'f1'");
    expect(names).toEqual([{ name: "Only relayed" }]);
  });
});

/** A phone with `notes` written, and a laptop that has joined but isn't allowed yet. */
async function waiting(write_: (phone: Connected) => Promise<void>) {
  const here = await world();
  const phone = await here.add("phone");
  await write_(phone);
  await phone.sync.round({ save: true });
  const laptop = await here.add("laptop");
  await laptop.sync.round({ save: true });
  await phone.sync.round();
  await here.settle();
  return { ...here, phone, laptop };
}

const many = async (phone: Connected) => {
  for (let i = 0; i < 90; i++) await write(phone, `n${i}`, long(i, 30_000));
};

describe("a first sync through a relay", () => {
  it("doesn't make the sender store its files again, and says as each one comes", async () => {
    const { phone, laptop, settle, wait } = await waiting(async (device) => {
      await write(device, "a");
      await write(device, "b");
    });
    const stored = phone.writes.filter((path) => path.includes("/files/")).length;
    await phone.sync.allow("device-laptop");
    // The new device writes meanwhile, so the two keep telling each other where they are.
    await settle(() => laptop.sync.status().fill?.isFiles === true);
    await laptop.run("INSERT INTO folders VALUES ('own', 'Made meanwhile', 1)");
    await written(laptop);
    await settle();
    await wait(20_000);

    expect(laptop.files.size).toBe(2);
    expect(phone.writes.filter((path) => path.includes("/files/"))).toHaveLength(stored);
    expect(laptop.arrived.filter((items) => items.length === 0).length).toBeGreaterThan(0);
  });

  it("isn't taken from a device that is still being filled itself", async () => {
    const here = await waiting(many);
    const { phone, laptop, settle, wait } = here;
    const tablet = await here.add("tablet");
    await tablet.sync.round({ save: true });
    await phone.sync.round();
    await settle();
    await phone.sync.allow("device-laptop");
    await settle(() => (laptop.sync.status().fill?.done ?? 0) > 0);
    await phone.sync.allow("device-tablet");
    phone.isOffline = true;
    here.relay.drop(phone.socket());
    await settle();
    await wait(60_000);
    expect(await texts(tablet)).toEqual([]);
    expect(tablet.sync.status().fill?.isWaiting).toBe(true);

    phone.isOffline = false;
    here.relay.drop(phone.socket());
    await settle();
    await wait(120_000);
    expect(await tablet.content()).toBe(await phone.content());
    expect(await laptop.content()).toBe(await phone.content());
  });

  it("keeps the part of a file that has come when the connection is lost", async () => {
    const big = crypto.getRandomValues(new Uint8Array(65_536));
    const { phone, laptop, relay, settle, wait } = await waiting(async (device) => {
      const whole = new Uint8Array(64 * big.length);
      for (let i = 0; i < 64; i++) whole.set(big, i * big.length);
      const picture = await device.addFile(whole);
      await device.run("INSERT INTO notes VALUES ('a', NULL, 'Big', ?, NULL, 1)", picture);
    });
    const parts = () => relay.received.filter((bytes) => bytes.length > PIECE).length;
    const before = parts();
    await phone.sync.allow("device-laptop");
    // The first part has come and the second is on its way.
    await settle(() => parts() - before >= 2);
    relay.drop(laptop.socket());
    await settle();
    await wait(60_000);

    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.files.size).toBe(1);
    // Four parts, and the one that was lost on the way.
    expect(parts() - before).toBeLessThanOrEqual(5);
  });

  it("doesn't send an item while it is being written", async () => {
    const { phone, laptop, settle, wait } = await waiting(async (device) => {
      await write(device, "a");
      await write(device, "b");
    });
    // A page of a note that was already sent once is being written again.
    await phone.run("UPDATE pages SET text = '…' WHERE id = 'b-1'");
    await phone.sync.allow("device-laptop");
    await settle();
    await wait(60_000);
    expect(await texts(laptop)).not.toContain("…");
    expect(laptop.sync.status().fill).toBeDefined();

    await phone.run("UPDATE pages SET text = 'Done' WHERE id = 'b-1'");
    await phone.sync.round();
    await settle();
    await wait(90_000);
    expect(await laptop.content()).toBe(await phone.content());
    expect(laptop.sync.status().fill).toBeUndefined();
  });
});

describe("listening for a new device", () => {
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

    expect(await phone.sync.devices()).toMatchObject([{ id: "device-laptop", isAllowed: false }]);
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
    expect(relay.sockets()).toHaveLength(1);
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
    await phone.sync.allow("device-tablet");
    await settle();

    await phone.sync.removeDevice("device-tablet");
    await settle();
    expect(laptop.sync.status()).toMatchObject({ state: "paused", reason: "moved" });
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
