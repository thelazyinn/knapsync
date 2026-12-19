/**
 * What knapsync asks of a storage service. It expects little: a read may give an older file for a
 * while, a write may be cut off, a file may be missing and a request may be refused.
 */
export type StoredEntry = { path: string; size: number; tag?: string };

export type SyncStorage = {
  /** Every file whose path starts with `folder`, which ends in `/`. */
  list(folder: string): Promise<StoredEntry[]>;
  /** Null when it doesn't exist. "same" when `tag` still matches. */
  read(path: string, tag?: string): Promise<{ bytes: Uint8Array; tag?: string } | "same" | null>;
  write(path: string, bytes: Uint8Array): Promise<{ tag?: string }>;
  delete(path: string): Promise<void>;
  /** True when all users of the app share one limit. Saves then wait when that is safe. */
  sharedLimit?: boolean;
};

export type StorageErrorCode =
  /** Couldn't be reached. Worth trying again. */
  | "offline"
  /** Too many requests. Wait longer. */
  | "busy"
  /** The sign-in or password was refused. Never try again by itself. */
  | "denied"
  | "full"
  | "other";

export class StorageError extends Error {
  constructor(
    readonly code: StorageErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "StorageError";
  }
}

/** The devices have moved to another code, which has to be typed in here. */
export class MovedError extends Error {
  /** This device is one that was removed, so typing the code in again is not for it. */
  constructor(readonly isRemoved = false) {
    super("Sync has moved to another code");
    this.name = "MovedError";
  }
}
