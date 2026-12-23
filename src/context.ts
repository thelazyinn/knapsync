/** What every part of the engine is given, and this device's saved state. */
import type { Database, SqlStatement } from "./database.js";
import type { Keys } from "./keys.js";
import type { SyncStorage } from "./storage.js";
import type { Schema } from "./tables.js";

/** The app's files by fingerprint. */
export type Files = {
  put(bytes: Blob): Promise<string>;
  get(fingerprint: string): Promise<Blob | undefined>;
};

/** What a round is busy with, for a screen that shows it. */
export type Activity = {
  step: "storage" | "uploading" | "saving" | "downloading" | "applying" | "removing";
  /** Counted steps: pictures, items, files. */
  done?: number;
  total?: number;
};

export type Context = {
  /** Called as a round moves from one step to the next. */
  progress?(activity: Activity): void;
  database: Database;
  files: Files;
  schema: Schema;
  now(): number;
  /** Called while a long apply is under way, so that screens fill up as it goes. */
  arrived?(items: string[], replaced: string[]): void;
};

/** Files that storage didn't have when they were asked for: how often, and when they are tried next. */
export type Misses = Map<string, { tries: number; nextAt: number }>;

export type Connected = Context & { storage: SyncStorage; keys: Keys; misses: Misses };

/** What this device's folder in storage holds, or is about to. */
export type Folder = {
  /** The number of the newest entry. */
  seq: number;
  /** Entries up to this one are in numbered files. */
  loggedSeq: number;
  nextFile: number;
  logs: { n: number; from: number; to: number }[];
  base: { n: number; upTo: number } | null;
  /** Files of the folder that the next tidy deletes. */
  garbage: string[];
  /** What the last written `recent` said, to know whether there is news. */
  published: { seq: number; news: string };
  /** Since when there has been something to write. */
  dirtySince: number | null;
  savedAt: number | null;
  openedAt: number;
  /** Until the first round, every device found in storage is one the user already has. */
  isFirstRound: boolean;
  needsTidy: boolean;
  /** Publishing everything was started and isn't finished. */
  isRepublishing: boolean;
  /** The storage space this folder is in. Another one means everything is published again. */
  space: string;
  /** Changes of other devices that this folder includes too. */
  covers: Record<string, number>;
  /** This device joined a sync that others have, and hasn't found any of them yet. */
  isJoining?: boolean;
  /** The newest version read of each device's `recent`, so opening the app reads only what changed. */
  tags?: Record<string, string>;
  /** The version of this device's own `recent`. */
  ownTag?: string;
  /** The random part of the relay room's name, as found in the storage space. */
  room?: { space: string; value: string };
};

export const newFolder = (): Folder => ({
  seq: 0,
  loggedSeq: 0,
  nextFile: 1,
  logs: [],
  base: null,
  garbage: [],
  published: { seq: 0, news: "" },
  dirtySince: null,
  savedAt: null,
  openedAt: 0,
  isFirstRound: true,
  needsTidy: false,
  isRepublishing: false,
  space: "",
  covers: {},
});

export type State = { deviceId: string; name: string; lastChange: number; folder: Folder };

export async function readState(database: Database): Promise<State | null> {
  const [row] = await database.query(
    "SELECT deviceId, name, lastChange, folderJson FROM knapsync_state",
  );
  if (!row?.deviceId) return null;
  return {
    deviceId: String(row.deviceId),
    name: String(row.name ?? ""),
    lastChange: Number(row.lastChange),
    folder: row.folderJson ? (JSON.parse(String(row.folderJson)) as Folder) : newFolder(),
  };
}

export const saveState = (state: State): SqlStatement => ({
  sql: "UPDATE knapsync_state SET lastChange = ?, folderJson = ?",
  params: [state.lastChange, JSON.stringify(state.folder)],
});
