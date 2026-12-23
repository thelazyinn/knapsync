/** Storage in Google Drive's hidden app data folder (`drive.appdata`). */
import {
  StorageError,
  type StorageErrorCode,
  type StoredEntry,
  type SyncStorage,
} from "../storage.js";
import {
  type HttpFetch,
  type HttpOptions,
  type HttpReply,
  type HttpRequest,
  isOk,
  send,
  text,
} from "./http.js";

export type { HttpFetch, HttpRequest } from "./http.js";

export const DRIVE_API_URL = "https://www.googleapis.com/drive/v3";
export const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3";

export type DriveOptions = HttpOptions & {
  /** Sends the requests, adding the bearer token (and refreshing it when expired). */
  fetch: HttpFetch;
  /** Prepended to every path inside `appDataFolder`, e.g. `"lazyinn-sync/"`. */
  prefix?: string;
  /** Defaults to Google Drive REST v3. Overridden in tests. */
  apiUrl?: string;
  /** Defaults to Google Drive upload v3. Overridden in tests. */
  uploadUrl?: string;
};

/** Adds a bearer token to each request. */
export function bearerAuth(token: string, fetch: HttpFetch): HttpFetch {
  return (url, request) =>
    fetch(url, { ...request, headers: { ...request.headers, authorization: `Bearer ${token}` } });
}

type DriveFile = {
  id: string;
  name?: string;
  size?: string | number;
  version?: string;
  md5Checksum?: string;
  modifiedTime?: string;
};

type DriveList = { files?: DriveFile[]; nextPageToken?: string };

type DriveChanges = {
  changes?: { fileId: string; removed?: boolean; file?: DriveFile & { trashed?: boolean } }[];
  nextPageToken?: string;
  newStartPageToken?: string;
};

type DriveErrorBody = {
  error?: { message?: string; errors?: { reason?: string }[] };
};

const BUSY_REASONS = new Set([
  "userRateLimitExceeded",
  "rateLimitExceeded",
  "sharingRateLimitExceeded",
  "quotaExceeded",
]);

/** The sign-in itself was refused. Any other refusal may pass, so it is tried again. */
const DENIED_REASONS = new Set([
  "authError",
  "insufficientPermissions",
  "insufficientFilePermissions",
  "appNotAuthorizedToFile",
  "accessNotConfigured",
]);

const FULL_REASONS = new Set(["storageQuotaExceeded", "teamDriveFileLimitExceeded"]);

const FIELDS = "id,name,size,version,md5Checksum,modifiedTime";
const META_FIELDS = "id,size,version,md5Checksum,modifiedTime";
const CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FIELDS},trashed))`;

/** The whole folder is read again from scratch this often, in case the change feed missed one. */
const RESYNC_EVERY = 10 * 60_000;
/** A name missing from a listing this recent is created without looking it up first. */
const ABSENT_FOR = 30_000;

const escapeQuery = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const tagOf = (file: DriveFile): string | undefined =>
  file.md5Checksum ? `${file.version ?? ""}:${file.md5Checksum}` : file.version;

/** Drive allows duplicate names in `appDataFolder`; pick one deterministically (newest first). */
function pickCanonical(files: DriveFile[]): DriveFile | undefined {
  if (files.length === 0) return undefined;
  return [...files].sort((a, b) => {
    const timeDiff = (b.modifiedTime ?? "").localeCompare(a.modifiedTime ?? "");
    return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
  })[0];
}

function errorCode(status: number, body: DriveErrorBody | undefined): StorageErrorCode {
  if (status === 401) return "denied";
  if (status === 429 || status === 503) return "busy";
  if (status === 403) {
    const reasons = body?.error?.errors?.map((e) => e.reason ?? "") ?? [];
    if (reasons.some((r) => BUSY_REASONS.has(r))) return "busy";
    if (reasons.some((r) => FULL_REASONS.has(r))) return "full";
    return reasons.some((r) => DENIED_REASONS.has(r)) ? "denied" : "other";
  }
  if (status === 507) return "full";
  return status === 408 || status >= 500 ? "offline" : "other";
}

function driveFailed(what: string, reply: HttpReply): StorageError {
  let body: DriveErrorBody | undefined;
  try {
    body = JSON.parse(text(reply)) as DriveErrorBody;
  } catch {
    body = undefined;
  }
  const message = body?.error?.message?.slice(0, 200);
  return new StorageError(
    errorCode(reply.status, body),
    `${what} failed (${reply.status}${message ? `, ${message}` : ""})`,
  );
}

function multipart(name: string, bytes: Uint8Array): { contentType: string; body: Uint8Array } {
  const random = crypto.getRandomValues(new Uint8Array(12));
  const boundary = `knapsync-${Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  const encoder = new TextEncoder();
  const meta = JSON.stringify({ name, parents: ["appDataFolder"] });
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n` +
      `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return { contentType: `multipart/related; boundary=${boundary}`, body };
}

export function driveStorage(options: DriveOptions): SyncStorage {
  const api = (options.apiUrl ?? DRIVE_API_URL).replace(/\/+$/, "");
  const upload = (options.uploadUrl ?? DRIVE_UPLOAD_URL).replace(/\/+$/, "");
  const prefix = options.prefix ?? "";
  const full = (path: string) => `${prefix}${path}`;
  /** Cached mapping from full Drive file name to its canonical file id. */
  const ids = new Map<string, string>();
  /** Every file in the folder as of the last listing, kept up to date from Drive's change feed. */
  const known = new Map<string, DriveFile>();
  /** Files not read since the last listing. Only for these does it say what is there now. */
  const fresh = new Set<string>();
  let feedToken: string | undefined;
  let readAllAt = 0;
  let listedAt = 0;
  /** Files written while a listing was on its way, which it may not show. */
  let written: Map<string, DriveFile> | null = null;

  const request = (
    method: string,
    url: string,
    headers: HttpRequest["headers"] = {},
    body?: Uint8Array,
  ) => send(options.fetch, url, { method, headers, body }, options);

  async function findByName(name: string): Promise<DriveFile[]> {
    const query = `name = '${escapeQuery(name)}' and 'appDataFolder' in parents and trashed = false`;
    const url = `${api}/files?spaces=appDataFolder&q=${encodeURIComponent(query)}&fields=${encodeURIComponent(`files(${FIELDS})`)}&pageSize=100`;
    const reply = await request("GET", url);
    if (!isOk(reply)) throw driveFailed("Looking up", reply);
    return (JSON.parse(text(reply)) as DriveList).files ?? [];
  }

  function remember(name: string, file: DriveFile) {
    known.set(file.id, { ...file, name });
    ids.set(name, file.id);
    written?.set(name, file);
  }

  function forget(name: string, id: string) {
    known.delete(id);
    if (ids.get(name) === id) ids.delete(name);
  }

  async function readAll(): Promise<void> {
    // The feed starts before the listing so a file made in between shows up in both, not neither.
    const started = await request("GET", `${api}/changes/startPageToken`);
    if (!isOk(started)) throw driveFailed("Listing", started);
    const token = (JSON.parse(text(started)) as { startPageToken?: string }).startPageToken;
    const found = new Map<string, DriveFile>();
    const query = "'appDataFolder' in parents and trashed = false";
    const base = `${api}/files?spaces=appDataFolder&q=${encodeURIComponent(query)}&fields=${encodeURIComponent(`nextPageToken,files(${FIELDS})`)}&pageSize=1000`;
    let next: string | undefined;
    do {
      const reply = await request(
        "GET",
        next ? `${base}&pageToken=${encodeURIComponent(next)}` : base,
      );
      if (!isOk(reply)) throw driveFailed("Listing", reply);
      const page = JSON.parse(text(reply)) as DriveList;
      for (const file of page.files ?? []) if (file.name) found.set(file.id, file);
      next = page.nextPageToken;
    } while (next);
    known.clear();
    for (const [id, file] of found) known.set(id, file);
    feedToken = token;
    readAllAt = Date.now();
  }

  /** Applies what changed since last time. Returns false when the feed can't be used. */
  async function catchUp(): Promise<boolean> {
    let token = feedToken;
    const seen: NonNullable<DriveChanges["changes"]> = [];
    while (token) {
      const url = `${api}/changes?pageToken=${encodeURIComponent(token)}&spaces=appDataFolder&includeRemoved=true&pageSize=1000&fields=${encodeURIComponent(CHANGE_FIELDS)}`;
      const reply = await request("GET", url);
      if (reply.status === 400 || reply.status === 404 || reply.status === 410) return false;
      if (!isOk(reply)) throw driveFailed("Listing", reply);
      const page = JSON.parse(text(reply)) as DriveChanges;
      seen.push(...(page.changes ?? []));
      if (page.nextPageToken) {
        token = page.nextPageToken;
        continue;
      }
      for (const change of seen) {
        const file = change.file;
        if (change.removed || !file || file.trashed || !file.name) known.delete(change.fileId);
        else known.set(change.fileId, file);
      }
      feedToken = page.newStartPageToken ?? token;
      return true;
    }
    return false;
  }

  async function refresh(): Promise<void> {
    const during = new Map<string, DriveFile>();
    written = during;
    try {
      await readFolder();
    } finally {
      written = null;
    }
    for (const [name, file] of during) if (!ids.has(name)) remember(name, file);
  }

  async function readFolder(): Promise<void> {
    const isRecent = Date.now() - readAllAt < RESYNC_EVERY;
    if (!(feedToken && isRecent && (await catchUp()))) await readAll();
    listedAt = Date.now();
    const grouped = new Map<string, DriveFile[]>();
    for (const file of known.values()) {
      if (!file.name) continue;
      const bucket = grouped.get(file.name) ?? [];
      bucket.push(file);
      grouped.set(file.name, bucket);
    }
    ids.clear();
    for (const [name, matches] of grouped) {
      const chosen = pickCanonical(matches);
      if (chosen) ids.set(name, chosen.id);
    }
    fresh.clear();
    for (const id of ids.values()) fresh.add(id);
  }

  async function metadata(id: string): Promise<DriveFile | null> {
    const url = `${api}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(META_FIELDS)}`;
    const reply = await request("GET", url);
    if (reply.status === 404) return null;
    if (!isOk(reply)) throw driveFailed("Checking", reply);
    return JSON.parse(text(reply)) as DriveFile;
  }

  async function download(id: string): Promise<{ bytes: Uint8Array; etag?: string } | null> {
    const url = `${api}/files/${encodeURIComponent(id)}?alt=media`;
    const reply = await request("GET", url);
    if (reply.status === 404) return null;
    if (!isOk(reply)) throw driveFailed("Reading", reply);
    return { bytes: reply.bytes, etag: reply.etag };
  }

  function safeTag(file: DriveFile, got: { bytes: Uint8Array; etag?: string }): string | undefined {
    // Only trust metadata's tag when the downloaded body matches its byte size,
    // preventing a metadata-vs-media race from caching a newer tag for older bytes.
    if (file.size !== undefined && got.bytes.length !== Number(file.size)) return undefined;
    return tagOf(file);
  }

  async function create(name: string, bytes: Uint8Array): Promise<DriveFile> {
    const { contentType, body } = multipart(name, bytes);
    const url = `${upload}/files?uploadType=multipart&fields=${encodeURIComponent(META_FIELDS)}`;
    const reply = await request("POST", url, { "content-type": contentType }, body);
    if (!isOk(reply)) throw driveFailed("Saving", reply);
    return JSON.parse(text(reply)) as DriveFile;
  }

  async function update(id: string, bytes: Uint8Array): Promise<DriveFile | null> {
    const url = `${upload}/files/${encodeURIComponent(id)}?uploadType=media&fields=${encodeURIComponent(META_FIELDS)}`;
    const reply = await request(
      "PATCH",
      url,
      { "content-type": "application/octet-stream" },
      bytes,
    );
    if (reply.status === 404) return null;
    if (!isOk(reply)) throw driveFailed("Saving", reply);
    return JSON.parse(text(reply)) as DriveFile;
  }

  return {
    sharedLimit: true,

    async list(folder) {
      await refresh();
      const want = full(folder);
      const entries: StoredEntry[] = [];
      for (const [name, id] of ids) {
        const chosen = known.get(id);
        if (!chosen || !name.startsWith(want)) continue;
        const tag = tagOf(chosen);
        entries.push({
          path: name.slice(prefix.length),
          size: Number(chosen.size ?? 0),
          ...(tag && { tag }),
        });
      }
      return entries;
    },

    async read(path, tag) {
      const name = full(path);
      const cached = ids.get(name);
      const listed = cached ? known.get(cached) : undefined;
      // What the last listing saw is never newer than what we download after it, so it is safe to
      // tag the bytes with it; but only a fresh check may say "same".
      const isFresh = cached !== undefined && fresh.delete(cached);
      if (cached && listed && (tag === undefined || (isFresh && tagOf(listed) !== tag))) {
        const got = await download(cached);
        if (got) {
          const verified = safeTag(listed, got);
          return { bytes: got.bytes, ...(verified && { tag: verified }) };
        }
        forget(name, cached);
      } else if (cached) {
        // Check metadata first (5 units) before downloading the body (200 units).
        const meta = await metadata(cached);
        if (meta) {
          const current = tagOf(meta);
          if (tag !== undefined && current === tag) return "same";
          const got = await download(cached);
          if (got === null) {
            forget(name, cached);
            return null;
          }
          const verified = safeTag(meta, got);
          return { bytes: got.bytes, ...(verified && { tag: verified }) };
        }
        forget(name, cached);
      }
      // Of many files that are still to come, each lookup would cost as much as the whole list,
      // which has just said that it isn't there.
      if (path.includes("/files/") && Date.now() - listedAt < ABSENT_FOR) return null;
      const chosen = pickCanonical(await findByName(name));
      if (!chosen) return null;
      remember(name, chosen);
      const current = tagOf(chosen);
      if (tag !== undefined && current === tag) return "same";
      const got = await download(chosen.id);
      if (got === null) {
        forget(name, chosen.id);
        return null;
      }
      const verified = safeTag(chosen, got);
      return { bytes: got.bytes, ...(verified && { tag: verified }) };
    },

    async write(path, bytes) {
      const name = full(path);
      let id = ids.get(name);
      const isNew = !id && Date.now() - listedAt < ABSENT_FOR;
      if (!(id || isNew)) {
        const existing = pickCanonical(await findByName(name));
        id = existing?.id;
      }
      if (id) {
        const updated = await update(id, bytes);
        if (updated) {
          remember(name, updated);
          const tag = tagOf(updated);
          return tag ? { tag } : {};
        }
        forget(name, id);
      }
      const created = await create(name, bytes);
      remember(name, created);
      const tag = tagOf(created);
      return tag ? { tag } : {};
    },

    async delete(path) {
      const name = full(path);
      ids.delete(name);
      const matches = await findByName(name);
      for (const file of matches) {
        const reply = await request("DELETE", `${api}/files/${encodeURIComponent(file.id)}`);
        if (!isOk(reply) && reply.status !== 404) throw driveFailed("Deleting", reply);
        known.delete(file.id);
      }
    },
  };
}
