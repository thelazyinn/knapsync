/** The loop: pack, read the others, apply, save. One round runs at a time, and files move beside it. */
import { applyHeld, clearOld } from "./apply.js";
import {
  type Activity,
  type Connected,
  type Context,
  type Files,
  readState,
  type State,
  saveState,
} from "./context.js";
import type { Database } from "./database.js";
import { downloadFiles, type Moving, uploadFiles, waitingUploads, wantedFiles } from "./files.js";
import {
  canTidy,
  hasNews,
  isPressing,
  LIMITS,
  type Limits,
  newsOf,
  save,
  sayLeft,
  tidy,
} from "./folder.js";
import { paths, type Recent } from "./format.js";
import { type Keys, NewerFormatError } from "./keys.js";
import type { FileTable, SyncKind } from "./kinds.js";
import { packPending } from "./pack.js";
import { answerQuestion, type Question, questions } from "./questions.js";
import { checkMoved, open, readOthers, removal, type Tags } from "./read.js";
import { install, isInstalled, markAll, uninstall } from "./recording.js";
import type { SetTimer, Socket } from "./relay/client.js";
import { createLive } from "./relay/live.js";
import type { Choice } from "./settle.js";
import { MovedError, StorageError, type StorageErrorCode, type SyncStorage } from "./storage.js";
import { fingerprints, Schema } from "./tables.js";

/**
 * How long this device waits to say how far it has read, on a service with a shared limit. Others
 * use it only to clear out old text. A change itself is always saved at once.
 */
export const SAY_READ_WITHIN = 10 * 60 * 1000;
/** How often storage is looked at while a relay brings the news. */
const LOOK_WITH_RELAY = 10 * 60 * 1000;
/** How often the folder is listed on a service with a shared limit. In between, only known devices are asked about. */
const LIST_EVERY = 10 * 60 * 1000;
/** How soon a device that joined looks again for the ones that were there first. */
const LOOK_FOR_OTHERS = 5_000;
const FIRST_RETRY = 5_000;
const LAST_RETRY = 5 * 60 * 1000;
/** A service that asks for a break counts by the minute. */
const FIRST_BUSY_RETRY = 30_000;
const DAY = 24 * 60 * 60 * 1000;
const utf8 = new TextEncoder();
/** Writes come in bursts, so a round waits for the burst to end. */
const AFTER_A_WRITE = 2_000;
/** How long leaving may take to save the last changes and tell the others. */
const LEAVE_WITHIN = 20_000;
/** So few files go along with the change that uses them, so that it arrives complete. */
const ALONG = { files: 3, bytes: 2 * 1024 * 1024 };
/** Screens are told of files that arrived at most this often. */
const TELL_FILES_EVERY = 2_000;
/** Files removed together when a device is removed. */
const DELETE_AT_ONCE = 6;
/** Someone is waiting on the other side of a relay, so the wait is shorter. */
const AFTER_A_WRITE_HEARD = 300;

/**
 * What a round looks at. `list`: every device in storage. `known`: the devices seen before.
 * `none`: only what was written here or came through the relay.
 */
type Look = "list" | "known" | "none";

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
  /**
   * This device hasn't finished its first look at the storage, so it may not hold everything yet.
   * After joining, it also lasts until one of the devices that were there first is found.
   */
  isFirstRound?: boolean;
  /** What a round is doing now, while it runs. */
  activity?: Activity;
};

export type Device = {
  id: string;
  name: string;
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
  /**
   * Starts recording. Everything already there counts as new. `isJoining`: other devices have this
   * sync already, so finding none of them means that they are still storing theirs.
   */
  setUp(name: string, options?: { isJoining?: boolean }): Promise<void>;
  /** Brings recording up to date with the descriptions, before the app writes anything. */
  resume(): Promise<void>;
  connect(storage: SyncStorage, keys: Keys): void;
  disconnect(): void;
  /**
   * `save` tries again even after a refused password: for what the user asks. Files that are still
   * to be moved are waited for too, unless `files` is false.
   */
  round(options?: { save?: boolean; files?: boolean }): Promise<Status>;
  /**
   * Stays in the relay room although no other device is known yet, so a new device is heard at
   * once. For while the screen that lists devices is open.
   */
  listen(isOn: boolean): void;
  /**
   * The internet is back, or the app is open again: the next try doesn't wait out what is left of
   * a pause, unless the service asked for it. Call `round` after it.
   */
  wake(): void;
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
  /** How many items changed since then, on any device. */
  changedSince(time: number): Promise<number>;
  questions(): Promise<Question[]>;
  answer(item: string, choice: Choice, revision: string): Promise<Status>;
  /**
   * Turns sync off on another device the next time it looks. What it wrote is kept, and nobody has
   * to do anything.
   */
  removeDevice(deviceId: string): Promise<Status>;
  /**
   * Empties the storage space, for a new code. Connect again with it afterwards. The new code has
   * to be where the other devices find it before this is called, because they look at once.
   */
  moveOn(): Promise<void>;
  /** Saves what is left, tells the others, and forgets everything about sync on this device. */
  leave(): Promise<void>;
  /** Files to keep although no row of the app may point at them. */
  neededFiles(): Promise<string[]>;
  close(): Promise<void>;
};

const OFF: Status = { state: "off", isWaiting: false, savedAt: null };

/** Waits for `work`, but not for longer than `ms`. */
async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<void>((done) => {
    timer = setTimeout(done, ms);
  });
  await Promise.race([work.catch(() => {}), over]);
  clearTimeout(timer);
}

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
    arrived: (items, replaced) => options.onChange?.(items, replaced),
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
  let isForced = false;
  /** A round that looked at storage has worked since connecting. */
  let isChecked = false;
  let lookedAt = 0;
  let listedAt = 0;
  let isArrivalQueued = false;
  let isListening = false;
  let queued = 0;
  let roomTag: string | undefined;
  /** The files being moved now. */
  let moving: Promise<void> | null = null;
  let isMovingAgain = false;
  let isHoldingFiles = false;
  /** Why files can't move, and when they are tried again. */
  let stuck: { at: number; reason: Status["reason"]; message: string } | null = null;
  let filesRetry = 0;
  /** Where this device stored parts of files since it connected. */
  const sentFiles = new Set<string>();
  let cleaning: Promise<void> = Promise.resolve();

  const stopTimer = () => {
    cancel?.();
    cancel = null;
  };

  /** Runs a round after `ms`, unless one is due sooner. It looks at storage if it is time to. */
  const schedule = (ms: number) => {
    const at = context.now() + ms;
    if (cancel && due <= at) return;
    stopTimer();
    due = at;
    cancel = setTimer(ms, () => {
      cancel = null;
      // Failures are reported through the status.
      run(false, lookDue()).catch(() => {});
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
          return attempt(false, isChecked ? "none" : "list", true);
        })
        // Failures are reported through the status.
        .catch(() => {});
    },
    // What was written before this device joined the room is in storage, so look there. It also
    // says whether the devices have moved to another code, which is when someone leaves the room.
    onRoom() {
      isChecked = false;
      if (!isAskedToWait()) schedule(0);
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

  /** The next try is planned already, and asking a busy service sooner only keeps it busy. */
  const isAskedToWait = () => retry > 0 && status.reason === "busy";

  const isTold = () => live.state() === "open" && live.peers() > 0;

  /** How long until storage is to be looked at again. */
  function untilLook(): number {
    const every = options.pollEvery ?? 0;
    const wait = isTold() ? Math.max(every, LOOK_WITH_RELAY) : every;
    const left = lookedAt + wait - context.now();
    // More than the wait itself: the clock was set back.
    return left > wait ? 0 : Math.max(0, left);
  }

  function lookDue(): Look {
    if (!isChecked || !options.pollEvery) return "list";
    if (untilLook() > 0) return "none";
    const isDear = connected?.storage.sharedLimit === true;
    const isListed = isDear && !isListening && Math.abs(context.now() - listedAt) < LIST_EVERY;
    return isListed ? "known" : "list";
  }

  /**
   * What became of this device's folder: an older copy of the database may have taken it over,
   * and someone may have emptied it.
   */
  async function ownFolder(on: Connected, state: State): Promise<"mine" | "overtaken" | "gone"> {
    const path = paths(await on.keys.space()).recent(state.deviceId);
    const found = await open<Recent>(on, path, state.folder.ownTag);
    if (found === "same") return "mine";
    if (!found) {
      if (state.folder.savedAt === null) return "mine";
      const folder = path.slice(0, -"recent".length);
      return (await on.storage.list(folder)).length === 0 ? "gone" : "mine";
    }
    const ahead = found.value.lastChange > state.lastChange || found.value.seq > state.folder.seq;
    if (!ahead) state.folder.ownTag = found.tag;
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
    state.folder.tags = {};
    state.folder.ownTag = undefined;
    on.misses.clear();
    await database.batch([
      { sql: "UPDATE knapsync_files SET isUploaded = 0 WHERE isWanted = 0" },
      { sql: "UPDATE knapsync_devices SET readSeq = 0" },
    ]);
    // The new state is saved only once this is written, so a failure starts over.
    await write(on, state, tidy);
  }

  /** Saves or tidies, and remembers which version of `recent` is this device's. */
  async function write(
    on: Connected,
    state: State,
    how: (on: Connected, state: State, limits: Limits) => Promise<string | undefined>,
  ): Promise<void> {
    const tag = await how(on, state, limits);
    state.folder.ownTag = tag;
    await database.batch([saveState(state)]);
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
      let found = await open<string>(on, room, value === undefined ? undefined : roomTag);
      if (found === "same") return hashOf(on, value as string);
      if (!found) {
        const made = crypto.getRandomValues(new Uint8Array(16)).join(".");
        await on.storage.write(room, await on.keys.seal(room, utf8.encode(JSON.stringify(made))));
        found = await open<string>(on, room);
      }
      if (found && found !== "same") {
        value = found.value;
        roomTag = found.tag;
      }
      if (value === undefined) return null;
      state.folder.room = { space, value };
      await database.batch([saveState(state)]);
    }
    return hashOf(on, value);
  }

  async function hashOf(on: Connected, value: string): Promise<string> {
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
    if (!address || !(other || state.folder.isJoining || isListening)) return live.disconnect();
    const room = await roomName(on, state, await on.keys.space());
    // Turned off or changed while this round was looking.
    if (room && connected === on) live.connect(address, room);
  }

  /** A few new files are stored before the change that uses them, so that it arrives complete. */
  async function sendAlong(on: Connected): Promise<void> {
    const waiting = await waitingUploads(on);
    const size = waiting.reduce((sum, file) => sum + Math.max(0, file.size), 0);
    if (waiting.length === 0 || waiting.length > ALONG.files || size > ALONG.bytes) return;
    // The text goes even when a file can't. The files are tried again right after, and that says why.
    await uploadFiles(on, { isCurrent: () => isCurrent(on) }).catch(() => 0);
  }

  /** `isMessage`: only because something arrived through the relay. */
  async function step(
    on: Connected,
    isAsked: boolean,
    look: Look,
    isMessage: boolean,
  ): Promise<Status> {
    let state = await readState(database);
    if (!state) return report(OFF);
    const space = await on.keys.space();
    const address = await on.keys.relay();
    let own: Awaited<ReturnType<typeof ownFolder>> = "mine";
    const overtaken = (savedAt: number | null) =>
      report({ state: "paused", reason: "copy", isWaiting: true, savedAt });
    if (look !== "none") {
      if (!isChecked)
        for (const [path, tag] of Object.entries(state.folder.tags ?? {})) tags.set(path, tag);
      on.progress?.({ step: "storage" });
    }
    if (look === "list") {
      own = await ownFolder(on, state);
      if (own === "overtaken") return overtaken(state.folder.savedAt);
      if (own === "gone") {
        // Looked at before anything is written again: the others may have moved to another code,
        // or removed this device.
        await checkMoved(on, state.deviceId);
        await readOthers(on, state, tags);
      }
    }
    const now = context.now();
    if (now - state.folder.openedAt >= DAY) state.folder.openedAt = now;
    await database.batch([saveState(state)]);
    await packPending(on);
    state = (await readState(database)) as State;
    if (look !== "none") {
      const isElsewhere = state.folder.space !== "" && state.folder.space !== space;
      if (isElsewhere || own === "gone" || state.folder.isRepublishing) {
        await publishAll(on, state, space);
      }
      state.folder.space = space;
      await database.batch([saveState(state)]);
      await readOthers(on, state, tags, look === "known");
      // Joining starts another round, so nothing falls between storage and the room.
      await join(on, state, address);
      isChecked = true;
      lookedAt = context.now();
      if (look === "list") listedAt = lookedAt;
    }
    state = (await readState(database)) as State;
    const heard = await live.take(on, state);
    for (const { device, tag } of heard.read) tags.set(paths(space).recent(device), tag);
    // Files may be there by now: someone stored some, or the user asked to look.
    if (heard.hasFiles || isAsked) for (const miss of on.misses.values()) miss.nextAt = 0;
    state = (await readState(database)) as State;
    state.folder.tags = Object.fromEntries(tags);
    const applied = await applyHeld(on, state);
    if (applied.items.length > 0) options.onChange?.(applied.items, applied.replaced);
    await clearOld(on);

    state = (await readState(database)) as State;
    state.folder.tags = Object.fromEntries(tags);
    const [other] = await database.query("SELECT 1 AS x FROM knapsync_devices LIMIT 1");
    if (other) state.folder.isJoining = undefined;
    if (look !== "none") state.folder.isFirstRound = state.folder.isJoining === true;
    const news = await newsOf(on, state);
    const isNews = hasNews(state, news);
    if (isNews) state.folder.dirtySince ??= context.now();
    await database.batch([saveState(state)]);

    const waited = context.now() - (state.folder.dirtySince ?? context.now());
    // While storage is refusing, a message arriving is no reason to try it again.
    const isBackingOff = isMessage && retry > 0;
    const isDue =
      !isBackingOff &&
      isNews &&
      (isAsked || !on.storage.sharedLimit || isPressing(state, news) || waited >= SAY_READ_WITHIN);
    const isTidying = !isBackingOff && (await canTidy(on, state, limits));
    if (look !== "list" && (isDue || isTidying)) {
      // The folder may have been emptied or taken over since storage was last looked at.
      const found = await ownFolder(on, state);
      if (found === "overtaken") return overtaken(state.folder.savedAt);
      if (found === "gone") return step(on, isAsked, "list", isMessage);
    }
    if ((isDue || isTidying) && filesDue()) await sendAlong(on);
    if (isTidying) await write(on, state, tidy);
    else if (isDue) await write(on, state, save);
    else if (isNews) schedule(Math.max(0, SAY_READ_WITHIN - waited));
    // Only what storage has. A device that hears of it can always look there.
    if (state.folder.published.seq === state.folder.seq) {
      await live.tell(on, state, await newsOf(on, state));
    }
    const isUnsaved = isNews && !(isDue || isTidying) && isPressing(state, news);
    if (isAsked) stuck = null;
    const next = await standing(on, state, isUnsaved);
    if (applied.error !== undefined) {
      const message =
        applied.error instanceof Error ? applied.error.message : String(applied.error);
      return report({ ...next, state: "problem", reason: "apply", message });
    }
    report(withStuck(next));
    return next;
  }

  /** What there is to say about sync now, when nothing went wrong. */
  async function standing(on: Connected, state: State, isUnsaved: boolean): Promise<Status> {
    const open = (await questions(on)).filter((one) => one.canAnswer).length;
    const relay = live.state();
    const isLoading = (await wantedFiles(on)).some((file) => !file.isMissed);
    let hasUploads = false;
    for (const { hash } of await waitingUploads(on)) {
      // One that isn't here is stored by whoever has it.
      hasUploads ||= (await on.files.get(hash)) !== undefined;
      if (hasUploads) break;
    }
    return {
      state: isLoading ? "loading" : "ready",
      isWaiting: isUnsaved || hasUploads,
      savedAt: state.folder.savedAt,
      questions: open,
      ...(state.folder.isJoining && { isFirstRound: true }),
      ...(relay &&
        relay !== "connecting" &&
        ({
          relay: relay === "open" ? "connected" : relay === "old" ? "old" : "unreachable",
        } as const)),
    };
  }

  // A paused sync writes nothing. The others may have moved to another code.
  const isCurrent = (on: Connected) =>
    connected === on && !isHoldingFiles && status.state !== "paused";

  /** Files that can't move don't hold up the text, and are tried again at their own pace. */
  const filesDue = () => {
    const left = stuck ? stuck.at - context.now() : 0;
    return left <= 0 || left > LAST_RETRY;
  };

  const withStuck = (next: Status): Status =>
    stuck ? { ...next, state: "problem", reason: stuck.reason, message: stuck.message } : next;

  /** Removes what this device stored under a code that the others have left. It has them all. */
  function takeBack(on: Connected): void {
    const paths = [...sentFiles];
    sentFiles.clear();
    cleaning = (async () => {
      while (moving) await moving.catch(() => {});
      // Whoever moved removes them too. This is for what arrived after that.
      for (let left = paths, tries = 0; left.length > 0 && tries < 3; tries++) {
        const refused: string[] = [];
        for (const path of left) await on.storage.delete(path).catch(() => refused.push(path));
        left = refused;
      }
    })();
  }

  /** Moves the files that are waiting, beside the rounds. One pass at a time. */
  function moveFiles(on: Connected): void {
    if (moving) {
      isMovingAgain = true;
      return;
    }
    moving = (async () => {
      do {
        isMovingAgain = false;
        await movePass(on);
      } while (isMovingAgain && isCurrent(on));
    })().finally(() => {
      moving = null;
    });
  }

  async function movePass(on: Connected): Promise<void> {
    let toldAt = context.now();
    let isUntold = false;
    const tellFiles = () => {
      // Told apart from items, so that whatever shows a picture looks again.
      if (isUntold) options.onChange?.([], []);
      isUntold = false;
      toldAt = context.now();
    };
    const steps = (step: "uploading" | "downloading"): Moving => ({
      isCurrent: () => isCurrent(on),
      onFile(done, total) {
        on.progress?.({ step, done, total });
        isUntold ||= step === "downloading";
        if (context.now() - toldAt >= TELL_FILES_EVERY) tellFiles();
      },
      onWrite: (path) => sentFiles.add(path),
    });
    try {
      const stored = await uploadFiles(on, steps("uploading"));
      const state = await readState(database);
      if (stored > 0 && state && isCurrent(on)) await live.tellStored(on, state);
      const got = await downloadFiles(on, steps("downloading"));
      if (!isCurrent(on)) return;
      const wasStuck = stuck !== null;
      stuck = null;
      filesRetry = 0;
      if (stored > 0 || got > 0 || wasStuck) await settleStatus(on, wasStuck);
    } catch (error) {
      if (isCurrent(on)) filesFailed(error);
    } finally {
      tellFiles();
    }
  }

  /** Files have moved, so what was said about them no longer holds. */
  async function settleStatus(on: Connected, wasStuck: boolean): Promise<void> {
    if (retry > 0) return;
    if (!wasStuck && status.state !== "ready" && status.state !== "loading") return;
    const state = await readState(database);
    if (!state) return;
    const next = await standing(on, state, false);
    if (isCurrent(on)) report(next);
  }

  /** Reports files that couldn't move. What needs a person, or a new code, stops all of sync. */
  function filesFailed(error: unknown): void {
    const isStorage = error instanceof StorageError;
    if (error instanceof MovedError || (isStorage && error.code === "denied")) {
      failed(error);
      return;
    }
    const isBusy = isStorage && error.code === "busy";
    filesRetry = Math.min(
      filesRetry ? filesRetry * 2 : isBusy ? FIRST_BUSY_RETRY : FIRST_RETRY,
      LAST_RETRY,
    );
    const wait = isBusy ? filesRetry * (0.5 + Math.random() / 2) : filesRetry;
    stuck = {
      at: context.now() + wait,
      reason: isStorage ? error.code : "other",
      message: error instanceof Error ? error.message : String(error),
    };
    schedule(wait);
    if (retry === 0) report(withStuck({ ...status, isWaiting: true }));
  }

  /** Reports a failure and plans the next try. */
  function failed(error: unknown): Status {
    const base = { isWaiting: true, savedAt: status.savedAt };
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof NewerFormatError) {
      return report({ ...base, state: "paused", reason: "newer", message });
    }
    if (error instanceof MovedError) {
      const reason = error.isRemoved ? "removed" : "moved";
      if (connected && !error.isRemoved) takeBack(connected);
      return report({ ...base, state: "paused", reason, message });
    }
    const reason = error instanceof StorageError ? error.code : "other";
    if (reason === "denied") return report({ ...base, state: "paused", reason, message });
    const isBusy = reason === "busy";
    const first = isBusy ? FIRST_BUSY_RETRY : FIRST_RETRY;
    retry = Math.min(retry ? retry * 2 : first, LAST_RETRY);
    if (!isBusy) {
      // Whatever failed, the next try looks at storage.
      lookedAt = 0;
      listedAt = 0;
    }
    // A busy service refuses many devices at once, and they mustn't all come back together. What
    // was to be done is done next, and nothing dearer.
    schedule(isBusy ? retry * (0.5 + Math.random() / 2) : retry);
    return report({ ...base, state: "problem", reason, message });
  }

  async function attempt(isAsked: boolean, look: Look, isMessage = false): Promise<Status> {
    const on = connected;
    if (!on || !(await isInstalled(database))) return report(OFF);
    // A refused password or a problem only a person can solve is never retried by itself.
    if (status.state === "paused" && !isAsked) return status;
    try {
      const result = await step(on, isAsked, look, isMessage);
      // A round that didn't look at storage says nothing about whether it answers again.
      if (!isMessage || look !== "none") retry = 0;
      if (result.state === "paused") return result;
      if (retry > 0) schedule(retry);
      else if (options.pollEvery) {
        if (result.isFirstRound) lookedAt = 0;
        schedule(result.isFirstRound ? LOOK_FOR_OTHERS : Math.max(1, untilLook()));
      }
      if (stuck && !filesDue()) schedule(stuck.at - context.now());
      if (retry === 0 && filesDue()) moveFiles(on);
      return result;
    } catch (error) {
      const result = failed(error);
      // Anything else is a fault in the app or here, and the caller must hear of it.
      const isExpected =
        error instanceof StorageError ||
        error instanceof MovedError ||
        error instanceof NewerFormatError;
      if (!isExpected) throw error;
      return result;
    }
  }

  /** Runs `work` while no round is running. */
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    queued += 1;
    const done = running
      .catch(() => {})
      .then(work)
      .finally(() => {
        queued -= 1;
      });
    running = done;
    return done;
  }

  function run(isAsked: boolean, look: Look): Promise<Status> {
    isForced ||= isAsked;
    return exclusive(() => {
      const force = isForced;
      isForced = false;
      return attempt(force, look);
    });
  }

  async function filesMoved(): Promise<void> {
    while (moving) await moving.catch(() => {});
    await cleaning;
  }

  async function round({ save: isAsked = false, files = true } = {}): Promise<Status> {
    const result = await run(isAsked, "list");
    if (!files || !moving) return result;
    await filesMoved();
    return status;
  }

  /** Runs `work` with no files on their way, and none starting. */
  async function withoutFiles<T>(work: () => Promise<T>): Promise<T> {
    isHoldingFiles = true;
    try {
      await filesMoved();
      return await work();
    } finally {
      isHoldingFiles = false;
    }
  }

  const disconnect = () => {
    stopTimer();
    live.disconnect();
    isChecked = false;
    connected = null;
    tags.clear();
    roomTag = undefined;
    lookedAt = 0;
    listedAt = 0;
    retry = 0;
    stuck = null;
    filesRetry = 0;
    sentFiles.clear();
    report(OFF);
  };

  return {
    isSetUp: () => isInstalled(database),
    async setUp(name, { isJoining = false } = {}) {
      await install(database, options.kinds);
      await database.batch([
        {
          sql: "UPDATE knapsync_state SET deviceId = ?, name = ? WHERE deviceId IS NULL",
          params: [crypto.randomUUID(), name],
        },
        ...markAll(options.kinds),
      ]);
      const state = await readState(database);
      if (!state || !isJoining) return;
      state.folder.isJoining = true;
      await database.batch([saveState(state)]);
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
      connected = { ...context, storage, keys, misses: new Map() };
      report({ state: "ready", isWaiting: false, savedAt: null });
    },
    disconnect,
    round,
    listen(isOn) {
      if (isListening === isOn) return;
      isListening = isOn;
      if (!connected) return;
      isChecked = false;
      schedule(0);
    },
    wake() {
      if (!isAskedToWait()) retry = 0;
      if (stuck && stuck.reason !== "busy") {
        stuck.at = context.now();
        filesRetry = 0;
      }
      live.wake();
    },
    async settled() {
      await running.catch(() => {});
      await filesMoved();
    },
    changed() {
      if (isAskedToWait()) return;
      if (connected) schedule(live.peers() > 0 ? AFTER_A_WRITE_HEARD : AFTER_A_WRITE);
    },
    status: () => status,
    async name() {
      return (await isInstalled(database)) ? ((await readState(database))?.name ?? null) : null;
    },
    async devices() {
      if (!(await isInstalled(database))) return [];
      const rows = await database.query(
        "SELECT id, name, isRemoved, lastSeenAt FROM knapsync_devices ORDER BY id",
      );
      return rows.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        isRemoved: row.isRemoved === 1,
        lastSeenAt: Number(row.lastSeenAt),
      }));
    },
    async changedSince(time) {
      if (!(await isInstalled(database))) return 0;
      const rows = await database.query(
        "SELECT COUNT(DISTINCT item) AS n FROM knapsync_rows WHERE at >= ?",
        [time],
      );
      return Number(rows[0]?.n ?? 0);
    },
    async questions() {
      const on = connected;
      if (!on || !(await isInstalled(database))) return [];
      // Behind a long round a screen would wait for all of it. An answer is checked again anyway.
      if (queued > 0) return questions(on);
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
      if (!connected) throw new Error("Sync isn't connected");
      // What it has written so far is read first, because nobody reads it afterwards.
      const before = await round({ save: true, files: false });
      if (before.state === "paused" || before.state === "problem") return before;
      await exclusive(async () => {
        const state = await readState(database);
        if (!state) return;
        // This device's folder is to hold the rows that the other one's held.
        state.folder.needsTidy = true;
        await database.batch([removal(deviceId, context.now()), saveState(state)]);
      });
      return round({ save: true, files: false });
    },
    async moveOn() {
      const on = connected;
      if (!on) throw new Error("Sync isn't connected");
      await withoutFiles(() =>
        exclusive(async () => {
          const space = await on.keys.space();
          const { moved } = paths(space);
          // The marker goes first, so that a device finding its folder gone doesn't publish
          // everything again into a space others can read. Earlier removals stay named.
          const earlier = await open<{ removed?: string[] }>(on, moved);
          const removed = earlier && earlier !== "same" ? (earlier.value.removed ?? []) : [];
          const marker = JSON.stringify({ removed });
          await on.storage.write(moved, await on.keys.seal(moved, utf8.encode(marker)));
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
          if ((await left()).length > 0)
            throw new Error("Some of the old files couldn't be removed");
        }),
      );
      disconnect();
    },
    async leave() {
      isListening = false;
      const on = connected;
      if (on && status.state !== "paused") {
        const farewell = async () => {
          const last = await round({ save: true });
          // Pictures that can't be stored are no reason to leave without a word.
          const isFailing = last.state === "problem" && (retry > 0 || !stuck);
          if (last.state === "paused" || isFailing) return;
          await exclusive(async () => {
            const state = await readState(database);
            if (state && connected === on) await sayLeft(on, state);
          });
        };
        // Leaving works offline too. The others then keep listing this device until it is removed.
        await atMost(LEAVE_WITHIN, farewell());
      }
      disconnect();
      await running.catch(() => {});
      await filesMoved();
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
      await filesMoved();
    },
  };
}
