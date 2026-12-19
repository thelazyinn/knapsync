/** Storage in an S3 bucket: Amazon, Cloudflare R2, Backblaze B2, MinIO and others. */
import type { StoredEntry, SyncStorage } from "../storage.js";
import {
  element,
  elements,
  encodePath,
  failed,
  type HttpFetch,
  type HttpOptions,
  type HttpRequest,
  isOk,
  send,
  text,
} from "./http.js";

export type { HttpFetch, HttpRequest } from "./http.js";

export type S3Keys = { accessKeyId: string; secretAccessKey: string; region: string };

export type S3Options = HttpOptions & {
  endpoint: string;
  bucket: string;
  region: string;
  /** Put before every path, to share a bucket with other things. */
  prefix?: string;
  /** Sends the requests, signing them: `signedFetch`, or the app's own. */
  fetch: HttpFetch;
};

const hex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

const utf8 = (value: string) => new TextEncoder().encode(value);

const sha256 = async (bytes: Uint8Array) =>
  hex(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, value: string) {
  const imported = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", imported, utf8(value));
}

const encodeQuery = (value: string) => encodePath(value).replaceAll("/", "%2F");

/** The headers to add so that the server accepts a request (Signature Version 4). */
export async function signS3(
  request: { method: string; url: string; headers?: Record<string, string>; body?: Uint8Array },
  keys: S3Keys,
  date = new Date(),
): Promise<Record<string, string>> {
  const url = new URL(request.url);
  const time = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = time.slice(0, 8);
  const body = await sha256(request.body ?? new Uint8Array());
  const headers: Record<string, string> = {
    ...request.headers,
    "x-amz-content-sha256": body,
    "x-amz-date": time,
  };
  const signed = Object.entries({ ...headers, host: url.host })
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([name]) => name).join(";");
  const query = [...url.searchParams]
    .map(([name, value]) => `${encodeQuery(name)}=${encodeQuery(value)}`)
    .sort()
    .join("&");
  const canonical = [
    request.method,
    encodePath(decodeURIComponent(url.pathname)),
    query,
    signed.map(([name, value]) => `${name}:${value}\n`).join(""),
    names,
    body,
  ].join("\n");
  const scope = `${day}/${keys.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", time, scope, await sha256(utf8(canonical))].join("\n");
  let key: ArrayBuffer | Uint8Array<ArrayBuffer> = utf8(`AWS4${keys.secretAccessKey}`);
  for (const part of [day, keys.region, "s3", "aws4_request"]) key = await hmac(key, part);
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${keys.accessKeyId}/${scope}, SignedHeaders=${names}, Signature=${hex(await hmac(key, toSign))}`,
  };
}

/** Signs each request with these keys. */
export function signedFetch(keys: S3Keys, fetch: HttpFetch): HttpFetch {
  return async (url, request) =>
    fetch(url, { ...request, headers: await signS3({ ...request, url }, keys) });
}

/**
 * Where a bucket is. Amazon wants its name in front of the host; others take it as the first part
 * of the path.
 */
export function bucketUrl(endpoint: string, bucket: string): string {
  const url = new URL(endpoint.endsWith("/") ? endpoint : `${endpoint}/`);
  if (url.hostname.startsWith(`${bucket}.`)) return url.href;
  if (url.hostname.endsWith(".amazonaws.com") && !bucket.includes(".")) {
    url.hostname = `${bucket}.${url.hostname}`;
    return url.href;
  }
  return new URL(`${encodePath(bucket)}/`, url).href;
}

export function s3Storage(options: S3Options): SyncStorage {
  const bucket = bucketUrl(options.endpoint, options.bucket);
  const prefix = options.prefix ?? "";
  const address = (path: string) => new URL(encodePath(prefix + path), bucket).href;

  const request = (
    method: string,
    url: string,
    headers: HttpRequest["headers"] = {},
    body?: Uint8Array,
  ) => send(options.fetch, url, { method, headers, body }, options);

  return {
    async list(folder) {
      const entries: StoredEntry[] = [];
      let next: string | undefined;
      do {
        const url = new URL(bucket);
        url.searchParams.set("list-type", "2");
        url.searchParams.set("prefix", prefix + folder);
        if (next) url.searchParams.set("continuation-token", next);
        // Spaces as %20, which is what gets signed.
        const reply = await request("GET", url.href.replaceAll("+", "%20"));
        if (!isOk(reply)) throw failed("Listing", reply);
        const xml = text(reply);
        for (const item of elements(xml, "Contents")) {
          const key = element(item, "Key");
          if (key === undefined || !key.startsWith(prefix)) continue;
          const tag = element(item, "ETag");
          entries.push({
            path: key.slice(prefix.length),
            size: Number(element(item, "Size") ?? 0),
            ...(tag && { tag }),
          });
        }
        next =
          element(xml, "IsTruncated") === "true"
            ? element(xml, "NextContinuationToken")
            : undefined;
      } while (next);
      return entries;
    },
    async read(path, tag) {
      const reply = await request("GET", address(path), tag ? { "if-none-match": tag } : {});
      if (reply.status === 304) return "same";
      // A missing bucket is a mistake in the setup, not a missing file.
      if (reply.status === 404 && !text(reply).includes("NoSuchBucket")) return null;
      if (!isOk(reply)) throw failed("Reading", reply);
      return { bytes: reply.bytes, tag: reply.etag };
    },
    async write(path, bytes) {
      const reply = await request("PUT", address(path), {}, bytes);
      if (!isOk(reply)) throw failed("Saving", reply);
      return { tag: reply.etag };
    },
    async delete(path) {
      const reply = await request("DELETE", address(path));
      if (!isOk(reply) && reply.status !== 404) throw failed("Deleting", reply);
    },
  };
}
