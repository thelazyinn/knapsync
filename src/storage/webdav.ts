/** Storage on a WebDAV server: Nextcloud, Synology, Koofr and others. */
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

export type WebDavOptions = HttpOptions & {
  /** The folder to keep everything in. It is made when missing. */
  url: string;
  /** Sends the requests, adding the name and password. */
  fetch: HttpFetch;
};

/** Adds a name and password to each request. */
export function basicAuth(name: string, password: string, fetch: HttpFetch): HttpFetch {
  const pair = new TextEncoder().encode(`${name}:${password}`);
  const header = `Basic ${btoa(String.fromCharCode(...pair))}`;
  return (url, request) =>
    fetch(url, { ...request, headers: { ...request.headers, authorization: header } });
}

const PROPERTIES = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getetag/></d:prop></d:propfind>`;

export function webdavStorage(options: WebDavOptions): SyncStorage {
  const base = new URL(options.url.endsWith("/") ? options.url : `${options.url}/`);
  const root = decodeURIComponent(base.pathname);
  const address = (path: string) => new URL(encodePath(path), base).href;
  const made = new Set<string>();

  const request = (
    method: string,
    url: string,
    headers: HttpRequest["headers"] = {},
    body?: Uint8Array,
  ) => send(options.fetch, url, { method, headers, body }, options);

  /** Makes `url` and, first, whatever folders above it are missing. */
  async function makeFolder(url: URL): Promise<void> {
    if (made.has(url.href)) return;
    let reply = await request("MKCOL", url.href);
    // The folder above is missing.
    if ((reply.status === 409 || reply.status === 404) && url.pathname !== "/") {
      await makeFolder(new URL("..", url));
      reply = await request("MKCOL", url.href);
    }
    // 405 and 301 mean it is there already.
    if (!isOk(reply) && reply.status !== 405 && reply.status !== 301) {
      throw failed("Making a folder", reply);
    }
    made.add(url.href);
  }

  async function list(folder: string): Promise<StoredEntry[]> {
    const reply = await request(
      "PROPFIND",
      address(folder),
      { depth: "1", "content-type": "application/xml" },
      new TextEncoder().encode(PROPERTIES),
    );
    if (reply.status === 404) return [];
    if (reply.status !== 207) throw failed("Listing", reply);
    const entries: StoredEntry[] = [];
    for (const item of elements(text(reply), "response")) {
      const href = element(item, "href");
      if (href === undefined) continue;
      const full = decodeURIComponent(new URL(href, base).pathname);
      if (!full.startsWith(root)) continue;
      const path = full.slice(root.length);
      if (/<(?:[\w.-]+:)?collection[\s/>]/.test(item)) {
        const inside = path.endsWith("/") ? path : `${path}/`;
        // The list starts with the folder that was asked for.
        if (inside !== folder && inside.startsWith(folder)) entries.push(...(await list(inside)));
        continue;
      }
      const tag = element(item, "getetag");
      entries.push({
        path,
        size: Number(element(item, "getcontentlength") ?? 0),
        ...(tag && { tag }),
      });
    }
    return entries;
  }

  return {
    list,
    async read(path, tag) {
      const reply = await request("GET", address(path), tag ? { "if-none-match": tag } : {});
      if (reply.status === 304) return "same";
      if (reply.status === 404 || reply.status === 409) return null;
      if (!isOk(reply)) throw failed("Reading", reply);
      if (tag && reply.etag === tag) return "same";
      return { bytes: reply.bytes, tag: reply.etag };
    },
    async write(path, bytes) {
      const url = address(path);
      let reply = await request("PUT", url, {}, bytes);
      if (reply.status === 409 || reply.status === 404) {
        const folder = new URL(".", url);
        made.clear();
        await makeFolder(folder);
        reply = await request("PUT", url, {}, bytes);
      }
      if (!isOk(reply)) throw failed("Saving", reply);
      return { tag: reply.etag };
    },
    async delete(path) {
      const reply = await request("DELETE", address(path));
      if (!isOk(reply) && reply.status !== 404 && reply.status !== 409) {
        throw failed("Deleting", reply);
      }
    },
  };
}
