/** The loop: pack, read the others, apply, save. One round runs at a time. */
import { applyHeld, clearOld } from "./apply.js";
import {
  type Connected,
  type Context,
  type Files,
  readState,
  type State,
  saveState,
} from "./context.js";
import type { Database } from "./database.js";
import { downloadFiles } from "./files.js";
import { canTidy, hasNews, LIMITS, type Limits, newsOf, save, tidy } from "./folder.js";
import { paths, type Recent } from "./format.js";
import { type Keys, NewerFormatError } from "./keys.js";
import type { FileTable, SyncKind } from "./kinds.js";
import { packPending } from "./pack.js";
import { answerQuestion, type Question, questions } from "./questions.js";
import { checkMoved, open, RESTING_AFTER, readOthers, type Tags } from "./read.js";
import { install, isInstalled, markAll, uninstall } from "./recording.js";
import type { Choice } from "./settle.js";
import { MovedError, StorageError, type StorageErrorCode, type SyncStorage } from "./storage.js";
import { fingerprints, Schema } from "./tables.js";

/** The longest a change waits to be saved, on a service with a shared limit. */
export const SAVE_WITHIN = 10 * 60 * 1000;
const FIRST_RETRY = 5_000;
const LAST_RETRY = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
/** Writes come in bursts, so a round waits for the burst to end. */
const AFTER_A_WRITE = 2_000;

export type Reason =
  | StorageErrorCode
  /** Another device runs a newer version. */
  | "newer"
  /** An older copy of this database is running: join again. */
  | "copy"
  /** Something that arrived couldn't be written here. */
  | "apply"
  /** A device was removed, or the code changed: type the new one. */
  | "moved";

export type Status = {
  state: "off" | "ready" | "loading" | "paused" | "problem";
  reason?: Reason;
  message?: string;
  /** Something is still to be saved. */
  isWaiting: boolean;
  savedAt: number | null;
  /** How many questions wait for an answer here. */
  questions?: number;
};

export type Device = {
  id: string;
  name: string;
  isAllowed: boolean;
  isRemoved: boolean;
  lastSeenAt: number;
};

export type SyncOptions = {
  database: Database;
  files: Files;
  kinds: readonly SyncKind[];
  fileTable: FileTable;
  now?(): number;
  /** Returns how to cancel it. */
  setTimer?(ms: number, run: () => void): () => void;
  limits?: Limits;
  /** Without a relay, how often to look for news. */
  pollEvery?: number;
  /** Rows of these items changed here, or their files arrived. */
  onChange?(items: string[]): void;
  onStatus?(status: Status): void;
};

export type Sync = {
  isSetUp(): Promise<boolean>;
  /** Starts recording. Everything already there counts as new. */
  setUp(name: string): Promise<void>;
  /** Brings recording up to date with the descriptions, before the app writes anything. */
  resume(): Promise<void>;
  connect(storage: SyncStorage, keys: Keys): void;
  disconnect(): void;
  /** `save` also saves what could still wait: for "Sync now" and for leaving the app. */
  round(options?: { save?: boolean }): Promise<Status>;
  /** The app wrote something. */
  changed(): void;
  status(): Status;
  /** What this device is called. Null when sync isn't set up. */
  name(): Promise<string | null>;
  devices(): Promise<Device[]>;
  allow(deviceId: string): Promise<Status>;
  questions(): Promise<Question[]>;
  answer(item: string, choice: Choice, revision: string): Promise<Status>;
  /**
   * Stops listening to a device and empties the storage space. Connect again with a new code
   * afterwards; the other devices are told to type it.
   */
  removeDevice(deviceId: string): Promise<void>;
  /** Forgets everything about sync on this device. */
  leave(): Promise<void>;
  /** Files to keep although no row of the app may point at them. */
  neededFiles(): Promise<string[]>;
  close(): Promise<void>;
};

const OFF: Status = { state: "off", isWaiting: false, savedAt: null };

export function createSync(options: SyncOptions): Sync {
  const { database } = options;
  const limits = options.limits ?? LIMITS;
  const context: Context = {
    database,
    files: options.files,
    schema: new Schema(options.kinds, options.fileTable),
    now: options.now ?? (() => Date.now()),
  };
  const setTimer =
    options.setTimer ??
    ((ms: number, run: () => void) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    });
  const tags: Tags = new Map();
  let connected: Connected | null = null;
  let status: Status = OFF;
  let running: Promise<unknown> = Promise.resolve();
  let cancel: (() => void) | null = null;
  let due = 0;
  let retry = 0;
  let ownTag: string | undefined;
  let isForced = false;

  const stopTimer = () => {
    cancel?.();
    cancel = null;
  };

  /** Runs a round after `ms`, unless one is due sooner. */
  const schedule = (ms: number) => {
    const at = context.now() + ms;
    if (cancel && due <= at) return;
    stopTimer();
    due = at;
    cancel = setTimer(ms, () => {
      cancel = null;
      // Failures are reported through the status.
      round().catch(() => {});
    });
  };

  const report = (next: Status) => {
    const isNews = JSON.stringify(next) !== JSON.stringify(status);
    status = next;
    if (isNews) options.onStatus?.(next);
    return next;
  };

  /**
   * What became of this device's folder: an older copy of the database may have taken it over,
   * and someone may have emptied it.
   */
  async function ownFolder(on: Connected, state: State): Promise<"mine" | "overtaken" | "gone"> {
    const path = paths(await on.keys.space()).recent(state.deviceId);
    const found = await open<Recent>(on, path, ownTag);
    if (found === "same") return "mine";
    if (!found) {
      if (state.folder.savedAt === null) return "mine";
      const folder = path.slice(0, -"recent".length);
      return (await on.storage.list(folder)).length === 0 ? "gone" : "mine";
    }
    const ahead = found.value.lastChange > state.lastChange || found.value.seq > state.folder.seq;
    if (!ahead) ownTag = found.tag;
    return ahead ? "overtaken" : "mine";
  }

  /**
   * Starts the folder again where there is none: after a new code, another service or an emptied
   * one. Everything this device has is published.
   */
  async function publishAll(on: Connected, state: State, space: string): Promise<void> {
    // Counts as news of its own, so a device that had read everything reads the new base. Saved
    // before anything is written: storage must never be ahead of the database.
    const seq = state.folder.seq + 1;
    state.folder = { ...state.folder, seq, isRepublishing: true };
    await database.batch([saveState(state)]);
    state.folder = {
      ...state.folder,
      isRepublishing: false,
      loggedSeq: seq,
      logs: [],
      base: null,
      garbage: [],
      published: { seq: 0, news: "" },
      space,
      covers: {},
    };
    tags.clear();
    ownTag = undefined;
    await database.batch([
      { sql: "UPDATE knapsync_files SET isUploaded = 0 WHERE isWanted = 0" },
      { sql: "UPDATE knapsync_devices SET readSeq = 0" },
    ]);
    // The new state is saved only with the files in place, so a failure starts over.
    ownTag = await tidy(on, state);
  }

  /** Waiting is only safe when every device in use already has the newest change. */
  async function mustSaveNow(on: Connected, state: State): Promise<boolean> {
    if (!on.storage.sharedLimit) return true;
    if (state.folder.seq <= state.folder.published.seq) return false;
    const devices = await database.query(
      "SELECT seenJson, lastSeenAt FROM knapsync_devices WHERE isAllowed > 0 AND isRemoved = 0",
    );
    return devices.some((device) => {
      if (context.now() - Number(device.lastSeenAt) > RESTING_AFTER) return false;
      const seen = JSON.parse(String(device.seenJson)) as Record<string, number>;
      return (seen[state.deviceId] ?? 0) < state.lastChange;
    });
  }

  async function step(on: Connected, isAsked: boolean): Promise<Status> {
    let state = await readState(database);
    if (!state) return report(OFF);
    const space = await on.keys.space();
    const own = await ownFolder(on, state);
    if (own === "overtaken") {
      const { savedAt } = state.folder;
      return report({ state: "paused", reason: "copy", isWaiting: true, savedAt });
    }
    // Looked at before anything is written again: a removed device can read the old space.
    if (own === "gone") await checkMoved(on);
    const now = context.now();
    if (now - state.folder.openedAt >= DAY) {
      state.folder.openedAt = now;
      await database.batch([saveState(state)]);
    }
    await packPending(on);
    state = (await readState(database)) as State;
    const isElsewhere = state.folder.space !== "" && state.folder.space !== space;
    if (isElsewhere || own === "gone" || state.folder.isRepublishing) {
      await publishAll(on, state, space);
    }
    state.folder.space = space;
    await database.batch([saveState(state)]);
    const { isUrgent } = await readOthers(on, state, tags);
    const applied = await applyHeld(on, state);
    const downloaded = await downloadFiles(on);
    await clearOld(on);
    if (applied.items.length > 0 || downloaded > 0) options.onChange?.(applied.items);

    state = (await readState(database)) as State;
    state.folder.isFirstRound = false;
    const isNews = hasNews(state, await newsOf(on, state));
    if (isNews) state.folder.dirtySince ??= context.now();
    await database.batch([saveState(state)]);

    const waited = context.now() - (state.folder.dirtySince ?? context.now());
    const isDue =
      isNews && (isAsked || isUrgent || waited >= SAVE_WITHIN || (await mustSaveNow(on, state)));
    if (await canTidy(on, state, limits)) ownTag = await tidy(on, state);
    else if (isDue) ownTag = await save(on, state, limits);
    else if (isNews) schedule(SAVE_WITHIN - waited);

    const isWaiting = isNews && !isDue && state.folder.dirtySince !== null;
    const open = (await questions(on)).filter((one) => one.canAnswer).length;
    const base = { isWaiting, savedAt: state.folder.savedAt, questions: open };
    if (applied.error !== undefined) {
      const message =
        applied.error instanceof Error ? applied.error.message : String(applied.error);
      return report({ ...base, state: "problem", reason: "apply", message });
    }
    const [left] = await database.query(
      "SELECT EXISTS(SELECT 1 FROM knapsync_files WHERE isWanted = 1) AS n",
    );
    return report({ ...base, state: Number(left?.n) > 0 ? "loading" : "ready" });
  }

  async function attempt(isAsked: boolean): Promise<Status> {
    const on = connected;
    if (!on || !(await isInstalled(database))) return report(OFF);
    // A refused password or a problem only a person can solve is never retried by itself.
    if (status.state === "paused" && !isAsked) return status;
    try {
      const result = await step(on, isAsked);
      retry = 0;
      if (options.pollEvery && result.state !== "paused") schedule(options.pollEvery);
      return result;
    } catch (error) {
      const base = { isWaiting: true, savedAt: status.savedAt };
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof NewerFormatError) {
        return report({ ...base, state: "paused", reason: "newer", message });
      }
      if (error instanceof MovedError) {
        return report({ ...base, state: "paused", reason: "moved", message });
      }
      const reason = error instanceof StorageError ? error.code : "other";
      if (reason === "denied") return report({ ...base, state: "paused", reason, message });
      retry = Math.min(retry ? retry * 2 : FIRST_RETRY, LAST_RETRY);
      schedule(retry);
      const failed = report({ ...base, state: "problem", reason, message });
      // Anything else is a fault in the app or here, and the caller must hear of it.
      if (!(error instanceof StorageError)) throw error;
      return failed;
    }
  }

  /** Runs `work` while no round is running. */
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const done = running.catch(() => {}).then(work);
    running = done;
    return done;
  }

  function round({ save: isAsked = false }: { save?: boolean } = {}): Promise<Status> {
    isForced ||= isAsked;
    const next = running
      .catch(() => {})
      .then(() => {
        const force = isForced;
        isForced = false;
        return attempt(force);
      });
    running = next;
    return next;
  }

  const disconnect = () => {
    stopTimer();
    connected = null;
    tags.clear();
    ownTag = undefined;
    retry = 0;
    report(OFF);
  };

  return {
    isSetUp: () => isInstalled(database),
    async setUp(name) {
      await install(database, options.kinds);
      await database.batch([
        {
          sql: "UPDATE knapsync_state SET deviceId = ?, name = ? WHERE deviceId IS NULL",
          params: [crypto.randomUUID(), name],
        },
        ...markAll(options.kinds),
      ]);
    },
    async resume() {
      if (await isInstalled(database)) await install(database, options.kinds);
    },
    connect(storage, keys) {
      disconnect();
      connected = { ...context, storage, keys };
      report({ state: "ready", isWaiting: false, savedAt: null });
    },
    disconnect,
    round,
    changed() {
      if (connected) schedule(AFTER_A_WRITE);
    },
    status: () => status,
    async name() {
      return (await isInstalled(database)) ? ((await readState(database))?.name ?? null) : null;
    },
    async devices() {
      if (!(await isInstalled(database))) return [];
      const rows = await database.query(
        "SELECT id, name, isAllowed, isRemoved, lastSeenAt FROM knapsync_devices ORDER BY id",
      );
      return rows.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        isAllowed: row.isAllowed !== 0,
        isRemoved: row.isRemoved === 1,
        lastSeenAt: Number(row.lastSeenAt),
      }));
    },
    async allow(deviceId) {
      await database.batch([
        { sql: "UPDATE knapsync_devices SET isAllowed = 1 WHERE id = ?", params: [deviceId] },
      ]);
      return round({ save: true });
    },
    async questions() {
      const on = connected;
      if (!on || !(await isInstalled(database))) return [];
      return exclusive(async () => {
        await packPending(on);
        return questions(on);
      });
    },
    async answer(item, choice, revision) {
      const on = connected;
      if (!on) return status;
      await exclusive(() => answerQuestion(on, item, choice, revision));
      return round({ save: true });
    },
    async removeDevice(deviceId) {
      const on = connected;
      if (!on) throw new Error("Sync isn't connected");
      await exclusive(async () => {
        await database.batch([
          { sql: "UPDATE knapsync_devices SET isRemoved = 1 WHERE id = ?", params: [deviceId] },
        ]);
        const space = await on.keys.space();
        for (const { path } of await on.storage.list(`${space}/`)) await on.storage.delete(path);
        const { moved } = paths(space);
        await on.storage.write(moved, await on.keys.seal(moved, new TextEncoder().encode("{}")));
      });
      disconnect();
    },
    async leave() {
      disconnect();
      await running.catch(() => {});
      if (await isInstalled(database)) await uninstall(database);
    },
    async neededFiles() {
      if (!(await isInstalled(database))) return [];
      const rows = await database.query(
        `SELECT beforeValue AS v FROM knapsync_before WHERE beforeValue IS NOT NULL
         UNION ALL SELECT asideJson FROM knapsync_items WHERE asideJson <> '[]'
         UNION ALL SELECT entryJson FROM knapsync_held
         UNION ALL SELECT hash FROM knapsync_files WHERE isWanted = 1`,
      );
      return [...fingerprints(rows.map((row) => row.v))];
    },
    async close() {
      stopTimer();
      connected = null;
      await running.catch(() => {});
    },
  };
}
