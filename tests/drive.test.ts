import { afterEach, describe, expect, it } from "vitest";
import { newCode, StorageError } from "../src/index.js";
import { bearerAuth, driveStorage } from "../src/storage/drive.js";
import { STORAGE_CHECKS } from "../src/testing.js";
import { type NotesDevice, notesDevice } from "./device.js";
import { pretendRelay } from "./pretend-relay.js";
import { type DriveTestServer, driveServer } from "./servers/drive.mjs";

const servers: DriveTestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const plain = (url: string, request: RequestInit) => fetch(url, request);

function connect(
  server: DriveTestServer,
  { token = "test-drive-token", quiet }: { token?: string; quiet?: number } = {},
) {
  return driveStorage({
    apiUrl: server.apiUrl,
    uploadUrl: server.uploadUrl,
    prefix: "lazyinn-sync/",
    quiet,
    fetch: bearerAuth(token, plain as never),
  });
}

describe("Google Drive storage", () => {
  for (const check of STORAGE_CHECKS) {
    it(check.name, async () => {
      const server = await driveServer({ pageSize: 3 });
      servers.push(server);
      await check.run(connect(server));
    });
  }

  it("marks sharedLimit true", async () => {
    const server = await driveServer();
    servers.push(server);
    expect(connect(server).sharedLimit).toBe(true);
  });

  it("lists many files across pages and keeps paths separated", async () => {
    const server = await driveServer({ pageSize: 3 });
    servers.push(server);
    const storage = connect(server);
    const paths = Array.from({ length: 10 }, (_, i) => `many/${i % 3}/file-${i}`);
    for (const path of paths) await storage.write(path, new Uint8Array([iOf(path)]));
    const found = (await storage.list("many/")).map((e) => e.path);
    expect(found.sort()).toEqual(paths.sort());
  });

  it("maps 403 rate limits to busy, 403 quota to full, and 401/403 permissions to denied", async () => {
    const server = await driveServer();
    servers.push(server);
    const storage = connect(server);

    server.driveFaults.rateLimit403 = 1;
    await expect(storage.list("a/")).rejects.toMatchObject({ code: "busy" });
    server.driveFaults.rateLimit403 = 0;

    server.driveFaults.rateLimit429 = 1;
    await expect(storage.list("a/")).rejects.toMatchObject({ code: "busy" });
    server.driveFaults.rateLimit429 = 0;

    server.driveFaults.storageFull = 1;
    await expect(storage.write("a/b", new Uint8Array([1]))).rejects.toMatchObject({ code: "full" });
    server.driveFaults.storageFull = 0;

    server.driveFaults.forbidden = 1;
    await expect(storage.list("a/")).rejects.toMatchObject({ code: "denied" });
    server.driveFaults.forbidden = 0;

    const wrong = connect(server, { token: "expired-token" });
    await expect(wrong.read("a/b")).rejects.toMatchObject({ code: "denied" });
    await expect(wrong.read("a/b")).rejects.toBeInstanceOf(StorageError);
  });

  it("picks the newest duplicate deterministically and deletes all duplicates", async () => {
    const server = await driveServer();
    servers.push(server);
    server.addDuplicate(
      "lazyinn-sync/devices/room",
      new Uint8Array([1, 1]),
      "2026-01-01T00:00:00.000Z",
    );
    server.addDuplicate(
      "lazyinn-sync/devices/room",
      new Uint8Array([2, 2]),
      "2026-01-02T00:00:00.000Z",
    );
    expect(server.countByName("lazyinn-sync/devices/room")).toBe(2);

    const storage = connect(server);
    const listed = await storage.list("devices/");
    expect(listed.map((e) => e.path)).toEqual(["devices/room"]);
    const found = await storage.read("devices/room");
    expect(found && found !== "same" && [...found.bytes]).toEqual([2, 2]);

    await storage.delete("devices/room");
    expect(server.countByName("lazyinn-sync/devices/room")).toBe(0);
    expect(await storage.read("devices/room")).toBeNull();
  });

  it("handles file names with quotes and spaces safely", async () => {
    const server = await driveServer();
    servers.push(server);
    const storage = connect(server);
    await storage.write("a/it's a \\test", new Uint8Array([9, 8]));
    const found = await storage.read("a/it's a \\test");
    expect(found && found !== "same" && [...found.bytes]).toEqual([9, 8]);
  });

  it("checks metadata (5 units) without downloading (200 units) when unchanged", async () => {
    const server = await driveServer();
    servers.push(server);
    const storage = connect(server);
    const { tag } = await storage.write("devices/dev-a/recent", new Uint8Array([1, 2, 3]));
    expect(tag).toBeTruthy();

    server.resetUnits();
    expect(await storage.read("devices/dev-a/recent", tag)).toBe("same");
    expect(server.units).toBe(5);
  });

  it("stays within a few calls for one reply without a relay", async () => {
    const server = await driveServer();
    servers.push(server);
    const code = await newCode();
    const clock = { time: 1_000_000 };
    const phone = await notesDevice("phone", connect(server), code, clock);
    const laptop = await notesDevice("laptop", connect(server), code, clock);

    const settle = async (devices: NotesDevice[]) => {
      for (let i = 0; i < 6; i++) {
        for (const d of devices) await d.sync.round({ save: true });
      }
    };
    await settle([phone, laptop]);
    await settle([phone, laptop]);

    // Steady-state single write on phone, saved and read by laptop (no relay).
    server.resetUnits();
    clock.time += 1000;
    await phone.run(
      "INSERT INTO notes (id, title, updatedAt) VALUES ('n1', 'Hello', ?)",
      clock.time,
    );
    await phone.sync.round({ save: true });
    await laptop.sync.round({ save: true });

    // Each looks at its own file and lists (105); one saves (50), the other downloads (200).
    expect(await laptop.content()).toContain("Hello");
    const writes = server.requests.filter((r) => r.method === "POST" || r.method === "PATCH");
    expect(writes.length).toBeGreaterThan(0);
    expect(server.units).toBeLessThan(800);
  });

  it("lists the whole folder once, then asks only what changed", async () => {
    const server = await driveServer({ pageSize: 3 });
    servers.push(server);
    const mine = connect(server);
    const yours = connect(server);
    for (let i = 0; i < 7; i++) await yours.write(`many/file-${i}`, new Uint8Array([i]));
    expect((await mine.list("many/")).length).toBe(7);

    await yours.write("many/file-7", new Uint8Array([7]));
    await yours.write("many/file-0", new Uint8Array([9]));
    await yours.delete("many/file-1");
    server.requests.length = 0;
    const seen = await mine.list("many/");
    expect(seen.map((e) => e.path).sort()).toEqual(
      ["0", "2", "3", "4", "5", "6", "7"].map((n) => `many/file-${n}`),
    );
    const again = await mine.read("many/file-0");
    expect(again && again !== "same" && [...again.bytes]).toEqual([9]);
    expect(server.callsTo("%27appDataFolder%27%20in%20parents")).toBe(0);
    expect(server.callsTo("/changes?")).toBe(1);
  });

  it("takes in a change feed that is longer than one page", async () => {
    const server = await driveServer({ pageSize: 3 });
    servers.push(server);
    const mine = connect(server);
    const yours = connect(server);
    for (let i = 0; i < 4; i++) await yours.write(`many/file-${i}`, new Uint8Array([i]));
    await mine.list("many/");
    for (let i = 4; i < 12; i++) await yours.write(`many/file-${i}`, new Uint8Array([i]));
    await yours.delete("many/file-0");
    server.requests.length = 0;
    const seen = await mine.list("many/");
    expect(seen.map((e) => e.path).sort()).toEqual(
      Array.from({ length: 11 }, (_, n) => `many/file-${n + 1}`).sort(),
    );
    expect(server.callsTo("/changes?")).toBeGreaterThanOrEqual(3);
  });

  it("reads a changed file in one call and a new file without looking it up first", async () => {
    const server = await driveServer();
    servers.push(server);
    const mine = connect(server);
    const yours = connect(server);
    const first = await yours.write("a/x", new Uint8Array([1]));
    await mine.list("a/");
    await yours.write("a/x", new Uint8Array([2]));
    await mine.list("a/");

    server.requests.length = 0;
    const got = await mine.read("a/x", first.tag);
    expect(got && got !== "same" && [...got.bytes]).toEqual([2]);
    expect(server.requests.length).toBe(1);

    server.requests.length = 0;
    await mine.write("a/new", new Uint8Array([3]));
    expect(server.requests.map((r) => r.method)).toEqual(["POST"]);
  });

  it("handles server offline and silent timeouts", async () => {
    const server = await driveServer();
    servers.push(server);
    const storage = connect(server, { quiet: 50 });
    server.faults.silent = 1;
    await expect(storage.read("a")).rejects.toMatchObject({ code: "offline" });
    await server.close();
    await expect(storage.read("a")).rejects.toMatchObject({ code: "offline" });
  });

  it("sends nothing readable to Drive", async () => {
    const server = await driveServer();
    servers.push(server);
    const phone = await notesDevice("phone", connect(server), await newCode());
    await phone.run(
      "INSERT INTO notes (id, title, updatedAt) VALUES ('secret', 'The lantern by the pier', 1)",
    );
    await phone.sync.round({ save: true });
    const sent = server.requests
      .map((r) => r.url + Buffer.from(r.body).toString("latin1"))
      .join("");
    expect(sent).not.toContain("lantern");
    expect(sent).not.toContain("secret");
  });

  for (const fault of ["old", "cut", "rateLimit403"] as const) {
    it(`keeps two devices in step when Drive is sometimes ${fault}`, async () => {
      let state = 11;
      const random = () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
      };
      const server = await driveServer({ random, pageSize: 4 });
      servers.push(server);
      const code = await newCode();
      const phone = await notesDevice("phone", connect(server), code);
      const laptop = await notesDevice("laptop", connect(server), code);
      const settle = async (rounds = 80) => {
        for (let i = 0; i < rounds; i++) {
          await phone.sync.round({ save: true });
          await laptop.sync.round({ save: true });
          if (i > 2 && (await phone.content()) === (await laptop.content())) return;
        }
      };
      await settle();
      if (fault === "rateLimit403") server.driveFaults.rateLimit403 = 0.2;
      else server.faults[fault] = 0.15;
      for (let i = 0; i < 6; i++) {
        const writer = i % 2 ? phone : laptop;
        await writer.run(
          "INSERT INTO notes (id, title, updatedAt) VALUES (?, ?, ?)",
          `n-${i}`,
          `Note ${i}`,
          i + 1,
        );
        await phone.sync.round({ save: true });
        await laptop.sync.round({ save: true });
      }
      server.driveFaults.rateLimit403 = 0;
      server.faults.old = 0;
      server.faults.cut = 0;
      await settle();
      expect(await laptop.content()).toBe(await phone.content());
      expect(await laptop.content()).toContain("Note 5");
    });
  }

  it("costs one save and one check when the relay carries the change", async () => {
    const server = await driveServer();
    servers.push(server);
    const relay = pretendRelay();
    const code = await newCode("relay.example");
    const clock = { time: 1_000_000 };
    const timers = new Set<{ at: number; run: () => void }>();
    const setTimer = (ms: number, run: () => void) => {
      const entry = { at: clock.time + ms, run };
      timers.add(entry);
      return () => {
        timers.delete(entry);
      };
    };
    const devices: NotesDevice[] = [];
    const pump = async () => {
      for (let i = 0; i < 500; i++) {
        await Promise.all(devices.map((d) => d.sync.settled()));
        if (relay.deliver()) continue;
        let fired = false;
        for (const entry of [...timers]) {
          if (entry.at <= clock.time) {
            timers.delete(entry);
            entry.run();
            fired = true;
          }
        }
        if (!fired) return;
      }
    };
    const phone = await notesDevice("phone", connect(server), code, clock, {
      setTimer,
      pollEvery: 30_000,
      socket: (url) => relay.socket(url),
    });
    devices.push(phone);
    await phone.sync.round({ save: true });
    const laptop = await notesDevice("laptop", connect(server), code, clock, {
      setTimer,
      pollEvery: 30_000,
      socket: (url) => relay.socket(url),
    });
    devices.push(laptop);
    await laptop.sync.round({ save: true });
    await phone.sync.round();
    await pump();
    await pump();

    // One reply while both devices are online: saved, then sent. Nobody downloads it.
    server.resetUnits();
    const beforeWrites = server.requests.filter(
      (r) => r.method === "POST" || r.method === "PATCH",
    ).length;
    const beforeDownloads = server.requests.filter((r) => r.url.includes("alt=media")).length;
    clock.time += 1000;
    await phone.run(
      "INSERT INTO notes (id, title, updatedAt) VALUES ('r1', 'Via relay', ?)",
      clock.time,
    );
    phone.sync.changed();
    clock.time += 1000;
    await pump();
    expect(await laptop.content()).toContain("Via relay");
    const afterWrites = server.requests.filter(
      (r) => r.method === "POST" || r.method === "PATCH",
    ).length;
    expect(afterWrites).toBe(beforeWrites + 1);
    const afterDownloads = server.requests.filter((r) => r.url.includes("alt=media")).length;
    expect(afterDownloads).toBe(beforeDownloads);
    expect(server.units).toBe(55);
    await phone.sync.close();
    await laptop.sync.close();
  });

  it("downloads a changed file once, not on every look until the next listing", async () => {
    const server = await driveServer();
    servers.push(server);
    const writer = connect(server);
    const reader = connect(server);
    await writer.write("a/recent", new Uint8Array([1]));
    const [first] = await reader.list("a/");
    await writer.write("a/recent", new Uint8Array([2]));
    const found = await reader.read("a/recent", first?.tag);
    if (!found || found === "same") throw new Error("The change wasn't read");
    expect([...found.bytes]).toEqual([2]);
    server.resetUnits();
    expect(await reader.read("a/recent", found.tag)).toBe("same");
    expect(server.units).toBe(5);
  });

  /** Two devices without a relay, on a clock the test moves. */
  async function pairOnClock() {
    const server = await driveServer();
    servers.push(server);
    const clock = { time: 1_000_000 };
    const code = await newCode("");
    const timers = new Set<{ at: number; run: () => void }>();
    const options = {
      pollEvery: 45_000,
      setTimer(ms: number, run: () => void) {
        const timer = { at: clock.time + ms, run };
        timers.add(timer);
        return () => timers.delete(timer);
      },
    };
    const phone = await notesDevice("phone", connect(server), code, clock, options);
    const laptop = await notesDevice("laptop", connect(server), code, clock, options);
    const wait = async (ms: number) => {
      const end = clock.time + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) break;
        timers.delete(next);
        clock.time = Math.max(clock.time, next.at);
        next.run();
        await phone.sync.settled();
        await laptop.sync.settled();
      }
      clock.time = end;
    };
    for (const device of [phone, laptop, phone, laptop]) await device.sync.round({ save: true });
    await wait(20 * 60_000);
    return { server, clock, phone, laptop, wait, timers };
  }

  it("asks only for the other device's file between full listings", async () => {
    const { server, wait } = await pairOnClock();
    server.resetUnits();
    await wait(60 * 60_000);
    // Each device: 80 looks at 5 units, and a full listing every ten minutes at 100 and its own file.
    expect(server.units).toBeLessThan(2 * (80 * 5 + 7 * 110));
  });

  it("saves first after a refusal, without listing everything again", async () => {
    const { server, clock, phone, laptop, wait, timers } = await pairOnClock();
    await laptop.sync.close();
    // Just after a look, so that the next one isn't due yet.
    await wait(45_000);
    const due = Math.min(...[...timers].map((timer) => timer.at));
    await wait(due - clock.time);
    server.driveFaults.rateLimit429 = 1;
    await phone.run("INSERT INTO folders VALUES ('f', 'Pine', 1)");
    phone.sync.changed();
    await wait(3_000);
    expect(phone.sync.status()).toMatchObject({ state: "problem", reason: "busy" });
    server.driveFaults.rateLimit429 = 0;
    server.resetUnits();
    // Writing more is no reason to ask a busy service sooner.
    phone.sync.changed();
    await wait(3_000);
    expect(server.units).toBe(0);
    await wait(30_000);
    expect(phone.sync.status().state).toBe("ready");
    expect(server.units).toBe(55);
  });
});

function iOf(path: string): number {
  return Number(path.split("-").at(-1) ?? 0);
}
