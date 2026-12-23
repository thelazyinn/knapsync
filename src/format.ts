/** What a device writes in its storage folder. Every file is compressed JSON, then encrypted. */
import type { SqlValue } from "./database.js";
import type { Change, Head } from "./settle.js";

/** A file some row points at. It is stored once, in parts, under a scrambled name. */
export type FileRef = { hash: string; size: number; row: Record<string, SqlValue> };

export type PositionValue = { key: string; value: string; deviceId: string; at: number };

/** What one device tells the others about one item. */
export type Entry = {
  /** Counts up within a device's folder, so a reader knows where it stopped. */
  seq: number;
  item: string;
  /** Absent for kinds that never ask. */
  head?: Head;
  changes: Change[];
  positions?: PositionValue[];
  files?: FileRef[];
};

export type Recent = {
  device: string;
  name: string;
  /** Changes at most once a day, so others know the device is still in use. */
  openedAt: number;
  lastChange: number;
  seq: number;
  /** For each other device, the highest change number this one has. */
  seen: Record<string, number>;
  /** Every device in use. Versions before 0.4 read only the devices listed here. */
  allowed: string[];
  removed: string[];
  /** The device stopped syncing after it wrote this. */
  hasLeft?: boolean;
  /** Files this device couldn't get. Whoever has them stores them again. */
  wanted: string[];
  /** For other devices, the change this folder includes everything up to. */
  covers: Record<string, number>;
  base: { n: number; upTo: number } | null;
  logs: { n: number; from: number; to: number }[];
  entries: Entry[];
};

export type LogFile = { entries: Entry[] };

/** `upTo` is inside the file too, so an older copy under the same name is noticed. */
export type BaseFile = LogFile & { upTo: number };

export const RECENT_LIMIT = 64 * 1024;
export const LOG_LIMIT = 1024 * 1024;
export const FILE_PART = 1024 * 1024;
/** Numbered files before the folder is tidied. */
export const TIDY_AT = 100;

const numbered = (name: string, n: number) => `${name}-${String(n).padStart(6, "0")}`;

export const paths = (space: string) => ({
  devices: `${space}/devices/`,
  recent: (device: string) => `${space}/devices/${device}/recent`,
  log: (device: string, n: number) => `${space}/devices/${device}/${numbered("log", n)}`,
  base: (device: string, n: number) => `${space}/devices/${device}/${numbered("base", n)}`,
  /** Says that the devices now use another code. */
  moved: `${space}/devices/moved`,
  /** Part of the relay room's name, so that the code alone doesn't find the room. */
  room: `${space}/devices/room`,
  files: `${space}/files/`,
  filePart: (name: string, part: number) => `${space}/files/${name}/${part}`,
});
