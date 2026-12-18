/** A storage in memory that misbehaves on demand, and the checks every adapter must pass. */
import { StorageError, type SyncStorage } from "./storage.js";

/** For each kind of misbehaviour, how often it happens, from 0 to 1. */
export type Faults = {
  /** An older copy of a file, or a list without the newest files. */
  old?: number;
  /** A write that stops half way. */
  cut?: number;
  /** A file that seems not to be there. */
  missing?: number;
  /** A refused request. */
  refused?: number;
};

export type PretendStorage = SyncStorage & {
  faults: Faults;
  /** Every file as it is now. */
  files: Map<string, Uint8Array>;
  /** Everything that was ever sent, to search for readable text. */
  received: Uint8Array[];
  writes: number;
  /** After this many writes nothing gets through, as when the app is closed. */
  stopAfter: number | null;
};

export function pretendStorage({
  random = Math.random,
  sharedLimit = false,
}: {
  random?: () => number;
  sharedLimit?: boolean;
} = {}): PretendStorage {
  const previous = new Map<string, { bytes: Uint8Array; tag: string }>();
  const tags = new Map<string, string>();
  let version = 0;
  const happens = (rate = 0) => rate > 0 && random() < rate;
  const open = () => {
    if (storage.stopAfter !== null && storage.writes >= storage.stopAfter) {
      throw new StorageError("offline", "The app was closed");
    }
    if (happens(storage.faults.refused)) throw new StorageError("busy", "Too many requests");
  };
  const storage: PretendStorage = {
    sharedLimit,
    faults: {},
    files: new Map(),
    received: [],
    writes: 0,
    stopAfter: null,
    async list(folder) {
      open();
      return [...storage.files]
        .filter(([path]) => path.startsWith(folder))
        .filter(() => !happens(storage.faults.old))
        .map(([path, bytes]) => ({ path, size: bytes.length, tag: tags.get(path) }));
    },
    async read(path, tag) {
      open();
      const bytes = storage.files.get(path);
      if (!bytes || happens(storage.faults.missing)) return null;
      const before = previous.get(path);
      if (before && happens(storage.faults.old)) {
        return before.tag === tag ? "same" : { bytes: before.bytes.slice(), tag: before.tag };
      }
      const current = tags.get(path) as string;
      return current === tag ? "same" : { bytes: bytes.slice(), tag: current };
    },
    async write(path, bytes) {
      open();
      storage.writes += 1;
      storage.received.push(bytes.slice());
      const before = storage.files.get(path);
      if (before) previous.set(path, { bytes: before, tag: tags.get(path) as string });
      const tag = String(++version);
      tags.set(path, tag);
      if (happens(storage.faults.cut)) {
        storage.files.set(path, bytes.slice(0, bytes.length >> 1));
        throw new StorageError("offline", "The connection was lost");
      }
      storage.files.set(path, bytes.slice());
      return { tag };
    },
    async delete(path) {
      open();
      storage.files.delete(path);
      tags.delete(path);
    },
  };
  return storage;
}

export type StorageCheck = { name: string; run(storage: SyncStorage): Promise<void> };

function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(what);
}

const bytes = (...values: number[]) => new Uint8Array(values);

async function content(storage: SyncStorage, path: string): Promise<string | null> {
  const found = await storage.read(path);
  return found === null || found === "same" ? null : found.bytes.join();
}

/** Run each against an empty storage. */
export const STORAGE_CHECKS: readonly StorageCheck[] = [
  {
    name: "a file that isn't there reads as null",
    async run(storage) {
      expect((await storage.read("check/none")) === null, "expected null");
      expect((await storage.list("check/")).length === 0, "expected an empty list");
    },
  },
  {
    name: "what is written is read back, byte for byte",
    async run(storage) {
      const all = Uint8Array.from({ length: 256 }, (_, i) => i);
      await storage.write("check/a/all", all);
      expect((await content(storage, "check/a/all")) === all.join(), "the bytes changed");
    },
  },
  {
    name: "writing again replaces the file",
    async run(storage) {
      await storage.write("check/b", bytes(1, 2, 3));
      await storage.write("check/b", bytes(4));
      expect((await content(storage, "check/b")) === "4", "the old content is still there");
    },
  },
  {
    name: "a list holds every file under the folder and nothing else",
    async run(storage) {
      for (const path of ["check/c/one", "check/c/deep/two", "check/cc/three", "check/four"]) {
        await storage.write(path, bytes(1, 2));
      }
      const found = (await storage.list("check/c/")).sort((a, b) => (a.path < b.path ? -1 : 1));
      expect(
        found.map((entry) => entry.path).join() === "check/c/deep/two,check/c/one",
        `listed ${found.map((entry) => entry.path).join()}`,
      );
      expect(
        found.every((entry) => entry.size === 2),
        "the sizes are wrong",
      );
    },
  },
  {
    name: "a read with the current tag answers same, and not after a change",
    async run(storage) {
      await storage.write("check/d", bytes(1));
      const first = await storage.read("check/d");
      if (first === null || first === "same" || first.tag === undefined) return;
      expect((await storage.read("check/d", first.tag)) === "same", "expected same");
      await storage.write("check/d", bytes(2, 3));
      expect((await storage.read("check/d", first.tag)) !== "same", "the change was missed");
    },
  },
  {
    name: "a deleted file is gone, and deleting it again is fine",
    async run(storage) {
      await storage.write("check/e", bytes(1));
      await storage.delete("check/e");
      await storage.delete("check/e");
      expect((await storage.read("check/e")) === null, "still there");
    },
  },
];
