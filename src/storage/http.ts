/** What the storage adapters share: one request with a time limit and a size limit. */
import { StorageError, type StorageErrorCode } from "../storage.js";

export type HttpRequest = {
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  signal?: AbortSignal;
};

/**
 * `fetch`, or anything that behaves like it. An app that keeps passwords away from the code
 * making requests adds them here.
 */
export type HttpFetch = (url: string, request: HttpRequest) => Promise<Response>;

export type HttpReply = { status: number; etag?: string; bytes: Uint8Array };

/** The largest reply that is read. Stored files are far smaller. */
export const READ_LIMIT = 64 * 1024 * 1024;

/** Without progress for this long, a request is given up. */
const QUIET = 60_000;
/** The slowest upload that is waited for, in bytes each millisecond. */
const SLOWEST = 25;

export type HttpOptions = { quiet?: number; limit?: number };

export async function send(
  fetch: HttpFetch,
  url: string,
  request: Omit<HttpRequest, "signal">,
  { quiet = QUIET, limit = READ_LIMIT }: HttpOptions = {},
): Promise<HttpReply> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => abort.abort(), ms);
  };
  wait(quiet + (request.body?.length ?? 0) / SLOWEST);
  try {
    const response = await fetch(url, { ...request, signal: abort.signal });
    const etag = response.headers.get("etag") ?? undefined;
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      wait(quiet);
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        throw new StorageError("other", "The storage sent more than any file of ours holds");
      }
      parts.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return { status: response.status, etag, bytes };
  } catch (cause) {
    if (cause instanceof StorageError) throw cause;
    throw new StorageError("offline", "The storage couldn't be reached", { cause });
  } finally {
    clearTimeout(timer);
  }
}

function codeFor(status: number): StorageErrorCode {
  if (status === 401 || status === 403) return "denied";
  if (status === 429 || status === 503) return "busy";
  if (status === 507) return "full";
  return status === 408 || status >= 500 ? "offline" : "other";
}

export function failed(what: string, reply: HttpReply): StorageError {
  // S3 and many WebDAV servers say in words what was wrong.
  const said = /<(?:[\w.-]+:)?(?:Message|message)>([^<]{1,200})</.exec(text(reply))?.[1];
  return new StorageError(
    codeFor(reply.status),
    `${what} failed (${reply.status}${said ? `, ${unescapeXml(said)}` : ""})`,
  );
}

export const isOk = (reply: HttpReply) => reply.status >= 200 && reply.status < 300;

export const text = (reply: HttpReply) => new TextDecoder().decode(reply.bytes);

/** Every part of a path, safe to put in an address. */
export const encodePath = (path: string) =>
  path
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export const unescapeXml = (value: string) =>
  value.replace(/&(#x[0-9a-fA-F]+|#\d+|\w+);/g, (whole, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(Number(name.slice(1)));
    return ENTITIES[name] ?? whole;
  });

/** The inside of each element with this name, whatever namespace prefix it carries. */
export const elements = (xml: string, name: string): string[] =>
  [
    ...xml.matchAll(
      new RegExp(
        `<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>`,
        "g",
      ),
    ),
  ].map((found) => found[1] as string);

export const element = (xml: string, name: string): string | undefined => {
  const [found] = elements(xml, name);
  return found === undefined ? undefined : unescapeXml(found);
};
