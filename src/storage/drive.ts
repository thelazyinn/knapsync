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

type DriveErrorBody = {
  error?: { message?: string; errors?: { reason?: string }[] };
};

const BUSY_REASONS = new Set([
  "userRateLimitExceeded",
  "rateLimitExceeded",
  "sharingRateLimitExceeded",
  "quotaExceeded",
]);

const FULL_REASONS = new Set(["storageQuotaExceeded", "teamDriveFileLimitExceeded"]);

const FIELDS = "id,name,size,version,md5Checksum,modifiedTime";
const META_FIELDS = "id,size,version,md5Checksum";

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
    return "denied";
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
      const grouped = new Map<string, DriveFile[]>();
      const query = "'appDataFolder' in parents and trashed = false";
      const base = `${api}/files?spaces=appDataFolder&q=${encodeURIComponent(query)}&fields=${encodeURIComponent(`nextPageToken,files(${FIELDS})`)}&pageSize=1000`;
      let token: string | undefined;
      do {
        const url = token ? `${base}&pageToken=${encodeURIComponent(token)}` : base;
        const reply = await request("GET", url);
        if (!isOk(reply)) throw driveFailed("Listing", reply);
        const page = JSON.parse(text(reply)) as DriveList;
        for (const file of page.files ?? []) {
          if (!file.name) continue;
          const bucket = grouped.get(file.name) ?? [];
          bucket.push(file);
          grouped.set(file.name, bucket);
        }
        token = page.nextPageToken;
      } while (token);

      const want = full(folder);
      const entries: StoredEntry[] = [];
      for (const [name, matches] of grouped) {
        const chosen = pickCanonical(matches);
        if (!chosen) continue;
        ids.set(name, chosen.id);
        if (!name.startsWith(want)) continue;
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
      if (cached) {
        // Check metadata first (5 units) before downloading the body (200 units).
        const meta = await metadata(cached);
        if (meta) {
          const current = tagOf(meta);
          if (tag !== undefined && current === tag) return "same";
          const got = await download(cached);
          if (got === null) {
            ids.delete(name);
            return null;
          }
          const verified = safeTag(meta, got);
          return { bytes: got.bytes, ...(verified && { tag: verified }) };
        }
        ids.delete(name);
      }
      const chosen = pickCanonical(await findByName(name));
      if (!chosen) return null;
      ids.set(name, chosen.id);
      const current = tagOf(chosen);
      if (tag !== undefined && current === tag) return "same";
      const got = await download(chosen.id);
      if (got === null) {
        ids.delete(name);
        return null;
      }
      const verified = safeTag(chosen, got);
      return { bytes: got.bytes, ...(verified && { tag: verified }) };
    },

    async write(path, bytes) {
      const name = full(path);
      let id = ids.get(name);
      if (!id) {
        const existing = pickCanonical(await findByName(name));
        id = existing?.id;
      }
      if (id) {
        const updated = await update(id, bytes);
        if (updated) {
          ids.set(name, updated.id);
          const tag = tagOf(updated);
          return tag ? { tag } : {};
        }
        ids.delete(name);
      }
      const created = await create(name, bytes);
      ids.set(name, created.id);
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
      }
    },
  };
}
