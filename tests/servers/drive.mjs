/** A pretend Google Drive v3 `appDataFolder` server with unit accounting and fault injection. */
import { createHash } from "node:crypto";
import { serve } from "./serve.mjs";

/** Google's units: https://developers.google.com/workspace/drive/api/guides/limits */
export const DRIVE_UNITS = {
  list: 100,
  changes: 100,
  token: 5,
  check: 5,
  download: 200,
  save: 50,
  delete: 50,
};

const md5 = (bytes) => createHash("md5").update(bytes).digest("hex");

const json = (status, body) => ({
  status,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const driveError = (status, reason, message = reason) =>
  json(status, { error: { code: status, message, errors: [{ reason, message }] } });

function parseMultipart(contentType, body) {
  const match = /boundary=([^\s;]+)/i.exec(contentType ?? "");
  if (!match) return null;
  const boundary = Buffer.from(`--${match[1]}`);
  const first = body.indexOf(boundary);
  if (first === -1) return null;
  const second = body.indexOf(boundary, first + boundary.length);
  if (second === -1) return null;
  const end = body.indexOf(boundary, second + boundary.length);
  if (end === -1) return null;

  const sep = Buffer.from("\r\n\r\n");
  const part1 = body.subarray(first + boundary.length, second);
  const p1Sep = part1.indexOf(sep);
  if (p1Sep === -1) return null;
  const metaText = part1
    .subarray(p1Sep + 4)
    .toString("utf8")
    .replace(/\r\n$/, "");

  const part2 = body.subarray(second + boundary.length, end);
  const p2Sep = part2.indexOf(sep);
  if (p2Sep === -1) return null;
  const content = Buffer.from(
    part2.subarray(
      p2Sep + 4,
      part2.length >= 2 && part2[part2.length - 2] === 13 ? part2.length - 2 : part2.length,
    ),
  );
  return { meta: JSON.parse(metaText), bytes: content };
}

function unescapeQuery(value) {
  return value.replace(/\\(.)/g, "$1");
}

export async function driveServer(options = {}) {
  const { token = "test-drive-token", pageSize = 1000, random = Math.random, port = 0 } = options;
  /** Every file by id: `{ id, name, bytes, md5Checksum, version, modifiedTime, prev? }`. */
  const byId = new Map();
  let nextId = 1;
  let tick = 1_700_000_000_000;
  let units = 0;
  const extraFaults = {};
  /** Every change in order; the page token of the feed is how many have happened. */
  const changeLog = [];

  const stamp = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };
  const makeEntry = (name, bytes, modifiedTime = stamp()) => {
    const id = `file-${nextId++}`;
    const entry = {
      id,
      name,
      bytes: Buffer.from(bytes),
      md5Checksum: md5(bytes),
      version: "1",
      modifiedTime,
    };
    byId.set(id, entry);
    changeLog.push({ fileId: id, file: entry });
    return entry;
  };
  const publicMeta = (entry) => ({
    id: entry.id,
    name: entry.name,
    size: String(entry.bytes.length),
    version: entry.version,
    md5Checksum: entry.md5Checksum,
    modifiedTime: entry.modifiedTime,
  });
  const publicChange = (change) =>
    change.file
      ? { fileId: change.fileId, removed: false, file: publicMeta(change.file) }
      : { fileId: change.fileId, removed: true };
  const happens = (rate = 0) => rate > 0 && random() < rate;

  const base = await serve(
    (request, body, store) => {
      if (extraFaults.rateLimit403 && happens(extraFaults.rateLimit403)) {
        return driveError(403, "userRateLimitExceeded", "User Rate Limit Exceeded");
      }
      if (extraFaults.rateLimit429 && happens(extraFaults.rateLimit429)) {
        return driveError(429, "rateLimitExceeded", "Too Many Requests");
      }
      if (extraFaults.storageFull && happens(extraFaults.storageFull)) {
        return driveError(
          403,
          "storageQuotaExceeded",
          "The user's Drive storage quota has been exceeded.",
        );
      }
      if (extraFaults.expired && happens(extraFaults.expired)) {
        return driveError(401, "authError", "Invalid Credentials");
      }
      if (extraFaults.forbidden && happens(extraFaults.forbidden)) {
        return driveError(403, "insufficientPermissions", "Insufficient Permission");
      }

      const auth = request.headers.authorization ?? "";
      if (auth !== `Bearer ${token}`) {
        return driveError(401, "authError", "Invalid Credentials");
      }

      const url = new URL(request.url, "http://server");
      const { pathname, searchParams } = url;

      // List or look up files
      if (request.method === "GET" && pathname === "/drive/v3/files") {
        units += DRIVE_UNITS.list;
        const q = searchParams.get("q") ?? "";
        const nameMatch = /name = '((?:\\.|[^'\\])*)'/.exec(q);
        const exactName = nameMatch ? unescapeQuery(nameMatch[1]) : undefined;
        const all = [...byId.values()].filter((entry) => {
          return exactName === undefined || entry.name === exactName;
        });
        all.sort((a, b) => a.id.localeCompare(b.id));
        const limit = Math.min(
          pageSize,
          Number(searchParams.get("pageSize") ?? pageSize) || pageSize,
        );
        const offset = Number(searchParams.get("pageToken") ?? 0) || 0;
        const page = all.slice(offset, offset + limit);
        const nextPageToken = offset + limit < all.length ? String(offset + limit) : undefined;
        return json(200, {
          files: page.map(publicMeta),
          ...(nextPageToken && { nextPageToken }),
        });
      }

      if (request.method === "GET" && pathname === "/drive/v3/changes/startPageToken") {
        units += DRIVE_UNITS.token;
        return json(200, { startPageToken: String(changeLog.length) });
      }

      if (request.method === "GET" && pathname === "/drive/v3/changes") {
        units += DRIVE_UNITS.changes;
        const from = Number(searchParams.get("pageToken"));
        if (!Number.isInteger(from) || from < 0 || from > changeLog.length) {
          return driveError(400, "badRequest", "Invalid page token");
        }
        const limit = Math.min(
          pageSize,
          Number(searchParams.get("pageSize") ?? pageSize) || pageSize,
        );
        // A stale feed shows nothing new yet; the token doesn't move.
        const behind = happens(store.faults.old);
        const page = behind ? [] : changeLog.slice(from, from + limit).map(publicChange);
        const next = behind ? from : from + page.length;
        return json(
          200,
          next < changeLog.length && !behind
            ? { changes: page, nextPageToken: String(next) }
            : { changes: page, newStartPageToken: String(next) },
        );
      }

      // Single file metadata or media download
      const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(pathname);
      if (fileMatch) {
        const id = decodeURIComponent(fileMatch[1]);
        if (request.method === "GET") {
          const entry = byId.get(id);
          if (!entry) return driveError(404, "notFound", "File not found");
          const shown = happens(store.faults.old) && entry.prev ? entry.prev : entry;
          if (searchParams.get("alt") === "media") {
            units += DRIVE_UNITS.download;
            return {
              status: 200,
              headers: { "content-type": "application/octet-stream", etag: `"${shown.version}"` },
              body: shown.bytes,
            };
          }
          units += DRIVE_UNITS.check;
          return json(200, publicMeta(shown));
        }
        if (request.method === "DELETE") {
          units += DRIVE_UNITS.delete;
          if (!byId.delete(id)) return driveError(404, "notFound", "File not found");
          changeLog.push({ fileId: id });
          return { status: 204, headers: {} };
        }
      }

      // Create file via multipart upload
      if (request.method === "POST" && pathname === "/upload/drive/v3/files") {
        units += DRIVE_UNITS.save;
        const parsed = parseMultipart(request.headers["content-type"], body);
        if (!parsed?.meta?.name) {
          return driveError(400, "badRequest", "Invalid multipart upload");
        }
        const entry = makeEntry(parsed.meta.name, parsed.bytes);
        return json(200, publicMeta(entry));
      }

      // Update file via media upload
      const uploadMatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(pathname);
      if (request.method === "PATCH" && uploadMatch) {
        units += DRIVE_UNITS.save;
        const id = decodeURIComponent(uploadMatch[1]);
        const entry = byId.get(id);
        if (!entry) return driveError(404, "notFound", "File not found");
        entry.prev = { ...entry, bytes: Buffer.from(entry.bytes) };
        entry.bytes = Buffer.from(body);
        entry.md5Checksum = md5(body);
        entry.version = String(Number(entry.version) + 1);
        entry.modifiedTime = stamp();
        changeLog.push({ fileId: id, file: entry });
        return json(200, publicMeta(entry));
      }

      return driveError(404, "notFound", "Unknown route");
    },
    { port, random },
  );

  Object.defineProperty(base, "units", { get: () => units, enumerable: true });
  base.resetUnits = () => {
    units = 0;
  };
  base.driveFaults = extraFaults;
  base.addDuplicate = (name, bytes, modifiedTime) => makeEntry(name, bytes, modifiedTime).id;
  base.callsTo = (part) => base.requests.filter((r) => r.url.includes(part)).length;
  base.countByName = (name) => [...byId.values()].filter((e) => e.name === name).length;
  base.apiUrl = `${base.url}/drive/v3`;
  base.uploadUrl = `${base.url}/upload/drive/v3`;
  return base;
}
