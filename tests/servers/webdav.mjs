/** A pretend WebDAV server with a name and password, under `/dav/`. */
import { serve } from "./serve.mjs";

const BASE = "/dav/";
const href = (path) => BASE + path.split("/").map(encodeURIComponent).join("/");

const entry = (path, file) =>
  `<D:response><D:href>${href(path)}</D:href><D:propstat><D:prop>${
    file
      ? `<D:resourcetype/><D:getcontentlength>${file.bytes.length}</D:getcontentlength><D:getetag>${file.etag}</D:getetag>`
      : "<D:resourcetype><D:collection/></D:resourcetype>"
  }</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;

/** The folder a path is in: "" for the top, otherwise ending in "/". */
const above = (path) => path.slice(0, path.replace(/\/$/, "").lastIndexOf("/") + 1);

export async function webdavServer(options = {}) {
  const { name = "ada", password = "test-password" } = options;
  const folders = new Set([""]);
  const server = await serve((request, body, store) => {
    const expected = `Basic ${Buffer.from(`${name}:${store.password}`).toString("base64")}`;
    if (request.headers.authorization !== expected) {
      store.denials += 1;
      return { status: 401, headers: { "www-authenticate": 'Basic realm="test"' } };
    }
    const { pathname } = new URL(request.url, "http://server");
    if (!pathname.startsWith(BASE)) return { status: 409 };
    const path = pathname.slice(BASE.length).split("/").map(decodeURIComponent).join("/");
    const folder = path === "" || path.endsWith("/") ? path : `${path}/`;
    if (request.method === "MKCOL") {
      if (folders.has(folder)) return { status: 405 };
      if (!folders.has(above(folder))) return { status: 409 };
      folders.add(folder);
      return { status: 201 };
    }
    if (request.method === "PUT") {
      if (!folders.has(above(path))) return { status: 409 };
      const existed = store.files.has(path);
      store.put(path, body);
      return { status: existed ? 204 : 201, headers: { etag: store.files.get(path).etag } };
    }
    if (request.method === "PROPFIND") {
      if (!folders.has(folder)) return { status: 404 };
      const inside = [
        entry(folder),
        ...[...folders].filter((f) => f && above(f) === folder).map((f) => entry(f)),
        ...[...store.files]
          .filter(([file]) => above(file) === folder && store.isListed())
          .map(([file, content]) => entry(file, content)),
      ];
      return {
        status: 207,
        headers: { "content-type": "application/xml; charset=utf-8" },
        body: `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${inside.join("")}</D:multistatus>`,
      };
    }
    if (request.method === "DELETE") {
      return { status: store.remove(path) ? 204 : 404 };
    }
    if (request.method === "GET") {
      const file = store.get(path);
      if (!file) return { status: 404 };
      if (request.headers["if-none-match"] === file.etag) return { status: 304 };
      return { status: 200, headers: { etag: file.etag }, body: file.bytes };
    }
    return { status: 405 };
  }, options);
  return Object.assign(server, {
    denials: 0,
    password,
    folders,
    url: `${server.url}${BASE}`,
  });
}
