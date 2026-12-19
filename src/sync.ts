/** The loop: pack, read the others, apply, save. One round runs at a time. */
import { applyHeld, clearOld } from "./apply.js";
import {
  type Activity,
  type Connected,
  type Context,
  type Files,
  type Fill,
  newFill,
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
import type { SetTimer, Socket } from "./relay/client.js";
import { createLive } from "./relay/live.js";
import type { Choice } from "./settle.js";
import { MovedError, StorageError, type StorageErrorCode, type SyncStorage } from "./storage.js";
import { fingerprints, Schema } from "./tables.js";

/** The longest a change waits to be saved, on a service with a shared limit. */
export const SAVE_WITHIN = 10 * 60 * 1000;
/** How long the devices in a relay room have to say they have a change, before it is saved. */
export const CONFIRM_WITHIN = 10_000;
/** How often storage is looked at while a relay brings the news. */
const LOOK_WITH_RELAY = 5 * 60 * 1000;
const FIRST_RETRY = 5_000;
const LAST_RETRY = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const utf8 = new TextEncoder();
/** Writes come in bursts, so a round waits for the burst to end. */
const AFTER_A_WRITE = 2_000;
/** Files removed together when a device is removed. */
const DELETE_AT_ONCE = 6;
/** Someone is waiting on the other side of a relay, so the wait is shorter. */
const AFTER_A_WRITE_HEARD = 300;

export type Reason =
  | StorageErrorCode
  /** Another device runs a newer version. */
  | "newer"
  /** An older copy of this database is running: join again. */
  | "copy"
  /** Something that arrived couldn't be written here. */
  | "apply"
  /** A device was removed, or the code changed: type the new one. */
  | "moved"
  /** This device was removed by the others. It can't type the new code. */
  | "removed";

export type Status = {
  state: "off" | "ready" | "loading" | "paused" | "problem";
  reason?: Reason;
  message?: string;
  /** Something is still to be saved. */
  isWaiting: boolean;
  savedAt: number | null;
  /** How many questions wait for an answer here. */
  questions?: number;
  /** The relay, when the sync code names one and another device is set up. */
  relay?: "connected" | "old" | "unreachable";
  /** This device hasn't finished its first look at the storage, so it may not hold everything yet. */
  isFirstRound?: boolean;
  /** Devices that have joined and wait to be allowed. Changing it is what tells a screen to look. */
  unallowed?: number;
  /** What a round is doing now, while it runs. */
  activity?: Activity;
  /** A new device being sent everything by another one. */
  fill?: {
    /** No device that can send it is in the room. */
    isWaiting: boolean;
    /** Items, then files. */
    isFiles: boolean;
    done: number;
    total: number;
  };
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
  setTimer?: SetTimer;
  /** How a relay is reached. */
  socket?(url: string): Socket;
  limits?: Limits;
  /** Without a relay, how often to look for news. */
  pollEvery?: number;
  /**
   * Rows of these items changed here, or their files arrived. `replaced` lists the items where
   * another device's choice took the place of a change made here.
   */
  onChange?(items: string[], replaced: string[]): void;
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
  /** Gets everything from storage, when no other device is there to send it. */
  fillFromStorage(): Promise<Status>;
  /**
   * Stays in the relay room although no other device is known yet, so a new device is heard at
   * once. For while the screen that allows devices is open.
   */
  listen(isOn: boolean): void;
  /** Waits for what is under way. */
  settled(): Promise<void>;
  /** Whether this device has yet to finish its first round, as after joining. */
  isFirstRound(): Promise<boolean>;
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
   * afterwards; the other devices are told to type it. With no device, everyone moves on and
   * nobody is removed, as when the passphrase was lost.
   */
  removeDevice(deviceId: string | null): Promise<void>;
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
    progress: (activity) => {
      if (status.state === "ready" || status.state === "loading") report({ ...status, activity });
    },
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
  /** A full round has worked since connecting, so this device's folder is known to be its own. */
  let isChecked = false;
  let unconfirmedSince: number | null = null;
  let isArrivalQueued = false;
  let isListening = false;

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

  const live = createLive({
    socket: options.socket ?? ((url) => new WebSocket(url) as unknown as Socket),
    setTimer,
    onMessage() {
      if (isArrivalQueued) return;
      isArrivalQueued = true;
      running = running
        .catch(() => {})
        .then(() => {
          isArrivalQueued = false;
          return attempt(false, true);
        })
        // Failures are reported through the status.
        .catch(() => {});
    },
    // What was written before this device joined the room is in storage, so look there. It also
    // says whether the devices have moved to another code, which is when someone leaves the room.
    onRoom() {
      isChecked = false;
      schedule(0);
    },
  });

  const report = (next: Status) => {
    if (next.state === "paused") {
      live.disconnect();
      isChecked = false;
    }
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

  /**
   * Waiting is only safe when every device in use already has the newest change. One that is in the
   * relay room is given a moment to say so.
   */
  async function mustSaveNow(on: Connected, state: State): Promise<boolean> {
    if (!on.storage.sharedLimit) return true;
    if (state.folder.seq <= state.folder.published.seq) return false;
    const devices = await database.query(
      "SELECT seenJson, lastSeenAt FROM knapsync_devices WHERE isAllowed > 0 AND isRemoved = 0",
    );
    const inUse = devices.filter((d) => context.now() - Number(d.lastSeenAt) <= RESTING_AFTER);
    const isBehind = inUse.some((device) => {
      const seen = JSON.parse(String(device.seenJson)) as Record<string, number>;
      return (seen[state.deviceId] ?? 0) < state.lastChange;
    });
    if (!isBehind || live.peers() < inUse.length) {
      unconfirmedSince = null;
      return isBehind;
    }
    unconfirmedSince ??= context.now();
    const left = unconfirmedSince + CONFIRM_WITHIN - context.now();
    if (left > 0) schedule(left);
    return left <= 0;
  }

  /**
   * The relay room's name, made from the code and a random file in the storage, so that someone
   * with only the code can't find the room. Looked up again while nobody else is there, in case two
   * devices made the file at the same moment.
   */
  async function roomName(on: Connected, state: State, space: string): Promise<string | null> {
    let value = state.folder.room?.space === space ? state.folder.room.value : undefined;
    if (value === undefined || live.peers() === 0) {
      const { room } = paths(space);
      let found = await open<string>(on, room);
      if (!found) {
        const made = crypto.getRandomValues(new Uint8Array(16)).join(".");
        await on.storage.write(room, await on.keys.seal(room, utf8.encode(JSON.stringify(made))));
        found = await open<string>(on, room);
      }
      if (found && found !== "same") value = found.value;
      if (value === undefined) return null;
      state.folder.room = { space, value };
      await database.batch([saveState(state)]);
    }
    const hash = await crypto.subtle.digest(
      "SHA-256",
      utf8.encode(`${await on.keys.roomId()} ${value}`),
    );
    return [...new Uint8Array(hash, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  /** Joins the relay room when there is someone to talk to. */
  async function join(on: Connected, state: State, address: string): Promise<void> {
    const [other] = await database.query(
      "SELECT 1 AS x FROM knapsync_devices WHERE isRemoved = 0 LIMIT 1",
    );
    if (!address || !(other || state.folder.fill || isListening)) return live.disconnect();
    const room = await roomName(on, state, await on.keys.space());
    // Turned off or changed while this round was looking.
    if (room && connected === on) live.connect(address, room);
  }

  /**
   * `isArrival`: only what the relay brought is dealt with. Storage isn't looked at, so this is
   * only done once a full round has been.
   */
  async function step(on: Connected, isAsked: boolean, isArrival: boolean): Promise<Status> {
    let state = await readState(database);
    if (!state) return report(OFF);
    const space = await on.keys.space();
    const address = await on.keys.relay();
    let own: "mine" | "gone" = "mine";
    if (!isArrival) {
      on.progress?.({ step: "storage" });
      const found = await ownFolder(on, state);
      if (found === "overtaken") {
        const { savedAt } = state.folder;
        return report({ state: "paused", reason: "copy", isWaiting: true, savedAt });
      }
      own = found;
      // Looked at before anything is written again: a removed device can read the old space.
      if (own === "gone") await checkMoved(on, state.deviceId);
    }
    const now = context.now();
    if (now - state.folder.openedAt >= DAY) {
      state.folder.openedAt = now;
      await database.batch([saveState(state)]);
    }
    await packPending(on);
    state = (await readState(database)) as State;
    let isUrgent = false;
    if (!isArrival) {
      const isElsewhere = state.folder.space !== "" && state.folder.space !== space;
      if (isElsewhere || own === "gone" || state.folder.isRepublishing) {
        await publishAll(on, state, space);
      }
      state.folder.space = space;
      // A new device with a relay is filled by another one, not from storage.
      if (address && state.folder.isFirstRound && !state.folder.fill) {
        const found = await on.storage.list(paths(space).devices);
        const own = paths(space).recent(state.deviceId);
        if (found.some((entry) => entry.path !== own && entry.path.endsWith("/recent"))) {
          state.folder.fill = newFill();
        }
      }
      await database.batch([saveState(state)]);
      ({ isUrgent } = await readOthers(on, state, tags, state.folder.fill?.hasItems === false));
      // Joining starts another round, so nothing falls between storage and the room.
      await join(on, state, address);
      isChecked = true;
    }
    const taken = await live.take(on);
    isUrgent ||= taken.isUrgent;
    state = (await readState(database)) as State;
    const { fill } = state.folder;
    const isAwaited = fill !== null && fill !== undefined && !fill.hasItems;
    const applied = isAwaited ? { items: [], replaced: [] } : await applyHeld(on, state);
    const downloaded = fill ? 0 : await downloadFiles(on);
    await clearOld(on);
    await live.ask(on, state);
    const hasFiles = downloaded > 0 || taken.hasFiles;
    if (applied.items.length > 0) options.onChange?.(applied.items, applied.replaced);
    // Told apart, so that whatever shows a picture looks again.
    if (hasFiles) options.onChange?.([], []);

    state = (await readState(database)) as State;
    state.folder.isFirstRound = false;
    const news = await newsOf(on, state);
    const isNews = hasNews(state, news);
    if (isNews) state.folder.dirtySince ??= context.now();
    await database.batch([saveState(state)]);

    const waited = context.now() - (state.folder.dirtySince ?? context.now());
    // While storage is refusing, a message arriving is no reason to try it again.
    const isBackingOff = isArrival && retry > 0;
    const isDue =
      !isBackingOff &&
      isNews &&
      (isAsked || isUrgent || waited >= SAVE_WITHIN || (await mustSaveNow(on, state)));
    const isTidying = !isBackingOff && (await canTidy(on, state, limits));
    // Nothing is written where a removed device can read it.
    if (isArrival && (isDue || isTidying)) await checkMoved(on, state.deviceId);
    if (isTidying) ownTag = await tidy(on, state);
    else if (isDue) ownTag = await save(on, state, limits);
    else if (isNews) schedule(SAVE_WITHIN - waited);
    if (isDue) unconfirmedSince = null;
    // Saved first, then sent; only a save that waits on a shared limit is overtaken.
    await live.tell(on, state, await newsOf(on, state));

    const isWaiting = isNews && !isDue && state.folder.dirtySince !== null;
    const open = (await questions(on)).filter((one) => one.canAnswer).length;
    const relay = live.state();
    const [unallowed] = await database.query(
      "SELECT count(*) AS n FROM knapsync_devices WHERE isAllowed = 0 AND isRemoved = 0",
    );
    const base = {
      isWaiting,
      savedAt: state.folder.savedAt,
      questions: open,
      ...(Number(unallowed?.n) > 0 && { unallowed: Number(unallowed?.n) }),
      ...(relay &&
        relay !== "connecting" &&
        ({
          relay: relay === "open" ? "connected" : relay === "old" ? "old" : "unreachable",
        } as const)),
      ...(state.folder.fill && { fill: await fillStatus(state.folder.fill) }),
    };
    if (applied.error !== undefined) {
      const message =
        applied.error instanceof Error ? applied.error.message : String(applied.error);
      return report({ ...base, state: "problem", reason: "apply", message });
    }
    const [left] = await database.query(
      "SELECT EXISTS(SELECT 1 FROM knapsync_files WHERE isWanted = 1) AS n",
    );
    const isLoading = Number(left?.n) > 0 || Boolean(state.folder.fill);
    return report({ ...base, state: isLoading ? "loading" : "ready" });
  }

  async function fillStatus(fill: Fill): Promise<NonNullable<Status["fill"]>> {
    const isWaiting = !live.hasSender();
    if (!fill.hasItems) return { isWaiting, isFiles: false, done: fill.done, total: fill.total };
    const [left] = await database.query(
      "SELECT count(*) AS n FROM knapsync_files WHERE isWanted = 1",
    );
    const total = fill.files + Number(left?.n);
    return { isWaiting, isFiles: true, done: fill.files, total };
  }

  async function attempt(isAsked: boolean, isArrival = false): Promise<Status> {
    const on = connected;
    if (!on || !(await isInstalled(database))) return report(OFF);
    // A refused password or a problem only a person can solve is never retried by itself.
    if (status.state === "paused" && !isAsked) return status;
    try {
      const isLight = isArrival && isChecked;
      const result = await step(on, isAsked, isLight);
      // A round that didn't look at storage says nothing about whether it answers again.
      if (!isLight) retry = 0;
      if (options.pollEvery && result.state !== "paused") {
        const isTold = result.relay === "connected" && live.peers() > 0 && !result.fill;
        schedule(isTold ? Math.max(options.pollEvery, LOOK_WITH_RELAY) : options.pollEvery);
      }
      return result;
    } catch (error) {
      const base = { isWaiting: true, savedAt: status.savedAt };
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof NewerFormatError) {
        return report({ ...base, state: "paused", reason: "newer", message });
      }
      if (error instanceof MovedError) {
        const reason = error.isRemoved ? "removed" : "moved";
        return report({ ...base, state: "paused", reason, message });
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
    live.disconnect();
    isChecked = false;
    unconfirmedSince = null;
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
    async isFirstRound() {
      if (!(await isInstalled(database))) return false;
      return (await readState(database))?.folder.isFirstRound ?? false;
    },
    connect(storage, keys) {
      disconnect();
      connected = { ...context, storage, keys };
      report({ state: "ready", isWaiting: false, savedAt: null });
    },
    disconnect,
    round,
    async fillFromStorage() {
      await exclusive(async () => {
        const state = await readState(database);
        if (!state?.folder.fill) return;
        // What has come is kept, and storage brings the rest.
        state.folder.fill = null;
        await database.batch([saveState(state)]);
        tags.clear();
      });
      return round({ save: true });
    },
    listen(isOn) {
      if (isListening === isOn) return;
      isListening = isOn;
      if (connected) schedule(0);
    },
    async settled() {
      await running.catch(() => {});
    },
    changed() {
      if (connected) schedule(live.peers() > 0 ? AFTER_A_WRITE_HEARD : AFTER_A_WRITE);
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
        if (deviceId !== null) {
          await database.batch([
            { sql: "UPDATE knapsync_devices SET isRemoved = 1 WHERE id = ?", params: [deviceId] },
          ]);
        }
        const space = await on.keys.space();
        const { moved } = paths(space);
        // The marker goes first, so that a device finding its folder gone doesn't publish
        // everything again into a space the removed device can read. Earlier removals stay named.
        const earlier = await open<{ removed?: string[] }>(on, moved);
        const removed = new Set(earlier && earlier !== "same" ? (earlier.value.removed ?? []) : []);
        if (deviceId !== null) removed.add(deviceId);
        const marker = JSON.stringify({ removed: [...removed] });
        await on.storage.write(moved, await on.keys.seal(moved, new TextEncoder().encode(marker)));
        const left = () =>
          on.storage.list(`${space}/`).then((all) => all.filter((f) => f.path !== moved));
        const files = await left();
        let done = 0;
        on.progress?.({ step: "removing", done, total: files.length });
        // A few at a time, because each one is a trip to the storage.
        for (let i = 0; i < files.length; i += DELETE_AT_ONCE) {
          await Promise.all(
            files.slice(i, i + DELETE_AT_ONCE).map((f) => on.storage.delete(f.path)),
          );
          done = Math.min(files.length, i + DELETE_AT_ONCE);
          on.progress?.({ step: "removing", done, total: files.length });
        }
        // A storage that answers a refused delete as if the file were gone would leave them readable.
        if ((await left()).length > 0) throw new Error("Some of the old files couldn't be removed");
      });
      disconnect();
    },
    async leave() {
      isListening = false;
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
      live.disconnect();
      connected = null;
      await running.catch(() => {});
    },
  };
}
