import { afterEach, describe, expect, it } from "vitest";
import { newCode, StorageError, type SyncStorage } from "../src/index.js";
import { bucketUrl, s3Storage, signedFetch, signS3 } from "../src/storage/s3.js";
import { basicAuth, webdavStorage } from "../src/storage/webdav.js";
import { STORAGE_CHECKS } from "../src/testing.js";
import { type NotesDevice, notesDevice } from "./device.js";
import { s3Server } from "./servers/s3.mjs";
import type { TestServer } from "./servers/serve.mjs";
import { webdavServer } from "./servers/webdav.mjs";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

const plain = (url: string, request: RequestInit) => fetch(url, request);

type Service = {
  name: string;
  start(options?: { random?: () => number }): Promise<{
    server: TestServer;
    connect(more?: { quiet?: number; secret?: string }): SyncStorage;
  }>;
};

const S3: Service = {
  name: "S3",
  async start(options) {
    const server = await s3Server({ ...options, pageSize: 3 });
    servers.push(server);
    const connect = ({ quiet, secret = "test-secret-key" } = {} as never) =>
      s3Storage({
        endpoint: server.url,
        bucket: "test-bucket",
        region: "auto",
        prefix: "sync test/",
        quiet,
        fetch: signedFetch(
          { accessKeyId: "test-access-key", secretAccessKey: secret, region: "auto" },
          plain as never,
        ),
      });
    return { server, connect };
  },
};

const WEBDAV: Service = {
  name: "WebDAV",
  async start(options) {
    const server = await webdavServer(options);
    servers.push(server);
    const connect = ({ quiet, secret = "test-password" } = {} as never) =>
      webdavStorage({
        url: `${server.url}Apps/lazy inn`,
        quiet,
        fetch: basicAuth("ada", secret, plain as never),
      });
    return { server, connect };
  },
};

/** A seeded generator, so a failing run can be repeated. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

const content = async (devices: NotesDevice[]) =>
  Promise.all(devices.map((device) => device.content()));

async function settle(devices: NotesDevice[], rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const device of devices) await device.sync.round({ save: true });
    const [first, ...rest] = await content(devices);
    if (i > 2 && rest.every((other) => other === first)) return;
  }
}

async function write(device: NotesDevice, id: string) {
  await device.run(
    "INSERT INTO notes (id, title, updatedAt) VALUES (?, ?, 1)",
    id,
    "The tavern at the end of the road",
  );
}

for (const service of [S3, WEBDAV]) {
  describe(`${service.name} storage`, () => {
    for (const check of STORAGE_CHECKS) {
      it(check.name, async () => {
        const { connect } = await service.start();
        await check.run(connect());
      });
    }

    it("lists many files in folders", async () => {
      const { connect } = await service.start();
      const storage = connect();
      const paths = Array.from({ length: 11 }, (_, i) => `many/${i % 3}/file-${i}`);
      for (const path of paths) await storage.write(path, new Uint8Array([1]));
      const found = (await storage.list("many/")).map((entry) => entry.path);
      expect(found.sort()).toEqual(paths.sort());
    });

    it("says a wrong password or key was refused", async () => {
      const { connect } = await service.start();
      const wrong = connect({ secret: "not it" });
      await expect(wrong.write("a/b", new Uint8Array([1]))).rejects.toMatchObject({
        code: "denied",
      });
      await expect(wrong.list("a/")).rejects.toBeInstanceOf(StorageError);
    });

    it("says so when the server is busy, gone or silent", async () => {
      const { server, connect } = await service.start();
      const storage = connect({ quiet: 50 });
      server.faults.refused = 1;
      await expect(storage.read("a")).rejects.toMatchObject({ code: "busy" });
      server.faults.refused = 0;
      server.faults.silent = 1;
      await expect(storage.read("a")).rejects.toMatchObject({ code: "offline" });
      await server.close();
      await expect(storage.read("a")).rejects.toMatchObject({ code: "offline" });
    });

    for (const fault of ["old", "cut", "refused"] as const) {
      it(`keeps two devices in step when the server is sometimes ${fault}`, async () => {
        const random = seeded(7);
        const { server, connect } = await service.start({ random });
        const code = await newCode();
        const phone = await notesDevice("phone", connect(), code);
        const laptop = await notesDevice("laptop", connect(), code);
        await settle([phone, laptop]);
        await phone.sync.allow("device-laptop");
        server.faults[fault] = 0.15;
        for (let i = 0; i < 6; i++) {
          await write(i % 2 ? phone : laptop, `note-${i}`);
          await phone.sync.round({ save: true });
          await laptop.sync.round({ save: true });
        }
        server.faults[fault] = 0;
        await settle([phone, laptop]);
        const [first, second] = await content([phone, laptop]);
        expect(second).toBe(first);
        expect(first).toContain("note-5");
      });
    }

    it("sends nothing readable", async () => {
      const { server, connect } = await service.start();
      const phone = await notesDevice("phone", connect(), await newCode());
      await write(phone, "secret-note");
      await phone.sync.round({ save: true });
      const sent = server.requests.map((r) => r.url + Buffer.from(r.body).toString("latin1"));
      expect(sent.join("")).not.toContain("tavern");
      expect(sent.join("")).not.toContain("secret-note");
    });
  });
}

describe("signing", () => {
  const keys = {
    accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    region: "us-east-1",
  };
  const host = "https://examplebucket.s3.amazonaws.com";
  const date = new Date("2013-05-24T00:00:00Z");
  const signature = async (request: Parameters<typeof signS3>[0]) =>
    (await signS3(request, keys, date)).authorization?.split("Signature=")[1];

  // Amazon's published examples.
  it("gives the same signatures as Amazon's examples", async () => {
    expect(
      await signature({
        method: "GET",
        url: `${host}/test.txt`,
        headers: { range: "bytes=0-9" },
      }),
    ).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    expect(
      await signature({
        method: "PUT",
        url: `${host}/test%24file.text`,
        headers: {
          date: "Fri, 24 May 2013 00:00:00 GMT",
          "x-amz-storage-class": "REDUCED_REDUNDANCY",
        },
        body: new TextEncoder().encode("Welcome to Amazon S3."),
      }),
    ).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
    expect(await signature({ method: "GET", url: `${host}/?lifecycle=` })).toBe(
      "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
    );
    expect(await signature({ method: "GET", url: `${host}/?max-keys=2&prefix=J` })).toBe(
      "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });

  it("puts the bucket where the service wants it", () => {
    expect(bucketUrl("https://s3.eu-west-1.amazonaws.com", "stories")).toBe(
      "https://stories.s3.eu-west-1.amazonaws.com/",
    );
    expect(bucketUrl("https://account.r2.cloudflarestorage.com", "stories")).toBe(
      "https://account.r2.cloudflarestorage.com/stories/",
    );
    expect(bucketUrl("https://stories.s3.example.com/", "stories")).toBe(
      "https://stories.s3.example.com/",
    );
  });
});
